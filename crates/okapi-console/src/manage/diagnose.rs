//! 路由诊断（"为什么这个请求没有候选"）：给定 模型 ×（分组 | 池）逐环输出解析与淘汰原因。

use super::not_found;
use crate::admin::guard;
use crate::query::Query;
use axum::Json;
use axum::extract::State;
use axum::http::HeaderMap;
use okapi_api::{codes, permissions};
use okapi_engine::ingress::Ingress;
use okapi_engine::state::AppState;
use okapi_kernel::error::AppError;
use okapi_store::channels::{ChannelCandidate, DiagChannel};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Deserialize)]
pub struct DiagnoseQuery {
    pub model: String,
    /// 默认诊断 Chat Completions；必须与真实请求入口一致。
    #[serde(default)]
    ingress: Ingress,
    /// 按分组诊断（分组的有序池列表决定可见范围）；缺省 = 只有 default 池。
    #[serde(default)]
    pub group: Option<String>,
    /// 直接钉住某池（模拟令牌 pool_override，优先于分组的池）。
    #[serde(default)]
    pub pool: Option<String>,
    /// 可选模拟客户端标识（如 `claude-code` / `zcode` / `unknown`），用于核对渠道级 `allowed_clients`。
    #[serde(default)]
    pub client: Option<String>,
}

struct DiagScope {
    group_ratio: Option<String>,
    /// 配置的有序池列表（钉住的池 / 分组的池列表 / 只有 default）。
    pools: Vec<String>,
    pool_source: &'static str,
    /// 这个型号的主池：列表里第一个登记了它的池（一个都没有时是列表首个）。
    pool_code: String,
    /// 这个型号实际走的池链：主池在前，列表里它之后的池依次兜底。
    pool_chain: Vec<String>,
    /// 主池的选路策略。
    routing_strategy: String,
}

impl DiagScope {
    fn to_json(&self, group_code: Option<&str>) -> Value {
        json!({
            "group_code": group_code,
            "group_ratio": self.group_ratio,
            "pools": self.pools,
            "pool_code": self.pool_code,
            "pool_source": self.pool_source,
            "pool_chain": self.pool_chain,
            "routing_strategy": self.routing_strategy,
        })
    }

    /// 按型号定主池与池链：与生产选路（`okapi_engine::candidates::serving_chain`）同一判据，直接查库。
    async fn serve_model(&mut self, state: &AppState, model: &str) -> Result<(), AppError> {
        let pools: Vec<&str> = self.pools.iter().map(String::as_str).collect();
        let first = okapi_store::channels::first_pool_serving(&state.pg, model, &pools).await?;
        let start = first
            .as_deref()
            .and_then(|first| pools.iter().position(|pool| *pool == first))
            .unwrap_or(0);
        let chain: Vec<String> = pools[start..].iter().map(|p| (*p).to_owned()).collect();
        if let Some(primary) = chain.first()
            && *primary != self.pool_code
        {
            self.routing_strategy = okapi_store::channels::diagnose_pool(&state.pg, primary)
                .await?
                .map_or_else(|| "priority_weighted".to_owned(), |p| p.routing_strategy);
            self.pool_code.clone_from(primary);
        }
        if !chain.is_empty() {
            self.pool_chain = chain;
        }
        Ok(())
    }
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

async fn resolve_diag_scope(state: &AppState, q: &DiagnoseQuery) -> Result<DiagScope, AppError> {
    let group_row = if let Some(code) = q.group.as_deref().filter(|s| !s.is_empty()) {
        let row = okapi_store::channels::diagnose_group(&state.pg, code).await?;
        Some(row.ok_or_else(|| not_found().with_param("group"))?)
    } else {
        None
    };
    let explicit_pool = q.pool.as_deref().filter(|s| !s.is_empty());
    let (pools, pool_source) = match (explicit_pool, group_row.as_ref()) {
        (Some(p), _) => (vec![p.to_owned()], "param"),
        (None, Some(g)) => (g.pools.clone(), "group"),
        // 没给分组的用户落到缺省分组：按它的池列表看
        (None, None) => (
            okapi_store::channels::diagnose_default_group(&state.pg)
                .await?
                .map_or_else(
                    || vec![okapi_store::channels::DEFAULT_POOL.to_owned()],
                    |g| g.pools,
                ),
            "default",
        ),
    };
    let pool_code = pools
        .first()
        .cloned()
        .unwrap_or_else(|| okapi_store::channels::DEFAULT_POOL.to_owned());
    let pool_row = okapi_store::channels::diagnose_pool(&state.pg, &pool_code)
        .await?
        .ok_or_else(|| not_found().with_param("pool"))?;
    Ok(DiagScope {
        group_ratio: group_row.map(|g| g.group_ratio),
        pool_chain: pools.clone(),
        pools,
        pool_code,
        pool_source,
        routing_strategy: pool_row.routing_strategy,
    })
}

struct ChannelReportContext<'a> {
    scope: &'a DiagScope,
    canonical: &'a str,
    ingress: Ingress,
    effective_client: Option<&'a str>,
    raw: &'a [ChannelCandidate],
    survivors: &'a HashSet<i64>,
    allowed_clients_map: &'a HashMap<i64, Vec<String>>,
}

fn build_channel_reports(channels: &[DiagChannel], ctx: &ChannelReportContext<'_>) -> Vec<Value> {
    let now = chrono::Utc::now();
    channels
        .iter()
        .map(|ch| {
            let allowed_clients = ctx
                .allowed_clients_map
                .get(&ch.channel_id)
                .cloned()
                .unwrap_or_default();
            let excluded = channel_exclusion_reason(ch, &allowed_clients, ctx);
            let via_fallback = excluded.is_none()
                && !ch.pools.contains(&ctx.scope.pool_code)
                && ctx.scope.pool_chain.len() > 1;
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
                        "ok": ctx.survivors.contains(&k.key_id),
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
        .collect()
}

fn channel_exclusion_reason(
    ch: &DiagChannel,
    allowed_clients: &[String],
    ctx: &ChannelReportContext<'_>,
) -> Option<&'static str> {
    if ch.status != 1 {
        return Some("channel_disabled");
    }
    if ch.pools.is_empty() {
        return Some("orphan_channel");
    }
    if !ch.pools.iter().any(|c| ctx.scope.pool_chain.contains(c)) {
        return Some("not_in_pool");
    }
    let has_raw = ctx.raw.iter().any(|c| c.channel_id == ch.channel_id);
    let has_ingress = ctx
        .raw
        .iter()
        .any(|c| c.channel_id == ch.channel_id && ctx.ingress.accepts(c, ctx.canonical));
    if has_raw && !has_ingress {
        return Some(codes::UNSUPPORTED_ENDPOINT);
    }
    if let Some(ct) = ctx.effective_client
        && has_ingress
        && !okapi_kernel::clients::client_is_allowed(ct, allowed_clients)
    {
        return Some(codes::CLIENT_NOT_ALLOWED);
    }
    None
}

async fn evaluate_fallbacks(
    state: &AppState,
    fallback_chain: &[String],
    chain_refs: &[&str],
    ingress: Ingress,
    effective_client: Option<&str>,
) -> Result<Vec<Value>, AppError> {
    let mut fallbacks = Vec::with_capacity(fallback_chain.len());
    for fb in fallback_chain {
        let resolved = okapi_store::channels::resolve_model(&state.pg, fb).await?;
        let entry = if let Some(m) = resolved {
            let priced = okapi_store::channels::model_is_priced(&state.pg, &m.canonical).await?;
            let fb_raw = okapi_store::channels::candidates_for_model(
                &state.pg,
                &m.canonical,
                chain_refs,
                state.master_key.as_deref(),
            )
            .await
            .map_err(AppError::from)?;
            let fb_ingress = fb_raw
                .iter()
                .filter(|c| ingress.accepts(c, &m.canonical))
                .count();
            let fb_candidates = fb_raw
                .iter()
                .filter(|c| ingress.accepts(c, &m.canonical))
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
    Ok(fallbacks)
}

const fn compute_verdict(
    active: bool,
    priced: bool,
    channel_count: usize,
    raw_count: usize,
    ingress_ok_count: usize,
    candidates: usize,
) -> &'static str {
    if !active {
        "model_disabled"
    } else if !priced {
        "model_unpriced"
    } else if channel_count == 0 {
        "no_channel_serves_model"
    } else if ingress_ok_count == 0 && raw_count > 0 {
        codes::UNSUPPORTED_ENDPOINT
    } else if candidates == 0 && ingress_ok_count > 0 {
        codes::CLIENT_NOT_ALLOWED
    } else if candidates == 0 {
        "no_available_channel"
    } else {
        "ok"
    }
}

/// 路由诊断：给定 模型 ×（分组 | 池），逐环回答"令牌→分组→池→渠道→key"
/// 每一跳的解析结果与淘汰原因。幸存者集合直接复用生产查询 `candidates_for_model`——
/// 诊断口径与真实调度永不漂移；本函数只负责给"没进幸存者集合"的渠道/key 找出原因。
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

    let model_row = okapi_store::channels::diagnose_model(&state.pg, requested).await?;
    let mut scope = resolve_diag_scope(&state, &q).await?;

    let Some(model_row) = model_row else {
        let scope_json = scope.to_json(q.group.as_deref());
        return Ok(Json(json!({
            "model": {"requested": requested, "canonical": null, "active": false,
                       "priced": false, "via_alias": false, "fallback_models": []},
            "scope": scope_json,
            "ingress": q.ingress, "endpoint": q.ingress.endpoint(), "available_endpoints": [],
            "client": diag_client,
            "channels": [], "candidates": 0,
            "verdict": "model_not_found", "fallbacks": []
        })));
    };

    let canonical = model_row.canonical;
    scope.serve_model(&state, &canonical).await?;
    let scope_json = scope.to_json(q.group.as_deref());
    let active = model_row.status == 1;
    let chain_refs: Vec<&str> = scope.pool_chain.iter().map(String::as_str).collect();
    let channels = okapi_store::channels::diagnose_channels(&state.pg, &canonical).await?;
    let channel_ids: Vec<i64> = channels.iter().map(|ch| ch.channel_id).collect();
    let allowed_clients_map =
        okapi_store::channels::channel_allowed_clients(&state.pg, &channel_ids).await?;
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
    let survivors: HashSet<i64> = raw
        .iter()
        .filter(|c| q.ingress.accepts(c, &canonical))
        .filter(|c| effective_client.is_none_or(|ct| c.allows_client(ct)))
        .map(|c| c.channel_key_id)
        .collect();

    let channel_reports = build_channel_reports(
        &channels,
        &ChannelReportContext {
            scope: &scope,
            canonical: &canonical,
            ingress: q.ingress,
            effective_client,
            raw: &raw,
            survivors: &survivors,
            allowed_clients_map: &allowed_clients_map,
        },
    );
    let candidates = survivors.len();
    let fallbacks = evaluate_fallbacks(
        &state,
        &model_row.fallback_models,
        &chain_refs,
        q.ingress,
        effective_client,
    )
    .await?;
    let verdict = compute_verdict(
        active,
        model_row.priced,
        channels.len(),
        raw.len(),
        ingress_ok_count,
        candidates,
    );

    Ok(Json(json!({
        "model": {"requested": requested, "canonical": canonical, "active": active,
                   "priced": model_row.priced, "via_alias": canonical != requested,
                   "fallback_models": model_row.fallback_models},
        "scope": scope_json,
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
