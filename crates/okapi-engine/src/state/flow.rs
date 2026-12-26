//! 数据面准入流控、预扣自愈与结算写入入口。

use super::AppState;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

/// `settle_backlog` 的进出计数：Drop 归还，覆盖提前 return 与任务被取消的路径。
pub(super) struct BacklogGuard(Arc<AtomicUsize>);

impl BacklogGuard {
    pub(super) fn enter(counter: &Arc<AtomicUsize>) -> Self {
        counter.fetch_add(1, Ordering::Relaxed);
        Self(Arc::clone(counter))
    }
}

impl Drop for BacklogGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

impl AppState {
    /// 数据面准入（IMPLEMENTATION §12.2）：后台结算积压超过上界即 503 `overloaded`。
    /// 放在鉴权之前——被拒的请求不预扣、不碰上游，连 Redis 鉴权往返也省掉。
    /// 带滞回：超过上界进入泄压，回落到上界的 3/4 以下才恢复——不然积压在阈值附近
    /// 每落几笔就放几笔，状态每秒翻转十来次，翻转日志本身就成了刷屏。
    pub fn check_settle_backlog(&self) -> Result<(), okapi_kernel::error::AppError> {
        let max = self.flow.settle_backlog_max;
        if max == 0 {
            return Ok(());
        }
        let pending = self.flow.settle_backlog.load(Ordering::Relaxed);
        let was_shedding = self.flow.settle_shedding.load(Ordering::Relaxed);
        let shedding = if was_shedding {
            pending > max - max / 4
        } else {
            pending > max
        };
        if shedding != was_shedding
            && self
                .flow
                .settle_shedding
                .compare_exchange(was_shedding, shedding, Ordering::Relaxed, Ordering::Relaxed)
                .is_ok()
        {
            if shedding {
                tracing::warn!(
                    pending,
                    max,
                    "结算积压超过上界，数据面开始泄压（503 overloaded）"
                );
            } else {
                tracing::warn!(pending, max, "结算积压回落，数据面恢复");
            }
        }
        if shedding {
            return Err(okapi_kernel::error::AppError::new(
                axum::http::StatusCode::SERVICE_UNAVAILABLE,
                okapi_api::codes::OVERLOADED,
            )
            .with_param(pending.to_string()));
        }
        Ok(())
    }

    /// 预扣准入：无限额 key 优先走零 PG Redis 快路径（无进程内锁排队、无 PG 连接占用）；
    /// 快路径租约缺失/过期或限额 key 再在进程内按用户排队，轮到了才拿 PG 连接与用户锁（见 `user_turns`）。
    /// 所有计费端点都经这里，单个高并发用户不能把全站连接池耗在等锁上。
    pub async fn reserve_for_key(
        &self,
        limited: bool,
        request: okapi_ledger::ReserveRequest,
        now: chrono::DateTime<chrono::Utc>,
    ) -> Result<okapi_ledger::ReserveOutcome, okapi_ledger::LedgerError> {
        let outcome =
            if !limited && let Some(outcome) = self.ledger.try_reserve_fast(request, now).await? {
                outcome
            } else {
                let _turn = self
                    .flow
                    .admission_turns
                    .wait(request.user_id, crate::user_turns::ADMISSION_WAIT)
                    .await?;
                self.ledger
                    .reserve_for_key(&self.pg, limited, request, now)
                    .await?
            };
        // 热账本丢失自愈：余额不足且这个用户的余额键根本不存在，说明 Redis 丢了数据
        // （重启未持久化 / 淘汰 / FLUSHDB），不是用户没钱。先按用户排队（`admission_turns`）再二次确认
        // 键状态并执行按账本重建，防止高并发单用户把 PG 连接池打穿在同一个 UserGuard 锁上；
        // 排队放行的并发请求若发现键已被前一个请求重建，直接重试准入即可。
        if matches!(outcome, okapi_ledger::ReserveOutcome::Insufficient { .. })
            && matches!(
                self.ledger.balance_present(request.user_id).await,
                Ok(false)
            )
        {
            let _turn = self
                .flow
                .admission_turns
                .wait(request.user_id, crate::user_turns::ADMISSION_WAIT)
                .await?;
            match self.ledger.balance_present(request.user_id).await {
                Ok(true) => {
                    return self
                        .ledger
                        .reserve_for_key(&self.pg, limited, request, now)
                        .await;
                }
                Ok(false) => {
                    tracing::warn!(
                        user_id = request.user_id,
                        "hot balance missing; rebuilding from the ledger"
                    );
                    match okapi_kernel::repair::repair_balance(
                        &self.pg,
                        &self.ledger,
                        request.user_id,
                    )
                    .await
                    {
                        Ok(Some(_)) => {
                            return self
                                .ledger
                                .reserve_for_key(&self.pg, limited, request, now)
                                .await;
                        }
                        Ok(None) => {}
                        Err(error) => {
                            tracing::error!(user_id = request.user_id, %error, "hot balance rebuild failed");
                        }
                    }
                }
                Err(error) => {
                    tracing::debug!(user_id = request.user_id, %error, "balance_present recheck failed");
                }
            }
        }
        Ok(outcome)
    }

    /// 结算记账统一入口：信号量准入 + 瞬时失败退避重试（200ms/800ms/3.2s），
    /// PG 写失败保留 Redis 重试日志，worker 幂等补写；两个后端均故障时保留任务。
    pub fn settle_write<'a>(
        &'a self,
        input: okapi_ledger::SettlementInput<'a>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'a>> {
        Box::pin(self.settle_write_inner(input))
    }

    #[allow(clippy::too_many_lines)]
    async fn settle_write_inner(&self, mut input: okapi_ledger::SettlementInput<'_>) {
        let backlog = BacklogGuard::enter(&self.flow.settle_backlog);
        self.prepare_settlement(&mut input).await;
        // 实时 KPI 挂在这里而非各计费端点：七个端点（chat/embeddings/images/
        // audio/videos/realtime/custom_pass）全部经此收口，加一处即全覆盖，
        // 且本函数已在结算后台任务内，不占客户端可见路径。
        // 只计数据面请求（2 消费 / 5 错误）——退款与管理事件是账务更正，
        // 计进 QPS 会凭空抬高流量读数。
        if matches!(input.log_type, 2 | 5) {
            self.sched
                .kpi_record(
                    input.usage.total_raw(),
                    input.amount.as_micros(),
                    input.log_type == 5,
                )
                .await;
        }
        // 信号量关闭不可能（进程生命周期内不 close）；acquire 失败按直写降级
        let permit = self.flow.settle_gate.acquire().await;
        let journaled = crate::settlement_retry::save_in_flight(self, &input)
            .await
            .is_ok();
        let mut delay = std::time::Duration::from_millis(200);
        for attempt in 0..3u8 {
            match okapi_ledger::record_settlement(&self.pg, input.clone()).await {
                Ok(()) => {
                    let _ = crate::settlement_retry::remove(self, input.request_id).await;
                    return;
                }
                Err(err) if crate::settlement_retry::permanent_failure(&err) => {
                    tracing::error!(
                        request_id = %input.request_id,
                        error = %err,
                        "permanent settlement write error; dropping without retry"
                    );
                    let _ = crate::settlement_retry::remove(self, input.request_id).await;
                    return;
                }
                Err(err) if attempt < 2 => {
                    tracing::warn!(request_id = %input.request_id, error = %err, attempt, "记账失败，退避重试");
                    tokio::time::sleep(delay).await;
                    delay *= 4;
                }
                Err(err) => {
                    tracing::error!(request_id = %input.request_id, error = %err, "settlement deferred to retry journal");
                }
            }
        }
        drop(permit);
        if journaled {
            let _ = crate::settlement_retry::due_now(self, input.request_id).await;
        } else {
            let state = self.clone();
            let owned = okapi_ledger::pg::OwnedSettlementInput::from(input);
            self.settlements.spawn(async move {
                let _backlog = backlog;
                let started = std::time::Instant::now();
                let mut backoff = std::time::Duration::from_secs(2);
                let mut draining = state.settlements.subscribe_draining();
                while started.elapsed() < super::settlement::BACKGROUND_SETTLEMENT_WINDOW {
                    if *draining.borrow() {
                        let _ = crate::settlement_retry::save(&state, &owned.as_input()).await;
                        return;
                    }
                    tokio::select! {
                        _ = draining.changed() => {
                            let _ = crate::settlement_retry::save(&state, &owned.as_input()).await;
                            return;
                        }
                        () = tokio::time::sleep(backoff) => {}
                    }
                    backoff = (backoff * 2).min(super::settlement::BACKGROUND_SETTLEMENT_MAX_DELAY);
                    let attempt = {
                        let _permit = state.flow.settle_gate.acquire().await;
                        okapi_ledger::record_settlement(&state.pg, owned.as_input()).await
                    };
                    match attempt {
                        Ok(()) => return,
                        Err(err) if crate::settlement_retry::permanent_failure(&err) => {
                            tracing::error!(
                                request_id = %owned.request_id,
                                error = %err,
                                "permanent error in background settlement write; quarantining"
                            );
                            let _ = crate::settlement_retry::quarantine_direct(
                                &state,
                                &owned.as_input(),
                            )
                            .await;
                            return;
                        }
                        Err(_) => {
                            if crate::settlement_retry::save(&state, &owned.as_input())
                                .await
                                .is_ok()
                            {
                                return;
                            }
                        }
                    }
                }
                tracing::error!(
                    request_id = %owned.request_id,
                    user_id = owned.user_id,
                    "background settlement write abandoned after retry window expired"
                );
            });
        }
    }
}
