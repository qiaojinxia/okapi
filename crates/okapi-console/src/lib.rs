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
pub mod channel_try;
pub mod channel_verify;
mod cloud_probe;
mod console_auth;
pub mod conversations;
mod core_source;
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
mod monitor;
mod notices;
pub mod oauth;
mod observation_sources;
mod outbound_body;
mod output_rate;
pub mod pay;
mod performance_source;
pub mod playground;
pub mod portal;
mod pricing_catalog;
mod profile;
pub mod query;
pub mod ratio_sync;
pub mod registration;
mod server_tools;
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
use axum::http::{Method, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use okapi_engine::state::AppState;
use okapi_kernel::config::Config;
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
    let state = okapi_engine::build_state(
        &cfg.database_url,
        &cfg.redis_url,
        &cfg.node,
        cfg.clickhouse_url.as_deref(),
        cfg.nats_url.as_deref(),
    )
    .await?;
    run_with_state(cfg, state, true, okapi_kernel::shutdown::signal()).await
}

/// Run the console HTTP/MCP server on an already-assembled `AppState` (shared in `okapi all`).
pub async fn run_with_state<F>(
    cfg: Config,
    state: AppState,
    spawn_sync: bool,
    stop: F,
) -> anyhow::Result<()>
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    // console 也是多副本，各有各的缓存：管理员在 A 上改的配置，B 也得立刻弃用旧值，
    // 否则同一个后台在两个副本上会给出不一样的答案。定价与路由两条广播都要订。
    if spawn_sync {
        okapi_engine::spawn_state_sync(&state);
        state.spawn_metrics_publisher("console");
    }
    let settlements = state.settlements.clone();
    let archive_batcher = std::sync::Arc::clone(&state.flow.archive_batcher);
    let app = router(state);
    let listener = tokio::net::TcpListener::bind(cfg.console_bind).await?;
    tracing::info!(bind = %cfg.console_bind, "okapi console 启动");
    // with_connect_info：关键接口限流在 CDN 头缺省时回退直连 socket IP
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(stop)
    .await?;
    // 同 gateway：Playground 中继与渠道试用经 DataPlaneBridge 走数据面，结算在响应之后的后台任务里，
    // 连接排完不等于账已落，等它们归零再退出，免得滚动发布时留下只剩 Redis 预扣的请求
    settlements.drain();
    settlements.wait_idle(okapi_engine::SETTLE_DRAIN_CAP).await;
    archive_batcher.drain(okapi_engine::ARCHIVE_DRAIN_CAP).await;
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

/// 组装路由（集成测试直接复用）。按域拆分子路由，与 IMPLEMENTATION §11.6
/// 的接口面清单一一对应：供应商接入 / 定价配置 / 用户与权限 / 运维统计 / 用户自助 / 认证。
pub fn router(state: AppState) -> Router {
    Router::new()
        .merge(channel_routes())
        .merge(pricing_routes())
        .merge(user_admin_routes())
        .merge(ops_routes())
        .merge(portal_routes())
        .merge(auth_routes())
        .route("/mcp", post(mcp::endpoint))
        .route("/healthz", get(|| async { "ok" }))
        .route("/metrics", get(metrics_endpoint))
        .route_layer(axum::middleware::from_fn(observe_console_http))
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            admin::authenticate_first,
        ))
        .route_layer(axum::middleware::from_fn(console_auth::csrf_guard))
        // 只套在上面这些 API 路由上（route_layer 在路由匹配之后运行，拿得到路由模板）
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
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
        .layer(TraceLayer::new_for_http().make_span_with(okapi_kernel::clients::request_span))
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
        && let Some(html) = spa_index_bytes().await
    {
        return (
            [
                (header::CONTENT_TYPE, "text/html; charset=utf-8"),
                (header::CACHE_CONTROL, spa_cache_control("index.html")),
            ],
            html,
        )
            .into_response();
    }
    next.run(req).await
}

/// 前端产物的缓存策略：Vite 把 `assets/` 下文件名带内容哈希，可永久缓存；index.html 等入口
/// 每次回源校验，否则发布后浏览器会拿旧 shell 去引用已不存在的旧资源。
fn spa_cache_control(name: &str) -> &'static str {
    if name.starts_with("assets/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    }
}

/// 导航兜底用的 index.html，与 `spa_router` 取同一份产物。
#[cfg(not(feature = "embed-web"))]
async fn spa_index_bytes() -> Option<Vec<u8>> {
    let dir = std::env::var("OKAPI_WEB_DIR").unwrap_or_else(|_| "frontend/dist".to_owned());
    tokio::fs::read(format!("{dir}/index.html")).await.ok()
}

#[cfg(feature = "embed-web")]
async fn spa_index_bytes() -> Option<Vec<u8>> {
    WebAssets::get("index.html").map(|file| file.data.to_vec())
}

type ConsoleRouter = Router<AppState>;

/// 供应商接入面（渠道）：CRUD + 凭证轮换 + 状态机 + 可见组 + 批量/复制 + 测活 + 模型发现。
fn channel_routes() -> ConsoleRouter {
    Router::new()
        .route(
            "/admin/channels",
            post(admin::create_channel).get(admin::list_channels),
        )
        .route("/admin/channels/providers", get(admin::channel_providers))
        .route("/admin/channels/{id}/usage", get(admin::channel_usage))
        .route(
            "/admin/channels/{id}",
            axum::routing::patch(admin::update_channel).delete(admin::delete_channel),
        )
        .route(
            "/admin/channels/{id}/credential",
            post(admin::rotate_channel_credential),
        )
        .route("/admin/channels/{id}/keys", post(admin::add_channel_key))
        .route(
            "/admin/channels/{id}/keys/{key_id}",
            axum::routing::patch(admin::update_channel_key).delete(admin::delete_channel_key),
        )
        .route(
            "/admin/channels/{id}/status",
            post(admin::set_channel_status),
        )
        .route("/admin/channels/{id}/pin", post(admin::set_channel_pinned))
        .route("/admin/channels/{id}/pools", post(admin::set_channel_pools))
        .route(
            "/admin/pools",
            get(manage::list_pools).post(admin::upsert_pool),
        )
        .route(
            "/admin/pools/{code}",
            get(manage::pool_detail).delete(manage::delete_pool),
        )
        .route(
            "/admin/pools/{code}/simulate",
            post(admin::simulate_pool_policy),
        )
        .route("/admin/channels/batch", post(manage::batch_channels))
        // 新建渠道时的上游模型发现：渠道还没落库，用表单里的地址 / 凭证
        .route(
            "/admin/channels/fetch-models",
            post(admin::fetch_draft_models),
        )
        .route(
            "/admin/channels/{id}/duplicate",
            post(manage::duplicate_channel),
        )
        .route("/admin/channels/{id}/test", post(admin::test_channel))
        .route("/admin/channels/{id}/try", post(channel_try::try_channel))
        .route(
            "/admin/channels/{id}/verify",
            post(channel_verify::verify_channel),
        )
        .route(
            "/admin/channels/verify/bank",
            get(channel_verify::verify_bank_status),
        )
        .route(
            "/admin/channels/verify/bank/refresh",
            post(channel_verify::refresh_verify_bank),
        )
        .route(
            "/admin/channels/{id}/fetch-models",
            get(admin::fetch_channel_models),
        )
        .route(
            "/admin/channels/{id}/balance",
            get(channel_balance::fetch_channel_balance),
        )
        // 订阅 OAuth 登录（§11.38）：start 拿授权链接，exchange 贴回 code 建渠道
        .route("/admin/channels/oauth/start", post(channel_oauth::start))
        .route(
            "/admin/channels/{id}/keys/{key}/oauth/refresh",
            post(channel_oauth::refresh),
        )
        .route(
            "/admin/channels/oauth/exchange",
            post(channel_oauth::exchange),
        )
        .route("/admin/diagnose/route", get(manage::diagnose_route))
        .merge(egress_routes())
}

/// 出口代理（§11.41）：代理 / 代理组 / 全局默认出口 / 渠道出口绑定。
fn egress_routes() -> ConsoleRouter {
    Router::new()
        .route(
            "/admin/proxies",
            get(egress::list_proxies).post(egress::create_proxy),
        )
        .route("/admin/proxies/test", post(egress::test_proxy_url))
        .route("/admin/proxies/traffic", get(egress::proxy_traffic))
        .route("/admin/proxies/import", post(egress::import_proxies))
        .route(
            "/admin/proxies/{id}",
            axum::routing::patch(egress::update_proxy).delete(egress::delete_proxy),
        )
        .route("/admin/proxies/{id}/test", post(egress::test_proxy))
        .route(
            "/admin/proxy-groups",
            get(egress::list_groups).post(egress::upsert_group),
        )
        .route("/admin/proxy-groups/{code}", delete(egress::delete_group))
        .route(
            "/admin/proxy-groups/{code}/assignments",
            get(egress::group_assignments).post(egress::assign_key),
        )
        .route(
            "/admin/egress/default",
            get(egress::get_default).put(egress::set_default),
        )
        .route(
            "/admin/channels/{id}/egress",
            post(egress::set_channel_egress),
        )
}

/// 模型配置与定价面：模型 / 分组 / 套餐 / 兑换码 / 活动规则 / 发布与导入。
fn pricing_routes() -> ConsoleRouter {
    Router::new()
        .route(
            "/admin/models",
            post(admin::upsert_model).get(manage::list_models),
        )
        .route("/admin/models/{model}", delete(manage::delete_model))
        .route(
            "/admin/model-aliases",
            get(admin::list_model_aliases).post(admin::upsert_model_alias),
        )
        .route(
            "/admin/model-aliases/{id}",
            delete(admin::delete_model_alias),
        )
        .route(
            "/admin/groups",
            post(admin::upsert_group).get(manage::list_groups),
        )
        .route("/admin/groups/{code}", delete(manage::delete_group))
        .route(
            "/admin/plans",
            post(admin::upsert_plan).get(manage::list_plans),
        )
        .route("/admin/plans/{code}", delete(manage::delete_plan))
        .route(
            "/admin/redemptions",
            post(admin::create_redemptions).get(manage::list_redemptions),
        )
        .route(
            "/admin/redemptions/{batch}",
            delete(manage::disable_redemption_batch),
        )
        .route(
            "/admin/pricing/rules",
            post(admin::upsert_pricing_rule).get(admin::list_pricing_rules),
        )
        .route(
            "/admin/pricing/rules/{rule_code}",
            axum::routing::delete(admin::delete_pricing_rule),
        )
        .route(
            "/admin/pricing/rules/{code}/toggle",
            post(manage::toggle_rule),
        )
        .route("/admin/pricing/publish", post(admin::publish_pricing))
        .route("/admin/pricing/epochs", get(admin::list_pricing_epochs))
        .route(
            "/admin/pricing/epochs/{epoch}/rollback",
            post(admin::rollback_pricing_epoch),
        )
        .route("/admin/pricing/diff", get(admin::diff_pricing))
        .route("/admin/pricing/simulate", post(admin::simulate_pricing))
        .route(
            "/admin/pricing/import-newapi",
            post(admin::import_newapi_pricing),
        )
        // 上游倍率在线同步（§11.36）：先看差异，再勾选应用
        .route("/admin/pricing/sync/fetch", post(ratio_sync::fetch))
        .route("/admin/pricing/sync/apply", post(ratio_sync::apply))
        // 内置价目目录的建议价 / 联想（§11.48）：模型表单的输入辅助，只读
        .route(
            "/admin/pricing/catalog/lookup",
            get(pricing_catalog::lookup),
        )
        .route(
            "/admin/pricing/catalog/search",
            get(pricing_catalog::search),
        )
}

/// 用户与令牌管理 + 权限分级（角色 / 权限点清单）。
fn user_admin_routes() -> ConsoleRouter {
    Router::new()
        .route("/admin/users", get(admin::list_users))
        .route("/admin/users/{id}/manage", post(manage::manage_user))
        .route("/admin/users/{id}/groups", post(admin::set_user_groups))
        .route("/admin/users/{id}/credit", post(admin::credit_user))
        .route(
            "/admin/users/{id}/multiplier",
            post(admin::set_user_multiplier),
        )
        .route(
            "/admin/users/{id}/balance-expiry",
            post(admin::set_balance_expiry),
        )
        .route(
            "/admin/users/{id}/subscription",
            get(subscriptions::admin_get)
                .post(subscriptions::admin_grant)
                .delete(subscriptions::admin_cancel),
        )
        .route("/admin/users/{id}/role", post(admin::assign_role))
        .route("/admin/users/{id}/overview", get(admin::user_overview))
        .route("/admin/users/{id}/usage", get(admin::user_usage))
        .route(
            "/admin/users/{id}/pricing",
            get(admin::list_user_pricing).post(admin::upsert_user_pricing),
        )
        .route(
            "/admin/users/{id}/pricing/{model}",
            delete(admin::delete_user_pricing),
        )
        .route("/admin/keys", get(manage::list_keys))
        .route(
            "/admin/keys/{id}",
            axum::routing::patch(admin::patch_api_key).delete(admin::delete_api_key),
        )
        .route(
            "/admin/roles",
            post(admin::create_role).get(admin::list_roles),
        )
        .route("/admin/roles/{code}", delete(manage::delete_role))
        .route("/admin/permissions", get(manage::list_permissions))
}

/// 运维面：系统设置 / 统计（CH 物化视图）/ 账务 / 对账 / 缓存。
fn ops_routes() -> ConsoleRouter {
    Router::new()
        .route(
            "/admin/settings",
            post(admin::set_setting).get(manage::list_settings),
        )
        .route("/admin/settings/{key}", get(admin::get_setting))
        .route("/admin/settings/smtp/test", post(admin::smtp_test))
        .route(
            "/admin/settings/content-filter/test",
            post(admin::test_content_filter),
        )
        .route("/admin/leaderboard", get(admin::leaderboard))
        .route("/admin/stats/overview", get(stats::overview))
        .route("/admin/stats/channels", get(stats::channels))
        .route("/admin/stats/channel-usage", get(stats::channel_usage))
        .route("/admin/stats/models", get(stats::models))
        .route("/admin/stats/margin", get(stats::margin))
        .route("/admin/stats/realtime", get(stats::realtime))
        .route("/admin/stats/errors", get(stats::errors))
        .route("/admin/stats/cashflow", get(stats::cashflow))
        .route("/admin/stats/model-trend", get(stats::model_trend))
        .route("/admin/stats/clients", get(stats::clients))
        .route("/admin/stats/groups", get(stats::groups))
        .route(
            "/admin/stats/channels/{id}/timeline",
            get(stats::channel_timeline),
        )
        // 用量分析（mv_cube_hour）：任意维度过滤下的趋势 / 拆分 / 流向
        .route("/admin/stats/trend", get(analytics::trend))
        .route("/admin/stats/tools", get(server_tools::admin))
        .route("/admin/stats/breakdown", get(analytics::breakdown))
        .route("/admin/stats/flow", get(analytics::flow))
        .route("/admin/stats/inventory", get(analytics::inventory))
        .route("/admin/stats/entity-usage", get(analytics::entity_usage))
        .route("/admin/diagnose", get(stats::diagnose))
        // 运维监控（§11.43）：服务器压力、中间件占用、趋势、告警日志
        .route("/admin/monitor/overview", get(monitor::overview))
        .route("/admin/monitor/metrics", get(monitor::metrics))
        .route("/admin/monitor/metrics/raw", get(monitor::metrics_raw))
        .route("/admin/monitor/history", get(monitor::history))
        .route("/admin/monitor/logs", get(monitor::logs))
        .route("/admin/logs", get(logs::search))
        .route("/admin/logs/stat", get(logs::stat))
        .route(
            "/admin/logs/{request_id}/conversation",
            get(conversations::admin_get),
        )
        .route("/admin/conversations", get(conversations::admin_list))
        .route(
            "/admin/conversations/stats",
            get(conversations::admin_stats),
        )
        .route(
            "/admin/conversations/cleanup",
            post(conversations::admin_cleanup),
        )
        .route(
            "/admin/conversations/{request_id}",
            delete(conversations::admin_delete),
        )
        .route("/admin/billing/refund", post(admin::refund_by_request))
        .route(
            "/admin/billing/record/{request_id}",
            get(admin::billing_record_lookup),
        )
        .route("/admin/reconciliation", get(admin::reconciliation))
        .route(
            "/admin/reconciliation/repair",
            post(admin::repair_reconciliation),
        )
        .route("/admin/dlq", get(dlq::list))
        .route("/admin/dlq/requeue", post(dlq::requeue_handler))
        .route("/admin/dlq/discard", post(dlq::discard_handler))
        // 负毛利熔断（§11.34）：列出 / 解除
        .route("/admin/margin-breaker", get(margin::list))
        .route("/admin/margin-breaker/lift", post(margin::lift))
        .route("/admin/cache/flush", post(admin::cache_flush))
        // 审计读取面：谁在何时改了什么（含登录记录）
        .route("/admin/audit", get(audit::list))
        .route("/admin/audit/actions", get(audit::actions))
        .route("/admin/audit/export", get(audit::export))
}

/// 用户自助面（门户）+ 团队 + 支付回调 + 公开价格。
fn portal_routes() -> ConsoleRouter {
    Router::new()
        .route("/api/me", get(portal::me))
        .route("/api/me/profile", get(profile::get).patch(profile::update))
        .route(
            "/api/me/alerts",
            get(portal::get_alerts).put(portal::put_alerts),
        )
        .route("/api/me/usage", get(portal::usage))
        .route("/api/me/stats/daily", get(stats::my_daily))
        .route("/api/me/stats/tools", get(server_tools::mine))
        .route("/api/me/stats/breakdown", get(stats::my_breakdown))
        .route("/api/me/stats/activity", get(activity::my_activity))
        .route("/api/me/keys", get(portal::keys))
        .route("/api/me/groups", get(portal::groups))
        .route("/api/me/logins", get(audit::my_logins))
        .route(
            "/api/me/sessions",
            get(auth_web::list_sessions).delete(auth_web::revoke_all_sessions),
        )
        .route(
            "/api/me/sessions/{sid}",
            axum::routing::delete(auth_web::revoke_session),
        )
        .route(
            "/api/me/keys/{id}",
            axum::routing::patch(portal::patch_key).delete(portal::delete_key),
        )
        .route("/api/me/keys/{id}/rotate", post(portal::rotate_key))
        .route("/api/me/logs", get(portal::logs))
        .route("/api/me/logs/stat", get(portal::logs_stat))
        .route("/api/me/logs/series", get(portal::logs_series))
        .route(
            "/api/me/logs/{request_id}/conversation",
            get(conversations::portal_get),
        )
        .route("/api/me/conversations", get(conversations::portal_list))
        .route(
            "/api/me/conversations/policy",
            get(conversations::portal_policy),
        )
        .route("/api/me/ledger", get(portal::ledger))
        .route("/api/me/orders", get(portal::orders))
        .route("/api/me/redeem", post(portal::redeem))
        .route(
            "/api/me/checkin",
            get(portal::checkin_status).post(portal::checkin),
        )
        .route("/api/me/aff", get(portal::aff))
        .route("/api/me/topup", post(pay::topup))
        .route("/api/plans", get(subscriptions::list_public))
        .route("/api/me/subscription", get(subscriptions::mine))
        .route(
            "/api/me/subscriptions/checkout",
            post(subscriptions::checkout),
        )
        .route(
            "/api/teams",
            post(teams::create_team).get(teams::list_my_teams),
        )
        .route("/api/teams/{id}/members", post(teams::upsert_member))
        .route("/api/teams/{id}/keys", post(teams::create_team_key))
        .route("/api/teams/{id}/usage", get(teams::team_usage))
        .route("/pay/callback/epay", get(pay::epay_callback))
        .route("/pay/callback/stripe", post(pay::stripe_webhook))
        .route("/api/pricing", get(portal::public_pricing))
        .route("/api/pricing/stats", get(portal::public_statistics))
        .route("/api/pricing/models", get(portal::public_models))
        .route("/api/pricing/groups", get(portal::public_groups))
        .route("/api/notices", get(portal::notices))
        // Playground（§11.39）：同源流式中继到数据面处理器 + 站点预设公开读
        .route("/api/me/playground/chat", post(playground::chat))
        .route("/api/me/playground/parameters", get(playground::parameters))
        .route("/api/playground/presets", get(playground::presets))
}

/// 认证面：注册 / 登录 / 2FA / OAuth + 初始化向导。
fn auth_routes() -> ConsoleRouter {
    Router::new()
        .route("/api/setup/status", get(setup::status))
        .route("/api/registration", get(registration::public_policy))
        .route("/api/setup", post(setup::run))
        .route("/auth/register", post(auth_web::register))
        .route("/auth/email-code", post(auth_web::email_code))
        .route("/auth/password/forgot", post(auth_web::password_forgot))
        .route("/auth/password/reset", post(auth_web::password_reset))
        .route("/auth/login", post(auth_web::login))
        .route("/auth/logout", post(auth_web::logout))
        .route("/auth/totp/enroll", post(auth_web::totp_enroll))
        .route("/auth/totp/confirm", post(auth_web::totp_confirm))
        .route("/auth/totp/disable", post(auth_web::totp_disable))
        .route("/auth/keys", post(auth_web::create_key))
        .route("/auth/session-key", post(auth_web::session_key))
        .route("/auth/keys/{id}/copy", post(key_copy::copy))
        .route("/auth/oauth-providers", get(oauth::list_providers))
        .route("/auth/oauth/{provider}", get(oauth::start))
        .route("/auth/oauth/{provider}/callback", get(oauth::callback))
}

/// 前端 SPA 静态托管：
/// - `embed-web` feature（发布形态）：dist 编译期嵌入二进制（rust-embed）；
/// - 缺省（开发形态）：磁盘目录（OKAPI_WEB_DIR 缺省 ./frontend/dist）。
#[cfg(not(feature = "embed-web"))]
fn spa_router() -> Router<okapi_engine::state::AppState> {
    let dir = std::env::var("OKAPI_WEB_DIR").unwrap_or_else(|_| "frontend/dist".to_owned());
    let index = format!("{dir}/index.html");
    let service = tower_http::services::ServeDir::new(&dir)
        .fallback(tower_http::services::ServeFile::new(index));
    Router::new().fallback_service(service)
}

#[cfg(feature = "embed-web")]
#[derive(rust_embed::Embed)]
#[folder = "$CARGO_MANIFEST_DIR/../../frontend/dist/"]
struct WebAssets;

#[cfg(feature = "embed-web")]
fn spa_router() -> Router<okapi_engine::state::AppState> {
    use axum::http::{HeaderValue, StatusCode, Uri, header};
    use axum::response::IntoResponse;

    async fn serve(uri: Uri) -> axum::response::Response {
        let path = uri.path().trim_start_matches('/');
        let candidate = if path.is_empty() { "index.html" } else { path };
        // 静态资源直出；未命中回退 index.html（SPA 路由）
        let (name, file) = match WebAssets::get(candidate) {
            Some(file) => (candidate, file),
            None => match WebAssets::get("index.html") {
                Some(file) => ("index.html", file),
                None => return StatusCode::NOT_FOUND.into_response(),
            },
        };
        let mime = mime_guess::from_path(name).first_or_octet_stream();
        let mut resp = file.data.into_response();
        if let Ok(value) = HeaderValue::from_str(mime.as_ref()) {
            resp.headers_mut().insert(header::CONTENT_TYPE, value);
        }
        resp.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static(spa_cache_control(name)),
        );
        resp
    }
    Router::new().fallback(serve)
}
