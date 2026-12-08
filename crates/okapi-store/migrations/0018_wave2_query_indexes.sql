-- 查询性能优化（Wave 2）：
-- 1. 修复 audit_logs 关键词检索 `OR COALESCE(detail::text, '') ILIKE` 导致 5 个单列 GIN 索引全部失效的规划缺陷：
--    新增 search_text 汇总列（触发器自动同步 actor/action/target/trace_id/user_agent/detail::text），
--    移除 0017 的 5 个单列审计 GIN 索引（写放大降 5 倍），改建单列 idx_audit_search_text_trgm 索引。
-- 2. 为 conversation_archives 的 PG 降级搜索（model / request_body / response_text ILIKE）补齐 pg_trgm GIN 索引。
-- 注：PostgreSQL 13+ 对分区父表 audit_logs 的 ALTER TABLE / CREATE TRIGGER / CREATE INDEX
-- 会自动传播到全部现存与未来月分区。

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 1. audit_logs 统一全文模糊检索列 + 单 GIN 索引
ALTER TABLE audit_logs
    ADD COLUMN IF NOT EXISTS search_text text NOT NULL DEFAULT '';

-- 先删除 0017 的 5 个单列审计 trigram 索引，避免回填 UPDATE 触发无意义的 5 倍 GIN 维护开销
DROP INDEX IF EXISTS idx_audit_actor_trgm;
DROP INDEX IF EXISTS idx_audit_action_trgm;
DROP INDEX IF EXISTS idx_audit_target_trgm;
DROP INDEX IF EXISTS idx_audit_trace_trgm;
DROP INDEX IF EXISTS idx_audit_ua_trgm;

UPDATE audit_logs
SET search_text = concat_ws(
    E'\n',
    actor,
    action,
    target,
    trace_id,
    user_agent,
    detail::text
)
WHERE search_text = '';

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

CREATE INDEX IF NOT EXISTS idx_audit_search_text_trgm
    ON audit_logs USING gin (search_text gin_trgm_ops);

-- 2. conversation_archives PG 降级模糊搜索 Trigram GIN 索引
CREATE INDEX IF NOT EXISTS idx_conversation_archives_model_trgm
    ON conversation_archives USING gin (model gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_conversation_archives_req_body_trgm
    ON conversation_archives USING gin (request_body gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_conversation_archives_resp_text_trgm
    ON conversation_archives USING gin (response_text gin_trgm_ops);
