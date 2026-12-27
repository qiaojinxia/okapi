//! failover 主循环：逐个候选尝试、401 强刷、429 冷却、耗尽后的回复与致命错误分类。
use super::super::execution_plan::ExecutionPlan;
use super::super::ingress::Ingress;
use super::{
    AttemptError, FailureReply, ForwardFailure, PreparedBody, ProbeInfo, RequestBilling,
    attempt_json, attempt_stream, build_upstream_body_prepared, eligible_candidates,
    failure_kind_of, lost_tools, needs_outbound_shape, recovery_secs, retriable,
    shape_and_verify_prepared,
};
use axum::http::StatusCode;
use axum::response::Response;
use bytes::Bytes;
use okapi_api::codes;
use okapi_kernel::error::AppError;
use okapi_providers::UpstreamError;
use okapi_providers::account_fault::ChannelModelFault;
use okapi_providers::convert::tool_loss::ToolLossPolicy;
use okapi_store::channels::{ChannelCandidate, KeyFailure};

/// 订阅号短暂限流时同号等待：单次最多等这么久（更长的多半是窗口用尽，等不起）。
const SAME_KEY_429_MAX_WAIT_SECS: i64 = 20;
/// 一次请求在同一个号上累计最多等这么久。
const SAME_KEY_429_BUDGET_SECS: i64 = 60;

type PreviousAttempt = (Option<(i64, i64)>, Option<(String, String)>);

/// 跨候选尝试的累计状态（替代主循环内散落的多个 `mut` 局部变量）。
struct AttemptLedger {
    failover: i16,
    attempted: usize,
    last_code: &'static str,
    last_status: Option<i16>,
    last_mapped_status: Option<u16>,
    last_channel: Option<(i64, i64)>,
    last_upstream: Option<(String, String)>,
    last_kind: Option<KeyFailure>,
    /// 次数用尽或请求不许改投：候选里可能还有好的，与「整个池都试过了」是两回事（见 `exhausted_reply`）。
    stopped_early: bool,
    /// 第一个组不出请求体的候选的拒绝原因：全部候选都组不出来（或请求不许改投）才回给客户端。
    build_rejection_reply: Option<(AppError, (i64, i64))>,
}

impl AttemptLedger {
    const fn new() -> Self {
        Self {
            failover: 0,
            attempted: 0,
            last_code: codes::UPSTREAM_ERROR,
            last_status: None,
            last_mapped_status: None,
            last_channel: None,
            last_upstream: None,
            last_kind: None,
            stopped_early: false,
            build_rejection_reply: None,
        }
    }

    fn begin_candidate(
        &mut self,
        cand: &ChannelCandidate,
        upstream_model: &str,
        endpoint: String,
    ) -> PreviousAttempt {
        let previous = (self.last_channel, self.last_upstream.clone());
        self.last_channel = Some((cand.channel_id, cand.channel_key_id));
        self.last_upstream = Some((upstream_model.to_owned(), endpoint));
        previous
    }

    /// 被并发 / 准入挡下的候选不算一次真实尝试，恢复成上一次真实失败的渠道与上游。
    fn rollback_busy(&mut self, previous: PreviousAttempt, code: &'static str) {
        self.attempted = self.attempted.saturating_sub(1);
        if self.attempted > 0 {
            (self.last_channel, self.last_upstream) = previous;
        } else {
            self.last_code = code;
        }
    }

    fn record_retryable(
        &mut self,
        cand: &ChannelCandidate,
        code: &'static str,
        upstream_status: Option<i16>,
        failure_kind: KeyFailure,
    ) {
        self.last_code = code;
        self.last_status = upstream_status;
        self.last_mapped_status = upstream_status
            .and_then(|s| u16::try_from(s).ok())
            .and_then(|raw| {
                let mapped = cand.mapped_error_status(raw);
                (mapped != raw).then_some(mapped)
            });
        self.last_kind = Some(failure_kind);
    }

    fn into_fatal(self, cand: &ChannelCandidate, mut failure: ForwardFailure) -> ForwardFailure {
        if let FailureReply::Upstream { status, .. } = &mut failure.reply {
            *status = cand.mapped_error_status(*status);
        }
        failure.failover_count = self.failover;
        failure.upstream = self.last_upstream.map(Box::new);
        failure
    }

    async fn finish(self, bill: &RequestBilling) -> ForwardFailure {
        if self.attempted == 0 {
            if let Some((rejection, channel)) = self.build_rejection_reply {
                return ForwardFailure::app(rejection, self.failover, Some(channel));
            }
            return ForwardFailure::app(
                AppError::new(StatusCode::SERVICE_UNAVAILABLE, codes::NO_AVAILABLE_CHANNEL),
                0,
                self.last_channel,
            );
        }
        let err_code = self.last_code;
        let mut reply = exhausted_reply(
            bill,
            err_code,
            self.last_status,
            self.last_kind,
            self.stopped_early,
        )
        .await;
        if let Some(mapped) = self.last_mapped_status
            && let Ok(mapped_status) = StatusCode::from_u16(mapped)
        {
            reply.status = mapped_status;
            if mapped_status == StatusCode::TOO_MANY_REQUESTS {
                codes::RATE_LIMITED.clone_into(&mut reply.code);
            }
        }
        let mut failure = ForwardFailure::app(reply, self.failover, self.last_channel);
        // 请求日志里仍记真实的上游失败原因；客户端看到的状态与它可以不同（见 `exhausted_reply`）
        err_code.clone_into(&mut failure.error_code);
        failure.upstream_status = self.last_status;
        failure.upstream = self.last_upstream.map(Box::new);
        failure
    }
}

struct CandidateRun<'a> {
    bill: &'a RequestBilling,
    info: &'a ProbeInfo,
    raw_body: &'a Bytes,
    upstream_model: &'a str,
    base: &'a str,
    responses_body: bool,
    failover: i16,
    sticky_layer: i16,
    last_resort: bool,
    oauth: bool,
}

enum ForeignAction {
    None,
    Retry,
    Failover,
}

struct PreparedCandidate {
    upstream_model: String,
    body_up: PreparedBody,
    plan: ExecutionPlan,
    responses_body: bool,
    base: String,
}

async fn prepare_candidate(
    bill: &RequestBilling,
    info: &ProbeInfo,
    cand: &ChannelCandidate,
    body: &Bytes,
    parsed: &mut Option<serde_json::Value>,
) -> Result<PreparedCandidate, UpstreamError> {
    let upstream_model = cand.upstream_model(&bill.model).into_owned();
    let keep_value = needs_outbound_shape(bill, cand);
    let (body_up, plan) = build_upstream_body_prepared(
        bill,
        info,
        cand,
        body,
        &upstream_model,
        parsed.take(),
        keep_value,
    )?;
    let responses_body = bill.ingress == Ingress::Responses || plan.native_responses();
    let body_up = strip_known_foreign_content(bill, cand, responses_body, body_up).await?;
    let base = cand.api_base.clone().unwrap_or_else(|| {
        okapi_providers::registry::lookup(&cand.provider)
            .and_then(|adapter| adapter.default_base)
            .unwrap_or_default()
            .to_owned()
    });
    Ok(PreparedCandidate {
        upstream_model,
        body_up,
        plan,
        responses_body,
        base,
    })
}

#[allow(clippy::too_many_lines)]
pub(super) async fn try_model(
    bill: &RequestBilling,
    info: &ProbeInfo,
    body: &Bytes,
    parsed: &mut Option<serde_json::Value>,
) -> Result<Response, ForwardFailure> {
    let (candidates, sticky_key) = eligible_candidates(bill, info, false).await?;
    let mut ledger = AttemptLedger::new();
    let attempt_cap = bill.attempt_cap();
    let total = super::super::scheduler::CandidateSet::len(&candidates);
    let can_failover = bill.prefs.allow_fallbacks && bill.response_parent.is_none();

    for (index, mut cand) in candidates.into_iter().enumerate() {
        if ledger.attempted >= attempt_cap {
            ledger.stopped_early = true;
            break;
        }
        bill.apply_pool_policy(&mut cand);
        // key 级 RPM / 当日消费闸：挡下的候选不算一次尝试
        if let Err(closed) = super::super::key_gate::check(&bill.state, &cand).await {
            tracing::debug!(
                channel_key = cand.channel_key_id,
                gate = closed.param(),
                "key 闸已关，跳过候选"
            );
            continue;
        }
        let prepared = match prepare_candidate(bill, info, &cand, body, parsed).await {
            Ok(prepared) => prepared,
            Err(err) => {
                let rejection = build_error_reply(&err);
                let channel = (cand.channel_id, cand.channel_key_id);
                if !can_failover {
                    return Err(ForwardFailure::app(
                        rejection,
                        ledger.failover,
                        Some(channel),
                    ));
                }
                tracing::debug!(
                    request_id = %bill.request_id,
                    channel_key = cand.channel_key_id,
                    code = %rejection.code,
                    "候选组不出上游请求体，换下一个候选"
                );
                ledger
                    .build_rejection_reply
                    .get_or_insert((rejection, channel));
                continue;
            }
        };
        ledger.attempted += 1;
        let last_resort = index + 1 == total || ledger.attempted >= attempt_cap || !can_failover;
        let endpoint = prepared.plan.endpoint_for(&cand, bill.is_stream);
        let previous =
            ledger.begin_candidate(&cand, &prepared.upstream_model, endpoint.into_owned());
        let run = CandidateRun {
            bill,
            info,
            raw_body: body,
            upstream_model: &prepared.upstream_model,
            base: &prepared.base,
            responses_body: prepared.responses_body,
            failover: ledger.failover,
            sticky_layer: sticky_layer_for(bill, sticky_key, cand.channel_key_id),
            last_resort,
            oauth: super::super::oauth_cred::is_oauth_provider(&cand.provider),
        };
        match run_candidate_loop(
            &run,
            &mut cand,
            prepared.plan,
            prepared.body_up,
            &mut ledger.last_upstream,
        )
        .await
        {
            Ok(resp) => {
                record_candidate_success(bill, &cand).await;
                return Ok(resp);
            }
            Err(AttemptError::Retriable {
                code,
                upstream_status,
                failure_kind,
                model_fault,
            }) => {
                if code == codes::NO_AVAILABLE_CHANNEL {
                    ledger.rollback_busy(previous, code);
                    continue;
                }
                record_candidate_failure(
                    bill,
                    &cand,
                    code,
                    upstream_status,
                    failure_kind,
                    model_fault,
                )
                .await;
                ledger.record_retryable(&cand, code, upstream_status, failure_kind);
                // 先判再自增：拒绝改投时不虚增 failover_count
                if !can_failover {
                    tracing::debug!(request_id = %bill.request_id, "请求声明 allow_fallbacks=false，不再改投");
                    ledger.stopped_early = true;
                    break;
                }
                ledger.failover = ledger.failover.saturating_add(1);
            }
            Err(AttemptError::Fatal(failure)) => return Err(ledger.into_fatal(&cand, failure)),
        }
    }

    Err(ledger.finish(bill).await)
}

const fn sticky_layer_for(bill: &RequestBilling, sticky_key: Option<i64>, key_id: i64) -> i16 {
    if bill.response_parent.is_some() {
        1
    } else if matches!(sticky_key, Some(id) if id == key_id) {
        2
    } else {
        3
    }
}

/// 去掉本账号上回拒过的会话密文，避免每轮先吃一次 400 再重发。
async fn strip_known_foreign_content(
    bill: &RequestBilling,
    cand: &ChannelCandidate,
    responses_body: bool,
    body_up: PreparedBody,
) -> Result<PreparedBody, UpstreamError> {
    if responses_body
        && let Some(session) = bill.session.as_deref()
        && let Some(known) =
            super::foreign_content::rejected(bill.user_id, session, cand.channel_key_id).await
    {
        let bytes = body_up.into_bytes()?;
        if let Some((stripped, dropped)) =
            okapi_providers::responses::without_encrypted_items(&bytes, |_, digest| {
                digest.is_some_and(|digest| known.contains(&digest))
            })
        {
            tracing::debug!(
                request_id = %bill.request_id,
                channel_key = cand.channel_key_id,
                reasoning = dropped.reasoning,
                compaction = dropped.compaction,
                "去掉本账号拒过的加密项"
            );
            bill.trace.set(
                "dropped_known_foreign",
                serde_json::json!({"reasoning": dropped.reasoning, "compaction": dropped.compaction}),
            );
            return Ok(PreparedBody::Bytes(stripped));
        }
        return Ok(PreparedBody::Bytes(bytes));
    }
    Ok(body_up)
}

async fn run_candidate_loop(
    run: &CandidateRun<'_>,
    cand: &mut ChannelCandidate,
    mut plan: ExecutionPlan,
    initial_body: PreparedBody,
    last_upstream: &mut Option<(String, String)>,
) -> Result<Response, AttemptError> {
    // §3.6：连接/超时/5xx 允许同 key 先重试；次数按渠道配并与池策略上限取较小值
    let same_key_retries = run
        .bill
        .effective_policy
        .max_same_channel_retries
        .map_or(cand.same_key_retries, |cap| cand.same_key_retries.min(cap));
    let mut retry: i16 = 0;
    let mut refreshed_401 = false;
    let mut dropped_reasoning = false;
    let mut waited_429_secs: i64 = 0;
    let mut pending_body = Some(initial_body);
    let mut body_up = Bytes::new();
    let mut override_headers = okapi_providers::request_overrides::OverrideHeaderPatch::default();
    loop {
        if run.oauth {
            fetch_fresh_oauth(run.bill, cand, run.failover).await?;
        }
        run.bill.trace.begin(
            cand,
            run.upstream_model,
            &plan.endpoint_for(cand, run.bill.is_stream),
        );
        if let Some(unshaped) = pending_body.take() {
            let (encoded, headers) =
                shape_and_verify_prepared(run.bill, cand, unshaped, plan.native_responses())
                    .map_err(|err| {
                        classify_fatal(err, run.failover, (cand.channel_id, cand.channel_key_id))
                    })?;
            body_up = encoded;
            override_headers = headers;
        }
        let mut err =
            match send_once(run, cand, plan, body_up.clone(), &override_headers, retry).await {
                Ok(resp) => break Ok(resp),
                Err(err) => err,
            };
        if run.oauth && handle_oauth_401(run.bill, cand, &mut err, &mut refreshed_401).await {
            retry = retry.saturating_add(1);
            continue;
        }
        if maybe_wait_same_key_429(run, cand, &mut err, &mut waited_429_secs).await {
            retry = retry.saturating_add(1);
            continue;
        }
        match handle_foreign_encrypted_content(
            run,
            cand,
            &err,
            &mut body_up,
            &mut dropped_reasoning,
        )
        .await
        {
            ForeignAction::Retry => continue,
            ForeignAction::Failover => {
                break Err(AttemptError::Retriable {
                    code: codes::UPSTREAM_ERROR,
                    upstream_status: Some(400),
                    failure_kind: KeyFailure::Request,
                    model_fault: None,
                });
            }
            ForeignAction::None => {}
        }
        if let Some((rebuilt, next_plan)) =
            try_fallback_responses_to_chat(run, cand, plan, &err, last_upstream)
        {
            plan = next_plan;
            pending_body = Some(rebuilt);
            continue;
        }
        if retry < same_key_retries && is_transient_retry(&err) {
            retry += 1;
            tracing::debug!(
                channel_key = cand.channel_key_id,
                retry,
                same_key_retries,
                "瞬态失败，同 key 重试"
            );
            continue;
        }
        break Err(err);
    }
}

/// Keep the candidate equal to the token actually sent; a forced refresh can
/// then distinguish a rejected token from one another request just rotated.
async fn fetch_fresh_oauth(
    bill: &RequestBilling,
    cand: &mut ChannelCandidate,
    failover: i16,
) -> Result<(), AttemptError> {
    match tokio::time::timeout_at(
        bill.deadline(),
        super::super::oauth_cred::fresh_credential(&bill.state, cand),
    )
    .await
    .unwrap_or(Err(UpstreamError::Timeout))
    {
        Ok(credential) => {
            cand.credential = credential.to_plaintext();
            Ok(())
        }
        Err(err) => Err(classify_fatal(
            super::super::oauth_cred::unavailable(err),
            failover,
            (cand.channel_id, cand.channel_key_id),
        )),
    }
}

async fn send_once(
    run: &CandidateRun<'_>,
    cand: &ChannelCandidate,
    plan: ExecutionPlan,
    body_up: Bytes,
    override_headers: &okapi_providers::request_overrides::OverrideHeaderPatch,
    retry: i16,
) -> Result<Response, AttemptError> {
    let attempt = async {
        if run.info.stream {
            attempt_stream(
                run.bill,
                cand,
                plan,
                run.base,
                body_up,
                override_headers,
                run.failover,
                run.sticky_layer,
                retry,
                run.last_resort,
            )
            .await
        } else {
            attempt_json(
                run.bill,
                cand,
                plan,
                run.base,
                body_up,
                override_headers,
                run.failover,
                run.sticky_layer,
                retry,
            )
            .await
        }
    };
    tokio::time::timeout_at(run.bill.deadline(), attempt)
        .await
        .unwrap_or_else(|_| {
            Err(AttemptError::Retriable {
                code: codes::UPSTREAM_TIMEOUT,
                upstream_status: None,
                failure_kind: KeyFailure::Request,
                model_fault: None,
            })
        })
}

async fn handle_oauth_401(
    bill: &RequestBilling,
    cand: &mut ChannelCandidate,
    err: &mut AttemptError,
    refreshed_401: &mut bool,
) -> bool {
    if !matches!(
        err,
        AttemptError::Retriable {
            upstream_status: Some(401),
            ..
        }
    ) {
        return false;
    }
    if !*refreshed_401 {
        *refreshed_401 = true;
        let refreshed = tokio::time::timeout_at(
            bill.deadline(),
            super::super::oauth_cred::refresh_rejected_credential(&bill.state, cand),
        )
        .await
        .unwrap_or(Err(UpstreamError::Timeout));
        match refreshed {
            Ok(credential) => {
                cand.credential = credential.to_plaintext();
                return true;
            }
            Err(refresh_err) => bill.trace.failure(&refresh_err),
        }
    }
    if let AttemptError::Retriable { failure_kind, .. } = err {
        // invalid_grant already persisted status=6; store-side status guards preserve it.
        *failure_kind = KeyFailure::RateLimited {
            retry_after_secs: Some(30),
        };
    }
    false
}

/// 订阅号短暂限流时兜底 5s 冷却；若已是最后一个候选且在预算与截止时间内，同号等待后重试。
async fn maybe_wait_same_key_429(
    run: &CandidateRun<'_>,
    cand: &ChannelCandidate,
    err: &mut AttemptError,
    waited_429_secs: &mut i64,
) -> bool {
    if !run.oauth {
        return false;
    }
    let AttemptError::Retriable {
        failure_kind: KeyFailure::RateLimited { retry_after_secs },
        upstream_status: Some(429),
        ..
    } = err
    else {
        return false;
    };
    let wait = retry_after_secs.unwrap_or(5);
    *retry_after_secs = Some(wait);
    if run.last_resort
        && wait <= SAME_KEY_429_MAX_WAIT_SECS
        && waited_429_secs.saturating_add(wait) <= SAME_KEY_429_BUDGET_SECS
        && let Ok(pause) = u64::try_from(wait).map(std::time::Duration::from_secs)
        && tokio::time::Instant::now() + pause < run.bill.deadline()
    {
        *waited_429_secs = waited_429_secs.saturating_add(wait);
        tracing::info!(
            request_id = %run.bill.request_id,
            channel_key = cand.channel_key_id,
            wait,
            "订阅号短暂限流且没有别的候选，同号等待后重试"
        );
        run.bill.trace.set(
            "same_key_429_wait_secs",
            serde_json::Value::from(*waited_429_secs),
        );
        tokio::time::sleep(pause).await;
        return true;
    }
    false
}

/// 会话换号后历史里的加密推理项 / 压缩项验不过：记录密文；压缩项优先改投，推理项（或末候选压缩项）剥离重发。
async fn handle_foreign_encrypted_content(
    run: &CandidateRun<'_>,
    cand: &ChannelCandidate,
    err: &AttemptError,
    body_up: &mut Bytes,
    dropped_reasoning: &mut bool,
) -> ForeignAction {
    if !run.responses_body
        || *dropped_reasoning
        || !matches!(
            err,
            AttemptError::Fatal(ForwardFailure {
                reply: FailureReply::Upstream { status, body },
                ..
            }) if okapi_providers::responses::rejects_foreign_encrypted_content(*status, body)
        )
    {
        return ForeignAction::None;
    }
    if let Some(session) = run.bill.session.as_deref() {
        super::foreign_content::remember(
            run.bill.user_id,
            session,
            cand.channel_key_id,
            okapi_providers::responses::encrypted_digests(body_up),
        )
        .await;
    }
    let compaction = okapi_providers::responses::has_encrypted_compaction(body_up);
    if compaction && !run.last_resort {
        tracing::info!(
            request_id = %run.bill.request_id,
            channel_key = cand.channel_key_id,
            "压缩项不属于本账号，原样改投下一个候选"
        );
        run.bill
            .trace
            .set("foreign_compaction", serde_json::Value::Bool(true));
        return ForeignAction::Failover;
    }
    let Some((stripped, dropped)) =
        okapi_providers::responses::without_encrypted_items(body_up, |kind, digest| {
            kind == okapi_providers::responses::EncryptedItem::Reasoning
                || (compaction && digest.is_some())
        })
    else {
        return ForeignAction::None;
    };
    *dropped_reasoning = true;
    if dropped.compaction > 0 {
        tracing::warn!(
            request_id = %run.bill.request_id,
            channel_key = cand.channel_key_id,
            compaction = dropped.compaction,
            "压缩项不属于任何可用账号，去掉压缩项与推理项重发（压缩前的上下文丢失）"
        );
        run.bill.trace.set(
            "dropped_compaction",
            serde_json::Value::from(dropped.compaction),
        );
    } else {
        tracing::info!(
            request_id = %run.bill.request_id,
            channel_key = cand.channel_key_id,
            "加密推理项不属于本账号，去掉推理项重发"
        );
    }
    run.bill
        .trace
        .set("dropped_reasoning", serde_json::Value::Bool(true));
    *body_up = stripped;
    ForeignAction::Retry
}

/// Responses 直转撞上 404/405 且渠道 `tool_loss_policy` 允许时，同一候选就地降级到 chat 链重试。
fn try_fallback_responses_to_chat(
    run: &CandidateRun<'_>,
    cand: &mut ChannelCandidate,
    plan: ExecutionPlan,
    err: &AttemptError,
    last_upstream: &mut Option<(String, String)>,
) -> Option<(PreparedBody, ExecutionPlan)> {
    if !(run.bill.ingress == Ingress::Responses
        && run.bill.response_parent.is_none()
        && cand.responses_native
        && ToolLossPolicy::parse(cand.tool_loss_policy.as_deref())
            .admits(&lost_tools(run.info, run.bill))
        && plan.can_fallback_to_chat()
        && matches!(
            err,
            AttemptError::Fatal(f) if matches!(f.upstream_status, Some(404 | 405))
        ))
    {
        return None;
    }
    tracing::info!(
        request_id = %run.bill.request_id,
        channel = cand.channel_id,
        "上游无 /responses，本次改走降级链（可在渠道设置关闭 responses_native）"
    );
    cand.responses_native = false;
    let keep_value = needs_outbound_shape(run.bill, cand);
    let (rebuilt, next_plan) = build_upstream_body_prepared(
        run.bill,
        run.info,
        cand,
        run.raw_body,
        run.upstream_model,
        None,
        keep_value,
    )
    .ok()?;
    *last_upstream = Some((
        run.upstream_model.to_owned(),
        next_plan
            .endpoint_for(cand, run.bill.is_stream)
            .into_owned(),
    ));
    Some((rebuilt, next_plan))
}

fn is_transient_retry(err: &AttemptError) -> bool {
    matches!(
        err,
        AttemptError::Retriable {
            failure_kind: KeyFailure::Transient | KeyFailure::Request | KeyFailure::Unreachable { .. },
            code,
            upstream_status,
            model_fault: None,
        } if *code != codes::EMPTY_COMPLETION
            && *code != codes::NO_AVAILABLE_CHANNEL
            && matches!(upstream_status, None | Some(408 | 500..=528 | 530..=599))
    )
}

async fn record_candidate_success(bill: &RequestBilling, cand: &ChannelCandidate) {
    // 账号测试是钉住的，不该改写管理员真实会话的粘性；三路独立 Redis/健康状态并发落盘，
    // 将首字前的 2–4 趟串行往返压成 1 拍并发，同时保证返回前粘性已可见。
    let sticky_fut = async {
        if let Some(session) = bill
            .session
            .as_ref()
            .filter(|_| bill.pin.is_none() && bill.effective_policy.affinity_mode != "off")
        {
            bill.state
                .sched
                .sticky_set_for_model(bill.user_id, &bill.model, session, cand.channel_key_id)
                .await;
        }
    };
    let health_fut = super::super::key_health::success(&bill.state, cand);
    let quality_fut = bill
        .state
        .sched
        .channel_key_quality_record(cand.channel_key_id, true);
    tokio::join!(sticky_fut, health_fut, quality_fut);
}

async fn record_candidate_failure(
    bill: &RequestBilling,
    cand: &ChannelCandidate,
    code: &'static str,
    upstream_status: Option<i16>,
    failure_kind: KeyFailure,
    model_fault: Option<ChannelModelFault>,
) {
    tracing::warn!(
        request_id = %bill.request_id,
        channel_key = cand.channel_key_id,
        code,
        ?model_fault,
        "首字前失败，failover 下一候选"
    );
    if let Some(fault) = model_fault {
        super::super::key_health::model_failure(&bill.state, cand, &bill.model, fault).await;
    } else {
        super::super::key_health::failure_for_status(
            &bill.state,
            cand,
            code,
            upstream_status,
            failure_kind,
        )
        .await;
    }
    bill.state
        .sched
        .channel_key_quality_record(cand.channel_key_id, false)
        .await;
}

/// 所有尝试都在首字前失败后给客户端的回复。上游限流 / 过载的语义要带到客户端：429 让 SDK 按
/// `Retry-After` 退避，503 表示服务暂时不可用——一律回 502 会让客户端把它当成网关故障。
/// 其余失败仍是 502 加上一次失败的错误码；日志里的错误码与上游状态不受这里影响。
///
/// `Retry-After` 只在整个池都试过了（不是次数用尽或请求不许改投）时给：此时没有候选可试，
/// 最早有 key 回来的时刻就是客户端该等的时间；候选里可能还有好的，就不替客户端编一个等待时间。
pub(super) async fn exhausted_reply(
    bill: &RequestBilling,
    code: &'static str,
    status: Option<i16>,
    kind: Option<KeyFailure>,
    stopped_early: bool,
) -> AppError {
    let rate_limited = status == Some(429) && matches!(kind, Some(KeyFailure::RateLimited { .. }));
    let reply = if code == codes::NO_AVAILABLE_CHANNEL || status == Some(529) {
        AppError::new(StatusCode::SERVICE_UNAVAILABLE, code)
    } else if rate_limited {
        AppError::new(StatusCode::TOO_MANY_REQUESTS, codes::RATE_LIMITED).with_param("upstream")
    } else {
        return AppError::new(StatusCode::BAD_GATEWAY, code);
    };
    if stopped_early {
        return reply;
    }
    match recovery_secs(bill, None).await {
        Some(secs) => reply.with_retry_after(secs),
        None => reply,
    }
}

/// 按 入口协议 × 渠道协议 构造上游请求体：同方言重写 model 透传，跨方言走出向转换；
/// Responses 对说 Responses 方言的渠道直转，否则先降级 chat，再按渠道协议二段转换。
/// 末尾做 reasoning 后缀注入（按上游方言；显式字段不覆盖）。
/// 上游请求体构造失败（`UpstreamError::Build` 的原因）→ 400。协议转换表达不了的 content part
/// 回显 part 类型，调用方才知道是哪块附件不被支持；其它构造失败不带 param。
/// 组上游请求体失败时给客户端的错误。除 `Build` 外，按上游模型判推理档的检查会回一个仿上游的
/// 400（`model_parameters::plan_effort`，`error.param = "reasoning_effort"`）：把 param 带上，
/// 客户端才知道是哪个参数不被支持（以前一律是不带 param 的 400）。
pub(super) fn build_error_reply(err: &UpstreamError) -> AppError {
    match err {
        UpstreamError::Build(reason) => build_rejection(reason),
        UpstreamError::Status { status, body, .. } if (400..500).contains(status) => {
            let status = StatusCode::from_u16(*status).unwrap_or(StatusCode::BAD_REQUEST);
            let param = serde_json::from_slice::<serde_json::Value>(body)
                .ok()
                .and_then(|v| v["error"]["param"].as_str().map(str::to_owned));
            let reply = AppError::new(status, codes::BAD_REQUEST);
            match param {
                Some(param) => reply.with_param(param),
                None => reply,
            }
        }
        _ => AppError::bad_request(),
    }
}

pub(super) fn build_rejection(reason: &str) -> AppError {
    if let Some(rej) =
        okapi_providers::request_overrides::OverrideRejection::decode_build_reason(reason)
    {
        let status = StatusCode::from_u16(rej.status).unwrap_or(StatusCode::BAD_REQUEST);
        let code = match status {
            StatusCode::FORBIDDEN => codes::PERMISSION_DENIED,
            StatusCode::TOO_MANY_REQUESTS => codes::RATE_LIMITED,
            _ => codes::BAD_REQUEST,
        };
        return AppError::new(status, code).with_param(rej.reason);
    }
    if reason.starts_with(okapi_providers::convert::UNSUPPORTED_CONTENT_PREFIX) {
        AppError::bad_request().with_param(reason)
    } else {
        AppError::bad_request()
    }
}

pub(super) fn classify_fatal(
    err: UpstreamError,
    failover: i16,
    channel: (i64, i64),
) -> AttemptError {
    if let Some(trace) = super::super::diagnostics::Trace::current() {
        trace.failure(&err);
    }
    if retriable(&err) {
        return AttemptError::Retriable {
            code: err.error_code(),
            upstream_status: err.upstream_status(),
            failure_kind: failure_kind_of(&err),
            model_fault: err.channel_model_fault(),
        };
    }
    match err {
        UpstreamError::Status { status, body, .. } => {
            let mut failure = ForwardFailure {
                reply: FailureReply::Upstream { status, body },
                error_code: codes::UPSTREAM_ERROR.to_owned(),
                upstream_status: i16::try_from(status).ok(),
                failover_count: failover,
                channel: Some(channel),
                upstream: None,
            };
            failure.error_code = format!("upstream_status_{status}");
            AttemptError::Fatal(failure)
        }
        UpstreamError::Build(reason) if reason.starts_with("tools.") => {
            AttemptError::Fatal(ForwardFailure::app(
                AppError::new(StatusCode::BAD_GATEWAY, codes::UPSTREAM_ERROR),
                failover,
                Some(channel),
            ))
        }
        UpstreamError::Build(reason) => AttemptError::Fatal(ForwardFailure::app(
            build_rejection(&reason),
            failover,
            Some(channel),
        )),
        UpstreamError::Session { timed_out, .. } => AttemptError::Fatal(ForwardFailure::app(
            AppError::new(
                if timed_out {
                    StatusCode::GATEWAY_TIMEOUT
                } else {
                    StatusCode::BAD_GATEWAY
                },
                if timed_out {
                    codes::UPSTREAM_TIMEOUT
                } else {
                    codes::UPSTREAM_ERROR
                },
            ),
            failover,
            Some(channel),
        )),
        UpstreamError::Blocked(_) => AttemptError::Fatal(ForwardFailure::app(
            AppError::new(StatusCode::SERVICE_UNAVAILABLE, codes::NO_AVAILABLE_CHANNEL),
            failover,
            Some(channel),
        )),
        UpstreamError::Connect(_)
        | UpstreamError::Unreachable { .. }
        | UpstreamError::Timeout
        | UpstreamError::Stream(_)
        | UpstreamError::Channel(_)
        | UpstreamError::Response(_) => AttemptError::Fatal(ForwardFailure::app(
            AppError::new(StatusCode::BAD_GATEWAY, codes::UPSTREAM_ERROR),
            failover,
            Some(channel),
        )),
    }
}

#[cfg(test)]
mod session_failure_tests {
    use super::*;

    #[test]
    fn uncertain_session_execution_is_fatal_even_before_first_output() {
        for (timed_out, status, code) in [
            (false, StatusCode::BAD_GATEWAY, codes::UPSTREAM_ERROR),
            (true, StatusCode::GATEWAY_TIMEOUT, codes::UPSTREAM_TIMEOUT),
        ] {
            let error = UpstreamError::Session {
                reason: "responses_ws_closed",
                timed_out,
            };
            assert!(!error.retriable_before_first_token());
            let AttemptError::Fatal(failure) = classify_fatal(error, 2, (10, 20)) else {
                panic!("an uncertain session turn must not be replayed");
            };
            assert_eq!(failure.channel, Some((10, 20)));
            assert_eq!(failure.failover_count, 2);
            assert_eq!(failure.error_code, code);
            let FailureReply::App(reply) = failure.reply else {
                panic!("stable error envelope required");
            };
            assert_eq!(reply.status, status);
        }
    }

    #[test]
    fn ledger_preserves_prior_failure_when_later_candidates_are_busy() {
        let mut ledger = AttemptLedger::new();
        ledger.attempted = 1;
        ledger.last_channel = Some((1, 10));
        ledger.last_upstream = Some(("gpt-5".to_owned(), "/v1/chat/completions".to_owned()));
        ledger.last_code = codes::UPSTREAM_ERROR;
        let previous = (ledger.last_channel, ledger.last_upstream.clone());

        ledger.attempted += 1;
        ledger.last_channel = Some((2, 20));
        ledger.last_upstream = Some(("gpt-5".to_owned(), "/v1/responses".to_owned()));
        ledger.rollback_busy(previous, codes::NO_AVAILABLE_CHANNEL);

        assert_eq!(ledger.attempted, 1);
        assert_eq!(ledger.last_channel, Some((1, 10)));
        assert_eq!(
            ledger.last_upstream,
            Some(("gpt-5".to_owned(), "/v1/chat/completions".to_owned()))
        );
        assert_eq!(ledger.last_code, codes::UPSTREAM_ERROR);

        let mut empty = AttemptLedger::new();
        empty.attempted = 1;
        empty.last_channel = Some((3, 30));
        empty.rollback_busy((None, None), codes::NO_AVAILABLE_CHANNEL);
        assert_eq!(empty.attempted, 0);
        assert_eq!(empty.last_code, codes::NO_AVAILABLE_CHANNEL);
    }
}
