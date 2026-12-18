//! 模型别名（`model_aliases`）与用户专属模型定价（`user_pricing`）管理面 CRUD。
use super::{audit, guard, ratio_fits};
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use okapi_api::{codes, permissions};
use okapi_engine::state::CacheInvalidator;
use okapi_kernel::state::CoreState;
use okapi_kernel::error::AppError;
use okapi_kernel::extract::{Json as ExtractJson, Path};
use okapi_store::pricing_entities as store;
use serde::Deserialize;
use serde_json::{Value, json};

// ---- 模型别名 CRUD（/admin/model-aliases）----

pub async fn list_model_aliases(
    State(state): State<CoreState>,
    headers: HeaderMap,
) -> Result<Json<Value>, AppError> {
    guard(&state, &headers, permissions::PRICING_WRITE).await?;
    let rows = store::list_model_aliases(&state.pg).await?;
    let data: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            json!({
                "id": r.id,
                "pattern": r.pattern,
                "target_model": r.target_model,
                "priority": r.priority,
                "enabled": r.enabled,
            })
        })
        .collect();
    Ok(Json(json!({ "data": data, "total": data.len() })))
}

#[derive(Deserialize)]
pub struct UpsertModelAliasReq {
    pub pattern: String,
    pub target_model: String,
    #[serde(default)]
    pub priority: i32,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

const fn default_true() -> bool {
    true
}

pub async fn upsert_model_alias(
    State(state): State<CoreState>,
    State(caches): State<CacheInvalidator>,
    headers: HeaderMap,
    ExtractJson(req): ExtractJson<UpsertModelAliasReq>,
) -> Result<Json<Value>, AppError> {
    let actor = guard(&state, &headers, permissions::PRICING_WRITE).await?;
    let pattern = req.pattern.trim();
    let target = req.target_model.trim();
    if pattern.is_empty()
        || pattern.len() > 128
        || pattern.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(AppError::bad_request().with_param("pattern"));
    }
    if target.is_empty() || target.len() > 128 || target.chars().any(char::is_control) {
        return Err(AppError::bad_request().with_param("target_model"));
    }
    if pattern == target {
        return Err(AppError::bad_request().with_param("self_alias"));
    }
    if !store::model_exists(&state.pg, target).await? {
        return Err(
            AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND).with_param("target_model")
        );
    }
    let id =
        store::upsert_model_alias(&state.pg, pattern, target, req.priority, req.enabled).await?;
    caches.invalidate_cache(okapi_engine::state::CacheInvalidation::Models);
    audit(
        &state,
        &actor,
        "pricing.upsert_alias",
        pattern,
        json!({ "id": id, "target_model": target, "priority": req.priority, "enabled": req.enabled }),
    )
    .await;
    Ok(Json(
        json!({ "id": id, "pattern": pattern, "target_model": target }),
    ))
}

pub async fn delete_model_alias(
    State(state): State<CoreState>,
    State(caches): State<CacheInvalidator>,
    headers: HeaderMap,
    Path(id): Path<i64>,
) -> Result<Json<Value>, AppError> {
    let actor = guard(&state, &headers, permissions::PRICING_WRITE).await?;
    let Some(pattern) = store::delete_model_alias(&state.pg, id).await? else {
        return Err(AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND));
    };
    caches.invalidate_cache(okapi_engine::state::CacheInvalidation::Models);
    audit(
        &state,
        &actor,
        "pricing.delete_alias",
        &pattern,
        json!({ "id": id }),
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}

// ---- 用户级专属模型定价 CRUD（/admin/users/{id}/pricing）----

pub async fn list_user_pricing(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Path(user_id): Path<i64>,
) -> Result<Json<Value>, AppError> {
    guard(&state, &headers, permissions::PRICING_WRITE).await?;
    let rows = store::list_user_pricing(&state.pg, user_id).await?;
    let data: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            json!({
                "id": r.id,
                "user_id": r.user_id,
                "model_name": r.model_name,
                "override_kind": r.override_kind,
                "custom_model_ratio": r.custom_model_ratio,
                "custom_completion_ratio": r.custom_completion_ratio,
                "custom_cache_ratio": r.custom_cache_ratio,
                "custom_cache_write_ratio": r.custom_cache_write_ratio,
                "custom_input_per_1m_micro": r.custom_input_per_1m_micro,
                "custom_output_per_1m_micro": r.custom_output_per_1m_micro,
                "reason": r.reason,
                "expires_at": r.expires_at.map(|t| t.to_rfc3339()),
            })
        })
        .collect();
    Ok(Json(json!({ "data": data, "total": data.len() })))
}

#[derive(Deserialize)]
pub struct UpsertUserPricingReq {
    pub model_name: String,
    /// ratio | absolute
    pub override_kind: String,
    #[serde(default)]
    pub custom_model_ratio: Option<String>,
    #[serde(default)]
    pub custom_completion_ratio: Option<String>,
    #[serde(default)]
    pub custom_cache_ratio: Option<String>,
    #[serde(default)]
    pub custom_cache_write_ratio: Option<String>,
    #[serde(default)]
    pub custom_input_per_1m_micro: Option<i64>,
    #[serde(default)]
    pub custom_output_per_1m_micro: Option<i64>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub expires_at: Option<chrono::DateTime<chrono::Utc>>,
}

fn validate_user_override(req: &UpsertUserPricingReq) -> Result<(), AppError> {
    for (field, opt) in [
        ("custom_model_ratio", req.custom_model_ratio.as_deref()),
        (
            "custom_completion_ratio",
            req.custom_completion_ratio.as_deref(),
        ),
        ("custom_cache_ratio", req.custom_cache_ratio.as_deref()),
        (
            "custom_cache_write_ratio",
            req.custom_cache_write_ratio.as_deref(),
        ),
    ] {
        if let Some(raw) = opt
            && !ratio_fits(raw)
        {
            return Err(AppError::bad_request().with_param(field));
        }
    }
    let max = okapi_ledger::holds::MAXIMUM_MICROS;
    match req.override_kind.as_str() {
        "ratio" if req.custom_model_ratio.is_none() => {
            Err(AppError::bad_request().with_param("custom_model_ratio"))
        }
        "absolute"
            if req
                .custom_input_per_1m_micro
                .is_none_or(|v| !(0..=max).contains(&v))
                || req
                    .custom_output_per_1m_micro
                    .is_none_or(|v| !(0..=max).contains(&v)) =>
        {
            Err(AppError::bad_request().with_param("custom_per_1m_micro"))
        }
        "ratio" | "absolute" => Ok(()),
        _ => Err(AppError::bad_request().with_param("override_kind")),
    }
}

pub async fn upsert_user_pricing(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Path(user_id): Path<i64>,
    ExtractJson(req): ExtractJson<UpsertUserPricingReq>,
) -> Result<Json<Value>, AppError> {
    let actor = guard(&state, &headers, permissions::PRICING_WRITE).await?;
    validate_user_override(&req)?;
    let reason = req
        .reason
        .as_deref()
        .map(|r| super::super::identifiers::ensure_optional_text("reason", r, 255))
        .transpose()?;
    if !store::active_user_exists(&state.pg, user_id).await? {
        return Err(AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND).with_param("user_id"));
    }
    let model_name = req.model_name.trim();
    let Some(model_id) = store::model_id_by_name(&state.pg, model_name).await? else {
        return Err(AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND).with_param("model_name"));
    };
    let id = store::upsert_user_pricing(
        &state.pg,
        &store::UpsertUserPricing {
            user_id,
            model_id,
            override_kind: &req.override_kind,
            custom_model_ratio: req.custom_model_ratio.as_deref().map(str::trim),
            custom_completion_ratio: req.custom_completion_ratio.as_deref().map(str::trim),
            custom_cache_ratio: req.custom_cache_ratio.as_deref().map(str::trim),
            custom_cache_write_ratio: req.custom_cache_write_ratio.as_deref().map(str::trim),
            custom_input_per_1m_micro: req.custom_input_per_1m_micro,
            custom_output_per_1m_micro: req.custom_output_per_1m_micro,
            reason,
            expires_at: req.expires_at,
        },
    )
    .await?;
    audit(
        &state,
        &actor,
        "pricing.upsert_user_override",
        &format!("{user_id}/{model_name}"),
        json!({ "id": id, "override_kind": req.override_kind, "reason": reason }),
    )
    .await;
    Ok(Json(json!({ "id": id, "requires_publish": true })))
}

pub async fn delete_user_pricing(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Path((user_id, model_name)): Path<(i64, String)>,
) -> Result<Json<Value>, AppError> {
    let actor = guard(&state, &headers, permissions::PRICING_WRITE).await?;
    if !store::delete_user_pricing(&state.pg, user_id, model_name.trim()).await? {
        return Err(AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND));
    }
    audit(
        &state,
        &actor,
        "pricing.delete_user_override",
        &format!("{user_id}/{model_name}"),
        json!({}),
    )
    .await;
    Ok(Json(json!({ "ok": true, "requires_publish": true })))
}
