//! custom_pass 透传渠道（IMPLEMENTATION §4.4，#1454）：
//! `/pass/{channel_id}/{*path}` 任意方法透明代理到渠道 api_base。
//! 安全两道闸：api_base 固定 + settings.allowed_paths 前缀白名单（空 = 拒绝）。
//! 计费红线：settings.billing_model 必填（models 表 per_call 模型），按次预扣/结算。

use super::admission::{Origin, Payer};
use super::state::AppState;
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, Method, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use okapi_api::codes;
use okapi_domain::{BillingState, Money, TokenUsage};
use okapi_kernel::error::AppError;
use okapi_kernel::extract::Path;
use okapi_ledger::SettlementInput;
use okapi_pricing::calculate;
use okapi_providers::custom_pass::{PassRequest, PassResponse};
use serde::Deserialize;
use std::time::Instant;
use uuid::Uuid;

/// 渠道 settings 里的透传配置。
#[derive(Deserialize, Default)]
struct PassSettings {
    #[serde(default)]
    allowed_paths: Vec<String>,
    #[serde(default)]
    billing_model: Option<String>,
    #[serde(default)]
    auth_header: Option<String>,
    #[serde(default)]
    auth_scheme: Option<String>,
}

pub async fn custom_pass(
    State(state): State<AppState>,
    Path((channel_id, path)): Path<(i64, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let request_id = okapi_kernel::clients::new_request_id();
    let started = Instant::now();
    match handle(
        &state, channel_id, &path, &method, &uri, &headers, body, request_id, started,
    )
    .await
    {
        Ok(resp) => resp,
        Err(err) => err.into_response_with(Some(request_id)),
    }
}

// 鉴权→白名单→按次预扣→透传→结算 的线性时序
#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
async fn handle(
    state: &AppState,
    channel_id: i64,
    path: &str,
    method: &Method,
    uri: &Uri,
    headers: &HeaderMap,
    body: Bytes,
    request_id: Uuid,
    started: Instant,
) -> Result<Response, AppError> {
    let key = super::auth::authenticate_data_plane(state, headers).await?;
    if !matches!(
        *method,
        Method::GET
            | Method::POST
            | Method::PUT
            | Method::PATCH
            | Method::DELETE
            | Method::HEAD
            | Method::OPTIONS
    ) {
        return Err(AppError::new(
            StatusCode::METHOD_NOT_ALLOWED,
            codes::BAD_REQUEST,
        ));
    }
    let origin = Origin::labeled("custom_pass", headers);

    // 渠道点查（透传非热路径，直接 PG；可见性与 chat 同一矩阵语义）
    let channel = okapi_store::channels::custom_pass_channel(
        &state.pg,
        channel_id,
        &key.pool_chain(),
        state.master_key.as_deref(),
    )
    .await?
    .ok_or_else(|| AppError::new(StatusCode::NOT_FOUND, codes::NO_AVAILABLE_CHANNEL))?;

    let settings: PassSettings =
        serde_json::from_value(channel.settings.clone()).unwrap_or_default();
    // 白名单：前缀匹配，空配置一律拒绝
    let normalized = format!("/{}", path.trim_start_matches('/'));
    if !safe_pass_path(&normalized) {
        return Err(AppError::bad_request().with_param("path_not_allowed"));
    }
    if !settings.allowed_paths.iter().any(|p| {
        !p.is_empty()
            && p.starts_with('/')
            && safe_pass_path(p)
            && (normalized == *p
                || normalized
                    .strip_prefix(p.as_str())
                    .is_some_and(|suffix| p.ends_with('/') || suffix.starts_with('/')))
    }) {
        return Err(
            AppError::new(StatusCode::FORBIDDEN, codes::PERMISSION_DENIED)
                .with_param("path_not_allowed"),
        );
    }
    // 计费模型必填（禁零费裸透传）
    let Some(billing_model) = settings.billing_model.as_deref() else {
        return Err(AppError::bad_request().with_param("billing_model_missing"));
    };
    if !key.allows_model(billing_model) {
        return Err(AppError::new(
            StatusCode::FORBIDDEN,
            codes::MODEL_NOT_ALLOWED,
        ));
    }

    let book = state.pricebook.load();
    let rules_in = super::rule_inputs::collect(state, &book, key.user_id).await;
    let now = chrono::Utc::now();
    let calc = super::admission::calc_context(&key, billing_model, rules_in, now, None);
    // per_call：金额与 usage 无关，预扣即终额
    let quote = calculate(&book, &calc, TokenUsage::default())?;
    if quote.snapshot.mode != "per_call" {
        return Err(AppError::bad_request().with_param("per_call_required"));
    }
    super::auth::check_member_limit(state, &key).await?;
    super::admission::check_group_and_model_rates(state, &key, billing_model).await?;
    if let Err(closed) = super::key_gate::check_parts(
        state,
        channel.key_id,
        channel.rpm_limit,
        channel.daily_spend_cap_micro,
    )
    .await
    {
        return Err(
            AppError::new(StatusCode::TOO_MANY_REQUESTS, codes::RATE_LIMITED)
                .with_param(closed.param()),
        );
    }

    let super::admission::Reserved {
        pool: reservation_pool,
        source_window,
    } = super::admission::reserve(state, &key, request_id, quote.amount, 0, now).await?;

    // —— 预扣已建立：失败路径必须退款 ——
    // 下面各分支都显式结算；守卫只兜客户端断开时 handler 被丢弃的情形
    let mut failure = super::failure::Guard::new(
        state,
        &key,
        super::failure::GuardSpec {
            request_id,
            model: billing_model,
            requested_model: "",
            endpoint: "/pass/{path}",
            started,
            pool: reservation_pool,
            source_window: source_window.as_deref(),
            origin: &origin,
        },
    );
    let payer = Payer::new(
        state,
        &key,
        request_id,
        &origin,
        reservation_pool,
        source_window.as_deref(),
    );
    failure.error(&AppError::new(
        StatusCode::from_u16(499).unwrap_or(StatusCode::BAD_REQUEST),
        codes::CLIENT_CLOSED_REQUEST,
    ));
    let url = format!(
        "{}{}{}",
        channel.api_base.trim_end_matches('/'),
        normalized,
        uri.query().map(|q| format!("?{q}")).unwrap_or_default()
    );
    let pass_req = PassRequest {
        method: method.clone(),
        url,
        auth_header: settings
            .auth_header
            .as_deref()
            .unwrap_or("authorization")
            .to_owned(),
        auth_value: format!(
            "{}{}",
            settings.auth_scheme.as_deref().unwrap_or("Bearer "),
            channel.credential
        ),
        content_type: headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned),
        body,
        proxy_url: channel.proxy_url.clone(),
        extra_headers: okapi_providers::http::extra_headers_from_settings(&channel.settings),
    };

    let result = async {
        use okapi_providers::response_lifetime::ResponseLifetime;
        super::account_control::admit(state, channel_id, Some(channel.key_id)).await?;
        // 按渠道 id 直达、不走池的排序，不登记只计数的在途
        let mut permit = crate::channel_permit::ChannelPermit::acquire_parts(
            &state.sched,
            channel.key_id,
            channel.max_concurrency,
            channel.egress_proxy_id.zip(channel.egress_max_concurrency),
            false,
        )
        .await?
        .ok_or_else(|| crate::channel_permit::blocked("concurrency"))?;
        let response = tokio::select! {
            result = state.upstreams.pass.forward(pass_req) => result,
            () = permit.expired() => Err(crate::channel_permit::blocked("concurrency_lease_lost")),
        }?;
        Ok(response.with_guard(permit))
    }
    .await;
    match result {
        Ok(PassResponse::Ok {
            status,
            content_type,
            stream,
        }) => {
            super::key_health::record_success_parts(
                state,
                "custom_pass",
                channel.key_id,
                channel.egress_proxy_id,
            )
            .await;
            settle(
                state,
                &key,
                channel_id,
                &channel,
                billing_model,
                &quote,
                started,
                true,
                None,
                payer,
                &mut failure,
            )
            .await?;
            let safe_ct = safe_pass_content_type(&content_type);
            let mut out = Response::builder()
                .status(StatusCode::from_u16(status).unwrap_or(StatusCode::OK))
                .header(header::CONTENT_TYPE, safe_ct)
                .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
                .body(Body::from_stream(stream))
                .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
            if let Ok(value) = axum::http::HeaderValue::from_str(&request_id.to_string()) {
                out.headers_mut().insert("x-okapi-request-id", value);
            }
            Ok(out)
        }
        Ok(PassResponse::ErrStatus { status, body }) => {
            let upstream_err = okapi_providers::UpstreamError::Status {
                status,
                body: body.clone(),
                retry_after_secs: None,
            };
            if let Some(trace) = super::diagnostics::Trace::current() {
                trace.failure(&upstream_err);
            }
            let kind = super::upstream_failure::failure_kind_of(&upstream_err);
            super::key_health::record_failure_parts(
                state,
                "custom_pass",
                channel.key_id,
                channel.egress_proxy_id,
                channel.proxy_url.as_deref(),
                upstream_err.error_code(),
                kind,
            )
            .await;
            settle(
                state,
                &key,
                channel_id,
                &channel,
                billing_model,
                &quote,
                started,
                false,
                Some(i16::try_from(status).unwrap_or(0)),
                payer,
                &mut failure,
            )
            .await?;
            let out = Response::builder()
                .status(StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY))
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
                .body(Body::from(body))
                .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
            Ok(out)
        }
        Err(err) => {
            tracing::warn!(request_id = %request_id, error = %err, "custom_pass 上游失败");
            if let Some(trace) = super::diagnostics::Trace::current() {
                trace.failure(&err);
            }
            if err.error_code() != codes::NO_AVAILABLE_CHANNEL {
                let kind = super::upstream_failure::failure_kind_of(&err);
                super::key_health::record_failure_parts(
                    state,
                    "custom_pass",
                    channel.key_id,
                    channel.egress_proxy_id,
                    channel.proxy_url.as_deref(),
                    err.error_code(),
                    kind,
                )
                .await;
            }
            settle(
                state,
                &key,
                channel_id,
                &channel,
                billing_model,
                &quote,
                started,
                false,
                None,
                payer,
                &mut failure,
            )
            .await?;
            if err.error_code() == codes::NO_AVAILABLE_CHANNEL {
                Err(super::account_control::attempt_error(&err))
            } else {
                Err(AppError::new(
                    StatusCode::BAD_GATEWAY,
                    codes::UPSTREAM_ERROR,
                ))
            }
        }
    }
}

/// 阻止上游返回 `text/html` / `image/svg+xml` 等可在同源浏览器执行脚本的 MIME 类型。
fn safe_pass_content_type(raw: &str) -> &str {
    let media = raw.split(';').next().unwrap_or("").trim();
    if media.eq_ignore_ascii_case("text/html")
        || media.eq_ignore_ascii_case("application/xhtml+xml")
        || media.eq_ignore_ascii_case("image/svg+xml")
        || media.eq_ignore_ascii_case("text/xml")
        || media.eq_ignore_ascii_case("application/xml")
        || raw.is_empty()
    {
        "application/octet-stream"
    } else {
        raw
    }
}

/// 成功 commit（per_call 终额），失败 refund；均落 billing_records。
#[allow(clippy::too_many_arguments)]
async fn settle(
    state: &AppState,
    key: &okapi_store::AuthedKey,
    channel_id: i64,
    channel: &okapi_store::channels::PassChannel,
    billing_model: &str,
    quote: &okapi_pricing::Quote,
    started: Instant,
    success: bool,
    upstream_status: Option<i16>,
    payer: Payer<'_>,
    failure: &mut super::failure::Guard,
) -> Result<(), AppError> {
    // 本函数接手终态：成功走 settle_success（交出去前解除兜底，它出错时重新挂上）；
    // 失败自行退款留痕，兜底留到失败账写完再解除——中途客户端断开、处理器被丢弃时，
    // 兜底的 Drop 照样退款并落失败账（两边都按 request_id 幂等）。以前一进来就解除，断在这几次 await
    // 之间就既不退款也不留失败记录，预扣要等过期才放。
    if success {
        failure.disarm();
    }
    let (billing_state, log_type, event_type, delta, amount, pool) = if success {
        (
            BillingState::Committed,
            2_i16,
            "commit",
            quote.amount.as_micros().saturating_neg(),
            quote.amount,
            payer.pool,
        )
    } else {
        let pool = match state
            .ledger
            .refund(key.user_id, key.key_id, payer.request_id)
            .await
        {
            Ok(r) if !r.released.is_zero() => r.pool,
            Ok(_) => payer.pool,
            Err(err) => {
                tracing::error!(request_id = %payer.request_id, error = %err, "custom_pass 退款失败（悬置待清理）");
                payer.pool
            }
        };
        (BillingState::Failed, 5_i16, "refund", 0, Money::ZERO, pool)
    };
    let mut pricing_snapshot = serde_json::to_value(&quote.snapshot).ok();
    if success {
        // 成本依据用选定渠道那一刻的系数冻结：结算时再查会用上请求期间才改的新系数
        pricing_snapshot = super::upstream_cost::snapshot(
            pricing_snapshot,
            channel_id,
            channel.cost_milli,
            quote.list_price,
        );
    }
    let input = SettlementInput {
        channel_id: Some(channel_id),
        channel_key_id: Some(channel.key_id),
        log_type,
        state: billing_state,
        amount,
        original: if success { quote.original } else { Money::ZERO },
        discount: if success { quote.discount } else { Money::ZERO },
        list_price: if success {
            quote.list_price
        } else {
            Money::ZERO
        },
        pricing_epoch: Some(quote.snapshot.epoch),
        pricing_snapshot,
        latency_ms: i32::try_from(started.elapsed().as_millis()).unwrap_or(i32::MAX),
        upstream_status,
        error_code: (!success).then_some(codes::UPSTREAM_ERROR),
        delta_micro: delta,
        event_type,
        pool,
        ..payer.settlement(
            billing_model,
            okapi_ledger::pg::UsageDimensions::new("", "", "/pass/{path}", "/{custom_path}"),
        )
    };
    if success {
        // 落账后的计数（成员 / key 周期消费等）由 `after_persisted` 统一记
        state
            .settle_success(input)
            .await
            .inspect_err(|error| failure.settlement_failed(error))?;
    } else {
        state.settle_write(input).await;
        failure.disarm();
    }
    Ok(())
}

// Axum already percent-decodes the capture. Reject remaining escapes, URL
// delimiters and backslashes so a second URL parser cannot change the route.
fn safe_pass_path(path: &str) -> bool {
    !path
        .bytes()
        .any(|b| b.is_ascii_control() || matches!(b, b'%' | b'\\' | b'?' | b'#'))
        && !path.split('/').any(|segment| matches!(segment, "." | ".."))
}

#[cfg(test)]
mod tests {
    use super::safe_pass_path;
    #[test]
    fn rejects_url_normalization_bypasses() {
        for path in [
            "/v1/chat/../../../admin",
            "/v1/./admin",
            "/v1/%2e%2e/admin",
            "/v1/chat?x",
            "/v1/chat#x",
            "/v1/\\../admin",
        ] {
            assert!(!safe_pass_path(path), "{path}");
        }
        assert!(safe_pass_path("/v1/chat/completions"));
    }
}
