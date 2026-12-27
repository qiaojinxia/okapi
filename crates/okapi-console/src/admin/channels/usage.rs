//! 渠道协议元数据、用量观测（`/usage`）与上游凭证轮换（`/credential`）。

use super::super::super::query::Query;
use super::super::{audit, ensure_channel_owner, guard_scoped};
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use okapi_api::{codes, permissions};
use okapi_engine::state::CacheInvalidator;
use okapi_kernel::error::AppError;
use okapi_kernel::extract::{Json as ExtractJson, Path};
use okapi_kernel::state::CoreState;
use serde::Deserialize;
use serde_json::{Value, json};

/// Public shape of compiled provider descriptors & account hooks; no credentials or channel data.
pub async fn channel_providers(
    State(state): State<CoreState>,
    headers: HeaderMap,
) -> Result<Json<Value>, AppError> {
    guard_scoped(&state, &headers, permissions::CHANNEL_READ).await?;
    let data: Vec<_> = okapi_providers::registry::BUILT_INS
        .iter()
        .map(okapi_providers::registry::ProviderDescriptor::public_metadata)
        .collect();
    Ok(Json(json!({"data": data})))
}

#[derive(Deserialize)]
pub struct ChannelUsageQuery {
    token_period: Option<okapi_engine::account_control::policy::LocalPeriod>,
    cost_period: Option<okapi_engine::account_control::policy::LocalPeriod>,
}

/// GET /admin/channels/{id}/usage：这条渠道的账号控制策略、订阅额度观测，以及本地已记录的用量。
/// `token_usage` / `cost_usage` 各按自己的周期给：查询参数指定的，否则是已配置上限的周期，都没有就是累计总量
/// （抽屉里换周期时预览用）。只读本站账单，从不向上游发推理请求。
pub async fn channel_usage(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Path(channel): Path<i64>,
    Query(query): Query<ChannelUsageQuery>,
) -> Result<Json<Value>, AppError> {
    use okapi_engine::account_control::policy::LocalPeriod;
    let (actor, scope) = guard_scoped(&state, &headers, permissions::CHANNEL_READ).await?;
    ensure_channel_owner(&state, channel, &actor, scope).await?;
    let meta = okapi_store::admin::channel_meta(&state.pg, channel)
        .await?
        .ok_or_else(|| AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND))?;
    let policy = okapi_engine::account_control::policy::Policy::parse(&meta.settings)
        .map_err(|param| AppError::bad_request().with_param(param))?;
    let token_period = query
        .token_period
        .or_else(|| policy.local_tokens.as_ref().map(|limit| limit.period))
        .unwrap_or(LocalPeriod::Total);
    let cost_period = query
        .cost_period
        .or_else(|| policy.local_cost.as_ref().map(|limit| limit.period))
        .unwrap_or(LocalPeriod::Total);
    let cost_fut = async {
        if cost_period == token_period {
            Ok(None)
        } else {
            okapi_store::channel_usage::local_usage(&state.pg, channel, cost_period.name())
                .await
                .map(Some)
        }
    };
    let (token_usage, maybe_cost_usage, keys) = tokio::try_join!(
        okapi_store::channel_usage::local_usage(&state.pg, channel, token_period.name()),
        cost_fut,
        okapi_store::admin::channel_key_ids(&state.pg, channel),
    )?;
    let cost_usage = maybe_cost_usage.unwrap_or_else(|| token_usage.clone());
    let quotas: Vec<Value> =
        okapi_engine::account_control::quota::read_for_channel(&state, &meta.provider, &keys)
            .await
            .into_iter()
            .map(|(key, quota)| json!({"key_id": key, "quota": quota}))
            .collect();
    Ok(Json(json!({
        "policy": policy,
        "quotas": quotas,
        "token_usage": {
            "tokens": token_usage.tokens,
            "window_start": token_usage.window_start,
            "window_end": token_usage.window_end,
        },
        "cost_usage": {
            "cost_micro": cost_usage.cost_micro,
            "window_start": cost_usage.window_start,
            "window_end": cost_usage.window_end,
        },
        "timezone": okapi_store::timezone::reporting_timezone()?,
    })))
}

#[derive(Deserialize)]
pub struct RotateCredentialReq {
    pub credential: String,
    /// 多把 key 的渠道必填；单把可省。
    #[serde(default)]
    pub channel_key_id: Option<i64>,
}

/// POST /admin/channels/{id}/credential：轮换上游凭证并复位 key 状态机。
/// 明文凭证不进审计 detail。
pub async fn rotate_channel_credential(
    State(state): State<CoreState>,
    State(caches): State<CacheInvalidator>,
    headers: HeaderMap,
    Path(id): Path<i64>,
    ExtractJson(req): ExtractJson<RotateCredentialReq>,
) -> Result<Json<Value>, AppError> {
    let (actor, scope) = guard_scoped(&state, &headers, permissions::CHANNEL_WRITE).await?;
    ensure_channel_owner(&state, id, &actor, scope).await?;
    if req.credential.trim().is_empty() {
        return Err(AppError::bad_request().with_param("credential"));
    }
    okapi_engine::credentials::validate_credential(&state.pg, &req.credential).await?;
    let meta = okapi_store::admin::channel_meta(&state.pg, id)
        .await?
        .ok_or_else(|| AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND))?;
    let credential =
        super::super::super::channel_credentials::normalize(&meta.provider, req.credential.trim())?;
    let outcome = okapi_store::admin::rotate_channel_credential(
        &state.pg,
        id,
        req.channel_key_id,
        &credential,
        state.master_key.as_deref(),
    )
    .await?;
    let channel_key_id = match outcome {
        okapi_store::admin::RotateOutcome::Rotated(key_id) => key_id,
        okapi_store::admin::RotateOutcome::NotFound => {
            return Err(AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND));
        }
        okapi_store::admin::RotateOutcome::Ambiguous => {
            return Err(AppError::bad_request().with_param("channel_key_id"));
        }
    };
    caches.invalidate_cache(okapi_engine::state::CacheInvalidation::Channels);
    audit(
        &state,
        &actor,
        "channel.rotate_credential",
        &id.to_string(),
        json!({ "channel_key_id": channel_key_id }),
    )
    .await;
    Ok(Json(
        json!({ "ok": true, "channel_key_id": channel_key_id }),
    ))
}
