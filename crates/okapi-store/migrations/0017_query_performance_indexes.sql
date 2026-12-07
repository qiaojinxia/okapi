-- 查询性能优化索引（Phase 3）：
-- 1. 启用 pg_trgm 为管理端 `%keyword%` ILIKE 搜索提供 GIN 倒排索引，消除全表顺序扫描；
-- 2. 为 channels.models (JSONB) 建 GIN 索引加速路由候选与资产清点的 `@>` / `?` 模型匹配；
-- 3. 补齐外键统计与大表倒序游标分页（id DESC / status）缺失索引。
-- 注：sqlx 迁移运行在事务内，不能直接写 CONCURRENTLY；超大规模站点可先手工建同名 CONCURRENTLY 索引，
-- 此处 IF NOT EXISTS 会幂等跳过。

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 1. 渠道模型路由与资产清点（channels.models @> / ?）
CREATE INDEX IF NOT EXISTS idx_channels_models_gin
    ON channels USING gin (models)
    WHERE deleted_at IS NULL AND status = 1;

-- 2. 管理端 / 审计模糊检索（%keyword% ILIKE）Trigram GIN 索引
CREATE INDEX IF NOT EXISTS idx_users_username_trgm
    ON users USING gin (username gin_trgm_ops)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_users_email_trgm
    ON users USING gin (email gin_trgm_ops)
    WHERE deleted_at IS NULL AND email IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_api_keys_name_trgm
    ON api_keys USING gin (name gin_trgm_ops)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_channels_name_trgm
    ON channels USING gin (name gin_trgm_ops)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_channels_api_base_trgm
    ON channels USING gin (api_base gin_trgm_ops)
    WHERE deleted_at IS NULL AND api_base IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_models_name_trgm
    ON models USING gin (model_name gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_models_display_trgm
    ON models USING gin (display_name gin_trgm_ops)
    WHERE display_name IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_proxies_name_trgm
    ON proxies USING gin (name gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_proxies_host_trgm
    ON proxies USING gin (host gin_trgm_ops);

-- 审计父表（分区表）索引会自动传播到全部现存及未来月分区
CREATE INDEX IF NOT EXISTS idx_audit_actor_trgm
    ON audit_logs USING gin (actor gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_audit_action_trgm
    ON audit_logs USING gin (action gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_audit_target_trgm
    ON audit_logs USING gin (target gin_trgm_ops)
    WHERE target IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_audit_trace_trgm
    ON audit_logs USING gin (trace_id gin_trgm_ops)
    WHERE trace_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_audit_ua_trgm
    ON audit_logs USING gin (user_agent gin_trgm_ops)
    WHERE user_agent IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_audit_id_desc
    ON audit_logs (id DESC);

-- 3. 缺失外键统计索引与大表 Keyset 游标分页索引
CREATE INDEX IF NOT EXISTS idx_redemption_plan
    ON redemption_codes (plan_id)
    WHERE plan_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_redemption_status_id
    ON redemption_codes (status, id DESC);

CREATE INDEX IF NOT EXISTS idx_user_sub_plan_active
    ON user_subscriptions (plan_id)
    WHERE status = 1;

CREATE INDEX IF NOT EXISTS idx_api_keys_pool_override
    ON api_keys (pool_override)
    WHERE deleted_at IS NULL AND pool_override IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_api_keys_active_id
    ON api_keys (id DESC)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_users_active_id
    ON users (id DESC)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_billing_dlq_pending
    ON billing_dlq (id)
    WHERE status = 0;

CREATE INDEX IF NOT EXISTS idx_user_groups_code
    ON user_groups (group_code);

CREATE INDEX IF NOT EXISTS idx_price_groups_pool
    ON price_groups (pool_code);

CREATE INDEX IF NOT EXISTS idx_channel_pools_fallback
    ON channel_pools (fallback_pool_code)
    WHERE fallback_pool_code IS NOT NULL;
