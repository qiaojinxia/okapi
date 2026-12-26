//! Console 控制面 HTTP 路由注册表（按域分组，与 IMPLEMENTATION §11.6 清单一一对应）。
//!
//! 域划分：供应商接入（渠道/池/出口代理）/ 定价配置 / 用户与权限 / 运维统计 / 用户自助 / 认证。

use crate::{
    activity, admin, analytics, audit, auth_web, channel_balance, channel_oauth, channel_try,
    channel_verify, conversations, dlq, egress, key_copy, logs, manage, margin, monitor, oauth,
    pay, playground, portal, pricing_catalog, profile, ratio_sync, registration, server_tools,
    setup, stats, subscriptions, teams,
};
use axum::Router;
use axum::routing::{delete, get, patch, post};
use okapi_engine::state::AppState;

type ConsoleRouter = Router<AppState>;

/// 聚合全部控制面 API 子路由（中间件、探针与 SPA 回退在 `lib.rs::router` 统一装配）。
pub(crate) fn api_routes() -> ConsoleRouter {
    Router::new()
        .merge(channel_routes())
        .merge(pricing_routes())
        .merge(user_admin_routes())
        .merge(ops_routes())
        .merge(portal_routes())
        .merge(auth_routes())
}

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
            patch(admin::update_channel).delete(admin::delete_channel),
        )
        .route(
            "/admin/channels/{id}/credential",
            post(admin::rotate_channel_credential),
        )
        .route("/admin/channels/{id}/keys", post(admin::add_channel_key))
        .route(
            "/admin/channels/{id}/keys/{key_id}",
            patch(admin::update_channel_key).delete(admin::delete_channel_key),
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
        .route(
            "/admin/channels/simulate-behavior",
            post(admin::simulate_channel_behavior),
        )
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
        // 订阅 OAuth 登录（§11.38）：start 拿授权链接，exchange 贴回 code 建渠道；cookie-auth 用 sessionKey 自动授权
        .route("/admin/channels/oauth/start", post(channel_oauth::start))
        .route(
            "/admin/channels/{id}/keys/{key}/oauth/refresh",
            post(channel_oauth::refresh),
        )
        .route(
            "/admin/channels/oauth/exchange",
            post(channel_oauth::exchange),
        )
        .route(
            "/admin/channels/oauth/cookie-auth",
            post(channel_oauth::cookie_auth),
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
            patch(egress::update_proxy).delete(egress::delete_proxy),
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
            delete(admin::delete_pricing_rule),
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
        .route(
            "/admin/users",
            get(admin::list_users).post(admin::create_user),
        )
        .route("/admin/users/{id}/manage", post(manage::manage_user))
        .route(
            "/admin/users/{id}/password",
            post(admin::reset_user_password),
        )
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
            patch(admin::patch_api_key).delete(admin::delete_api_key),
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
        .route("/api/me/sessions/{sid}", delete(auth_web::revoke_session))
        .route(
            "/api/me/keys/{id}",
            patch(portal::patch_key).delete(portal::delete_key),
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
        .route(
            "/api/teams/{id}/invites",
            get(teams::list_team_invites).post(teams::create_invite),
        )
        .route(
            "/api/teams/{id}/invites/{invite_id}",
            delete(teams::revoke_invite),
        )
        .route("/api/me/team-invites", get(teams::list_my_invites))
        .route(
            "/api/me/team-invites/{invite_id}/accept",
            post(teams::accept_invite),
        )
        .route(
            "/api/me/team-invites/{invite_id}/decline",
            post(teams::decline_invite),
        )
        .route("/api/teams/{id}/keys", post(teams::create_team_key))
        .route("/api/teams/{id}/usage", get(teams::team_usage))
        .route("/pay/callback/epay", get(pay::epay_callback))
        .route("/pay/callback/stripe", post(pay::stripe_webhook))
        .route("/pay/callback/alipay", post(pay::alipay_callback))
        .route("/pay/callback/wechat", post(pay::wechat_callback))
        .route("/api/pricing", get(portal::public_pricing))
        .route("/api/pricing/stats", get(portal::public_statistics))
        .route("/api/pricing/models", get(portal::public_models))
        .route("/api/pricing/groups", get(portal::public_groups))
        .route("/api/notices", get(portal::notices))
        // Playground（§11.39）：同源流式中继到数据面处理器 + 图片同步中继 + 站点预设公开读
        .route("/api/me/playground/chat", post(playground::chat))
        .route(
            "/api/me/playground/images/generations",
            post(playground::images_generations),
        )
        .route(
            "/api/me/playground/images/edits",
            post(playground::images_edits).layer(axum::extract::DefaultBodyLimit::max(
                playground::PLAYGROUND_IMAGE_EDIT_BODY_LIMIT + 1024 * 1024,
            )),
        )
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
        .route("/auth/password/bind", post(auth_web::password_bind))
        .route("/auth/password/change", post(auth_web::password_change))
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
