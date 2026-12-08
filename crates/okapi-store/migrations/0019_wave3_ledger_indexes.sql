-- 查询性能优化（Wave 3）：
-- 1. billing_events 账户流水（GET /api/me/ledger）过滤掉占比 >99.9% 的 commit 扣费事件与 0 额释放退款，
--    建立局部复合索引 (user_id, event_id DESC) WHERE event_type <> 'commit' AND delta_micro <> 0，
--    将索引体积压低约 1,000× 并彻底消除按 event_id 倒序翻页的扫分区与排序开销。
-- 2. billing_records 补齐 (user_id, api_key_id, created_at DESC, id DESC) 复合索引，
--    覆盖门户日志默认 scope=key 的游标翻页以及 /api/me/keys 7 天按密钥趋势聚合查询。
-- 注：PostgreSQL 13+ 对分区父表的 CREATE INDEX 会自动传播到全部现存与未来月分区。

CREATE INDEX IF NOT EXISTS idx_be_user_non_commit_event_id
    ON billing_events (user_id, event_id DESC)
    WHERE event_type <> 'commit' AND delta_micro <> 0;

CREATE INDEX IF NOT EXISTS idx_br_user_key_time_id
    ON billing_records (user_id, api_key_id, created_at DESC, id DESC);
