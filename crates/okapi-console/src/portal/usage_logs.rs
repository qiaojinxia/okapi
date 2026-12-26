//! User-owned billing logs and full-filter aggregates share one SQL predicate.
//! Money comes from PostgreSQL, never from the currently loaded page or CH.

use super::{LogWindow, LogsQuery};
use crate::console_auth::authenticate;
use crate::query::Query;
use axum::{Json, extract::State, http::HeaderMap};
use okapi_kernel::error::AppError;
use okapi_kernel::state::CoreState;
use okapi_store::portal_logs::{
    PortalLogFilter, PortalLogWindow, list_usage_logs, series_usage_logs, stat_usage_logs,
};
use serde_json::{Value, json};
use std::collections::HashMap;

fn build_filter<'a>(
    q: &'a LogsQuery,
    window: Option<&'a LogWindow>,
    user_id: i64,
    key_id: i64,
    user_scope: bool,
) -> Result<PortalLogFilter<'a>, AppError> {
    if q.api_key_id.is_some_and(|id| id <= 0) {
        return Err(AppError::bad_request().with_param("api_key_id"));
    }
    Ok(PortalLogFilter {
        user_id,
        key_id,
        user_scope,
        api_key_id: q.api_key_id,
        request_id: q.request_id,
        model: q.model.as_deref(),
        errors_only: q.errors_only == Some(true),
        window: window.map(|w| PortalLogWindow {
            start: w.start,
            end: w.end,
            timezone: &w.timezone,
        }),
    })
}

pub async fn list(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Query(q): Query<LogsQuery>,
) -> Result<Json<Value>, AppError> {
    let key = authenticate(&state, &headers).await?;
    let user_scope =
        crate::console_auth::portal_user_scope(&key, q.scope.as_deref() == Some("user"));
    if q.before.is_none() && q.before_ts.is_some() {
        return Err(AppError::bad_request().with_param("before"));
    }
    let window = q.window(&state.pg).await?;
    let filter = build_filter(&q, window.as_ref(), key.user_id, key.key_id, user_scope)?;
    let limit = q.limit.clamp(1, 200);
    let mut data = list_usage_logs(&state.pg, &filter, q.before, q.before_ts, limit).await?;
    let has_more = data.len() > usize::try_from(limit).unwrap_or(200);
    if has_more {
        data.pop();
    }
    for row in &mut data {
        if let Some(diagnostics) = row.get_mut("diagnostics").filter(|d| !d.is_null()) {
            *diagnostics = okapi_engine::diagnostics::public(diagnostics);
        }
    }
    let next_before = if has_more {
        data.last().and_then(|r| r["id"].as_i64())
    } else {
        None
    };
    let next_before_ts = if has_more {
        data.last()
            .and_then(|r| r["created_at"].as_str())
            .map(str::to_owned)
    } else {
        None
    };
    Ok(Json(json!({
        "scope": if user_scope { "user" } else { "key" },
        "window": window.map(|w| json!({ "start_date": w.start, "end_date": w.end, "timezone": w.timezone })),
        "data": data,
        "next_before": next_before,
        "next_before_ts": next_before_ts,
    })))
}

pub async fn stat(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Query(q): Query<LogsQuery>,
) -> Result<Json<Value>, AppError> {
    let key = authenticate(&state, &headers).await?;
    let user_scope =
        crate::console_auth::portal_user_scope(&key, q.scope.as_deref() == Some("user"));
    let window = q.window(&state.pg).await?;
    let filter = build_filter(&q, window.as_ref(), key.user_id, key.key_id, user_scope)?;
    // Deliberately ignore cursor/limit: the summary describes ALL matching ledger rows.
    // Refunds change the original row to 30, retaining its original amount and usage.
    let summary = summary_sql();
    let mut result = stat_usage_logs(&state.pg, &summary, &filter).await?;
    let observed_row = result.clone();
    crate::usage_observations::enrich(
        &observed_row,
        &mut result,
        crate::ch_access::ch_i64(&observed_row, "records"),
    );
    if let Some(object) = result.as_object_mut() {
        object.extend(crate::input_units::metrics(
            &observed_row,
            crate::ch_access::ch_i64(&observed_row, "records"),
        ));
    }
    let metrics = crate::usage_sources::metrics(
        &result,
        crate::ch_access::ch_i64(&result, "records"),
        [
            Some(crate::ch_access::ch_i64(&result, "prompt_tokens")),
            Some(crate::ch_access::ch_i64(&result, "completion_tokens")),
        ],
        Some(crate::ch_access::ch_i64(&result, "cached_tokens")),
        crate::ch_access::ch_i64(&result, "cache_read_samples"),
    );
    if let Some(object) = result.as_object_mut() {
        for field in crate::usage_sources::FIELDS {
            object.remove(field);
        }
        object.retain(|name, _| !name.starts_with("observed_"));
        object.extend(metrics);
        for field in crate::output_rate::FIELDS {
            object.remove(field);
        }
        object.extend(crate::output_rate::metrics(
            &observed_row,
            crate::ch_access::ch_i64(&observed_row, "records"),
        ));
    }
    Ok(Json(result))
}

/// 汇总查询的 SELECT。用量明细读 billing_records 从 usage_details 生成的列：数字与布尔只认对的类型，
/// 脏值写入时就成了 NULL（未上报），不让一条坏记录把整页汇总变成 500；每行不再解析 JSON。
fn summary_sql() -> String {
    let sources = crate::usage_sources::pg_sql();
    let observations = crate::usage_observations::pg_sql();
    let units = crate::input_units::pg_sql();
    let output_rate = crate::output_rate::pg_sql();
    format!(
        r"SELECT jsonb_build_object(
            'records', COUNT(*),
            'settled', COUNT(*) FILTER (WHERE b.status = 20),
            'failed', COUNT(*) FILTER (WHERE b.status = 40),
            'errors', COUNT(*) FILTER (WHERE b.log_type = 5 OR b.status = 40 OR b.request_failed),
            'refunded', COUNT(*) FILTER (WHERE b.status = 30),
            'pending', COUNT(*) FILTER (WHERE b.status = 10),
            'amount_micro', COALESCE(SUM(b.amount_micro) FILTER (WHERE b.status = 20), 0),
            'refunded_amount_micro', COALESCE(SUM(b.amount_micro) FILTER (WHERE b.status = 30), 0),
            'prompt_tokens', COALESCE(SUM(b.prompt_tokens::bigint), 0),
            'completion_tokens', COALESCE(SUM(b.completion_tokens::bigint), 0),
            'cached_tokens', COALESCE(SUM(b.cached_tokens::bigint), 0),
            'cache_read_samples', COUNT(*) FILTER (WHERE COALESCE(b.cache_read_reported, b.cached_tokens > 0)),
            'cache_write_tokens', SUM(b.cache_write_tokens) FILTER (WHERE COALESCE(b.cache_write_reported, false) OR b.cache_write_tokens > 0),
            'cache_write_samples', COUNT(*) FILTER (WHERE COALESCE(b.cache_write_reported, false) OR b.cache_write_tokens > 0),
            'cache_write_5m_tokens', SUM(b.cache_write_5m_tokens),
            'cache_write_1h_tokens', SUM(b.cache_write_1h_tokens),
            'cache_write_ttl_samples', COUNT(*) FILTER (WHERE b.cache_write_5m_tokens IS NOT NULL AND b.cache_write_1h_tokens IS NOT NULL),
            'reasoning_tokens', COALESCE(SUM(b.reasoning_tokens::bigint), 0),
            'audio_prompt_tokens', SUM(b.audio_prompt_tokens),
            'image_prompt_tokens', SUM(b.image_prompt_tokens),
            'audio_completion_tokens', SUM(b.audio_completion_tokens),
            'image_completion_tokens', SUM(b.image_completion_tokens),
            'audio_prompt_samples', COUNT(b.audio_prompt_tokens),
            'image_prompt_samples', COUNT(b.image_prompt_tokens),
            'audio_completion_samples', COUNT(b.audio_completion_tokens),
            'image_completion_samples', COUNT(b.image_completion_tokens),
            'cache_read_audio_tokens', SUM(b.cache_read_audio_tokens),
            'cache_read_image_tokens', SUM(b.cache_read_image_tokens),
            'cache_write_audio_tokens', SUM(b.cache_write_audio_tokens),
            'cache_write_image_tokens', SUM(b.cache_write_image_tokens),
            'cache_read_modal_samples', COUNT(b.cache_read_audio_tokens),
            'cache_write_modal_samples', COUNT(b.cache_write_audio_tokens),
            'avg_latency_ms', FLOOR(AVG(b.latency_ms) FILTER (WHERE b.status IN (20,30,40) AND b.latency_ms >= 0)),
            'latency_samples', COUNT(*) FILTER (WHERE b.status IN (20,30,40) AND b.latency_ms >= 0),
            'avg_ttft_ms', FLOOR(AVG(b.ttft_ms) FILTER (WHERE b.status IN (20,30,40) AND b.is_stream AND b.ttft_ms >= 0)),
            'ttft_samples', COUNT(*) FILTER (WHERE b.status IN (20,30,40) AND b.is_stream AND b.ttft_ms >= 0)
        ) || jsonb_build_object({sources}) || jsonb_build_object({observations}) || jsonb_build_object({units}) || jsonb_build_object({output_rate})"
    )
}

/// `GET /api/me/logs/series` 的参数：与 `stat` 同一套归属过滤（`scope` / `api_key_id`），外加回看窗口。
#[derive(serde::Deserialize)]
pub struct SeriesQuery {
    /// 回看天数（含今天），1–90，缺省 7。
    #[serde(default)]
    pub days: Option<u32>,
    #[serde(default)]
    pub scope: Option<String>,
    pub api_key_id: Option<i64>,
    /// IANA 时区；缺省 UTC，与列表里"近 7 天 Token"迷你折线同一口径。
    #[serde(default)]
    pub timezone: Option<String>,
}

/// 按日用量序列（密钥用量折线图）。
pub async fn series(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Query(q): Query<SeriesQuery>,
) -> Result<Json<Value>, AppError> {
    let key = authenticate(&state, &headers).await?;
    let user_scope =
        crate::console_auth::portal_user_scope(&key, q.scope.as_deref() == Some("user"));
    let timezone = q.timezone.as_deref().unwrap_or("UTC");
    // PG 校验 IANA 时区并给出当地"今天"：不用浏览器时钟，也不依赖 ClickHouse。
    let today = crate::pg_timezones::local_today(&state.pg, timezone).await?;
    let days = q.days.unwrap_or(7).clamp(1, 90);
    let (start, end) = crate::usage_details::CalendarWindow::bounds(today, days, None, None)?;
    let window = LogWindow {
        start,
        end,
        timezone: timezone.to_owned(),
    };
    let query_filter = LogsQuery {
        limit: 0,
        before: None,
        before_ts: None,
        scope: q.scope.clone(),
        model: None,
        errors_only: None,
        api_key_id: q.api_key_id,
        request_id: None,
        start_date: None,
        end_date: None,
        timezone: None,
    };
    let filter = build_filter(
        &query_filter,
        Some(&window),
        key.user_id,
        key.key_id,
        user_scope,
    )?;
    let rows = series_usage_logs(&state.pg, &filter, timezone).await?;
    let by_day: HashMap<String, &Value> = rows
        .iter()
        .filter_map(|row| Some((row["day"].as_str()?.to_owned(), row)))
        .collect();
    let mut total = [0_i64; 4];
    let data: Vec<Value> = start
        .iter_days()
        .take_while(|date| *date <= end)
        .map(|date| {
            let name = date.to_string();
            let cell = |field: &str| {
                by_day
                    .get(&name)
                    .map_or(0, |row| crate::ch_access::ch_i64(row, field))
            };
            let values = [
                cell("requests"),
                cell("errors"),
                cell("tokens"),
                cell("amount_micro"),
            ];
            for (sum, value) in total.iter_mut().zip(values) {
                *sum = sum.saturating_add(value);
            }
            json!({
                "day": name, "requests": values[0], "errors": values[1],
                "tokens": values[2], "amount_micro": values[3],
            })
        })
        .collect();
    Ok(Json(json!({
        "scope": if user_scope { "user" } else { "key" },
        "api_key_id": if user_scope { q.api_key_id } else { Some(key.key_id) },
        "days": days,
        "window": { "start_date": start.to_string(), "end_date": end.to_string(), "timezone": timezone },
        "total": { "requests": total[0], "errors": total[1], "tokens": total[2], "amount_micro": total[3] },
        "data": data,
    })))
}
