//! 管理面单资源删除、规则启停与用户管理统一动作。

use super::not_found;
use crate::admin::{audit, ensure_pool_scope, guard, guard_scoped, guard_super_admin};
use axum::Json;
use axum::extract::State;
use axum::http::HeaderMap;
use okapi_api::permissions;
use okapi_engine::state::CacheInvalidator;
use okapi_kernel::error::AppError;
use okapi_kernel::extract::{Json as ExtractJson, Path};
use okapi_kernel::state::CoreState;
use okapi_store::mutate::{self, UserAction};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

pub async fn delete_model(
    State(state): State<CoreState>,
    State(caches): State<CacheInvalidator>,
    headers: HeaderMap,
    Path(model): Path<String>,
) -> Result<Json<Value>, AppError> {
    let actor = guard(&state, &headers, permissions::PRICING_WRITE).await?;
    let prev = crate::audit_snapshots::model_snapshot(&state.pg, &model).await;
    if !mutate::delete_model(&state.pg, &model).await? {
        return Err(not_found());
    }
    caches.invalidate_cache(okapi_engine::state::CacheInvalidation::Models);
    audit(
        &state,
        &actor,
        "pricing.delete_model",
        &model,
        json!({ "deleted": prev }),
    )
    .await;
    Ok(Json(json!({ "ok": true, "requires_publish": true })))
}

pub async fn delete_pool(
    State(state): State<CoreState>,
    State(caches): State<CacheInvalidator>,
    headers: HeaderMap,
    Path(code): Path<String>,
) -> Result<Json<Value>, AppError> {
    let (actor, scope) = guard_scoped(&state, &headers, permissions::CHANNEL_WRITE).await?;
    // 与 upsert_pool 同口径：池成员关系只有 all 范围能写，删除连带 CASCADE 清空成员
    ensure_pool_scope(scope)?;
    let prev = crate::audit_snapshots::pool_snapshot(&state.pg, &code).await;
    if !mutate::delete_channel_pool(&state.pg, &code).await? {
        return Err(not_found());
    }
    caches.invalidate_cache(okapi_engine::state::CacheInvalidation::Pools);
    audit(
        &state,
        &actor,
        "channel.delete_pool",
        &code,
        json!({ "deleted": prev }),
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}

pub async fn delete_group(
    State(state): State<CoreState>,
    State(caches): State<CacheInvalidator>,
    headers: HeaderMap,
    Path(code): Path<String>,
) -> Result<Json<Value>, AppError> {
    let actor = guard(&state, &headers, permissions::PRICING_WRITE).await?;
    let prev = crate::audit_snapshots::group_snapshot(&state.pg, &code).await;
    if !mutate::delete_price_group(&state.pg, &code).await? {
        return Err(not_found());
    }
    state.sched.auth_flush().await;
    caches.invalidate_cache(okapi_engine::state::CacheInvalidation::Pools);
    let published_epoch = if actor.has_permission(permissions::PRICING_PUBLISH) {
        crate::admin::publish_group_delta(
            &state,
            &caches,
            actor.actor_user_id(),
            crate::admin::GroupDelta::Delete { group_code: &code },
        )
        .await?
    } else {
        None
    };
    let requires_publish = crate::admin::fresh_pricebook(&state)
        .await
        .has_group(&okapi_domain::GroupCode::from(code.as_str()));
    audit(
        &state,
        &actor,
        "pricing.delete_group",
        &code,
        json!({
            "deleted": prev,
            "epoch": published_epoch,
            "requires_publish": requires_publish,
        }),
    )
    .await;
    Ok(Json(json!({
        "ok": true,
        "requires_publish": requires_publish,
        "epoch": published_epoch,
    })))
}

pub async fn delete_plan(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Path(code): Path<String>,
) -> Result<Json<Value>, AppError> {
    // 与 upsert_plan / create_redemptions 统一要求 user.balance_adjust（套餐决定发放额度，写删同权）。
    let actor = guard(&state, &headers, permissions::USER_BALANCE_ADJUST).await?;
    let prev = crate::audit_snapshots::plan_snapshot(&state.pg, &code).await;
    if !mutate::delete_plan(&state.pg, &code).await? {
        return Err(not_found());
    }
    audit(
        &state,
        &actor,
        "plan.delete",
        &code,
        json!({ "deleted": prev }),
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}

pub async fn disable_redemption_batch(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Path(batch): Path<Uuid>,
) -> Result<Json<Value>, AppError> {
    // 与 create_redemptions 统一要求 user.balance_adjust，避免能发码却无法止损停用批次。
    let actor = guard(&state, &headers, permissions::USER_BALANCE_ADJUST).await?;
    let affected = mutate::disable_redemption_batch(&state.pg, batch).await?;
    audit(
        &state,
        &actor,
        "redemption.disable_batch",
        &batch.to_string(),
        json!({"affected": affected}),
    )
    .await;
    Ok(Json(json!({ "affected": affected })))
}

pub async fn delete_role(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Path(code): Path<String>,
) -> Result<Json<Value>, AppError> {
    // 角色变更强制 super_admin（与 create_role 同策略，防提权链）
    let actor = guard_super_admin(&state, &headers).await?;
    let prev = crate::audit_snapshots::role_snapshot(&state.pg, &code).await;
    if !mutate::delete_role(&state.pg, &code).await? {
        return Err(not_found());
    }
    audit(
        &state,
        &actor,
        "role.delete",
        &code,
        json!({ "deleted": prev }),
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct RuleToggleReq {
    pub enabled: bool,
}

/// 规则启停（活动上下线，不删配置便于复用）。
pub async fn toggle_rule(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Path(code): Path<String>,
    ExtractJson(req): ExtractJson<RuleToggleReq>,
) -> Result<Json<Value>, AppError> {
    let actor = guard(&state, &headers, permissions::PRICING_WRITE).await?;
    let prev = crate::audit_snapshots::rule_snapshot(&state.pg, &code).await;
    if !mutate::set_pricing_rule_enabled(&state.pg, &code, req.enabled).await? {
        return Err(not_found());
    }
    audit(
        &state,
        &actor,
        "pricing.toggle_rule",
        &code,
        json!({
            "enabled": req.enabled,
            "before": { "enabled": prev.as_ref().and_then(|r| r.get("enabled")) },
            "after": { "enabled": req.enabled },
        }),
    )
    .await;
    Ok(Json(json!({ "ok": true, "requires_publish": true })))
}

#[derive(Deserialize)]
pub struct ManageUserReq {
    /// ban | unban | promote | demote | delete
    pub action: String,
}

/// 用户管理统一端点（吸收 new-api `POST /api/user/manage` 形状）。
///
/// 安全约束：不可作用于自己；super_admin 不可被任何动作作用（即便调用方也是
/// super_admin——避免互踢导致站点失去最高权限）。封禁/删除连带吊销令牌并刷新鉴权缓存。
pub async fn manage_user(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Path(id): Path<i64>,
    ExtractJson(req): ExtractJson<ManageUserReq>,
) -> Result<Json<Value>, AppError> {
    let actor = guard(&state, &headers, permissions::USER_MANAGE).await?;
    let Some(action) = UserAction::parse(&req.action) else {
        return Err(AppError::bad_request().with_param("action"));
    };
    if matches!(action, UserAction::Promote | UserAction::Demote) {
        guard_super_admin(&state, &headers).await?;
    }
    let prev = crate::audit_snapshots::user_snapshot(&state.pg, id).await;
    crate::user_management::apply(&state, &actor, id, action).await?;
    let after = crate::audit_snapshots::user_snapshot(&state.pg, id).await;
    audit(
        &state,
        &actor,
        "user.manage",
        &id.to_string(),
        json!({
            "action": req.action,
            "username": prev.as_ref().and_then(|u| u.get("username")),
            "before": prev.as_ref().map(|u| json!({"role": u["role"], "status": u["status"]})),
            "after": after.as_ref().map(|u| json!({"role": u["role"], "status": u["status"]})),
        }),
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}
