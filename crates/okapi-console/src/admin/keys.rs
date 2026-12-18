//! 管理面改 / 删任意用户的 API key。
use super::{audit, ensure_group_usable, ensure_pool_exists, guard};
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use okapi_api::{codes, permissions};
use okapi_kernel::error::AppError;
use okapi_kernel::extract::Json as ExtractJson;
use okapi_kernel::extract::Path;
use okapi_kernel::state::CoreState;
use serde::Deserialize;
use serde_json::{Value, json};

// ---- API key 管控（管理面：限额与分组覆盖）----

#[derive(Deserialize)]
pub struct AdminPatchKeyReq {
    #[serde(default, deserialize_with = "super::super::double_option")]
    pub quota_micro: Option<Option<i64>>,
    /// key 级每日消费上限（micro-USD，UTC 自然日；null = 不限）。
    #[serde(default, deserialize_with = "super::super::double_option")]
    pub daily_quota_micro: Option<Option<i64>>,
    /// key 级每月消费上限（micro-USD，UTC 自然月；null = 不限）。
    #[serde(default, deserialize_with = "super::super::double_option")]
    pub monthly_quota_micro: Option<Option<i64>>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub status: Option<i16>,
    #[serde(default, deserialize_with = "super::super::double_option")]
    pub expires_at: Option<Option<chrono::DateTime<chrono::Utc>>>,
    #[serde(default, deserialize_with = "super::super::double_option")]
    pub model_allowlist: Option<Option<Vec<String>>>,
    /// key 级定价组覆盖；null = 回落用户组。
    #[serde(default, deserialize_with = "super::super::double_option")]
    pub group_override: Option<Option<String>>,
    /// key 级渠道池覆盖；null = 解除（跟随生效分组的池）。
    #[serde(default, deserialize_with = "super::super::double_option")]
    pub pool_override: Option<Option<String>>,
    #[serde(default, deserialize_with = "super::super::double_option")]
    pub rpm_limit: Option<Option<i32>>,
    #[serde(default, deserialize_with = "super::super::double_option")]
    pub tpm_limit: Option<Option<i32>>,
    #[serde(default, deserialize_with = "super::super::double_option")]
    pub rpd_limit: Option<Option<i32>>,
    #[serde(default, deserialize_with = "super::super::double_option")]
    pub daily_token_limit: Option<Option<i64>>,
    #[serde(default, deserialize_with = "super::super::double_option")]
    pub max_concurrency: Option<Option<i32>>,
    /// IP 白名单（地址 / CIDR 数组；null / 空 = 解除）。
    #[serde(default, deserialize_with = "super::super::double_option")]
    pub ip_allowlist: Option<Option<Vec<String>>>,
    /// 能力作用域白名单（见 `okapi_api::permissions::API_KEY_SCOPES`；null / 空 = 解除）。
    #[serde(default, deserialize_with = "super::super::double_option")]
    pub scopes: Option<Option<Vec<String>>>,
}

/// 限额一律取正数：0 或负数会把 key 限死成不可用，属于误配而非合法配置。
// 入参来自 double_option 的三态补丁值，豁免理由同 console::double_option
#[allow(clippy::option_option)]
pub(super) fn ensure_positive(field: &str, value: Option<Option<i64>>) -> Result<(), AppError> {
    match value.flatten() {
        Some(v) if v <= 0 => Err(AppError::bad_request().with_param(field.to_owned())),
        _ => Ok(()),
    }
}

/// 阻止非同属主管理员改/删同级或更高角色用户的 key（防 admin 篡改 super_admin 或同级 admin 凭证）。
async fn ensure_key_target_allowed(
    state: &CoreState,
    actor: &okapi_store::auth::AuthedKey,
    key_id: i64,
) -> Result<(), AppError> {
    let owner: Option<(i64, i16)> = sqlx::query_as(
        "SELECT k.user_id, u.role
         FROM api_keys k
         JOIN users u ON u.id = k.user_id
         WHERE k.id = $1 AND k.deleted_at IS NULL",
    )
    .bind(key_id)
    .fetch_optional(&state.pg)
    .await
    .map_err(okapi_store::StoreError::from)?;
    let Some((owner_id, owner_role)) = owner else {
        return Err(AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND));
    };
    if owner_id != actor.actor_user_id() {
        super::super::user_management::check_target_role(actor.role, owner_role)?;
    }
    Ok(())
}

/// PATCH /admin/keys/{id}：管理面改任意用户 key 的全部可写字段（含限额与分组覆盖）。
pub async fn patch_api_key(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Path(id): Path<i64>,
    ExtractJson(req): ExtractJson<AdminPatchKeyReq>,
) -> Result<Json<Value>, AppError> {
    let actor = guard(&state, &headers, permissions::USER_MANAGE).await?;
    if let Some(status) = req.status
        && !matches!(status, 1 | 2)
    {
        return Err(AppError::bad_request().with_param("status"));
    }
    ensure_positive("rpm_limit", req.rpm_limit.map(|v| v.map(i64::from)))?;
    ensure_positive("tpm_limit", req.tpm_limit.map(|v| v.map(i64::from)))?;
    ensure_positive("rpd_limit", req.rpd_limit.map(|v| v.map(i64::from)))?;
    ensure_positive("daily_token_limit", req.daily_token_limit)?;
    super::super::portal::validate_key_limits(req.quota_micro.flatten(), None)?;
    super::super::portal::validate_budget_cap(
        "daily_quota_micro",
        req.daily_quota_micro.flatten(),
    )?;
    super::super::portal::validate_budget_cap(
        "monthly_quota_micro",
        req.monthly_quota_micro.flatten(),
    )?;
    ensure_positive(
        "max_concurrency",
        req.max_concurrency.map(|v| v.map(i64::from)),
    )?;
    if let Some(Some(group)) = &req.group_override {
        ensure_group_usable(&state, group, "group_override").await?;
    }
    let pool_override = match req.pool_override.clone() {
        Some(Some(raw)) => {
            let code = raw.trim().to_owned();
            if code.is_empty() {
                return Err(AppError::bad_request().with_param("pool_override"));
            }
            ensure_pool_exists(&state, &code).await?;
            Some(Some(code))
        }
        Some(None) => Some(None),
        None => None,
    };
    let model_allowlist = match req.model_allowlist.clone() {
        Some(list) => Some(super::super::portal::resolve_allowlist(&state.pg, list).await?),
        None => None,
    };

    let patch = okapi_store::admin::ApiKeyPatch {
        quota_micro: req.quota_micro,
        daily_quota_micro: req.daily_quota_micro,
        monthly_quota_micro: req.monthly_quota_micro,
        name: req
            .name
            .as_deref()
            .map(|name| {
                super::super::identifiers::ensure_optional_text("name", name, 128)
                    .map(str::to_owned)
            })
            .transpose()?,
        status: req.status,
        expires_at: req.expires_at,
        model_allowlist,
        group_override: req.group_override.clone(),
        pool_override: pool_override.clone(),
        rpm_limit: req.rpm_limit,
        tpm_limit: req.tpm_limit,
        rpd_limit: req.rpd_limit,
        daily_token_limit: req.daily_token_limit,
        max_concurrency: req.max_concurrency,
        ip_allowlist: match req.ip_allowlist.clone() {
            Some(list) => Some(super::super::portal::normalize_ip_allowlist(list)?),
            None => None,
        },
        scopes: match req.scopes.clone() {
            Some(list) => Some(super::super::portal::normalize_scopes(list)?),
            None => None,
        },
    };
    ensure_key_target_allowed(&state, &actor, id).await?;
    let prev = super::super::audit_snapshots::api_key_snapshot(&state.pg, id, None).await;
    let changed = super::super::audit_snapshots::api_key_patch_changes(&patch);
    let touched = okapi_store::admin::patch_api_key(&state.pg, id, None, &patch).await?;
    let Some(touched) = touched else {
        return Err(AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND));
    };
    state.sched.auth_del(&touched.key_hash).await;
    let (before, after) = super::super::audit_snapshots::diff_fields(prev.as_ref(), &changed);
    audit(
        &state,
        &actor,
        "apikey.update",
        &id.to_string(),
        json!({
            "user_id": touched.user_id,
            "name": prev.as_ref().and_then(|v| v.get("name")),
            "key_prefix": prev.as_ref().and_then(|v| v.get("key_prefix")),
            "before": before,
            "after": after,
        }),
    )
    .await;
    Ok(Json(json!({ "ok": true, "user_id": touched.user_id })))
}

/// DELETE /admin/keys/{id}：管理面吊销任意 key。
pub async fn delete_api_key(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Path(id): Path<i64>,
) -> Result<Json<Value>, AppError> {
    let actor = guard(&state, &headers, permissions::USER_MANAGE).await?;
    ensure_key_target_allowed(&state, &actor, id).await?;
    let prev = super::super::audit_snapshots::api_key_snapshot(&state.pg, id, None).await;
    let touched = okapi_store::admin::soft_delete_api_key(&state.pg, id, None).await?;
    let Some(touched) = touched else {
        return Err(AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND));
    };
    state.sched.auth_del(&touched.key_hash).await;
    audit(
        &state,
        &actor,
        "apikey.delete",
        &id.to_string(),
        json!({
            "user_id": touched.user_id,
            "name": prev.as_ref().and_then(|v| v.get("name")),
            "key_prefix": prev.as_ref().and_then(|v| v.get("key_prefix")),
        }),
    )
    .await;
    Ok(Json(json!({ "ok": true, "user_id": touched.user_id })))
}
