//! 模型别名（`model_aliases`）与用户级专属模型定价（`user_pricing`）持久化仓储。

use crate::StoreError;
use chrono::{DateTime, Utc};
use sqlx::PgPool;

#[derive(Debug, sqlx::FromRow)]
pub struct AliasRow {
    pub id: i64,
    pub pattern: String,
    pub target_model: String,
    pub priority: i32,
    pub enabled: bool,
}

pub async fn list_model_aliases(pg: &PgPool) -> Result<Vec<AliasRow>, StoreError> {
    let rows = sqlx::query_as::<_, AliasRow>(
        "SELECT id, pattern, target_model, priority, enabled \
         FROM model_aliases ORDER BY priority DESC, pattern ASC",
    )
    .fetch_all(pg)
    .await?;
    Ok(rows)
}

pub async fn model_exists(pg: &PgPool, model_name: &str) -> Result<bool, StoreError> {
    let exists: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM models WHERE model_name = $1)")
            .bind(model_name)
            .fetch_one(pg)
            .await?;
    Ok(exists)
}

pub async fn upsert_model_alias(
    pg: &PgPool,
    pattern: &str,
    target_model: &str,
    priority: i32,
    enabled: bool,
) -> Result<i64, StoreError> {
    let id: i64 = sqlx::query_scalar(
        "INSERT INTO model_aliases (pattern, target_model, priority, enabled) \
         VALUES ($1, $2, $3, $4) \
         ON CONFLICT (pattern) DO UPDATE SET \
           target_model = EXCLUDED.target_model, priority = EXCLUDED.priority, enabled = EXCLUDED.enabled \
         RETURNING id",
    )
    .bind(pattern)
    .bind(target_model)
    .bind(priority)
    .bind(enabled)
    .fetch_one(pg)
    .await?;
    Ok(id)
}

pub async fn delete_model_alias(pg: &PgPool, id: i64) -> Result<Option<String>, StoreError> {
    let pattern: Option<String> =
        sqlx::query_scalar("DELETE FROM model_aliases WHERE id = $1 RETURNING pattern")
            .bind(id)
            .fetch_optional(pg)
            .await?;
    Ok(pattern)
}

#[derive(Debug, sqlx::FromRow)]
pub struct UserPricingRow {
    pub id: i64,
    pub user_id: i64,
    pub model_name: String,
    pub override_kind: String,
    pub custom_model_ratio: Option<String>,
    pub custom_completion_ratio: Option<String>,
    pub custom_cache_ratio: Option<String>,
    pub custom_cache_write_ratio: Option<String>,
    pub custom_input_per_1m_micro: Option<i64>,
    pub custom_output_per_1m_micro: Option<i64>,
    pub reason: Option<String>,
    pub expires_at: Option<DateTime<Utc>>,
}

pub struct UpsertUserPricing<'a> {
    pub user_id: i64,
    pub model_id: i64,
    pub override_kind: &'a str,
    pub custom_model_ratio: Option<&'a str>,
    pub custom_completion_ratio: Option<&'a str>,
    pub custom_cache_ratio: Option<&'a str>,
    pub custom_cache_write_ratio: Option<&'a str>,
    pub custom_input_per_1m_micro: Option<i64>,
    pub custom_output_per_1m_micro: Option<i64>,
    pub reason: Option<&'a str>,
    pub expires_at: Option<DateTime<Utc>>,
}

pub async fn list_user_pricing(
    pg: &PgPool,
    user_id: i64,
) -> Result<Vec<UserPricingRow>, StoreError> {
    let rows = sqlx::query_as::<_, UserPricingRow>(
        "SELECT up.id, up.user_id, m.model_name, up.override_kind, \
                up.custom_model_ratio::text AS custom_model_ratio, \
                up.custom_completion_ratio::text AS custom_completion_ratio, \
                up.custom_cache_ratio::text AS custom_cache_ratio, \
                up.custom_cache_write_ratio::text AS custom_cache_write_ratio, \
                up.custom_input_per_1m_micro, up.custom_output_per_1m_micro, \
                up.reason, up.expires_at \
         FROM user_pricing up JOIN models m ON m.id = up.model_id \
         WHERE up.user_id = $1 ORDER BY m.model_name",
    )
    .bind(user_id)
    .fetch_all(pg)
    .await?;
    Ok(rows)
}

pub async fn active_user_exists(pg: &PgPool, user_id: i64) -> Result<bool, StoreError> {
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM users WHERE id = $1 AND deleted_at IS NULL)",
    )
    .bind(user_id)
    .fetch_one(pg)
    .await?;
    Ok(exists)
}

pub async fn model_id_by_name(pg: &PgPool, model_name: &str) -> Result<Option<i64>, StoreError> {
    let id: Option<i64> = sqlx::query_scalar("SELECT id FROM models WHERE model_name = $1")
        .bind(model_name)
        .fetch_optional(pg)
        .await?;
    Ok(id)
}

pub async fn upsert_user_pricing(
    pg: &PgPool,
    input: &UpsertUserPricing<'_>,
) -> Result<i64, StoreError> {
    let id: i64 = sqlx::query_scalar(
        r"INSERT INTO user_pricing (
              user_id, model_id, override_kind, custom_model_ratio, custom_completion_ratio,
              custom_cache_ratio, custom_cache_write_ratio, custom_input_per_1m_micro,
              custom_output_per_1m_micro, reason, expires_at
          ) VALUES (
              $1, $2, $3, ($4::text)::numeric, ($5::text)::numeric,
              ($6::text)::numeric, ($7::text)::numeric, $8, $9, $10, $11
          )
          ON CONFLICT (user_id, model_id) DO UPDATE SET
              override_kind = EXCLUDED.override_kind,
              custom_model_ratio = EXCLUDED.custom_model_ratio,
              custom_completion_ratio = EXCLUDED.custom_completion_ratio,
              custom_cache_ratio = EXCLUDED.custom_cache_ratio,
              custom_cache_write_ratio = EXCLUDED.custom_cache_write_ratio,
              custom_input_per_1m_micro = EXCLUDED.custom_input_per_1m_micro,
              custom_output_per_1m_micro = EXCLUDED.custom_output_per_1m_micro,
              reason = EXCLUDED.reason,
              expires_at = EXCLUDED.expires_at
          RETURNING id",
    )
    .bind(input.user_id)
    .bind(input.model_id)
    .bind(input.override_kind)
    .bind(input.custom_model_ratio)
    .bind(input.custom_completion_ratio)
    .bind(input.custom_cache_ratio)
    .bind(input.custom_cache_write_ratio)
    .bind(input.custom_input_per_1m_micro)
    .bind(input.custom_output_per_1m_micro)
    .bind(input.reason)
    .bind(input.expires_at)
    .fetch_one(pg)
    .await?;
    Ok(id)
}

pub async fn delete_user_pricing(
    pg: &PgPool,
    user_id: i64,
    model_name: &str,
) -> Result<bool, StoreError> {
    let affected = sqlx::query(
        "DELETE FROM user_pricing up USING models m \
         WHERE up.model_id = m.id AND up.user_id = $1 AND m.model_name = $2",
    )
    .bind(user_id)
    .bind(model_name)
    .execute(pg)
    .await?
    .rows_affected();
    Ok(affected > 0)
}
