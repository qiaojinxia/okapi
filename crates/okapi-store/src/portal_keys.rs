//! 用户自助门户 API key 仓储：列表、限速上限读取、原子轮换与删除前快照。

use crate::error::StoreError;
use crate::listing::{Page, Slice, like_pattern};
use chrono::{DateTime, Utc};
use serde_json::Value;
use sqlx::PgPool;

#[derive(Debug, sqlx::FromRow)]
pub struct PortalKeyRow {
    pub id: i64,
    pub name: String,
    pub key_prefix: String,
    pub status: i16,
    pub used_micro: i64,
    pub quota_mode: i16,
    pub quota_micro: Option<i64>,
    pub daily_quota_micro: Option<i64>,
    pub monthly_quota_micro: Option<i64>,
    pub rpm_limit: Option<i32>,
    pub tpm_limit: Option<i32>,
    pub rpd_limit: Option<i32>,
    pub daily_token_limit: Option<i64>,
    pub max_concurrency: Option<i32>,
    pub model_allowlist: Option<Value>,
    pub group_override: Option<String>,
    pub ip_allowlist: Option<Value>,
    pub scopes: Option<Value>,
    pub expires_at: Option<DateTime<Utc>>,
    pub last_used_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
}

/// 列出用户的非会话 API key（可选限定到委派的单把 key），一次取齐额度与限流字段。
pub async fn list_user_keys(
    pg: &PgPool,
    user_id: i64,
    delegated_key: Option<i64>,
    query: Option<&str>,
    slice: Slice,
) -> Result<(Page<PortalKeyRow>, bool), StoreError> {
    let pattern = like_pattern(query);
    let (data, (total, has_usage)) = tokio::try_join!(
        sqlx::query_as::<_, PortalKeyRow>(
            r"
            SELECT id, name, key_prefix, status, used_micro,
                   quota_mode, quota_micro, daily_quota_micro, monthly_quota_micro,
                   rpm_limit, tpm_limit, rpd_limit, daily_token_limit, max_concurrency,
                   model_allowlist, group_override, ip_allowlist, scopes,
                   expires_at, last_used_at, created_at
            FROM api_keys
            WHERE user_id = $1 AND deleted_at IS NULL AND session_hash IS NULL
              AND ($2::bigint IS NULL OR id = $2)
              AND ($3::text IS NULL OR name ILIKE $3 OR key_prefix ILIKE $3 OR group_override ILIKE $3)
            ORDER BY id
            LIMIT $4 OFFSET $5
            ",
        )
        .bind(user_id)
        .bind(delegated_key)
        .bind(pattern.as_deref())
        .bind(slice.limit)
        .bind(slice.offset)
        .fetch_all(pg),
        sqlx::query_as::<_, (i64, bool)>(
            r"SELECT COUNT(*) FILTER (WHERE $3::text IS NULL OR name ILIKE $3
                        OR key_prefix ILIKE $3 OR group_override ILIKE $3),
                     COALESCE(BOOL_OR(last_used_at IS NOT NULL OR used_micro > 0), false)
              FROM api_keys
              WHERE user_id = $1 AND deleted_at IS NULL AND session_hash IS NULL
                AND ($2::bigint IS NULL OR id = $2)",
        )
        .bind(user_id)
        .bind(delegated_key)
        .bind(pattern.as_deref())
        .fetch_one(pg),
    )?;
    Ok((Page { data, total }, has_usage))
}

#[derive(Debug, sqlx::FromRow)]
pub struct RateCapsRow {
    pub rpm_limit: Option<i32>,
    pub tpm_limit: Option<i32>,
    pub rpd_limit: Option<i32>,
    pub daily_token_limit: Option<i64>,
    pub max_concurrency: Option<i32>,
}

/// 读取用户单把活跃 key 的现有限速/并发上限（供自助面「只允许收紧」校验）。
pub async fn load_rate_caps(
    pg: &PgPool,
    user_id: i64,
    key_id: i64,
) -> Result<Option<RateCapsRow>, StoreError> {
    let row = sqlx::query_as::<_, RateCapsRow>(
        "SELECT rpm_limit, tpm_limit, rpd_limit, daily_token_limit, max_concurrency \
         FROM api_keys WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL",
    )
    .bind(key_id)
    .bind(user_id)
    .fetch_optional(pg)
    .await?;
    Ok(row)
}

pub struct RotateKeyInput<'a> {
    pub key_id: i64,
    pub user_id: i64,
    pub new_hash: &'a str,
    pub new_prefix: &'a str,
    pub ciphertext: Option<&'a [u8]>,
}

/// 原子轮换非会话 API key 的哈希/前缀/密文，返回被替换的旧 `key_hash` 供缓存失效。
pub async fn rotate_user_key(
    pg: &PgPool,
    input: &RotateKeyInput<'_>,
) -> Result<Option<String>, StoreError> {
    let old_hash: Option<String> = sqlx::query_scalar(
        r"WITH prev AS (
              SELECT id, key_hash FROM api_keys
              WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL AND session_hash IS NULL
          )
          UPDATE api_keys k
          SET key_hash = $3, key_prefix = $4, key_ciphertext = $5
          FROM prev
          WHERE k.id = prev.id
          RETURNING prev.key_hash",
    )
    .bind(input.key_id)
    .bind(input.user_id)
    .bind(input.new_hash)
    .bind(input.new_prefix)
    .bind(input.ciphertext)
    .fetch_optional(pg)
    .await?;
    Ok(old_hash)
}

#[derive(Debug, sqlx::FromRow)]
pub struct KeySnapshot {
    pub name: String,
    pub key_prefix: String,
}

/// 删除前读取 key 名称与前缀用于审计记录。
pub async fn key_snapshot(
    pg: &PgPool,
    user_id: i64,
    key_id: i64,
) -> Result<Option<KeySnapshot>, StoreError> {
    let row = sqlx::query_as::<_, KeySnapshot>(
        "SELECT name, key_prefix FROM api_keys \
         WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL",
    )
    .bind(key_id)
    .bind(user_id)
    .fetch_optional(pg)
    .await?;
    Ok(row)
}

/// 汇总用户名下所有未删除 API key 的累计消费（micro-USD，供兼容余额查询端点使用）。
pub async fn sum_user_key_usage(pg: &PgPool, user_id: i64) -> Result<i64, StoreError> {
    let used = sqlx::query_scalar::<_, i64>(
        "SELECT COALESCE(SUM(used_micro), 0)::bigint \
         FROM api_keys WHERE user_id = $1 AND deleted_at IS NULL",
    )
    .bind(user_id)
    .fetch_one(pg)
    .await?;
    Ok(used)
}

/// 签发新的 Web 会话绑定 API key，并同事务作废同一会话旧 key 及已过期会话遗留 key。
/// 返回 `(新 key_id, 被吊销的旧 key_hash 列表)` 供调用方清理鉴权缓存。
pub async fn issue_session_api_key(
    pg: &PgPool,
    user_id: i64,
    session_hash: &str,
    live_session_hashes: &[String],
    key_hash: &str,
    key_prefix: &str,
    name: &str,
) -> Result<(i64, Vec<String>), StoreError> {
    let mut tx = pg.begin().await?;
    let revoked: Vec<String> = sqlx::query_scalar(
        "UPDATE api_keys SET deleted_at = now() \
         WHERE user_id = $1 AND session_hash IS NOT NULL AND deleted_at IS NULL \
           AND (session_hash = $2 OR (cardinality($3::text[]) > 0 AND NOT (session_hash = ANY($3)))) \
         RETURNING key_hash",
    )
    .bind(user_id)
    .bind(session_hash)
    .bind(live_session_hashes)
    .fetch_all(&mut *tx)
    .await?;
    let key_id: i64 = sqlx::query_scalar(
        "INSERT INTO api_keys (user_id, key_hash, key_prefix, name, session_hash) \
         VALUES ($1, $2, $3, $4, $5) RETURNING id",
    )
    .bind(user_id)
    .bind(key_hash)
    .bind(key_prefix)
    .bind(name)
    .bind(session_hash)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok((key_id, revoked))
}

pub struct NewUserApiKey<'a> {
    pub user_id: i64,
    pub key_hash: &'a str,
    pub key_prefix: &'a str,
    pub name: &'a str,
    pub expires_at: Option<chrono::DateTime<chrono::Utc>>,
    pub model_allowlist: Option<&'a serde_json::Value>,
    pub group_override: Option<&'a str>,
    pub ip_allowlist: Option<&'a serde_json::Value>,
    pub scopes: Option<&'a serde_json::Value>,
    pub key_ciphertext: Option<&'a [u8]>,
    pub quota_micro: Option<i64>,
    pub daily_quota_micro: Option<i64>,
    pub monthly_quota_micro: Option<i64>,
    pub rpm_limit: Option<i32>,
    pub tpm_limit: Option<i32>,
    pub rpd_limit: Option<i32>,
    pub daily_token_limit: Option<i64>,
    pub max_concurrency: Option<i32>,
}

/// 创建用户普通 API key 并返回主键 ID。
pub async fn create_user_api_key(pg: &PgPool, input: NewUserApiKey<'_>) -> Result<i64, StoreError> {
    let key_id = sqlx::query_scalar::<_, i64>(
        r"INSERT INTO api_keys (
              user_id, key_hash, key_prefix, name, expires_at, model_allowlist, group_override,
              ip_allowlist, scopes, key_ciphertext, quota_mode, quota_micro, daily_quota_micro,
              monthly_quota_micro, rpm_limit, tpm_limit, rpd_limit, daily_token_limit, max_concurrency
          )
          VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8, $18, $9,
              CASE WHEN $10::bigint IS NULL THEN 0 ELSE 1 END,
              $10, $11, $12, $13, $14, $15, $16, $17
          ) RETURNING id",
    )
    .bind(input.user_id)
    .bind(input.key_hash)
    .bind(input.key_prefix)
    .bind(input.name)
    .bind(input.expires_at)
    .bind(input.model_allowlist)
    .bind(input.group_override)
    .bind(input.ip_allowlist)
    .bind(input.key_ciphertext)
    .bind(input.quota_micro)
    .bind(input.daily_quota_micro)
    .bind(input.monthly_quota_micro)
    .bind(input.rpm_limit)
    .bind(input.tpm_limit)
    .bind(input.rpd_limit)
    .bind(input.daily_token_limit)
    .bind(input.max_concurrency)
    .bind(input.scopes)
    .fetch_one(pg)
    .await?;
    Ok(key_id)
}

/// 批量按 UTC 日聚合指定密钥区间内的 token 用量（供门户密钥 7 天趋势图使用）。
pub async fn key_token_trends(
    pg: &PgPool,
    user_id: i64,
    key_ids: &[i64],
    start: chrono::NaiveDate,
    end: chrono::NaiveDate,
) -> Result<Vec<(i64, chrono::NaiveDate, i64)>, sqlx::Error> {
    sqlx::query_as(
        "SELECT api_key_id, (created_at AT TIME ZONE 'UTC')::date AS day, \
                SUM(prompt_tokens::bigint + completion_tokens::bigint)::bigint AS tokens \
         FROM billing_records \
         WHERE user_id = $1 AND api_key_id = ANY($2) \
           AND created_at >= ($3::date::timestamp AT TIME ZONE 'UTC') \
           AND created_at < ($4::date::timestamp AT TIME ZONE 'UTC') \
         GROUP BY api_key_id, day",
    )
    .bind(user_id)
    .bind(key_ids)
    .bind(start)
    .bind(end)
    .fetch_all(pg)
    .await
}
