//! 用户门户 API（M2 第一批）：余额 / 用量 / key 分账。
//!
//! 合作商轻量模式（IMPLEMENTATION §6.1 的 key 即子账户）：给每位员工发独立 key，
//! `/api/me/usage` 默认 `scope=key`（员工只看自己这把 key 的用量），
//! `scope=user` 为钱包主体汇总视图。完整 Team 层（独立登录/成员限额）在 M4。
//! 统计查询走 ClickHouse MV；未启用 CH 时 fail-closed 返回 501 stats_disabled。
//!
//! 本文件放 `me`、公告与日志的共用参数；用量 / 流水 / 订单在 billing，兑换在 redeem，
//! 分组自选与返利在 groups，门户 key 在 keys（日志、价目、key 趋势是此前就有的子模块）。

mod key_trends;
mod pricing;
mod usage_logs;
pub use pricing::{public_groups, public_models, public_pricing, public_statistics};
pub use usage_logs::{list as logs, series as logs_series, stat as logs_stat};
mod alerts;
mod billing;
mod checkin;
mod groups;
mod keys;
mod redeem;

pub use self::alerts::{PutAlertsReq, get_alerts, put_alerts};
pub use self::billing::{LedgerQuery, UsageQuery, ledger, orders, usage};
pub use self::checkin::{checkin, checkin_status};
pub(super) use self::groups::ensure_selectable;
pub use self::groups::{aff, groups};
pub use self::keys::{PatchKeyReq, delete_key, keys, patch_key, rotate_key};
pub(super) use self::keys::{
    normalize_ip_allowlist, resolve_allowlist, validate_budget_cap, validate_key_limits,
    validate_rate_caps,
};
pub use self::redeem::{RedeemReq, redeem};

use crate::ch_access::{ch_i64, ch_or_disabled};
use crate::console_auth::authenticate;
use axum::Json;
use axum::extract::State;
use axum::http::HeaderMap;
use okapi_kernel::state::CoreState;
use okapi_kernel::error::AppError;
use serde::Deserialize;
use serde_json::{Value, json};

type KeyProfileRow = (
    String,
    String,
    String,
    Option<i64>,
    i64,
    Option<chrono::DateTime<chrono::Utc>>,
);

type MeProfile = (
    Option<(String, String, Option<i64>, i64)>,
    Option<String>,
    Option<chrono::DateTime<chrono::Utc>>,
);

async fn load_me_profile(
    state: &CoreState,
    key: &okapi_store::AuthedKey,
) -> Result<MeProfile, AppError> {
    let key_row: Option<KeyProfileRow> = if key.key_id > 0 {
        sqlx::query_as(
            "SELECT k.name, k.key_prefix, actor.username, k.quota_micro, k.used_micro, \
                    wallet.balance_expires_at \
             FROM api_keys k \
             JOIN users actor ON actor.id = COALESCE(k.member_user_id, k.user_id) \
             JOIN users wallet ON wallet.id = k.user_id \
             WHERE k.id = $1 AND k.user_id = $2",
        )
        .bind(key.key_id)
        .bind(key.user_id)
        .fetch_optional(&state.pg)
        .await
        .map_err(okapi_store::StoreError::from)?
    } else {
        None
    };
    if let Some((name, prefix, username, quota, used, expires)) = key_row {
        return Ok((Some((name, prefix, quota, used)), Some(username), expires));
    }
    let (username, expires): (Option<String>, Option<chrono::DateTime<chrono::Utc>>) =
        if key.actor_user_id() == key.user_id {
            sqlx::query_as("SELECT username, balance_expires_at FROM users WHERE id = $1")
                .bind(key.user_id)
                .fetch_optional(&state.pg)
                .await
                .map_err(okapi_store::StoreError::from)?
                .map_or((None, None), |(u, e)| (Some(u), e))
        } else {
            sqlx::query_as(
                "SELECT (SELECT username FROM users WHERE id = $1), \
                        (SELECT balance_expires_at FROM users WHERE id = $2)",
            )
            .bind(key.actor_user_id())
            .bind(key.user_id)
            .fetch_one(&state.pg)
            .await
            .map_err(okapi_store::StoreError::from)?
        };
    Ok((None, username, expires))
}

/// GET /api/me：身份、余额与**生效权限点**（热余额为准，快照列对账用）。
///
/// 权限点给前端用来决定"哪些入口该出现"，而不是让用户点进去再吃 403——
/// 一个只读运维角色看到十个改配置的按钮，每个都点不动，是很糟的体验。
/// 语义与后端 `AuthedKey::has_permission` 一致：`["*"]` 表示全权。
pub async fn me(
    State(state): State<CoreState>,
    headers: HeaderMap,
) -> Result<Json<Value>, AppError> {
    let key = authenticate(&state, &headers).await?;
    // 余额、订阅池、Web 会话态、合并后的用户/密钥/余额有效期 PG 点查、金额小数位设置五路并行，
    // 把原先 6-7 拍串行往返压成 1 拍并发，且消除余额有效期的重复 users 表点查。
    let (balance, sub_res, has_web_session, profile_res, raw_decimals) = Box::pin(async {
        tokio::join!(
            state.ledger.balance(key.user_id),
            state.ledger.sub_balance(key.user_id),
            async {
                super::auth_web::require_session(&state, &headers)
                    .await
                    .is_ok_and(|user_id| user_id == key.actor_user_id())
            },
            load_me_profile(&state, &key),
            state.setting_cached(crate::admin::settings::MONEY_DECIMAL_PLACES_SETTING),
        )
    })
    .await;
    let balance = balance?;
    // 订阅池（§11.28）：热值一次 HMGET；窗口外 / 越界为负对用户都显示 0
    let (sub, sub_until) = sub_res?;
    let sub_active = sub_until > chrono::Utc::now().timestamp();
    let (key_info, username, balance_expires_at) = profile_res?;
    // super_admin 与"未绑定自定义角色的 admin"都是全权（对齐 new-api 迁移习惯）
    let permissions: Vec<String> = if key.role >= 100 {
        vec!["*".to_owned()]
    } else if key.role >= 10 {
        key.permissions
            .clone()
            .unwrap_or_else(|| vec!["*".to_owned()])
    } else {
        Vec::new()
    };
    let money_decimal_places =
        crate::admin::settings::parse_money_decimal_places(raw_decimals.as_ref().as_ref());
    Ok(Json(json!({
        "user_id": key.actor_user_id(),
        "wallet_user_id": key.user_id,
        "username": username,
        "key_id": key.key_id,
        "key_name": key_info.as_ref().map(|info| &info.0),
        "key_prefix": key_info.as_ref().map(|info| &info.1),
        "has_web_session": has_web_session,
        "group": key.group_code,
        "pool": key.pool_code,
        "key_limits": (key.key_id > 0).then(|| json!({
            "restricted": key.is_restricted(),
            "quota_micro": key_info.as_ref().and_then(|info| info.2),
            "daily_quota_micro": key.daily_quota_micro,
            "monthly_quota_micro": key.monthly_quota_micro,
            "used_micro": key_info.as_ref().map_or(0, |info| info.3),
            "rpm_limit": key.rpm_limit,
            "tpm_limit": key.tpm_limit,
            "rpd_limit": key.rpd_limit,
            "daily_token_limit": key.daily_token_limit,
            "max_concurrency": key.max_concurrency,
            "model_allowlist": key.model_allowlist,
            "ip_allowlist": key.ip_allowlist,
            "expires_at": key.expires_at.map(|t| t.to_rfc3339()),
        })),
        "balance_micro": balance.as_micros(),
        "balance_expires_at": balance_expires_at.map(|t| t.to_rfc3339()),
        // 订阅池剩余（窗口内才有；无订阅 / 窗口外 = 0）与池可用截止 unix 秒（0 = 无）
        "subscription_remaining_micro": if sub_active { sub.as_micros().max(0) } else { 0 },
        "subscription_until_unix": if sub_active { sub_until } else { 0 },
        "role": key.role,
        "permissions": permissions,
        "money_decimal_places": money_decimal_places,
    })))
}

#[derive(Deserialize)]
pub struct LogsQuery {
    #[serde(default = "default_limit")]
    pub limit: i64,
    /// 游标：上一页最后一行的 id；按 (created_at, id) 倒序取它之后的记录。
    #[serde(default)]
    pub before: Option<i64>,
    /// 可选分区剪枝时间戳游标（上一页最后一行的 `created_at`）：与 `before` 同时传入时
    /// 直接生成 `(b.created_at, b.id) < ($before_ts, $before)`，跳过跨月分区子查询。
    #[serde(default)]
    pub before_ts: Option<chrono::DateTime<chrono::Utc>>,
    /// `key`（缺省）| `user`：与 /api/me/usage 同一语义——合作商员工缺省只见自己那把 key。
    #[serde(default)]
    pub scope: Option<String>,
    /// 精确模型名过滤。
    #[serde(default)]
    pub model: Option<String>,
    /// 只看失败（status = 40，不包含已退款记录）。
    #[serde(default)]
    pub errors_only: Option<bool>,
    pub api_key_id: Option<i64>,
    pub request_id: Option<uuid::Uuid>,
    /// 含首尾的日历日期，与门户看板下钻携带的统计时区配套。
    pub start_date: Option<String>,
    pub end_date: Option<String>,
    pub timezone: Option<String>,
}

/// 门户日志列表与汇总的缺省回看天数（含今天）。
const DEFAULT_LOG_DAYS: u32 = 30;

struct LogWindow {
    start: chrono::NaiveDate,
    end: chrono::NaiveDate,
    timezone: String,
}

impl LogsQuery {
    /// 没给日期时缺省近 [`DEFAULT_LOG_DAYS`] 天：账单表按 created_at 分区，无时间界的列表 / 汇总
    /// 要扫用户全部历史分区，成本随终身账单行数线性涨（保留期缺省永久）。按 request_id 点查不加界。
    async fn window(&self, pg: &sqlx::PgPool) -> Result<Option<LogWindow>, AppError> {
        if self.start_date.is_none() && self.end_date.is_none() && self.request_id.is_some() {
            return Ok(None);
        }
        let timezone = self.timezone.as_deref().unwrap_or("UTC");
        if timezone.len() > 128 {
            return Err(AppError::bad_request().with_param("timezone"));
        }
        // PG 校验 IANA 时区并提供当地今天；不依赖 ClickHouse，也不使用浏览器时钟。
        let today = sqlx::query_scalar::<_, chrono::NaiveDate>(
            "SELECT (CURRENT_TIMESTAMP AT TIME ZONE name)::date FROM pg_timezone_names WHERE name = $1",
        )
        .bind(timezone)
        .fetch_optional(pg)
        .await
        .map_err(okapi_store::StoreError::from)?
        .ok_or_else(|| AppError::bad_request().with_param("timezone"))?;
        let (start, end) = super::usage_details::CalendarWindow::bounds(
            today,
            DEFAULT_LOG_DAYS,
            self.start_date.as_deref(),
            self.end_date.as_deref(),
        )?;
        Ok(Some(LogWindow {
            start,
            end,
            timezone: timezone.to_owned(),
        }))
    }
}

fn default_limit() -> i64 {
    50
}

/// GET /api/notices：已发布的站点公告（无鉴权，登录页也要显示），新的在前。
///
/// 存 `settings.site_notices`（一个列表，见 [`crate::notices`]），经 60s 进程缓存读取——
/// 发布后本机立刻可见（写入时按键失效），其余副本一分钟内跟上。只透出已发布的条目和白名单字段。
pub async fn notices(State(state): State<CoreState>) -> Json<Value> {
    let raw = state.setting_cached(crate::notices::SETTING).await;
    Json(json!({ "data": crate::notices::published(raw.as_ref().as_ref()) }))
}
