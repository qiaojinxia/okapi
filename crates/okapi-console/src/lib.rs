//! console 角色：控制面（IMPLEMENTATION §2.1）。
//!
//! M2 第一批：管理鉴权（role ≥ admin）、渠道/模型管理、定价 epoch 发布、
//! 用户入账、对账查询；写路径全量审计。细粒度权限点（admin_roles）、
//! 用户门户 API 与 MCP 端点在后续批次接入。

pub mod activity;
pub mod admin;
mod analysis_freshness;
mod analysis_source;
pub mod analytics;
pub mod audit;
mod audit_fallback;
mod audit_snapshots;
pub mod auth_web;
mod cache_usage;
mod ch_access;
pub mod channel_balance;
mod channel_creation;
mod channel_credentials;
pub mod channel_oauth;
mod channel_try;
mod channel_verify;
mod console_auth;
pub mod conversations;
mod core_source;
mod display_names;
pub mod dlq;
pub mod egress;
mod idempotency;
mod identifiers;
mod input_units;
mod key_copy;
mod latency;
pub mod logs;
pub mod manage;
pub mod margin;
pub mod mcp;
mod measurement_coverage;
pub mod model_verify;
mod monitor;
mod notices;
pub mod oauth;
mod observation_sources;
mod outbound_body;
mod output_rate;
pub mod pay;
mod performance_source;
mod pg_timezones;
pub mod playground;
pub mod portal;
pub mod pricing_catalog;
mod profile;
pub mod query;
pub mod ratio_sync;
pub mod registration;
mod routes;
mod server_tools;
mod settings_registry;
pub mod setup;
pub mod stats;
pub(crate) mod stats_cache;
pub mod subscriptions;
pub mod teams;
mod token_details;
mod ttft;
mod ttft_average;
pub(crate) mod usage_details;
mod usage_observations;
mod usage_sources;
mod user_management;

use axum::Router;
use axum::extract::Request;
use axum::http::{Method, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use okapi_engine::state::AppState;
use okapi_kernel::config::Config;
use std::time::Duration;
use tower_http::classify::ServerErrorsFailureClass;
use tower_http::trace::TraceLayer;

/// PATCH 补丁字段的三态解码：字段缺省 = 不改（`None`），显式 `null` = 置空
/// （`Some(None)`），有值 = 赋值（`Some(Some(v))`）。
/// serde 对 `Option<Option<T>>` 默认把 `null` 折叠成 `None`，与"不改"混淆，故需此包装。
//
// 三态语义必须由嵌套 Option 承载：换成单层 Option 会丢掉"未传"与"传 null"的区分，
// 使 PATCH 无法表达"把字段置空"。故此处豁免 option_option。
#[allow(clippy::option_option)]
pub(crate) fn double_option<'de, T, D>(de: D) -> Result<Option<Option<T>>, D::Error>
where
    T: serde::Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    serde::Deserialize::deserialize(de).map(Some)
}

pub async fn run(cfg: Config) -> anyhow::Result<()> {
    let base_bridge = cfg
        .gateway_internal_url
        .as_deref()
        .map(okapi_engine::bridge::HttpDataPlaneBridge::new)
        .transpose()?;
    let state = okapi_engine::build_state(
        &cfg.database_url,
        &cfg.redis_url,
        &cfg.node,
        cfg.clickhouse_url.as_deref(),
        cfg.nats_url.as_deref(),
    )
    .await?;
    let state = if let Some(base_bridge) = base_bridge {
        let bridge = std::sync::Arc::new(base_bridge.with_runtime(&state));
        state.with_data_plane(bridge)
    } else {
        state
    };
    run_with_state(cfg, state, true, okapi_kernel::shutdown::stop_on_signal()).await
}

/// Run the console HTTP/MCP server on an already-assembled `AppState` (shared in `okapi all`).
#[inline(never)]
pub fn run_with_state(
    cfg: Config,
    state: AppState,
    spawn_sync: bool,
    stop: okapi_kernel::shutdown::Stop,
) -> okapi_kernel::shutdown::BoxRun<'static, ()> {
    Box::pin(serve(cfg, state, spawn_sync, stop))
}

async fn serve(
    cfg: Config,
    state: AppState,
    spawn_sync: bool,
    stop: okapi_kernel::shutdown::Stop,
) -> anyhow::Result<()> {
    // console 也是多副本，各有各的缓存：管理员在 A 上改的配置，B 也得立刻弃用旧值，
    // 否则同一个后台在两个副本上会给出不一样的答案。定价与路由两条广播都要订。
    if spawn_sync {
        okapi_engine::spawn_state_sync(&state);
        state.spawn_metrics_publisher("console");
    }
    let sched = state.sched.clone();
    let settlements = state.settlements.clone();
    let settle_batcher = std::sync::Arc::clone(&state.flow.settle_batcher);
    let archive_batcher = std::sync::Arc::clone(&state.flow.archive_batcher);
    let app = router(state);
    let listener = tokio::net::TcpListener::bind(cfg.console_bind).await?;
    tracing::info!(bind = %cfg.console_bind, "okapi console 启动");
    let drain_on_stop = {
        let settlements = settlements.clone();
        async move {
            stop.await;
            settlements.drain();
        }
    };
    // with_connect_info：关键接口限流在 CDN 头缺省时回退直连 socket IP
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(drain_on_stop)
    .await?;
    // 同 gateway：Playground 中继与渠道试用经 DataPlaneBridge 走数据面，结算在响应之后的后台任务里，
    // 连接排完不等于账已落，等它们归零再退出，免得滚动发布时留下只剩 Redis 预扣的请求
    settlements.drain();
    settlements.wait_idle(okapi_engine::SETTLE_DRAIN_CAP).await;
    settle_batcher.drain(okapi_engine::SETTLE_DRAIN_CAP).await;
    archive_batcher.drain(okapi_engine::ARCHIVE_DRAIN_CAP).await;
    sched.flush_soft_stats().await;
    tracing::info!("okapi console 已下线");
    Ok(())
}

async fn metrics_endpoint(
    axum::extract::State(state): axum::extract::State<AppState>,
    headers: axum::http::HeaderMap,
) -> Response {
    state.metrics_response("console", &headers)
}

async fn observe_console_http(req: Request, next: Next) -> Response {
    okapi_kernel::metrics::observe_http("console", req, next).await
}

/// 控制台接口的整体时限（兜底）：任何处理函数都不该让请求无限挂着——PG 慢查询、ClickHouse
/// 排队、下游卡住时，浏览器那头至少在两分钟内拿到明确的超时错误码，而不是一直转圈。
/// 只计到响应头：SSE（渠道验证、日志流）先回响应头再推正文，不受影响；
/// 最长的合法同步调用是上游探测，各自的超时都在 90 秒以内。
const CONSOLE_REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_mins(2);

async fn bound_console_request(req: Request, next: Next) -> Response {
    match tokio::time::timeout(CONSOLE_REQUEST_TIMEOUT, next.run(req)).await {
        Ok(response) => response,
        Err(_) => okapi_kernel::error::AppError::new(
            axum::http::StatusCode::GATEWAY_TIMEOUT,
            okapi_api::codes::REQUEST_TIMEOUT,
        )
        .into_response(),
    }
}

/// 控制台的 501（例如未启用 ClickHouse 时的 `stats_disabled`）属于预期能力边界而非服务端故障，
/// 不记为 ERROR，避免把运维错误日志环缓冲与 Redis 错误队列刷满。
fn log_response_failure(class: &ServerErrorsFailureClass, latency: Duration) {
    if matches!(
        class,
        ServerErrorsFailureClass::StatusCode(status) if *status == StatusCode::NOT_IMPLEMENTED
    ) {
        return;
    }
    tracing::error!(classification = %class, latency = ?latency, "response failed");
}

/// 组装路由（集成测试直接复用）。按域拆分子路由见 [`routes`]，与 IMPLEMENTATION §11.6
/// 的接口面清单一一对应：供应商接入 / 定价配置 / 用户与权限 / 运维统计 / 用户自助 / 认证。
pub fn router(state: AppState) -> Router {
    routes::api_routes()
        .route("/mcp", post(mcp::endpoint))
        .route("/healthz", get(okapi_kernel::build_info::healthz))
        .route("/metrics", get(metrics_endpoint))
        // 在指标层里面：超时的 504 也计进接口耗时与状态码分布
        .route_layer(axum::middleware::from_fn(bound_console_request))
        .route_layer(axum::middleware::from_fn(observe_console_http))
        .route_layer(axum::middleware::from_fn_with_state(
            state.core.clone(),
            admin::authenticate_first,
        ))
        .route_layer(axum::middleware::from_fn(console_auth::csrf_guard))
        // 只套在上面这些 API 路由上（route_layer 在路由匹配之后运行，拿得到路由模板）
        .route_layer(axum::middleware::from_fn_with_state(
            state.core.clone(),
            audit_fallback::layer,
        ))
        .merge(spa_router())
        .layer(axum::middleware::from_fn(spa_navigation))
        // 与 gateway 同一把闸：登录 / 注册 / 兑换的每 IP 限流与审计 IP 都经
        // clients::client_ip，没有对端锚点就无从判断转发头可不可信（§14.2）
        .layer(axum::middleware::from_fn(
            okapi_kernel::clients::stamp_peer_ip,
        ))
        .layer(axum::middleware::from_fn(
            okapi_kernel::security_headers::apply,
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

/// SPA 与管理 API 同挂 `/admin/*`，路径同名时（如 `/admin/channels`）axum 的路由
/// 匹配优先于 fallback——浏览器直接访问或刷新会拿到 API 的 401/405 而不是应用。
///
/// 故对**浏览器顶层导航**（GET + `Accept: text/html`）先返回 index.html 交给前端路由，
/// 而 `fetch`/curl 等（`Accept: */*` 或 `application/json`）完全不受影响，API 语义不变。
/// 豁免必须由服务端处理的浏览器导航：OAuth 起跳/回调、支付回跳，以及探针与 MCP。
async fn spa_navigation(req: Request, next: Next) -> Response {
    const SERVER_HANDLED: [&str; 5] = ["/auth/", "/pay/", "/mcp", "/healthz", "/metrics"];

    let is_navigation = req.method() == Method::GET
        && req
            .headers()
            .get(header::ACCEPT)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|accept| accept.contains("text/html"));
    let path = req.uri().path();
    // 末段带扩展名视为静态资源（浏览器请求资源不会声明 text/html，此处仅兜底手工访问）
    let is_asset = path.rsplit('/').next().is_some_and(|seg| seg.contains('.'));

    if is_navigation
        && !is_asset
        && !SERVER_HANDLED.iter().any(|p| path.starts_with(p))
        && let Some(resp) = spa_index_response(req.headers()).await
    {
        return resp;
    }
    next.run(req).await
}

/// 前端产物的缓存策略：Vite 把 `assets/` 下文件名带内容哈希，可永久缓存；`vendor-icons/` 静态 SVG
/// 设 7 天缓存 + 后台续期；index.html 等入口每次回源校验（配合 ETag 实现 304 零带宽复验）。
fn spa_cache_control(name: &str) -> &'static str {
    if name.starts_with("assets/") {
        "public, max-age=31536000, immutable"
    } else if name.starts_with("vendor-icons/") {
        "public, max-age=604800, stale-while-revalidate=2592000"
    } else {
        "no-cache"
    }
}

/// 编进二进制的前端产物：按相对路径取文件内容。发布构建由主程序注册（`embed-web` 时 rust-embed 在
/// 主程序 crate 里），console 因此不随前端改动重编；没注册就读磁盘目录（开发形态，`OKAPI_WEB_DIR`
/// 缺省 ./frontend/dist）。
pub type WebAssetLookup = fn(&str) -> Option<std::borrow::Cow<'static, [u8]>>;

static WEB_ASSETS: std::sync::OnceLock<WebAssetLookup> = std::sync::OnceLock::new();

/// 注册编进二进制的前端产物；要在 [`router`] 之前调用，只认第一次。
pub fn embed_web_assets(lookup: WebAssetLookup) {
    let _ = WEB_ASSETS.set(lookup);
}

fn web_dir() -> String {
    std::env::var("OKAPI_WEB_DIR").unwrap_or_else(|_| "frontend/dist".to_owned())
}

fn cow_to_bytes(data: std::borrow::Cow<'static, [u8]>) -> bytes::Bytes {
    match data {
        std::borrow::Cow::Borrowed(slice) => bytes::Bytes::from_static(slice),
        std::borrow::Cow::Owned(vec) => bytes::Bytes::from(vec),
    }
}

fn accepts_encoding(headers: &axum::http::HeaderMap, target: &str) -> bool {
    let Some(raw) = headers
        .get(header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    raw.split(',').any(|part| {
        let mut pieces = part.split(';');
        let Some(name) = pieces.next().map(str::trim) else {
            return false;
        };
        if !name.eq_ignore_ascii_case(target) {
            return false;
        }
        // 尊重显式 q=0 拒绝（零浮点纯字符判断）
        !pieces.any(|param| {
            param
                .trim()
                .strip_prefix("q=")
                .or_else(|| param.trim().strip_prefix("Q="))
                .map(str::trim)
                .is_some_and(|q| !q.is_empty() && q.bytes().all(|b| b == b'0' || b == b'.'))
        })
    })
}

fn etag_matches(headers: &axum::http::HeaderMap, etag: &str) -> bool {
    headers
        .get_all(header::IF_NONE_MATCH)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .any(|raw| {
            let trimmed = raw.trim();
            if trimmed == "*" {
                return true;
            }
            trimmed.split(',').any(|candidate| {
                let candidate = candidate.trim();
                let candidate = candidate.strip_prefix("W/").unwrap_or(candidate);
                candidate == etag
            })
        })
}

fn compute_etag_hex(bytes: &[u8]) -> String {
    use sha2::Digest as _;
    let digest = sha2::Sha256::digest(bytes);
    hex::encode(&digest[..8])
}

fn etag_header(value: &str) -> axum::http::HeaderValue {
    axum::http::HeaderValue::from_str(value)
        .unwrap_or_else(|_| axum::http::HeaderValue::from_static("\"0\""))
}

#[derive(Clone)]
struct CachedAssetMeta {
    mime: axum::http::HeaderValue,
    /// RFC 9110 §8.8.3.3：强 ETag 按编码变体区分，避免 `br`/`gzip`/原始字节共享同一强标签。
    etag_raw: (String, axum::http::HeaderValue),
    etag_br: (String, axum::http::HeaderValue),
    etag_gz: (String, axum::http::HeaderValue),
}

fn serve_embedded_asset(
    lookup: WebAssetLookup,
    cache: &std::sync::RwLock<std::collections::HashMap<String, CachedAssetMeta>>,
    headers: &axum::http::HeaderMap,
    name: &str,
    raw: std::borrow::Cow<'static, [u8]>,
) -> Response {
    use axum::http::HeaderValue;

    let meta = {
        let read = cache
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        read.get(name).cloned()
    }
    .unwrap_or_else(|| {
        let is_html = std::path::Path::new(name)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("html"));
        let mime = if is_html {
            HeaderValue::from_static("text/html; charset=utf-8")
        } else {
            let mime_str = mime_guess::from_path(name).first_or_octet_stream();
            HeaderValue::from_str(mime_str.as_ref())
                .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream"))
        };
        let hash = compute_etag_hex(&raw);
        let raw_s = format!("\"{hash}\"");
        let br_s = format!("\"{hash}-br\"");
        let gz_s = format!("\"{hash}-gz\"");
        let built = CachedAssetMeta {
            mime,
            etag_raw: (raw_s.clone(), etag_header(&raw_s)),
            etag_br: (br_s.clone(), etag_header(&br_s)),
            etag_gz: (gz_s.clone(), etag_header(&gz_s)),
        };
        let mut write = cache
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        write.insert(name.to_owned(), built.clone());
        built
    });

    let (selected, encoding, (etag_str, etag_val)) = if accepts_encoding(headers, "br")
        && let Some(br) = lookup(&format!("{name}.br"))
    {
        (br, Some("br"), &meta.etag_br)
    } else if accepts_encoding(headers, "gzip")
        && let Some(gz) = lookup(&format!("{name}.gz"))
    {
        (gz, Some("gzip"), &meta.etag_gz)
    } else {
        (raw, None, &meta.etag_raw)
    };

    if etag_matches(headers, etag_str) {
        let mut resp = StatusCode::NOT_MODIFIED.into_response();
        resp.headers_mut().insert(header::ETAG, etag_val.clone());
        resp.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static(spa_cache_control(name)),
        );
        resp.headers_mut()
            .insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
        if let Some(enc) = encoding {
            resp.headers_mut()
                .insert(header::CONTENT_ENCODING, HeaderValue::from_static(enc));
        }
        return resp;
    }

    let mut resp = cow_to_bytes(selected).into_response();
    resp.headers_mut().insert(header::CONTENT_TYPE, meta.mime);
    resp.headers_mut().insert(header::ETAG, etag_val.clone());
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(spa_cache_control(name)),
    );
    resp.headers_mut()
        .insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    if let Some(enc) = encoding {
        resp.headers_mut()
            .insert(header::CONTENT_ENCODING, HeaderValue::from_static(enc));
    }
    resp
}

static EMBEDDED_INDEX_META: std::sync::LazyLock<
    std::sync::RwLock<std::collections::HashMap<String, CachedAssetMeta>>,
> = std::sync::LazyLock::new(|| std::sync::RwLock::new(std::collections::HashMap::new()));

/// 导航兜底用的 index.html，与 `spa_router` 取同一份产物（嵌入式走零拷贝 + 预压 + ETag/304）。
async fn spa_index_response(headers: &axum::http::HeaderMap) -> Option<Response> {
    if let Some(&lookup) = WEB_ASSETS.get() {
        let raw = lookup("index.html")?;
        return Some(serve_embedded_asset(
            lookup,
            &EMBEDDED_INDEX_META,
            headers,
            "index.html",
            raw,
        ));
    }
    let html = tokio::fs::read(format!("{}/index.html", web_dir()))
        .await
        .ok()?;
    Some(
        (
            [
                (header::CONTENT_TYPE, "text/html; charset=utf-8"),
                (header::CACHE_CONTROL, spa_cache_control("index.html")),
            ],
            html,
        )
            .into_response(),
    )
}

/// 前端 SPA 静态托管：注册了编进二进制的产物就从内存出，否则读磁盘目录（启用预压 `.br`/`.gz`）。
fn spa_router() -> Router<okapi_engine::state::AppState> {
    if let Some(&lookup) = WEB_ASSETS.get() {
        return embedded_router(lookup);
    }
    let dir = web_dir();
    let index = format!("{dir}/index.html");
    let fallback = tower_http::services::ServeFile::new(index)
        .precompressed_br()
        .precompressed_gzip();
    let service = tower_http::services::ServeDir::new(&dir)
        .precompressed_br()
        .precompressed_gzip()
        .fallback(fallback);
    Router::new().fallback_service(service)
}

fn embedded_router<S: Clone + Send + Sync + 'static>(lookup: WebAssetLookup) -> Router<S> {
    use axum::http::{HeaderMap, Uri};
    use std::sync::{Arc, RwLock};

    let meta_cache: Arc<RwLock<std::collections::HashMap<String, CachedAssetMeta>>> =
        Arc::new(RwLock::new(std::collections::HashMap::new()));
    let serve = move |headers: HeaderMap, uri: Uri| {
        let meta_cache = Arc::clone(&meta_cache);
        async move {
            let path = uri.path().trim_start_matches('/');
            let candidate = if path.is_empty() { "index.html" } else { path };
            // 静态资源直出；未命中回退 index.html（SPA 路由）
            let (name, data) = match lookup(candidate) {
                Some(data) => (candidate, data),
                None => match lookup("index.html") {
                    Some(data) => ("index.html", data),
                    None => return StatusCode::NOT_FOUND.into_response(),
                },
            };
            serve_embedded_asset(lookup, &meta_cache, &headers, name, data)
        }
    };
    Router::new().fallback(serve)
}

#[cfg(test)]
mod embedded_assets_tests {
    use axum::body::Body;
    use axum::http::{Request, StatusCode, header};
    use std::borrow::Cow;
    use tower::ServiceExt;

    fn fixture(path: &str) -> Option<Cow<'static, [u8]>> {
        match path {
            "index.html" => Some(Cow::Borrowed(b"<html>shell</html>")),
            "assets/app-1a2b.js" => Some(Cow::Borrowed(b"console.log(1)")),
            _ => None,
        }
    }

    async fn get(path: &str) -> (StatusCode, String, String, Vec<u8>) {
        let response = super::embedded_router::<()>(fixture)
            .oneshot(Request::get(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        let header = |name| {
            response
                .headers()
                .get(name)
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default()
                .to_owned()
        };
        let (content_type, cache) = (header(header::CONTENT_TYPE), header(header::CACHE_CONTROL));
        let status = response.status();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap()
            .to_vec();
        (status, content_type, cache, body)
    }

    #[tokio::test]
    async fn hashed_assets_are_immutable_and_unknown_paths_fall_back_to_the_shell() {
        let (status, content_type, cache, body) = get("/assets/app-1a2b.js").await;
        assert_eq!(status, StatusCode::OK);
        assert!(content_type.contains("javascript"), "{content_type}");
        assert_eq!(cache, "public, max-age=31536000, immutable");
        assert_eq!(body, b"console.log(1)");

        for path in ["/", "/admin/channels"] {
            let (status, content_type, cache, body) = get(path).await;
            assert_eq!(status, StatusCode::OK, "{path}");
            assert!(
                content_type.starts_with("text/html"),
                "{path}: {content_type}"
            );
            assert_eq!(cache, "no-cache", "{path}");
            assert_eq!(body, b"<html>shell</html>", "{path}");
        }
    }
}
