//! 渠道管理：创建 / 列表 / 启停 / 置顶 / 软删；池归属、局部更新、用量与凭证轮换拆分在同名子模块。

mod pools;
mod update;
mod usage;

pub use self::pools::{PoolMemberReq, SetPoolsReq, set_channel_pools};
pub(crate) use self::pools::{ensure_pool_scope, normalize_members};
pub use self::update::{PatchChannelReq, update_channel};
pub use self::usage::{
    ChannelUsageQuery, RotateCredentialReq, channel_providers, channel_usage,
    rotate_channel_credential,
};

use super::super::query::{PageQuery, Query};
use super::{audit, ensure_channel_owner, ensure_provider_api_base, guard_scoped};
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use okapi_api::{codes, permissions};
use okapi_engine::state::CacheInvalidator;
use okapi_kernel::state::CoreState;
use okapi_kernel::error::AppError;
use okapi_kernel::extract::{Json as ExtractJson, Path};
use okapi_store::auth::PermScope;
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
pub struct CreateChannelReq {
    pub name: String,
    #[serde(default = "default_provider")]
    pub provider: String,
    #[serde(default)]
    pub api_base: String,
    pub credential: String,
    pub models: Vec<String>,
    /// Omitted: the provider's default (subscription accounts trust what the vendor reports).
    #[serde(default)]
    pub trust_upstream_usage: Option<bool>,
    /// The same optional settings are accepted by subscription authorization.
    #[serde(flatten)]
    pub options: super::super::channel_creation::Options,
}

/// 相对成本系数取值域：0（免费）～ 100×官方价，负数与离谱值都是手滑。
pub(crate) fn ensure_cost_milli(value: Option<i64>) -> Result<(), AppError> {
    match value {
        Some(v) if !(0..=100_000).contains(&v) => {
            Err(AppError::bad_request().with_param("cost_milli"))
        }
        _ => Ok(()),
    }
}

pub(crate) fn ensure_max_concurrency(value: Option<i32>) -> Result<(), AppError> {
    if value.is_some_and(|cap| cap <= 0) {
        return Err(AppError::bad_request().with_param("max_concurrency"));
    }
    Ok(())
}

fn default_provider() -> String {
    "openai".to_owned()
}

/// 渠道的模型清单入库前规整：每项去首尾空白、空项拒绝（400 `models`）、重复项去掉（保持首次出现的顺序）。
/// 带空白的模型名永远匹配不上请求里的名字，渠道看起来配好了却不接这个模型。
pub(crate) fn normalize_models(raw: &[String]) -> Result<Vec<String>, AppError> {
    let mut models: Vec<String> = Vec::with_capacity(raw.len());
    for model in raw {
        let model = model.trim();
        if model.is_empty() {
            return Err(AppError::bad_request().with_param("models"));
        }
        if !models.iter().any(|known| known == model) {
            models.push(model.to_owned());
        }
    }
    Ok(models)
}

pub async fn create_channel(
    State(state): State<CoreState>,
    State(caches): State<CacheInvalidator>,
    headers: HeaderMap,
    ExtractJson(req): ExtractJson<CreateChannelReq>,
) -> Result<Json<Value>, AppError> {
    let (actor, scope) = guard_scoped(&state, &headers, permissions::CHANNEL_WRITE).await?;
    let Some(descriptor) = okapi_providers::registry::lookup(&req.provider) else {
        return Err(AppError::bad_request().with_param("provider"));
    };
    let trust_upstream_usage = req
        .trust_upstream_usage
        .unwrap_or(descriptor.trusts_reported_usage());
    let api_base =
        super::super::channel_creation::endpoint(&state, &req.provider, Some(&req.api_base))
            .await?;
    ensure_provider_api_base(&req.provider, Some(api_base))?;
    okapi_engine::credentials::validate_credential(&state.pg, &req.credential).await?;
    let prepared =
        super::super::channel_creation::prepare(&state, &req.provider, req.options, scope).await?;
    super::super::egress::validate_binding(&state, &prepared.egress, &actor, scope).await?;
    let credential = super::super::channel_credentials::normalize(&req.provider, &req.credential)?;
    let name = super::super::identifiers::ensure_display_name("name", &req.name, 128)?;
    let models = normalize_models(&req.models)?;
    if models.is_empty() {
        return Err(AppError::bad_request().with_param("models"));
    }
    let models: Vec<&str> = models.iter().map(String::as_str).collect();
    let (channel_id, channel_key_id) = okapi_store::provision::create_channel_configured(
        &state.pg,
        okapi_store::provision::ChannelCreate {
            name,
            provider: &req.provider,
            api_base,
            credential: &credential,
            models: &models,
            trust_upstream_usage,
            owner_id: Some(actor.actor_user_id()),
            settings: Some(&prepared.settings),
            priority: prepared.priority,
            max_concurrency: prepared.max_concurrency,
            cost_milli: prepared.cost_milli,
            pools: Some(&prepared.pools),
            egress: Some(&prepared.egress),
            egress_preassigned: None,
        },
        state.master_key.as_deref(),
    )
    .await?;
    let pool_codes: Vec<&str> = prepared
        .pools
        .iter()
        .map(|member| member.pool_code.as_str())
        .collect();
    caches.invalidate_cache(okapi_engine::state::CacheInvalidation::Channels);
    audit(
        &state,
        &actor,
        "channel.create",
        &channel_id.to_string(),
        json!({ "name": name, "provider": req.provider, "models": models, "pools": pool_codes,
                "egress": prepared.egress }),
    )
    .await;
    Ok(Json(
        json!({ "channel_id": channel_id, "channel_key_id": channel_key_id }),
    ))
}

/// 订阅 OAuth key（§11.38）的列表附加字段：access token 到期、刷新健康度、能否刷新、
/// 账号邮箱、订阅档位。只对 credential_kind=1 解密。
async fn oauth_key_extras(
    state: &CoreState,
    keys: &[okapi_store::admin::ChannelKeyRow],
    providers: &std::collections::HashMap<i64, &str>,
) -> std::collections::HashMap<i64, serde_json::Map<String, Value>> {
    let oauth_keys: Vec<&okapi_store::admin::ChannelKeyRow> = keys
        .iter()
        .filter(|k| k.credential_kind == okapi_store::admin::CREDENTIAL_KIND_OAUTH)
        .collect();
    if oauth_keys.is_empty() {
        return std::collections::HashMap::new();
    }
    let oauth_ids: Vec<i64> = oauth_keys.iter().map(|k| k.id).collect();
    // 健康度（单管道）与密文解封（单条 ANY($1)）并行批量拉齐，消除逐 key 串行 N+1。
    let (mut health_map, decrypted_res) = tokio::join!(
        okapi_engine::credentials::health::read_many(state, &oauth_ids),
        okapi_store::admin::read_key_credentials(
            &state.pg,
            &oauth_ids,
            state.master_key.as_deref()
        ),
    );
    let decrypted = decrypted_res.unwrap_or_default();
    let plan_inputs: Vec<(i64, &str, &str)> = oauth_keys
        .iter()
        .filter_map(|k| {
            let provider = providers.get(&k.channel_id).copied()?;
            let plain = decrypted.get(&k.id).map(String::as_str)?;
            Some((k.id, provider, plain))
        })
        .collect();
    let mut account_plans =
        okapi_engine::account_control::quota::plan_many(state, &plan_inputs).await;

    let mut extras = std::collections::HashMap::with_capacity(oauth_keys.len());
    for k in oauth_keys {
        let mut fields = serde_json::Map::new();
        if let Some(health) = health_map.remove(&k.id) {
            fields.insert(
                "oauth_refresh".into(),
                serde_json::to_value(health).unwrap_or_default(),
            );
        }
        if let Some(plain) = decrypted.get(&k.id)
            && let Some(cred) = okapi_store::credential::OAuthCredential::parse(plain)
        {
            if cred.expires_at > 0 {
                fields.insert("credential_expires_at".into(), json!(cred.expires_at));
            }
            fields.insert("oauth_refreshable".into(), json!(cred.can_refresh()));
            if let Some(label) = cred.account_label {
                fields.insert("account_label".into(), json!(label));
            }
            if let Some(plan) = account_plans.remove(&k.id) {
                fields.insert("account_plan".into(), json!(plan));
            }
        }
        extras.insert(k.id, fields);
    }
    extras
}

/// GET /admin/channels：`?q=`（名称 / 地址）、`provider`、`status`、`issue` 过滤，`limit/offset` 切片；
/// 默认每页 20 条；需要全部渠道的调用方按 total 逐页读取。
pub async fn list_channels(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Query(q): Query<PageQuery>,
) -> Result<Json<Value>, AppError> {
    let (actor, scope) = guard_scoped(&state, &headers, permissions::CHANNEL_READ).await?;
    let owner_filter = match scope {
        PermScope::Own => Some(actor.actor_user_id()),
        PermScope::All | PermScope::Denied => None,
    };
    let issue = q.issue.as_deref();
    if !matches!(issue, None | Some("no_key" | "auto_disabled")) {
        return Err(AppError::bad_request().with_param("issue"));
    }
    let list = okapi_store::admin::list_channels(
        &state.pg,
        okapi_store::admin::ChannelFilter {
            owner: owner_filter,
            query: q.keyword(),
            provider: q.provider(),
            status: q.status,
            issue,
        },
        q.slice(),
    )
    .await?;
    // key 与最近测活结果都只取本页渠道：渠道已切片，附属数据再整表拉就白分页了
    let ids: Vec<i64> = list.page.data.iter().map(|c| c.id).collect();
    let keys = okapi_store::admin::list_channel_keys_for(&state.pg, &ids).await?;
    let providers: std::collections::HashMap<i64, &str> = list
        .page
        .data
        .iter()
        .map(|c| (c.id, c.provider.as_str()))
        .collect();
    // OAuth 附加字段 + 最近测活 + 最近余额三路并行拉齐，减少列表页整体尾延迟
    let (mut oauth_extras, mut last_tests, mut last_balances) = tokio::join!(
        oauth_key_extras(&state, &keys, &providers),
        state.sched.channel_test_get_many(&ids),
        state.sched.channel_balance_get_many(&ids),
    );
    let write_scope = actor.permission_scope(permissions::CHANNEL_WRITE);
    let data: Vec<Value> = list
        .page
        .data
        .into_iter()
        .map(|c| {
            let can_write = match write_scope {
                PermScope::All => true,
                PermScope::Own => c.owner_id == Some(actor.actor_user_id()),
                PermScope::Denied => false,
            };
            let keys: Vec<Value> = keys
                .iter()
                .filter(|k| k.channel_id == c.id)
                .map(|k| {
                    let mut v = serde_json::to_value(k).unwrap_or_default();
                    if let (Some(extras), Some(obj)) =
                        (oauth_extras.remove(&k.id), v.as_object_mut())
                    {
                        obj.extend(extras);
                    }
                    v
                })
                .collect();
            json!({
                "id": c.id, "name": c.name, "provider": c.provider,
                "can_write": can_write,
                "api_base": c.api_base, "status": c.status, "priority": c.priority,
                "pinned": c.pinned_at.is_some(),
                "pinned_at": c.pinned_at,
                "models": c.models, "model_mapping": c.model_mapping,
                "capabilities": c.capabilities,
                "trust_upstream_usage": c.trust_upstream_usage,
                // 列表也带池：空数组 = 孤儿渠道（对谁都不可达），列表页要能一眼看见
                "pools": c.pools,
                "pool_members": c.pool_members,
                "cost_milli": c.cost_milli,
                // 编辑抽屉以列表行为初始值，保存时整体回写 settings；缺了它，改任意字段
                // 都会把请求风格、账号控制、代理等高级设置一并清空。
                "settings": c.settings,
                // 出口绑定（§11.41）；keys[].egress_proxy_id 是固定分配的结果
                "egress": okapi_store::egress::Binding::from_columns(
                    c.egress_mode.as_deref(),
                    c.egress_proxy_id,
                    c.egress_group_code.clone(),
                ),
                "keys": keys,
                "last_test": last_tests.remove(&c.id),
                "last_balance": last_balances.remove(&c.id),
            })
        })
        .collect();
    Ok(Json(
        json!({ "data": data, "total": list.page.total, "enabled": list.enabled }),
    ))
}

#[derive(Deserialize)]
pub struct SetStatusReq {
    pub status: i16,
}

pub async fn set_channel_status(
    State(state): State<CoreState>,
    State(caches): State<CacheInvalidator>,
    headers: HeaderMap,
    Path(id): Path<i64>,
    ExtractJson(req): ExtractJson<SetStatusReq>,
) -> Result<Json<Value>, AppError> {
    let (actor, scope) = guard_scoped(&state, &headers, permissions::CHANNEL_WRITE).await?;
    if !matches!(req.status, 1 | 2) {
        return Err(AppError::bad_request());
    }
    ensure_channel_owner(&state, id, &actor, scope).await?;
    let prev = super::super::audit_snapshots::channel_snapshot(&state.pg, id).await;
    let hit = okapi_store::admin::set_channel_status(&state.pg, id, req.status).await?;
    if !hit {
        return Err(AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND));
    }
    caches.invalidate_cache(okapi_engine::state::CacheInvalidation::Channels);
    audit(
        &state,
        &actor,
        "channel.set_status",
        &id.to_string(),
        json!({
            "name": prev.as_ref().and_then(|v| v.get("name")),
            "status": req.status,
            "before": { "status": prev.as_ref().and_then(|v| v.get("status")) },
            "after": { "status": req.status },
        }),
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct SetPinnedReq {
    pub pinned: bool,
}

/// POST /admin/channels/{id}/pin：管理端渠道列表置顶 / 取消置顶（不影响路由调度优先级）。
pub async fn set_channel_pinned(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Path(id): Path<i64>,
    ExtractJson(req): ExtractJson<SetPinnedReq>,
) -> Result<Json<Value>, AppError> {
    let (actor, scope) = guard_scoped(&state, &headers, permissions::CHANNEL_WRITE).await?;
    ensure_channel_owner(&state, id, &actor, scope).await?;
    let Some(pinned_at) = okapi_store::admin::set_channel_pinned(&state.pg, id, req.pinned).await?
    else {
        return Err(AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND));
    };
    audit(
        &state,
        &actor,
        "channel.set_pinned",
        &id.to_string(),
        json!({ "pinned": req.pinned }),
    )
    .await;
    Ok(Json(json!({
        "ok": true,
        "pinned": pinned_at.is_some(),
        "pinned_at": pinned_at,
    })))
}

/// DELETE /admin/channels/{id}：软删除并停用其下 key（历史账单按 channel_id 仍可回溯），与批量删除同口径。
pub async fn delete_channel(
    State(state): State<CoreState>,
    State(caches): State<CacheInvalidator>,
    headers: HeaderMap,
    Path(id): Path<i64>,
) -> Result<Json<Value>, AppError> {
    let (actor, scope) = guard_scoped(&state, &headers, permissions::CHANNEL_WRITE).await?;
    ensure_channel_owner(&state, id, &actor, scope).await?;
    let prev = super::super::audit_snapshots::channel_snapshot(&state.pg, id).await;
    if !okapi_store::mutate::delete_channel(&state.pg, id).await? {
        return Err(AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND));
    }
    caches.invalidate_cache(okapi_engine::state::CacheInvalidation::Channels);
    let deleted = prev.map(|v| {
        json!({
            "name": v["name"],
            "provider": v["provider"],
            "api_base": v["api_base"],
            "status": v["status"],
            "models_count": v["models_count"],
        })
    });
    audit(
        &state,
        &actor,
        "channel.delete",
        &id.to_string(),
        json!({ "deleted": deleted }),
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}
