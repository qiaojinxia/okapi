//! 管理 API 处理器（M2 第一批）。
//! 鉴权：Bearer api key → users.role >= 10；写操作全量 audit_logs 留痕。
//!
//! 本文件只放各处理器共用的守卫（权限点、own/all 范围、渠道属主、超管）与审计；处理器按资源
//! 分在子模块里，并从这里原路径再导出（`console/mod.rs` 的路由与其它模块的引用不变）。

use crate::console_auth::authenticate;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use okapi_api::{codes, permissions};
use okapi_kernel::error::AppError;
use okapi_kernel::state::CoreState;
use okapi_store::AuthedKey;
use okapi_store::auth::PermScope;
use serde_json::Value;
use std::sync::Arc;

mod balance;
mod channel_keys;
mod channel_probe;
mod channel_settings;
mod channel_simulate;
mod channels;
mod groups;
mod keys;
mod models;
mod ops;
mod plans;
mod pool_simulate;
mod pricing;
mod pricing_entities;
mod pricing_ops;
mod roles;
pub(crate) mod settings;
mod users;

use self::balance::RATIO_COLUMN_MAX_SCALED;
pub use self::balance::{
    BalanceExpiryReq, CreditReq, RefundReq, SetMultiplierReq, billing_record_lookup, credit_user,
    refund_by_request, set_balance_expiry, set_user_multiplier,
};
pub(super) use self::balance::{ensure_adjust_amount, ensure_redemption_amount, ratio_fits};
pub use self::channel_keys::{
    AddChannelKeyReq, PatchChannelKeyReq, add_channel_key, delete_channel_key, update_channel_key,
};
pub(crate) use self::channel_probe::probe_channel;
pub use self::channel_probe::{
    DraftModelsReq, TestChannelReq, fetch_channel_models, fetch_draft_models, test_channel,
};
use self::channel_settings::ensure_request_extensions;
pub(super) use self::channel_settings::{ensure_provider_api_base, validate_channel_settings};
pub use self::channel_simulate::{SimulateChannelBehaviorReq, simulate_channel_behavior};
pub use self::channels::{
    ChannelUsageQuery, CreateChannelReq, PatchChannelReq, PoolMemberReq, RotateCredentialReq,
    SetPinnedReq, SetPoolsReq, SetStatusReq, channel_providers, channel_usage, create_channel,
    delete_channel, list_channels, rotate_channel_credential, set_channel_pinned,
    set_channel_pools, set_channel_status, update_channel,
};
pub(super) use self::channels::{
    ensure_cost_milli, ensure_max_concurrency, ensure_pool_scope, normalize_members,
    normalize_models,
};
pub(super) use self::groups::fresh_pricebook;
pub use self::groups::{
    UpsertGroupReq, UpsertPoolReq, UserGroupItem, UserGroupsReq, set_user_groups, upsert_group,
    upsert_pool,
};
use self::groups::{ensure_group_usable, ensure_pool_exists};
pub use self::keys::{AdminPatchKeyReq, delete_api_key, patch_api_key};
pub use self::models::{UpsertModelReq, upsert_model};
pub use self::ops::{
    FlushReq, ReconQuery, RepairReq, cache_flush, reconciliation, repair_reconciliation,
};
pub use self::plans::{CreateRedemptionsReq, UpsertPlanReq, create_redemptions, upsert_plan};
pub use self::pool_simulate::{SimulatePoolReq, simulate_pool_policy};
pub(super) use self::pricing::{GroupDelta, publish_group_delta, publish_pricing_inner};
pub use self::pricing::{
    ImportNewApiReq, PublishPricingQuery, UpsertRuleReq, delete_pricing_rule,
    import_newapi_pricing, list_pricing_rules, publish_pricing, upsert_pricing_rule,
};
pub use self::pricing_entities::{
    UpsertModelAliasReq, UpsertUserPricingReq, delete_model_alias, delete_user_pricing,
    list_model_aliases, list_user_pricing, upsert_model_alias, upsert_user_pricing,
};
pub use self::pricing_ops::{
    DiffPricingQuery, SimulatePricingReq, diff_pricing, list_pricing_epochs,
    rollback_pricing_epoch, simulate_pricing,
};
pub use self::roles::{AssignRoleReq, CreateRoleReq, assign_role, create_role, list_roles};
pub use self::settings::{
    ContentFilterTestReq, SetSettingReq, SmtpTestReq, get_setting, set_setting, smtp_test,
    test_content_filter,
};
pub use self::users::{
    CreateUserReq, LeaderboardQuery, ResetUserPasswordReq, UserUsageQuery, create_user,
    leaderboard, list_users, reset_user_password, user_overview, user_usage,
};

/// 受限子 key（带配额 / 模型白名单 / 过期 / IP / 限流任一限制）不得调用管理面接口，
/// 防止管理员外发的子 key 借 `/admin/keys/{id}` 自我放宽限制或执行越权管理。
fn reject_restricted_key(key: &AuthedKey, permission: &str) -> Result<(), AppError> {
    if key.is_restricted() {
        let label = format!("{permission}:restricted_key");
        super::audit_fallback::note_denied(key.actor_user_id(), key.role, key.key_id, &label);
        return Err(
            AppError::new(StatusCode::FORBIDDEN, codes::PERMISSION_DENIED)
                .with_param("restricted_key"),
        );
    }
    Ok(())
}

/// 权限点守卫（IMPLEMENTATION §6.2）：403 时 param 携带缺失的权限点，便于排障。
pub(super) async fn guard(
    state: &CoreState,
    headers: &HeaderMap,
    permission: &str,
) -> Result<Arc<AuthedKey>, AppError> {
    let key = authenticate(state, headers).await?;
    if !key.has_permission(permission) {
        super::audit_fallback::note_denied(key.actor_user_id(), key.role, key.key_id, permission);
        return Err(
            AppError::new(StatusCode::FORBIDDEN, codes::PERMISSION_DENIED)
                .with_param(permission.to_owned()),
        );
    }
    reject_restricted_key(&key, permission)?;
    super::audit_fallback::note_actor(key.actor_user_id(), key.key_id, permission);
    Ok(key)
}

/// `/admin/` 下全是要登录的接口：先鉴权再交给处理器。请求体 / 查询串提取器跑在处理器体之前，
/// 不先鉴权的话，匿名请求带坏请求体拿到的是 400 而不是 401。权限点仍由处理器里的 [`guard`] 查。
pub(super) async fn authenticate_first(
    State(state): State<CoreState>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    if request.uri().path().starts_with("/admin/") {
        let key = match authenticate(&state, request.headers()).await {
            Ok(key) => key,
            Err(error) => return error.into_response(),
        };
        if let Some(fp) = super::console_auth::auth_fingerprint(request.headers()) {
            return super::console_auth::scope_console_auth(fp, key, next.run(request)).await;
        }
    }
    next.run(request).await
}

/// 带 own/all 范围的守卫（#6267）：Denied → 403；返回范围供 handler 做属主过滤。
pub(super) async fn guard_scoped(
    state: &CoreState,
    headers: &HeaderMap,
    base: &str,
) -> Result<(Arc<AuthedKey>, PermScope), AppError> {
    let key = authenticate(state, headers).await?;
    match key.permission_scope(base) {
        PermScope::Denied => {
            super::audit_fallback::note_denied(key.actor_user_id(), key.role, key.key_id, base);
            Err(
                AppError::new(StatusCode::FORBIDDEN, codes::PERMISSION_DENIED)
                    .with_param(base.to_owned()),
            )
        }
        scope => {
            reject_restricted_key(&key, base)?;
            super::audit_fallback::note_actor(key.actor_user_id(), key.key_id, base);
            Ok((key, scope))
        }
    }
}

/// own 范围下的渠道属主校验。
pub(super) async fn ensure_channel_owner(
    state: &CoreState,
    channel_id: i64,
    actor: &AuthedKey,
    scope: PermScope,
) -> Result<(), AppError> {
    if scope == PermScope::All {
        return Ok(());
    }
    let owner = okapi_store::admin::channel_owner(&state.pg, channel_id)
        .await?
        .ok_or_else(|| AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND))?;
    if owner != Some(actor.actor_user_id()) {
        super::audit_fallback::note_denied(
            actor.actor_user_id(),
            actor.role,
            actor.key_id,
            "channel.owner",
        );
        return Err(
            AppError::new(StatusCode::FORBIDDEN, codes::PERMISSION_DENIED).with_param("owner"),
        );
    }
    Ok(())
}

/// 角色管理强制 super_admin：防止"默认全权 admin"给自己发角色形成提权链。
pub(super) async fn guard_super_admin(
    state: &CoreState,
    headers: &HeaderMap,
) -> Result<Arc<AuthedKey>, AppError> {
    let key = guard(state, headers, permissions::ROLE_MANAGE).await?;
    if key.role < 100 {
        super::audit_fallback::note_denied(
            key.actor_user_id(),
            key.role,
            key.key_id,
            "super_admin_required",
        );
        return Err(
            AppError::new(StatusCode::FORBIDDEN, codes::PERMISSION_DENIED)
                .with_param("super_admin_required"),
        );
    }
    Ok(key)
}

pub(super) async fn audit(
    state: &CoreState,
    actor: &AuthedKey,
    action: &str,
    target: &str,
    detail: Value,
) {
    super::audit::record_event(
        state,
        &format!("admin:{}", actor.actor_user_id()),
        action,
        target,
        detail,
        Some(actor.key_id),
    )
    .await;
}
