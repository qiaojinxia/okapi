-- Wave 1 性能索引与高周转表 HOT/autovacuum 调优：
-- 1. api_keys(member_user_id) 局部索引：消除 user_key_hashes / team_member_key_hashes 全表顺序扫描；
-- 2. billing_ch_batches 退避探测局部索引：将 has_backed_off_batches 退化堆扫降为 O(1) 索引探测；
-- 3. billing_records idx_br_user_time 补齐 id DESC 打破平局键，匹配 (created_at, id) 游标分页；
-- 4. billing_events 订阅窗口覆盖局部索引（WHERE pool = 1）：加速周/月限额滚窗汇总且对钱包零写开销；
-- 5. billing_outbox 卡滞恢复索引 (published_at, id)：加速 recover_published；
-- 6. 补齐 0023 遗漏的 3 张高频更新/插入删除表 fillfactor / autovacuum 参数（严禁给 users.balance_micro 建索引，保住 HOT 更新）。

CREATE INDEX IF NOT EXISTS idx_api_keys_member
    ON api_keys (member_user_id)
    WHERE member_user_id IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_ch_batches_backed_off
    ON billing_ch_batches (id)
    WHERE status = 0 AND retry_count > 0;

DROP INDEX IF EXISTS idx_br_user_time;
CREATE INDEX IF NOT EXISTS idx_br_user_time
    ON billing_records (user_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_be_sub_window_spend
    ON billing_events (user_id, created_at DESC)
    INCLUDE (delta_micro, event_type, actor)
    WHERE pool = 1;

CREATE INDEX IF NOT EXISTS idx_outbox_published_stalled
    ON billing_outbox (published_at, id)
    WHERE status = 1 AND stats_protocol = 1 AND ch_batch_id IS NULL;

ALTER TABLE channel_usage_windows SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.05);
ALTER TABLE billing_sync SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 1000);
ALTER TABLE billing_ch_events SET (autovacuum_vacuum_scale_factor = 0.05);
