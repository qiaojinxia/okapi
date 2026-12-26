//! /v1/embeddings：鉴权 → 估价预扣（仅 prompt）→ 候选 failover → 结算。
//! 非流式单跳，复用 chat 同款调度语义（并发槽/状态机/退款兜底），
//! anthropic 渠道无 embeddings 端点，候选层跳过。

use super::admission::{AdmittedReservation, Payer, ReserveSpec};
use super::state::AppState;
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use okapi_api::codes;
use okapi_domain::{BillingState, TokenUsage};
use okapi_kernel::error::AppError;
use okapi_kernel::error::with_request_id;
use okapi_ledger::SettlementInput;
use okapi_pricing::calculate;
use okapi_providers::registry::MediaSurface;
use okapi_providers::{UpstreamError, rewrite_model};
use serde::Deserialize;
use std::time::Instant;
use uuid::Uuid;

/// 单请求最多尝试的渠道 key 数：请求策略里的 `max_attempts`（缺省 3）。
fn max_attempts() -> usize {
    super::request_policy::max_attempts()
}

#[derive(Deserialize)]
struct EmbeddingsProbe {
    model: String,
    #[serde(default)]
    input: serde_json::Value,
}

#[derive(Deserialize)]
struct RerankProbe {
    model: String,
    #[serde(default)]
    query: String,
    #[serde(default)]
    documents: serde_json::Value,
}

fn collect_input_texts<'a>(inputs: &[&'a serde_json::Value]) -> (Vec<&'a str>, usize) {
    fn collect<'a>(input: &'a serde_json::Value, texts: &mut Vec<&'a str>, raw_tokens: &mut usize) {
        match input {
            serde_json::Value::String(s) => texts.push(s.as_str()),
            serde_json::Value::Number(_) => *raw_tokens += 1,
            serde_json::Value::Array(items) => {
                for item in items {
                    collect(item, texts, raw_tokens);
                }
            }
            serde_json::Value::Object(fields) => {
                for value in fields.values() {
                    collect(value, texts, raw_tokens);
                }
            }
            serde_json::Value::Bool(_) | serde_json::Value::Null => {}
        }
    }
    let mut texts: Vec<&str> = Vec::new();
    let mut raw_tokens = 0usize;
    for input in inputs {
        collect(input, &mut texts, &mut raw_tokens);
    }
    (texts, raw_tokens)
}

/// 估算 embeddings/rerank 输入的 prompt tokens（chat 链路同款 tiktoken 计数，大正文 offload 到阻塞池）。
async fn estimate_input_tokens_offloaded(model: &str, inputs: &[&serde_json::Value]) -> u32 {
    let (texts, raw_tokens) = collect_input_texts(inputs);
    // 无 chat 协议结构：message_count=0，只保留请求级常量（与旧式 +3 对齐）
    super::estimate::estimate_prompt_tokens_offloaded(model, &texts, 0)
        .await
        .saturating_add(u32::try_from(raw_tokens).unwrap_or(u32::MAX))
}

#[cfg(test)]
fn estimate_input_tokens(model: &str, inputs: &[&serde_json::Value]) -> u32 {
    let (texts, raw_tokens) = collect_input_texts(inputs);
    super::estimate::estimate_prompt_tokens(model, &texts, 0)
        .saturating_add(u32::try_from(raw_tokens).unwrap_or(u32::MAX))
}

pub async fn embeddings(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let request_id = okapi_kernel::clients::new_request_id();
    let started = Instant::now();
    // 鉴权置于 JSON 全量解析之前：避免匿名流量用 32 MiB 请求体消耗 CPU/内存（与 chat/entry 一致）
    let key = match super::auth::authenticate_data_plane(&state, &headers).await {
        Ok(key) => key,
        Err(err) => return err.into_response_with(Some(request_id)),
    };
    let Ok(probe) = serde_json::from_slice::<EmbeddingsProbe>(&body) else {
        return AppError::bad_request().into_response_with(Some(request_id));
    };
    match handle(
        &state,
        key,
        &headers,
        &body,
        request_id,
        started,
        &probe.model,
        "/embeddings",
        &[&probe.input],
    )
    .await
    {
        Ok(resp) => resp,
        Err(err) => err.into_response_with(Some(request_id)),
    }
}

/// /v1/rerank（#1117，Jina/Cohere 兼容形状）：query+documents 文本估算，prompt-only 计费。
pub async fn rerank(State(state): State<AppState>, headers: HeaderMap, body: Bytes) -> Response {
    let request_id = okapi_kernel::clients::new_request_id();
    let started = Instant::now();
    let key = match super::auth::authenticate_data_plane(&state, &headers).await {
        Ok(key) => key,
        Err(err) => return err.into_response_with(Some(request_id)),
    };
    let Ok(probe) = serde_json::from_slice::<RerankProbe>(&body) else {
        return AppError::bad_request().into_response_with(Some(request_id));
    };
    let query = serde_json::Value::String(probe.query.clone());
    match handle(
        &state,
        key,
        &headers,
        &body,
        request_id,
        started,
        &probe.model,
        "/rerank",
        &[&query, &probe.documents],
    )
    .await
    {
        Ok(resp) => resp,
        Err(err) => err.into_response_with(Some(request_id)),
    }
}

// 时序与 chat 主链一致，拆分损害可读性
#[allow(clippy::too_many_lines, clippy::too_many_arguments)]
async fn handle(
    state: &AppState,
    key: std::sync::Arc<okapi_store::AuthedKey>,
    headers: &HeaderMap,
    body: &Bytes,
    request_id: Uuid,
    started: Instant,
    requested_model: &str,
    upstream_path: &str,
    filter_inputs: &[&serde_json::Value],
) -> Result<Response, AppError> {
    // 分词放在鉴权之后且大正文 offload 到阻塞池：匿名请求不该让网关替它跑整段 BPE
    let est_prompt = estimate_input_tokens_offloaded(requested_model, filter_inputs).await;

    let meta = super::admission::resolve_allowed_model(state, &key, requested_model).await?;
    let canonical = meta.canonical;
    let endpoint = format!("/v1{upstream_path}");
    okapi_engine::content_filter::enforce_text(
        state,
        okapi_engine::content_filter::FilterContext {
            headers,
            key: &key,
            request_id,
            endpoint: &endpoint,
            model: &canonical,
        },
        |max_bytes| {
            okapi_kernel::content_filter::extract_json_values_text(filter_inputs, max_bytes)
        },
    )
    .await?;

    let book = state.pricebook.load();
    let rules_in = super::rule_inputs::collect(state, &book, key.user_id).await;
    let now = chrono::Utc::now();
    let calc = super::admission::calc_context(&key, canonical.as_str(), rules_in, now, None);

    // 估算：仅 prompt 侧（tiktoken，chat 链路同款）
    let est_usage = TokenUsage {
        prompt_tokens: est_prompt,
        cached_tokens: 0,
        cache_read_reported: false,
        cache_write_reported: false,
        cache_write_tokens: 0,
        audio_prompt_tokens: 0,
        image_prompt_tokens: 0,
        completion_tokens: 0,
        audio_completion_tokens: 0,
        reasoning_tokens: 0,
        ..TokenUsage::default()
    };
    let est_quote = calculate(&book, &calc, est_usage)?;
    let AdmittedReservation {
        pool: reservation_pool,
        source_window,
        origin,
        mut failure,
    } = super::admission::admit_and_reserve(
        state,
        &key,
        headers,
        ReserveSpec {
            request_id,
            canonical: &canonical,
            requested_model,
            endpoint: &endpoint,
            started,
            amount: est_quote.amount,
            est_tokens: u64::from(est_prompt),
            now,
        },
    )
    .await?;
    let payer = Payer::new(
        state,
        &key,
        request_id,
        &origin,
        reservation_pool,
        source_window.as_deref(),
    );
    // —— 预扣已建立：一切失败路径必须退款与落失败账单 ——
    match forward(
        state,
        &key,
        &canonical,
        requested_model,
        upstream_path,
        body,
        request_id,
        est_prompt,
        origin.client_type,
    )
    .await
    {
        Ok((resp_body, status, usage, channel, upstream_request_id, failover, upstream_model)) => {
            failure.upstream(&upstream_model, (channel.0, channel.1));
            let usage = usage.unwrap_or(TokenUsage {
                upstream_usage: Some(okapi_domain::UpstreamTokenCounts::default()),
                prompt_tokens: est_prompt,
                cached_tokens: 0,
                cache_read_reported: false,
                cache_write_reported: false,
                cache_write_tokens: 0,
                audio_prompt_tokens: 0,
                image_prompt_tokens: 0,
                completion_tokens: 0,
                audio_completion_tokens: 0,
                reasoning_tokens: 0,
                ..TokenUsage::default()
            });
            let quote = calculate(&book, &calc, usage).map_err(AppError::from);
            match quote {
                Ok(quote) => {
                    let snapshot = super::upstream_cost::snapshot(
                        serde_json::to_value(&quote.snapshot).ok(),
                        channel.0,
                        channel.2,
                        quote.list_price,
                    );
                    let input = SettlementInput {
                        log_type: 2,
                        channel_id: Some(channel.0),
                        channel_key_id: Some(channel.1),
                        state: BillingState::Committed,
                        usage,
                        amount: quote.amount,
                        original: quote.original,
                        discount: quote.discount,
                        list_price: quote.list_price,
                        pricing_epoch: Some(book.epoch()),
                        pricing_snapshot: snapshot,
                        latency_ms: elapsed_ms(started),
                        failover_count: failover,
                        upstream_status: Some(200),
                        upstream_request_id: upstream_request_id.as_deref(),
                        sticky_layer: 3,
                        delta_micro: quote.amount.as_micros().saturating_neg(),
                        event_type: "commit",
                        ..payer.settlement(
                            &canonical,
                            okapi_ledger::pg::UsageDimensions::new(
                                requested_model,
                                &upstream_model,
                                &format!("/v1{upstream_path}"),
                                &format!("/v1{upstream_path}"),
                            ),
                        )
                    };
                    failure.disarm();
                    // 落账后的计数（成员 / key 周期消费等）由 `after_persisted` 统一记
                    state
                        .settle_success(input)
                        .await
                        .inspect_err(|error| failure.settlement_failed(error))?;
                }
                Err(err) => return Err(failure.fail_refund(err).await),
            }
            failure.disarm();
            let resp = Response::builder()
                .status(status)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(resp_body))
                .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
            Ok(with_request_id(resp, request_id))
        }
        Err(ForwardErr {
            error: err,
            upstream,
            channel,
            failover,
        }) => {
            failure.error(&err);
            let pool = match state
                .ledger
                .refund(key.user_id, key.key_id, request_id)
                .await
            {
                Ok(r) if !r.released.is_zero() => r.pool,
                Ok(_) => reservation_pool,
                Err(rerr) => {
                    tracing::error!(request_id = %request_id, error = %rerr, "embeddings 退款失败（悬置待清理）");
                    reservation_pool
                }
            };
            let input = SettlementInput {
                channel_id: channel.as_ref().map(|c| c.0),
                channel_key_id: channel.as_ref().map(|c| c.1),
                pricing_epoch: Some(book.epoch()),
                latency_ms: elapsed_ms(started),
                failover_count: failover,
                error_code: Some(err.code.as_str()),
                upstream_status: upstream
                    .as_ref()
                    .and_then(|(status, _)| i16::try_from(*status).ok()),
                pool,
                ..payer.settlement(
                    &canonical,
                    okapi_ledger::pg::UsageDimensions::new(
                        requested_model,
                        channel.as_ref().map_or("", |c| c.2.as_str()),
                        &format!("/v1{upstream_path}"),
                        &if channel.as_ref().is_some_and(|c| !c.2.is_empty()) {
                            format!("/v1{upstream_path}")
                        } else {
                            String::new()
                        },
                    ),
                )
            };
            state.settle_write(input).await;
            failure.disarm();
            match upstream {
                Some((status, body)) => Ok(super::upstream_failure::rejection_response(
                    status, &body, request_id,
                )),
                None => Err(err),
            }
        }
    }
}

type ForwardOk = (
    Bytes,
    u16,
    Option<TokenUsage>,
    (i64, i64, i64),
    Option<String>,
    i16,
    String,
);

fn validated_usage(
    usage: Option<okapi_api::UsageProbe>,
    est_prompt: u32,
) -> Result<Option<TokenUsage>, AppError> {
    usage
        .map(|probe| probe.with_estimates(est_prompt, 0))
        .transpose()
        .map_err(|_| AppError::new(StatusCode::BAD_GATEWAY, codes::UPSTREAM_ERROR))
}

/// 候选循环：anthropic 渠道跳过（无 embeddings 端点）；瞬态失败 failover。
/// 上游回了 2xx 却不是 JSON 对象（站点的网页前端 / 网关页）：不是一次成功的调用，
/// 不转发、不计费，当作这个候选的瞬态失败换下一个。None = 是 JSON，照常处理。
async fn non_json_failure(
    state: &AppState,
    cand: &okapi_store::ChannelCandidate,
    request_id: Uuid,
    body: &[u8],
) -> Option<AppError> {
    let kind = super::upstream_failure::non_json_kind(body)?;
    super::key_health::failure(
        state,
        cand,
        codes::UPSTREAM_ERROR,
        okapi_store::channels::KeyFailure::Transient,
    )
    .await;
    tracing::warn!(request_id = %request_id, channel_key = cand.channel_key_id,
        kind, bytes = body.len(), "embeddings 上游回了非 JSON，failover 下一候选");
    Some(AppError::new(
        StatusCode::BAD_GATEWAY,
        codes::UPSTREAM_ERROR,
    ))
}

#[allow(clippy::too_many_arguments)]
async fn forward(
    state: &AppState,
    key: &okapi_store::AuthedKey,
    canonical: &str,
    requested_model: &str,
    upstream_path: &str,
    body: &Bytes,
    request_id: Uuid,
    est_prompt: u32,
    client_type: &str,
) -> Result<ForwardOk, ForwardErr> {
    // rerank 与 embeddings 是同一条 OpenAI 形态的 JSON 中继，按同一面选渠道
    let candidates =
        super::candidates::media(state, key, canonical, MediaSurface::Embeddings, client_type)
            .await
            .map_err(|e| ForwardErr::app(e, None, 0))?;

    let mut failover: i16 = 0;
    let mut last: Option<(i64, i64, String)> = None;
    let mut last_error = AppError::new(StatusCode::BAD_GATEWAY, codes::UPSTREAM_ERROR);
    let mut attempted = 0;
    for cand in candidates {
        if attempted >= max_attempts() {
            break;
        }
        // key 级 RPM / 当日消费闸挡下的候选不算一次尝试（与 chat 同一套闸）
        if super::key_gate::check(state, &cand).await.is_err() {
            continue;
        }
        attempted += 1;
        let upstream_model = cand.upstream_model(canonical).into_owned();
        let Ok(body_up) = rewrite_model(body, requested_model, &upstream_model) else {
            return Err(ForwardErr::app(
                AppError::bad_request(),
                Some((cand.channel_id, cand.channel_key_id, String::new())),
                failover,
            ));
        };
        last = Some((cand.channel_id, cand.channel_key_id, upstream_model.clone()));

        match state
            .openai_json(&cand, &upstream_model, upstream_path, body_up)
            .await
        {
            Ok(resp) => {
                if let Some(error) = non_json_failure(state, &cand, request_id, &resp.body).await {
                    last_error = error;
                    failover = failover.saturating_add(1);
                    continue;
                }
                super::key_health::success(state, &cand).await;
                let usage = validated_usage(resp.usage, est_prompt)
                    .map_err(|error| ForwardErr::app(error, last.clone(), failover))?;
                return Ok((
                    resp.body,
                    resp.status,
                    usage,
                    (cand.channel_id, cand.channel_key_id, cand.cost_milli),
                    resp.upstream_request_id,
                    failover,
                    upstream_model,
                ));
            }
            Err(err) if super::upstream_failure::retriable(&err) => {
                last_error = if err.error_code() == codes::NO_AVAILABLE_CHANNEL {
                    super::account_control::attempt_error(&err)
                } else {
                    AppError::new(StatusCode::BAD_GATEWAY, codes::UPSTREAM_ERROR)
                };
                let kind = super::upstream_failure::failure_kind_of(&err);
                super::key_health::failure(state, &cand, err.error_code(), kind).await;
                tracing::warn!(request_id = %request_id, channel_key = cand.channel_key_id,
                    code = err.error_code(), "embeddings 失败，failover 下一候选");
                failover = failover.saturating_add(1);
            }
            Err(err @ UpstreamError::Status { status, .. }) => {
                let mut failure = ForwardErr::app(
                    AppError::new(StatusCode::BAD_GATEWAY, codes::UPSTREAM_ERROR)
                        .with_param(format!("upstream_status_{status}")),
                    last,
                    failover,
                );
                // 上游明确拒绝：同样的状态与上游原因回给客户端，与对话端点一致
                failure.upstream = super::upstream_failure::client_rejection(&err);
                return Err(failure);
            }
            Err(_) => {
                return Err(ForwardErr::app(
                    AppError::new(StatusCode::BAD_GATEWAY, codes::UPSTREAM_ERROR),
                    last,
                    failover,
                ));
            }
        }
    }
    if attempted == 0 {
        last_error = AppError::new(StatusCode::SERVICE_UNAVAILABLE, codes::NO_AVAILABLE_CHANNEL);
    }
    Err(ForwardErr::app(last_error, last, failover))
}

/// 转发失败：`error` 记账与（没有上游原文时）回给客户端；`upstream` 是上游明确拒绝时的状态与原文。
struct ForwardErr {
    error: AppError,
    upstream: Option<(u16, Bytes)>,
    channel: Option<(i64, i64, String)>,
    failover: i16,
}

impl ForwardErr {
    fn app(error: AppError, channel: Option<(i64, i64, String)>, failover: i16) -> Self {
        Self {
            error,
            upstream: None,
            channel,
            failover,
        }
    }
}

fn elapsed_ms(started: Instant) -> i32 {
    i32::try_from(started.elapsed().as_millis()).unwrap_or(i32::MAX)
}

#[cfg(test)]
mod tests {
    use super::estimate_input_tokens;
    use serde_json::json;

    /// 405 汉字按 chars/4 只有 108：中文 embedding 输入必须按真实分词计数。
    #[test]
    fn cjk_input_is_not_undercounted_like_chars_div_four() {
        let text = "一二三四五".repeat(81);
        let est = estimate_input_tokens("text-embedding-3-small", &[&json!(text)]);
        assert!(
            est >= 300,
            "405 汉字的真实分词远超 chars/4 的 108，得到 {est}"
        );
        let en = estimate_input_tokens("text-embedding-3-small", &[&json!("word ".repeat(200))]);
        assert!(
            (150..=400).contains(&en),
            "200 词英文应在 150-400 tokens，得到 {en}"
        );
    }

    /// 预分词的 token id 数组按元素个数计，不喂给分词器；请求级常量与旧式 +3 对齐。
    #[test]
    fn raw_token_arrays_count_elements() {
        let est = estimate_input_tokens("text-embedding-3-small", &[&json!([101, 102, 103])]);
        assert_eq!(est, 6, "3 个 id + 请求级常量 3");
        let est = estimate_input_tokens("text-embedding-3-small", &[&json!("hi")]);
        assert_eq!(est, 4, "hi = 1 token + 请求级常量 3");
    }

    #[test]
    fn rerank_object_documents_count_their_text() {
        let text = "word ".repeat(200);
        let plain = estimate_input_tokens("rerank-x", &[&json!("q"), &json!([text.clone()])]);
        let objects = estimate_input_tokens("rerank-x", &[&json!("q"), &json!([{"text": text}])]);
        assert_eq!(objects, plain, "{{\"text\": …}} 与字符串文档同样计数");
        assert!(objects > 100);
    }
}
