//! 定价发布安全闭环：历史版本列表、草稿/历史差异 Diff、事务级快照回滚、发布前计价试算。
use super::super::query::{PageQuery, Query};
use super::{audit, guard};
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use okapi_api::{codes, permissions};
use okapi_domain::{GroupCode, ModelCode, TokenUsage, UserId};
use okapi_engine::state::CacheInvalidator;
use okapi_kernel::error::AppError;
use okapi_kernel::extract::{Json as ExtractJson, Path};
use okapi_kernel::state::CoreState;
use okapi_pricing::{CalcContext, PriceBook, RatioFp};
use okapi_store::pricing::PricingSourceRows;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// GET /admin/pricing/epochs：查看已发布的价簿历史快照摘要。
pub async fn list_pricing_epochs(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Query(q): Query<PageQuery>,
) -> Result<Json<Value>, AppError> {
    guard(&state, &headers, permissions::PRICING_WRITE).await?;
    let slice = q.slice();
    let (rows, total) =
        okapi_store::pricing_epochs::list_epochs(&state.pg, slice.capped_limit(), slice.offset)
            .await?;
    let data: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            let count = |k: &str| {
                r.snapshot
                    .get(k)
                    .and_then(Value::as_array)
                    .map_or(0, Vec::len)
            };
            json!({
                "epoch": r.epoch,
                "published_by": r.published_by,
                "published_at": r.published_at.to_rfc3339(),
                "diff_summary": r.diff_summary,
                "base_price_per_1m_micro": r.snapshot.get("base_price_per_1m_micro"),
                "models_count": count("models"),
                "groups_count": count("groups"),
                "rules_count": count("rules"),
                "overrides_count": count("overrides"),
            })
        })
        .collect();
    Ok(Json(json!({ "data": data, "total": total })))
}

#[derive(Deserialize, Default)]
pub struct DiffPricingQuery {
    #[serde(default)]
    pub from_epoch: Option<i64>,
    #[serde(default)]
    pub to_epoch: Option<i64>,
}

async fn load_epoch_snapshot(
    pg: &sqlx::PgPool,
    epoch: i64,
) -> Result<(PricingSourceRows, i64), AppError> {
    let Some((source, base)) = okapi_store::pricing_epochs::load_epoch_snapshot(pg, epoch).await?
    else {
        return Err(AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND));
    };
    Ok((
        source,
        base.unwrap_or(okapi_pricing::book::BASE_PRICE_PER_1M_MICRO),
    ))
}

fn diff_maps(before: &BTreeMap<String, Value>, after: &BTreeMap<String, Value>) -> (Value, bool) {
    let mut added = Vec::new();
    let mut removed = Vec::new();
    let mut changed = Vec::new();
    for (k, v) in after {
        match before.get(k) {
            None => added.push(json!({ "key": k, "value": v })),
            Some(old) if old != v => {
                changed.push(json!({ "key": k, "before": old, "after": v }));
            }
            Some(_) => {}
        }
    }
    for (k, v) in before {
        if !after.contains_key(k) {
            removed.push(json!({ "key": k, "value": v }));
        }
    }
    let dirty = !added.is_empty() || !removed.is_empty() || !changed.is_empty();
    (
        json!({ "added": added, "removed": removed, "changed": changed }),
        dirty,
    )
}

fn index_source(rows: &PricingSourceRows) -> [BTreeMap<String, Value>; 4] {
    let models = rows
        .models
        .iter()
        .map(|m| (m.model_name.clone(), json!(m)))
        .collect();
    let groups = rows
        .groups
        .iter()
        .map(|g| (g.group_code.clone(), json!(g)))
        .collect();
    let rules = rows
        .rules
        .iter()
        .map(|r| (r.rule_code.clone(), json!(r)))
        .collect();
    let overrides = rows
        .overrides
        .iter()
        .map(|o| (format!("{}:{}", o.user_id, o.model_name), json!(o)))
        .collect();
    [models, groups, rules, overrides]
}

/// GET /admin/pricing/diff：对比两个定价版本（缺省：最新已发布 epoch vs 当前草稿）。
pub async fn diff_pricing(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Query(q): Query<DiffPricingQuery>,
) -> Result<Json<Value>, AppError> {
    guard(&state, &headers, permissions::PRICING_WRITE).await?;
    let (from_epoch, from_rows, from_base) = if let Some(ep) = q.from_epoch {
        let (rows, base) = load_epoch_snapshot(&state.pg, ep).await?;
        (ep, rows, base)
    } else {
        let mut conn = state
            .pg
            .acquire()
            .await
            .map_err(okapi_store::StoreError::from)?;
        let pub_p = okapi_store::pricing::published_pricing(&mut conn).await?;
        let base = okapi_kernel::pricing_loader::publication_base_price(&pub_p)?;
        (pub_p.source.epoch, pub_p.source, base)
    };
    let (to_epoch, to_rows, to_base) = if let Some(ep) = q.to_epoch {
        let (rows, base) = load_epoch_snapshot(&state.pg, ep).await?;
        (Some(ep), rows, base)
    } else {
        let rows = okapi_store::pricing::load_pricing_source_rows(&state.pg).await?;
        let base = okapi_kernel::pricing_loader::draft_base_price(&state.pg).await?;
        (None, rows, base)
    };
    let [m1, g1, r1, o1] = index_source(&from_rows);
    let [m2, g2, r2, o2] = index_source(&to_rows);
    let (models, md) = diff_maps(&m1, &m2);
    let (groups, gd) = diff_maps(&g1, &g2);
    let (rules, rd) = diff_maps(&r1, &r2);
    let (overrides, od) = diff_maps(&o1, &o2);
    let base_changed = from_base != to_base;
    Ok(Json(json!({
        "from_epoch": from_epoch,
        "to_epoch": to_epoch,
        "has_changes": base_changed || md || gd || rd || od,
        "base_price_per_1m_micro": if base_changed {
            json!({ "before": from_base, "after": to_base })
        } else {
            Value::Null
        },
        "models": models,
        "groups": groups,
        "rules": rules,
        "overrides": overrides,
    })))
}

/// POST /admin/pricing/epochs/{epoch}/rollback：将历史快照事务性恢复到草稿表并发布新 epoch。
pub async fn rollback_pricing_epoch(
    State(state): State<CoreState>,
    State(caches): State<CacheInvalidator>,
    headers: HeaderMap,
    Path(target_epoch): Path<i64>,
) -> Result<Json<Value>, AppError> {
    let actor = guard(&state, &headers, permissions::PRICING_PUBLISH).await?;
    let (rows, base) = load_epoch_snapshot(&state.pg, target_epoch).await?;
    if let Err(err) = okapi_kernel::pricing_loader::compile_rows(&rows, base) {
        return Err(AppError::bad_request().with_param(format!("compile: {err}")));
    }

    let new_epoch = okapi_store::pricing_epochs::rollback_to_snapshot(
        &state.pg,
        &rows,
        okapi_kernel::pricing_loader::BASE_PRICE_SETTING,
        base,
        target_epoch,
        actor.actor_user_id(),
    )
    .await?;

    caches.publish_pricing_epoch(new_epoch).await;
    caches.invalidate_routing_caches();
    audit(
        &state,
        &actor,
        "pricing.rollback",
        &new_epoch.to_string(),
        json!({ "target_epoch": target_epoch, "new_epoch": new_epoch }),
    )
    .await;
    Ok(Json(json!({
        "epoch": new_epoch,
        "rolled_back_to": target_epoch,
    })))
}

#[derive(Deserialize)]
pub struct SimulatePricingReq {
    pub model: String,
    #[serde(default = "default_group")]
    pub group_code: String,
    #[serde(default)]
    pub user_id: Option<i64>,
    #[serde(default)]
    pub user_multiplier: Option<String>,
    #[serde(default)]
    pub prompt_tokens: u32,
    #[serde(default)]
    pub cached_tokens: u32,
    #[serde(default)]
    pub cache_write_tokens: u32,
    #[serde(default)]
    pub completion_tokens: u32,
    #[serde(default)]
    pub service_tier: Option<String>,
    #[serde(default)]
    pub monthly_tokens: u64,
    #[serde(default)]
    pub monthly_spend_micro: u64,
    #[serde(default)]
    pub surge_active: bool,
}

fn default_group() -> String {
    "default".to_owned()
}

fn quote_json(book: &PriceBook, ctx: &CalcContext, usage: TokenUsage) -> Value {
    match okapi_pricing::calculate(book, ctx, usage) {
        Ok(q) => json!({
            "epoch": book.epoch(),
            "amount_micro": q.amount.as_micros(),
            "original_micro": q.original.as_micros(),
            "discount_micro": q.discount.as_micros(),
            "list_price_micro": q.list_price.as_micros(),
            "applied_rules": q.snapshot.rules,
        }),
        Err(err) => json!({
            "epoch": book.epoch(),
            "error": err.to_string(),
        }),
    }
}

/// POST /admin/pricing/simulate：对比「当前生效价簿」与「未发布草稿」的实时计价结果与差额。
pub async fn simulate_pricing(
    State(state): State<CoreState>,
    headers: HeaderMap,
    ExtractJson(req): ExtractJson<SimulatePricingReq>,
) -> Result<Json<Value>, AppError> {
    guard(&state, &headers, permissions::PRICING_WRITE).await?;
    let user_multiplier = match req.user_multiplier.as_deref() {
        Some(raw) => raw
            .trim()
            .parse::<RatioFp>()
            .map_err(|_| AppError::bad_request().with_param("user_multiplier"))?,
        None => RatioFp::ONE,
    };
    let now = chrono::Utc::now();
    let utc_offset = now.with_timezone(&chrono::Local).offset().local_minus_utc();
    let local_min = u16::try_from(
        (now.timestamp()
            .saturating_add(i64::from(utc_offset))
            .div_euclid(60))
        .rem_euclid(1440),
    )
    .unwrap_or(0);
    let ctx = CalcContext {
        user: UserId::new(req.user_id.unwrap_or(0)),
        model: ModelCode::from(req.model.trim()),
        group: GroupCode::from(req.group_code.trim()),
        user_multiplier,
        monthly_tokens: req.monthly_tokens,
        monthly_spend_micro: req.monthly_spend_micro,
        local_minute_of_day: local_min,
        now_unix: now.timestamp(),
        utc_offset_seconds: utc_offset,
        surge_active: req.surge_active,
        service_tier: req.service_tier,
    };
    let usage = TokenUsage {
        prompt_tokens: req.prompt_tokens,
        cached_tokens: req.cached_tokens,
        cache_read_reported: req.cached_tokens > 0,
        cache_write_tokens: req.cache_write_tokens,
        cache_write_reported: req.cache_write_tokens > 0,
        completion_tokens: req.completion_tokens,
        ..Default::default()
    };

    let draft_rows = okapi_store::pricing::load_pricing_source_rows(&state.pg).await?;
    let draft_base = okapi_kernel::pricing_loader::draft_base_price(&state.pg).await?;
    let draft_book = okapi_kernel::pricing_loader::compile_rows(&draft_rows, draft_base)
        .map_err(|err| AppError::bad_request().with_param(format!("compile: {err}")))?;

    let mut conn = state
        .pg
        .acquire()
        .await
        .map_err(okapi_store::StoreError::from)?;
    let pub_p = okapi_store::pricing::published_pricing(&mut conn).await?;
    let pub_base = okapi_kernel::pricing_loader::publication_base_price(&pub_p)?;
    let pub_book = okapi_kernel::pricing_loader::compile_rows(&pub_p.source, pub_base)
        .unwrap_or_else(|_| state.pricebook.load().as_ref().clone());

    let published = quote_json(&pub_book, &ctx, usage);
    let draft = quote_json(&draft_book, &ctx, usage);
    let delta = draft["amount_micro"]
        .as_i64()
        .zip(published["amount_micro"].as_i64())
        .map(|(d, p)| d.saturating_sub(p));
    Ok(Json(json!({
        "published": published,
        "draft": draft,
        "delta_micro": delta,
    })))
}
