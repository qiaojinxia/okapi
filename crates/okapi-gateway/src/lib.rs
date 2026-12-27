//! gateway 角色：数据面（鉴权、限流、预扣/结算、SSE 透传）。
//!
//! 共享运行时底座（`AppState`、凭证/账号控制、选路缓存、结算重试、异步媒体执行器）已下沉至
//! `okapi-engine` 并在此原路径再导出；本 crate 只保留数据面 HTTP/WS 协议处理器与路由表。

pub mod audio;
pub mod bootstrap;
pub mod chat;
pub mod custom_pass;
pub mod dashboard;
pub mod embeddings;
pub mod estimate;
pub mod models;
pub mod realtime;
pub(crate) mod reservation;
pub mod routing_prefs;
pub mod token_count;
pub mod unknown_route;

pub use okapi_engine::{
    ARCHIVE_DRAIN_CAP, SETTLE_DRAIN_CAP, account_control, auth, bridge, build_ch_optional,
    channel_balance, channel_permit, channel_probe, channel_test, connect_nats_optional,
    credentials, diagnostics, dialect, flow_control_for_pool, ingress, oauth_cred, openai_dialect,
    refresh_pricebook_if_newer, request_policy, rule_inputs, scheduler, settlement_retry,
    spawn_epoch_poller, spawn_epoch_subscriber, spawn_revision_sync,
    spawn_revision_sync_with_interval, spawn_routing_invalidate_subscriber, spawn_ssrf_policy_sync,
    spawn_state_sync, state, stream_policy, sync_ssrf_policy, user_turns,
};
pub(crate) use okapi_engine::{
    admission, candidates, execution_plan, extensions, failure, key_gate, key_health, server_tools,
    upstream_cost, upstream_failure,
};
pub use okapi_media::{images, videos};

use axum::Router;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::HeaderMap;
use axum::response::Response;
use axum::routing::{get, post};
use okapi_kernel::config::Config;
use okapi_kernel::error::AppError;
use okapi_kernel::shutdown::BoxRun;
use okapi_providers::model_parameters::ParameterProfile;
use state::AppState;
use std::sync::Arc;
use std::time::Duration;
use tower_http::classify::ServerErrorsFailureClass;
use tower_http::trace::TraceLayer;

struct GatewayDataPlane(AppState);

#[async_trait::async_trait]
impl bridge::DataPlaneBridge for GatewayDataPlane {
    async fn chat_completions(&self, headers: HeaderMap, body: Bytes) -> Response {
        chat::chat_completions(State(self.0.clone()), headers, body).await
    }

    async fn responses(&self, headers: HeaderMap, body: Bytes) -> Response {
        chat::responses(State(self.0.clone()), headers, body).await
    }

    async fn messages(&self, headers: HeaderMap, body: Bytes) -> Response {
        chat::messages(State(self.0.clone()), headers, body).await
    }

    async fn images_generations(&self, headers: HeaderMap, body: Bytes) -> Response {
        images::images_bytes(self.0.clone(), headers, body).await
    }

    async fn images_edits(&self, headers: HeaderMap, body: Bytes) -> Response {
        images::edits_bytes(self.0.clone(), headers, body).await
    }

    async fn playground_parameters(
        &self,
        headers: &HeaderMap,
        model: &str,
    ) -> Result<ParameterProfile, AppError> {
        chat::playground_parameters(&self.0, headers, model).await
    }
}

/// 构造指向本 crate 数据面处理器的进程内桥接器（清除内部 `data_plane` 避免 `Arc` 循环引用）。
#[must_use]
pub fn data_plane_bridge(state: &AppState) -> Arc<dyn bridge::DataPlaneBridge> {
    let mut detached = state.clone();
    detached.data_plane = None;
    Arc::new(GatewayDataPlane(detached))
}

fn attach_data_plane(state: AppState) -> AppState {
    let bridge = data_plane_bridge(&state);
    state.with_data_plane(bridge)
}

/// 装配带数据面桥接器的共享状态（bin 启动与集成测试共用）。
pub async fn build_state(
    database_url: &str,
    redis_url: &str,
    node: &str,
    clickhouse_url: Option<&str>,
    nats_url: Option<&str>,
) -> anyhow::Result<AppState> {
    estimate::warm_up();
    Ok(attach_data_plane(
        okapi_engine::build_state(database_url, redis_url, node, clickhouse_url, nats_url).await?,
    ))
}

/// Assemble services around shared connections with the in-process data-plane bridge attached.
pub async fn build_state_with_resources(
    pg: sqlx::PgPool,
    redis: fred::clients::Client,
    node: &str,
    clickhouse_url: Option<&str>,
    nats_url: Option<&str>,
) -> anyhow::Result<AppState> {
    estimate::warm_up();
    Ok(attach_data_plane(
        okapi_engine::build_state_with_resources(pg, redis, node, clickhouse_url, nats_url).await?,
    ))
}

/// 使用已建好的共享客户端装配带数据面桥接器的 [`AppState`]。
pub async fn build_state_with_clients(
    pg: sqlx::PgPool,
    pg_pool_max: u32,
    redis: fred::clients::Client,
    node: &str,
    ch: Option<okapi_store::ChClient>,
    nats: Option<async_nats::Client>,
) -> anyhow::Result<AppState> {
    estimate::warm_up();
    Ok(attach_data_plane(
        okapi_engine::build_state_with_clients(pg, pg_pool_max, redis, node, ch, nats).await?,
    ))
}

pub async fn run(cfg: Config) -> anyhow::Result<()> {
    let state = build_state(
        &cfg.database_url,
        &cfg.redis_url,
        &cfg.node,
        cfg.clickhouse_url.as_deref(),
        cfg.nats_url.as_deref(),
    )
    .await?;
    run_with_state(cfg, state, true, okapi_kernel::shutdown::stop_on_signal()).await
}

/// Run the gateway HTTP server on an already-assembled `AppState` (shared in `okapi all`).
#[inline(never)]
pub fn run_with_state(
    cfg: Config,
    state: AppState,
    spawn_sync: bool,
    stop: okapi_kernel::shutdown::Stop,
) -> BoxRun<'static, ()> {
    Box::pin(serve(cfg, state, spawn_sync, stop))
}

async fn serve(
    cfg: Config,
    state: AppState,
    spawn_sync: bool,
    stop: okapi_kernel::shutdown::Stop,
) -> anyhow::Result<()> {
    // §6.5 生产护栏：release 构建启用单用户模式须显式二次确认
    if cfg.single_user_mode
        && !cfg!(debug_assertions)
        && okapi_store::env_config::flag("OKAPI_SINGLE_USER_CONFIRM") != Some(true)
    {
        anyhow::bail!(
            "single_user_mode 在 release 构建需同时设 OKAPI_SINGLE_USER_CONFIRM=true（root key 会进日志，误开公网代价高）"
        );
    }
    if cfg.single_user_mode {
        bootstrap::ensure_single_user(&state).await?;
    }
    if spawn_sync {
        spawn_state_sync(&state);
        state.spawn_metrics_publisher("gateway");
    }

    let sched = state.sched.clone();
    let settlements = state.settlements.clone();
    let settle_batcher = Arc::clone(&state.flow.settle_batcher);
    let archive_batcher = Arc::clone(&state.flow.archive_batcher);
    let app = router(state);
    let listener = tokio::net::TcpListener::bind(cfg.bind).await?;
    tracing::info!(bind = %cfg.bind, "okapi gateway 启动");
    // Realtime 会话在升级后脱离了 HTTP 排水：停机信号一到即先触发 `settlements.drain()`，
    // 让升级连接与后台 sync 协程与长 SSE 并发收尾，而非等全部 SSE 结束才通知它们。
    let drain_on_stop = {
        let settlements = settlements.clone();
        async move {
            stop.await;
            settlements.drain();
        }
    };
    // with_connect_info：直连（无 CDN 头）时 key 级 IP 白名单与 client_ip 列都要用到对端地址
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(drain_on_stop)
    .await?;
    // 连接排完 ≠ 账已落：流式/非流式 chat 的结算在响应之后的后台任务里，
    // 这里等它们归零再退出，否则最后一批请求只剩 Redis 预扣、要靠对账才能收口
    settlements.drain();
    settlements.wait_idle(SETTLE_DRAIN_CAP).await;
    settle_batcher.drain(SETTLE_DRAIN_CAP).await;
    // 在途流式结算结束后再冲刷对话存档微批（独立短超时，不拖住财务结算）
    archive_batcher.drain(ARCHIVE_DRAIN_CAP).await;
    sched.flush_soft_stats().await;
    tracing::info!("okapi gateway 已下线");
    Ok(())
}

async fn metrics_endpoint(State(state): State<AppState>, headers: HeaderMap) -> Response {
    state.metrics_response("gateway", &headers)
}

async fn observe_gateway_http(
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    okapi_kernel::metrics::observe_http("gateway", req, next).await
}

fn log_response_failure(class: &ServerErrorsFailureClass, latency: Duration) {
    // 503 有独立的过载/渠道信号，逐请求 ERROR 会在过载时放大日志压力。
    if matches!(class, ServerErrorsFailureClass::StatusCode(s)
        if *s == axum::http::StatusCode::SERVICE_UNAVAILABLE)
    {
        return;
    }
    tracing::error!(classification = %class, latency = ?latency, "response failed");
}

/// 组装路由（集成测试直接复用）。
fn scope_for_path(path: &str) -> Option<&'static str> {
    if matches!(path, "/v1/models" | "/v1beta/models") {
        return Some("models");
    }
    if path.starts_with("/v1/chat/")
        || path == "/v1/messages"
        || path.starts_with("/v1/messages/")
        || path == "/v1/responses"
        || path.starts_with("/v1/responses/")
        || path.starts_with("/v1beta/models/")
        || path == "/v1/realtime"
    {
        return Some("chat");
    }
    if path == "/v1/embeddings" || path == "/v1/rerank" {
        return Some("embeddings");
    }
    if path.starts_with("/v1/images/") || path.starts_with("/images/") {
        return Some("images");
    }
    if path.starts_with("/v1/audio/") {
        return Some("audio");
    }
    if path == "/v1/videos" || path.starts_with("/v1/videos/") {
        return Some("videos");
    }
    if path.starts_with("/v1/dashboard/billing/") {
        return Some("billing");
    }
    if path.starts_with("/pass/") {
        return Some("pass");
    }
    None
}

/// 提取 OpenAI 浏览器 WebSocket 子协议凭证 `openai-insecure-api-key.<key>`。
pub(crate) fn ws_subprotocol_token(headers: &axum::http::HeaderMap) -> Option<&str> {
    headers
        .get("sec-websocket-protocol")
        .and_then(|v| v.to_str().ok())?
        .split(',')
        .map(str::trim)
        .find_map(|p| p.strip_prefix("openai-insecure-api-key."))
        .map(str::trim)
        .filter(|t| !t.is_empty())
}

/// 缺少 `Authorization` 头时，将 OpenAI WS 子协议凭证写入克隆/可变 `HeaderMap`（保留 `x-okapi-peer-ip` 等来源头）。
pub(crate) fn inject_ws_subprotocol_auth(headers: &mut axum::http::HeaderMap) -> bool {
    if headers.contains_key(axum::http::header::AUTHORIZATION) {
        return false;
    }
    let Some(token) = ws_subprotocol_token(headers) else {
        return false;
    };
    let Ok(value) = axum::http::HeaderValue::from_str(&format!("Bearer {token}")) else {
        return false;
    };
    headers.insert(axum::http::header::AUTHORIZATION, value);
    true
}

/// 从 Gemini `/v1beta/*` 查询串提取 `?key=`（仅当请求未携带 `Authorization` 与 `x-goog-api-key` 时生效，
/// 与 `chat::gemini_generate` / `models::gemini_models` 的回退口径严格一致）。
pub(crate) fn gemini_query_token(
    headers: &axum::http::HeaderMap,
    uri: &axum::http::Uri,
) -> Option<String> {
    if headers.contains_key(axum::http::header::AUTHORIZATION)
        || headers.contains_key("x-goog-api-key")
    {
        return None;
    }
    let query = okapi_kernel::extract::query_from_uri::<chat::GeminiQuery>(uri).ok()?;
    let raw = query.key?;
    if axum::http::HeaderValue::from_str(&raw).is_err() {
        return None;
    }
    let token = raw.trim();
    (!token.is_empty()).then(|| token.to_owned())
}

/// 按各入口实际鉴权优先级提取待校验 token（请求头 / WS 子协议 / Gemini `?key=`）；
/// 缺凭证返回 `None`，不触发非法 key 计数，并确保中间件与下游处理器解析同一把凭证。
fn token_for_scope(request: &axum::extract::Request) -> Option<String> {
    let headers = request.headers();
    let path = request.uri().path();
    // WS 升级端点（仅 GET）无 Authorization 时优先采纳 `openai-insecure-api-key.<key>`，
    // 避免 POST /v1/responses 带伪造子协议头 + 合法 x-api-key 绕过 scope 闸门。
    if *request.method() == axum::http::Method::GET
        && matches!(path, "/v1/realtime" | "/v1/responses")
        && !headers.contains_key(axum::http::header::AUTHORIZATION)
        && let Some(token) = ws_subprotocol_token(headers)
        && axum::http::HeaderValue::from_str(&format!("Bearer {token}")).is_ok()
    {
        return Some(token.to_owned());
    }
    if let Some(token) = okapi_kernel::auth::extract_token(headers) {
        return Some(token.to_owned());
    }
    if path.starts_with("/v1beta/") {
        return gemini_query_token(headers, request.uri());
    }
    None
}

/// 数据面鉴权与作用域前置闸门：在 Axum 提取 `body: Bytes`（32/128 MiB）之前执行过载检查、
/// 凭证鉴权、能力作用域与 IP 白名单校验，避免匿名或非法凭证请求在 401/403 之前消耗大内存缓冲；
/// 同时将已鉴权结果与 `required` 挂入任务局部槽，下游 `authenticate_data_plane` 直接复用结果（零额外 IO）。
async fn enforce_key_scope(
    State(state): State<AppState>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let Some(required) = scope_for_path(request.uri().path()) else {
        return next.run(request).await;
    };
    let token = token_for_scope(&request);
    match admit_scoped(&state, request.headers(), token, required).await {
        Ok((token, key)) => {
            okapi_kernel::auth::scope_data_plane_auth(token, required, key, next.run(request)).await
        }
        // 闸门在各协议处理器之前就回错误，错误壳仍要按入口协议给（Claude / Gemini 客户端只认自己的形状）
        Err(err) => protocol_error(
            request.uri().path(),
            err,
            Some(okapi_kernel::clients::new_request_id()),
        ),
    }
}

/// 闸门的判定部分：过载 → 凭证 → 作用域 → IP 白名单。
async fn admit_scoped(
    state: &AppState,
    headers: &HeaderMap,
    token: Option<String>,
    required: &'static str,
) -> Result<(String, Arc<okapi_store::AuthedKey>), AppError> {
    state.check_settle_backlog()?;
    let Some(token) = token else {
        return Err(okapi_kernel::auth::reject_invalid_key(state, headers).await);
    };
    let key = okapi_kernel::auth::authenticate_token(state, headers, &token).await?;
    if !key.allows_scope(required) {
        return Err(AppError::new(
            axum::http::StatusCode::FORBIDDEN,
            okapi_api::codes::PERMISSION_DENIED,
        )
        .with_param(format!("scope:{required}")));
    }
    if key
        .ip_allowlist
        .as_deref()
        .is_some_and(|list| !list.is_empty())
    {
        let ip = okapi_kernel::clients::client_ip(headers);
        if !key.allows_ip(ip) {
            return Err(AppError::new(
                axum::http::StatusCode::FORBIDDEN,
                okapi_api::codes::IP_NOT_ALLOWED,
            )
            .with_param(ip.map(|i| i.to_string()).unwrap_or_default()));
        }
    }
    Ok((token, key))
}

/// 按入口路径给对应协议的错误壳：`/v1/messages*` 是 Anthropic 壳，`/v1beta/*` 是 google.rpc.Status，
/// 其余是 OpenAI 壳。
pub(crate) fn protocol_error(
    path: &str,
    error: AppError,
    request_id: Option<uuid::Uuid>,
) -> Response {
    if path == "/v1/messages" || path.starts_with("/v1/messages/") {
        error.into_anthropic_response_with(request_id)
    } else if path.starts_with("/v1beta/") {
        error.into_gemini_response_with(request_id)
    } else {
        error.into_response_with(request_id)
    }
}

/// 请求体上限 32MB（网关不解压请求体，即为有效字节上限；防超大体/zip bomb，§3.7-8）。
// Keep the route table and middleware ordering together for review.
#[allow(clippy::too_many_lines)]
pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/v1/chat/completions", post(chat::chat_completions))
        .route(
            "/v1/messages/count_tokens",
            post(chat::messages_count_tokens),
        )
        .route("/v1/messages", post(chat::messages))
        .route(
            "/v1/responses",
            post(chat::responses).get(chat::websocket::upgrade),
        )
        .route("/v1/responses/compact", post(chat::responses_compact))
        .route(
            "/v1/responses/input_tokens",
            post(token_count::responses_input_tokens),
        )
        // Gemini 原生入口：`{model_action}` = `gemini-2.5-pro:generateContent`（冒号在段内）
        .route("/v1beta/models/{model_action}", post(chat::gemini_generate))
        .route("/v1beta/models", get(models::list_models_gemini))
        .route("/v1/embeddings", post(embeddings::embeddings))
        .route("/v1/images/generations", post(images::images))
        .route(
            "/v1/images/batches",
            get(images::batches::list)
                .post(images::batches::create)
                .layer(axum::extract::DefaultBodyLimit::max(128 * 1024 * 1024)),
        )
        .route("/v1/images/batches/models", get(images::batches::models))
        .route(
            "/v1/images/batches/{batch_id}",
            get(images::batches::get).delete(images::batches::delete),
        )
        .route(
            "/v1/images/batches/{batch_id}/cancel",
            post(images::batches::cancel),
        )
        .route(
            "/v1/images/batches/{batch_id}/items",
            get(images::batches::items),
        )
        .route(
            "/v1/images/batches/{batch_id}/download",
            get(images::batches::download),
        )
        .route(
            "/v1/images/batches/{batch_id}/content/{slot}",
            get(images::batches::content),
        )
        .route("/v1/images/edits", post(images::edits))
        .route(
            "/v1/images/generations/async",
            post(images::tasks::generations),
        )
        .route("/v1/images/edits/async", post(images::tasks::edits))
        .route("/v1/images/tasks/{task_id}", get(images::tasks::get))
        .route(
            "/v1/images/tasks/{task_id}/cancel",
            post(images::tasks::cancel),
        )
        .route(
            "/v1/images/tasks/{task_id}/content/{index}",
            get(images::tasks::content),
        )
        .route(
            "/images/generations/async",
            post(images::tasks::generations),
        )
        .route("/images/edits/async", post(images::tasks::edits))
        .route("/images/tasks/{task_id}", get(images::tasks::get))
        .route("/v1/rerank", post(embeddings::rerank))
        .route("/v1/realtime", get(realtime::realtime))
        .route("/v1/videos", post(videos::create))
        .route("/v1/videos/{task_id}", get(videos::get_task))
        .route("/v1/videos/{task_id}/content", get(videos::get_content))
        .route("/v1/audio/speech", post(audio::speech))
        .route("/v1/audio/transcriptions", post(audio::transcriptions))
        .route("/v1/audio/translations", post(audio::translations))
        .route(
            "/v1/dashboard/billing/subscription",
            get(dashboard::subscription),
        )
        .route("/v1/dashboard/billing/usage", get(dashboard::usage))
        .route(
            "/pass/{channel_id}/{*path}",
            axum::routing::any(custom_pass::custom_pass),
        )
        .route("/v1/models", get(models::list_models))
        .route("/healthz", get(okapi_kernel::build_info::healthz))
        .route("/metrics", get(metrics_endpoint))
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            enforce_key_scope,
        ))
        .route_layer(axum::middleware::from_fn(observe_gateway_http))
        // 未知路径不经 route_layer（指标不按任意路径打标签），但其余 layer 照常套上。
        .fallback(unknown_route::handler)
        .layer(axum::extract::DefaultBodyLimit::max(32 * 1024 * 1024))
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            request_policy::scope,
        ))
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            okapi_engine::channel_test::accept_internal_pin,
        ))
        .layer(axum::middleware::from_fn(diagnostics::scope))
        .layer(axum::middleware::from_fn(
            okapi_kernel::security_headers::apply,
        ))
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            rule_inputs::track_in_flight,
        ))
        .layer(axum::middleware::from_fn(
            okapi_kernel::clients::stamp_peer_ip,
        ))
        .layer(
            TraceLayer::new_for_http()
                .make_span_with(okapi_kernel::clients::request_span)
                .on_failure(
                    |class: ServerErrorsFailureClass, latency: Duration, _span: &tracing::Span| {
                        log_response_failure(&class, latency);
                    },
                ),
        )
        .layer(axum::middleware::from_fn(
            okapi_kernel::trace_context::propagate,
        ))
        .with_state(state)
}

#[cfg(test)]
mod scope_token_tests {
    use super::*;
    use axum::body::Body;
    use axum::extract::Request;

    fn req(uri: &str, headers: &[(&str, &str)]) -> Request {
        let mut builder = Request::builder().uri(uri);
        for &(k, v) in headers {
            builder = builder.header(k, v);
        }
        builder.body(Body::empty()).expect("valid test request")
    }

    #[test]
    fn ws_subprotocol_token_is_extracted_for_scope_and_beats_x_api_key_without_authorization() {
        for path in ["/v1/realtime?model=gpt-realtime", "/v1/responses"] {
            assert_eq!(
                token_for_scope(&req(
                    path,
                    &[(
                        "sec-websocket-protocol",
                        "realtime, openai-insecure-api-key.sk-ws-1"
                    )],
                ))
                .as_deref(),
                Some("sk-ws-1"),
            );
            // 同时带 x-api-key 且无 Authorization 时，WS handler 会把子协议写入 Authorization，
            // scope 中间件必须取同一把子协议凭证，禁止借 x-api-key 绕过 scope。
            assert_eq!(
                token_for_scope(&req(
                    path,
                    &[
                        ("x-api-key", "sk-header"),
                        ("sec-websocket-protocol", "openai-insecure-api-key.sk-ws-2"),
                    ],
                ))
                .as_deref(),
                Some("sk-ws-2"),
            );
            // 显式带 Authorization 时以 Authorization 为准，忽略子协议。
            assert_eq!(
                token_for_scope(&req(
                    path,
                    &[
                        ("authorization", "Bearer sk-bearer"),
                        ("sec-websocket-protocol", "openai-insecure-api-key.sk-ws-3"),
                    ],
                ))
                .as_deref(),
                Some("sk-bearer"),
            );
        }
        // 非 WS 路径不采纳子协议凭证。
        assert_eq!(
            token_for_scope(&req(
                "/v1/chat/completions",
                &[("sec-websocket-protocol", "openai-insecure-api-key.sk-ws-4")],
            )),
            None,
        );
    }

    #[test]
    fn inject_ws_subprotocol_auth_preserves_peer_ip_and_forwarded_headers() {
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(
            okapi_kernel::clients::PEER_IP_HEADER,
            axum::http::HeaderValue::from_static("203.0.113.9"),
        );
        headers.insert(
            "sec-websocket-protocol",
            axum::http::HeaderValue::from_static("realtime, openai-insecure-api-key.sk-rt"),
        );
        assert!(inject_ws_subprotocol_auth(&mut headers));
        assert_eq!(
            headers
                .get(axum::http::header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok()),
            Some("Bearer sk-rt"),
        );
        assert_eq!(
            headers
                .get(okapi_kernel::clients::PEER_IP_HEADER)
                .and_then(|v| v.to_str().ok()),
            Some("203.0.113.9"),
        );
    }

    #[test]
    fn gemini_query_token_respects_existing_authorization_and_goog_headers() {
        assert_eq!(
            token_for_scope(&req(
                "/v1beta/models/gemini-2.5-pro:generateContent?key=sk-gem",
                &[],
            ))
            .as_deref(),
            Some("sk-gem"),
        );
        // 携带非 Bearer Authorization 或空 x-goog-api-key 时，handler 不读取 ?key=，中间件亦不得回退读取。
        assert_eq!(
            token_for_scope(&req(
                "/v1beta/models/gemini-2.5-pro:generateContent?key=sk-gem",
                &[("authorization", "Basic abc")],
            )),
            None,
        );
        assert_eq!(
            token_for_scope(&req("/v1beta/models?key=sk-gem", &[("x-goog-api-key", "")])),
            None,
        );
        assert_eq!(
            token_for_scope(&req(
                "/v1beta/models/gemini-2.5-pro:generateContent?key=sk-bad%0A",
                &[],
            )),
            None,
        );
        assert_eq!(
            token_for_scope(&req(
                "/v1beta/models/gemini-2.5-pro:generateContent?key=sk%0Abad",
                &[],
            )),
            None,
        );
    }
}
