-- 迁移 0017–0019 的线上预跑：在部署之前、旧版本还在服务时执行，把耗时的部分先做掉。
--
-- 为什么要预跑：sqlx 把每个迁移放进一个事务里执行，没法用 CREATE INDEX CONCURRENTLY。直接部署时，
-- 新进程启动后要先在 audit_logs / billing_events / billing_records（按月分区）上全量建索引、
-- 整表回填 audit_logs.search_text，完成前不对外服务，停机时长和表大小成正比。
--
-- 做法：全部用不阻塞写入的方式提前建好同名对象。之后照常部署，迁移里的 ADD COLUMN IF NOT EXISTS /
-- CREATE INDEX IF NOT EXISTS 都会跳过；0018 的 UPDATE 只剩一次扫描，因为行已经回填过了。
--   - 分区表上不能直接 CONCURRENTLY：先在父表上 ON ONLY 建一个空壳索引，再在每个分区上
--     CONCURRENTLY 建好、ATTACH 上去，全部挂上后父索引自动变为有效；
--   - 0017 建、0018 紧接着又删掉的 5 个审计 trigram 索引，只建 ON ONLY 空壳：迁移见到同名索引就跳过，
--     0018 随后把空壳删掉，不再白建一遍；
--   - search_text 列、同步触发器先加上，再按 id 分批回填，每批单独提交。
--
-- 先看表大小，再决定要不要预跑（都只有几万行的话直接部署即可）：
--   SELECT c.relname, pg_size_pretty(pg_total_relation_size(c.oid)), c.reltuples::bigint AS approx_rows
--   FROM pg_class c WHERE c.relname IN ('audit_logs', 'billing_events', 'billing_records', 'conversation_archives')
--      OR c.oid IN (SELECT inhrelid FROM pg_inherits WHERE inhparent IN
--                   ('audit_logs'::regclass, 'billing_events'::regclass, 'billing_records'::regclass))
--   ORDER BY 1;
--
-- 用法（库停在迁移 15、旧进程照常运行）：
--   docker exec -i <pg 容器> psql -U <用户> -d <库> < deploy/sql/online-indexes-0017-0019.sql
-- 可以重复执行。中途被打断时，CONCURRENTLY 可能留下无效索引：先 DROP 掉报出的那个，再重跑。

\set ON_ERROR_STOP on
\timing on

SELECT coalesce(max(version), 0) >= 18 AS already_migrated FROM _sqlx_migrations \gset
\if :already_migrated
\echo '迁移 0018 已经执行过，不需要预跑。'
\quit
\endif

-- 只在拿得到锁时做短暂的元数据变更，拿不到就报错退出、稍后重跑，而不是在锁队列里把写入堵住
SET lock_timeout = '5s';

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 0017：只为让迁移跳过而建的空壳（0018 会删掉它们）
CREATE INDEX IF NOT EXISTS idx_audit_actor_trgm ON ONLY audit_logs USING gin (actor gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_audit_action_trgm ON ONLY audit_logs USING gin (action gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_audit_target_trgm ON ONLY audit_logs USING gin (target gin_trgm_ops)
    WHERE target IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_audit_trace_trgm ON ONLY audit_logs USING gin (trace_id gin_trgm_ops)
    WHERE trace_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_audit_ua_trgm ON ONLY audit_logs USING gin (user_agent gin_trgm_ops)
    WHERE user_agent IS NOT NULL;

-- 0018：search_text 列（常量默认值，只改元数据）+ 同步触发器，与迁移里的定义逐字一致
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS search_text text NOT NULL DEFAULT '';

CREATE OR REPLACE FUNCTION audit_logs_sync_search_text()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    NEW.search_text := concat_ws(
        E'\n',
        NEW.actor,
        NEW.action,
        NEW.target,
        NEW.trace_id,
        NEW.user_agent,
        NEW.detail::text
    );
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_logs_search_text ON audit_logs;
CREATE TRIGGER trg_audit_logs_search_text
    BEFORE INSERT OR UPDATE ON audit_logs
    FOR EACH ROW
    EXECUTE FUNCTION audit_logs_sync_search_text();

RESET lock_timeout;

-- 触发器之后再回填：此后新写入的行由触发器填好，回填只需追到当下的最大 id
DO $$
DECLARE
    lo bigint;
    hi bigint;
    step constant bigint := 10000;
BEGIN
    SELECT min(id), max(id) INTO lo, hi FROM audit_logs WHERE search_text = '';
    WHILE lo IS NOT NULL AND lo <= hi LOOP
        UPDATE audit_logs
        SET search_text = concat_ws(E'\n', actor, action, target, trace_id, user_agent, detail::text)
        WHERE id >= lo AND id < lo + step AND search_text = '';
        COMMIT;
        lo := lo + step;
    END LOOP;
END
$$;

-- 分区表上的索引（0017 / 0018 / 0019）：ON ONLY 空壳 → 每个分区 CONCURRENTLY → ATTACH。
-- 子索引名照 PG 自动命名的规则（<分区>_<列>_idx），与直接跑迁移得到的结构逐字相同
CREATE TEMP TABLE online_index_spec (idx text, tbl text, suffix text, def text);
INSERT INTO online_index_spec VALUES
    ('idx_audit_id_desc', 'audit_logs', 'id_idx', '(id DESC)'),
    ('idx_audit_search_text_trgm', 'audit_logs', 'search_text_idx',
     'USING gin (search_text gin_trgm_ops)'),
    ('idx_be_user_non_commit_event_id', 'billing_events', 'user_id_event_id_idx',
     $$(user_id, event_id DESC) WHERE event_type <> 'commit' AND delta_micro <> 0$$),
    ('idx_br_user_key_time_id', 'billing_records', 'user_id_api_key_id_created_at_id_idx',
     '(user_id, api_key_id, created_at DESC, id DESC)');

-- 父索引已存在且有效（比如之前已跑完）的不再处理
DELETE FROM online_index_spec s
USING pg_index x
WHERE x.indexrelid = to_regclass(s.idx) AND x.indisvalid;

SELECT format('CREATE INDEX IF NOT EXISTS %I ON ONLY %I %s', s.idx, s.tbl, s.def)
FROM online_index_spec s
\gexec

-- 每个分区：还没有挂到该父索引上的，才建并挂
CREATE TEMP TABLE online_index_parts AS
SELECT s.idx, s.def, c.relname AS part, left(c.relname || '_' || s.suffix, 63) AS child
FROM online_index_spec s
JOIN pg_inherits i ON i.inhparent = s.tbl::regclass
JOIN pg_class c ON c.oid = i.inhrelid
WHERE NOT EXISTS (
    SELECT 1
    FROM pg_inherits ii
    JOIN pg_index x ON x.indexrelid = ii.inhrelid
    WHERE ii.inhparent = to_regclass(s.idx) AND x.indrelid = c.oid
);

SELECT format('CREATE INDEX CONCURRENTLY IF NOT EXISTS %I ON %I %s', p.child, p.part, p.def)
FROM online_index_parts p
ORDER BY p.idx, p.part
\gexec

SELECT format('ALTER INDEX %I ATTACH PARTITION %I', p.idx, p.child)
FROM online_index_parts p
ORDER BY p.idx, p.part
\gexec

-- 0018：PG 降级存档的 trigram 索引（普通表，直接 CONCURRENTLY）
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_conversation_archives_model_trgm
    ON conversation_archives USING gin (model gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_conversation_archives_req_body_trgm
    ON conversation_archives USING gin (request_body gin_trgm_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_conversation_archives_resp_text_trgm
    ON conversation_archives USING gin (response_text gin_trgm_ops);

-- 核对：四个分区父索引都应为有效，search_text 应已全部回填
SELECT s.idx, x.indisvalid AS valid
FROM (VALUES ('idx_audit_id_desc'), ('idx_audit_search_text_trgm'),
             ('idx_be_user_non_commit_event_id'), ('idx_br_user_key_time_id')) AS s(idx)
LEFT JOIN pg_index x ON x.indexrelid = to_regclass(s.idx)
ORDER BY 1;
SELECT count(*) AS audit_rows_without_search_text FROM audit_logs WHERE search_text = '';
