//! 渠道池成员关系校验与覆盖式写入（`/admin/channels/{id}/pools`）。

use super::super::{audit, ensure_channel_owner, guard_scoped};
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

/// 池成员写入形态：`"vip"` 或 `{"pool_code":"vip","priority_override":5,"weight_override":2}`。
/// 字符串形态保留是为了老客户端与测试脚本不用改。
#[derive(Deserialize)]
#[serde(untagged)]
pub enum PoolMemberReq {
    Code(String),
    Full(okapi_store::admin::PoolMember),
}

impl PoolMemberReq {
    fn into_member(self) -> okapi_store::admin::PoolMember {
        match self {
            Self::Code(pool_code) => okapi_store::admin::PoolMember {
                pool_code,
                ..Default::default()
            },
            Self::Full(m) => m,
        }
    }
}

/// 池成员关系只有 all 范围能写。池是全站共享的选路单元、没有属主：own 范围管的是"自己的渠道"，
/// 若能把它挂进 default（或付费分组的池、带最高优先级覆盖），几秒后全站请求就路由到它的
/// api_base——prompt 与响应全量外泄。own 范围建的渠道因此是孤儿，由 all 范围管理员审过再入池。
pub(crate) fn ensure_pool_scope(scope: PermScope) -> Result<(), AppError> {
    if scope == PermScope::All {
        Ok(())
    } else {
        Err(
            AppError::new(StatusCode::FORBIDDEN, codes::PERMISSION_DENIED)
                .with_param("pools_require_all_scope"),
        )
    }
}

/// 池成员列表归一化：去空白、去重、校验角色/标签/模型过滤与池存在（不存在回 404 而非让 FK 报 500）。
pub(crate) async fn normalize_members(
    state: &CoreState,
    reqs: Vec<PoolMemberReq>,
) -> Result<Vec<okapi_store::admin::PoolMember>, AppError> {
    let mut members: Vec<okapi_store::admin::PoolMember> = Vec::new();
    for r in reqs {
        let m = r.into_member();
        let pool_code = m.pool_code.trim();
        if pool_code.is_empty() || members.iter().any(|x| x.pool_code == pool_code) {
            continue;
        }
        let role = m.role.trim();
        let role = if role.is_empty() { "primary" } else { role };
        if !okapi_domain::pool_policy::VALID_MEMBER_ROLES.contains(&role) {
            return Err(AppError::bad_request().with_param("role"));
        }
        let tags = normalize_tags(&m.tags)?;
        let model_filter = m
            .model_filter
            .as_deref()
            .map(normalize_model_filter)
            .transpose()?;
        members.push(okapi_store::admin::PoolMember {
            pool_code: pool_code.to_owned(),
            priority_override: m.priority_override,
            weight_override: m.weight_override,
            role: role.to_owned(),
            enabled: m.enabled,
            tags,
            model_filter,
        });
    }
    let codes: Vec<String> = members.iter().map(|m| m.pool_code.clone()).collect();
    let known = okapi_store::admin::existing_pool_codes(&state.pg, &codes).await?;
    if let Some(missing) = codes.iter().find(|c| !known.contains(c)) {
        return Err(
            AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND).with_param(missing.clone())
        );
    }
    Ok(members)
}

fn normalize_tags(raw: &[String]) -> Result<Vec<String>, AppError> {
    if raw.len() > 16 {
        return Err(AppError::bad_request().with_param("tags"));
    }
    let mut tags = Vec::with_capacity(raw.len());
    for raw_tag in raw {
        let t = raw_tag.trim();
        if t.is_empty() || t.len() > 64 || t.chars().any(char::is_control) {
            return Err(AppError::bad_request().with_param("tags"));
        }
        if !tags.iter().any(|x| x == t) {
            tags.push(t.to_owned());
        }
    }
    Ok(tags)
}

fn normalize_model_filter(list: &[String]) -> Result<Vec<String>, AppError> {
    if list.len() > 32 {
        return Err(AppError::bad_request().with_param("model_filter"));
    }
    let mut normalized = Vec::with_capacity(list.len());
    for pat in list {
        let p = pat.trim();
        if p.is_empty() || p.len() > 128 || p.chars().any(char::is_control) {
            return Err(AppError::bad_request().with_param("model_filter"));
        }
        if !normalized.iter().any(|x| x == p) {
            normalized.push(p.to_owned());
        }
    }
    Ok(normalized)
}

#[derive(Deserialize)]
pub struct SetPoolsReq {
    pub pools: Vec<PoolMemberReq>,
}

/// 覆盖式设置渠道所属的池及成员级覆盖（可见性由池表达，docs/database.md §3.7）。
/// 空数组 = 从所有池移出 → 孤儿渠道，响应带 `orphan: true` 让前端明示后果。
pub async fn set_channel_pools(
    State(state): State<CoreState>,
    State(caches): State<CacheInvalidator>,
    headers: HeaderMap,
    Path(id): Path<i64>,
    ExtractJson(req): ExtractJson<SetPoolsReq>,
) -> Result<Json<Value>, AppError> {
    let (actor, scope) = guard_scoped(&state, &headers, permissions::CHANNEL_WRITE).await?;
    ensure_channel_owner(&state, id, &actor, scope).await?;
    ensure_pool_scope(scope)?;
    let members = normalize_members(&state, req.pools).await?;
    let prev_pools =
        super::super::super::audit_snapshots::channel_pools_snapshot(&state.pg, id).await;
    okapi_store::admin::set_channel_pools(&state.pg, id, &members).await?;
    caches.invalidate_cache(okapi_engine::state::CacheInvalidation::Channels);
    audit(
        &state,
        &actor,
        "channel.set_pools",
        &id.to_string(),
        json!({
            "pools": members,
            "before": { "pools": prev_pools },
            "after": { "pools": members },
        }),
    )
    .await;
    Ok(Json(json!({ "ok": true, "orphan": members.is_empty() })))
}
