//! 用户自助门户 API key 仓储：列表、限速上限读取、原子轮换与删除前快照。

use crate::error::StoreError;
use crate::listing::{Page, Slice, count_unless_all, len_as_total};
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
    pub expires_at: Option<DateTime<Utc>>,
    pub last_used_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
}

/// 列出用户的非会话 API key（可选限定到委派的单把 key），一次取齐额度与限流字段。
pub async fn list_user_keys(
    pg: &PgPool,
    user_id: i64,
    delegated_key: Option<i64>,
    slice: Slice,
) -> Result<Page<PortalKeyRow>, StoreError> {
    let (data, total) = tokio::try_join!(
        sqlx::query_as::<_, PortalKeyRow>(
            r"
            SELECT id, name, key_prefix, status, used_micro,
                   quota_mode, quota_micro, daily_quota_micro, monthly_quota_micro,
                   rpm_limit, tpm_limit, rpd_limit, daily_token_limit, max_concurrency,
                   model_allowlist, group_override, ip_allowlist,
                   expires_at, last_used_at, created_at
            FROM api_keys
            WHERE user_id = $1 AND deleted_at IS NULL AND session_hash IS NULL
              AND ($4::bigint IS NULL OR id = $4)
            ORDER BY id
            LIMIT $2 OFFSET $3
            ",
        )
        .bind(user_id)
        .bind(slice.limit)
        .bind(slice.offset)
        .bind(delegated_key)
        .fetch_all(pg),
        count_unless_all(
            slice,
            sqlx::query_scalar::<_, i64>(
                r"SELECT COUNT(*)::bigint FROM api_keys
                  WHERE user_id = $1 AND deleted_at IS NULL AND session_hash IS NULL
                    AND ($2::bigint IS NULL OR id = $2)",
            )
            .bind(user_id)
            .bind(delegated_key)
            .fetch_one(pg),
        ),
    )?;
    let total = total.unwrap_or_else(|| len_as_total(data.len()));
    Ok(Page { data, total })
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
