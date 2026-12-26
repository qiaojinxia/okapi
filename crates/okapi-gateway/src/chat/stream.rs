//! 流式首字前：缓冲首段事件、识别空流 / 空补全 / 请求导致的停止。
use super::super::execution_plan::ExecutionPlan;
use super::super::ingress::Ingress;
use super::{
    AttemptError, ForwardFailure, RequestBilling, STARTED_IDLE_WINDOW, cand_info, classify_fatal,
    dispatch_chat, elapsed_ms_i32, first_output_window, response_writer_for_plan,
    spawn_stream_pump,
};
use axum::response::Response;
use bytes::Bytes;
use futures::StreamExt;
use okapi_api::codes;
use okapi_kernel::error::AppError;
use okapi_kernel::sched_redis::response_affinity::ResponseWriter;
use okapi_providers::request_overrides::OverrideHeaderPatch;
use okapi_providers::response_relay::{self, Relayed, capture_relayed};
use okapi_providers::{ChatEvent, ChatResponse, UpstreamError};
use okapi_store::ChannelCandidate;
use okapi_store::channels::KeyFailure;

pub(super) async fn capture_response_event(
    writer: &mut Option<ResponseWriter>,
    bill: &RequestBilling,
    event: &ChatEvent,
) -> Result<(), AppError> {
    if let (Some(writer), ChatEvent::Data { raw, .. }) = (writer, event) {
        writer
            .capture(&bill.state.sched, bill.user_id, bill.key_id, raw.as_bytes())
            .await?;
    }
    Ok(())
}

// ---- 流式 ----

pub(super) fn first_output_buffer_full(buffered: &[ChatEvent]) -> bool {
    buffered.len() >= 256
        || buffered
            .iter()
            .filter_map(|e| match e {
                ChatEvent::Data { raw, .. } => Some(raw.len()),
                ChatEvent::Done => None,
            })
            .sum::<usize>()
            > 16 * 1024 * 1024
}

/// `last_resort`：这是本请求最后一个会去试的候选（没有别的候选、次数用尽或请求不许改投）。
#[allow(clippy::too_many_arguments)]
pub(super) async fn attempt_stream(
    bill: &RequestBilling,
    cand: &ChannelCandidate,
    plan: ExecutionPlan,
    base: &str,
    body: Bytes,
    override_headers: &OverrideHeaderPatch,
    failover: i16,
    sticky_layer: i16,
    retry: i16,
    last_resort: bool,
) -> Result<Response, AttemptError> {
    let channel = (cand.channel_id, cand.channel_key_id);
    let connect = capture_relayed(dispatch_chat(
        bill,
        cand,
        plan,
        base,
        body,
        override_headers,
        true,
    ));
    let first_output_window = first_output_window(cand);
    let (resp, relayed) = match tokio::time::timeout(first_output_window, connect).await {
        Err(_) => return Err(stream_timeout(bill)),
        Ok((result, mut relayed)) => {
            record_quota_headers(bill, cand, std::mem::take(&mut relayed.quota));
            let resp = result.map_err(|err| classify_fatal(err, failover, channel))?;
            (resp, relayed)
        }
    };
    let ChatResponse::Stream(mut handle) = resp else {
        return Err(AttemptError::Retriable {
            code: codes::UPSTREAM_ERROR,
            upstream_status: None,
            failure_kind: KeyFailure::Transient,
            model_fault: None,
        });
    };

    let mut buffered: Vec<ChatEvent> = Vec::new();
    let mut note: Option<String> = None;
    let first = wait_first_output(
        &mut handle.events,
        first_output_window,
        &mut buffered,
        &mut note,
    )
    .await;

    let ttft_known = match first {
        Err(_) => {
            // 超时前收到了几个事件：0 = 上游挂死；>0 = 已开始处理但空闲超过窗口
            bill.trace
                .set("first_output_events", serde_json::json!(buffered.len()));
            return Err(stream_timeout(bill));
        }
        Ok(Err(err)) => return Err(classify_fatal(err, failover, channel)),
        Ok(Ok(FirstOutput::Empty { completed })) => {
            if !(completed && note.is_none() && last_resort) {
                return Err(empty_stream(bill, &buffered, note, completed));
            }
            // 上游正常收尾、什么也没说的空回复（如 Anthropic 对某些对话回空的 `end_turn`）是这个
            // 请求本身的结果，已经没有别的候选可换时原样交给客户端——直连上游拿到的也是它。回 502 的话
            // 客户端会把同一个请求原样重发、每次都一样，Claude Code 一连重试十次（2026-12-09 线上）。
            bill.trace.set(
                "empty_stream",
                serde_json::json!({
                    "completed": true,
                    "stop_reason": stop_reason(&buffered),
                    "events": buffered.len(),
                    "passed_through": true,
                }),
            );
            buffered.push(ChatEvent::Done);
            true
        }
        Ok(Ok(FirstOutput::Output)) => true,
        Ok(Ok(FirstOutput::Silent)) => {
            bill.trace.set(
                "first_output_committed_silent",
                serde_json::json!(buffered.len()),
            );
            false
        }
    };
    let mut writer = response_writer_for_plan(bill, cand, plan);
    for event in &buffered {
        capture_response_event(&mut writer, bill, event)
            .await
            .map_err(|err| {
                AttemptError::Fatal(ForwardFailure::app(err, failover, Some(channel)))
            })?;
    }
    let resp = spawn_stream_pump(
        bill.clone(),
        cand_info(
            cand,
            &bill.model,
            bill.is_stream,
            bill.ingress,
            sticky_layer,
            retry,
        ),
        handle,
        buffered,
        writer,
        ttft_known.then(|| elapsed_ms_i32(bill.started)),
        failover,
    )
    .await;
    Ok(with_relayed(resp, cand, bill, relayed))
}

fn stream_timeout(bill: &RequestBilling) -> AttemptError {
    bill.trace.failure(&UpstreamError::Timeout);
    AttemptError::Retriable {
        code: codes::UPSTREAM_TIMEOUT,
        upstream_status: None,
        failure_kind: KeyFailure::Request,
        model_fault: None,
    }
}

/// 额度响应头只留给自己：刷新这把 key 的额度观测，不挡响应（成功与 429 等错误响应都要记）。
pub(super) fn record_quota_headers(
    bill: &RequestBilling,
    cand: &ChannelCandidate,
    quota: Vec<(String, String)>,
) {
    if quota.is_empty() {
        return;
    }
    let state = bill.state.clone();
    let cand = cand.clone();
    tokio::spawn(async move {
        super::super::account_control::quota::observe_headers(&state, &cand, &quota).await;
    });
}

/// 上游给的、Codex CLI 要读的头回给客户端：轮内粘性令牌带账号标签（见
/// `extensions::turn_state_for_client`）；`openai-model` 等于渠道映射后的上游名时换回客户端
/// 请求的名字（别名与渠道映射都不是改路由，原样回传会让 CLI 误报模型被换；模型级降级才是，
/// 那时回降级到的模型）；`x-reasoning-included` 原样。
pub(super) fn with_relayed(
    mut resp: Response,
    cand: &ChannelCandidate,
    bill: &RequestBilling,
    relayed: Relayed,
) -> Response {
    record_quota_headers(bill, cand, relayed.quota);
    let model = relayed.model.map(|served| {
        if served != cand.upstream_model(&bill.model).as_ref() {
            served
        } else if bill.downgraded_from.is_some() {
            bill.model.clone()
        } else {
            bill.requested_model.clone()
        }
    });
    let headers = [
        (
            response_relay::TURN_STATE_HEADER,
            relayed
                .turn_state
                .map(|upstream| super::super::extensions::turn_state_for_client(cand, &upstream)),
        ),
        (response_relay::MODEL_HEADER, model),
        (
            response_relay::REASONING_INCLUDED_HEADER,
            relayed.reasoning_included,
        ),
    ];
    for (name, value) in headers {
        if let Some(value) = value.and_then(|v| axum::http::HeaderValue::from_str(&v).ok()) {
            resp.headers_mut().insert(name, value);
        }
    }
    resp
}

/// 首字缓冲里读到上游在流里说的失败（Responses 的 `error` / `response.failed`）：认得出的类型变成带
/// 等价 HTTP 状态的上游错误，走重试矩阵与 key 冷却，不再混进"空回复"；认不出的把说明记进 `note`，
/// 照旧当空流处理、原因只写进诊断。已经有产出的事件不看。
pub(super) fn stream_failure_in(
    event: &ChatEvent,
    note: &mut Option<String>,
) -> Option<UpstreamError> {
    let ChatEvent::Data {
        raw,
        has_output: false,
        ..
    } = event
    else {
        return None;
    };
    let failure = okapi_providers::stream_failure::detect(raw)?;
    match failure.into_upstream_error() {
        Ok(error) => Some(error),
        Err(failure) => {
            *note = Some(failure.message());
            None
        }
    }
}

/// 首字前只缓冲：窗口内失败/空回复对客户端无痕（§3.7-1/2）
/// 窗口分两段：一个事件都没有按渠道的首字窗口判挂死；上游已经开始回事件（message_start、
/// ping）说明在处理，长上下文的预填充与思考常超过 30 秒，改按空闲计、每来一个事件重新计时。
/// 但不能一直扣着：上游在回事件、过了首字窗口仍没有正文时就不再缓冲（`FirstOutput::Silent`），
/// 否则客户端几分钟收不到一个字节，自己断开重发（2026-12-09 线上：看不到内容的长思考五分多钟，
/// 256 个事件撑满首字缓冲后判失败重来）。代价是这一次放弃首字前的无痕换渠道。
async fn wait_first_output<S>(
    events: &mut S,
    first_output_window: std::time::Duration,
    buffered: &mut Vec<ChatEvent>,
    note: &mut Option<String>,
) -> Result<Result<FirstOutput, UpstreamError>, tokio::time::error::Elapsed>
where
    S: futures::Stream<Item = Result<ChatEvent, UpstreamError>> + Unpin,
{
    let started = tokio::time::Instant::now();
    let mut window = first_output_window;
    loop {
        match tokio::time::timeout(window, events.next()).await? {
            Some(Ok(event @ ChatEvent::Data { .. })) => {
                window = first_output_window.max(STARTED_IDLE_WINDOW);
                let has_output = matches!(
                    event,
                    ChatEvent::Data {
                        has_output: true,
                        ..
                    }
                );
                if let Some(error) = stream_failure_in(&event, note) {
                    return Ok(Err(error));
                }
                if first_output_buffer_full(buffered) {
                    return Ok(Err(UpstreamError::Stream(
                        "first_output_buffer_limit".into(),
                    )));
                }
                buffered.push(event);
                if has_output {
                    return Ok(Ok(FirstOutput::Output));
                }
                if started.elapsed() >= first_output_window {
                    return Ok(Ok(FirstOutput::Silent));
                }
            }
            end @ (Some(Ok(ChatEvent::Done)) | None) => {
                return Ok(Ok(FirstOutput::Empty {
                    completed: end.is_some(),
                }));
            }
            Some(Err(err)) => return Ok(Err(err)),
        }
    }
}

/// 首字等待的结局：有输出；上游一直在回事件、过了首字窗口仍没有正文（不再缓冲，开始往客户端转）；
/// 或一个字没出就结束了——`completed` 区分上游正常收尾（发了终止事件：Anthropic `message_stop`、
/// OpenAI `[DONE]`）与流直接断掉（截断），两者对 key 健康的含义不同（见 `empty_completion`）。
enum FirstOutput {
    Output,
    Silent,
    Empty { completed: bool },
}

/// 空流的收尾：诊断里写上游在流里留下的说明（有的话），以及是否正常收尾、收尾原因——
/// 不写的话「上游到底回了什么」事后无从查（2026-11-21 线上一次空回复连发就卡在这里）。
pub(super) fn empty_stream(
    bill: &RequestBilling,
    buffered: &[ChatEvent],
    note: Option<String>,
    completed: bool,
) -> AttemptError {
    bill.trace.failure(&UpstreamError::Stream(
        note.unwrap_or_else(|| codes::EMPTY_COMPLETION.into()),
    ));
    bill.trace.set(
        "empty_stream",
        serde_json::json!({
            "completed": completed,
            "stop_reason": stop_reason(buffered),
            "events": buffered.len(),
        }),
    );
    empty_completion(bill.ingress, buffered, completed)
}

/// 空流照旧换渠道、不计费；只有**被截断**、又说不出原因的空流才记成这把 key 的瞬态失败。
///
/// 上游正常收尾的空回复（HTTP 200、流以终止事件结束，只是没有正文——如 Anthropic 对某些对话回空的 `end_turn`）
/// 是这一个请求的结果，同一个请求重发多少次都一样，说明不了凭证好坏。记成瞬态失败的话，客户端对它的
/// 自动重试连着几次就把整把 key 打进冷却；渠道里只有这一把可用时，所有请求跟着 503（2026-11-21 线上）。
pub(super) fn empty_completion(
    ingress: Ingress,
    buffered: &[ChatEvent],
    completed: bool,
) -> AttemptError {
    AttemptError::Retriable {
        code: codes::EMPTY_COMPLETION,
        upstream_status: None,
        failure_kind: if completed || request_caused_stop(ingress, buffered) {
            KeyFailure::Request
        } else {
            KeyFailure::Transient
        },
        model_fault: None,
    }
}

/// 缓冲事件里上游给的收尾原因（各方言的位置不同）；没有返回 None。只用于诊断。
fn stop_reason(events: &[ChatEvent]) -> Option<String> {
    use serde_json::Value;
    events.iter().rev().find_map(|event| {
        let ChatEvent::Data { raw, .. } = event else {
            return None;
        };
        let value = serde_json::from_str::<Value>(raw).ok()?;
        [
            "/delta/stop_reason",
            "/choices/0/finish_reason",
            "/response/incomplete_details/reason",
            "/candidates/0/finishReason",
        ]
        .iter()
        .find_map(|pointer| value.pointer(pointer).and_then(Value::as_str))
        .map(str::to_owned)
    })
}

/// 空流是不是请求自己收的尾：输出预算耗尽（推理模型把 max_tokens 全花在思考上）或
/// 内容策略拦截。这说明不了凭证好坏——若记成 key 的瞬态失败，调用方用几次极小的
/// max_completion_tokens 就能把整组 key 打进冷却。事件已是客户端方言（转换器已对齐各家原因）。
pub(super) fn request_caused_stop(ingress: Ingress, events: &[ChatEvent]) -> bool {
    use serde_json::Value;
    events.iter().any(|event| {
        let ChatEvent::Data { raw, .. } = event else {
            return false;
        };
        let Ok(value) = serde_json::from_str::<Value>(raw) else {
            return false;
        };
        let reason = |pointer: &str| value.pointer(pointer).and_then(Value::as_str);
        let any_reason = |list: &str, field: &str, stops: &[&str]| {
            value
                .get(list)
                .and_then(Value::as_array)
                .is_some_and(|items| {
                    items.iter().any(|item| {
                        item.get(field)
                            .and_then(Value::as_str)
                            .is_some_and(|stop| stops.contains(&stop))
                    })
                })
        };
        match ingress {
            Ingress::OpenAi => {
                any_reason("choices", "finish_reason", &["length", "content_filter"])
            }
            Ingress::Anthropic => matches!(
                reason("/delta/stop_reason"),
                Some("max_tokens" | "refusal" | "model_context_window_exceeded")
            ),
            Ingress::Responses | Ingress::ResponsesCompact => matches!(
                reason("/response/incomplete_details/reason"),
                Some("max_output_tokens" | "content_filter")
            ),
            Ingress::Gemini => {
                reason("/promptFeedback/blockReason").is_some_and(|block| !block.is_empty())
                    || any_reason(
                        "candidates",
                        "finishReason",
                        &[
                            "MAX_TOKENS",
                            "SAFETY",
                            "RECITATION",
                            "BLOCKLIST",
                            "PROHIBITED_CONTENT",
                            "SPII",
                            "IMAGE_SAFETY",
                        ],
                    )
            }
        }
    })
}

#[cfg(test)]
mod empty_stop_tests {
    use super::*;

    fn data(raw: &serde_json::Value) -> ChatEvent {
        ChatEvent::Data {
            event: None,
            raw: raw.to_string(),
            content_chars: 0,
            usage: None,
            has_output: false,
        }
    }

    #[test]
    fn budget_and_policy_stops_are_not_credential_failures() {
        for (ingress, raw) in [
            (
                Ingress::OpenAi,
                serde_json::json!({"choices":[{"index":0,"delta":{},"finish_reason":"length"}]}),
            ),
            (
                Ingress::OpenAi,
                serde_json::json!({"choices":[{"index":0,"delta":{},"finish_reason":"content_filter"}]}),
            ),
            (
                Ingress::Anthropic,
                serde_json::json!({"type":"message_delta","delta":{"stop_reason":"max_tokens"}}),
            ),
            (
                Ingress::Responses,
                serde_json::json!({"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}),
            ),
            (
                Ingress::Gemini,
                serde_json::json!({"candidates":[{"finishReason":"MAX_TOKENS","content":{"parts":[]}}]}),
            ),
            (
                Ingress::Gemini,
                serde_json::json!({"promptFeedback":{"blockReason":"SAFETY"}}),
            ),
        ] {
            assert!(request_caused_stop(ingress, &[data(&raw)]), "{raw}");
        }
    }

    #[test]
    fn unexplained_empty_streams_still_count_against_the_key() {
        for (ingress, raw) in [
            (
                Ingress::OpenAi,
                serde_json::json!({"choices":[{"index":0,"delta":{"role":"assistant"}}]}),
            ),
            (
                Ingress::OpenAi,
                serde_json::json!({"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}),
            ),
            (
                Ingress::Anthropic,
                serde_json::json!({"type":"message_delta","delta":{"stop_reason":"end_turn"}}),
            ),
            (
                Ingress::Gemini,
                serde_json::json!({"candidates":[{"finishReason":"STOP"}]}),
            ),
            // 方言不对的原因字段不能被误认
            (
                Ingress::Anthropic,
                serde_json::json!({"choices":[{"finish_reason":"length"}]}),
            ),
        ] {
            assert!(!request_caused_stop(ingress, &[data(&raw)]), "{raw}");
        }
        assert!(!request_caused_stop(Ingress::OpenAi, &[ChatEvent::Done]));
    }

    /// 上游正常收尾的空回复（如 Anthropic 回空的 `end_turn`）只算这个请求的失败；被截断又说不出原因的才算 key 的瞬态失败。
    #[test]
    fn only_a_truncated_unexplained_empty_stream_is_transient() {
        let kind = |completed: bool, events: &[ChatEvent]| match empty_completion(
            Ingress::Anthropic,
            events,
            completed,
        ) {
            AttemptError::Retriable { failure_kind, .. } => failure_kind,
            AttemptError::Fatal(_) => panic!("empty completion is retriable"),
        };
        let end_turn = data(
            &serde_json::json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}}),
        );
        assert!(matches!(
            kind(true, std::slice::from_ref(&end_turn)),
            KeyFailure::Request
        ));
        assert!(
            matches!(kind(true, &[]), KeyFailure::Request),
            "正常收尾就够了，不看原因"
        );
        assert!(
            matches!(kind(false, &[]), KeyFailure::Transient),
            "截断又说不出原因"
        );
        let refusal = data(
            &serde_json::json!({"type": "message_delta", "delta": {"stop_reason": "refusal"}}),
        );
        assert!(
            matches!(kind(false, &[refusal]), KeyFailure::Request),
            "截断但上游说了是请求的原因"
        );
        assert_eq!(stop_reason(&[end_turn]), Some("end_turn".to_owned()));
        assert_eq!(
            stop_reason(&[data(
                &serde_json::json!({"choices": [{"finish_reason": "stop"}]})
            )]),
            Some("stop".to_owned())
        );
        assert_eq!(stop_reason(&[ChatEvent::Done]), None);
    }
}
