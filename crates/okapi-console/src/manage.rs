//! 管理面 CRUD 补全（IMPLEMENTATION §11.6 接口面清单）。
//!
//! 与 `admin` 模块分工：`admin` 承载创建、单点动作与既有列表；本模块补齐资源管理闭环
//! ——**读列表、改、删、批量**，使管理后台可完整运维而不必直连数据库。
//!
//! 统一约定：
//! - 读走 `*_READ` 权限点，写沿用既有 `*_WRITE`；渠道读写继承 own/all 属主范围；
//! - 分页统一 `?limit=&offset=`（`super::query::PageQuery`），上限由 store 层 `Slice` 钳制；
//! - 不存在 → 404；被引用 → 409（error_code 指明占用方，前端渲染文案）；
//! - 写操作全量落 audit_logs；定价类变更回 `requires_publish` 提示需发布新 epoch。

use super::admin::{
    audit, ensure_channel_owner, ensure_pool_scope, guard, guard_scoped, guard_super_admin,
};
use super::query::{PageQuery, Query};
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use okapi_api::{codes, permissions};
use okapi_engine::ingress::Ingress;
use okapi_engine::state::AppState;
use okapi_kernel::error::AppError;
use okapi_kernel::extract::Json as ExtractJson;
use okapi_kernel::extract::Path;
use okapi_store::auth::PermScope;
use okapi_store::mutate::{self, UserAction};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

fn not_found() -> AppError {
    AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND)
}

// ---- 列表（模型配置 / 分组 / 套餐 / 兑换码 / 令牌 / 设置 / 权限点）----

pub async fn list_models(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<PageQuery>,
) -> Result<Json<Value>, AppError> {
    guard(&state, &headers, permissions::PRICING_READ).await?;
    let list =
        okapi_store::listing::list_models(&state.pg, q.keyword(), q.unpriced, q.slice()).await?;
    let base = okapi_kernel::pricing_loader::draft_base_price(&state.pg).await?;
    let published = okapi_kernel::pricing_loader::published_base_price(&state.pg, None).await?;
    Ok(Json(
        json!({ "data": list.page.data, "total": list.page.total, "unpriced": list.unpriced,
            "base_price_per_1m_micro": base, "published_base_price_per_1m_micro": published }),
    ))
}

pub async fn list_groups(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<PageQuery>,
) -> Result<Json<Value>, AppError> {
    guard(&state, &headers, permissions::PRICING_READ).await?;
    let page = okapi_store::listing::list_groups(&state.pg, q.slice()).await?;
    // 新建的分组要发布一次定价才进价簿，之前分配给用户、给 key 选都会被拒：列表上标出来
    if let Err(err) = okapi_engine::refresh_pricebook_if_newer(&state).await {
        tracing::warn!(error = %err, "列分组前刷新价簿失败，按当前价簿标注");
    }
    let book = state.pricebook.load();
    let data: Vec<Value> = page
        .data
        .into_iter()
        .map(|row| {
            let published = book.has_group(&okapi_domain::GroupCode::from(row.group_code.as_str()));
            let mut value = serde_json::to_value(row).unwrap_or_default();
            value["published"] = Value::Bool(published);
            value
        })
        .collect();
    Ok(Json(json!({ "data": data, "total": page.total })))
}

pub async fn list_plans(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<PageQuery>,
) -> Result<Json<Value>, AppError> {
    guard(&state, &headers, permissions::PRICING_READ).await?;
    let page = okapi_store::listing::list_plans(&state.pg, q.slice()).await?;
    Ok(Json(json!({ "data": page.data, "total": page.total })))
}

pub async fn list_redemptions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<PageQuery>,
) -> Result<Json<Value>, AppError> {
    guard(&state, &headers, permissions::PRICING_READ).await?;
    let page =
        okapi_store::listing::list_redemptions(&state.pg, q.batch, q.status, q.slice()).await?;
    Ok(Json(json!({ "data": page.data, "total": page.total })))
}

pub async fn list_keys(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<PageQuery>,
) -> Result<Json<Value>, AppError> {
    guard(&state, &headers, permissions::USER_READ).await?;
    let page =
        okapi_store::listing::list_api_keys(&state.pg, q.user_id, q.keyword(), q.slice()).await?;
    Ok(Json(json!({ "data": page.data, "total": page.total })))
}

/// 权限点清单（前端角色编辑器的选项来源，避免前端硬编码与后端漂移）。
pub async fn list_permissions(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, AppError> {
    guard(&state, &headers, permissions::ROLE_MANAGE).await?;
    Ok(Json(json!({ "data": permissions::ALL })))
}

/// 敏感设置键判定：列表接口只回"是否已配置"，明文永不出列表。
pub(super) fn is_secret_key(key: &str) -> bool {
    const NEEDLES: [&str; 7] = [
        "secret",
        "key",
        "token",
        "password",
        "webhook",
        "credential",
        // settings.smtp 对象内含密码（§11.27）
        "smtp",
    ];
    let lower = key.to_ascii_lowercase();
    lower == "notify_channels" || NEEDLES.iter().any(|n| lower.contains(n))
}

/// 列表与审计里代替密钥字段原值的占位串；写回时原样带回的占位串换成库里的原值。
pub(super) const REDACTED: &str = "********";

/// 设置值里的密钥字段：键名按 `_` / `-` / `.` 切段，含 secret / password / token / credential，
/// 或某一段就是 `key`（`key`、`secret_key`、`api_key`……；与前端 `containsSecret` 同一判据）。
/// 键名不像密钥、值却是带密钥字段的对象的设置（`payment_stripe` / `payment_epay` / `oauth_providers`）
/// 靠这条逐字段打码；按段而不是按子串，`max_tokens`、`invalid_keywords` 这类字段不会被误伤。
fn is_secret_field(name: &str) -> bool {
    name.to_ascii_lowercase()
        .split(['_', '-', '.'])
        .any(|segment| {
            matches!(
                segment,
                "key" | "secret" | "password" | "passwd" | "token" | "credential" | "credentials"
            )
        })
}

/// 把密钥字段的非空值换成 [`REDACTED`]，结构与其余字段原样保留（编辑表单照常回显非密钥字段）。
pub(super) fn redact_secret_fields(value: &Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(name, item)| {
                    let hidden = is_secret_field(name)
                        && !item.is_null()
                        && item.as_str().is_none_or(|text| !text.is_empty());
                    let out = if hidden {
                        Value::String(REDACTED.into())
                    } else {
                        redact_secret_fields(item)
                    };
                    (name.clone(), out)
                })
                .collect(),
        ),
        Value::Array(items) => Value::Array(items.iter().map(redact_secret_fields).collect()),
        other => other.clone(),
    }
}

/// 写回时：密钥字段仍是 [`REDACTED`] 的，换成库里同一位置的原值（表单没改密钥就原样保存）。
/// 数组里的对象按 `code` / `id` 认领原值（OAuth 提供方可能被增删、调序），没有标识的按下标；
/// 认领不到原值（新增条目、标识改了）返回 `Err`——密钥得重新填写，不能把占位串当密钥存进库。
pub(super) fn restore_redacted(incoming: Value, stored: Option<&Value>) -> Result<Value, ()> {
    match incoming {
        Value::Object(map) => {
            let mut out = serde_json::Map::with_capacity(map.len());
            for (name, item) in map {
                let previous = stored.and_then(|s| s.get(&name));
                let item = if is_secret_field(&name) && item.as_str() == Some(REDACTED) {
                    match previous {
                        Some(original) if !original.is_null() => original.clone(),
                        _ => return Err(()),
                    }
                } else {
                    restore_redacted(item, previous)?
                };
                out.insert(name, item);
            }
            Ok(Value::Object(out))
        }
        Value::Array(items) => {
            let stored_items = stored.and_then(Value::as_array);
            let identity = |item: &Value| {
                ["code", "id"]
                    .iter()
                    .find_map(|field| item.get(field).filter(|v| !v.is_null()).cloned())
            };
            items
                .into_iter()
                .enumerate()
                .map(|(index, item)| {
                    let previous = stored_items.and_then(|list| match identity(&item) {
                        Some(id) => list.iter().find(|old| identity(old).as_ref() == Some(&id)),
                        None => list.get(index),
                    });
                    restore_redacted(item, previous)
                })
                .collect::<Result<Vec<_>, _>>()
                .map(Value::Array)
        }
        other => Ok(other),
    }
}

pub async fn list_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, AppError> {
    guard(&state, &headers, permissions::SETTINGS_READ).await?;
    let rows = okapi_store::listing::list_settings(&state.pg).await?;
    let mut data: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            let secret = is_secret_key(&r.key);
            json!({
                "key": r.key,
                "value": if secret { Value::Null } else { redact_secret_fields(&r.value) },
                "is_secret": secret,
                "configured": !r.value.is_null(),
                "updated_by": r.updated_by,
                "updated_at": r.updated_at,
            })
        })
        .collect();
    let key = okapi_kernel::pricing_loader::BASE_PRICE_SETTING;
    let published = okapi_kernel::pricing_loader::published_base_price(&state.pg, None).await?;
    if let Some(row) = data.iter_mut().find(|r| r["key"] == key) {
        row["published_value"] = json!(published);
    } else {
        data.push(json!({ "key": key, "value": okapi_pricing::book::BASE_PRICE_PER_1M_MICRO,
            "published_value": published, "is_secret": false, "configured": false, "updated_at": null }));
    }
    if !data.iter().any(|r| r["key"] == "oauth_refresh_policy") {
        data.push(json!({"key":"oauth_refresh_policy",
            "value":okapi_kernel::policies::RefreshPolicy::default(),
            "is_secret":false,"configured":false,"updated_at":null}));
    }
    if !data
        .iter()
        .any(|r| r["key"] == crate::admin::settings::MONEY_DECIMAL_PLACES_SETTING)
    {
        data.push(json!({
            "key": crate::admin::settings::MONEY_DECIMAL_PLACES_SETTING,
            "value": crate::admin::settings::DEFAULT_MONEY_DECIMAL_PLACES,
            "is_secret": false,
            "configured": false,
            "updated_at": null,
        }));
    }
    Ok(Json(json!({ "data": data })))
}

// ---- 渠道（供应商接入）：更新 / 删除 / 批量 / 复制 ----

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
    pub pools: Option<Vec<super::admin::PoolMemberReq>>,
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
    State(state): State<AppState>,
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
            super::egress::validate_binding(&state, binding, &actor, scope).await?;
            let (affected, report) =
                okapi_store::egress::set_channels_binding(&state.pg, &req.ids, binding).await?;
            assignment = Some(report);
            affected
        }
        "set_pools" => {
            let raw_pools = req
                .pools
                .ok_or_else(|| AppError::bad_request().with_param("pools"))?;
            let members = super::admin::normalize_members(&state, raw_pools).await?;
            let valid_ids: Vec<i64> = sqlx::query_scalar(
                "SELECT id FROM channels WHERE id = ANY($1) AND deleted_at IS NULL",
            )
            .bind(&req.ids)
            .fetch_all(&state.pg)
            .await
            .map_err(okapi_store::StoreError::from)?;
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
            super::admin::ensure_cost_milli(req.cost_milli)?;
            mutate::batch_set_channel_schedule(&state.pg, &req.ids, req.priority, req.cost_milli)
                .await?
        }
        _ => return Err(AppError::bad_request().with_param("action")),
    };
    state.invalidate_cache(okapi_engine::state::CacheInvalidation::Channels);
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
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<i64>,
    ExtractJson(req): ExtractJson<DuplicateReq>,
) -> Result<Json<Value>, AppError> {
    let (actor, scope) = guard_scoped(&state, &headers, permissions::CHANNEL_WRITE).await?;
    ensure_channel_owner(&state, id, &actor, scope).await?;
    let name = super::identifiers::ensure_display_name("name", &req.name, 128)?;
    let new_id = mutate::duplicate_channel(&state.pg, id, name)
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

// ---- 定价配置：删除 ----

pub async fn delete_model(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(model): Path<String>,
) -> Result<Json<Value>, AppError> {
    let actor = guard(&state, &headers, permissions::PRICING_WRITE).await?;
    let prev = super::audit_snapshots::model_snapshot(&state.pg, &model).await;
    if !mutate::delete_model(&state.pg, &model).await? {
        return Err(not_found());
    }
    state.invalidate_cache(okapi_engine::state::CacheInvalidation::Models);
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

/// 渠道池列表：带渠道数与引用数，前端据此提示"被 N 个分组引用，先解绑"。
pub async fn list_pools(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<PageQuery>,
) -> Result<Json<Value>, AppError> {
    guard(&state, &headers, permissions::CHANNEL_READ).await?;
    let page = okapi_store::listing::list_pools(&state.pg, q.slice()).await?;
    Ok(Json(json!({
        "total": page.total,
        "data": page.data.iter().map(|r| json!({
            "pool_code": r.pool_code,
            "description": r.description,
            "routing_strategy": r.routing_strategy,
            "fallback_pool_code": r.fallback_pool_code,
            "policy": r.policy,
            "policy_version": r.policy_version,
            "builtin": r.pool_code == okapi_store::channels::DEFAULT_POOL,
            "channel_count": r.channel_count,
            "group_count": r.group_count,
            "key_count": r.key_count,
            "fallback_ref_count": r.fallback_ref_count,
        })).collect::<Vec<_>>()
    })))
}

/// 池详情：成员渠道（含覆盖）、能服务的模型并集、引用它的分组。
/// 分组抽屉据此把"分组 → 池 → 渠道 → 模型"三跳在一处展示，不必跨三个页面拼。
pub async fn pool_detail(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(code): Path<String>,
) -> Result<Json<Value>, AppError> {
    guard(&state, &headers, permissions::CHANNEL_READ).await?;
    let detail = okapi_store::listing::pool_detail(&state.pg, &code)
        .await?
        .ok_or_else(not_found)?;
    Ok(Json(json!(detail)))
}

// ---- 路由诊断（"为什么这个请求没有候选"）----

#[derive(Deserialize)]
pub struct DiagnoseQuery {
    pub model: String,
    /// 默认诊断 Chat Completions；必须与真实请求入口一致。
    #[serde(default)]
    ingress: Ingress,
    /// 按分组诊断（分组的 pool_code 决定可见范围）；缺省 = default 分组的池（即 default 池）。
    #[serde(default)]
    pub group: Option<String>,
    /// 直接钉住某池（模拟令牌 pool_override，优先于分组的池）。
    #[serde(default)]
    pub pool: Option<String>,
    /// 可选模拟客户端标识（如 `claude-code` / `zcode` / `unknown`），用于核对渠道级 `allowed_clients`。
    #[serde(default)]
    pub client: Option<String>,
}

/// key 静态淘汰原因（与生产过滤 `ck.status = 1 AND cooldown 过期 AND subset 允许 AND 出口可用`
/// 对应）。出口原因见 `DiagKey::egress_block`（§11.41）。
fn key_reason(
    status: i16,
    cooling: bool,
    subset_ok: bool,
    egress_block: Option<&str>,
) -> Option<&'static str> {
    match status {
        2 => Some("key_cooling"),
        3 => Some("key_rate_limited"),
        4 => Some("key_quota_exhausted"),
        5 => Some("key_banned"),
        6 => Some("key_invalid"),
        _ if cooling => Some("key_cooling"),
        _ if !subset_ok => Some("model_subset_mismatch"),
        _ => egress_block.map(|block| match block {
            "egress_cooling" => "egress_cooling",
            "egress_unassigned" => "egress_unassigned",
            _ => "egress_unavailable",
        }),
    }
}

/// 路由诊断：给定 模型 ×（分组 | 池），逐环回答"令牌→分组→池→渠道→key"
/// 每一跳的解析结果与淘汰原因。竞品共同的配置故障形态是"链路断在中间看不见"
/// （new-api FAQ '无可用渠道'三连查），本端点把三连查合成一次调用。
///
/// 幸存者集合直接复用生产查询 `candidates_for_model`——诊断口径与真实调度
/// 永不漂移；本函数只负责给"没进幸存者集合"的渠道/key 找出原因。
// 逐环线性拼装报告，拆分反而打断"模型→范围→渠道→兜底"的叙事
#[allow(clippy::too_many_lines)]
pub async fn diagnose_route(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<DiagnoseQuery>,
) -> Result<Json<Value>, AppError> {
    guard(&state, &headers, permissions::CHANNEL_READ).await?;
    let requested = q.model.trim();
    if requested.is_empty() {
        return Err(AppError::bad_request().with_param("model"));
    }
    let diag_client = q.client.as_deref().map(str::trim).filter(|s| !s.is_empty());
    if diag_client.is_some_and(|c| !okapi_kernel::clients::is_valid_client_id(c)) {
        return Err(AppError::bad_request().with_param("client"));
    }
    let effective_client = diag_client.map(|c| if c == "unknown" { "" } else { c });

    // 环节 1：模型身份（别名感知、不过滤 status——"已停用"与"不存在"是两种病）
    // 别名通配只认 `*`（与 okapi_store::channels::resolve_model 同一写法）
    let model_row = sqlx::query!(
        r#"
        SELECT m.model_name AS canonical, m.status, m.fallback_models,
               (p.model_id IS NOT NULL) AS "priced!"
        FROM models m
        LEFT JOIN model_pricing p ON p.model_id = m.id
        WHERE m.model_name = $1
           OR m.model_name = (
               SELECT target_model FROM model_aliases
               WHERE enabled AND (pattern = $1 OR $1 LIKE REPLACE(REPLACE(REPLACE(REPLACE(pattern, '\', '\\'), '%', '\%'), '_', '\_'), '*', '%'))
               ORDER BY (pattern = $1) DESC, priority DESC, pattern
               LIMIT 1
           )
        ORDER BY (m.model_name = $1) DESC
        LIMIT 1
        "#,
        requested
    )
    .fetch_optional(&state.pg)
    .await
    .map_err(okapi_store::StoreError::from)?;

    // 环节 2：分组 → 池（显式 pool 参数模拟令牌 pool_override，优先）；分组必有池，
    // 未给分组时按 default 池——与鉴权解析 COALESCE(override, group.pool, 'default') 同口径
    let group_row = if let Some(code) = q.group.as_deref().filter(|s| !s.is_empty()) {
        let row = sqlx::query!(
            r#"SELECT group_ratio::text AS "group_ratio!", pool_code
               FROM price_groups WHERE group_code = $1"#,
            code
        )
        .fetch_optional(&state.pg)
        .await
        .map_err(okapi_store::StoreError::from)?;
        Some(row.ok_or_else(|| not_found().with_param("group"))?)
    } else {
        None
    };
    let explicit_pool = q.pool.as_deref().filter(|s| !s.is_empty());
    let (pool_code, pool_source) = match (explicit_pool, group_row.as_ref()) {
        (Some(p), _) => (p.to_owned(), "param"),
        (None, Some(g)) => (g.pool_code.clone(), "group"),
        (None, None) => (okapi_store::channels::DEFAULT_POOL.to_owned(), "default"),
    };
    let pool_row = sqlx::query!(
        r#"SELECT routing_strategy, fallback_pool_code FROM channel_pools WHERE pool_code = $1"#,
        pool_code
    )
    .fetch_optional(&state.pg)
    .await
    .map_err(okapi_store::StoreError::from)?
    .ok_or_else(|| not_found().with_param("pool"))?;
    let routing_strategy = pool_row.routing_strategy;
    // 池链：主池 → 降级池（单跳）。候选与"为何被淘汰"都按链判定
    let mut pool_chain: Vec<String> = vec![pool_code.clone()];
    if let Some(fb) = pool_row.fallback_pool_code.filter(|fb| *fb != pool_code) {
        pool_chain.push(fb);
    }
    let chain_refs: Vec<&str> = pool_chain.iter().map(String::as_str).collect();

    // 模型不存在时 canonical 无从谈起，直接短路（渠道环节无意义）
    let Some(model_row) = model_row else {
        return Ok(Json(json!({
            "model": {"requested": requested, "canonical": null, "active": false,
                       "priced": false, "via_alias": false, "fallback_models": []},
            "scope": {"group_code": q.group, "group_ratio": group_row.map(|g| g.group_ratio),
                       "pool_code": pool_code, "pool_source": pool_source,
                       "pool_chain": pool_chain, "routing_strategy": routing_strategy},
            "ingress": q.ingress, "endpoint": q.ingress.endpoint(), "available_endpoints": [],
            "client": diag_client,
            "channels": [], "candidates": 0,
            "verdict": "model_not_found", "fallbacks": []
        })));
    };
    let canonical = model_row.canonical;
    let active = model_row.status == 1;
    let fallback_chain: Vec<String> =
        serde_json::from_value(model_row.fallback_models).unwrap_or_default();

    // 环节 3：渠道与 key 全集（不过滤）+ 生产口径的幸存者集合
    let channels = okapi_store::channels::diagnose_channels(&state.pg, &canonical).await?;
    let channel_ids: Vec<i64> = channels.iter().map(|ch| ch.channel_id).collect();
    let allowed_clients_map: std::collections::HashMap<i64, Vec<String>> = if channel_ids.is_empty()
    {
        std::collections::HashMap::new()
    } else {
        sqlx::query_as::<_, (i64, Option<Value>)>(
            "SELECT id, settings -> 'allowed_clients' FROM channels WHERE id = ANY($1)",
        )
        .bind(&channel_ids)
        .fetch_all(&state.pg)
        .await
        .map_err(okapi_store::StoreError::from)?
        .into_iter()
        .map(|(id, val)| {
            let list: Vec<String> = val
                .filter(|v| !v.is_null())
                .and_then(|v| serde_json::from_value(v).ok())
                .unwrap_or_default();
            (id, list)
        })
        .collect()
    };
    let raw = okapi_store::channels::candidates_for_model(
        &state.pg,
        &canonical,
        &chain_refs,
        state.master_key.as_deref(),
    )
    .await
    .map_err(AppError::from)?;
    let available_endpoints = Ingress::available_endpoints(&raw, &canonical);
    let ingress_ok_count = raw
        .iter()
        .filter(|c| q.ingress.accepts(c, &canonical))
        .count();
    let survivors: std::collections::HashSet<i64> = raw
        .iter()
        .filter(|c| q.ingress.accepts(c, &canonical))
        .filter(|c| effective_client.is_none_or(|ct| c.allows_client(ct)))
        .map(|c| c.channel_key_id)
        .collect();

    let now = chrono::Utc::now();
    let channel_reports: Vec<Value> = channels
        .iter()
        .map(|ch| {
            let allowed_clients = allowed_clients_map
                .get(&ch.channel_id)
                .cloned()
                .unwrap_or_default();
            let excluded = if ch.status != 1 {
                Some("channel_disabled")
            } else if ch.pools.is_empty() {
                // 孤儿：不在任何池里，对谁都不可达——这是"渠道只服务它所在的池"的直接后果
                Some("orphan_channel")
            } else if !ch.pools.iter().any(|c| pool_chain.contains(c)) {
                Some("not_in_pool")
            } else if raw.iter().any(|c| c.channel_id == ch.channel_id)
                && !raw
                    .iter()
                    .any(|c| c.channel_id == ch.channel_id && q.ingress.accepts(c, &canonical))
            {
                Some(codes::UNSUPPORTED_ENDPOINT)
            } else if let Some(ct) = effective_client
                && raw
                    .iter()
                    .any(|c| c.channel_id == ch.channel_id && q.ingress.accepts(c, &canonical))
                && !okapi_kernel::clients::client_is_allowed(ct, &allowed_clients)
            {
                Some(codes::CLIENT_NOT_ALLOWED)
            } else {
                None
            };
            // 经降级池才可见的渠道单独标注：正常时它不接流量
            let via_fallback =
                excluded.is_none() && !ch.pools.contains(&pool_code) && pool_chain.len() > 1;
            let keys: Vec<Value> = ch
                .keys
                .iter()
                .map(|k| {
                    let cooling = k.cooldown_until.is_some_and(|t| t > now);
                    let reason =
                        key_reason(k.status, cooling, k.subset_ok, k.egress_block.as_deref())
                            .or(excluded);
                    json!({
                        "key_id": k.key_id,
                        "status": k.status,
                        "cooldown_until": k.cooldown_until,
                        "weight": k.weight,
                        "ok": survivors.contains(&k.key_id),
                        "reason": reason,
                        "caps": {"rpm": k.rpm_limit, "daily_spend_micro": k.daily_spend_cap_micro,
                                  "concurrency": k.max_concurrency},
                    })
                })
                .collect();
            json!({
                "channel_id": ch.channel_id, "name": &ch.name, "provider": &ch.provider,
                "status": ch.status, "priority": ch.priority, "pools": &ch.pools,
                "allowed_clients": allowed_clients,
                "via_fallback": via_fallback,
                "excluded": excluded, "keys": keys,
            })
        })
        .collect();
    let candidates = survivors.len();

    // 环节 4：降级链逐环可投性预览（与网关 fallback_billing 同判据：存在且启用 + 有价 + 有候选）
    let mut fallbacks: Vec<Value> = Vec::new();
    for fb in &fallback_chain {
        let resolved = okapi_store::channels::resolve_model(&state.pg, fb).await?;
        let entry = if let Some(m) = resolved {
            let priced = sqlx::query_scalar!(
                r#"SELECT EXISTS(
                       SELECT 1 FROM model_pricing p JOIN models m ON m.id = p.model_id
                       WHERE m.model_name = $1
                   ) AS "e!""#,
                m.canonical
            )
            .fetch_one(&state.pg)
            .await
            .map_err(okapi_store::StoreError::from)?;
            let fb_raw = okapi_store::channels::candidates_for_model(
                &state.pg,
                &m.canonical,
                &chain_refs,
                state.master_key.as_deref(),
            )
            .await
            .map_err(AppError::from)?;
            let fb_ingress = fb_raw
                .iter()
                .filter(|c| q.ingress.accepts(c, &m.canonical))
                .count();
            let fb_candidates = fb_raw
                .iter()
                .filter(|c| q.ingress.accepts(c, &m.canonical))
                .filter(|c| effective_client.is_none_or(|ct| c.allows_client(ct)))
                .count();
            let reason = if !priced {
                Some("unpriced")
            } else if fb_ingress == 0 && !fb_raw.is_empty() {
                Some(codes::UNSUPPORTED_ENDPOINT)
            } else if fb_candidates == 0 && fb_ingress > 0 {
                Some(codes::CLIENT_NOT_ALLOWED)
            } else if fb_candidates == 0 {
                Some("no_available_channel")
            } else {
                None
            };
            json!({"model": m.canonical, "viable": priced && fb_candidates > 0,
                    "candidates": fb_candidates, "reason": reason})
        } else {
            json!({"model": fb, "viable": false, "candidates": 0, "reason": "missing_or_disabled"})
        };
        fallbacks.push(entry);
    }

    let verdict = if !active {
        "model_disabled"
    } else if !model_row.priced {
        "model_unpriced"
    } else if channels.is_empty() {
        "no_channel_serves_model"
    } else if ingress_ok_count == 0 && !raw.is_empty() {
        codes::UNSUPPORTED_ENDPOINT
    } else if candidates == 0 && ingress_ok_count > 0 {
        codes::CLIENT_NOT_ALLOWED
    } else if candidates == 0 {
        "no_available_channel"
    } else {
        "ok"
    };

    Ok(Json(json!({
        "model": {"requested": requested, "canonical": canonical, "active": active,
                   "priced": model_row.priced, "via_alias": canonical != requested,
                   "fallback_models": fallback_chain},
        "scope": {"group_code": q.group, "group_ratio": group_row.map(|g| g.group_ratio),
                   "pool_code": pool_code, "pool_source": pool_source,
                   "pool_chain": pool_chain, "routing_strategy": routing_strategy},
        "channels": channel_reports,
        "ingress": q.ingress,
        "endpoint": q.ingress.endpoint(),
        "available_endpoints": available_endpoints,
        "client": diag_client,
        "candidates": candidates,
        "verdict": verdict,
        "fallbacks": fallbacks,
    })))
}

pub async fn delete_pool(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(code): Path<String>,
) -> Result<Json<Value>, AppError> {
    let (actor, scope) = guard_scoped(&state, &headers, permissions::CHANNEL_WRITE).await?;
    // 与 upsert_pool 同口径：池成员关系只有 all 范围能写，删除连带 CASCADE 清空成员
    ensure_pool_scope(scope)?;
    let prev = super::audit_snapshots::pool_snapshot(&state.pg, &code).await;
    if !mutate::delete_channel_pool(&state.pg, &code).await? {
        return Err(not_found());
    }
    state.invalidate_cache(okapi_engine::state::CacheInvalidation::Pools);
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
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(code): Path<String>,
) -> Result<Json<Value>, AppError> {
    let actor = guard(&state, &headers, permissions::PRICING_WRITE).await?;
    let prev = super::audit_snapshots::group_snapshot(&state.pg, &code).await;
    if !mutate::delete_price_group(&state.pg, &code).await? {
        return Err(not_found());
    }
    state.sched.auth_flush().await;
    state.invalidate_cache(okapi_engine::state::CacheInvalidation::Pools);
    let published_epoch = if actor.has_permission(permissions::PRICING_PUBLISH) {
        super::admin::publish_group_delta(
            &state,
            actor.actor_user_id(),
            super::admin::GroupDelta::Delete { group_code: &code },
        )
        .await?
    } else {
        None
    };
    let requires_publish = super::admin::fresh_pricebook(&state)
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
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(code): Path<String>,
) -> Result<Json<Value>, AppError> {
    let actor = guard(&state, &headers, permissions::PRICING_WRITE).await?;
    let prev = super::audit_snapshots::plan_snapshot(&state.pg, &code).await;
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
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(batch): Path<Uuid>,
) -> Result<Json<Value>, AppError> {
    let actor = guard(&state, &headers, permissions::PRICING_WRITE).await?;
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
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(code): Path<String>,
) -> Result<Json<Value>, AppError> {
    // 角色变更强制 super_admin（与 create_role 同策略，防提权链）
    let actor = guard_super_admin(&state, &headers).await?;
    let prev = super::audit_snapshots::role_snapshot(&state.pg, &code).await;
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
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(code): Path<String>,
    ExtractJson(req): ExtractJson<RuleToggleReq>,
) -> Result<Json<Value>, AppError> {
    let actor = guard(&state, &headers, permissions::PRICING_WRITE).await?;
    let prev = super::audit_snapshots::rule_snapshot(&state.pg, &code).await;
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

// ---- 用户与令牌管理 ----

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
    State(state): State<AppState>,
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
    let prev = super::audit_snapshots::user_snapshot(&state.pg, id).await;
    super::user_management::apply(&state, &actor, id, action).await?;
    let after = super::audit_snapshots::user_snapshot(&state.pg, id).await;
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

#[cfg(test)]
mod tests {
    use super::{REDACTED, is_secret_key, redact_secret_fields, restore_redacted};
    use serde_json::json;

    /// 真实的收款 / 登录配置键名不像密钥（`payment_stripe` 等），密钥在值里：逐字段打码，其余字段照常回显。
    #[test]
    fn secret_fields_inside_real_setting_values_are_redacted() {
        for key in ["payment_stripe", "payment_epay", "oauth_providers"] {
            assert!(
                !is_secret_key(key),
                "{key} 走逐字段打码，不整键隐藏（编辑表单要回显非密钥字段）"
            );
        }
        let stripe = json!({"secret_key": "sk_live_x", "webhook_secret": "whsec_x", "api_base": "https://api.stripe.com"});
        assert_eq!(
            redact_secret_fields(&stripe),
            json!({"secret_key": REDACTED, "webhook_secret": REDACTED, "api_base": "https://api.stripe.com"})
        );
        let epay = json!({"gateway_url": "https://pay.example", "pid": "1001", "key": "md5-key", "usd_to_cny_milli": 7000});
        assert_eq!(
            redact_secret_fields(&epay),
            json!({"gateway_url": "https://pay.example", "pid": "1001", "key": REDACTED, "usd_to_cny_milli": 7000})
        );
        let oauth =
            json!([{"code": "github", "client_id": "Iv1.abc", "client_secret": "gh-secret"}]);
        assert_eq!(
            redact_secret_fields(&oauth),
            json!([{"code": "github", "client_id": "Iv1.abc", "client_secret": REDACTED}])
        );
        // 没配的密钥照实显示为空，前端据此提示「未配置」
        let unset = json!({"secret_key": "", "webhook_secret": null});
        assert_eq!(redact_secret_fields(&unset), unset);
        // 按段判定：这些不是密钥
        let policy = json!({"invalid_keywords": ["k"], "quota_keywords": [], "max_tokens": 5, "local_tokens": {"cap": 1},
                            "keys": 2, "monkey": "m", "count_tokens_betas": ["a"]});
        assert_eq!(redact_secret_fields(&policy), policy);
    }

    /// 写回：占位串换成原值，改了的密钥照新值存；OAuth 提供方调序后按 `code` 认领；认领不到的占位串拒收。
    #[test]
    fn redacted_placeholders_are_restored_on_write() {
        let stored = json!({"secret_key": "sk_live_x", "webhook_secret": "whsec_x", "api_base": "https://a"});
        let back =
            json!({"secret_key": REDACTED, "webhook_secret": "whsec_new", "api_base": "https://b"});
        assert_eq!(
            restore_redacted(back, Some(&stored)),
            Ok(
                json!({"secret_key": "sk_live_x", "webhook_secret": "whsec_new", "api_base": "https://b"})
            )
        );
        let stored = json!([
            {"code": "github", "client_id": "a", "client_secret": "gh"},
            {"code": "discord", "client_id": "b", "client_secret": "dc"},
        ]);
        let reordered = json!([
            {"code": "discord", "client_id": "b", "client_secret": REDACTED},
            {"code": "github", "client_id": "a2", "client_secret": REDACTED},
        ]);
        assert_eq!(
            restore_redacted(reordered, Some(&stored)),
            Ok(json!([
                {"code": "discord", "client_id": "b", "client_secret": "dc"},
                {"code": "github", "client_id": "a2", "client_secret": "gh"},
            ]))
        );
        let added = json!([{"code": "linuxdo", "client_id": "c", "client_secret": REDACTED}]);
        assert_eq!(
            restore_redacted(added, Some(&stored)),
            Err(()),
            "新增条目没有原值可认领"
        );
        assert_eq!(
            restore_redacted(json!({"key": REDACTED}), None),
            Err(()),
            "库里没有这项设置时，占位串不能当密钥存"
        );
        assert_eq!(
            restore_redacted(json!({"key": REDACTED}), Some(&json!({"key": null}))),
            Err(())
        );
        // 非密钥字段恰好是占位串的，原样保存
        assert_eq!(
            restore_redacted(json!({"pid": REDACTED}), None),
            Ok(json!({"pid": REDACTED}))
        );
    }

    #[test]
    fn secret_keys_are_detected_case_insensitively() {
        for key in [
            "epay_key",
            "STRIPE_SECRET",
            "notify_webhook_url",
            "oauth.github.client_secret",
            "turnstile_secret_key",
            "channel_credential",
            "smtp",
            "notify_channels",
        ] {
            assert!(is_secret_key(key), "{key} 必须被识别为敏感键");
        }
        for key in ["site_name", "mcp_write_enabled", "retention_days"] {
            assert!(!is_secret_key(key), "{key} 不应被误判");
        }
    }
}
