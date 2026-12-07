//! Worker 通知与运维巡检所需的只读配置 / 阈值 / 积压查询仓储。

use crate::StoreError;
use serde_json::Value;
use sqlx::PgPool;

pub async fn notify_channels_config(pg: &PgPool) -> Result<Option<Value>, StoreError> {
    let value =
        sqlx::query_scalar::<_, Value>("SELECT value FROM settings WHERE key = 'notify_channels'")
            .fetch_optional(pg)
            .await?;
    Ok(value)
}

pub async fn site_name(pg: &PgPool) -> Result<Option<String>, StoreError> {
    let name = sqlx::query_scalar::<_, Option<String>>(
        "SELECT value #>> '{}' FROM settings WHERE key = 'site_name'",
    )
    .fetch_optional(pg)
    .await?
    .flatten();
    Ok(name)
}

pub async fn balance_low_threshold_micro(pg: &PgPool) -> Result<i64, StoreError> {
    let threshold = sqlx::query_scalar::<_, Option<i64>>(
        "SELECT (value #>> '{}')::bigint FROM settings WHERE key = 'balance_low_threshold_micro'",
    )
    .fetch_optional(pg)
    .await?
    .flatten()
    .unwrap_or(0);
    Ok(threshold)
}

/// 余额低于阈值的非负活跃用户 `(user_id, balance_micro)`，按余额降序 + id 降序稳定排序。
pub async fn list_low_balance_users(
    pg: &PgPool,
    threshold_micro: i64,
    limit: i64,
) -> Result<Vec<(i64, i64)>, StoreError> {
    let rows: Vec<(i64, i64)> = sqlx::query_as(
        "SELECT id, balance_micro FROM users \
         WHERE deleted_at IS NULL AND balance_micro < $1 AND balance_micro >= 0 \
         ORDER BY balance_micro DESC, id DESC LIMIT $2",
    )
    .bind(threshold_micro)
    .bind(limit)
    .fetch_all(pg)
    .await?;
    Ok(rows)
}

pub async fn pending_dlq_count(pg: &PgPool) -> Result<i64, StoreError> {
    let count =
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*)::bigint FROM billing_dlq WHERE status = 0")
            .fetch_one(pg)
            .await?;
    Ok(count)
}

/// 当前处于冷却 / 受限 / 凭证失效状态的 channel key 数（人工 banned 不计入）。
pub async fn count_cooling_keys(pg: &PgPool) -> Result<i64, StoreError> {
    let count = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*)::bigint FROM channel_keys WHERE status IN (2, 3, 4, 6)",
    )
    .fetch_one(pg)
    .await?;
    Ok(count)
}

/// 抽样处于冷却 / 受限 / 凭证失效状态的 channel key ID（用于告警载荷展示）。
pub async fn sample_cooling_key_ids(pg: &PgPool, limit: i64) -> Result<Vec<i64>, StoreError> {
    let ids = sqlx::query_scalar::<_, i64>(
        "SELECT id FROM channel_keys WHERE status IN (2, 3, 4, 6) ORDER BY id LIMIT $1",
    )
    .bind(limit)
    .fetch_all(pg)
    .await?;
    Ok(ids)
}
