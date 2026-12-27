//! 死信队列（billing_dlq）的控制面出口。
//!
//! 此前只有 MCP `dlq_list` / `dlq_requeue`，后台"需要注意"里的 DLQ 待办点过去却什么都
//! 没有——承诺跳转、落地没有。这里给 HTTP 端点，MCP 与 HTTP 共用同一份重投/丢弃逻辑。
//!
//! 两个终态动作：**重投**（payload 重入 outbox，适用瞬时故障：CH 短暂不可达）与
//! **丢弃**（标记已处理，适用毒消息：payload 本身坏的，重投只会再进 DLQ）。
//! 丢弃不删行——留着错误原文与谁处理的，审计要看得见"这笔账为什么没进统计"。

use super::query::Query;
use axum::Json;
use axum::extract::State;
use axum::http::HeaderMap;
use okapi_api::permissions;
use okapi_kernel::error::AppError;
use okapi_kernel::extract::Json as ExtractJson;
use okapi_kernel::state::CoreState;
use okapi_store::dlq as store;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::PgPool;

pub(super) use okapi_store::dlq::Requeued;

#[derive(Deserialize)]
pub struct DlqQuery {
    #[serde(default)]
    pub limit: Option<i64>,
    /// 缺省只看未处理；`all=true` 连已丢弃的一起列（审计回看）。
    #[serde(default)]
    pub all: Option<bool>,
    #[serde(default)]
    pub batch_id: Option<uuid::Uuid>,
}

/// GET /admin/dlq：死信列表，带 payload 摘要（这是哪笔账：请求 ID / 用户 / 模型 / 金额）。
/// 只看 id 与错误串没法判断"能不能重投"——看到是哪个用户哪个模型的账才敢下手。
pub async fn list(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Query(q): Query<DlqQuery>,
) -> Result<Json<Value>, AppError> {
    super::admin::guard(&state, &headers, permissions::BILLING_READ).await?;
    // 丢弃冻结批次必须选中全部成员，所以按批次查时要能一次列全一整批
    let (default, maximum) = if q.batch_id.is_some() {
        let whole = i64::try_from(okapi_store::delivery::MAX_ADMIT_BATCH).unwrap_or(i64::MAX);
        (whole, whole)
    } else {
        (50, 200)
    };
    let limit = q.limit.unwrap_or(default).clamp(1, maximum);
    let include_resolved = q.all == Some(true);
    let rows = store::list(&state.pg, include_resolved, limit, q.batch_id).await?;
    let pending = pending_depth(&state.pg).await?;
    let data: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            json!({
                "id": r.id,
                "source": r.source,
                "error": r.error,
                "retry_count": r.retry_count,
                // 0 待处理 / 2 已丢弃
                "status": r.status,
                "created_at": r.created_at.to_rfc3339(),
                "resolved_at": r.resolved_at.map(|t| t.to_rfc3339()),
                "resolved_by": r.resolved_by,
                "request_id": r.request_id,
                "user_id": r.user_id.and_then(|s| s.parse::<i64>().ok()),
                "model": r.model,
                "amount_micro": r.amount_micro.and_then(|s| s.parse::<i64>().ok()),
                "delivery_batch_id": r.ch_batch_id,
                "delivery_event_key": r.event_key,
                "delivery_batch_size": r.batch_size,
            })
        })
        .collect();
    Ok(Json(json!({ "pending": pending, "data": data })))
}

#[derive(Deserialize)]
pub struct IdsReq {
    pub ids: Vec<i64>,
}

/// POST /admin/dlq/requeue：payload 重入 outbox 并删除 DLQ 行（与 MCP 同一函数）。
pub async fn requeue_handler(
    State(state): State<CoreState>,
    headers: HeaderMap,
    ExtractJson(req): ExtractJson<IdsReq>,
) -> Result<Json<Value>, AppError> {
    let actor = super::admin::guard(&state, &headers, permissions::BILLING_REFUND).await?;
    if req.ids.is_empty() {
        return Err(AppError::bad_request().with_param("ids"));
    }
    let outcome = requeue(&state.pg, &req.ids).await?;
    super::admin::audit(
        &state,
        &actor,
        "billing.dlq_requeue",
        "batch",
        json!({ "ids": req.ids, "requeued": outcome.count,
            "affected_ids": outcome.dlq_ids, "delivery_batch_ids": outcome.batch_ids }),
    )
    .await;
    Ok(Json(
        json!({ "requeued": outcome.count, "delivery_batch_ids": outcome.batch_ids }),
    ))
}

/// POST /admin/dlq/discard：标记已处理；冻结批次必须整体处理。
pub async fn discard_handler(
    State(state): State<CoreState>,
    headers: HeaderMap,
    ExtractJson(req): ExtractJson<IdsReq>,
) -> Result<Json<Value>, AppError> {
    let actor = super::admin::guard(&state, &headers, permissions::BILLING_REFUND).await?;
    if req.ids.is_empty() {
        return Err(AppError::bad_request().with_param("ids"));
    }
    let outcome = store::discard(&state.pg, &req.ids, actor.actor_user_id()).await?;
    if outcome.partial_batch {
        return Err(AppError::bad_request().with_param("delivery_batch_members"));
    }
    let discarded = outcome.discarded;
    super::admin::audit(
        &state,
        &actor,
        "billing.dlq_discard",
        "batch",
        json!({ "ids": req.ids, "discarded": discarded }),
    )
    .await;
    Ok(Json(json!({ "discarded": discarded })))
}

/// 重投：冻结批次整体恢复原 token/行；旧 DLQ 仍重入 outbox。
/// 返回实际恢复的所有成员数，可能大于选择的条数。
/// MCP `dlq_requeue` 与 HTTP 共用——AI 与人执行的必须是同一个动作。
pub(super) async fn requeue(pg: &PgPool, ids: &[i64]) -> Result<Requeued, AppError> {
    Ok(store::requeue(pg, ids).await?)
}

/// Preview the atomic batch scope before MCP confirmation.
pub(super) async fn requeue_scope(pg: &PgPool, ids: &[i64]) -> Result<i64, AppError> {
    Ok(store::requeue_scope(pg, ids).await?)
}

/// 未处理死信数——diagnose 与"需要注意"面板的口径。已丢弃的行不计，
/// 否则处理过的毒消息会让待办永远红。
pub(super) async fn pending_depth(pg: &PgPool) -> Result<i64, AppError> {
    Ok(store::pending_depth(pg).await?)
}
