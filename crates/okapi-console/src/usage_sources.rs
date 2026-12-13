//! Token provenance is additive; raw and the new aggregate overlap and must not be added.
use super::stats::rate_bp;
use crate::ch_access::ch_i64;
use okapi_kernel::error::AppError;
use serde_json::{Map, Value, json};
use std::collections::HashMap;

pub(super) const FIELDS: [&str; 20] = [
    "source_observed",
    "source_prompt_total",
    "source_completion_total",
    "source_cached_total",
    "source_read_n",
    "source_prompt_upstream_n",
    "source_prompt_upstream_tokens",
    "source_prompt_estimated_n",
    "source_prompt_estimated_tokens",
    "source_prompt_local_override_n",
    "source_prompt_local_override_tokens",
    "source_completion_upstream_n",
    "source_completion_upstream_tokens",
    "source_completion_estimated_n",
    "source_completion_estimated_tokens",
    "source_completion_local_override_n",
    "source_completion_local_override_tokens",
    "source_cache_n",
    "source_cache_prompt",
    "source_cache_read",
];
const STATES: [&str; 3] = ["upstream", "estimated", "local_override"];

fn measured(axis: &str, state: &str) -> String {
    let original = format!("upstream_{axis}_tokens");
    let condition = match state {
        "upstream" => format!("ifNull({original} = {axis}_tokens, 0)"),
        "estimated" => format!("isNull({original})"),
        _ => format!("ifNull({original} != {axis}_tokens, 0)"),
    };
    format!("{axis}_source = '{state}' AND {condition}")
}

/// Internal identifiers only. Used by raw log summaries as well as legacy recovery.
pub(super) fn raw_sql() -> String {
    let mut expressions = vec![
        "count() AS source_observed".to_owned(),
        "sum(toUInt64(prompt_tokens)) AS source_prompt_total".to_owned(),
        "sum(toUInt64(completion_tokens)) AS source_completion_total".to_owned(),
        "sum(toUInt64(cached_tokens)) AS source_cached_total".to_owned(),
        "countIf(ifNull(cache_read_reported, 0) = 1) AS source_read_n".to_owned(),
    ];
    for axis in ["prompt", "completion"] {
        for state in STATES {
            let condition = measured(axis, state);
            expressions.push(format!("countIf({condition}) AS source_{axis}_{state}_n"));
            expressions.push(format!(
                "sumIf(toUInt64({axis}_tokens), {condition}) AS source_{axis}_{state}_tokens"
            ));
        }
    }
    let cache = format!(
        "{} AND ifNull(cache_read_reported, 0) = 1 AND cached_tokens <= prompt_tokens",
        measured("prompt", "upstream")
    );
    expressions.push(format!("countIf({cache}) AS source_cache_n"));
    expressions.push(format!(
        "sumIf(toUInt64(prompt_tokens), {cache}) AS source_cache_prompt"
    ));
    expressions.push(format!(
        "sumIf(toUInt64(cached_tokens), {cache}) AS source_cache_read"
    ));
    expressions.join(", ")
}

pub(super) fn sum_sql() -> String {
    FIELDS
        .map(|field| format!("sum({field}) AS {field}"))
        .join(", ")
}

fn merged_sql_with_read(read_expr: &str) -> String {
    FIELDS
        .map(|field| {
            let expression = match field {
                "source_observed" => "countMerge(requests)".to_owned(),
                "source_prompt_total" => "sumMerge(prompt_tokens)".to_owned(),
                "source_completion_total" => "sumMerge(completion_tokens)".to_owned(),
                "source_cached_total" => "sumMerge(cached_tokens)".to_owned(),
                "source_read_n" => read_expr.to_owned(),
                _ if field.ends_with("_n") => format!("countIfMerge({field})"),
                _ => format!("sumIfMerge({field})"),
            };
            format!("{expression} AS {field}")
        })
        .join(", ")
}

pub(super) fn merged_sql() -> String {
    merged_sql_with_read("countIfMerge(cache_read_n)")
}

/// 当同一 SELECT 已先计算 `countIfMerge(cache_read_n) AS cache_read_n` 时复用其结果：
/// ClickHouse 会将后续 `countIfMerge(cache_read_n)` 里的参数解析为前序 UInt64 别名并报 Code 43。
pub(super) fn merged_sql_reusing_cache_read() -> String {
    merged_sql_with_read("cache_read_n")
}

fn ratio(part: i64, total: i64) -> Value {
    if total > 0 {
        json!(rate_bp(part, total))
    } else {
        Value::Null
    }
}

fn axis(row: &Value, name: &str, requests: i64, total: Option<i64>) -> Value {
    let mut result = json!({});
    let mut known = [0_i64; 2];
    for state in STATES {
        let n = ch_i64(row, &format!("source_{name}_{state}_n"));
        let tokens = ch_i64(row, &format!("source_{name}_{state}_tokens"));
        known[0] = known[0].saturating_add(n);
        known[1] = known[1].saturating_add(tokens);
        result[state] = json!({"requests":n,"tokens":tokens,"request_share_bp":ratio(n,requests),"token_share_bp":total.map_or(Value::Null, |t| ratio(tokens,t))});
    }
    result["unknown"] = json!({"requests":requests.saturating_sub(known[0]).max(0),
        "tokens":total.map(|t| t.saturating_sub(known[1]).max(0)),
        "request_share_bp":ratio(requests.saturating_sub(known[0]).max(0),requests),
        "token_share_bp":total.map_or(Value::Null, |t| ratio(t.saturating_sub(known[1]).max(0),t))});
    result
}

/// Requests that can carry cache reads. A request whose prompt provenance is unknown and
/// that recorded no prompt tokens at all (rejected before reaching upstream, failed with
/// nothing billed) cannot change a cache hit rate, so it does not make the rate incomplete.
/// Unknown requests that do carry prompt tokens still leave the rate unknown.
pub(super) fn cache_eligible_requests(row: &Value, requests: i64, prompt: Option<i64>) -> i64 {
    let (mut known_requests, mut known_tokens) = (0_i64, 0_i64);
    for state in STATES {
        known_requests =
            known_requests.saturating_add(ch_i64(row, &format!("source_prompt_{state}_n")));
        known_tokens =
            known_tokens.saturating_add(ch_i64(row, &format!("source_prompt_{state}_tokens")));
    }
    let unknown = requests.saturating_sub(known_requests).max(0);
    match prompt {
        Some(prompt) if unknown > 0 && prompt == known_tokens => requests - unknown,
        _ => requests,
    }
}

/// Axis totals can be unknown on old summary-only rows; do not invent their split.
pub(super) fn metrics(
    row: &Value,
    requests: i64,
    totals: [Option<i64>; 2],
    cached: Option<i64>,
    read_known: i64,
) -> Map<String, Value> {
    let observed = ch_i64(row, "source_observed");
    let complete = observed == requests;
    let prompt = totals[0].or_else(|| complete.then(|| ch_i64(row, "source_prompt_total")));
    let completion = totals[1].or_else(|| complete.then(|| ch_i64(row, "source_completion_total")));
    let cached = cached.or_else(|| complete.then(|| ch_i64(row, "source_cached_total")));
    let paired = ch_i64(row, "source_cache_n");
    let denominator = ch_i64(row, "source_cache_prompt");
    let cache_read = ch_i64(row, "source_cache_read");
    let subset = if paired > 0 {
        ratio(cache_read, denominator)
    } else {
        Value::Null
    };
    let eligible = cache_eligible_requests(row, requests, prompt);
    let settled = match (cached, prompt) {
        (Some(cached), Some(prompt)) => {
            super::usage_details::cache_rate(cached, prompt, eligible, read_known)
        }
        _ => Value::Null,
    };
    let mut result = Map::new();
    result.insert("token_usage_basis".into(), json!("settled"));
    result.insert("token_provenance".into(), json!({"observed_requests":observed,"history_complete":complete,"history_coverage_bp":ratio(observed,requests),
        "prompt":axis(row,"prompt",requests,prompt),"completion":axis(row,"completion",requests,completion)}));
    // The hit rate counts only requests whose upstream reported both the input and the cache
    // read: a timed-out or interrupted request (estimated), a recount that disagrees with the
    // upstream, and a media call with no cache at all (images) are left out of both sides
    // instead of making the whole window unknown. One such request used to blank the rate.
    result.insert("cache_hit_bp".into(), subset.clone());
    result.insert("cache_hit_basis".into(), json!("upstream_prompt_tokens"));
    result.insert("measured_cache_hit_bp".into(), subset);
    result.insert("measured_cache_hit_requests".into(), json!(paired));
    result.insert(
        "measured_prompt_tokens".into(),
        if paired > 0 {
            json!(denominator)
        } else {
            Value::Null
        },
    );
    result.insert(
        "measured_cache_read_tokens".into(),
        if paired > 0 {
            json!(cache_read)
        } else {
            Value::Null
        },
    );
    result.insert(
        "measured_cache_hit_coverage_bp".into(),
        ratio(paired, eligible),
    );
    // 窗口内按全部结算输入 token 计的有效缓存命中下界（未上报字段的请求按 0 计入分母）：
    // 与仅统计已上报子集的 `measured_cache_hit_bp` 并列，避免 Gemini 等未命中省略字段的上游造成幸存者偏差。
    result.insert(
        "observed_cache_hit_bp".into(),
        if complete {
            match (cached, prompt) {
                (Some(c), Some(p)) if p > 0 => ratio(c, p),
                _ => Value::Null,
            }
        } else {
            Value::Null
        },
    );
    result.insert("settled_cache_hit_bp".into(), settled);
    result
}

pub(super) fn accumulate(total: &mut Value, row: &Value) {
    for field in FIELDS {
        total[field] = json!(ch_i64(total, field).saturating_add(ch_i64(row, field)));
    }
}

fn key(row: &Value, columns: &str) -> Vec<String> {
    columns
        .split(", ")
        .map(|column| {
            let value = if column == "ts5" {
                row.get("ts5").unwrap_or(&row["bucket"])
            } else {
                &row[column]
            };
            value
                .as_str()
                .map_or_else(|| value.to_string(), str::to_owned)
        })
        .collect()
}

pub(super) struct FetchedSources {
    keys: Vec<Vec<String>>,
    sources: HashMap<Vec<String>, Value>,
}

/// Bound both legacy scans and aggregate reads to the displayed rows and same time scope.
pub(super) async fn fetch(
    state: &okapi_kernel::state::CoreState,
    columns: &str,
    table: &str,
    predicate: &str,
    data: &[Value],
    historical: bool,
    cached: bool,
) -> Result<FetchedSources, AppError> {
    if data.is_empty() {
        return Ok(FetchedSources {
            keys: Vec::new(),
            sources: HashMap::new(),
        });
    }
    let keys: Vec<_> = data.iter().map(|row| key(row, columns)).collect();
    let mut filters = Vec::new();
    let mut params = Vec::new();
    for (index, column) in columns.split(", ").enumerate() {
        let kind = match column {
            "channel_id" => "UInt32",
            "user_id" | "api_key_id" => "UInt64",
            "day" => "Date",
            "ts5" => "DateTime",
            _ => "String",
        };
        let values: std::collections::BTreeSet<_> = keys.iter().map(|k| k[index].clone()).collect();
        let bindings: Vec<_> = values
            .into_iter()
            .enumerate()
            .map(|(n, value)| {
                let name = format!("source_key_{index}_{n}");
                let bind = format!("{{{name}:{kind}}}");
                params.push((name, value));
                bind
            })
            .collect();
        filters.push(format!("{column} IN ({})", bindings.join(",")));
    }
    let predicate = format!("{predicate} AND {}", filters.join(" AND "));
    let sql = super::token_details::with_provenance(columns, table, &predicate, historical);
    let params: Vec<_> = params
        .iter()
        .map(|(name, value)| (name.as_str(), value.as_str()))
        .collect();
    // Match displayed buckets after the shared calendar SQL applies the machine timezone.
    let projection = if columns.split(", ").any(|column| column == "ts5") {
        "* EXCEPT(ts5), toString(ts5) AS ts5"
    } else {
        "*"
    };
    let full_sql = format!("SELECT {projection} FROM {sql}");
    let rows = super::stats_cache::query(state, &full_sql, &params, cached).await?;
    let sources: HashMap<_, _> = rows
        .iter()
        .map(|row| (key(row, columns), row.clone()))
        .collect();
    Ok(FetchedSources { keys, sources })
}

pub(super) fn apply(data: &mut [Value], fetched: &FetchedSources) -> Result<(), AppError> {
    if data.is_empty() {
        return Ok(());
    }
    for (row, k) in data.iter_mut().zip(&fetched.keys) {
        let empty = json!({});
        let source = fetched.sources.get(k).unwrap_or(&empty);
        super::input_units::correct_totals(row, source)?;
        let total = |name| {
            row.get(name)
                .filter(|v| !v.is_null())
                .map(|_| ch_i64(row, name))
        };
        let requests = ch_i64(row, "requests");
        let values = metrics(
            source,
            requests,
            [total("prompt_tokens"), total("completion_tokens")],
            total("cached_tokens"),
            ch_i64(source, "source_read_n"),
        );
        if let Some(object) = row.as_object_mut() {
            object.extend(values);
            object.extend(super::token_details::metrics(source, requests));
        }
    }
    Ok(())
}

#[allow(dead_code)]
pub(super) async fn enrich(
    state: &okapi_kernel::state::CoreState,
    columns: &str,
    table: &str,
    predicate: &str,
    data: &mut [Value],
    historical: bool,
    cached: bool,
) -> Result<(), AppError> {
    let fetched = fetch(state, columns, table, predicate, data, historical, cached).await?;
    apply(data, &fetched)
}

/// PG ledger summary uses the same per-axis categories and explicitly reported cache pairs.
pub(super) fn pg_sql() -> String {
    let mut fields = vec!["'source_observed', COUNT(*)".to_owned()];
    for (field, column) in [
        ("source_prompt_total", "prompt_tokens"),
        ("source_completion_total", "completion_tokens"),
        ("source_cached_total", "cached_tokens"),
    ] {
        fields.push(format!("'{field}', COALESCE(SUM(b.{column}::bigint),0)"));
    }
    // billing_records 的生成列从 usage_details 算出（与 CH 同名同义）：脏值写入时就是 NULL = 未上报
    let read_flag = "b.cache_read_reported";
    fields.push(format!(
        "'source_read_n', COUNT(*) FILTER (WHERE COALESCE({read_flag}, b.cached_tokens > 0))"
    ));
    // 与 CH 的 `measured` 同一判定：上游原值缺失（含 JSON null、非整数）算估算
    let predicate = |axis: &str, state: &str| {
        let original = format!("b.upstream_{axis}_tokens");
        let condition = match state {
            "upstream" => format!("{original} = b.{axis}_tokens"),
            "estimated" => format!("{original} IS NULL"),
            _ => format!("{original} <> b.{axis}_tokens"),
        };
        format!("b.{axis}_source = '{state}' AND {condition}")
    };
    for axis in ["prompt", "completion"] {
        for state in STATES {
            let condition = predicate(axis, state);
            fields.push(format!(
                "'source_{axis}_{state}_n', COUNT(*) FILTER (WHERE {condition})"
            ));
            fields.push(format!("'source_{axis}_{state}_tokens', COALESCE(SUM(b.{axis}_tokens::bigint) FILTER (WHERE {condition}),0)"));
        }
    }
    let cache = format!(
        "{} AND {read_flag} AND b.cached_tokens <= b.prompt_tokens",
        predicate("prompt", "upstream")
    );
    fields.push(format!("'source_cache_n', COUNT(*) FILTER (WHERE {cache})"));
    for (field, column) in [
        ("source_cache_prompt", "prompt_tokens"),
        ("source_cache_read", "cached_tokens"),
    ] {
        fields.push(format!(
            "'{field}', COALESCE(SUM(b.{column}::bigint) FILTER (WHERE {cache}),0)"
        ));
    }
    fields.join(", ")
}

#[cfg(test)]
mod cache_eligibility_tests {
    use super::cache_eligible_requests;
    use serde_json::json;

    #[test]
    fn requests_without_a_prompt_do_not_make_cache_coverage_incomplete() {
        // 10 upstream-measured requests plus one failure with no prompt at all.
        let row = json!({"source_prompt_upstream_n": 10, "source_prompt_upstream_tokens": 146_000});
        assert_eq!(cache_eligible_requests(&row, 11, Some(146_000)), 10);
        // The unknown request carried tokens: the rate stays unknown.
        assert_eq!(cache_eligible_requests(&row, 11, Some(146_500)), 11);
        // Old rows without provenance counters are not reinterpreted.
        assert_eq!(cache_eligible_requests(&json!({}), 11, Some(146_000)), 11);
        assert_eq!(cache_eligible_requests(&row, 10, Some(146_000)), 10);
    }

    #[test]
    fn coverage_uses_eligible_requests_and_observed_rate_avoids_survivor_bias() {
        // 10 笔有效上游请求 + 1 笔未达上游的 0-prompt 失败请求：
        // 10 笔里仅 1 笔上报了缓存读取（命中 9000/10000），其余 9 笔省略缓存字段（如 Gemini 未命中）。
        let row = json!({
            "source_observed": 11,
            "source_prompt_total": 100_000,
            "source_completion_total": 5_000,
            "source_cached_total": 9_000,
            "source_prompt_upstream_n": 10,
            "source_prompt_upstream_tokens": 100_000,
            "source_cache_n": 1,
            "source_cache_prompt": 10_000,
            "source_cache_read": 9_000,
        });
        let m = super::metrics(&row, 11, [Some(100_000), Some(5_000)], Some(9_000), 1);
        assert_eq!(m["measured_cache_hit_bp"], json!(9_000));
        // 覆盖率分母为 10（eligible）而非 11（含 0-prompt 失败）
        assert_eq!(m["measured_cache_hit_coverage_bp"], json!(1_000));
        // 有效下界命中率 = 9_000 / 100_000 = 900 bp（9%），避免被子集 90% 误导
        assert_eq!(m["observed_cache_hit_bp"], json!(900));
        // 命中率只算上报了缓存的请求，覆盖未满也给出（与 measured 同值）
        assert_eq!(m["cache_hit_bp"], json!(9_000));

        // 当 10 笔有效请求全部上报（含 1 笔 0-prompt 失败）时，覆盖率应为 100%（10000 bp）
        let full = json!({
            "source_observed": 11,
            "source_prompt_total": 100_000,
            "source_completion_total": 5_000,
            "source_cached_total": 50_000,
            "source_prompt_upstream_n": 10,
            "source_prompt_upstream_tokens": 100_000,
            "source_cache_n": 10,
            "source_cache_prompt": 100_000,
            "source_cache_read": 50_000,
        });
        let full_m = super::metrics(&full, 11, [Some(100_000), Some(5_000)], Some(50_000), 10);
        assert_eq!(full_m["measured_cache_hit_coverage_bp"], json!(10_000));
        assert_eq!(full_m["cache_hit_bp"], json!(5_000));
        assert_eq!(full_m["observed_cache_hit_bp"], json!(5_000));
    }
}
