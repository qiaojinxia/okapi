//! A reserved media request must end with a charge or a durable failure log.
use super::admission::{Origin, Payer};
use super::state::AppState;
use okapi_ledger::{Pool, SettlementInput};
use std::time::Instant;
use uuid::Uuid;

pub struct Guard {
    state: AppState,
    key: okapi_store::AuthedKey,
    id: Uuid,
    origin: Origin,
    model: String,
    dimensions: okapi_ledger::pg::UsageDimensions,
    started: Instant,
    pool: Pool,
    window: Option<String>,
    channel: Option<(i64, i64)>,
    error_code: String,
    armed: bool,
    trace: Option<super::diagnostics::Trace>,
}
/// 构造 [`Guard`] 的请求与预扣元数据，避免 10 参数位置传参错位。
#[derive(Clone, Copy)]
pub struct GuardSpec<'a> {
    pub request_id: Uuid,
    pub model: &'a str,
    pub requested_model: &'a str,
    pub endpoint: &'a str,
    pub started: Instant,
    pub pool: Pool,
    pub source_window: Option<&'a str>,
    pub origin: &'a Origin,
}

impl Guard {
    pub fn new(state: &AppState, key: &okapi_store::AuthedKey, spec: GuardSpec<'_>) -> Self {
        Self {
            state: state.clone(),
            key: key.clone(),
            id: spec.request_id,
            origin: spec.origin.clone(),
            model: spec.model.to_owned(),
            dimensions: okapi_ledger::pg::UsageDimensions::new(
                spec.requested_model,
                "",
                spec.endpoint,
                spec.endpoint,
            ),
            started: spec.started,
            pool: spec.pool,
            window: spec.source_window.map(str::to_owned),
            channel: None,
            error_code: okapi_api::codes::UPSTREAM_ERROR.to_owned(),
            armed: true,
            trace: super::diagnostics::Trace::current(),
        }
    }
    pub fn channel(&mut self, candidate: &okapi_store::ChannelCandidate) {
        let upstream = candidate.upstream_model(&self.model);
        if let Some(trace) = &self.trace {
            trace.begin(
                candidate,
                upstream.as_ref(),
                &self.dimensions.upstream_endpoint,
            );
        }
        self.channel = Some((candidate.channel_id, candidate.channel_key_id));
        self.dimensions.upstream_model = upstream.into_owned();
    }
    pub fn disarm(&mut self) {
        self.armed = false;
    }
    /// 交给 `settle_success` 前解除；它返回错误时什么账都没落，重新挂上留失败痕。
    pub fn arm(&mut self) {
        self.armed = true;
    }
    pub fn settlement_failed(&mut self, error: &okapi_kernel::error::AppError) {
        self.arm();
        self.error(error);
    }
    pub fn error(&mut self, error: &okapi_kernel::error::AppError) {
        self.error_code.clone_from(&error.code);
    }

    /// 同步释放本次 Redis 预扣并记下失败错误码，确保客户端收到错误响应前余额已恢复；
    /// 随后的 `Drop` 负责写入持久化失败账单（若处理器中途被取消，`Drop` 也会兜底退款）。
    pub async fn fail_refund(
        &mut self,
        error: okapi_kernel::error::AppError,
    ) -> okapi_kernel::error::AppError {
        self.error(&error);
        if let Err(err) = self
            .state
            .ledger
            .refund(self.key.user_id, self.key.key_id, self.id)
            .await
        {
            tracing::error!(
                request_id = %self.id,
                endpoint = %self.dimensions.endpoint,
                error = %err,
                "预扣退款失败（悬置待清理）"
            );
        }
        error
    }

    pub fn upstream(&mut self, model: &str, channel: (i64, i64)) {
        self.channel = Some(channel);
        model.clone_into(&mut self.dimensions.upstream_model);
    }
}
impl Drop for Guard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let state = self.state.clone();
        let key = self.key.clone();
        let id = self.id;
        let origin = self.origin.clone();
        let model = self.model.clone();
        let dimensions = self
            .dimensions
            .clone()
            .with_diagnostics(self.trace.as_ref().map(super::diagnostics::Trace::snapshot));
        let pool = self.pool;
        let window = self.window.clone();
        let channel = self.channel;
        let started = self.started;
        let error_code = self.error_code.clone();
        // Shutdown tracks this detached cleanup, including cancellation of the handler.
        self.state.settlements.spawn(async move {
            let _ = state.ledger.refund(key.user_id, key.key_id, id).await;
            let payer = Payer::new(&state, &key, id, &origin, pool, window.as_deref());
            state
                .settle_write(SettlementInput {
                    channel_id: channel.map(|c| c.0),
                    channel_key_id: channel.map(|c| c.1),
                    latency_ms: i32::try_from(started.elapsed().as_millis()).unwrap_or(i32::MAX),
                    error_code: Some(&error_code),
                    ..payer.settlement(&model, dimensions)
                })
                .await;
        });
    }
}
