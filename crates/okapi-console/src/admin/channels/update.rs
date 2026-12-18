//! 渠道局部配置更新（`PATCH /admin/channels/{id}`）及其校验与审计差分。

use super::super::{
    audit, ensure_channel_owner, ensure_provider_api_base, ensure_request_extensions, guard_scoped,
    validate_channel_settings,
};
use super::{ensure_cost_milli, normalize_models};
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use okapi_api::{codes, permissions};
use okapi_engine::state::CacheInvalidator;
use okapi_kernel::state::CoreState;
use okapi_kernel::error::AppError;
use okapi_kernel::extract::{Json as ExtractJson, Path};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
pub struct PatchChannelReq {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub api_base: Option<String>,
    #[serde(default)]
    pub models: Option<Vec<String>>,
    /// 请求模型 → 上游模型映射（对象）。
    #[serde(default)]
    pub model_mapping: Option<Value>,
    /// channels.settings 整体覆盖（对象）。
    #[serde(default)]
    pub settings: Option<Value>,
    /// channels.settings 字段级增量补丁（对象；与 settings 互斥，`null` 表示删除该键）。
    #[serde(default)]
    pub settings_patch: Option<Value>,
    /// 能力声明（tools/vision），驱动能力感知路由。
    #[serde(default)]
    pub capabilities: Option<Value>,
    #[serde(default)]
    pub priority: Option<i32>,
    #[serde(default)]
    pub trust_upstream_usage: Option<bool>,
    /// 相对成本系数（千分比）。
    #[serde(default)]
    pub cost_milli: Option<i64>,
}

/// PATCH /admin/channels/{id}：改渠道配置（缺省字段不动）。
/// 启停仍走 `/status`，凭证走 `/credential`——三者审计语义不同，不合并。
pub async fn update_channel(
    State(state): State<CoreState>,
    State(caches): State<CacheInvalidator>,
    headers: HeaderMap,
    Path(id): Path<i64>,
    ExtractJson(mut req): ExtractJson<PatchChannelReq>,
) -> Result<Json<Value>, AppError> {
    let (actor, scope) = guard_scoped(&state, &headers, permissions::CHANNEL_WRITE).await?;
    ensure_channel_owner(&state, id, &actor, scope).await?;
    // 校验过的地址和落库的是同一个字符串：URL 解析会吞掉首尾空白，原样入库的空白却会拼进请求路径
    req.api_base = req.api_base.map(|base| base.trim().to_owned());

    validate_update_basics(&state, &req).await?;
    if req.provider.is_some()
        || req.api_base.is_some()
        || req.settings.is_some()
        || req.settings_patch.is_some()
    {
        let current = okapi_store::admin::channel_meta(&state.pg, id)
            .await?
            .ok_or_else(|| AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND))?;
        resolve_channel_settings(&state, &current, &mut req).await?;
        validate_provider_and_base(&current, &req)?;
    }

    let model_mapping = req
        .model_mapping
        .as_ref()
        .map(super::super::channel_keys::normalize_model_mapping)
        .transpose()?;
    if let Some(cap) = req.capabilities.as_ref() {
        super::super::channel_keys::validate_capabilities(cap)?;
    }
    if req.settings.as_ref().is_some_and(|v| !v.is_object()) {
        return Err(AppError::bad_request().with_param("settings"));
    }
    let models = req
        .models
        .as_deref()
        .map(normalize_models)
        .transpose()?
        .map(|list| json!(list));
    ensure_cost_milli(req.cost_milli)?;

    let name = req
        .name
        .as_deref()
        .map(|name| super::super::super::identifiers::ensure_display_name("name", name, 128))
        .transpose()?;
    let prev = super::super::super::audit_snapshots::channel_snapshot(&state.pg, id).await;
    let patch = okapi_store::admin::ChannelPatch {
        name,
        provider: req.provider.as_deref(),
        api_base: req.api_base.as_deref(),
        models: models.as_ref(),
        model_mapping: model_mapping.as_ref(),
        settings: req.settings.as_ref(),
        capabilities: req.capabilities.as_ref(),
        priority: req.priority,
        trust_upstream_usage: req.trust_upstream_usage,
        cost_milli: req.cost_milli,
    };
    if !okapi_store::admin::patch_channel(&state.pg, id, patch).await? {
        return Err(AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND));
    }
    caches.invalidate_cache(okapi_engine::state::CacheInvalidation::Channels);
    audit_channel_update(
        &state,
        &actor,
        id,
        prev.as_ref(),
        patch,
        req.models.as_deref(),
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}

async fn validate_update_basics(state: &CoreState, req: &PatchChannelReq) -> Result<(), AppError> {
    if let Some(provider) = &req.provider
        && okapi_providers::registry::lookup(provider).is_none()
    {
        return Err(AppError::bad_request().with_param("provider"));
    }
    if let Some(api_base) = &req.api_base {
        okapi_kernel::ssrf::validate_upstream_base(&state.pg, api_base).await?;
    }
    if req.settings.is_some() && req.settings_patch.is_some() {
        return Err(AppError::bad_request().with_param("settings_patch"));
    }
    if req.settings.as_ref().is_some_and(|v| !v.is_object()) {
        return Err(AppError::bad_request().with_param("settings"));
    }
    Ok(())
}

async fn resolve_channel_settings(
    state: &CoreState,
    current: &okapi_store::admin::ChannelMeta,
    req: &mut PatchChannelReq,
) -> Result<(), AppError> {
    if req.provider.is_none() && req.settings.is_none() && req.settings_patch.is_none() {
        return Ok(());
    }
    if let Some(patch) = req.settings_patch.take() {
        let merged = okapi_api::contracts::merge_channel_settings_patch(&current.settings, &patch)
            .map_err(|param| AppError::bad_request().with_param(param))?;
        req.settings = Some(merged);
    } else if let Some(Value::Object(ref mut map)) = req.settings {
        if map.get("oauth_token_url").is_some_and(Value::is_null) {
            map.remove("oauth_token_url");
        } else if !map.contains_key("oauth_token_url")
            && let Some(url) = current
                .settings
                .get("oauth_token_url")
                .filter(|v| !v.is_null())
        {
            map.insert("oauth_token_url".into(), url.clone());
        }
    }

    let effective_provider = req.provider.as_deref().unwrap_or(&current.provider);
    if req.settings.is_some() {
        validate_channel_settings(state, effective_provider, req.settings.as_ref()).await?;
    } else {
        ensure_request_extensions(effective_provider, Some(&current.settings))?;
    }
    Ok(())
}

fn validate_provider_and_base(
    current: &okapi_store::admin::ChannelMeta,
    req: &PatchChannelReq,
) -> Result<(), AppError> {
    // 空地址已被上面的 SSRF 校验拦下（scheme 不合法）。强制要求地址的协议（由注册表
    // `requires_api_base` 声明）：本次给了地址就按新协议校验形状；改协议但没给地址则看现有地址合不合新协议
    if let Some(provider) = req.provider.as_deref().filter(|p| {
        okapi_providers::registry::lookup(p)
            .is_some_and(okapi_providers::registry::ProviderDescriptor::requires_api_base)
    }) {
        let target_base = req.api_base.as_deref().or(current.api_base.as_deref());
        ensure_provider_api_base(provider, target_base)?;
    } else if req.provider.is_none()
        && let Some(api_base) = req.api_base.as_deref()
    {
        // 只改地址不改协议：统一交由注册表按当前协议校验形状（无约束的协议直接放行）
        ensure_provider_api_base(&current.provider, Some(api_base))?;
    }
    Ok(())
}

async fn audit_channel_update(
    state: &CoreState,
    actor: &okapi_store::AuthedKey,
    id: i64,
    prev: Option<&Value>,
    patch: okapi_store::admin::ChannelPatch<'_>,
    raw_models: Option<&[String]>,
) {
    let mut changed = serde_json::Map::new();
    if let Some(v) = patch.name {
        changed.insert("name".into(), json!(v));
    }
    if let Some(v) = patch.provider {
        changed.insert("provider".into(), json!(v));
    }
    if let Some(v) = patch.api_base {
        changed.insert("api_base".into(), json!(v));
    }
    if let Some(v) = patch.models {
        changed.insert("models".into(), v.clone());
    }
    if let Some(v) = patch.model_mapping {
        changed.insert("model_mapping".into(), v.clone());
    }
    if let Some(v) = patch.settings {
        changed.insert(
            "settings".into(),
            super::super::super::manage::redact_secret_fields(v),
        );
    }
    if let Some(v) = patch.capabilities {
        changed.insert("capabilities".into(), v.clone());
    }
    if let Some(v) = patch.priority {
        changed.insert("priority".into(), json!(v));
    }
    if let Some(v) = patch.trust_upstream_usage {
        changed.insert("trust_upstream_usage".into(), json!(v));
    }
    if let Some(v) = patch.cost_milli {
        changed.insert("cost_milli".into(), json!(v));
    }
    let (before, after) = super::super::super::audit_snapshots::diff_fields(prev, &changed);
    audit(
        state,
        actor,
        "channel.update",
        &id.to_string(),
        json!({
            "name": patch.name,
            "provider": patch.provider,
            "api_base": patch.api_base,
            "models": raw_models,
            "priority": patch.priority,
            "trust_upstream_usage": patch.trust_upstream_usage,
            "cost_milli": patch.cost_milli,
            "before": before,
            "after": after,
        }),
    )
    .await;
}
