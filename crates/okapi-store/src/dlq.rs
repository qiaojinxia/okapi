//! 死信队列（`billing_dlq`）检索、批量重投、丢弃与写入持久化仓储。

use crate::StoreError;
use chrono::{DateTime, Utc};
use serde_json::Value;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

#[derive(Debug, sqlx::FromRow)]
pub struct DlqRow {
    pub id: i64,
    pub source: String,
    /// 表里可空（`billing_dlq.error text`）：写成 `String` 时一行空值就让整页解码失败、`/admin/dlq` 回 500
    pub error: Option<String>,
    pub retry_count: i32,
    pub status: i16,
    pub created_at: DateTime<Utc>,
    pub resolved_at: Option<DateTime<Utc>>,
    pub resolved_by: Option<i64>,
    pub request_id: Option<String>,
    pub user_id: Option<String>,
    pub model: Option<String>,
    pub amount_micro: Option<String>,
    pub ch_batch_id: Option<Uuid>,
    pub event_key: Option<String>,
    pub batch_size: Option<i32>,
}

pub async fn list(
    pg: &PgPool,
    include_resolved: bool,
    limit: i64,
    batch_id: Option<Uuid>,
) -> Result<Vec<DlqRow>, StoreError> {
    let rows = sqlx::query_as::<_, DlqRow>(
        r"SELECT id, source, error, retry_count, status, created_at, resolved_at, resolved_by,
                 payload->>'request_id' AS request_id,
                 payload->>'user_id' AS user_id,
                 payload->>'model' AS model,
                 payload->>'amount_micro' AS amount_micro,
                 ch_batch_id, event_key,
                 (SELECT event_count FROM billing_ch_batches b WHERE b.id = billing_dlq.ch_batch_id) AS batch_size
          FROM billing_dlq
          WHERE ($1::boolean OR status = 0) AND ($3::uuid IS NULL OR ch_batch_id = $3)
          ORDER BY id DESC LIMIT $2",
    )
    .bind(include_resolved)
    .bind(limit)
    .bind(batch_id)
    .fetch_all(pg)
    .await?;
    Ok(rows)
}

#[derive(Debug, Clone, Copy)]
pub struct DiscardOutcome {
    pub discarded: i64,
    pub partial_batch: bool,
}

/// 标记死信为已丢弃；若选中了某个冻结批次的部分成员则拒绝修改并返回 `partial_batch = true`。
pub async fn discard(
    pg: &PgPool,
    ids: &[i64],
    resolved_by: i64,
) -> Result<DiscardOutcome, StoreError> {
    let (discarded, partial_batch): (i64, bool) = sqlx::query_as(
        r"WITH locked_batches AS MATERIALIZED (
              SELECT id FROM billing_ch_batches WHERE status=2 AND id IN (
                  SELECT ch_batch_id FROM billing_dlq WHERE id=ANY($1) AND status=0
              ) ORDER BY id FOR UPDATE
          ), blocked AS (
              SELECT EXISTS(SELECT 1 FROM billing_dlq WHERE status=0
                  AND ch_batch_id IN (SELECT id FROM locked_batches) AND NOT(id=ANY($1))) AS partial
          ), upd AS (
              UPDATE billing_dlq SET status = 2, resolved_at = now(), resolved_by = $2
              WHERE status=0 AND id=ANY($1) AND NOT(SELECT partial FROM blocked)
              RETURNING 1
          ) SELECT COUNT(*)::bigint, (SELECT partial FROM blocked) FROM upd",
    )
    .bind(ids)
    .bind(resolved_by)
    .fetch_one(pg)
    .await?;
    Ok(DiscardOutcome {
        discarded,
        partial_batch,
    })
}

pub struct Requeued {
    pub count: i64,
    pub dlq_ids: Vec<i64>,
    pub batch_ids: Vec<Uuid>,
}

/// 重投死信：冻结批次整体恢复原 token/行；旧 DLQ 重入 `billing_outbox` 并保留原 `topic`。
pub async fn requeue(pg: &PgPool, ids: &[i64]) -> Result<Requeued, StoreError> {
    let (count, dlq_ids, batch_ids): (i64, Vec<i64>, Vec<Uuid>) = sqlx::query_as(
        r"
        WITH locked_batches AS MATERIALIZED (
            SELECT id FROM billing_ch_batches WHERE status=2 AND id IN (
                SELECT ch_batch_id FROM billing_dlq WHERE id=ANY($1) AND status=0
            ) ORDER BY id FOR UPDATE
        ), moved AS (
            DELETE FROM billing_dlq WHERE status=0
                AND (id=ANY($1) OR ch_batch_id IN (SELECT id FROM locked_batches))
            RETURNING id,payload,ch_batch_id,event_key
        ), restored AS (
            UPDATE billing_ch_batches SET status=0,retry_count=0,next_retry_at=NULL
            WHERE id IN (SELECT ch_batch_id FROM moved) AND status=2 RETURNING id
        ), reset_outbox AS (
            UPDATE billing_outbox SET status=0,retry_count=0,next_retry_at=NULL
            WHERE ch_batch_id IN (SELECT id FROM restored) RETURNING id
        ), restored_relay AS (
            UPDATE billing_outbox o SET status=0,retry_count=0,next_retry_at=NULL,payload=m.payload
            FROM moved m WHERE m.ch_batch_id IS NULL AND m.event_key='outbox:'||o.event_id::text
            RETURNING o.event_id
        ), ins AS (
            INSERT INTO billing_outbox (topic, payload)
            SELECT CASE WHEN payload->>'log_type' = '6' THEN 'billing.refunded' ELSE 'billing.completed' END, payload
            FROM moved m WHERE ch_batch_id IS NULL
                AND NOT EXISTS(SELECT 1 FROM billing_outbox o WHERE m.event_key='outbox:'||o.event_id::text)
            RETURNING 1
        )
        SELECT COUNT(*)::bigint,
            COALESCE(array_agg(id),'{}'::bigint[]),
            COALESCE(array_agg(DISTINCT ch_batch_id) FILTER (WHERE ch_batch_id IS NOT NULL),
                     '{}'::uuid[]) FROM moved
        ",
    )
    .bind(ids)
    .fetch_one(pg)
    .await?;
    Ok(Requeued {
        count,
        dlq_ids,
        batch_ids,
    })
}

/// 预览本次重投实际展开覆盖的未处理死信总条数（含同冻结批次成员）。
pub async fn requeue_scope(pg: &PgPool, ids: &[i64]) -> Result<i64, StoreError> {
    let count = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*)::bigint FROM billing_dlq WHERE status=0 AND \
         (id=ANY($1) OR ch_batch_id IN ( \
             SELECT ch_batch_id FROM billing_dlq WHERE id=ANY($1) AND status=0 \
         ))",
    )
    .bind(ids)
    .fetch_one(pg)
    .await?;
    Ok(count)
}

/// 未处理死信数（`status = 0`）。
pub async fn pending_depth(pg: &PgPool) -> Result<i64, StoreError> {
    let count =
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*)::bigint FROM billing_dlq WHERE status = 0")
            .fetch_one(pg)
            .await?;
    Ok(count)
}

/// 写入一条 JetStream 毒消息死信（按 `event_key` 幂等去重）。
pub async fn insert_jetstream_dead_letter(
    tx: &mut PgConnection,
    payload: &Value,
    error: &str,
    event_key: &str,
) -> Result<(), StoreError> {
    sqlx::query(
        "INSERT INTO billing_dlq (source,payload,error,retry_count,event_key) \
         VALUES ('jetstream',$1,$2,0,$3) \
         ON CONFLICT (event_key) WHERE event_key IS NOT NULL DO NOTHING",
    )
    .bind(payload)
    .bind(error)
    .bind(event_key)
    .execute(&mut *tx)
    .await?;
    Ok(())
}

#[derive(Debug, sqlx::FromRow)]
pub struct PendingDlqRow {
    pub id: i64,
    pub source: String,
    pub error: Option<String>,
    pub retry_count: i32,
    pub created_at: chrono::DateTime<chrono::Utc>,
}

/// 列出待处理（`status = 0`）的 DLQ 条目摘要（MCP `dlq_list` 用）。
pub async fn list_pending_dlq(pool: &PgPool, limit: i64) -> Result<Vec<PendingDlqRow>, StoreError> {
    Ok(sqlx::query_as::<_, PendingDlqRow>(
        "SELECT id, source, error, retry_count, created_at FROM billing_dlq \
         WHERE status = 0 ORDER BY id DESC LIMIT $1",
    )
    .bind(limit)
    .fetch_all(pool)
    .await?)
}
