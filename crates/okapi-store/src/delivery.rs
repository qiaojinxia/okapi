//! Statistics backlog and frozen ClickHouse delivery batch persistence.
use crate::StoreError;
use chrono::{DateTime, Utc};
use serde_json::Value;
use sqlx::{PgConnection, PgPool};
use std::collections::HashSet;
use uuid::Uuid;

/// 单个 ClickHouse 投递批次的行数上限（outbox 直连、JetStream 中继与消费共用）。
/// 表上的 `billing_ch_batches_event_count_cap` 约束是 5000，调大前要先改约束。
pub const MAX_ADMIT_BATCH: usize = 5_000;

pub struct Backlog {
    pub pending_events: i64,
    pub failed_events: i64,
    pub ch_pending_events: i64,
    pub oldest_pending_at: Option<DateTime<Utc>>,
}

pub async fn backlog(pg: &PgPool) -> Result<Backlog, StoreError> {
    let r = sqlx::query!(
        // ch_batch_id 只经由 billing_ch_events 连接写入，有值即已入批：先按它过滤才能走部分索引，
        // 否则每次都要把全部历史 outbox 与 events 整表扫一遍做反连接（统计页每次加载都会调）。
        // NOT EXISTS 仍保留，覆盖"已入批、批次未完成、outbox 尚未回写"的窗口。
        // 批次两路分开写：status=0 走 idx_ch_batches_pending，status=2 只看 DLQ 里仍未处理的批次。
        r#"WITH open_batches AS (
            SELECT b.id,b.status,b.created_at,b.event_count FROM billing_ch_batches b WHERE b.status=0
            UNION ALL
            SELECT b.id,b.status,b.created_at,b.event_count FROM billing_ch_batches b
            WHERE b.status=2 AND b.id IN (
                SELECT d.ch_batch_id FROM billing_dlq d WHERE d.status=0 AND d.ch_batch_id IS NOT NULL
            )
        ), population AS (
            SELECT CASE WHEN o.status=1 THEN 0 ELSE o.status END AS status,
                   o.created_at,1::bigint AS n,false AS ch
            FROM billing_outbox o WHERE o.ch_batch_id IS NULL
              AND (o.status IN (0,2) OR (o.status=1 AND o.stats_protocol=1))
              AND NOT EXISTS (SELECT 1 FROM billing_ch_events e
                              WHERE e.event_key='outbox:'||o.event_id::text)
            UNION ALL
            SELECT b.status,COALESCE((
                SELECT min(o.created_at) FROM billing_ch_events e JOIN billing_outbox o
                ON o.event_id=CASE WHEN e.event_key LIKE 'outbox:%'
                     THEN substring(e.event_key FROM 8)::uuid END
                WHERE e.batch_id=b.id
            ),b.created_at),b.event_count::bigint,true
            FROM open_batches b
        ) SELECT COALESCE(sum(n) FILTER (WHERE status=0),0)::bigint AS "pending!",
                 COALESCE(sum(n) FILTER (WHERE status=2),0)::bigint AS "failed!",
                 COALESCE(sum(n) FILTER (WHERE status=0 AND ch),0)::bigint AS "ch_pending!",
                 min(created_at) FILTER (WHERE status=0) AS "oldest?"
          FROM population"#
    )
    .fetch_one(pg)
    .await?;
    Ok(Backlog {
        pending_events: r.pending,
        failed_events: r.failed,
        ch_pending_events: r.ch_pending,
        oldest_pending_at: r.oldest,
    })
}

/// 待入批的事件载体（由 `okapi-worker` 在提交 PG 事务前冻结为不可变 CH 批次）。
pub struct AdmitEvent {
    pub key: String,
    pub payload: Value,
    pub row: Value,
}

/// 在调用方事务内去重认领事件键并冻结为 ClickHouse 投递批次。
///
/// 排序后插入避免锁顺序反转；只有统计类型（`ch::STATISTICS_LOG_TYPES`）会进入 `rows/payloads`，
/// 其余事件仍保留认领回执以防 outbox 反复重投。
pub async fn admit_batch(
    tx: &mut PgConnection,
    mut events: Vec<AdmitEvent>,
) -> Result<(), StoreError> {
    if events.len() > MAX_ADMIT_BATCH {
        return Err(StoreError::InvalidData(
            "delivery admission exceeds batch limit",
        ));
    }
    if events.is_empty() {
        return Ok(());
    }
    events.sort_by(|a, b| a.key.cmp(&b.key));
    events.dedup_by(|a, b| a.key == b.key);
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO billing_ch_batches (id,event_count,rows,payloads) VALUES ($1,0,'[]','[]')",
    )
    .bind(id)
    .execute(&mut *tx)
    .await?;
    let keys: Vec<String> = events.iter().map(|e| e.key.clone()).collect();
    let claimed = sqlx::query_scalar::<_, String>(
        "INSERT INTO billing_ch_events (event_key,batch_id) \
         SELECT k,$2 FROM unnest($1::text[]) AS k ORDER BY k \
         ON CONFLICT (event_key) DO NOTHING RETURNING event_key",
    )
    .bind(&keys)
    .bind(id)
    .fetch_all(&mut *tx)
    .await?;
    if claimed.is_empty() {
        sqlx::query("DELETE FROM billing_ch_batches WHERE id=$1")
            .bind(id)
            .execute(&mut *tx)
            .await?;
        return Ok(());
    }
    let claimed: HashSet<String> = claimed.into_iter().collect();
    let events: Vec<AdmitEvent> = events
        .into_iter()
        .filter(|e| claimed.contains(&e.key))
        .collect();
    let mut rows = Vec::with_capacity(events.len());
    let mut payloads = Vec::with_capacity(events.len());
    for event in events {
        match event.row.get("log_type").and_then(Value::as_i64) {
            Some(kind) if crate::ch::STATISTICS_LOG_TYPES.contains(&kind) => {
                rows.push(event.row);
                let mut entry = serde_json::Map::new();
                entry.insert("key".to_owned(), Value::String(event.key));
                entry.insert("payload".to_owned(), event.payload);
                payloads.push(Value::Object(entry));
            }
            kind => tracing::warn!(
                event = %event.key,
                log_type = ?kind,
                "billing event type is not a statistics type; not written to ClickHouse"
            ),
        }
    }
    let count = i32::try_from(rows.len())
        .map_err(|_| StoreError::InvalidData("delivery count overflow"))?;
    let rows = Value::Array(rows);
    let payloads = Value::Array(payloads);
    sqlx::query("UPDATE billing_ch_batches SET event_count=$2,rows=$3,payloads=$4 WHERE id=$1")
        .bind(id)
        .bind(count)
        .bind(rows)
        .bind(payloads)
        .execute(&mut *tx)
        .await?;
    Ok(())
}

#[derive(Debug, sqlx::FromRow)]
pub struct ClaimedBatch {
    pub id: Uuid,
    pub event_count: i32,
    pub rows: Value,
    pub next_retry_at: Option<DateTime<Utc>>,
}

/// 抢占一个待投递批次并加 5 分钟租约（`<1ms` 短事务，随后立即释放 PG 连接与行锁）。
pub async fn claim_next_batch(pg: &PgPool) -> Result<Option<ClaimedBatch>, StoreError> {
    let claimed = sqlx::query_as::<_, ClaimedBatch>(
        "UPDATE billing_ch_batches b
         SET next_retry_at = now() + interval '5 minutes'
         FROM (
             SELECT id FROM billing_ch_batches
             WHERE status = 0 AND (next_retry_at IS NULL OR next_retry_at <= now())
             ORDER BY created_at, id
             LIMIT 1
             FOR UPDATE SKIP LOCKED
         ) c
         WHERE b.id = c.id
         RETURNING b.id, b.event_count, b.rows, b.next_retry_at",
    )
    .fetch_optional(pg)
    .await?;
    Ok(claimed)
}

/// 主动释放批次租约（当回写 PG 失败时避免空等 5 分钟）。
pub async fn release_batch_lease(
    pg: &PgPool,
    id: Uuid,
    lease_at: DateTime<Utc>,
) -> Result<(), StoreError> {
    sqlx::query(
        "UPDATE billing_ch_batches
         SET next_retry_at = NULL
         WHERE id = $1 AND status = 0 AND next_retry_at = $2",
    )
    .bind(id)
    .bind(lease_at)
    .execute(pg)
    .await?;
    Ok(())
}

/// 是否存在因 ClickHouse 写入失败而处于退避重试中的批次（用于 JetStream 消费背压）。
pub async fn has_backed_off_batches(pg: &PgPool) -> Result<bool, StoreError> {
    let backed_off = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM billing_ch_batches WHERE status = 0 AND retry_count > 0)",
    )
    .fetch_one(pg)
    .await?;
    Ok(backed_off)
}

/// 标记批次投递完成、压缩冻结载荷并回写对应 `billing_outbox`。
pub async fn complete_batch(pg: &PgPool, id: Uuid) -> Result<(), StoreError> {
    let mut tx = pg.begin().await?;
    // Compaction is atomic with completion; rollback restores the exact frozen rows.
    let completed = sqlx::query_scalar::<_, Uuid>(
        "UPDATE billing_ch_batches
         SET status = 1, completed_at = now(), next_retry_at = NULL, rows = '[]', payloads = '[]'
         WHERE id = $1 AND status = 0
         RETURNING id",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?;
    if completed.is_some() {
        // 先按主键升序锁行再更新，避免与并发 relay/lease 更新交叉持锁触发 PG 40P01 死锁。
        sqlx::query(
            "WITH targets AS (
                 SELECT o.id
                 FROM billing_outbox o
                 JOIN billing_ch_events e
                   ON e.batch_id = $1
                  AND o.event_id = CASE WHEN e.event_key LIKE 'outbox:%'
                      THEN substring(e.event_key FROM 8)::uuid END
                 ORDER BY o.id
                 FOR UPDATE OF o
             )
             UPDATE billing_outbox o
             SET status = 1, published_at = COALESCE(o.published_at, now()),
                 ch_batch_id = $1, next_retry_at = NULL
             FROM targets t
             WHERE o.id = t.id",
        )
        .bind(id)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

/// CAS 推进失败重试计数与退避时间，并在达到 `max_retry` 时转入 `billing_dlq`。
pub async fn record_batch_failure(
    pg: &PgPool,
    id: Uuid,
    max_retry: i32,
    lease_at: DateTime<Utc>,
    error: &str,
) -> Result<(), StoreError> {
    let mut tx = pg.begin().await?;
    // CAS 校验租约归属：若租约已过期并被其他副本接管或完成，放弃写入以免重复累加 retry_count。
    let updated = sqlx::query_scalar::<_, Uuid>(
        "UPDATE billing_ch_batches
         SET retry_count = retry_count + 1,
             next_retry_at = now() + make_interval(secs => least(300, 20 * power(2, retry_count))),
             status = CASE WHEN retry_count + 1 >= $2 THEN 2 ELSE 0 END
         WHERE id = $1 AND status = 0 AND next_retry_at = $3
         RETURNING id",
    )
    .bind(id)
    .bind(max_retry)
    .bind(lease_at)
    .fetch_optional(&mut *tx)
    .await?;
    if updated.is_none() {
        tx.commit().await?;
        return Ok(());
    }
    sqlx::query(
        "WITH targets AS (
             SELECT o.id, b.status AS batch_status, b.retry_count AS batch_retry_count,
                    b.next_retry_at AS batch_next_retry_at, b.id AS batch_id
             FROM billing_outbox o
             JOIN billing_ch_events e
               ON e.batch_id = $1
              AND o.event_id = CASE WHEN e.event_key LIKE 'outbox:%'
                  THEN substring(e.event_key FROM 8)::uuid END
             JOIN billing_ch_batches b ON b.id = e.batch_id
             ORDER BY o.id
             FOR UPDATE OF o
         )
         UPDATE billing_outbox o
         SET status = CASE WHEN t.batch_status = 2 THEN 2 ELSE o.status END,
             retry_count = t.batch_retry_count,
             next_retry_at = t.batch_next_retry_at,
             ch_batch_id = t.batch_id
         FROM targets t
         WHERE o.id = t.id",
    )
    .bind(id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO billing_dlq (source, payload, error, retry_count, ch_batch_id, event_key)
         SELECT 'chsink', v->'payload', $2, b.retry_count, b.id, v->>'key'
         FROM billing_ch_batches b
         CROSS JOIN LATERAL jsonb_array_elements(b.payloads) v
         WHERE b.id = $1 AND b.status = 2
         ON CONFLICT (event_key) WHERE event_key IS NOT NULL DO NOTHING",
    )
    .bind(id)
    .bind(error)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

#[derive(Debug, sqlx::FromRow)]
pub struct OutboxRelayRow {
    pub id: i64,
    pub event_id: Uuid,
    pub topic: String,
    pub created_at: DateTime<Utc>,
    pub payload: Value,
    pub retry_count: i32,
    pub next_retry_at: Option<DateTime<Utc>>,
}

/// 抢占待中继到 JetStream 的 outbox 行并写入 10 分钟租约，随即释放 PG 锁再执行网络发布。
pub async fn claim_outbox_for_relay(
    pg: &PgPool,
    limit: i64,
) -> Result<Vec<OutboxRelayRow>, StoreError> {
    let rows = sqlx::query_as::<_, OutboxRelayRow>(
        "UPDATE billing_outbox o SET next_retry_at=now()+interval '10 minutes'
         FROM (SELECT id FROM billing_outbox WHERE status=0 AND ch_batch_id IS NULL
               AND (next_retry_at IS NULL OR next_retry_at<=now())
               AND NOT EXISTS(SELECT 1 FROM billing_ch_events e WHERE e.event_key='outbox:'||billing_outbox.event_id::text)
               ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED) c
         WHERE o.id=c.id
         RETURNING o.id,o.event_id,o.topic,o.created_at,o.payload,o.retry_count,o.next_retry_at",
    )
    .bind(limit)
    .fetch_all(pg)
    .await?;
    Ok(rows)
}

/// 按租约 CAS 批量落盘一次 NATS 中继结果（已发布 / 毒消息进 DLQ / 退避重试）。
pub struct RelayBatchUpdate<'a> {
    pub published_ids: &'a [i64],
    pub published_leases: &'a [DateTime<Utc>],
    pub dead_ids: &'a [i64],
    pub dead_leases: &'a [DateTime<Utc>],
    pub retry_ids: &'a [i64],
    pub retry_leases: &'a [DateTime<Utc>],
}

pub async fn apply_relay_outcomes(
    pg: &PgPool,
    update: &RelayBatchUpdate<'_>,
) -> Result<(), StoreError> {
    let mut tx = pg.begin().await?;
    if !update.published_ids.is_empty() {
        sqlx::query(
            "WITH targets AS (
                 SELECT o.id
                 FROM billing_outbox o
                 JOIN UNNEST($1::bigint[], $2::timestamptz[]) AS c(id, lease_at)
                   ON o.id = c.id
                 WHERE o.status = 0
                   AND o.ch_batch_id IS NULL
                   AND o.next_retry_at = c.lease_at
                 ORDER BY o.id
                 FOR UPDATE OF o
             )
             UPDATE billing_outbox o
             SET status = 1, published_at = now(), stats_protocol = 1, next_retry_at = NULL
             FROM targets t
             WHERE o.id = t.id",
        )
        .bind(update.published_ids)
        .bind(update.published_leases)
        .execute(&mut *tx)
        .await?;
    }
    if !update.dead_ids.is_empty() {
        sqlx::query(
            "WITH targets AS (
                 SELECT o.id
                 FROM billing_outbox o
                 JOIN UNNEST($1::bigint[], $2::timestamptz[]) AS c(id, lease_at)
                   ON o.id = c.id
                 WHERE o.status = 0
                   AND o.ch_batch_id IS NULL
                   AND o.next_retry_at = c.lease_at
                 ORDER BY o.id
                 FOR UPDATE OF o
             ),
             claimed AS (
                 UPDATE billing_outbox o
                 SET status = 2, retry_count = o.retry_count + 1, next_retry_at = NULL
                 FROM targets t
                 WHERE o.id = t.id
                 RETURNING o.event_id, o.payload, o.retry_count
             )
             INSERT INTO billing_dlq (source, payload, error, retry_count, event_key)
             SELECT 'relay', payload, 'relay_invalid_event', retry_count, 'outbox:' || event_id::text
             FROM claimed
             ON CONFLICT (event_key) WHERE event_key IS NOT NULL DO NOTHING",
        )
        .bind(update.dead_ids)
        .bind(update.dead_leases)
        .execute(&mut *tx)
        .await?;
    }
    if !update.retry_ids.is_empty() {
        sqlx::query(
            "WITH targets AS (
                 SELECT o.id
                 FROM billing_outbox o
                 JOIN UNNEST($1::bigint[], $2::timestamptz[]) AS c(id, lease_at)
                   ON o.id = c.id
                 WHERE o.status = 0
                   AND o.ch_batch_id IS NULL
                   AND o.next_retry_at = c.lease_at
                 ORDER BY o.id
                 FOR UPDATE OF o
             )
             UPDATE billing_outbox o
             SET retry_count = o.retry_count + 1,
                 next_retry_at = now() + make_interval(secs => least(300, 5 * power(2, least(o.retry_count, 6))))
             FROM targets t
             WHERE o.id = t.id",
        )
        .bind(update.retry_ids)
        .bind(update.retry_leases)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

#[derive(Debug, sqlx::FromRow)]
pub struct OutboxAdmitRow {
    pub id: i64,
    pub event_id: Uuid,
    pub created_at: DateTime<Utc>,
    pub payload: Value,
}

/// 在事务内抢占待并入 `billing_ch_batches` 的 outbox 行（支持仅恢复已发布但交接停滞的行）。
pub async fn claim_outbox_for_ch_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    limit: i64,
    published_only: bool,
) -> Result<Vec<OutboxAdmitRow>, StoreError> {
    let rows = sqlx::query_as::<_, OutboxAdmitRow>(
        r"SELECT id, event_id, created_at, payload FROM billing_outbox
          WHERE ch_batch_id IS NULL AND (
            ($2::boolean AND status = 1 AND stats_protocol = 1 AND published_at <= now() - interval '5 minutes')
            OR (NOT $2::boolean AND (
              (status = 0 AND (next_retry_at IS NULL OR next_retry_at <= now()))
              OR (status = 1 AND stats_protocol = 1)
            ))
          )
          ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED",
    )
    .bind(limit)
    .bind(published_only)
    .fetch_all(&mut **tx)
    .await?;
    Ok(rows)
}

/// 将已接收入批的 `billing_outbox` 行回链到其对应的 `billing_ch_batches` 状态（不覆盖已完成/DLQ 回执）。
pub async fn link_outbox_to_ch_batches_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    ids: &[i64],
) -> Result<(), StoreError> {
    if ids.is_empty() {
        return Ok(());
    }
    sqlx::query(
        r"UPDATE billing_outbox o
          SET ch_batch_id = b.id,
              status = b.status,
              retry_count = b.retry_count,
              next_retry_at = b.next_retry_at,
              published_at = CASE WHEN b.status = 1 THEN COALESCE(o.published_at, now()) ELSE o.published_at END
          FROM billing_ch_events e
          JOIN billing_ch_batches b ON b.id = e.batch_id
          WHERE o.id = ANY($1)
            AND e.event_key = 'outbox:' || o.event_id::text",
    )
    .bind(ids)
    .execute(&mut **tx)
    .await?;
    Ok(())
}
