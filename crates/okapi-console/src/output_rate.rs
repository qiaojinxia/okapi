//! Token throughput has its own paired samples; character latency is not a Token denominator.
use super::stats::scaled_ratio;
use crate::ch_access::ch_i64;
use serde_json::{Map, Value, json};

pub(super) const FIELDS: [&str; 6] = [
    "output_rate_observed",
    "output_rate_sum",
    "output_rate_samples",
    "output_rate_output",
    "output_rate_known",
    "output_rate_tokens",
];
const TOKEN: &str = "input_unit = 'tokens' AND isNull(input_characters)";
const DURATION: &str = "ifNull(latency_reported, toUInt8(latency_ms > 0)) = 1";
pub(super) const MERGED: &str = "countMerge(requests) AS output_rate_observed, sumIfMerge(output_rate_sum) AS output_rate_sum, countIfMerge(output_rate_samples) AS output_rate_samples, sumIfMerge(output_rate_output) AS output_rate_output, countIfMerge(output_rate_known) AS output_rate_known, countIfMerge(output_rate_tokens) AS output_rate_tokens";

pub(super) fn raw_sql() -> String {
    let valid = format!("({TOKEN}) AND {DURATION}");
    format!(
        "count() AS output_rate_observed, sumIf(toUInt64(latency_ms), {valid}) AS output_rate_sum, countIf({valid}) AS output_rate_samples, sumIf(toUInt64(completion_tokens), {valid}) AS output_rate_output, countIf(({TOKEN}) OR ({})) AS output_rate_known, countIf({TOKEN}) AS output_rate_tokens",
        super::input_units::VALID_CHAR
    )
}

pub(super) fn pg_sql() -> String {
    let token = "b.input_unit = 'tokens' AND b.input_characters IS NULL";
    let valid = format!("({token}) AND b.status IN (20,30,40) AND b.latency_ms >= 0");
    let character = super::input_units::PG_VALID_CHAR;
    format!(
        "'output_rate_observed', COUNT(*), 'output_rate_sum', COALESCE(SUM(b.latency_ms) FILTER (WHERE {valid}), 0), 'output_rate_samples', COUNT(*) FILTER (WHERE {valid}), 'output_rate_output', COALESCE(SUM(b.completion_tokens) FILTER (WHERE {valid}), 0), 'output_rate_known', COUNT(*) FILTER (WHERE ({token}) OR ({character})), 'output_rate_tokens', COUNT(*) FILTER (WHERE {token})"
    )
}

pub(super) fn sum_sql() -> String {
    FIELDS
        .map(|field| format!("sum({field}) AS {field}"))
        .join(", ")
}

pub(super) fn accumulate(total: &mut Value, row: &Value) {
    for field in FIELDS {
        total[field] = json!(ch_i64(total, field).saturating_add(ch_i64(row, field)));
    }
}

pub(super) fn prepared_with_calibration(
    keys: &str,
    table: &str,
    predicate: &str,
    historical: bool,
) -> String {
    let base = uncalibrated(keys, predicate);
    if !historical {
        return base;
    }
    let correction = super::input_units::correction_source(keys, predicate);
    let time = time_sql(table);
    let expected = format!(
        "(WITH {time} SELECT {keys},countMerge(requests) AS n FROM {table} WHERE {predicate} GROUP BY {keys})"
    );
    let selected_keys = keys
        .split(", ")
        .map(|key| format!("r.{key} AS {key}"))
        .collect::<Vec<_>>()
        .join(", ");
    let known = "r.output_rate_known+ifNull(c.legacy_character_n,0)";
    // Proven old characters can establish non-Token coverage even when their
    // rate MV was never installed. They add no Token/duration sample.
    // `e.n` is read from another MV and may trail in-flight inserts; the rate MV's own
    // request count bounds its known units atomically.
    format!(
        "(SELECT {selected_keys},greatest(r.output_rate_observed,{known})+toInt64(throwIf({known}>greatest(e.n,r.output_rate_observed))) AS output_rate_observed,r.output_rate_sum,r.output_rate_samples,r.output_rate_output,{known} AS output_rate_known,r.output_rate_tokens FROM {} r LEFT JOIN {} c ON {} LEFT JOIN {} e ON {})",
        super::analysis_source::as_view(&base),
        super::analysis_source::as_view(&correction),
        super::analysis_source::join_on("r", "c", keys),
        super::analysis_source::as_view(&expected),
        super::analysis_source::join_on("r", "e", keys),
    )
}

fn time_sql(table: &str) -> &'static str {
    super::observation_sources::Grain::for_table(table).time_sql()
}

fn uncalibrated(keys: &str, predicate: &str) -> String {
    let pruned = super::usage_details::with_ts5_pruning(predicate);
    let aggregate = format!(
        "WITH toStartOfHour(ts5) AS hour, toDate(ts5) AS day SELECT {keys}, {MERGED} FROM mv_analysis_5min WHERE {pruned}"
    );
    super::measurement_coverage::aggregate_source(keys, &aggregate)
}

pub(super) fn metrics(row: &Value, requests: i64) -> Map<String, Value> {
    let read = |field| ch_i64(row, field);
    let [observed, duration, samples, output, known, tokens] = FIELDS.map(read);
    let valid = requests >= 0
        && [observed, duration, samples, output, known, tokens]
            .iter()
            .all(|v| *v >= 0)
        && samples <= tokens
        && tokens <= known
        && known <= observed
        && observed <= requests
        && (samples > 0 || (duration == 0 && output == 0));
    let [observed, duration, samples, output, known, tokens] = if valid {
        [observed, duration, samples, output, known, tokens]
    } else {
        [0; 6]
    };
    let history_complete = requests > 0 && observed == requests;
    let unit_complete = requests > 0 && known == requests;
    let complete = history_complete && unit_complete;
    let speed = if samples > 0 && duration > 0 {
        json!(scaled_ratio(output, duration, 1_000_000))
    } else {
        Value::Null
    };
    let full = if complete { speed.clone() } else { Value::Null };
    let coverage = |count| {
        if requests > 0 {
            json!(scaled_ratio(count, requests, 10_000))
        } else {
            Value::Null
        }
    };
    json!({
        "tokens_per_1k_sec":full,"avg_output_tps_milli":full,
        "observed_output_tps_milli":speed,
        "output_tps_basis":"settled_token_output_per_measured_token_request_latency",
        "output_tps_observed_requests":observed,
        "output_tps_unit_known_requests":known,
        "output_tps_token_requests":tokens,
        "output_tps_samples":samples,
        "output_tps_duration_ms":duration,
        "output_tps_completion_tokens":output,
        "output_tps_unknown_unit_requests":requests.saturating_sub(known),
        "output_tps_history_coverage_bp":coverage(observed),
        "output_tps_unit_coverage_bp":coverage(known),
        "output_tps_sample_coverage_bp":if tokens>0 {json!(scaled_ratio(samples,tokens,10_000))} else {Value::Null},
        "output_tps_history_complete":history_complete,
        "output_tps_unit_complete":unit_complete,
        "performance_completion_tokens":output
    }).as_object().cloned().unwrap_or_default()
}

pub(super) async fn fetch_entities(
    state: &okapi_kernel::state::CoreState,
    rows: &[Value],
    key: &str,
    table: &str,
    predicate: &str,
    historical: bool,
    cached: bool,
) -> Result<Vec<Value>, okapi_kernel::error::AppError> {
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let source = prepared_with_calibration(key, table, predicate, historical);
    let sql = format!("SELECT toString({key}) AS metric_key, * FROM {source}");
    super::stats_cache::query(state, &sql, &[], cached)
        .await
        .map(std::sync::Arc::unwrap_or_clone)
}

pub(super) fn apply_entities(rows: &mut [Value], key: &str, data: &[Value]) {
    let rates: std::collections::HashMap<_, _> = data
        .iter()
        .filter_map(|row| row["metric_key"].as_str().map(|id| (id, row)))
        .collect();
    let empty = json!({});
    for row in rows {
        let rate = rates
            .get(row[key].as_str().unwrap_or_default())
            .copied()
            .unwrap_or(&empty);
        let requests = ch_i64(row, "requests");
        if let Some(object) = row.as_object_mut() {
            object.extend(metrics(rate, requests));
        }
    }
}

pub(super) async fn fetch_model_days(
    state: &okapi_kernel::state::CoreState,
    rows: &[Value],
    table: &str,
    predicate: &str,
    historical: bool,
    cached: bool,
) -> Result<Vec<Value>, okapi_kernel::error::AppError> {
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let source = prepared_with_calibration("day, model", table, predicate, historical);
    let sql = format!("SELECT * FROM {source}");
    super::stats_cache::query(state, &sql, &[], cached)
        .await
        .map(std::sync::Arc::unwrap_or_clone)
}

pub(super) fn apply_model_days(rows: &mut [Value], data: &[Value]) {
    let key = |row: &Value| {
        (
            row["day"].as_str().unwrap_or_default().to_owned(),
            row["model"].as_str().unwrap_or_default().to_owned(),
        )
    };
    let rates: std::collections::HashMap<_, _> = data.iter().map(|row| (key(row), row)).collect();
    let empty = json!({});
    for row in rows {
        let rate = rates.get(&key(row)).copied().unwrap_or(&empty);
        let requests = ch_i64(row, "requests");
        if let Some(object) = row.as_object_mut() {
            object.extend(metrics(rate, requests));
        }
    }
}

pub(super) struct QualityRates {
    values: Vec<String>,
    rows: Vec<Value>,
}

pub(super) async fn fetch_quality(
    state: &okapi_kernel::state::CoreState,
    rows: &[Value],
    scope: super::ttft::Scope,
    since: i64,
    historical: bool,
    cached: bool,
) -> Result<QualityRates, okapi_kernel::error::AppError> {
    use super::ttft::Scope;
    let (key, row_key, table, predicate, kind) = match scope {
        Scope::Model => (
            "model",
            "model",
            "mv_model_hour",
            format!("hour >= fromUnixTimestamp({since})"),
            "String",
        ),
        Scope::Channel => (
            "channel_id",
            "channel_id",
            "mv_channel_5min",
            format!("ts5 >= fromUnixTimestamp({since})"),
            "UInt32",
        ),
        Scope::Timeline(id) => (
            "ts5",
            "bucket",
            "mv_channel_5min",
            format!("ts5 >= fromUnixTimestamp({since}) AND channel_id = {id}"),
            "DateTime",
        ),
    };
    if rows.is_empty() {
        return Ok(QualityRates {
            values: Vec::new(),
            rows: Vec::new(),
        });
    }
    let values: Vec<String> = rows
        .iter()
        .map(|row| {
            row[row_key]
                .as_str()
                .map_or_else(|| row[row_key].to_string(), str::to_owned)
        })
        .collect();
    let names: Vec<String> = (0..values.len()).map(|i| format!("rate_key_{i}")).collect();
    let bindings = names
        .iter()
        .map(|name| format!("{{{name}:{kind}}}"))
        .collect::<Vec<_>>()
        .join(", ");
    let params: Vec<(&str, &str)> = names
        .iter()
        .zip(&values)
        .map(|(name, value)| (name.as_str(), value.as_str()))
        .collect();
    let source = prepared_with_calibration(
        key,
        table,
        &format!("{predicate} AND {key} IN ({bindings})"),
        historical,
    );
    let sql = format!("SELECT toString({key}) AS metric_key, * FROM {source}");
    let data = super::stats_cache::query(state, &sql, &params, cached)
        .await
        .map(std::sync::Arc::unwrap_or_clone)?;
    Ok(QualityRates { values, rows: data })
}

pub(super) fn apply_quality(rows: &mut [Value], fetched: &QualityRates) {
    if rows.is_empty() {
        return;
    }
    let map: std::collections::HashMap<_, _> = fetched
        .rows
        .iter()
        .filter_map(|row| row["metric_key"].as_str().map(|key| (key, row)))
        .collect();
    let empty = json!({});
    for (row, key) in rows.iter_mut().zip(&fetched.values) {
        let rate = map.get(key.as_str()).copied().unwrap_or(&empty);
        let requests = ch_i64(row, "requests");
        if let Some(object) = row.as_object_mut() {
            object.extend(metrics(rate, requests));
        }
    }
}

#[allow(dead_code)]
pub(super) async fn enrich_quality(
    state: &okapi_kernel::state::CoreState,
    rows: &mut [Value],
    scope: super::ttft::Scope,
    since: i64,
    historical: bool,
    cached: bool,
) -> Result<(), okapi_kernel::error::AppError> {
    let fetched = fetch_quality(state, rows, scope, since, historical, cached).await?;
    apply_quality(rows, &fetched);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn units_pair_outputs_and_duration_preserving_zero_partial_and_integer_precision() {
        let mut row = json!({"output_rate_observed":2,"output_rate_known":2,"output_rate_tokens":1,"output_rate_samples":1,"output_rate_sum":1000,"output_rate_output":200});
        assert_eq!(metrics(&row, 2)["tokens_per_1k_sec"], 200_000);
        let partial = metrics(&row, 3);
        assert!(partial["tokens_per_1k_sec"].is_null());
        assert_eq!(partial["observed_output_tps_milli"], 200_000);
        assert_eq!(partial["output_tps_unknown_unit_requests"], 1);
        let mut unknown_row = row.clone();
        unknown_row["output_rate_observed"] = json!(3);
        let unknown = metrics(&unknown_row, 3);
        assert_eq!(unknown["output_tps_history_complete"], true);
        assert_eq!(unknown["output_tps_unit_complete"], false);
        assert!(unknown["tokens_per_1k_sec"].is_null());
        row["output_rate_output"] = json!(0);
        assert_eq!(metrics(&row, 2)["tokens_per_1k_sec"], 0);
        row["output_rate_sum"] = json!(0);
        assert!(metrics(&row, 2)["tokens_per_1k_sec"].is_null());
        row["output_rate_sum"] = json!(200_000_000_000_i64);
        row["output_rate_output"] = json!(20_000_000_000_000_i64);
        assert_eq!(metrics(&row, 2)["tokens_per_1k_sec"], 100_000_000);
        row["output_rate_samples"] = json!(2);
        assert!(metrics(&row, 2)["observed_output_tps_milli"].is_null());
    }

    #[test]
    fn non_historical_output_rate_omits_legacy_final_and_expected_joins() {
        let fast =
            prepared_with_calibration("day, model", "mv_analysis_5min", "day = today()", false);
        assert!(!fast.contains("legacy_speech_units_v1"));
        assert!(!fast.contains("LEFT JOIN"));
        assert!(fast.contains("mv_analysis_5min"));

        let slow =
            prepared_with_calibration("day, model", "mv_analysis_5min", "day = today()", true);
        assert!(slow.contains("legacy_speech_units_v1 FINAL"));
        assert!(slow.contains("LEFT JOIN"));
    }
}
