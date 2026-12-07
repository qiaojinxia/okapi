//! `/v1/videos` 异步视频任务仓储：用户任务映射、终态流转、退款认领与后台轮询抢占。

use crate::error::StoreError;
use chrono::{DateTime, Utc};
use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

/// 在结算事务内幂等登记一条异步视频任务映射。
pub async fn record_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    user_id: i64,
    task_id: &str,
    request_id: Uuid,
    channel_key_id: i64,
) -> Result<(), StoreError> {
    sqlx::query(
        "INSERT INTO video_tasks (user_id, task_id, request_id, channel_key_id) \
         VALUES ($1, $2, $3, $4) ON CONFLICT (request_id) DO NOTHING",
    )
    .bind(user_id)
    .bind(task_id)
    .bind(request_id)
    .bind(channel_key_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

#[derive(Debug, sqlx::FromRow)]
pub struct VideoTaskRef {
    pub channel_key_id: i64,
    pub state: String,
}

/// 按 `(user_id, task_id)` 查找视频任务对应的渠道 key 与当前状态。
pub async fn find_for_user(
    pg: &PgPool,
    user_id: i64,
    task_id: &str,
) -> Result<Option<VideoTaskRef>, StoreError> {
    let row = sqlx::query_as::<_, VideoTaskRef>(
        "SELECT channel_key_id, state FROM video_tasks WHERE user_id = $1 AND task_id = $2",
    )
    .bind(user_id)
    .bind(task_id)
    .fetch_optional(pg)
    .await?;
    Ok(row)
}

/// 将 `pending` 状态的视频任务标记为已完成（已退款/退款中不会被覆盖）。
pub async fn mark_completed(pg: &PgPool, user_id: i64, task_id: &str) -> Result<(), StoreError> {
    sqlx::query(
        "UPDATE video_tasks SET state = 'completed', updated_at = now() \
         WHERE user_id = $1 AND task_id = $2 AND state = 'pending'",
    )
    .bind(user_id)
    .bind(task_id)
    .execute(pg)
    .await?;
    Ok(())
}

/// 幂等认领需要退款的视频任务（`pending` 或 `refund_pending`），返回用于退款的 `request_id`。
pub async fn claim_refund_pending(
    pg: &PgPool,
    user_id: i64,
    task_id: &str,
) -> Result<Option<Uuid>, StoreError> {
    let request_id = sqlx::query_scalar::<_, Uuid>(
        "UPDATE video_tasks SET state = 'refund_pending', updated_at = now() \
         WHERE user_id = $1 AND task_id = $2 AND state IN ('pending', 'refund_pending') \
         RETURNING request_id",
    )
    .bind(user_id)
    .bind(task_id)
    .fetch_optional(pg)
    .await?;
    Ok(request_id)
}

/// 账本退款完成后将 `refund_pending` 任务推进至 `refunded`。
pub async fn mark_refunded(pg: &PgPool, user_id: i64, task_id: &str) -> Result<(), StoreError> {
    sqlx::query(
        "UPDATE video_tasks SET state = 'refunded', updated_at = now() \
         WHERE user_id = $1 AND task_id = $2 AND state = 'refund_pending'",
    )
    .bind(user_id)
    .bind(task_id)
    .execute(pg)
    .await?;
    Ok(())
}

#[derive(Debug, sqlx::FromRow)]
pub struct PollVideoTaskRow {
    pub user_id: i64,
    pub task_id: String,
    pub channel_key_id: i64,
    pub created_at: DateTime<Utc>,
    pub state: String,
}

/// 抢占一批到点待轮询的视频任务并顺延 `next_poll_at` 1 分钟，避免同轮重复抓取。
pub async fn claim_poll_batch(
    pg: &PgPool,
    limit: i64,
) -> Result<Vec<PollVideoTaskRow>, StoreError> {
    let rows = sqlx::query_as::<_, PollVideoTaskRow>(
        "UPDATE video_tasks SET next_poll_at = now() + interval '1 minute' \
         WHERE (user_id, task_id) IN ( \
             SELECT user_id, task_id FROM video_tasks \
             WHERE state IN ('pending', 'refund_pending') AND next_poll_at <= now() \
             ORDER BY next_poll_at LIMIT $1 FOR UPDATE SKIP LOCKED \
         ) \
         RETURNING user_id, task_id, channel_key_id, created_at, state",
    )
    .bind(limit)
    .fetch_all(pg)
    .await?;
    Ok(rows)
}
