//! 跨处理器复用的轻量单行只读点查（收口控制面重复手写 SQL，保持单一事实源）。
use serde_json::Value;
use sqlx::{FromRow, PgPool};

/// 查询未软删用户的角色；不存在或已软删时返回 `Ok(None)`（同时可替代存在性检查）。
pub async fn active_user_role(pool: &PgPool, user_id: i64) -> Result<Option<i16>, sqlx::Error> {
    sqlx::query_scalar("SELECT role FROM users WHERE id = $1 AND deleted_at IS NULL")
        .bind(user_id)
        .fetch_optional(pool)
        .await
}

#[derive(FromRow)]
pub struct ApiKeySecretRow {
    pub key_hash: String,
    pub key_ciphertext: Option<Vec<u8>>,
    pub key_prefix: String,
    pub name: Option<String>,
}

/// 按 `(id, user_id)` 读取未软删 API key 的密文与展示元数据（密钥复制与 Playground 代签共用）。
pub async fn api_key_secret_row(
    pool: &PgPool,
    id: i64,
    user_id: i64,
) -> Result<Option<ApiKeySecretRow>, sqlx::Error> {
    sqlx::query_as(
        "SELECT key_hash, key_ciphertext, key_prefix, name \
         FROM api_keys WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL",
    )
    .bind(id)
    .bind(user_id)
    .fetch_optional(pool)
    .await
}

#[derive(FromRow)]
pub struct ChannelCredentialRow {
    pub provider: String,
    pub api_base: Option<String>,
    pub model_mapping: Value,
    pub settings: Value,
    pub api_version: Option<String>,
    pub channel_key_id: i64,
    pub credential_ciphertext: Vec<u8>,
}

/// 读取未软删渠道的首条凭证（测活/拉模型优先启用 key；余额查询按 ID 升序取首条）。
pub async fn channel_primary_credential(
    pool: &PgPool,
    channel_id: i64,
    prefer_active: bool,
) -> Result<Option<ChannelCredentialRow>, sqlx::Error> {
    let sql = if prefer_active {
        "SELECT c.provider, c.api_base, c.model_mapping, c.settings, \
                NULLIF(c.settings ->> 'api_version', '') AS api_version, \
                ck.id AS channel_key_id, ck.credential_ciphertext \
         FROM channels c \
         JOIN channel_keys ck ON ck.channel_id = c.id \
         WHERE c.id = $1 AND c.deleted_at IS NULL \
         ORDER BY (ck.status = 1) DESC, ck.id \
         LIMIT 1"
    } else {
        "SELECT c.provider, c.api_base, c.model_mapping, c.settings, \
                NULLIF(c.settings ->> 'api_version', '') AS api_version, \
                ck.id AS channel_key_id, ck.credential_ciphertext \
         FROM channels c \
         JOIN channel_keys ck ON ck.channel_id = c.id \
         WHERE c.id = $1 AND c.deleted_at IS NULL \
         ORDER BY ck.id \
         LIMIT 1"
    };
    sqlx::query_as(sql)
        .bind(channel_id)
        .fetch_optional(pool)
        .await
}

#[derive(FromRow)]
pub struct ChannelPinTarget {
    pub provider: String,
    pub models: Value,
    pub model_mapping: Value,
    pub settings: Value,
    pub pools: Vec<String>,
    pub key_ok: bool,
}

/// 读取渠道点名测试 / 模型验真所需的模型列表、映射、配置、池归属与可选 `key_id` 归属校验。
pub async fn channel_pin_target(
    pool: &PgPool,
    channel_id: i64,
    key_id: Option<i64>,
) -> Result<Option<ChannelPinTarget>, sqlx::Error> {
    sqlx::query_as(
        "SELECT c.provider, c.models, c.model_mapping, c.settings, \
                COALESCE(array_agg(pc.pool_code::text) FILTER (WHERE pc.pool_code IS NOT NULL), '{}') AS pools, \
                $2::bigint IS NULL OR EXISTS ( \
                    SELECT 1 FROM channel_keys ck WHERE ck.channel_id = c.id AND ck.id = $2 \
                ) AS key_ok \
         FROM channels c \
         LEFT JOIN pool_channels pc ON pc.channel_id = c.id \
         WHERE c.id = $1 AND c.deleted_at IS NULL \
         GROUP BY c.id",
    )
    .bind(channel_id)
    .bind(key_id)
    .fetch_optional(pool)
    .await
}

/// 读取未软删 API key 的归属钱包用户 ID 与其角色（管理面防越权编辑同级/上级密钥）。
pub async fn api_key_owner_role(
    pool: &PgPool,
    key_id: i64,
) -> Result<Option<(i64, i16)>, sqlx::Error> {
    sqlx::query_as(
        "SELECT k.user_id, u.role
         FROM api_keys k
         JOIN users u ON u.id = k.user_id
         WHERE k.id = $1 AND k.deleted_at IS NULL",
    )
    .bind(key_id)
    .fetch_optional(pool)
    .await
}

/// 渠道池是否存在。
pub async fn channel_pool_exists(pool: &PgPool, pool_code: &str) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM channel_pools WHERE pool_code = $1)")
        .bind(pool_code)
        .fetch_one(pool)
        .await
}

/// 统计指定 ID 列表中实际存在的自定义管理角色数。
pub async fn count_admin_roles_by_ids(pool: &PgPool, ids: &[i64]) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar("SELECT COUNT(*)::bigint FROM admin_roles WHERE id = ANY($1)")
        .bind(ids)
        .fetch_one(pool)
        .await
}

/// 查询未软删渠道的 `provider` 标识。
pub async fn channel_provider(pool: &PgPool, id: i64) -> Result<Option<String>, sqlx::Error> {
    sqlx::query_scalar("SELECT provider FROM channels WHERE id = $1 AND deleted_at IS NULL")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// 查询渠道的模型列表 JSON（用于启停 key 时清理 Redis 模型冷却键）。
pub async fn channel_models_json(pool: &PgPool, id: i64) -> Result<Option<Value>, sqlx::Error> {
    sqlx::query_scalar("SELECT models FROM channels WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// 查询未软删渠道的 `provider` 与 `settings`（渠道 OAuth 发起前校验）。
pub async fn channel_provider_and_settings(
    pool: &PgPool,
    id: i64,
) -> Result<Option<(String, Value)>, sqlx::Error> {
    sqlx::query_as("SELECT provider, settings FROM channels WHERE id = $1 AND deleted_at IS NULL")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// 统计 `users` 表总行数（用于首启 setup 向导判断空库）。
pub async fn count_users(pool: &PgPool) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar("SELECT COUNT(*)::bigint FROM users")
        .fetch_one(pool)
        .await
}

/// 快速判断 `users` 表是否存在任意行（首元组命中即止，替代全表 `COUNT(*)`）。
pub async fn exists_any_user(pool: &PgPool) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM users)")
        .fetch_one(pool)
        .await
}

/// 按邀请码查找启用且未软删的邀请人用户 ID。
pub async fn active_user_by_aff_code(
    pool: &PgPool,
    aff_code: &str,
) -> Result<Option<i64>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT id FROM users WHERE aff_code = $1 AND deleted_at IS NULL AND status = 1",
    )
    .bind(aff_code)
    .fetch_optional(pool)
    .await
}

/// 在事务内读取未软删用户的邀请人 ID（支付核销返佣用）。
pub async fn user_inviter_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user_id: i64,
) -> Result<Option<i64>, sqlx::Error> {
    let row: Option<Option<i64>> =
        sqlx::query_scalar("SELECT inviter_id FROM users WHERE id = $1 AND deleted_at IS NULL")
            .bind(user_id)
            .fetch_optional(&mut **tx)
            .await?;
    Ok(row.flatten())
}

/// 读取 Turnstile 校验相关的 `settings` 文本键值（清空为 JSON `null` 时返回 `None`，避免整站注册 500）。
pub async fn turnstile_settings(
    pool: &PgPool,
) -> Result<Vec<(String, Option<String>)>, sqlx::Error> {
    sqlx::query_as(
        "SELECT key, value #>> '{}' FROM settings \
         WHERE key IN ('turnstile_secret', 'turnstile_verify_url')",
    )
    .fetch_all(pool)
    .await
}

/// 读取 MCP 写工具全局开关（默认关闭）。
pub async fn mcp_write_enabled(pool: &PgPool) -> bool {
    sqlx::query_scalar::<_, bool>(
        "SELECT COALESCE((value #>> '{}')::boolean, false) \
         FROM settings WHERE key = 'mcp_write_enabled'",
    )
    .fetch_optional(pool)
    .await
    .ok()
    .flatten()
    .unwrap_or(false)
}

/// PG 轻量探活。
pub async fn ping_pg(pool: &PgPool) -> bool {
    sqlx::query_scalar::<_, i32>("SELECT 1")
        .fetch_one(pool)
        .await
        .is_ok()
}

/// 待投递 outbox 积压条数。
pub async fn count_pending_outbox(pool: &PgPool) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar("SELECT COUNT(*)::bigint FROM billing_outbox WHERE status = 0")
        .fetch_one(pool)
        .await
}

/// 处于冷却期的非正常渠道 key 数量。
pub async fn count_cooling_channel_keys(pool: &PgPool) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT COUNT(*)::bigint FROM channel_keys WHERE status <> 1 AND cooldown_until > now()",
    )
    .fetch_one(pool)
    .await
}

/// 最新一条 outbox 事件的创建时间（分析新鲜度延迟估算用）。
pub async fn latest_outbox_created_at(
    pool: &PgPool,
) -> Result<Option<chrono::DateTime<chrono::Utc>>, sqlx::Error> {
    sqlx::query_scalar("SELECT created_at FROM billing_outbox ORDER BY id DESC LIMIT 1")
        .fetch_optional(pool)
        .await
}
