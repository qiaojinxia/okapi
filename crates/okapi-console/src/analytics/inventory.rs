//! 资产清点与单个实体（用户 / 渠道 / key）的用量。
use super::super::query::Query;
use super::{ch_or_disabled, ch_str};
use crate::ch_access::ch_i64;
use axum::Json;
use axum::extract::State;
use axum::http::HeaderMap;
use okapi_api::permissions;
use okapi_kernel::error::AppError;
use okapi_kernel::state::CoreState;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// GET /admin/stats/inventory：站点规模（Sub2API DashboardStats 的实体计数区 +
/// 老 ok-api Overview 的 channels total/active/healthy）。
///
/// 全部 PG 计数、不碰 CH——最小部署（无 CH）的落地页此前除了实时条什么数字
/// 都没有。"多少用户、几把 key、几条渠道健康"是站长打开后台的第一眼。
pub async fn inventory(
    State(state): State<CoreState>,
    headers: HeaderMap,
) -> Result<Json<Value>, AppError> {
    super::super::admin::guard(&state, &headers, permissions::BILLING_READ).await?;
    let allow_cache = super::super::stats_cache::allowed(&headers);
    let fetch = async {
        let site = okapi_store::inventory::load_site_inventory(&state.pg).await?;
        let val = serde_json::to_value(site).map_err(|_| AppError::internal())?;
        Ok::<_, AppError>(std::sync::Arc::new(val))
    };
    let value = if allow_cache {
        state
            .console_caches
            .site_inventory
            .get_or_try_init(fetch)
            .await?
    } else {
        let fresh = fetch.await?;
        state
            .console_caches
            .site_inventory
            .set(std::sync::Arc::clone(&fresh));
        fresh
    };
    Ok(Json((*value).clone()))
}

#[derive(Deserialize)]
pub struct EntityUsageQuery {
    #[serde(default)]
    pub cached: bool,
    /// user | api_key
    pub kind: String,
    /// 逗号分隔 id（≤100，列表页一页的量）。
    pub ids: String,
    #[serde(default)]
    pub days: Option<u32>,
}

/// GET /admin/stats/entity-usage：列表页行内用量（今日 / 窗口消费、请求数、最近活跃日）。
///
/// Sub2API 的用户列表与 key 列表每行直接显示 today / total 消费（batch 端点按可见
/// id 取），比"点进去才看得到"少一次跳转；这里同法：前端把当页 id 一次带来，
/// 单维 MV（mv_user_day / mv_apikey_day）按主键前缀点查，与请求量无关。
pub async fn entity_usage(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Query(q): Query<EntityUsageQuery>,
) -> Result<Json<Value>, AppError> {
    super::super::admin::guard(&state, &headers, permissions::BILLING_READ).await?;
    let ch = ch_or_disabled(&state)?;
    let (table, col) = match q.kind.as_str() {
        "user" => ("mv_user_day", "user_id"),
        "api_key" => ("mv_apikey_day", "api_key_id"),
        _ => return Err(AppError::bad_request().with_param("kind")),
    };
    let days = q.days.unwrap_or(7).clamp(1, 90);
    let ids: Vec<i64> = q
        .ids
        .split(',')
        .filter_map(|s| s.trim().parse::<i64>().ok())
        .filter(|v| *v > 0)
        .take(100)
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect();
    if ids.is_empty() {
        return Ok(Json(json!({ "days": days, "data": {} })));
    }
    let allow_cache = super::super::stats_cache::allowed(&headers);
    let cached = super::super::stats_cache::prefer_cached(&headers, q.cached);
    let (window, historical) = tokio::try_join!(
        super::super::usage_details::CalendarWindow::read(ch, days, None, None),
        super::super::measurement_coverage::Coverage::any_global_historical_units(
            &state,
            allow_cache,
        ),
    )?;
    let id_list = ids
        .iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join(",");
    // 用已缓存日历窗的具体日期替代 `today()`，确保 `enrich_entities` 对 `mv_analysis_5min` 命中 `ts5` 分区裁剪。
    let predicate = format!(
        "{col} IN ({id_list}) AND day >= toDate('{}') AND day <= toDate('{}')",
        window.start, window.end
    );
    // 今日与窗口分两组聚合，Rust 侧合并——比 sumMergeIf 组合子的可移植性更稳
    let sql = format!(
        "SELECT {col} AS k, day = toDate('{}') AS is_today, \
                sumMerge(amount) AS spend, countMerge(requests) AS reqs, max(day) AS last_day \
         FROM {table} WHERE {predicate} \
         GROUP BY k, is_today",
        window.end
    );
    let rows = super::super::stats_cache::query(&state, &sql, &[], cached).await?;

    let mut data: BTreeMap<String, Value> = BTreeMap::new();
    for r in rows.iter() {
        let k = ch_i64(r, "k").to_string();
        let is_today = ch_i64(r, "is_today") == 1;
        let spend = ch_i64(r, "spend");
        let reqs = ch_i64(r, "reqs");
        let last_day = ch_str(r, "last_day").to_owned();
        let entry = data.entry(k).or_insert_with(|| {
            json!({ "today_micro": 0, "window_micro": 0, "requests": 0, "last_day": Value::Null })
        });
        let Some(obj) = entry.as_object_mut() else {
            continue;
        };
        let bump = |obj: &mut serde_json::Map<String, Value>, field: &str, v: i64| {
            let cur = obj.get(field).and_then(Value::as_i64).unwrap_or(0);
            obj.insert(field.to_owned(), json!(cur.saturating_add(v)));
        };
        if is_today {
            bump(obj, "today_micro", spend);
        }
        bump(obj, "window_micro", spend);
        bump(obj, "requests", reqs);
        let prev_day = obj.get("last_day").and_then(Value::as_str).unwrap_or("");
        if last_day.as_str() > prev_day {
            obj.insert("last_day".into(), json!(last_day));
        }
    }
    enrich_entities(
        &state, &mut data, col, table, &predicate, historical, cached,
    )
    .await?;
    Ok(Json(json!({ "days": days, "data": data })))
}

pub(super) async fn enrich_entities(
    state: &CoreState,
    data: &mut BTreeMap<String, Value>,
    column: &str,
    table: &str,
    predicate: &str,
    historical: bool,
    cached: bool,
) -> Result<(), AppError> {
    if data.is_empty() {
        return Ok(());
    }
    let mut rows: Vec<Value> = data
        .iter()
        .map(|(id, value)| {
            let mut row = value.clone();
            row[column] = json!(id);
            row
        })
        .collect();
    let (sources, rates) = tokio::try_join!(
        super::super::usage_sources::fetch(
            state, column, table, predicate, &rows, historical, cached
        ),
        super::super::output_rate::fetch_entities(
            state, &rows, column, table, predicate, historical, cached
        ),
    )?;
    super::super::usage_sources::apply(&mut rows, &sources)?;
    super::super::output_rate::apply_entities(&mut rows, column, &rates);
    for mut row in rows {
        let id = row[column].as_str().unwrap_or_default().to_owned();
        if let Some(fields) = row.as_object_mut() {
            fields.remove(column);
        }
        data.insert(id, row);
    }
    Ok(())
}

pub(super) fn parse_choices(name: &str, value: Option<&str>) -> Result<Vec<String>, AppError> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    let values: Vec<String> =
        serde_json::from_str(value).map_err(|_| AppError::bad_request().with_param(name))?;
    if values.len() > 8 || values.iter().any(|v| v.trim().is_empty() || v.len() > 256) {
        return Err(AppError::bad_request().with_param(name));
    }
    Ok(values)
}
