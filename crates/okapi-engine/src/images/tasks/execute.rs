use super::{AppError, AppState, Input, Lease, hash, store};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use okapi_api::codes;
use okapi_domain::Money;
use serde_json::json;
use std::time::{Duration, Instant};
use tokio::{sync::watch, task::JoinSet};
use uuid::Uuid;

const EXECUTION_TIMEOUT: Duration = Duration::from_mins(7);

/// Runs one persisted request; also advances recovery/settlement when no generation is needed.
pub async fn run_one(state: &AppState) -> Result<bool, AppError> {
    Box::pin(run_one_inner(state)).await
}

async fn run_one_inner(state: &AppState) -> Result<bool, AppError> {
    if !store::has_pending_work(&state.pg, state.media.image_storage.offload_enabled()).await? {
        return Ok(false);
    }
    if recover_one(state).await? || settle_one(state, None).await? {
        return Ok(true);
    }
    if super::objects::run_one(state).await? {
        return Ok(true);
    }
    let Some(claimed) = store::claim(&state.pg).await? else {
        return Ok(false);
    };
    let lease = Lease {
        id: claimed.task.id,
        token: claimed.task.lease_id.ok_or_else(AppError::internal)?,
    };
    // 执行链很深、贴着 large_futures 阈值：装箱，别让认领循环的 future 跟着变大
    let result = tokio::time::timeout(EXECUTION_TIMEOUT, Box::pin(execute(state, &claimed, lease)))
        .await
        .unwrap_or_else(|_| {
            Err(
                AppError::new(StatusCode::GATEWAY_TIMEOUT, codes::UPSTREAM_ERROR)
                    .with_param("image_task_timeout"),
            )
        });
    if let Err(error) = result {
        let cancelled = store::get_owned(
            &state.pg,
            lease.id,
            claimed.task.user_id,
            claimed.task.api_key_id,
        )
        .await?
        .is_some_and(|task| task.cancel_requested && task.status == "preparing");
        store::fail(
            &state.pg,
            lease.id,
            lease.token,
            i32::from(error.status.as_u16()),
            &json!({"code":error.code,"param":error.param}),
            cancelled,
        )
        .await?;
    }
    settle_one(state, Some(lease.id)).await?;
    Ok(true)
}

async fn execute(state: &AppState, claimed: &store::Claimed, lease: Lease) -> Result<(), AppError> {
    if hash(&claimed.payload) != claimed.request_hash {
        return Err(AppError::internal().with_param("image_task_payload_corrupt"));
    }
    let input = Input::decode(&claimed.payload, claimed.task.kind == "edit")?;
    input.require_nonstream()?;
    let key_hash = store::active_key_hash(&state.pg, claimed.task.api_key_id, claimed.task.user_id)
        .await?
        .ok_or_else(|| AppError::unauthorized(codes::KEY_DISABLED))?;
    let key = okapi_store::auth::find_key_by_hash(&state.pg, &key_hash)
        .await?
        .filter(|key| key.is_usable(chrono::Utc::now()))
        .ok_or_else(|| AppError::unauthorized(codes::KEY_DISABLED))?;
    let ip = claimed.client_ip.as_ref().and_then(|ip| ip.parse().ok());
    if !key.allows_ip(ip) {
        return Err(AppError::new(StatusCode::FORBIDDEN, codes::IP_NOT_ALLOWED));
    }
    crate::refresh_pricebook_if_newer(state)
        .await
        .map_err(|_| AppError::internal())?;
    state.check_settle_backlog()?;
    let mut headers = HeaderMap::new();
    if let Ok(agent) = HeaderValue::from_str(&claimed.client_type) {
        headers.insert("user-agent", agent);
    }
    if let Some(ip) = &claimed.client_ip
        && let Ok(ip) = HeaderValue::from_str(ip)
    {
        headers.insert(okapi_kernel::clients::PEER_IP_HEADER, ip);
    }
    super::super::handle(
        state,
        &key,
        &headers,
        input,
        lease.token,
        Instant::now(),
        if claimed.task.kind == "edit" {
            "/v1/images/edits"
        } else {
            "/v1/images/generations"
        },
        Some(lease),
    )
    .await?;
    Ok(())
}

/// Reserve may have completed just before a crash, but dispatch is durably marked *before* POST.
/// Only the former state may be requeued; the latter is uncertain and must never be replayed.
async fn recover_one(state: &AppState) -> Result<bool, AppError> {
    let mut tx = state
        .pg
        .begin()
        .await
        .map_err(okapi_store::StoreError::from)?;
    let Some(task) = store::lock_expired_task(&mut tx).await? else {
        return Ok(false);
    };
    if task.status == "preparing" && !task.cancel_requested && task.attempts < 3 {
        // Refund before requeue; retrying this transition cannot deduct a second reservation.
        state
            .ledger
            .refund(
                task.user_id,
                task.api_key_id,
                task.reservation_id.ok_or_else(AppError::internal)?,
            )
            .await?;
        store::requeue_task(&mut tx, task.id).await?;
    } else {
        let status = if task.status == "preparing" && task.cancel_requested {
            "cancelled"
        } else {
            "failed"
        };
        let param = if task.status == "processing" {
            "image_task_result_unknown"
        } else {
            "image_task_interrupted"
        };
        store::terminate_expired_task(
            &mut tx,
            task.id,
            status,
            &json!({"code": "upstream_error", "param": param}),
        )
        .await?;
    }
    tx.commit().await.map_err(okapi_store::StoreError::from)?;
    Ok(true)
}

/// The PG result/ledger transaction is authoritative. Redis commits/refunds are idempotent,
/// so an ambiguous acknowledgement or crash before clearing this flag can be retried.
async fn settle_one(state: &AppState, id: Option<Uuid>) -> Result<bool, AppError> {
    let mut tx = state
        .pg
        .begin()
        .await
        .map_err(okapi_store::StoreError::from)?;
    let Some(task) = store::lock_billing_pending_task(&mut tx, id).await? else {
        return Ok(false);
    };
    if task.status == "completed" {
        okapi_store::history::read_lock(&mut tx).await?;
        let reservation_id = task.reservation_id.ok_or_else(AppError::internal)?;
        let amount = store::settled_amount_micro(&mut tx, reservation_id).await?;
        state
            .ledger
            .commit(
                task.user_id,
                task.api_key_id,
                reservation_id,
                Money::from_micros(amount),
            )
            .await?;
    } else if matches!(task.status.as_str(), "failed" | "cancelled") {
        state
            .ledger
            .refund(
                task.user_id,
                task.api_key_id,
                task.reservation_id.ok_or_else(AppError::internal)?,
            )
            .await?;
    } else {
        return Err(AppError::internal().with_param("image_task_invalid_settlement"));
    }
    store::clear_billing_pending(&mut tx, task.id).await?;
    tx.commit().await.map_err(okapi_store::StoreError::from)?;
    Ok(true)
}

/// Bounded worker concurrency. The stop signal stops admission; live work gets its normal deadline.
///
/// 空闲时先用单条只读 `EXISTS` 探针（0 事务、0 回滚），无活时按 1s→2s→4s→5s 退避；
/// 一旦探到活立刻重置回 1s 并按并发上限派发，有活吞吐不变。
pub async fn run_worker(state: AppState, mut stop: watch::Receiver<bool>) {
    const CONCURRENCY: usize = 4;
    const BASE_POLL: Duration = Duration::from_secs(1);
    const MAX_IDLE_POLL: Duration = Duration::from_secs(5);
    let mut work: JoinSet<Result<bool, AppError>> = JoinSet::new();
    let mut next_probe = tokio::time::Instant::now();
    let mut backoff = BASE_POLL;
    let mut cleanup = tokio::time::interval(Duration::from_mins(1));
    let mut idle = false;
    loop {
        if *stop.borrow() {
            break;
        }
        tokio::select! {
            _=stop.changed()=>break,
            Some(result)=work.join_next(),if !work.is_empty()=>{
                match result {
                    Ok(Ok(true)) => {
                        idle = false;
                        backoff = BASE_POLL;
                        next_probe = next_probe.min(tokio::time::Instant::now() + BASE_POLL);
                    }
                    Ok(Ok(false)) => {
                        if work.is_empty() {
                            idle = true;
                        }
                    }
                    Ok(Err(error)) => tracing::error!(?error,"image task execution failed"),
                    Err(error) => tracing::error!(%error,"image worker task panicked"),
                }
            }
            () = tokio::time::sleep_until(next_probe) => {
                if work.len() < CONCURRENCY {
                    let offload = state.media.image_storage.offload_enabled();
                    match store::has_pending_work(&state.pg, offload).await {
                        Ok(false) => {
                            idle = true;
                            next_probe = tokio::time::Instant::now() + backoff;
                            backoff = (backoff * 2).min(MAX_IDLE_POLL);
                        }
                        Ok(true) => {
                            let target = if idle { 1 } else { CONCURRENCY };
                            idle = false;
                            backoff = BASE_POLL;
                            next_probe = tokio::time::Instant::now() + BASE_POLL;
                            while work.len() < target {
                                let state = state.clone();
                                work.spawn(async move { run_one(&state).await });
                            }
                        }
                        Err(error) => {
                            tracing::error!(%error, "image task pending check failed");
                            next_probe = tokio::time::Instant::now() + backoff;
                            backoff = (backoff * 2).min(MAX_IDLE_POLL);
                        }
                    }
                } else {
                    next_probe = tokio::time::Instant::now() + BASE_POLL;
                }
            }
            _=cleanup.tick()=>{
                if let Err(error)=store::cleanup(&state.pg).await {tracing::error!(%error,"image task cleanup failed");}
            }
        }
    }
    if tokio::time::timeout(EXECUTION_TIMEOUT + Duration::from_secs(15), async {
        while work.join_next().await.is_some() {}
    })
    .await
    .is_err()
    {
        work.abort_all();
    }
}
