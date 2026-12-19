-- Wave 2 写入与查询性能优化索引及热表 HOT 参数：
-- 1. billing_events 覆盖索引 (user_id, pool) INCLUDE (delta_micro)：配合集合聚合 reconcile_page /
--    load_user_balance_totals_in 消除全历史分区堆表顺序扫描，转为 Index Only Scan；
-- 2. billing_events 局部索引 (user_id, created_at DESC) WHERE event_type <> 'commit'：
--    加速 operations::replayed 7 天幂等查重（兼容 0 额 credit），跳过 >99.9% commit 事件；
-- 3. billing_ch_batches 已完成清理索引 (completed_at) WHERE status = 1（支撑 prune_delivery）；
-- 4. 修正 idx_channels_pinned_sort 的 NULLS LAST 排序，与管理端列表查询严格对齐；
-- 5. 为 30s / 5m 定时巡检补齐局部索引（channel_keys 冷却恢复、users 余额到期、api_keys 到期）；
-- 6. 删除冗余索引 idx_user_checkins_user_date（被 uq_user_checkin_day 覆盖）与
--    idx_audit_created_id（查询统一按 id DESC 走 idx_audit_id_desc）；
-- 7. 为高频就地更新表设置 fillfactor = 75 与 autovacuum_vacuum_scale_factor = 0.05，
--    启用 PostgreSQL HOT 更新以降低索引写放大与死元组膨胀。
-- 注：PostgreSQL 13+ 对分区父表的 CREATE/DROP INDEX 会自动传播到全部现存与未来月分区。

CREATE INDEX IF NOT EXISTS idx_be_user_pool_delta
    ON billing_events (user_id, pool) INCLUDE (delta_micro);

CREATE INDEX IF NOT EXISTS idx_be_user_non_commit_time
    ON billing_events (user_id, created_at DESC)
    WHERE event_type <> 'commit';

CREATE INDEX IF NOT EXISTS idx_bcb_completed_at
    ON billing_ch_batches (completed_at)
    WHERE status = 1;

DROP INDEX IF EXISTS idx_channels_pinned_sort;
CREATE INDEX IF NOT EXISTS idx_channels_pinned_sort
    ON channels ((pinned_at IS NOT NULL) DESC, pinned_at DESC NULLS LAST, priority DESC, id)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_ck_cooldown_recover
    ON channel_keys (cooldown_until, id)
    WHERE status IN (2, 3, 4, 6);

CREATE INDEX IF NOT EXISTS idx_users_balance_expiry
    ON users (balance_expires_at, id)
    WHERE balance_expires_at IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_ak_expiry_active
    ON api_keys (expires_at, id)
    WHERE deleted_at IS NULL AND status = 1 AND session_hash IS NULL AND expires_at IS NOT NULL;

DROP INDEX IF EXISTS idx_user_checkins_user_date;
DROP INDEX IF EXISTS idx_audit_created_id;

ALTER TABLE users SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.05);
ALTER TABLE api_keys SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.05);
ALTER TABLE channel_token_totals SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.05);
ALTER TABLE channel_usage_buckets SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.05);
ALTER TABLE billing_ch_batches SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.05);
