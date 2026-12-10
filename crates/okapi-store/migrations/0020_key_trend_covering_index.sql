-- /api/me/keys 的 7 天按密钥 Token 趋势（portal/key_trends.rs）只读 user_id / api_key_id / created_at
-- 与 prompt_tokens / completion_tokens。0019 的复合索引不带 token 列，大用户（一把 key 占本月分区七成行）
-- 上计划器宁可顺序扫整个月分区，每次把宽账单行（定价快照、用量明细 JSON）全读一遍：线上均值 185 ms、
-- 冷数据最慢 18 s。把两列 token 放进同一条索引的 INCLUDE，就能只扫索引（本地 1.6 万行分区：2736 页 → 90 页）。
-- 键列不变，门户日志 scope=key 的游标翻页照旧用它；账单行结算时一次写定，token 之后不再更新，
-- 加列不影响 HOT 更新，插入时维护的索引条数也不变。

DROP INDEX IF EXISTS idx_br_user_key_time_id;

CREATE INDEX idx_br_user_key_time_id
    ON billing_records (user_id, api_key_id, created_at DESC, id DESC)
    INCLUDE (prompt_tokens, completion_tokens);
