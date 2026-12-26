//! /v1/images/generations 与 /v1/images/edits（IMPLEMENTATION §4.4 媒体计费）：
//! per_call 按成功张数，ratio/tiered 按响应总用量；价簿固定于准入时。
//! 路由 openai 系渠道与 ChatGPT 订阅号（后者走 Codex 后端自己的 Images 接口，见 `oauth::codex::images`）。
//! edits 支持 JSON 与 multipart，共用验证、路由和结算。

use super::admission::Payer;
use super::state::AppState;
use axum::body::{Body, Bytes};
use axum::extract::{Request, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use okapi_api::codes;
use okapi_domain::{BillingState, Money, TokenUsage};
use okapi_kernel::error::AppError;
use okapi_kernel::error::with_request_id;
use okapi_ledger::SettlementInput;
use okapi_pricing::{CalcContext, PriceBook, Quote, calculate};
use okapi_providers::registry::MediaSurface;
use std::sync::Arc;
use std::time::Instant;
use uuid::Uuid;

/// 单请求最多尝试的渠道 key 数：请求策略里的 `max_attempts`（缺省 3）。
fn max_attempts() -> usize {
    super::request_policy::max_attempts()
}
pub mod batches;
mod request;
mod stream;
pub mod tasks;
mod usage;

pub async fn edits(State(state): State<AppState>, req: Request) -> Response {
    Box::pin(receive(state, req, "/v1/images/edits")).await
}

pub async fn images(State(state): State<AppState>, req: Request) -> Response {
    Box::pin(receive(state, req, "/v1/images/generations")).await
}

pub async fn images_bytes(state: AppState, headers: HeaderMap, body: Bytes) -> Response {
    Box::pin(receive_bytes(
        state,
        headers,
        body,
        "/v1/images/generations",
    ))
    .await
}

pub async fn edits_bytes(state: AppState, headers: HeaderMap, body: Bytes) -> Response {
    Box::pin(receive_bytes(state, headers, body, "/v1/images/edits")).await
}

async fn receive(state: AppState, req: Request, endpoint: &str) -> Response {
    let request_id = okapi_kernel::clients::new_request_id();
    let started = Instant::now();
    let headers = req.headers().clone();
    let result = async {
        let key = super::auth::authenticate_data_plane(&state, &headers).await?;
        let input = request::read(req, &state, endpoint == "/v1/images/edits").await?;
        handle(
            &state, &key, &headers, input, request_id, started, endpoint, None,
        )
        .await
    }
    .await;
    match result {
        Ok(resp) => with_request_id(resp, request_id),
        Err(error) => error.into_response_with(Some(request_id)),
    }
}

async fn receive_bytes(
    state: AppState,
    headers: HeaderMap,
    body: Bytes,
    endpoint: &str,
) -> Response {
    let request_id = okapi_kernel::clients::new_request_id();
    let started = Instant::now();
    let result = async {
        let key = super::auth::authenticate_data_plane(&state, &headers).await?;
        let input =
            request::read_bytes(&headers, body, &state, endpoint == "/v1/images/edits").await?;
        handle(
            &state, &key, &headers, input, request_id, started, endpoint, None,
        )
        .await
    }
    .await;
    match result {
        Ok(resp) => with_request_id(resp, request_id),
        Err(error) => error.into_response_with(Some(request_id)),
    }
}

/// per_call 报价 × 张数（整数检查乘，乘数记入快照）。
fn scale_quote(quote: &Quote, units: u32) -> Result<Quote, AppError> {
    let n = i64::from(units);
    let mut snapshot = quote.snapshot.clone();
    snapshot.media_units = Some(units);
    let scale = |value: Money| {
        value
            .as_micros()
            .checked_mul(n)
            .map(Money::from_micros)
            .ok_or_else(|| AppError::from(okapi_pricing::PricingError::Overflow))
    };
    Ok(Quote {
        amount: scale(quote.amount)?,
        original: scale(quote.original)?,
        discount: scale(quote.discount)?,
        list_price: scale(quote.list_price)?,
        snapshot,
    })
}

struct Prepared {
    canonical: String,
    unit_quote: Quote,
    quote: Quote,
    pricing_epoch: i64,
    book: Arc<PriceBook>,
    calc: CalcContext,
    estimated_tokens: u64,
}

async fn prepare(
    state: &AppState,
    key: &okapi_store::AuthedKey,
    input: &request::Input,
) -> Result<Prepared, AppError> {
    prepare_pricing(state, key, &input.model, input.units, Some(input)).await
}

async fn prepare_model(
    state: &AppState,
    key: &okapi_store::AuthedKey,
    model: &str,
    units: u32,
) -> Result<Prepared, AppError> {
    // Native batch receipts still represent per-image prices, not token prices.
    prepare_pricing(state, key, model, units, None).await
}

async fn prepare_pricing(
    state: &AppState,
    key: &okapi_store::AuthedKey,
    model: &str,
    units: u32,
    input: Option<&request::Input>,
) -> Result<Prepared, AppError> {
    let meta = super::admission::resolve_allowed_model(state, key, model).await?;
    let canonical = meta.canonical;

    let book = state.pricebook.load();
    let rules_in = super::rule_inputs::collect(state, &book, key.user_id).await;
    let now = chrono::Utc::now();
    let calc = super::admission::calc_context(key, canonical.as_str(), rules_in, now, None);
    let unit_quote = calculate(&book, &calc, TokenUsage::default())?;
    let estimated = if let Some(input) = input {
        let output = meta
            .max_output
            .and_then(|v| u32::try_from(v).ok())
            .filter(|v| *v > 0);
        input.estimate(output)?
    } else {
        TokenUsage::default()
    };
    let quote = if unit_quote.snapshot.mode == "per_call" {
        scale_quote(&unit_quote, units)?
    } else {
        if input.is_none() {
            return Err(AppError::bad_request().with_param("images_requires_per_call_model"));
        }
        calculate(&book, &calc, estimated)?
    };
    let pricing_epoch = book.epoch();
    Ok(Prepared {
        canonical,
        unit_quote,
        quote,
        pricing_epoch,
        book,
        calc,
        estimated_tokens: estimated.total_raw(),
    })
}

async fn refund(
    state: &AppState,
    key: &okapi_store::AuthedKey,
    request_id: Uuid,
    task: Option<tasks::Lease>,
) -> Result<(), AppError> {
    if task.is_none() {
        state
            .ledger
            .refund(key.user_id, key.key_id, request_id)
            .await?;
    }
    Ok(())
}

// 时序与 chat 主链一致
#[allow(clippy::too_many_lines, clippy::too_many_arguments)]
async fn handle(
    state: &AppState,
    key: &okapi_store::AuthedKey,
    headers: &HeaderMap,
    input: request::Input,
    request_id: Uuid,
    started: Instant,
    endpoint: &str,
    task: Option<tasks::Lease>,
) -> Result<Response, AppError> {
    let model = &input.model;
    let units = input.units;
    let Prepared {
        canonical,
        unit_quote,
        quote,
        pricing_epoch,
        book,
        calc,
        estimated_tokens,
    } = prepare(state, key, &input).await?;
    if task.is_none() {
        crate::content_filter::enforce_text(
            state,
            crate::content_filter::FilterContext {
                headers,
                key,
                request_id,
                endpoint,
                model: &canonical,
            },
            |max_bytes| {
                let prompt = input.prompt_text();
                okapi_kernel::content_filter::extract_plain_text(&[prompt.as_str()], max_bytes)
            },
        )
        .await?;
    }
    let now = chrono::Utc::now();
    let super::admission::AdmittedReservation {
        pool: reserved_pool,
        source_window,
        origin,
        mut failure,
    } = super::admission::admit_and_reserve(
        state,
        key,
        headers,
        super::admission::ReserveSpec {
            request_id,
            canonical: &canonical,
            requested_model: model,
            endpoint,
            started,
            amount: quote.amount,
            est_tokens: estimated_tokens,
            now,
        },
    )
    .await?;
    // —— 预扣已建立 ——
    let candidates = match super::candidates::media(
        state,
        key,
        &canonical,
        MediaSurface::Images,
        origin.client_type,
    )
    .await
    .and_then(|candidates| {
        subscription_fit(candidates, &input, unit_quote.snapshot.mode == "per_call")
    }) {
        Ok(candidates) => candidates,
        Err(error) => {
            let _ = refund(state, key, request_id, task).await;
            failure.error(&error);
            return Err(error);
        }
    };

    if input.stream {
        // The tracked stream pump owns terminal cleanup from this point.
        failure.disarm();
        return stream::start(
            stream::Context {
                state: state.clone(),
                key: key.clone(),
                origin,
                input,
                request_id,
                started,
                endpoint: endpoint.to_owned(),
                reserved_pool,
                source_window,
                prepared: Prepared {
                    canonical,
                    unit_quote,
                    quote,
                    pricing_epoch,
                    book,
                    calc,
                    estimated_tokens,
                },
            },
            candidates,
        )
        .await;
    }

    let mut failover: i16 = 0;
    let mut last_err: Option<AppError> = None;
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
        failure.channel(&cand);
        let upstream_model = cand.upstream_model(&canonical).into_owned();
        if let Some(task) = task
            && !okapi_store::image_tasks::dispatch(
                &state.pg,
                task.id,
                task.token,
                cand.channel_id,
                cand.channel_key_id,
            )
            .await
            .map_err(AppError::from)
            .inspect_err(|error| failure.error(error))?
        {
            let error = AppError::new(StatusCode::CONFLICT, codes::BAD_REQUEST)
                .with_param("image_task_not_dispatchable");
            failure.error(&error);
            return Err(error);
        }
        match input
            .forward(state, &cand, &upstream_model, endpoint, request_id)
            .await
        {
            Ok(resp) => {
                let actual = match request::returned_images(&resp.body, units) {
                    Ok(actual) => {
                        super::key_health::success(state, &cand).await;
                        actual
                    }
                    Err(error) => {
                        let _ = refund(state, key, request_id, task).await;
                        failure.error(&error);
                        return Err(error);
                    }
                };
                let actual_billing = (|| {
                    let per_image = unit_quote.snapshot.mode == "per_call";
                    let usage = usage::parse(&resp.body, !per_image)?;
                    let mut quote = if per_image {
                        scale_quote(&unit_quote, actual)?
                    } else {
                        calculate(&book, &calc, usage.ok_or_else(usage::invalid)?)?
                    };
                    quote.snapshot.media_units = Some(actual);
                    Ok::<_, AppError>((quote, usage))
                })();
                let (actual_quote, actual_usage) = match actual_billing {
                    Ok(billing) => billing,
                    Err(error) => {
                        let _ = refund(state, key, request_id, task).await;
                        failure.error(&error);
                        return Err(error);
                    }
                };
                commit_and_record(
                    state,
                    &canonical,
                    model,
                    &actual_quote,
                    actual_usage,
                    pricing_epoch,
                    started,
                    &cand,
                    failover,
                    endpoint,
                    &resp,
                    task,
                    Payer::new(
                        state,
                        key,
                        request_id,
                        &origin,
                        reserved_pool,
                        source_window.as_deref(),
                    ),
                    None,
                    Some(&mut failure),
                )
                .await
                .inspect_err(|error| failure.error(error))?;
                failure.disarm();
                let out = Response::builder()
                    .status(resp.status)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(resp.body))
                    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
                return Ok(out);
            }
            Err(err) => {
                // 图片请求非幂等：只有确定上游没受理（准入被拒 / 明确拒收）才换渠道，
                // 5xx / 超时 / 断连重发可能让上游重复出图，到此为止
                let disposition = super::account_control::SubmitFailure::of(&err);
                if let Some(secs) = subscription_image_limit(&cand, &err) {
                    // 订阅号的画图额度用尽：只暂停这个号画图，对话照常（画图额度与对话额度分开算）
                    state
                        .sched
                        .model_cooldown_set(cand.channel_key_id, &canonical, secs)
                        .await;
                } else if disposition.key_fault() {
                    super::key_health::failure(
                        state,
                        &cand,
                        err.error_code(),
                        super::upstream_failure::failure_kind_of(&err),
                    )
                    .await;
                }
                last_err = Some(super::account_control::attempt_error(&err));
                if !disposition.try_next() {
                    break;
                }
                failover = failover.saturating_add(1);
            }
        }
    }

    if let Err(err) = refund(state, key, request_id, task).await {
        tracing::error!(request_id = %request_id, error = ?err, "images 退款失败（悬置待清理）");
    }
    let error = last_err.unwrap_or_else(|| {
        if attempted == 0 {
            AppError::new(StatusCode::SERVICE_UNAVAILABLE, codes::NO_AVAILABLE_CHANNEL)
        } else {
            AppError::new(StatusCode::BAD_GATEWAY, codes::UPSTREAM_ERROR)
        }
    });
    failure.error(&error);
    Err(error)
}

/// 订阅号接不了这次请求就把订阅号候选拿掉，拿完没候选了回一个点名原因的错误，而不是含糊的
/// 「无可用渠道」：
/// - 请求带了订阅号画不了的参数（遮罩、流式取图）→ 400 点名那个参数；
/// - 价目不是按张计：订阅号的画图接口不保证回 token 用量，按 token 计价会在出图之后才发现结不了账
///   （白耗一次画图额度还退款报错）→ 503 `image_per_call_pricing`，提示站长把这个型号改成按张计价。
fn subscription_fit(
    mut candidates: Vec<okapi_store::ChannelCandidate>,
    input: &request::Input,
    per_image: bool,
) -> Result<Vec<okapi_store::ChannelCandidate>, AppError> {
    let unsupported = input.subscription_unsupported();
    if unsupported.is_none() && per_image {
        return Ok(candidates);
    }
    let before = candidates.len();
    candidates.retain(|cand| !request::is_subscription(cand));
    if before > 0 && candidates.is_empty() {
        return Err(match unsupported {
            Some(param) => AppError::bad_request().with_param(param),
            None => AppError::new(StatusCode::SERVICE_UNAVAILABLE, codes::NO_AVAILABLE_CHANNEL)
                .with_param("image_per_call_pricing"),
        });
    }
    Ok(candidates)
}

/// 订阅号画图回 429：画图额度用尽（或被限速），返回暂停这个号画图的秒数（上游给的恢复时间，
/// 没给按 60 秒）。别的号 / 别的失败返回 None，照常走 key 级故障登记。
fn subscription_image_limit(
    cand: &okapi_store::ChannelCandidate,
    err: &okapi_providers::UpstreamError,
) -> Option<i64> {
    if !request::is_subscription(cand) {
        return None;
    }
    match err {
        okapi_providers::UpstreamError::Status { status: 429, .. } => {
            Some(err.retry_after_secs().unwrap_or(60).clamp(1, 7 * 24 * 3600))
        }
        _ => None,
    }
}

#[allow(clippy::too_many_arguments)]
async fn commit_and_record(
    state: &AppState,
    canonical: &str,
    requested_model: &str,
    quote: &Quote,
    usage: Option<TokenUsage>,
    pricing_epoch: i64,
    started: Instant,
    cand: &okapi_store::ChannelCandidate,
    failover: i16,
    endpoint: &str,
    upstream: &okapi_providers::openai::EmbeddingsResponse,
    task: Option<tasks::Lease>,
    payer: Payer<'_>,
    stream: Option<stream::Receipt>,
    failure: Option<&mut super::failure::Guard>,
) -> Result<(), AppError> {
    let ingress = if task.is_some() {
        format!("{endpoint}/async")
    } else {
        endpoint.into()
    };
    let mut snapshot = serde_json::to_value(&quote.snapshot).map_err(|_| AppError::internal())?;
    super::upstream_cost::pin(
        &mut snapshot,
        cand.channel_id,
        cand.cost_milli,
        quote.list_price,
    );
    usage::annotate(&mut snapshot, usage);
    if let Some(stream) = &stream {
        snapshot["image_stream_usage"] = serde_json::json!(stream.usage_mode);
        snapshot["image_stream_usage_complete"] = serde_json::json!(stream.usage_complete);
        snapshot["image_stream_incomplete"] = serde_json::json!(stream.incomplete);
    }
    let usage = usage.unwrap_or_default();
    let upstream_model = cand.upstream_model(canonical);
    let mut input = SettlementInput {
        log_type: 2,
        channel_id: Some(cand.channel_id),
        channel_key_id: Some(cand.channel_key_id),
        state: BillingState::Committed,
        usage,
        amount: quote.amount,
        original: quote.original,
        discount: quote.discount,
        list_price: quote.list_price,
        pricing_epoch: Some(pricing_epoch),
        pricing_snapshot: Some(snapshot),
        latency_ms: i32::try_from(started.elapsed().as_millis()).unwrap_or(i32::MAX),
        ttft_ms: stream.as_ref().and_then(|stream| stream.ttft_ms),
        is_stream: stream.is_some(),
        failover_count: failover,
        upstream_status: i16::try_from(upstream.status).ok(),
        upstream_request_id: upstream.upstream_request_id.as_deref(),
        delta_micro: quote.amount.as_micros().saturating_neg(),
        event_type: "commit",
        ..payer.settlement(
            canonical,
            okapi_ledger::pg::UsageDimensions::new(
                requested_model,
                upstream_model.as_ref(),
                &ingress,
                endpoint,
            ),
        )
    };
    if let Some(task) = task {
        state.prepare_settlement(&mut input).await;
        let inserted = tasks::complete(state, task, &upstream.body, &input).await?;
        // 任务在自己的事务里落账（同时写任务结果），不经 settle_success：落账后的计数走同一个出口。
        // 以前这里只记了 KPI 与成员 / key 周期消费，漏了渠道 key 当日消费（日消费上限闸）与烧速
        Box::pin(state.after_persisted(&input, inserted)).await;
    } else {
        let mut failure = failure;
        if let Some(failure) = failure.as_deref_mut() {
            failure.disarm();
        }
        let settled = state.settle_success(input).await.inspect_err(|error| {
            if let Some(failure) = failure {
                failure.settlement_failed(error);
            }
        })?;
        if !settled {
            return Ok(());
        }
    }
    Ok(())
}
