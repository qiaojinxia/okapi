//! User-owned billing logs and full-filter aggregates share one SQL predicate.
//! Money comes from PostgreSQL, never from the currently loaded page or CH.

use super::{LogWindow, LogsQuery};
use crate::console_auth::authenticate;
use crate::query::Query;
use axum::{Json, extract::State, http::HeaderMap};
use okapi_kernel::error::AppError;
use okapi_kernel::state::CoreState;
use serde_json::{Value, json};
use sqlx::{Postgres, QueryBuilder};
use std::collections::HashMap;

fn filtered(
    sql: &str,
    q: &LogsQuery,
    window: Option<&LogWindow>,
    user_id: i64,
    key_id: i64,
    user_scope: bool,
) -> Result<QueryBuilder<Postgres>, AppError> {
    if q.api_key_id.is_some_and(|id| id <= 0) {
        return Err(AppError::bad_request().with_param("api_key_id"));
    }
    let mut query = QueryBuilder::new(sql);
    query.push(" FROM billing_records b LEFT JOIN api_keys k ON k.id = b.api_key_id AND k.user_id = b.user_id WHERE b.user_id = ").push_bind(user_id);
    if !user_scope && key_id > 0 {
        query.push(" AND b.api_key_id = ").push_bind(key_id);
    }
    if let Some(id) = q.api_key_id {
        query.push(" AND b.api_key_id = ").push_bind(id);
    }
    if let Some(id) = q.request_id {
        query.push(" AND b.request_id = ").push_bind(id);
    }
    if let Some(model) = q.model.as_deref().map(str::trim).filter(|m| !m.is_empty()) {
        query.push(" AND b.model_name = ").push_bind(model);
    }
    if q.errors_only == Some(true) {
        // Request failure and financial disposition are independent: an all-failed
        // batch releases its hold (status=30), while log_type=5 retains its outcome.
        query.push(" AND (b.log_type = 5 OR b.status = 40 OR b.request_failed)");
    }
    if let Some(window) = window {
        query
            .push(" AND b.created_at >= (")
            .push_bind(window.start)
            .push("::date::timestamp AT TIME ZONE ")
            .push_bind(&window.timezone)
            .push(")");
        query
            .push(" AND b.created_at < ((")
            .push_bind(window.end)
            .push("::date + 1)::timestamp AT TIME ZONE ")
            .push_bind(&window.timezone)
            .push(")");
    }
    Ok(query)
}

fn push_keyset_cursor(
    query: &mut QueryBuilder<Postgres>,
    before: Option<i64>,
    before_ts: Option<chrono::DateTime<chrono::Utc>>,
    user_id: i64,
) -> Result<(), AppError> {
    match (before, before_ts) {
        (Some(before), Some(before_ts)) => {
            // 显式 (created_at, id) 复合游标：直接触发月分区剪枝 + idx_br_user_time 倒序范围扫描，
            // 无需先跨分区点查游标行。
            query
                .push(" AND (b.created_at, b.id) < (")
                .push_bind(before_ts)
                .push(", ")
                .push_bind(before)
                .push(")");
        }
        (Some(before), None) => {
            // 兼容旧客户端仅传 `before`：通过同用户子查询还原 (created_at, id)。
            query
                .push(" AND (b.created_at, b.id) < (SELECT c.created_at, c.id FROM billing_records c WHERE c.id = ")
                .push_bind(before)
                .push(" AND c.user_id = ")
                .push_bind(user_id)
                .push(")");
        }
        (None, Some(_)) => {
            return Err(AppError::bad_request().with_param("before"));
        }
        (None, None) => {}
    }
    Ok(())
}

pub async fn list(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Query(q): Query<LogsQuery>,
) -> Result<Json<Value>, AppError> {
    let key = authenticate(&state, &headers).await?;
    let user_scope =
        crate::console_auth::portal_user_scope(&key, q.scope.as_deref() == Some("user"));
    let window = q.window(&state.pg).await?;
    let select = r"SELECT jsonb_build_object(
            'id', b.id, 'request_id', b.request_id, 'model', b.model_name,
            'log_type', b.log_type, 'status', b.status,
            'is_error', (b.log_type = 5 OR b.status = 40 OR COALESCE(b.request_failed, false)),
            'upstream_request_id', b.upstream_request_id,
            'api_key_id', b.api_key_id, 'key_name', COALESCE(k.name, ''),
            'usage', jsonb_build_object(
                'prompt_tokens', b.prompt_tokens, 'cached_tokens', b.cached_tokens,
                'input_unit', b.usage_details->'input_unit', 'input_characters', b.usage_details->'input_characters',
                'completion_tokens', b.completion_tokens, 'reasoning_tokens', b.reasoning_tokens,
                'upstream_usage', b.usage_details->'tokens'->'upstream_usage',
                'reported_details', b.usage_details->'tokens'->'reported_details',
                'server_tool_usage', b.usage_details->'tokens'->'server_tool_usage',
                'prompt_source', COALESCE(b.usage_details->>'prompt_source', 'unknown'),
                'completion_source', COALESCE(b.usage_details->>'completion_source', 'unknown'),
                'cache_read_reported', COALESCE(b.cache_read_reported, NULLIF(b.cached_tokens > 0, false)),
                'cache_write_reported', b.cache_write_reported,
                'cache_write_tokens', b.usage_details->'tokens'->'cache_write_tokens',
                'cache_write_5m_tokens', b.usage_details->'tokens'->'cache_write_5m_tokens',
                'cache_write_1h_tokens', b.usage_details->'tokens'->'cache_write_1h_tokens',
                'audio_prompt_tokens', b.usage_details->'tokens'->'audio_prompt_tokens',
                'image_prompt_tokens', b.usage_details->'tokens'->'image_prompt_tokens',
                'audio_completion_tokens', b.usage_details->'tokens'->'audio_completion_tokens',
                'image_completion_tokens', b.usage_details->'tokens'->'image_completion_tokens',
                'cache_read_modalities', b.usage_details->'tokens'->'cache_read_modalities',
                'cache_write_modalities', b.usage_details->'tokens'->'cache_write_modalities'
            ),
            'usage_details_recorded', b.usage_details IS NOT NULL,
            'requested_model', NULLIF(b.usage_details->>'requested_model', ''),
            'endpoint', NULLIF(b.usage_details->>'endpoint', ''),
            'pool', b.pool, 'amount_micro', b.amount_micro,
            'net_amount_micro', CASE WHEN b.status = 20 THEN b.amount_micro ELSE 0 END,
            'original_amount_micro', b.original_amount_micro, 'discount_micro', b.discount_micro,
            'pricing_snapshot', b.pricing_snapshot, 'error_code', b.error_code,
            'diagnostics', b.usage_details->'diagnostics',
            'latency_ms', b.latency_ms, 'ttft_ms', b.ttft_ms,
            'is_stream', b.is_stream, 'created_at', b.created_at
        )";
    let mut query = filtered(
        select,
        &q,
        window.as_ref(),
        key.user_id,
        key.key_id,
        user_scope,
    )?;
    push_keyset_cursor(&mut query, q.before, q.before_ts, key.user_id)?;
    let limit = q.limit.clamp(1, 200);
    // Fetch one extra row so exactly-full final pages do not advertise another page.
    query
        .push(" ORDER BY b.created_at DESC, b.id DESC LIMIT ")
        .push_bind(limit + 1);
    let mut data: Vec<Value> = query
        .build_query_scalar()
        .fetch_all(&state.pg)
        .await
        .map_err(okapi_store::StoreError::from)?;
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
    // Deliberately ignore cursor/limit: the summary describes ALL matching ledger rows.
    // Refunds change the original row to 30, retaining its original amount and usage.
    let summary = summary_sql();
    let mut query = filtered(
        &summary,
        &q,
        window.as_ref(),
        key.user_id,
        key.key_id,
        user_scope,
    )?;
    let mut result: Value = query
        .build_query_scalar()
        .fetch_one(&state.pg)
        .await
        .map_err(okapi_store::StoreError::from)?;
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
///
/// 数据源与 `list` / `stat` 完全相同——PG 账本 + 同一条 `filtered` 谓词，金额不经 CH、不受
/// 当前页影响；窗口内每个自然日都有一行（没有调用的日子补零，由服务端补，前端不必猜时区）。
/// 口径：`requests` 是账本行数，`tokens` 是输入 + 输出，`amount_micro` 只计已结算（status=20，
/// 退款行不计，同 `stat.amount_micro`），`errors` 与 `stat.errors` 同一判定。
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
    let filter = LogsQuery {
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
    // 时区名已对照 pg_timezone_names 逐字匹配过（`pg_timezones::local_today`，只含字母数字与 `_+-/`），内联进分组表达式是安全的；
    // 仍转义单引号作兜底。绑定参数在 SELECT 前缀里不可用（`filtered` 只接受静态前缀）。
    let tz = timezone.replace('\'', "''");
    let day = format!("((b.created_at AT TIME ZONE '{tz}')::date)");
    let select = format!(
        r"SELECT jsonb_build_object(
            'day', {day}::text,
            'requests', COUNT(*),
            'errors', COUNT(*) FILTER (WHERE b.log_type = 5 OR b.status = 40 OR b.request_failed),
            'tokens', COALESCE(SUM(b.prompt_tokens::bigint + b.completion_tokens::bigint), 0),
            'amount_micro', COALESCE(SUM(b.amount_micro) FILTER (WHERE b.status = 20), 0)
        )"
    );
    let mut query = filtered(
        &select,
        &filter,
        Some(&window),
        key.user_id,
        key.key_id,
        user_scope,
    )?;
    query.push(format!(" GROUP BY {day}"));
    let rows: Vec<Value> = query
        .build_query_scalar()
        .fetch_all(&state.pg)
        .await
        .map_err(okapi_store::StoreError::from)?;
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

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn keyset_cursor_uses_direct_tuple_when_timestamp_present_and_rejects_half_cursor() {
        let ts = chrono::Utc.with_ymd_and_hms(2026, 12, 7, 12, 0, 0).unwrap();

        let mut direct = QueryBuilder::<Postgres>::new("SELECT 1 FROM billing_records b WHERE 1=1");
        push_keyset_cursor(&mut direct, Some(42), Some(ts), 7).unwrap();
        let direct_sql = direct.sql();
        let sql = direct_sql.as_str();
        assert!(sql.contains("(b.created_at, b.id) < ($1, $2)"));
        assert!(!sql.contains("SELECT c.created_at"));

        let mut legacy = QueryBuilder::<Postgres>::new("SELECT 1 FROM billing_records b WHERE 1=1");
        push_keyset_cursor(&mut legacy, Some(42), None, 7).unwrap();
        assert!(
            legacy
                .sql()
                .as_str()
                .contains("SELECT c.created_at, c.id FROM billing_records c")
        );

        let mut half = QueryBuilder::<Postgres>::new("SELECT 1 FROM billing_records b WHERE 1=1");
        assert!(push_keyset_cursor(&mut half, None, Some(ts), 7).is_err());

        let mut empty = QueryBuilder::<Postgres>::new("SELECT 1 FROM billing_records b WHERE 1=1");
        push_keyset_cursor(&mut empty, None, None, 7).unwrap();
        assert!(!empty.sql().as_str().contains("(b.created_at, b.id)"));
    }
}
