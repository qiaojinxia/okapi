mod cleanup;
mod funding;
mod recovery;
mod settlement;
mod statistics;
pub use statistics::run_statistics;
mod upload;
pub use cleanup::run_cleanup;

use super::{
    AppError, AppState, Batch,
    binding::{Binding, Remote},
    map_store, results, store, upstream,
};
use okapi_providers::batch::{Job, JobState};
use std::time::Duration;
use tokio::{sync::watch, task::JoinSet};
use uuid::Uuid;

const DEADLINE: Duration = Duration::from_mins(10);
enum Step {
    Complete,
    Retry(u32),
    Pending(u32, &'static str),
}

/// `only` scopes a maintenance/test execution to one persisted job.
pub async fn run_one(state: &AppState, only: Option<Uuid>) -> Result<bool, AppError> {
    let Some(claim) = store::claim(&state.pg, only).await.map_err(map_store)? else {
        return Ok(false);
    };
    let work = tokio::time::timeout(DEADLINE, execute(state, &claim.batch, claim.lease));
    tokio::pin!(work);
    let mut heartbeat = tokio::time::interval_at(
        tokio::time::Instant::now() + Duration::from_secs(30),
        Duration::from_secs(30),
    );
    let outcome = loop {
        tokio::select! {
            result = &mut work => break result.unwrap_or_else(|_| Err(AppError::internal().with_param("batch_execution_timeout"))),
            _ = heartbeat.tick() => {
                // Dropping `work` on lease loss prevents any further provider request.
                if let Err(error) = store::renew(&state.pg, claim.lease).await { break Err(map_store(error)); }
            }
        }
    };
    match outcome {
        Ok(Step::Complete) => {}
        Ok(Step::Retry(seconds)) => store::release(&state.pg, claim.lease, seconds, None)
            .await
            .map_err(map_store)?,
        Ok(Step::Pending(seconds, code)) => {
            store::release(&state.pg, claim.lease, seconds, Some(code))
                .await
                .map_err(map_store)?;
        }
        Err(error) => {
            // An expired submitting lease is recovered as uncertain; never authorize another POST.
            let _ = store::release(&state.pg, claim.lease, 30, Some("batch_execution_retry")).await;
            return Err(error);
        }
    }
    Ok(true)
}

async fn execute(state: &AppState, row: &Batch, lease: store::Lease) -> Result<Step, AppError> {
    match row.state {
        store::State::Funding => return funding::fund(state, row, lease).await,
        store::State::Settling => {
            settlement::settle(state, row, lease).await?;
            return Ok(Step::Complete);
        }
        _ => {}
    }
    if row.state == store::State::Preparing {
        if funding::stop_before_submit(state, row, lease).await? {
            return Ok(Step::Retry(0));
        }
        let payload = store::payload(&state.pg, lease).await.map_err(map_store)?;
        let binding = Binding::decode(state, &payload.binding, &payload.input)?;
        let remote = binding.open(state, row.id).await?;
        return upload::submit(state, row, lease, payload, remote).await;
    }
    // 非 Preparing 状态不需要 128 MiB `input` BLOB，仅拉取 ~500 B `binding` 密文。
    let binding_bytes = store::binding(&state.pg, lease).await.map_err(map_store)?;
    let binding = Binding::decode_without_input(state, &binding_bytes)?;
    let remote = binding.open(state, row.id).await?;
    match row.state {
        store::State::Uncertain => recovery::recover(state, row, lease, &remote).await,
        store::State::Running | store::State::Collecting => {
            let name = row
                .provider_job_name
                .as_deref()
                .ok_or_else(AppError::internal)?;
            let mut job = get(&remote, name).await?;
            if row.cancel_requested && !job.state.terminal() {
                let cancellation = match &remote {
                    Remote::Gemini(client) => client.cancel(name).await,
                    Remote::Vertex(client, _) => client.cancel(name).await,
                };
                // Cancellation can race completion. A fresh terminal result wins even if
                // the cancel RPC itself was rejected or its acknowledgement was lost.
                job = get(&remote, name).await?;
                if !job.state.terminal() {
                    cancellation.map_err(|e| upstream(&e))?;
                }
            }
            let current = observe(state, row, &job).await?;
            if current.state == store::State::Collecting {
                results::collect(state, &current, lease, &remote, job).await?;
                Ok(Step::Retry(0))
            } else {
                Ok(Step::Retry(15))
            }
        }
        _ => Err(AppError::internal().with_param("batch_execution_state")),
    }
}
fn display_name(row: &Batch) -> Result<String, AppError> {
    let intent = row.submit_intent.ok_or_else(AppError::internal)?;
    Ok(format!("okapi-{}-{}", row.id.simple(), intent.simple()))
}
async fn get(remote: &Remote, name: &str) -> Result<Job, AppError> {
    match remote {
        Remote::Gemini(client) => client.get(name).await,
        Remote::Vertex(client, files) => client.get(name, files).await,
    }
    .map_err(|e| upstream(&e))
}
async fn observe(state: &AppState, row: &Batch, job: &Job) -> Result<Batch, AppError> {
    store::observe(
        &state.pg,
        row.id,
        row.submit_intent.ok_or_else(AppError::internal)?,
        store::Observation {
            job_name: &job.name,
            state: remote_state(job.state),
            output_ref: &results::reference(job),
        },
    )
    .await
    .map_err(map_store)
}
fn remote_state(state: JobState) -> store::RemoteState {
    match state {
        JobState::Pending => store::RemoteState::Pending,
        JobState::Running => store::RemoteState::Running,
        JobState::Cancelling => store::RemoteState::Cancelling,
        JobState::Paused => store::RemoteState::Paused,
        JobState::Succeeded => store::RemoteState::Succeeded,
        JobState::PartiallySucceeded => store::RemoteState::PartiallySucceeded,
        JobState::Failed => store::RemoteState::Failed,
        JobState::Cancelled => store::RemoteState::Cancelled,
        JobState::Expired => store::RemoteState::Expired,
    }
}

/// At most two native control/collection steps execute per worker process.
///
/// 空闲时用单条只读 `EXISTS` 探针覆盖三个阶段（0 事务、0 `SET LOCAL`、0 回滚），无活时按 1s→2s→4s→5s 退避；
/// 探到哪一阶段有活就只派该阶段并立刻重置回 1s。
pub async fn run_worker(state: AppState, mut stop: watch::Receiver<bool>) {
    const CONCURRENCY: usize = 2;
    const BASE_POLL: Duration = Duration::from_secs(1);
    const MAX_IDLE_POLL: Duration = Duration::from_secs(5);
    let mut work: JoinSet<(u8, Result<bool, AppError>)> = JoinSet::new();
    let mut next_probe = tokio::time::Instant::now();
    let mut backoff = BASE_POLL;
    let mut phase = 0_u8;
    let mut idle = false;
    loop {
        if *stop.borrow() {
            break;
        }
        tokio::select! {
            _=stop.changed()=>break,
            Some(result)=work.join_next(),if !work.is_empty()=>{
                match result {
                    Ok((_, Ok(true))) => {
                        idle = false;
                        backoff = BASE_POLL;
                        next_probe = next_probe.min(tokio::time::Instant::now() + BASE_POLL);
                    }
                    Ok((_, Ok(false))) => {
                        if work.is_empty() {
                            idle = true;
                        }
                    }
                    Ok((phase, Err(error))) => tracing::error!(?error,phase,"native image batch step failed"),
                    Err(error) => tracing::error!(%error,"native image batch worker panicked"),
                }
            },
            () = tokio::time::sleep_until(next_probe) => {
                if work.len() < CONCURRENCY {
                    match store::pending_work(&state.pg).await {
                        Ok(pending) if !pending.any() => {
                            idle = true;
                            next_probe = tokio::time::Instant::now() + backoff;
                            backoff = (backoff * 2).min(MAX_IDLE_POLL);
                        }
                        Ok(pending) => {
                            let target = if idle { 1 } else { CONCURRENCY };
                            idle = false;
                            backoff = BASE_POLL;
                            next_probe = tokio::time::Instant::now() + BASE_POLL;
                            let eligible = [pending.work, pending.cleanup, pending.statistics];
                            while work.len() < target {
                                let mut chosen = None;
                                for _ in 0..3 {
                                    phase = (phase + 1) % 3;
                                    if eligible[usize::from(phase)] {
                                        chosen = Some(phase);
                                        break;
                                    }
                                }
                                let Some(chosen) = chosen else { break };
                                let state = state.clone();
                                work.spawn(async move {
                                    let result = match chosen {
                                        0 => run_one(&state, None).await,
                                        1 => run_cleanup(&state, None).await,
                                        _ => run_statistics(&state, None).await,
                                    };
                                    (chosen, result)
                                });
                            }
                        }
                        Err(error) => {
                            tracing::error!(?error, "native image batch pending check failed");
                            next_probe = tokio::time::Instant::now() + backoff;
                            backoff = (backoff * 2).min(MAX_IDLE_POLL);
                        }
                    }
                } else {
                    next_probe = tokio::time::Instant::now() + BASE_POLL;
                }
            },
        }
    }
    if tokio::time::timeout(DEADLINE + Duration::from_secs(15), async {
        while work.join_next().await.is_some() {}
    })
    .await
    .is_err()
    {
        work.abort_all();
    }
}
