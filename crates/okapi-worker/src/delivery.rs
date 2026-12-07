//! Both transports hand immutable batches to PG before CH I/O.
//! Completed identity receipts outlive outbox retention and JS redelivery.
use anyhow::Context;
use okapi_store::ChClient;
use okapi_store::delivery as store;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

pub(super) const BATCH_LIMIT: i64 = 500;
const MAX_RETRY: i32 = 5;

pub(super) use okapi_store::delivery::AdmitEvent as Event;

pub(super) fn outbox_key(id: Uuid) -> String {
    format!("outbox:{id}")
}

/// Caller commits this transaction before any CH write or NATS ack.
/// Unique event keys serialize competing admissions; sorted insertion avoids lock inversion.
pub(super) async fn admit(tx: &mut PgConnection, events: Vec<Event>) -> anyhow::Result<()> {
    store::admit_batch(tx, events).await?;
    Ok(())
}

/// Deliver exactly the saved rows, even when fresh events arrive or a prior PG commit failed.
///
/// 采用两阶段短租约（与 `nats_relay::relay_once` 同口径）：先在 <1ms 事务里写入 5 分钟租约并立即释放
/// PG 连接与行锁，再执行 ClickHouse HTTP 写入，最后用短事务按 CAS 落盘结果；避免 CH 慢请求期间把
/// PG 连接钉死在 `idle in transaction` 并阻塞 `VACUUM`。
pub(super) async fn deliver_once(pg: &PgPool, ch: &ChClient) -> anyhow::Result<usize> {
    let Some(batch) = store::claim_next_batch(pg).await? else {
        return Ok(0);
    };
    let lease_at = batch
        .next_retry_at
        .context("claimed delivery batch must carry a lease timestamp")?;
    let rows = batch
        .rows
        .as_array()
        .context("stored delivery rows must be an array")?;
    anyhow::ensure!(
        rows.len() == usize::try_from(batch.event_count)?,
        "stored delivery size mismatch"
    );
    let token = format!("billing-batch-v1-{}", batch.id);
    // ClickHouse HTTP I/O runs with zero PostgreSQL transaction/connection held.
    let insert_result = ch
        .insert_json_each_row("request_log_raw", rows, &token)
        .await;
    let finalize = match insert_result {
        Ok(()) => store::complete_batch(pg, batch.id).await,
        Err(err) => {
            let err_text = err.to_string();
            tracing::warn!(
                batch_id = %batch.id,
                error = %err_text,
                "CH frozen batch failed; retry original batch"
            );
            store::record_batch_failure(pg, batch.id, MAX_RETRY, lease_at, &err_text).await
        }
    };
    if let Err(err) = finalize {
        // 进程仍存活但回写 PG 失败（如瞬态冲突/故障注入）：主动释放租约以便下一拍立即重试，不必空等 5 分钟。
        let _ = store::release_batch_lease(pg, batch.id, lease_at).await;
        return Err(err.into());
    }
    Ok(usize::try_from(batch.event_count)?)
}
