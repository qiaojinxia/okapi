use super::AppState;
use okapi_ledger::pg::OwnedSettlementInput;
use okapi_ledger::sync::BatchOutcome;
use okapi_ledger::{BalanceLedger, LedgerError, SettlementInput};
use sqlx::{Connection as _, PgPool};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{Semaphore, mpsc, oneshot};

/// 视频请求在账单上的端点标签（与 `okapi_media::videos::ENDPOINT` 共用单一事实源）：
/// 结算核心据此在同一事务里写入 `video_tasks` 映射行。
pub const VIDEO_ENDPOINT: &str = "/v1/videos";

/// 按 `user_id % BATCH_SHARDS` 分片的并发微批组提交器：同用户恒落入同一分片，分片间 `users` /
/// `api_keys` 行锁与 `UserGuard` 零重叠，在保持自然组提交低延迟的同时将 PG 落账并发吞吐提升 4 倍。
const BATCH_SHARDS: usize = 4;
const BATCH_SHARDS_I64: i64 = 4;
const BATCH_MAX_ITEMS: usize = 64;
const BATCH_QUEUE_CAPACITY_PER_SHARD: usize = 512;
/// 每分片批后清理（`billing_sync` 删除与个别异常用户的 `UserGuard` 恢复）并发上限：
/// 4 分片 × 4 = 16，与单分片总上限一致，既不阻挡微批主循环，也不会在 PG 降级时无界堆积清理任务。
const BATCH_CLEANUP_MAX_CONCURRENCY_PER_SHARD: usize = 4;

struct BatchSubmit {
    input: OwnedSettlementInput,
    reply: oneshot::Sender<Result<BatchOutcome, LedgerError>>,
}

#[derive(Default)]
enum BatcherState {
    #[default]
    Idle,
    Running {
        tx: mpsc::Sender<BatchSubmit>,
        handle: tokio::task::JoinHandle<()>,
    },
    Drained,
}

/// 普通成功结算的进程内分片微批组提交器：按 `user_id` 哈希到独立分片，将每分片上一批写库期间
/// 攒下的（最多 64 笔）普通与活跃订阅结算合并成一次 PG `UNNEST` 组提交事务 + 一次并发 Redis
/// `commit_in_source_batch` + 一次批量 `DELETE billing_sync`。
/// 被 `UserGuard` 阻塞的个别用户、跨窗订阅或重复条目通过 `BatchOutcome::Fallback` 即刻退回调用方单笔路径，
/// 不拖累同批其他用户。
pub struct SettlementBatcher {
    shards: [Mutex<BatcherState>; BATCH_SHARDS],
}

impl Default for SettlementBatcher {
    fn default() -> Self {
        Self {
            shards: std::array::from_fn(|_| Mutex::new(BatcherState::Idle)),
        }
    }
}

impl SettlementBatcher {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    fn shard_for(&self, user_id: i64) -> &Mutex<BatcherState> {
        let idx = usize::try_from(user_id.rem_euclid(BATCH_SHARDS_I64)).unwrap_or(0);
        &self.shards[idx]
    }

    fn sender(
        &self,
        user_id: i64,
        pg: &PgPool,
        ledger: &BalanceLedger,
        gate: &Arc<Semaphore>,
    ) -> Option<mpsc::Sender<BatchSubmit>> {
        let mut guard = self
            .shard_for(user_id)
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match &*guard {
            BatcherState::Running { tx, .. } => Some(tx.clone()),
            BatcherState::Drained => None,
            BatcherState::Idle => {
                let (tx, rx) = mpsc::channel(BATCH_QUEUE_CAPACITY_PER_SHARD);
                let handle = tokio::spawn(run_batcher(
                    pg.clone(),
                    ledger.clone(),
                    Arc::clone(gate),
                    rx,
                ));
                *guard = BatcherState::Running {
                    tx: tx.clone(),
                    handle,
                };
                Some(tx)
            }
        }
    }

    async fn submit(
        &self,
        pg: &PgPool,
        ledger: &BalanceLedger,
        gate: &Arc<Semaphore>,
        input: OwnedSettlementInput,
    ) -> Result<BatchOutcome, LedgerError> {
        let Some(tx) = self.sender(input.user_id, pg, ledger, gate) else {
            return Ok(BatchOutcome::Fallback);
        };
        let (reply, rx) = oneshot::channel();
        if tx.try_send(BatchSubmit { input, reply }).is_err() {
            return Ok(BatchOutcome::Fallback);
        }
        rx.await.unwrap_or(Ok(BatchOutcome::Fallback))
    }

    /// 优雅下线收尾：关闭全部分片提交通道并在同一 `cap` 窗口内并发等待各分片完成已回复批次的
    /// `finish.run()` 清理，避免在 `settlements.wait_idle` 返回后截断 `billing_sync` 清理与异常恢复。
    pub async fn drain(&self, cap: Duration) {
        let mut handles = Vec::with_capacity(BATCH_SHARDS);
        for shard in &self.shards {
            let running = {
                let mut guard = shard
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                match std::mem::replace(&mut *guard, BatcherState::Drained) {
                    BatcherState::Running { tx, handle } => Some((tx, handle)),
                    BatcherState::Idle | BatcherState::Drained => None,
                }
            };
            if let Some((tx, handle)) = running {
                drop(tx);
                handles.push(handle);
            }
        }
        if handles.is_empty() {
            return;
        }
        let timed_out = tokio::time::timeout(cap, futures::future::join_all(handles.iter_mut()))
            .await
            .is_err();
        if timed_out {
            tracing::warn!(
                timeout_secs = cap.as_secs(),
                shards = handles.len(),
                "结算微批组提交器未在下线窗口内完成余批收尾，已中止等待"
            );
            for handle in handles {
                handle.abort();
            }
        }
    }
}

async fn run_batcher(
    pg: PgPool,
    ledger: BalanceLedger,
    gate: Arc<Semaphore>,
    mut rx: mpsc::Receiver<BatchSubmit>,
) {
    let mut pending: Vec<BatchSubmit> = Vec::with_capacity(BATCH_MAX_ITEMS);
    let mut cleanups = tokio::task::JoinSet::new();
    let cleanup_sem = Arc::new(Semaphore::new(BATCH_CLEANUP_MAX_CONCURRENCY_PER_SHARD));
    while let Some(first) = rx.recv().await {
        // 顺手回收已完成的清理任务，防止 JoinSet 堆积句柄
        while cleanups.try_join_next().is_some() {}
        pending.push(first);
        // 自然组提交：只收此刻已在队列里的（上一批写库期间到达的），不为凑批干等。原来固定再等 2 ms，
        // 线上几乎每批只有一笔，这 2 ms 每次都压在客户端的结尾帧前面
        while pending.len() < BATCH_MAX_ITEMS {
            match rx.try_recv() {
                Ok(item) => pending.push(item),
                Err(_) => break,
            }
        }
        let batch = std::mem::take(&mut pending);
        let batch_len = batch.len();
        let (inputs, replies): (Vec<_>, Vec<_>) =
            batch.into_iter().map(|b| (b.input, b.reply)).unzip();
        let permit = gate.acquire().await;
        let started = std::time::Instant::now();
        // 单批 panic 兜底：不让微批协程永久退出（退出会导致后续所有提交永久退化为单笔路径）
        let outcomes = futures::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(
            okapi_ledger::sync::record_batch_then_finish(&pg, &ledger, &inputs),
        ))
        .await;
        drop(permit);
        if let Ok((outcomes, finish)) = outcomes {
            let fallbacks = outcomes
                .iter()
                .filter(|o| matches!(o, Ok(BatchOutcome::Fallback) | Err(_)))
                .count();
            okapi_kernel::metrics::global().record_settlement_batch(
                batch_len,
                started.elapsed(),
                fallbacks,
            );
            // PG 已提交、Redis 已结账（余额已是结算后的数）就先回复；随后把 `finish.run()`
            // 卸载到受追踪的有限并发 `JoinSet`，避免单个用户的 `UserGuard` 慢恢复队头阻塞整台网关的微批提交。
            for (reply, outcome) in replies.into_iter().zip(outcomes) {
                let _ = reply.send(outcome);
            }
            if finish.needs_work() {
                // 先抢占信号量再 spawn，避免 PG 退化期间清理协程在信号量外无界堆积内存；
                // 满载时直接让 worker `sync::recover_pending` 兜底消费持久化的 `billing_sync` 行。
                match Arc::clone(&cleanup_sem).try_acquire_owned() {
                    Ok(permit) => {
                        cleanups.spawn(async move {
                            let _guard = permit;
                            if futures::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(
                                finish.run(),
                            ))
                            .await
                            .is_err()
                            {
                                tracing::error!(
                                    batch_len,
                                    "settlement batch cleanup panicked; billing_sync rows remain for recovery"
                                );
                            }
                        });
                    }
                    Err(_) => {
                        tracing::debug!(
                            batch_len,
                            "settlement batch cleanup concurrency saturated; deferring billing_sync cleanup to worker"
                        );
                    }
                }
            }
        } else {
            tracing::error!(
                batch_len,
                "settlement micro-batcher panicked; falling back affected entries to single-row path"
            );
            okapi_kernel::metrics::global().record_settlement_batch(
                batch_len,
                started.elapsed(),
                batch_len,
            );
            for reply in replies {
                let _ = reply.send(Ok(BatchOutcome::Fallback));
            }
        }
    }
    // 优雅下线时等所有已派发的批后清理与异常恢复任务收敛（由 `SettlementBatcher::drain` 限时兜底）
    while cleanups.join_next().await.is_some() {}
}

/// 一笔普通结算的去向。
enum Settled {
    /// 已落 PG；`true` = 这次插入了新账（重复请求是 `false`）。
    Persisted(bool),
    /// 没落上，交给重试日志或后台重试。
    HandedOff,
}

impl AppState {
    pub async fn prepare_settlement(&self, input: &mut SettlementInput<'_>) {
        if input.dimensions.diagnostics.is_none() {
            input.dimensions.diagnostics = super::super::diagnostics::snapshot();
        }
        if let Some(code) = input.error_code {
            let diagnostics = input
                .dimensions
                .diagnostics
                .get_or_insert_with(|| serde_json::json!({}));
            if diagnostics.get("error_phase").is_none() {
                diagnostics["error_phase"] =
                    serde_json::json!(super::super::diagnostics::phase(code));
            }
        } else if let Some(diagnostics) = input
            .dimensions
            .diagnostics
            .as_mut()
            .and_then(serde_json::Value::as_object_mut)
            && diagnostics
                .get(super::super::diagnostics::REQUEST_FAILED)
                .and_then(serde_json::Value::as_bool)
                != Some(true)
        {
            diagnostics.remove("error_phase");
            diagnostics.remove("error_message");
        }
        // 来源 IP 记录开关（settings.record_ip_log，缺省 true）。收口在这里而非各端点：
        // 七个计费端点全部经 settle_write，关一处即全站不落 IP（PG 列与 CH 列一起）。
        // docs/database.md 早写着「记录与否走 settings.record_ip_log」，但此前全仓无人读它，
        // 站长关不掉——属隐私合规缺口而非功能缺失。
        if input.client_ip.is_some() && !self.record_ip_log().await {
            input.client_ip = None;
        }
        self.prepare_upstream_cost(input).await;
    }

    /// 成功落账的金额记进渠道 key 的当日消费（`spend:ck:*`，日消费上限闸与 least_usage 选路的输入），
    /// 并即时失效该渠道的本地周期用量短缓存，确保下一次请求立即感知最新消费/token 累计。
    /// 七个计费端点与补写路径都在落账成功处调它，同一 request_id 只会落账一次，所以不会重复累加。
    pub(crate) async fn record_key_spend(&self, input: &SettlementInput<'_>) {
        if input.log_type != 2 {
            return;
        }
        if let Some(channel_id) = input.channel_id {
            for period in ["day", "week", "month", "total"] {
                self.routing
                    .channel_local_usage_cache
                    .invalidate(&(channel_id, period))
                    .await;
            }
        }
        if let Some(key) = input.channel_key_id
            && input.amount.as_micros() > 0
        {
            self.sched
                .channel_key_spend_add(key, input.amount.as_micros())
                .await;
        }
    }

    /// 这笔账的上游成本（API 等价）记进渠道 key 的烧速计数：额度预判拿它外推两次观测之间的用量。
    /// 只算聊天类请求；成本未知（没有定价基准）就不记。
    pub(crate) async fn record_key_burn(&self, input: &SettlementInput<'_>) {
        if input.log_type != 2 {
            return;
        }
        if let (Some(key), Some(cost)) = (input.channel_key_id, input.upstream_cost) {
            super::super::account_control::forecast::record_burn(self, key, cost.as_micros()).await;
        }
    }

    async fn prepare_upstream_cost(&self, input: &mut SettlementInput<'_>) {
        if input.log_type == 2 {
            if input
                .pricing_snapshot
                .as_ref()
                .is_none_or(|s| s.get("server_tool_cost_coverage").is_none())
                && let Some(coverage) = super::super::server_tools::ToolAdmission::default()
                    .cost_coverage(input.usage.server_tool_usage)
            {
                input
                    .pricing_snapshot
                    .get_or_insert_with(|| serde_json::json!({}))["server_tool_cost_coverage"] =
                    coverage;
            }
            if has_unpriced_tool_usage(input.pricing_snapshot.as_ref()) {
                input.upstream_cost = None;
                return;
            }
        }
        if input.upstream_cost.is_some() || input.log_type != 2 || input.list_price.is_negative() {
            return;
        }
        let Some(channel) = input.channel_id else {
            return;
        };
        // Only old payloads without provenance use the compatibility lookup.
        // A malformed existing basis must never be replaced with newer configuration.
        let has_basis = input
            .pricing_snapshot
            .as_ref()
            .is_some_and(|snapshot| snapshot.get("upstream_cost_basis").is_some());
        if !has_basis && let Some(cost_milli) = self.channel_cost_milli(channel).await {
            super::super::upstream_cost::pin_legacy(
                input
                    .pricing_snapshot
                    .get_or_insert_with(|| serde_json::json!({})),
                channel,
                cost_milli,
                input.list_price,
            );
        }
        input.upstream_cost = input.pricing_snapshot.as_ref().and_then(|snapshot| {
            super::super::upstream_cost::estimate(snapshot, channel, input.list_price)
        });
        if input.upstream_cost.is_none() {
            tracing::warn!(request_id = %input.request_id, "upstream cost basis invalid, unavailable or overflowing; estimate remains unknown");
        }
    }

    pub(crate) async fn persist_success(
        &self,
        input: SettlementInput<'_>,
    ) -> Result<bool, okapi_ledger::LedgerError> {
        let video_task = input.dimensions.endpoint == VIDEO_ENDPOINT;
        if !video_task {
            match self
                .flow
                .settle_batcher
                .submit(
                    &self.pg,
                    &self.ledger,
                    &self.flow.settle_gate,
                    OwnedSettlementInput::from(input.clone()),
                )
                .await?
            {
                BatchOutcome::Inserted => return Ok(true),
                BatchOutcome::Fallback => {}
            }
        }
        // 先轮到该用户（结算队列）再占全局结算闸：排队的结算既不占闸也不占连接，
        // 一个大客户的结算堆积不会挡住其他用户落账；结算队列与准入队列分开，
        // 闸满时等待中的结算也不会挡住该用户的新请求预扣。
        let _turn = self
            .flow
            .settlement_turns
            .wait(input.user_id, super::super::user_turns::SETTLEMENT_WAIT)
            .await?;
        let _permit = self.flow.settle_gate.acquire().await;
        if !video_task {
            return okapi_ledger::sync::record(&self.pg, &self.ledger, input).await;
        }
        let mut guard = okapi_ledger::holds::UserGuard::acquire(&self.pg, input.user_id).await?;
        let mut tx = guard.connection()?.begin().await?;
        let inserted = okapi_ledger::sync::record_in_tx(&mut tx, input.clone()).await?;
        if let (Some(task_id), Some(channel_key_id)) =
            (input.upstream_request_id, input.channel_key_id)
        {
            okapi_store::video_tasks::record_in_tx(
                &mut tx,
                input.user_id,
                task_id,
                input.request_id,
                channel_key_id,
            )
            .await?;
        }
        tx.commit().await?;
        if let Err(error) = guard.synchronize(&self.ledger).await {
            tracing::error!(request_id=%input.request_id,%error,"video charge awaiting hot ledger recovery");
        }
        Ok(inserted)
    }

    /// Persist the actual usage before closing Redis. Pending completions survive
    /// process loss and are retried by the worker; stats run once per inserted bill.
    ///
    /// 落账在受跟踪的后台任务里跑：客户端断开时 handler future 被丢弃，若结算随之中断，
    /// 调用方的失败守卫会先写 0 元失败账，按 request_id 先到先得，补记的扣费就被当重放跳过。
    /// 调用方须在调用前解除失败守卫。
    pub async fn settle_success(
        &self,
        input: SettlementInput<'_>,
    ) -> Result<bool, okapi_kernel::error::AppError> {
        self.settle_success_inner(input, None).await
    }

    /// 与 [`Self::settle_success`] 相同，并在成功新落账后的后台收尾任务里并发记录渠道 key 时延样本
    /// （供对话类端点复用于 `least_latency` 选路，省去单次 Redis EWMA 写入的额外 `tokio::spawn`）。
    pub async fn settle_success_with_key_latency(
        &self,
        input: SettlementInput<'_>,
        channel_key_id: i64,
        latency_ms: i32,
    ) -> Result<bool, okapi_kernel::error::AppError> {
        self.settle_success_inner(input, Some((channel_key_id, latency_ms)))
            .await
    }

    async fn settle_success_inner(
        &self,
        mut input: SettlementInput<'_>,
        key_latency: Option<(i64, i32)>,
    ) -> Result<bool, okapi_kernel::error::AppError> {
        // 诊断挂在调用方任务的 task-local 上，离开前取走
        if input.dimensions.diagnostics.is_none() {
            input.dimensions.diagnostics = super::super::diagnostics::snapshot();
        }
        let owned = okapi_ledger::pg::OwnedSettlementInput::from(input);
        let (done, result) = tokio::sync::oneshot::channel();
        let state = self.clone();
        self.settlements.spawn(async move {
            // 准备（补诊断、算上游成本等）在这里做一次：落账与落账后的统计（烧速要用上游成本）用同一份
            let mut input = owned.as_input();
            let settled = {
                let _backlog = super::BacklogGuard::enter(&state.flow.settle_backlog);
                state.prepare_settlement(&mut input).await;
                state.settle_success_attached(input.clone()).await
            };
            let persisted = match &settled {
                Ok(Settled::Persisted(inserted)) => Some(*inserted),
                _ => None,
            };
            // 落账一完成就放行调用方（流式结尾帧 / 非流式响应体）；统计计数与清理留在这个受跟踪的任务里接着做
            let _ = done.send(settled.map(|settled| matches!(settled, Settled::Persisted(true))));
            if let Some(inserted) = persisted {
                if inserted && let Some((channel_key_id, latency_ms)) = key_latency {
                    Box::pin(async {
                        tokio::join!(
                            state.after_persisted(&input, inserted),
                            super::super::auth::record_channel_key_latency(
                                &state,
                                channel_key_id,
                                latency_ms,
                            ),
                        );
                    })
                    .await;
                } else {
                    Box::pin(state.after_persisted(&input, inserted)).await;
                }
            }
        });
        result
            .await
            .map_err(|_| okapi_kernel::error::AppError::internal())?
    }

    /// 落账之后的统计与清理，所有成功落账的路径（`settle_success`、后台补写、重试日志重放、异步图片任务）
    /// 都只经这一处：运营 KPI、渠道 key 当日消费与烧速、团队成员消费、API key 周期消费与按量规则输入、
    /// 重试日志。只在这笔是新落的（`inserted`）时计数，同一 request_id 不会重复累加。都是 Redis 上的计数，
    /// 跟账务持久性无关、互不依赖，一起发；不压在客户端的结尾帧前面。
    ///
    /// 以前后一半由各入口在 `settle_success` 返回后自己调（八处），后台补写与异步图片任务各漏了几项。
    pub async fn after_persisted(&self, input: &SettlementInput<'_>, inserted: bool) {
        let counters = async {
            if inserted {
                tokio::join!(
                    self.sched
                        .kpi_record(input.usage.total_raw(), input.amount.as_micros(), false),
                    self.record_key_spend(input),
                    self.record_key_burn(input),
                    super::super::auth::record_settlement_counters(
                        self,
                        input.user_id,
                        input.api_key_id,
                        input.member_user_id,
                        input.amount.as_micros(),
                        input.usage.total_raw(),
                    ),
                );
            }
        };
        let ((), _) = tokio::join!(
            counters,
            super::super::settlement_retry::remove(self, input.request_id)
        );
    }

    /// 落账（调用方已做过 `prepare_settlement`）：PG 写不上就留重试日志或交给后台重试。
    async fn settle_success_attached(
        &self,
        input: SettlementInput<'_>,
    ) -> Result<Settled, okapi_kernel::error::AppError> {
        let journaled = super::super::settlement_retry::save_in_flight(self, &input)
            .await
            .is_ok();
        let mut delay = std::time::Duration::from_millis(200);
        for attempt in 0..3u8 {
            match Box::pin(self.persist_success(input.clone())).await {
                Ok(inserted) => return Ok(Settled::Persisted(inserted)),
                Err(error) => {
                    tracing::error!(request_id=%input.request_id, %error, attempt, "durable settlement persistence failed");
                    if super::super::settlement_retry::permanent_failure(&error) {
                        tracing::error!(
                            request_id=%input.request_id, %error,
                            "permanent settlement error; quarantining immediately without refund"
                        );
                        let _ =
                            super::super::settlement_retry::quarantine_direct(self, &input).await;
                        return Ok(Settled::HandedOff);
                    }
                    if attempt < 2 {
                        tokio::time::sleep(delay).await;
                        delay *= 4;
                    } else {
                        if journaled {
                            tracing::warn!(request_id=%input.request_id, "settlement retained in retry journal");
                            let _ = super::super::settlement_retry::due_now(self, input.request_id)
                                .await;
                            return Ok(Settled::HandedOff);
                        }
                        // 开头没留住底（Redis 不可达 / journal 满 / 载荷超限）：再试一次立即留底
                        if super::super::settlement_retry::save(self, &input)
                            .await
                            .is_ok()
                        {
                            tracing::warn!(request_id=%input.request_id, "settlement handed to retry journal after persistence failed");
                            return Ok(Settled::HandedOff);
                        }
                        // 仍留不住：不立刻退款放弃计费，交给后台在保护窗内继续重试落账与留底。
                        // 调用方按「已交接」处理（与进 journal 相同），上游成本已经发生，账不能就此作废。
                        tracing::error!(request_id=%input.request_id, %error, "settlement could not be persisted or journaled; retrying in background");
                        let owned = okapi_ledger::pg::OwnedSettlementInput::from(input.clone());
                        let state = self.clone();
                        self.settlements.spawn(async move {
                            state.settle_in_background(owned.as_input()).await;
                        });
                        return Ok(Settled::HandedOff);
                    }
                }
            }
        }
        Err(okapi_kernel::error::AppError::internal())
    }
}

/// 落账与留底都失败后的后台重试窗口：覆盖预扣保护期（600s），PG 与 Redis 任一恢复即收敛。
/// 预扣若先被 sweep 退回，迟到的落账会经 billing_sync → repair 补扣，账最终仍正确。
pub(super) const BACKGROUND_SETTLEMENT_WINDOW: std::time::Duration =
    std::time::Duration::from_mins(10);
pub(super) const BACKGROUND_SETTLEMENT_MAX_DELAY: std::time::Duration =
    std::time::Duration::from_secs(30);

impl AppState {
    async fn settle_in_background(&self, input: SettlementInput<'_>) {
        let _backlog = super::BacklogGuard::enter(&self.flow.settle_backlog);
        let started = std::time::Instant::now();
        let mut delay = std::time::Duration::from_secs(2);
        let mut draining = self.settlements.subscribe_draining();
        while started.elapsed() < BACKGROUND_SETTLEMENT_WINDOW {
            if *draining.borrow() {
                let _ = super::super::settlement_retry::save(self, &input).await;
                return;
            }
            tokio::select! {
                _ = draining.changed() => {
                    let _ = super::super::settlement_retry::save(self, &input).await;
                    return;
                }
                () = tokio::time::sleep(delay) => {}
            }
            delay = (delay * 2).min(BACKGROUND_SETTLEMENT_MAX_DELAY);
            match Box::pin(self.persist_success(input.clone())).await {
                Ok(inserted) => {
                    Box::pin(self.after_persisted(&input, inserted)).await;
                    tracing::warn!(request_id=%input.request_id, waited_secs = started.elapsed().as_secs(), "background settlement persisted");
                    return;
                }
                Err(error) => {
                    if super::super::settlement_retry::permanent_failure(&error) {
                        // 永久性错误（含 ReservationConflict，PG 可能已落账）必须转入隔离区待人工核查，
                        // 严禁跌落到下方的 `ledger.refund` 擅自退还用户预扣。
                        tracing::error!(
                            request_id=%input.request_id, %error,
                            "permanent settlement error in background retry; quarantining without refund"
                        );
                        let _ =
                            super::super::settlement_retry::quarantine_direct(self, &input).await;
                        return;
                    }
                    if super::super::settlement_retry::save(self, &input)
                        .await
                        .is_ok()
                    {
                        tracing::warn!(request_id=%input.request_id, %error, "background settlement handed to retry journal");
                        return;
                    }
                }
            }
        }
        // 窗口用尽：这是资金路径唯一放弃计费的出口，日志写明，便于从上游与请求日志补账
        tracing::error!(
            request_id=%input.request_id, user_id=input.user_id, amount_micro=input.amount.as_micros(),
            "settlement abandoned: neither PG nor the retry journal recovered within the window; request served unbilled"
        );
        let _ = self
            .ledger
            .refund(input.user_id, input.api_key_id, input.request_id)
            .await;
    }
}

/// A Token-only list price cannot represent complete cost for unpriced tool usage.
fn has_unpriced_tool_usage(snapshot: Option<&serde_json::Value>) -> bool {
    if snapshot
        .and_then(|s| s.get("server_tool_cost_coverage"))
        .is_some_and(|coverage| {
            coverage
                .get("complete")
                .and_then(serde_json::Value::as_bool)
                != Some(true)
        })
    {
        return true;
    }
    snapshot
        .and_then(|s| s.get("server_tool_fees"))
        .and_then(serde_json::Value::as_array)
        .is_some_and(|rows| {
            rows.iter().any(|row| {
                let no_observed_use = row.get("quantity").is_none_or(serde_json::Value::is_null)
                    || row.get("quantity").and_then(serde_json::Value::as_u64) == Some(0);
                !(row.get("requested").and_then(serde_json::Value::as_bool) == Some(false)
                    && no_observed_use)
                    && row.get("pricing").is_none_or(serde_json::Value::is_null)
                    && row.get("quantity").and_then(serde_json::Value::as_u64) != Some(0)
            })
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incomplete_or_malformed_native_coverage_cannot_be_replaced_with_token_only_cost() {
        for coverage in [
            serde_json::json!({"complete":false}),
            serde_json::json!({}),
            serde_json::json!(null),
            serde_json::json!({"complete":"true"}),
        ] {
            assert!(has_unpriced_tool_usage(Some(
                &serde_json::json!({"server_tool_cost_coverage":coverage})
            )));
        }
        assert!(!has_unpriced_tool_usage(Some(
            &serde_json::json!({"server_tool_cost_coverage":{"complete":true}})
        )));
    }

    #[test]
    fn only_unrequested_absent_or_zero_usage_is_exempt_from_unknown_cost() {
        for quantity in [serde_json::Value::Null, serde_json::json!(0)] {
            assert!(!has_unpriced_tool_usage(Some(
                &serde_json::json!({"server_tool_fees":[{"requested":false,"quantity":quantity,"pricing":null}]})
            )));
        }
        for (requested, quantity) in [
            (serde_json::json!(true), serde_json::Value::Null),
            (serde_json::Value::Null, serde_json::Value::Null),
            (serde_json::json!(false), serde_json::json!(1)),
            (serde_json::json!(false), serde_json::json!("bad")),
        ] {
            assert!(has_unpriced_tool_usage(Some(
                &serde_json::json!({"server_tool_fees":[{"requested":requested,"quantity":quantity,"pricing":null}]})
            )));
        }
    }

    #[test]
    fn missing_prices_do_not_turn_tool_costs_into_known_token_only_costs() {
        assert!(!has_unpriced_tool_usage(None));
        for quantity in [serde_json::Value::Null, serde_json::json!(1)] {
            assert!(has_unpriced_tool_usage(Some(
                &serde_json::json!({"server_tool_fees":[{"quantity":quantity,"pricing":null}]})
            )));
        }
        assert!(!has_unpriced_tool_usage(Some(
            &serde_json::json!({"server_tool_fees":[{"quantity":0,"pricing":null}]})
        )));
        assert!(!has_unpriced_tool_usage(Some(
            &serde_json::json!({"server_tool_fees":[{"quantity":null,"pricing":{"billing":"included"}}]})
        )));
    }
}
