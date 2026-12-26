//! 渠道批量操作与单渠道复制。

use super::not_found;
use crate::admin::{audit, ensure_channel_owner, guard_scoped};
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use okapi_api::{codes, permissions};
use okapi_engine::state::CacheInvalidator;
use okapi_kernel::error::AppError;
use okapi_kernel::extract::{Json as ExtractJson, Path};
use okapi_kernel::state::CoreState;
use okapi_store::auth::PermScope;
use okapi_store::mutate;
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
pub struct BatchChannelReq {
    pub ids: Vec<i64>,
    /// enable | disable | delete | set_egress | set_pools | clear_cooldown | add_models | remove_models | set_schedule
    pub action: String,
    /// `set_egress` 的目标绑定（§11.41），形状同 `POST /admin/channels/{id}/egress`。
    #[serde(default)]
    pub egress: Option<okapi_store::egress::Binding>,
    /// `set_pools` 的目标池成员列表，形状同 `POST /admin/channels/{id}/pools`。
    #[serde(default)]
    pub pools: Option<Vec<crate::admin::PoolMemberReq>>,
    /// `add_models` / `remove_models` 的模型名列表（去空白、去重，单批最多 256 项）。
    #[serde(default)]
    pub models: Option<Vec<String>>,
    /// `set_schedule` 的目标优先级（None = 保持不变）。
    #[serde(default)]
    pub priority: Option<i32>,
    /// `set_schedule` 的相对成本千分比（None = 保持不变；0..=100_000）。
    #[serde(default)]
    pub cost_milli: Option<i64>,
}

fn normalize_batch_models(raw: Option<Vec<String>>) -> Result<Vec<String>, AppError> {
    let Some(list) = raw else {
        return Err(AppError::bad_request().with_param("models"));
    };
    let mut out = Vec::with_capacity(list.len());
    for item in list {
        let name = item.trim();
        if name.is_empty() {
            continue;
        }
        if name.len() > 256 || name.chars().any(char::is_control) {
            return Err(AppError::bad_request().with_param("models"));
        }
        if !out.iter().any(|existing| existing == name) {
            out.push(name.to_owned());
        }
    }
    if out.is_empty() || out.len() > 256 {
        return Err(AppError::bad_request().with_param("models"));
    }
    Ok(out)
}

/// 批量启停/删除/切出口/切池/解冷/增删模型/改调度参数（对齐 new-api 批量操作）。
/// own 范围拒绝批量：逐条属主校验会放大误操作面，own 角色请用单条端点。
pub async fn batch_channels(
    State(state): State<CoreState>,
    State(caches): State<CacheInvalidator>,
    headers: HeaderMap,
    ExtractJson(req): ExtractJson<BatchChannelReq>,
) -> Result<Json<Value>, AppError> {
    let (actor, scope) = guard_scoped(&state, &headers, permissions::CHANNEL_WRITE).await?;
    if scope != PermScope::All {
        return Err(
            AppError::new(StatusCode::FORBIDDEN, codes::PERMISSION_DENIED)
                .with_param("batch_requires_all_scope"),
        );
    }
    if req.ids.is_empty() {
        return Err(AppError::bad_request().with_param("ids"));
    }
    let mut assignment = None;
    let mut audit_models: Option<Vec<String>> = None;
    let affected = match req.action.as_str() {
        "enable" => mutate::batch_set_channel_status(&state.pg, &req.ids, 1).await?,
        "disable" => mutate::batch_set_channel_status(&state.pg, &req.ids, 2).await?,
        "delete" => mutate::batch_delete_channels(&state.pg, &req.ids).await?,
        // 按池批量换出口：前端取池成员 id 调这里（出口不挂在池上，见 §11.41）
        "set_egress" => {
            let binding = req
                .egress
                .as_ref()
                .ok_or_else(|| AppError::bad_request().with_param("egress"))?;
            crate::egress::validate_binding(&state, binding, &actor, scope).await?;
            let (affected, report) =
                okapi_store::egress::set_channels_binding(&state.pg, &req.ids, binding).await?;
            assignment = Some(report);
            affected
        }
        "set_pools" => {
            let raw_pools = req
                .pools
                .ok_or_else(|| AppError::bad_request().with_param("pools"))?;
            let members = crate::admin::normalize_members(&state, raw_pools).await?;
            let valid_ids = mutate::existing_channel_ids(&state.pg, &req.ids).await?;
            for cid in &valid_ids {
                okapi_store::admin::set_channel_pools(&state.pg, *cid, &members).await?;
            }
            valid_ids.len() as u64
        }
        "clear_cooldown" => {
            let (affected, keys) =
                mutate::batch_clear_channel_cooldown(&state.pg, &req.ids).await?;
            for (kid, models) in keys {
                state.sched.clear_channel_key_cooldowns(kid, &models).await;
            }
            affected
        }
        "add_models" => {
            let models = normalize_batch_models(req.models)?;
            let affected = mutate::batch_add_channel_models(&state.pg, &req.ids, &models).await?;
            audit_models = Some(models);
            affected
        }
        "remove_models" => {
            let models = normalize_batch_models(req.models)?;
            let affected =
                mutate::batch_remove_channel_models(&state.pg, &req.ids, &models).await?;
            audit_models = Some(models);
            affected
        }
        "set_schedule" => {
            if req.priority.is_none() && req.cost_milli.is_none() {
                return Err(AppError::bad_request().with_param("priority"));
            }
            crate::admin::ensure_cost_milli(req.cost_milli)?;
            mutate::batch_set_channel_schedule(&state.pg, &req.ids, req.priority, req.cost_milli)
                .await?
        }
        _ => return Err(AppError::bad_request().with_param("action")),
    };
    caches.invalidate_cache(okapi_engine::state::CacheInvalidation::Channels);
    audit(
        &state,
        &actor,
        "channel.batch",
        &req.action,
        json!({
            "ids": req.ids,
            "affected": affected,
            "egress": req.egress,
            "assignment": assignment,
            "models": audit_models,
            "priority": req.priority,
            "cost_milli": req.cost_milli,
        }),
    )
    .await;
    Ok(Json(
        json!({ "affected": affected, "assignment": assignment }),
    ))
}

#[derive(Deserialize)]
pub struct DuplicateReq {
    pub name: String,
}

pub async fn duplicate_channel(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Path(id): Path<i64>,
    ExtractJson(req): ExtractJson<DuplicateReq>,
) -> Result<Json<Value>, AppError> {
    let (actor, scope) = guard_scoped(&state, &headers, permissions::CHANNEL_WRITE).await?;
    ensure_channel_owner(&state, id, &actor, scope).await?;
    let name = crate::identifiers::ensure_display_name("name", &req.name, 128)?;
    let copy_pools = scope == okapi_store::auth::PermScope::All;
    let new_id = mutate::duplicate_channel_with_pools(&state.pg, id, name, copy_pools)
        .await?
        .ok_or_else(not_found)?;
    audit(
        &state,
        &actor,
        "channel.duplicate",
        &id.to_string(),
        json!({"new_id": new_id}),
    )
    .await;
    Ok(Json(json!({ "id": new_id, "status": 2 })))
}
