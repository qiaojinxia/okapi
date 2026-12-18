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
