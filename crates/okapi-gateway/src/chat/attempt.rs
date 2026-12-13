//! failover 主循环：逐个候选尝试、401 强刷、429 冷却、耗尽后的回复与致命错误分类。
use super::super::execution_plan::{ExecutionPlan, Requirements};
use super::super::ingress::Ingress;
use super::{
    AttemptError, FailureReply, ForwardFailure, ProbeInfo, RequestBilling, attempt_json,
    attempt_stream, build_upstream_body, build_upstream_body_owned, eligible_candidates,
    failure_kind_of, lost_tools, recovery_secs, retriable, upstream_endpoint,
};
use axum::http::StatusCode;
use axum::response::Response;
use bytes::Bytes;
use okapi_api::codes;
use okapi_kernel::error::AppError;
use okapi_providers::UpstreamError;
use okapi_providers::convert::tool_loss::ToolLossPolicy;
use okapi_store::channels::KeyFailure;

/// 订阅号短暂限流时同号等待：单次最多等这么久（更长的多半是窗口用尽，等不起）。
const SAME_KEY_429_MAX_WAIT_SECS: i64 = 20;
/// 一次请求在同一个号上累计最多等这么久。
const SAME_KEY_429_BUDGET_SECS: i64 = 60;

// failover 主循环：候选过滤/粘性/信号量/状态机联动的完整语义在同一视野内更可读
#[allow(clippy::too_many_lines)]
pub(super) async fn try_model(
    bill: &RequestBilling,
    info: &ProbeInfo,
    body: &Bytes,
    parsed: &mut Option<serde_json::Value>,
) -> Result<Response, ForwardFailure> {
    let (candidates, sticky_key) = eligible_candidates(bill, info, false).await?;

    let mut failover: i16 = 0;
    let mut attempted = 0usize;
    let mut last_code: &'static str = codes::UPSTREAM_ERROR;
    let mut last_status: Option<i16> = None;
    let mut last_mapped_status: Option<u16> = None;
    let mut last_channel: Option<(i64, i64)> = None;
    let mut last_upstream = None;
    let mut last_kind: Option<KeyFailure> = None;
    // 次数用尽或请求不许改投：候选里可能还有好的，与「整个池都试过了」是两回事（见 `exhausted_reply`）
    let mut stopped_early = false;
    // 第一个组不出请求体的候选的拒绝原因：失败多半只属于这个候选（协议转换表达不了某个内容块、
    // 按上游模型判的推理档不支持、渠道的改写规则拒绝），换个候选可能就能发。全部候选都组不出来
    // （或请求不许改投）才把它回给客户端。
    let mut build_rejection_reply: Option<(AppError, (i64, i64))> = None;

    let attempt_cap = bill.attempt_cap();
    let total = super::super::scheduler::CandidateSet::len(&candidates);
    for (index, mut cand) in candidates.into_iter().enumerate() {
        if attempted >= attempt_cap {
            stopped_early = true;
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
        attempted += 1;
        // 之后不会再试别的候选：最后一个、次数用尽，或请求不许改投（见 `attempt_stream` 的空回复处理）
        let last_resort = index + 1 == total
            || attempted >= attempt_cap
            || !bill.prefs.allow_fallbacks
            || bill.response_parent.is_some();

        let upstream_model = cand.upstream_model(&bill.model).into_owned();
        let mut body_up = match build_upstream_body_owned(
            bill,
            info,
            &cand,
            body,
            &upstream_model,
            parsed.take(),
        ) {
            Ok(body_up) => body_up,
            Err(err) => {
                let rejection = build_error_reply(&err);
                let channel = (cand.channel_id, cand.channel_key_id);
                // 没上线路，不算一次尝试，也不登记 key 失败
                attempted -= 1;
                if !bill.prefs.allow_fallbacks || bill.response_parent.is_some() {
                    return Err(ForwardFailure::app(rejection, failover, Some(channel)));
                }
                tracing::debug!(
                    request_id = %bill.request_id,
                    channel_key = cand.channel_key_id,
                    code = %rejection.code,
                    "候选组不出上游请求体，换下一个候选"
                );
                build_rejection_reply.get_or_insert((rejection, channel));
                continue;
            }
        };
        // 这个账号上回拒过本会话历史里的哪些密文：转发前就去掉，不必每轮先吃一次 400 再重发。
        // 转换来的 Chat / Claude 请求也带密文（thinking 签名 / reasoning_details 转回的推理项）
        let responses_body = bill.ingress == Ingress::Responses
            || ExecutionPlan::compile(bill.ingress, &cand, &bill.model, Requirements::default())
                .is_ok_and(ExecutionPlan::native_responses);
        if responses_body
            && let Some(session) = bill.session.as_deref()
            && let Some(known) =
                super::foreign_content::rejected(bill.user_id, session, cand.channel_key_id).await
            && let Some((stripped, dropped)) =
                okapi_providers::responses::without_encrypted_items(&body_up, |_, digest| {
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
            body_up = stripped;
        }
        let base = cand.api_base.clone().unwrap_or_else(|| {
            okapi_providers::registry::lookup(&cand.provider)
                .and_then(|adapter| adapter.default_base)
                .unwrap_or_default()
                .to_owned()
        });
        // 被并发 / 准入挡下的候选不算一次真实尝试，届时恢复成上一次真实失败的渠道与上游
        let previous_attempt = (last_channel, last_upstream.clone());
        last_channel = Some((cand.channel_id, cand.channel_key_id));
        last_upstream = Some((
            upstream_model.clone(),
            upstream_endpoint(&cand, &bill.model, bill.is_stream, bill.ingress).into_owned(),
        ));
        let sticky_layer: i16 = if bill.response_parent.is_some() {
            1
        } else if sticky_key == Some(cand.channel_key_id) {
            2
        } else {
            3
        };

        // §3.6：连接/超时/5xx 允许同 key 先重试；次数按渠道配并与池策略上限取较小值
        let same_key_retries = bill
            .effective_policy
            .max_same_channel_retries
            .map_or(cand.same_key_retries, |cap| cand.same_key_retries.min(cap));
        let mut retry: i16 = 0;
        let oauth = super::super::oauth_cred::is_oauth_provider(&cand.provider);
        let mut refreshed_401 = false;
        let mut dropped_reasoning = false;
        let mut waited_429_secs: i64 = 0;
        let attempt = loop {
            // Keep the candidate equal to the token actually sent; a forced refresh can
            // then distinguish a rejected token from one another request just rotated.
            if oauth {
                match tokio::time::timeout_at(
                    bill.deadline(),
                    super::super::oauth_cred::fresh_credential(&bill.state, &cand),
                )
                .await
                .unwrap_or(Err(UpstreamError::Timeout))
                {
                    Ok(credential) => cand.credential = credential.to_plaintext(),
                    Err(err) => {
                        break Err(classify_fatal(
                            super::super::oauth_cred::unavailable(err),
                            failover,
                            (cand.channel_id, cand.channel_key_id),
                        ));
                    }
                }
            }

            bill.trace.begin(
                &cand,
                &upstream_model,
                &upstream_endpoint(&cand, &bill.model, bill.is_stream, bill.ingress),
            );
            let attempt = async {
                if info.stream {
                    attempt_stream(
                        bill,
                        &cand,
                        &base,
                        body_up.clone(),
                        failover,
                        sticky_layer,
                        retry,
                        last_resort,
                    )
                    .await
                } else {
                    attempt_json(
                        bill,
                        &cand,
                        &base,
                        body_up.clone(),
                        failover,
                        sticky_layer,
                        retry,
                    )
                    .await
                }
            };
            let mut result = tokio::time::timeout_at(bill.deadline(), attempt)
                .await
                .unwrap_or_else(|_| {
                    Err(AttemptError::Retriable {
                        code: codes::UPSTREAM_TIMEOUT,
                        upstream_status: None,
                        failure_kind: KeyFailure::Request,
                        model_fault: None,
                    })
                });
            if oauth
                && matches!(
                    &result,
                    Err(AttemptError::Retriable {
                        upstream_status: Some(401),
                        ..
                    })
                )
            {
                if !refreshed_401 {
                    refreshed_401 = true;
                    let refreshed = tokio::time::timeout_at(
                        bill.deadline(),
                        super::super::oauth_cred::refresh_rejected_credential(&bill.state, &cand),
                    )
                    .await
                    .unwrap_or(Err(UpstreamError::Timeout));
                    match refreshed {
                        Ok(credential) => {
                            cand.credential = credential.to_plaintext();
                            retry = retry.saturating_add(1);
                            continue;
                        }
                        Err(err) => bill.trace.failure(&err),
                    }
                }
                if let Err(AttemptError::Retriable { failure_kind, .. }) = &mut result {
                    // invalid_grant already persisted status=6; store-side status guards
                    // preserve it. A recoverable OAuth 401 only needs a short cooldown.
                    *failure_kind = KeyFailure::RateLimited {
                        retry_after_secs: Some(30),
                    };
                }
            }
            if oauth
                && let Err(AttemptError::Retriable {
                    failure_kind: KeyFailure::RateLimited { retry_after_secs },
                    upstream_status: Some(429),
                    ..
                }) = &mut result
            {
                *retry_after_secs = Some(retry_after_secs.unwrap_or(5));
            }
            // 订阅号已是最后一个可试的候选：短暂限流就在这个号上等一等再试，别直接冷却后回 429 /
            // 503——号少的站点，一次限流就是整站不可用。等多久按上游给的（缺省 5s），一次请求累计最多
            // 等 SAME_KEY_429_BUDGET_SECS；窗口用尽这类恢复时间长的不等，照常冷却。
            if oauth
                && last_resort
                && let Err(AttemptError::Retriable {
                    failure_kind:
                        KeyFailure::RateLimited {
                            retry_after_secs: Some(wait),
                        },
                    upstream_status: Some(429),
                    ..
                }) = &result
                && *wait <= SAME_KEY_429_MAX_WAIT_SECS
                && waited_429_secs.saturating_add(*wait) <= SAME_KEY_429_BUDGET_SECS
                && let Ok(pause) = u64::try_from(*wait).map(std::time::Duration::from_secs)
                && tokio::time::Instant::now() + pause < bill.deadline()
            {
                waited_429_secs = waited_429_secs.saturating_add(*wait);
                tracing::info!(
                    request_id = %bill.request_id,
                    channel_key = cand.channel_key_id,
                    wait,
                    "订阅号短暂限流且没有别的候选，同号等待后重试"
                );
                bill.trace.set(
                    "same_key_429_wait_secs",
                    serde_json::Value::from(waited_429_secs),
                );
                tokio::time::sleep(pause).await;
                retry = retry.saturating_add(1);
                continue;
            }
            // 会话换了账号（额度切换、并发满、粘性过期）：历史里上个账号签发的加密推理项 / 压缩项新账号
            // 验不过。记下这个账号拒掉的密文（之后落到它就先去掉），去掉推理项在同一候选上重发一次——
            // 不计 failover、不标 key 失败；换别的账号也一样验不过。压缩项替代了压缩前的全部历史，
            // 去掉就丢了那段上下文：先原样改投下一个候选（签发它的账号可能就在里面），已是最后一个
            // 候选时才连它一起去掉重发——总比会话在这个账号上一直 400 强。
            if responses_body
                && !dropped_reasoning
                && matches!(
                    &result,
                    Err(AttemptError::Fatal(ForwardFailure {
                        reply: FailureReply::Upstream { status, body },
                        ..
                    })) if okapi_providers::responses::rejects_foreign_encrypted_content(*status, body)
                )
            {
                if let Some(session) = bill.session.as_deref() {
                    super::foreign_content::remember(
                        bill.user_id,
                        session,
                        cand.channel_key_id,
                        okapi_providers::responses::encrypted_digests(&body_up),
                    )
                    .await;
                }
                let compaction = okapi_providers::responses::has_encrypted_compaction(&body_up);
                if compaction && !last_resort {
                    tracing::info!(
                        request_id = %bill.request_id,
                        channel_key = cand.channel_key_id,
                        "压缩项不属于本账号，原样改投下一个候选"
                    );
                    bill.trace
                        .set("foreign_compaction", serde_json::Value::Bool(true));
                    break Err(AttemptError::Retriable {
                        code: codes::UPSTREAM_ERROR,
                        upstream_status: Some(400),
                        failure_kind: KeyFailure::Request,
                        model_fault: None,
                    });
                }
                if let Some((stripped, dropped)) =
                    okapi_providers::responses::without_encrypted_items(&body_up, |kind, digest| {
                        kind == okapi_providers::responses::EncryptedItem::Reasoning
                            || (compaction && digest.is_some())
                    })
                {
                    dropped_reasoning = true;
                    if dropped.compaction > 0 {
                        tracing::warn!(
                            request_id = %bill.request_id,
                            channel_key = cand.channel_key_id,
                            compaction = dropped.compaction,
                            "压缩项不属于任何可用账号，去掉压缩项与推理项重发（压缩前的上下文丢失）"
                        );
                    } else {
                        tracing::info!(
                            request_id = %bill.request_id,
                            channel_key = cand.channel_key_id,
                            "加密推理项不属于本账号，去掉推理项重发"
                        );
                    }
                    bill.trace
                        .set("dropped_reasoning", serde_json::Value::Bool(true));
                    if dropped.compaction > 0 {
                        bill.trace.set(
                            "dropped_compaction",
                            serde_json::Value::from(dropped.compaction),
                        );
                    }
                    body_up = stripped;
                    continue;
                }
            }
            // Responses 直转撞上 404/405 = 这个上游根本没有 /responses（"openai" 渠道指着
            // 只实现了 chat 的第三方地址是常态）。同一候选就地改走降级链再来一次：
            // 不计 failover、不计 retry、不标 key 失败——渠道没坏，是方言不对。降级会丢工具而渠道的
            // tool_loss_policy 不接受时不降：宁可把上游的 404 报出去，也不静默丢掉客户端工具。
            if bill.ingress == Ingress::Responses
                && bill.response_parent.is_none()
                && cand.responses_native
                && ToolLossPolicy::parse(cand.tool_loss_policy.as_deref())
                    .admits(&lost_tools(info, bill))
                && ExecutionPlan::compile(bill.ingress, &cand, &bill.model, Requirements::default())
                    .is_ok_and(ExecutionPlan::can_fallback_to_chat)
                && matches!(
                    &result,
                    Err(AttemptError::Fatal(f)) if matches!(f.upstream_status, Some(404 | 405))
                )
            {
                tracing::info!(
                    request_id = %bill.request_id,
                    channel = cand.channel_id,
                    "上游无 /responses，本次改走降级链（可在渠道设置关闭 responses_native）"
                );
                cand.responses_native = false;
                match build_upstream_body(bill, info, &cand, body, &upstream_model, None) {
                    Ok(b) => {
                        body_up = b;
                        last_upstream = Some((
                            upstream_model.clone(),
                            upstream_endpoint(&cand, &bill.model, bill.is_stream, bill.ingress)
                                .into_owned(),
                        ));
                        continue;
                    }
                    Err(_) => break result,
                }
            }
            let transient = matches!(
                &result,
                Err(AttemptError::Retriable {
                    failure_kind: KeyFailure::Transient | KeyFailure::Request | KeyFailure::Unreachable { .. },
                    code,
                    upstream_status,
                    model_fault: None,
                }) if *code != codes::EMPTY_COMPLETION && *code != codes::NO_AVAILABLE_CHANNEL && matches!(upstream_status, None | Some(408 | 500..=528 | 530..=599))
            );
            if retry < same_key_retries && transient {
                retry += 1;
                tracing::debug!(
                    channel_key = cand.channel_key_id,
                    retry,
                    same_key_retries,
                    "瞬态失败，同 key 重试"
                );
                continue;
            }
            break result;
        };

        match attempt {
            Ok(resp) => {
                // 成功建立输出：刷新会话粘性映射；响应持有并发许可直到 EOF/drop。
                // 账号测试是钉住的，不该改写管理员真实会话的粘性。
                if let Some(session) = bill
                    .session
                    .as_ref()
                    .filter(|_| bill.pin.is_none() && bill.effective_policy.affinity_mode != "off")
                {
                    bill.state
                        .sched
                        .sticky_set_for_model(
                            bill.user_id,
                            &bill.model,
                            session,
                            cand.channel_key_id,
                        )
                        .await;
                }
                super::super::key_health::success(&bill.state, &cand).await;
                bill.state
                    .sched
                    .channel_key_quality_record(cand.channel_key_id, true)
                    .await;
                return Ok(resp);
            }
            Err(AttemptError::Retriable {
                code,
                upstream_status,
                failure_kind,
                model_fault,
            }) => {
                if code == codes::NO_AVAILABLE_CHANNEL {
                    // Admission denied before the wire attempt. Busy candidates
                    // neither consume retry budget nor change credential health.
                    attempted = attempted.saturating_sub(1);
                    if attempted > 0 {
                        // 之前已有真实的上游失败：最终仍报它的错误码 / 状态 / 渠道。后面的候选全忙只说明
                        // 没法再改投，不是失败原因（曾被覆盖成 503 no_available_channel，盖住真实的 5xx）。
                        (last_channel, last_upstream) = previous_attempt;
                    } else {
                        last_code = code;
                    }
                    continue;
                }
                tracing::warn!(
                    request_id = %bill.request_id,
                    channel_key = cand.channel_key_id,
                    code,
                    ?model_fault,
                    "首字前失败，failover 下一候选"
                );
                if let Some(fault) = model_fault {
                    super::super::key_health::model_failure(&bill.state, &cand, &bill.model, fault)
                        .await;
                } else {
                    super::super::key_health::failure_for_status(
                        &bill.state,
                        &cand,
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
                last_code = code;
                last_status = upstream_status;
                last_mapped_status = upstream_status
                    .and_then(|s| u16::try_from(s).ok())
                    .and_then(|raw| {
                        let mapped = cand.mapped_error_status(raw);
                        (mapped != raw).then_some(mapped)
                    });
                last_kind = Some(failure_kind);
                // allow_fallbacks:false（§11.24）——失败即返回，不改投其它渠道。
                //
                // 先判再自增：`failover_count` 记的是"这次请求换了几回渠道"，我们**拒绝**
                // 改投时一次也没换，记成 1 会把分析面的 failover 指标虚高一截。
                // key 状态机照常登记（上面的 mark_key_failure 已做）：这条渠道确实出过
                // 问题，不能因为调用方不要 failover 就当没发生。
                if !bill.prefs.allow_fallbacks || bill.response_parent.is_some() {
                    tracing::debug!(
                        request_id = %bill.request_id,
                        "请求声明 allow_fallbacks=false，不再改投"
                    );
                    stopped_early = true;
                    break;
                }
                failover = failover.saturating_add(1);
            }
            Err(AttemptError::Fatal(mut failure)) => {
                if let FailureReply::Upstream { status, .. } = &mut failure.reply {
                    *status = cand.mapped_error_status(*status);
                }
                failure.failover_count = failover;
                failure.upstream = last_upstream.clone().map(Box::new);
                return Err(failure);
            }
        }
    }

    if attempted == 0 {
        // 没有一个候选真正发出去：有组不出请求体的，回它的拒绝原因（客户端要改请求，不是等）
        if let Some((rejection, channel)) = build_rejection_reply {
            return Err(ForwardFailure::app(rejection, failover, Some(channel)));
        }
        // 全部候选并发满：忙碌但非故障
        return Err(ForwardFailure::app(
            AppError::new(StatusCode::SERVICE_UNAVAILABLE, codes::NO_AVAILABLE_CHANNEL),
            0,
            last_channel,
        ));
    }

    let err_code = last_code;
    let mut reply = exhausted_reply(bill, err_code, last_status, last_kind, stopped_early).await;
    if let Some(mapped) = last_mapped_status
        && let Ok(mapped_status) = StatusCode::from_u16(mapped)
    {
        reply.status = mapped_status;
        if mapped_status == StatusCode::TOO_MANY_REQUESTS {
            codes::RATE_LIMITED.clone_into(&mut reply.code);
        }
    }
    let mut failure = ForwardFailure::app(reply, failover, last_channel);
    // 请求日志里仍记真实的上游失败原因；客户端看到的状态与它可以不同（见 `exhausted_reply`）
    err_code.clone_into(&mut failure.error_code);
    failure.upstream_status = last_status;
    failure.upstream = last_upstream.map(Box::new);
    Err(failure)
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
}
