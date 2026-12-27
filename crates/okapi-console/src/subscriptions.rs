//! 订阅套餐端点（IMPLEMENTATION §11.28）：门户套餐页 / 我的订阅 / 购买下单；管理端发放 / 取消。
//!
//! 编排逻辑（PG 权益与事件原子提交 → 第二池可恢复同步）在 `okapi_ledger::subscriptions`，这里只做 HTTP 与
//! 鉴权缓存失效（分组变了就 `auth_flush`，网关 60s 缓存立刻作废）。

use super::admin::{audit, guard};
use crate::console_auth::authenticate;
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use okapi_api::{codes, permissions};
use okapi_kernel::error::AppError;
use okapi_kernel::extract::Path;
use okapi_kernel::extract::{Json as ExtractJson, Query};
use okapi_kernel::state::CoreState;
use okapi_ledger::subscriptions::{self as flow, Receipt};
use okapi_providers::PassUpstream;
use okapi_store::subscriptions::{self as store, SubPlan, Subscription};
use serde::Deserialize;
use serde_json::{Value, json};

/// 售价为 0 的套餐不可自助购买（只能兑换码 / 管理员发放）。
pub const PLAN_NOT_PURCHASABLE: &str = "plan_not_purchasable";
/// 激活期内换套餐（升降级 backlog）；`LedgerError::SubscriptionActive` 映射到它。
pub const SUBSCRIPTION_ACTIVE: &str = "subscription_active";

/// 激活 / 续期（支付回调、兑换码核销、管理员发放共用）+ 鉴权缓存失效。
pub async fn grant(
    state: &CoreState,
    user_id: i64,
    plan: &SubPlan,
    source: &str,
    actor: &str,
) -> Result<Receipt, AppError> {
    let receipt = flow::request(&state.pg, &state.ledger, user_id, plan, source, actor).await?;
    crate::console_auth::invalidate_user_auth(state, user_id).await;
    Ok(receipt)
}

pub async fn receipt_view(state: &CoreState, receipt: &Receipt) -> Result<Value, AppError> {
    let subscription = match &receipt.granted {
        Some(granted) if !receipt.pending => view(state, granted.subscription()).await?,
        Some(granted) => {
            let mut value =
                serde_json::to_value(granted.subscription()).map_err(|_| AppError::internal())?;
            value["remaining_micro"] = Value::Null;
            value["pool_until_unix"] = Value::Null;
            value
        }
        None => Value::Null,
    };
    Ok(json!({"operation_id":receipt.id,"pending":receipt.pending,
        "outcome":receipt.granted.as_ref().map_or("pending",flow::Granted::kind),"subscription":subscription}))
}

/// 结束订阅（3 取消）+ 鉴权缓存失效。
async fn cancel(
    state: &CoreState,
    subscription_id: i64,
    actor: &str,
) -> Result<Option<Subscription>, AppError> {
    let ended = flow::end(&state.pg, &state.ledger, subscription_id, 3, actor).await?;
    if let Some(sub) = ended.as_ref().filter(|s| s.granted_group) {
        crate::console_auth::invalidate_user_auth(state, sub.user_id).await;
    }
    Ok(ended)
}

/// 门户 / 管理端共用的订阅视图：PG 行 + Redis 池实时值（三路独立 IO 并发取回）。
pub async fn view(state: &CoreState, sub: &Subscription) -> Result<Value, AppError> {
    let (pending, remaining, until, weekly_remaining) = if sub.status != 1 {
        (false, Some(0), Some(0), sub.weekly_quota_micro.map(|_| 0))
    } else {
        let pending_fut = async {
            store::has_pending_sync(&state.pg, sub.user_id)
                .await
                .map_err(AppError::from)
        };
        let balance_fut = async { Ok::<_, AppError>(state.ledger.sub_balance(sub.user_id).await) };
        let weekly_fut = async {
            match (sub.weekly_quota_micro, sub.week_window_start) {
                (Some(weekly_cap), Some(week_start)) => {
                    let spent = store::pool_spent_since(&state.pg, sub.user_id, week_start).await?;
                    Ok::<_, AppError>(Some(weekly_cap.saturating_sub(spent).max(0)))
                }
                _ => Ok(None),
            }
        };
        let (pending, balance_res, weekly_remaining) =
            tokio::try_join!(pending_fut, balance_fut, weekly_fut)?;
        let (remaining, until) = if pending {
            (None, None)
        } else {
            let (remaining, until) = balance_res?;
            (Some(remaining.as_micros().max(0)), Some(until))
        };
        (pending, remaining, until, weekly_remaining)
    };
    Ok(json!({
        "id": sub.id,
        "plan_code": sub.plan_code,
        "display_name": sub.display_name,
        "period": sub.period,
        "window_hours": sub.window_hours,
        "status": sub.status,
        "quota_micro": sub.quota_micro,
        // 池允许单笔越界为负；对用户展示钳到 0
        "remaining_micro": remaining,
        "weekly_quota_micro": sub.weekly_quota_micro,
        "weekly_remaining_micro": weekly_remaining,
        "pending": pending,
        "group_code": sub.group_code,
        "granted_group": sub.granted_group,
        "starts_at": sub.starts_at,
        "expires_at": sub.expires_at,
        "window_start": sub.window_start,
        "window_end": sub.window_end,
        "week_window_start": sub.week_window_start,
        "week_window_end": sub.week_window_end,
        // Redis 侧可用截止 unix 秒（0 = 池当前不可用：worker 滚窗前的最多 60s 间隙）
        "pool_until_unix": until,
        "source": sub.source,
    }))
}

fn purchasable(p: &SubPlan) -> bool {
    (1..=okapi_ledger::holds::MAXIMUM_MICROS).contains(&p.price_micro)
        && (1..=okapi_ledger::holds::MAXIMUM_MICROS).contains(&p.quota_micro)
        && store::Period::from_parts(p.period, p.window_hours).is_some()
        && p.weekly_quota_micro
            .is_none_or(|w| (1..=okapi_ledger::holds::MAXIMUM_MICROS).contains(&w) && p.period != 2)
        && store::expiry_after(chrono::Utc::now(), p.duration_days).is_ok()
}

fn plan_view(p: &SubPlan) -> Value {
    json!({
        "plan_code": p.plan_code,
        "display_name": p.display_name,
        "quota_micro": p.quota_micro,
        "weekly_quota_micro": p.weekly_quota_micro,
        "price_micro": p.price_micro,
        "purchasable": purchasable(p),
        "period": p.period,
        "window_hours": p.window_hours,
        "duration_days": p.duration_days,
        "group_code": p.group_code,
        "description": p.description,
        "sort_order": p.sort_order,
    })
}

#[derive(Deserialize, Default)]
pub struct SubscriptionQuery {
    pub pending_before: Option<i64>,
}
async fn current_and_history(
    state: &CoreState,
    user_id: i64,
    before: Option<i64>,
) -> Result<Value, AppError> {
    if before.is_some_and(|n| n <= 0) {
        return Err(
            AppError::new(StatusCode::BAD_REQUEST, codes::BAD_REQUEST).with_param("pending_before")
        );
    }
    let current = match store::active_for_user(&state.pg, user_id).await? {
        Some(sub) => Some(view(state, &sub).await?),
        None => None,
    };
    let history = store::history_for_user(&state.pg, user_id, 20).await?;
    let mut pending = store::list_pending_grants(&state.pg, user_id, before, 21).await?;
    let more = pending.len() > 20;
    pending.truncate(20);
    let next = if more {
        pending.last().map(|row| row.sequence)
    } else {
        None
    };
    let pending:Vec<_>=pending.into_iter().map(|row|json!({"operation_id":row.id,"plan_code":row.plan_snapshot["plan_code"],
        "display_name":row.plan_snapshot["display_name"],"accepted_at":row.created_at,"pending":true,"reason":row.last_error})).collect();
    Ok(
        json!({ "subscription": current, "history": history,"pending_grants":pending,"pending_next_before":next }),
    )
}

// ---- 门户 ----

/// GET /api/plans：启用中的订阅套餐（门户套餐页；需登录以免暴露商业配置）。
pub async fn list_public(
    State(state): State<CoreState>,
    headers: HeaderMap,
) -> Result<Json<Value>, AppError> {
    authenticate(&state, &headers).await?;
    let plans = store::list_sub_plans(&state.pg).await?;
    Ok(Json(
        json!({ "data": plans.iter().map(plan_view).collect::<Vec<_>>() }),
    ))
}

/// GET /api/me/subscription：当前订阅（无则 `subscription: null`）+ 最近历史。
pub async fn mine(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Query(query): Query<SubscriptionQuery>,
) -> Result<Json<Value>, AppError> {
    let key = authenticate(&state, &headers).await?;
    // 团队成员委派 key 与受限个人子 key 只能查看单把密钥视图，不得读取主账户订阅与历史。
    if crate::console_auth::pinned_portal_key_id(&key).is_some() {
        return Err(AppError::new(
            StatusCode::FORBIDDEN,
            codes::PERMISSION_DENIED,
        ));
    }
    Ok(Json(
        current_and_history(&state, key.user_id, query.pending_before).await?,
    ))
}

#[derive(Deserialize)]
pub struct CheckoutReq {
    pub plan_code: String,
    /// wallet | epay | stripe
    pub gateway: String,
}

/// POST /api/me/subscriptions/checkout：建订阅购买单（`epay`/`stripe` 跳外部支付；`wallet` 原子扣余额立即生效）。
///
/// 激活期内买别的套餐直接 409（不让用户付了钱再被拒）；同套餐 = 续期，允许。
pub async fn checkout(
    State(state): State<CoreState>,
    State(pass): State<PassUpstream>,
    headers: HeaderMap,
    ExtractJson(req): ExtractJson<CheckoutReq>,
) -> Result<Json<Value>, AppError> {
    let key = authenticate(&state, &headers).await?;
    // 团队成员委派 key 与受限个人子 key 均不得发起订阅下单（既防止钱包扣款绕过成员/子 key 限额，
    // 也防止外部网关刷单耗尽主账户下单限流），与会话/财务接口保持同一隔离口径。
    if crate::console_auth::pinned_portal_key_id(&key).is_some() {
        return Err(AppError::new(
            StatusCode::FORBIDDEN,
            codes::PERMISSION_DENIED,
        ));
    }
    let plan = store::find_sub_plan(&state.pg, req.plan_code.trim())
        .await?
        .ok_or_else(|| {
            AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND).with_param("plan_code")
        })?;
    if !purchasable(&plan) {
        return Err(AppError::new(StatusCode::BAD_REQUEST, PLAN_NOT_PURCHASABLE));
    }
    let active = store::active_for_user(&state.pg, key.user_id).await?;
    if let Some(active) = &active
        && !active.matches_plan(&plan)
    {
        return Err(
            AppError::new(StatusCode::CONFLICT, SUBSCRIPTION_ACTIVE).with_param(&active.plan_code)
        );
    }
    if let Some(active) = &active {
        store::expiry_after(
            active.expires_at.max(chrono::Utc::now()),
            plan.duration_days,
        )
        .map_err(|_| AppError::new(StatusCode::BAD_REQUEST, PLAN_NOT_PURCHASABLE))?;
    }
    if req.gateway == "wallet" {
        if key.member_user_id.is_some() || key.is_restricted() {
            return Err(AppError::new(
                StatusCode::FORBIDDEN,
                codes::PERMISSION_DENIED,
            ));
        }
        let source = crate::idempotency::source(&headers, "wallet")?
            .unwrap_or_else(|| format!("wallet:{}", uuid::Uuid::new_v4()));
        let purchased = flow::purchase_with_wallet(
            &state.pg,
            &state.ledger,
            key.user_id,
            &plan,
            &source,
            "system:wallet_sub",
        )
        .await?;
        crate::console_auth::invalidate_user_auth(&state, key.user_id).await;
        let mut body = receipt_view(&state, &purchased.receipt).await?;
        body["paid"] = json!(true);
        body["gateway"] = json!("wallet");
        body["price_micro"] = json!(plan.price_micro);
        body["balance_after_micro"] =
            json!(purchased.balance_after.map(okapi_domain::Money::as_micros));
        let actor = format!("user:{}", key.actor_user_id());
        super::audit::record_event(
            &state,
            &actor,
            "subscription.wallet_purchase",
            &plan.plan_code,
            json!({
                "plan_code": plan.plan_code,
                "price_micro": plan.price_micro,
                "operation_id": purchased.receipt.id,
                "pending": purchased.receipt.pending,
            }),
            Some(key.key_id),
        )
        .await;
        return Ok(Json(body));
    }
    let order = super::pay::place_order(
        &state,
        &pass,
        key.user_id,
        plan.price_micro,
        &req.gateway,
        Some(&plan),
        &format!("okapi_plan_{}", plan.plan_code),
    )
    .await?;
    Ok(Json(order))
}

// ---- 管理端 ----

/// GET /admin/users/{id}/subscription
pub async fn admin_get(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Path(user_id): Path<i64>,
    Query(query): Query<SubscriptionQuery>,
) -> Result<Json<Value>, AppError> {
    guard(&state, &headers, permissions::USER_READ).await?;
    Ok(Json(
        current_and_history(&state, user_id, query.pending_before).await?,
    ))
}

#[derive(Deserialize)]
pub struct AdminGrantReq {
    pub plan_code: String,
}

/// POST /admin/users/{id}/subscription：发放 / 续期（免费；走 `USER_BALANCE_ADJUST`——它就是在给钱）。
pub async fn admin_grant(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Path(user_id): Path<i64>,
    ExtractJson(req): ExtractJson<AdminGrantReq>,
) -> Result<Json<Value>, AppError> {
    let actor = guard(&state, &headers, permissions::USER_BALANCE_ADJUST).await?;
    let exists = okapi_store::lookups::active_user_role(&state.pg, user_id)
        .await
        .map_err(okapi_store::StoreError::from)?
        .is_some();
    if !exists {
        return Err(AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND));
    }
    let actor_tag = format!("admin:{}", actor.actor_user_id());
    let source = crate::idempotency::source(&headers, &actor_tag)?
        .unwrap_or_else(|| format!("{actor_tag}:{}", uuid::Uuid::new_v4()));
    let accepted = store::grant_plan_snapshot(&state.pg, user_id, &source).await?;
    let plan = if let Some(snapshot) = accepted {
        let plan: SubPlan = serde_json::from_value(snapshot).map_err(|_| AppError::internal())?;
        if plan.plan_code != req.plan_code.trim() {
            return Err(AppError::new(StatusCode::CONFLICT, codes::BAD_REQUEST)
                .with_param("idempotency_key"));
        }
        plan
    } else {
        store::find_sub_plan(&state.pg, req.plan_code.trim())
            .await?
            .ok_or_else(|| {
                AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND).with_param("plan_code")
            })?
    };
    let receipt = grant(&state, user_id, &plan, &source, &actor_tag).await?;
    audit(
        &state,
        &actor,
        "subscription.grant",
        &user_id.to_string(),
        json!({ "plan_code": plan.plan_code, "operation_id": receipt.id, "pending":receipt.pending }),
    )
    .await;
    Ok(Json(receipt_view(&state, &receipt).await?))
}

/// DELETE /admin/users/{id}/subscription：立即结束（status 3）。无激活订阅 → 404。
pub async fn admin_cancel(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Path(user_id): Path<i64>,
) -> Result<Json<Value>, AppError> {
    let actor = guard(&state, &headers, permissions::USER_BALANCE_ADJUST).await?;
    let Some(active) = store::active_for_user(&state.pg, user_id).await? else {
        return Err(AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND));
    };
    let actor_tag = format!("admin:{}", actor.actor_user_id());
    let ended = cancel(&state, active.id, &actor_tag).await?;
    audit(
        &state,
        &actor,
        "subscription.cancel",
        &user_id.to_string(),
        json!({ "plan_code": active.plan_code, "subscription_id": active.id }),
    )
    .await;
    Ok(Json(
        json!({ "ok": ended.is_some(), "subscription": ended }),
    ))
}
