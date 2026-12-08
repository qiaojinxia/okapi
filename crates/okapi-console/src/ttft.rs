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

async fn query(
    state: &okapi_kernel::state::CoreState,
    scope: Scope,
    since: i64,
    keys: &[String],
    raw: bool,
    kind: Kind,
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
    let prefix = kind.prefix();
    let valid = kind.valid();
    let aggregates = if raw {
        format!(
            "count() AS observed_requests, countIf({valid}) AS valid_samples, \
             quantilesIf(0.5, 0.95, 0.99)({prefix}_ms, {valid}) AS q"
        )
    } else {
        format!(
            "countMerge(requests) AS observed_requests, countIfMerge({prefix}_samples) AS valid_samples, \
         quantilesIfMerge(0.5, 0.95, 0.99)({prefix}_q) AS q"
        )
    };
    let aggregates = match (kind, raw) {
        (Kind::Latency, true) => format!(
            "{aggregates}, sumIf(toUInt64(latency_ms), {valid}) AS total_ms, sumIf(toUInt64(completion_tokens), {valid}) AS output_tokens"
        ),
        (Kind::Latency, false) => format!(
            "{aggregates}, sumIfMerge(latency_total_ms) AS total_ms, sumIfMerge(latency_output_tokens) AS output_tokens"
        ),
        (Kind::Ttft, _) => aggregates,
    };
    // An empty conditional aggregate is NaN. Guard the cast as well as the result:
    // correctness must not depend on the server's short_circuit_function_evaluation.
    let percentiles = QUANTILES
        .iter()
        .enumerate()
        .map(|(n, field)| {
            let index = n + 1;
            format!(
                "if(valid_samples > 0, \
                 toUInt32(if(isFinite(q[{index}]), q[{index}], 0)), NULL) AS {prefix}_{field}"
            )
        })
        .collect::<Vec<_>>()
        .join(", ");
    let channel_filter = match scope {
        Scope::Timeline(id) => format!(" AND channel_id = {id}"),
        Scope::Model | Scope::Channel => String::new(),
    };
    let key = scope.key(raw);
    let sql = format!(
        "SELECT toString({key}) AS metric_key, {aggregates}, {percentiles} \
         FROM {} WHERE {} >= fromUnixTimestamp({since}) \
         AND {key} IN ({bindings}){channel_filter} GROUP BY {key}",
        scope.table(raw),
        scope.time(raw),
    );
    let rows = super::stats_cache::query(state, &sql, &params, cached).await?;
    Ok(rows
        .iter()
        .map(|row| (row_key(row, "metric_key"), row.clone()))
        .collect())
}

struct KindData {
    aggregated: HashMap<String, Value>,
    raw: HashMap<String, Value>,
}

pub(super) struct FetchedQuality {
    keys: Vec<String>,
    ttft: KindData,
    latency: KindData,
    rates: super::output_rate::QualityRates,
}

async fn fetch_kind(
    state: &okapi_kernel::state::CoreState,
    keys: &[String],
    requests_per_row: &[i64],
    scope: Scope,
    since: i64,
    kind: Kind,
    cached: bool,
) -> Result<KindData, AppError> {
    let aggregated = query(state, scope, since, keys, false, kind, cached).await?;
    let incomplete: Vec<String> = requests_per_row
        .iter()
        .zip(keys)
        .filter(|(requests, key)| {
            aggregated.get(*key).map(|r| ch_i64(r, "observed_requests")) != Some(**requests)
        })
        .map(|(_, key)| key.clone())
        .collect();
    let raw = query(state, scope, since, &incomplete, true, kind, cached).await?;
    Ok(KindData { aggregated, raw })
}

fn apply_kind(rows: &mut [Value], keys: &[String], kind: Kind, data: &KindData) {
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
        let prefix = kind.prefix();
        row[format!("{prefix}_samples")] =
            json!(selected.map_or(0, |r| ch_i64(r, "valid_samples")));
        row[format!("{prefix}_observed_requests")] = json!(observed);
        row[format!("{prefix}_history_coverage_bp")] =
            json!(rate_bp(observed, requests).min(10_000));
        row[format!("{prefix}_history_complete")] = json!(complete);
        row[format!("{prefix}_source")] = json!(source);
        if let Kind::Latency = kind {
            let read = |field| selected.map_or(0, |r| ch_i64(r, field));
            for (key, value) in super::latency::metrics(
                read("total_ms"),
                read("valid_samples"),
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

/// 并行拉取 TTFT、端到端延迟与输出吞吐率三路质量指标（此前三路串行 3–6 次 CH 往返）。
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
    let (ttft, latency, rates) = Box::pin(async {
        tokio::try_join!(
            fetch_kind(
                state,
                &keys,
                &requests_per_row,
                scope,
                since,
                Kind::Ttft,
                cached
            ),
            fetch_kind(
                state,
                &keys,
                &requests_per_row,
                scope,
                since,
                Kind::Latency,
                cached
            ),
            super::output_rate::fetch_quality(state, rows, scope, since, historical, cached),
        )
    })
    .await?;
    Ok(FetchedQuality {
        keys,
        ttft,
        latency,
        rates,
    })
}

pub(super) fn apply_all(rows: &mut [Value], fetched: &FetchedQuality) {
    apply_kind(rows, &fetched.keys, Kind::Ttft, &fetched.ttft);
    apply_kind(rows, &fetched.keys, Kind::Latency, &fetched.latency);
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
