//! Valid-sample duration and TTFT percentiles with conservative, read-only legacy recovery.
//! Never merge raw with the new MV: they overlap. Counts must match the original
//! request aggregate before percentiles can represent the entire selected period.

use super::stats::rate_bp;
use crate::ch_access::ch_i64;
use okapi_kernel::error::AppError;
use serde_json::{Value, json};
use std::collections::HashMap;

use super::performance_source::Kind;
const QUANTILES: [&str; 3] = ["p50_ms", "p95_ms", "p99_ms"];

#[derive(Clone, Copy)]
pub(super) enum Scope {
    Model,
    Channel,
    Timeline(i64),
}

impl Scope {
    fn row_key(self) -> &'static str {
        match self {
            Self::Model => "model",
            Self::Channel => "channel_id",
            Self::Timeline(_) => "bucket",
        }
    }

    fn key(self, raw: bool) -> &'static str {
        match self {
            Self::Model => "model",
            Self::Channel => "channel_id",
            Self::Timeline(_) if raw => "toStartOfFiveMinutes(ts)",
            Self::Timeline(_) => "ts5",
        }
    }

    fn time(self, raw: bool) -> &'static str {
        match (self, raw) {
            (Self::Model, true) => "toStartOfHour(ts)",
            (Self::Model, false) => "hour",
            (_, true) => "toStartOfFiveMinutes(ts)",
            (_, false) => "ts5",
        }
    }

    fn table(self, raw: bool) -> &'static str {
        match (self, raw) {
            (_, true) => "request_log_calls",
            (Self::Model, false) => "mv_model_hour",
            (_, false) => "mv_channel_5min",
        }
    }

    fn key_type(self) -> &'static str {
        match self {
            Self::Model => "String",
            Self::Channel => "UInt32",
            Self::Timeline(_) => "DateTime",
        }
    }
}

fn row_key(row: &Value, key: &str) -> String {
    row[key]
        .as_str()
        .map_or_else(|| row[key].to_string(), str::to_owned)
}

fn build_both_sql(scope: Scope, since: i64, bindings: &str, raw: bool) -> String {
    let ttft_valid = Kind::Ttft.valid();
    let lat_valid = Kind::Latency.valid();
    // 聚合别名避开底层 MV 原始列名（ttft_samples / ttft_q / latency_samples / latency_q），
    // 防止 ClickHouse 同级 SELECT 解析触发 Code 43 聚合参数类型冲突。
    let aggregates = if raw {
        format!(
            "count() AS observed_requests, \
             countIf({ttft_valid}) AS ttft_valid_samples, \
             quantilesIf(0.5, 0.95, 0.99)(ttft_ms, {ttft_valid}) AS ttft_q_merged, \
             countIf({lat_valid}) AS latency_valid_samples, \
             quantilesIf(0.5, 0.95, 0.99)(latency_ms, {lat_valid}) AS latency_q_merged, \
             sumIf(toUInt64(latency_ms), {lat_valid}) AS total_ms, \
             sumIf(toUInt64(completion_tokens), {lat_valid}) AS output_tokens"
        )
    } else {
        "countMerge(requests) AS observed_requests, \
         countIfMerge(ttft_samples) AS ttft_valid_samples, \
         quantilesIfMerge(0.5, 0.95, 0.99)(ttft_q) AS ttft_q_merged, \
         countIfMerge(latency_samples) AS latency_valid_samples, \
         quantilesIfMerge(0.5, 0.95, 0.99)(latency_q) AS latency_q_merged, \
         sumIfMerge(latency_total_ms) AS total_ms, \
         sumIfMerge(latency_output_tokens) AS output_tokens"
            .to_owned()
    };
    // An empty conditional aggregate is NaN. Guard the cast as well as the result:
    // correctness must not depend on the server's short_circuit_function_evaluation.
    let percentiles = [Kind::Ttft.prefix(), Kind::Latency.prefix()]
        .into_iter()
        .flat_map(|prefix| {
            QUANTILES.iter().enumerate().map(move |(n, field)| {
                let index = n + 1;
                format!(
                    "if({prefix}_valid_samples > 0, \
                     toUInt32(if(isFinite({prefix}_q_merged[{index}]), {prefix}_q_merged[{index}], 0)), NULL) AS {prefix}_{field}"
                )
            })
        })
        .collect::<Vec<_>>()
        .join(", ");
    let channel_filter = match scope {
        Scope::Timeline(id) => format!(" AND channel_id = {id}"),
        Scope::Model | Scope::Channel => String::new(),
    };
    let key = scope.key(raw);
    format!(
        "SELECT toString({key}) AS metric_key, {aggregates}, {percentiles} \
         FROM {} WHERE {} >= fromUnixTimestamp({since}) \
         AND {key} IN ({bindings}){channel_filter} GROUP BY {key}",
        scope.table(raw),
        scope.time(raw),
    )
}

/// 将 TTFT 与端到端延迟的分位数/汇总合并为单次 MV（及按需单次 raw 回退）查询，
/// 避免对同一张 `mv_channel_5min` / `mv_model_hour` 重复扫两次。
async fn query_both(
    state: &okapi_kernel::state::CoreState,
    scope: Scope,
    since: i64,
    keys: &[String],
    raw: bool,
    cached: bool,
) -> Result<HashMap<String, Value>, AppError> {
    if keys.is_empty() {
        return Ok(HashMap::new());
    }
    let names: Vec<String> = (0..keys.len()).map(|n| format!("key_{n}")).collect();
    let params: Vec<(&str, &str)> = names
        .iter()
        .zip(keys)
        .map(|(name, key)| (name.as_str(), key.as_str()))
        .collect();
    let bindings = names
        .iter()
        .map(|name| format!("{{{name}:{}}}", scope.key_type()))
        .collect::<Vec<_>>()
        .join(", ");
    let sql = build_both_sql(scope, since, &bindings, raw);
    let rows = super::stats_cache::query(state, &sql, &params, cached).await?;
    Ok(rows
        .iter()
        .map(|row| (row_key(row, "metric_key"), row.clone()))
        .collect())
}

struct CombinedPerfData {
    aggregated: HashMap<String, Value>,
    raw: HashMap<String, Value>,
}

pub(super) struct FetchedQuality {
    keys: Vec<String>,
    perf: CombinedPerfData,
    rates: super::output_rate::QualityRates,
}

async fn fetch_perf(
    state: &okapi_kernel::state::CoreState,
    keys: &[String],
    requests_per_row: &[i64],
    scope: Scope,
    since: i64,
    cached: bool,
) -> Result<CombinedPerfData, AppError> {
    let aggregated = query_both(state, scope, since, keys, false, cached).await?;
    let incomplete: Vec<String> = requests_per_row
        .iter()
        .zip(keys)
        .filter(|(requests, key)| {
            aggregated.get(*key).map(|r| ch_i64(r, "observed_requests")) != Some(**requests)
        })
        .map(|(_, key)| key.clone())
        .collect();
    let raw = query_both(state, scope, since, &incomplete, true, cached).await?;
    Ok(CombinedPerfData { aggregated, raw })
}

fn apply_kind(rows: &mut [Value], keys: &[String], kind: Kind, data: &CombinedPerfData) {
    let prefix = kind.prefix();
    let samples_col = format!("{prefix}_valid_samples");
    for (row, key) in rows.iter_mut().zip(keys) {
        let requests = ch_i64(row, "requests");
        let aggregate = data.aggregated.get(key);
        let recovered = data.raw.get(key);
        let (selected, source) =
            if aggregate.is_some_and(|r| ch_i64(r, "observed_requests") == requests) {
                (aggregate, "aggregate")
            } else if recovered.is_some_and(|r| ch_i64(r, "observed_requests") == requests) {
                (recovered, "raw")
            } else {
                // No union of overlapping data. Report only the better observed subset;
                // neither subset may be advertised as the whole period's percentiles.
                (
                    [aggregate, recovered]
                        .into_iter()
                        .flatten()
                        .filter(|r| ch_i64(r, "observed_requests") <= requests)
                        .max_by_key(|r| ch_i64(r, "observed_requests")),
                    "incomplete",
                )
            };
        let complete = source != "incomplete";
        let observed = selected.map_or(0, |r| ch_i64(r, "observed_requests"));
        let valid_samples = selected.map_or(0, |r| ch_i64(r, &samples_col));
        row[format!("{prefix}_samples")] = json!(valid_samples);
        row[format!("{prefix}_observed_requests")] = json!(observed);
        row[format!("{prefix}_history_coverage_bp")] =
            json!(rate_bp(observed, requests).min(10_000));
        row[format!("{prefix}_history_complete")] = json!(complete);
        row[format!("{prefix}_source")] = json!(source);
        if let Kind::Latency = kind {
            let read = |field| selected.map_or(0, |r| ch_i64(r, field));
            for (key, value) in super::latency::metrics(
                read("total_ms"),
                valid_samples,
                read("output_tokens"),
                requests,
                observed,
            ) {
                row[key] = value;
            }
        }
        for suffix in QUANTILES {
            let field = format!("{prefix}_{suffix}");
            row[&field] = if complete {
                selected.map_or(Value::Null, |r| r[&field].clone())
            } else {
                Value::Null
            };
        }
    }
}

/// 并行拉取合并后的 TTFT+延迟分位（单次 MV 扫描）与输出吞吐率。
pub(super) async fn fetch_all(
    state: &okapi_kernel::state::CoreState,
    rows: &[Value],
    scope: Scope,
    since: i64,
    historical: bool,
    cached: bool,
) -> Result<FetchedQuality, AppError> {
    let keys: Vec<String> = rows.iter().map(|r| row_key(r, scope.row_key())).collect();
    let requests_per_row: Vec<i64> = rows.iter().map(|r| ch_i64(r, "requests")).collect();
    let (perf, rates) = Box::pin(async {
        tokio::try_join!(
            fetch_perf(state, &keys, &requests_per_row, scope, since, cached),
            super::output_rate::fetch_quality(state, rows, scope, since, historical, cached),
        )
    })
    .await?;
    Ok(FetchedQuality { keys, perf, rates })
}

pub(super) fn apply_all(rows: &mut [Value], fetched: &FetchedQuality) {
    apply_kind(rows, &fetched.keys, Kind::Ttft, &fetched.perf);
    apply_kind(rows, &fetched.keys, Kind::Latency, &fetched.perf);
    super::output_rate::apply_quality(rows, &fetched.rates);
}

#[allow(dead_code)]
pub(super) async fn enrich(
    state: &okapi_kernel::state::CoreState,
    rows: &mut [Value],
    scope: Scope,
    since: i64,
    historical: bool,
    cached: bool,
) -> Result<(), AppError> {
    let fetched = fetch_all(state, rows, scope, since, historical, cached).await?;
    apply_all(rows, &fetched);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{Scope, build_both_sql};

    #[test]
    fn combined_perf_sql_avoids_mv_column_alias_collisions() {
        let mv_model = build_both_sql(Scope::Model, 1_700_000_000, "{key_0:String}", false);
        assert!(
            mv_model.contains("FROM mv_model_hour WHERE hour >= fromUnixTimestamp(1700000000)")
        );
        assert!(mv_model.contains("AS ttft_valid_samples"));
        assert!(mv_model.contains("AS ttft_q_merged"));
        assert!(mv_model.contains("AS latency_valid_samples"));
        assert!(mv_model.contains("AS latency_q_merged"));
        assert!(!mv_model.contains("AS ttft_samples"));
        assert!(!mv_model.contains("AS ttft_q,"));
        assert!(!mv_model.contains("AS latency_samples"));
        assert!(!mv_model.contains("AS latency_q,"));
        assert!(mv_model.contains("AS ttft_p50_ms"));
        assert!(mv_model.contains("AS latency_p99_ms"));

        let timeline = build_both_sql(
            Scope::Timeline(42),
            1_700_000_000,
            "{key_0:DateTime}",
            false,
        );
        assert!(
            timeline.contains("FROM mv_channel_5min WHERE ts5 >= fromUnixTimestamp(1700000000)")
        );
        assert!(timeline.contains("AND channel_id = 42"));

        let raw = build_both_sql(Scope::Channel, 1_700_000_000, "{key_0:UInt32}", true);
        assert!(raw.contains("FROM request_log_calls"));
        assert!(raw.contains("quantilesIf(0.5, 0.95, 0.99)(ttft_ms,"));
        assert!(raw.contains("quantilesIf(0.5, 0.95, 0.99)(latency_ms,"));
    }
}
