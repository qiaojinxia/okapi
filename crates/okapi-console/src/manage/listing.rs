//! 管理面只读列表端点：模型 / 分组 / 套餐 / 兑换码 / 令牌 / 权限点 / 渠道池。

use super::not_found;
use crate::admin::guard;
use crate::query::{PageQuery, Query};
use axum::Json;
use axum::extract::State;
use axum::http::HeaderMap;
use okapi_api::permissions;
use okapi_kernel::error::AppError;
use okapi_kernel::extract::Path;
use okapi_kernel::state::CoreState;
use serde_json::{Value, json};

pub async fn list_models(
    State(state): State<CoreState>,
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
    State(state): State<CoreState>,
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
    State(state): State<CoreState>,
    headers: HeaderMap,
    Query(q): Query<PageQuery>,
) -> Result<Json<Value>, AppError> {
    guard(&state, &headers, permissions::PRICING_READ).await?;
    let page = okapi_store::listing::list_plans(&state.pg, q.slice()).await?;
    Ok(Json(json!({ "data": page.data, "total": page.total })))
}

pub async fn list_redemptions(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Query(q): Query<PageQuery>,
) -> Result<Json<Value>, AppError> {
    guard(&state, &headers, permissions::PRICING_READ).await?;
    let page =
        okapi_store::listing::list_redemptions(&state.pg, q.batch, q.status, q.slice()).await?;
    Ok(Json(json!({ "data": page.data, "total": page.total })))
}

pub async fn list_keys(
    State(state): State<CoreState>,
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
    State(state): State<CoreState>,
    headers: HeaderMap,
) -> Result<Json<Value>, AppError> {
    guard(&state, &headers, permissions::ROLE_MANAGE).await?;
    Ok(Json(json!({ "data": permissions::ALL })))
}

/// 渠道池列表：带渠道数与引用数，前端据此提示"被 N 个分组引用，先解绑"。
pub async fn list_pools(
    State(state): State<CoreState>,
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
    State(state): State<CoreState>,
    headers: HeaderMap,
    Path(code): Path<String>,
) -> Result<Json<Value>, AppError> {
    guard(&state, &headers, permissions::CHANNEL_READ).await?;
    let detail = okapi_store::listing::pool_detail(&state.pg, &code)
        .await?
        .ok_or_else(not_found)?;
    Ok(Json(json!(detail)))
}
