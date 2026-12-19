//! 日历窗口与门户附加指标；历史缺失的采集维度返回 null，不显示成零。
use super::stats::scaled_ratio;
use crate::ch_access::ch_i64;
use chrono::{Days, NaiveDate};
use okapi_kernel::error::AppError;
use okapi_store::ChClient;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::Duration;

/// 日历时钟短缓存：同实例、同统计时区 10 秒内单飞复用 ClickHouse `today()/timezone()/now()` 响应，
/// 消除首页 / 分析页并发爆发时白打 5–8 趟时钟查询；接近跨日（23:59:45 之后）不保留缓存，避免日期滞后。
const CALENDAR_CLOCK_TTL: Duration = Duration::from_secs(10);
const CALENDAR_CACHE_CAP: u64 = 32;

#[derive(Clone)]
struct CachedClock {
    today: String,
    timezone: String,
    generated_at: String,
}

static CALENDAR_CLOCK_CACHE: LazyLock<moka::future::Cache<(String, String), CachedClock>> =
    LazyLock::new(|| {
        moka::future::Cache::builder()
            .max_capacity(CALENDAR_CACHE_CAP)
            .time_to_live(CALENDAR_CLOCK_TTL)
            .build()
    });

fn near_midnight(generated_at: &str) -> bool {
    // 格式 "YYYY-MM-DD HH:MM:SS"
    generated_at
        .get(11..19)
        .is_some_and(|hms| hms >= "23:59:45")
}

pub struct CalendarWindow {
    pub start: NaiveDate,
    pub end: NaiveDate,
    pub today: String,
    pub timezone: String,
    pub generated_at: String,
}

impl CalendarWindow {
    pub async fn read(
        ch: &ChClient,
        days: u32,
        start: Option<&str>,
        end: Option<&str>,
    ) -> Result<Self, AppError> {
        let zone_key = okapi_store::timezone::reporting_timezone()
            .unwrap_or_default()
            .to_owned();
        let cache_key = (ch.base_url().to_owned(), zone_key);
        let clock = CALENDAR_CLOCK_CACHE
            .try_get_with(cache_key.clone(), async {
                let rows = ch
                    .query_json_each_row(
                        "SELECT toString(today()) AS today, timezone() AS timezone, toString(now()) AS generated_at",
                    )
                    .await?;
                let meta = rows.first().ok_or_else(AppError::internal)?;
                let today = meta["today"]
                    .as_str()
                    .ok_or_else(AppError::internal)?
                    .to_owned();
                let timezone = meta["timezone"].as_str().unwrap_or("UTC").to_owned();
                let generated_at = meta["generated_at"].as_str().unwrap_or_default().to_owned();
                Ok::<_, AppError>(CachedClock {
                    today,
                    timezone,
                    generated_at,
                })
            })
            .await
            .map_err(|err| (*err).clone())?;
        if near_midnight(&clock.generated_at) {
            CALENDAR_CLOCK_CACHE.invalidate(&cache_key).await;
        }
        let current = parse_date(&clock.today)?;
        let (start, end) = Self::bounds(current, days, start, end)?;
        Ok(Self {
            start,
            end,
            today: clock.today,
            timezone: clock.timezone,
            generated_at: clock.generated_at,
        })
    }

    pub(super) fn bounds(
        today: NaiveDate,
        days: u32,
        start: Option<&str>,
        end: Option<&str>,
    ) -> Result<(NaiveDate, NaiveDate), AppError> {
        match (start, end) {
            (None, None) => Ok((today - Days::new(u64::from(days.clamp(1, 366) - 1)), today)),
            (Some(start), Some(end)) => {
                let start = parse_date(start)?;
                let end = parse_date(end)?;
                if start > end || end > today || (end - start).num_days() >= 366 {
                    return Err(AppError::bad_request().with_param("date_range"));
                }
                Ok((start, end))
            }
            _ => Err(AppError::bad_request().with_param("date_range")),
        }
    }

    pub fn days(&self) -> i64 {
        (self.end - self.start).num_days() + 1
    }
    pub fn day_filter(&self) -> String {
        format!(
            "day >= toDate('{}') AND day <= toDate('{}')",
            self.start, self.end
        )
    }
    pub fn json(&self) -> Value {
        json!({"start_date": self.start.to_string(), "end_date": self.end.to_string(), "today": self.today,
            "timezone": self.timezone, "generated_at": self.generated_at})
    }
}

fn parse_date(value: &str) -> Result<NaiveDate, AppError> {
    NaiveDate::parse_from_str(value, "%Y-%m-%d")
        .ok()
        .filter(|date| date.to_string() == value && ("1970-01-01"..="2148-12-31").contains(&value))
        .ok_or_else(|| AppError::bad_request().with_param("date_range"))
}

/// 从包含 `day` 或 `hour` 约束的过滤谓词中提取保守的裸列 `ts5` 时间包络，
/// 用于挂在 `mv_analysis_5min` 的 `WHERE` 前缀以触发 `PARTITION BY toYYYYMM(ts5)` 与
/// `ORDER BY (ts5, ...)` 主键区间裁剪（避免 `toDate(ts5)` 被 `throwIf` 包裹后全表扫描）。
///
/// 任意 IANA 时区偏移均在 `UTC-12..UTC+14` 之内：对本地日界 `[min_day, max_day]`
/// 向外各留足 1 天 UTC 余量（`min_day - 1d 00:00:00 UTC` 至 `max_day + 2d 00:00:00 UTC`）
/// 恒为严格超集，既不会漏行，也不会隐藏任何跨午夜的 5 分钟桶。
pub(crate) fn with_ts5_pruning(predicate: &str) -> String {
    match ts5_pruning_prefix(predicate) {
        Some(prefix) => format!("{prefix} AND ({predicate})"),
        None => predicate.to_owned(),
    }
}

fn ts5_pruning_prefix(predicate: &str) -> Option<String> {
    if predicate.contains("ts5 ")
        || predicate.contains("ts5>")
        || predicate.contains("ts5<")
        || predicate.contains("ts5=")
        || predicate.contains("NOT ")
        || predicate.contains("not ")
    {
        return None;
    }
    if predicate.contains("day") && predicate.contains("toDate('") {
        let mut min_start: Option<NaiveDate> = None;
        let mut max_end: Option<NaiveDate> = None;
        let mut all_have_start = true;
        let mut all_have_end = true;
        for branch in predicate.split(" OR ") {
            let (branch_start, branch_end) = extract_day_bounds(branch)?;
            match branch_start {
                Some(d) => min_start = Some(min_start.map_or(d, |cur| cur.min(d))),
                None => all_have_start = false,
            }
            match branch_end {
                Some(d) => max_end = Some(max_end.map_or(d, |cur| cur.max(d))),
                None => all_have_end = false,
            }
        }
        let mut parts = Vec::new();
        if all_have_start
            && let Some(start) = min_start
            && let Some(low) = start.checked_sub_days(Days::new(1))
        {
            parts.push(format!("ts5 >= toDateTime('{low} 00:00:00', 'UTC')"));
        }
        if all_have_end
            && let Some(end) = max_end
            && let Some(high) = end.checked_add_days(Days::new(2))
        {
            parts.push(format!("ts5 < toDateTime('{high} 00:00:00', 'UTC')"));
        }
        if !parts.is_empty() {
            return Some(parts.join(" AND "));
        }
        return None;
    }
    if !predicate.contains(" OR ") && !predicate.contains(" or ") {
        if let Some(rest) = predicate.split("hour >= fromUnixTimestamp(").nth(1)
            && let Some(digits) = rest.split(')').next()
            && !digits.is_empty()
            && digits.bytes().all(|b| b.is_ascii_digit() || b == b'-')
        {
            return Some(format!("ts5 >= fromUnixTimestamp({digits})"));
        }
        if let Some(rest) = predicate.split("hour >= now() - INTERVAL ").nth(1) {
            let mut tokens = rest.split_whitespace();
            if let (Some(n), Some(unit)) = (tokens.next(), tokens.next())
                && !n.is_empty()
                && n.bytes().all(|b| b.is_ascii_digit())
                && matches!(unit, "DAY" | "HOUR" | "MINUTE" | "SECOND")
            {
                return Some(format!("ts5 >= now() - INTERVAL {n} {unit}"));
            }
        }
    }
    None
}

fn extract_day_bounds(branch: &str) -> Option<(Option<NaiveDate>, Option<NaiveDate>)> {
    if branch.contains("today()")
        || branch.contains(" or ")
        || branch.contains("!=")
        || branch.contains("<>")
    {
        return None;
    }
    let mut start: Option<NaiveDate> = None;
    let mut end: Option<NaiveDate> = None;
    let marker = "toDate('";
    let mut search_from = 0;
    while let Some(rel) = branch[search_from..].find(marker) {
        let pos = search_from + rel;
        let date_start = pos + marker.len();
        let date_end = date_start + 10;
        let date_str = branch.get(date_start..date_end)?;
        if !branch[date_end..].starts_with("')") {
            return None;
        }
        let date = NaiveDate::parse_from_str(date_str, "%Y-%m-%d").ok()?;
        let lhs = branch[..pos].trim_end();
        let (op_prefix, is_lower, is_upper) = if let Some(p) = lhs.strip_suffix(">=") {
            (p, true, false)
        } else if let Some(p) = lhs.strip_suffix("<=") {
            (p, false, true)
        } else if let Some(p) = lhs.strip_suffix('>') {
            (p, true, false)
        } else if let Some(p) = lhs.strip_suffix('<') {
            (p, false, true)
        } else if let Some(p) = lhs.strip_suffix('=') {
            (p, true, true)
        } else {
            search_from = date_end + 2;
            continue;
        };
        let col = op_prefix.trim_end();
        if let Some(before_day) = col.strip_suffix("day")
            && before_day
                .as_bytes()
                .last()
                .is_none_or(|b| !b.is_ascii_alphanumeric() && *b != b'_')
        {
            if is_lower {
                start = Some(start.map_or(date, |cur| cur.max(date)));
            }
            if is_upper {
                end = Some(end.map_or(date, |cur| cur.min(date)));
            }
        }
        search_from = date_end + 2;
    }
    Some((start, end))
}

fn row_key(row: &Value) -> (String, String) {
    (
        row["day"].as_str().unwrap_or_default().to_owned(),
        row["model"].as_str().unwrap_or_default().to_owned(),
    )
}

async fn source_rows(
    state: &okapi_kernel::state::CoreState,
    owner: &str,
    range: &str,
    historical: bool,
    cached: bool,
) -> Result<HashMap<(String, String), Value>, AppError> {
    let source_sql = super::token_details::with_provenance(
        "day, model",
        "mv_key_model_day",
        &format!("{owner} AND {range}"),
        historical,
    );
    let sql = format!("SELECT * FROM {source_sql}");
    let sources = super::stats_cache::query(state, &sql, &[], cached).await?;
    Ok(sources.iter().map(|r| (row_key(r), r.clone())).collect())
}

type ModelDayRows = HashMap<(String, String), Value>;

pub(super) enum FetchedDetails {
    /// 无历史语音字符校准：单次扫描 `mv_analysis_5min` 同时拉齐 provenance / token_details /
    /// input_units / perf / cache / output_rate（把原先 3 次查询 + 4 次 JOIN 压成 1 次扫描）。
    Unified(ModelDayRows),
    /// 含历史语音字符校准：保留旧的三路查询 + `legacy_speech_units_v1 FINAL` 校准路径。
    Split {
        sources: ModelDayRows,
        perf: ModelDayRows,
        rates: ModelDayRows,
    },
}

fn unified_details_sql(owner: &str, range: &str) -> String {
    let predicate = with_ts5_pruning(&format!("{owner} AND {range}"));
    format!(
        "WITH toStartOfHour(ts5) AS hour, toDate(ts5) AS day \
         SELECT day, model, \
                toInt64(countMerge(requests)) AS latency_observed, \
                toInt64(sumIfMerge(latency_sum)) AS latency_sum, \
                toInt64(countIfMerge(latency_samples)) AS latency_samples, \
                toInt64(sumIfMerge(latency_output)) AS latency_output, \
                toInt64(countMerge(requests)) AS ttft_observed, \
                toInt64(sumIfMerge(ttft_sum)) AS ttft_sum, \
                toInt64(countIfMerge(ttft_samples)) AS ttft_samples, \
                {}, \
                toInt64(countMerge(requests)) AS cache_expected, \
                {}, \
                {}, \
                {}, \
                {}, \
                toInt64(0) AS legacy_characters, \
                toInt64(0) AS legacy_character_n \
         FROM mv_analysis_5min WHERE {predicate} GROUP BY day, model",
        super::cache_usage::MERGED,
        super::usage_sources::merged_sql_reusing_cache_read(),
        super::token_details::merged_sql(&super::token_details::FIELDS),
        super::input_units::MERGED,
        super::output_rate::MERGED,
    )
}

fn cache_write_metrics(
    writes: i64,
    cached: i64,
    prompt: i64,
    requests: i64,
    eligible: i64,
    known: i64,
    read_known: i64,
) -> [(&'static str, Value); 5] {
    let write_complete = eligible > 0 && known == eligible;
    let ratio_complete = write_complete && read_known == eligible && writes > 0;
    [
        (
            "cache_write_tokens",
            if known == requests {
                json!(writes)
            } else {
                Value::Null
            },
        ),
        (
            "recorded_cache_write_tokens",
            if known > 0 || writes > 0 {
                json!(writes)
            } else {
                Value::Null
            },
        ),
        ("cache_write_known_requests", json!(known)),
        (
            "cache_write_bp",
            if write_complete && prompt > 0 {
                json!(scaled_ratio(writes, prompt, 10_000))
            } else {
                Value::Null
            },
        ),
        (
            "cache_read_write_ratio_bp",
            if ratio_complete {
                json!(scaled_ratio(cached, writes, 10_000))
            } else {
                Value::Null
            },
        ),
    ]
}

async fn metrics_rows(
    state: &okapi_kernel::state::CoreState,
    owner: &str,
    range: &str,
    historical: bool,
    cached: bool,
) -> Result<(ModelDayRows, ModelDayRows), AppError> {
    let predicate = format!("{owner} AND {range}");
    let combined_predicate = with_ts5_pruning(&predicate);
    let combined_sql = format!(
        "WITH toStartOfHour(ts5) AS hour, toDate(ts5) AS day \
         SELECT day, model, \
                toInt64(countMerge(requests)) AS latency_observed, \
                toInt64(sumIfMerge(latency_sum)) AS latency_sum, \
                toInt64(countIfMerge(latency_samples)) AS latency_samples, \
                toInt64(sumIfMerge(latency_output)) AS latency_output, \
                toInt64(countMerge(requests)) AS ttft_observed, \
                toInt64(sumIfMerge(ttft_sum)) AS ttft_sum, \
                toInt64(countIfMerge(ttft_samples)) AS ttft_samples, \
                {}, \
                toInt64(countMerge(requests)) AS cache_expected \
         FROM mv_analysis_5min WHERE {combined_predicate} GROUP BY day, model",
        super::cache_usage::MERGED,
    );
    let rate_sql = format!(
        "SELECT * FROM {}",
        super::output_rate::prepared_with_calibration(
            "day, model",
            "mv_analysis_5min",
            &predicate,
            historical,
        )
    );
    let (combined, rate) = tokio::try_join!(
        super::stats_cache::query(state, &combined_sql, &[], cached),
        super::stats_cache::query(state, &rate_sql, &[], cached),
    )?;
    Ok((
        combined
            .iter()
            .map(|row| (row_key(row), row.clone()))
            .collect(),
        rate.iter().map(|row| (row_key(row), row.clone())).collect(),
    ))
}

/// owner/range 只来自认证整数与校验后的日期，不接受用户 SQL。
pub(super) async fn fetch_enrich(
    state: &okapi_kernel::state::CoreState,
    owner: &str,
    range: &str,
    historical: bool,
    cached: bool,
) -> Result<FetchedDetails, AppError> {
    if !historical {
        let sql = unified_details_sql(owner, range);
        let rows = super::stats_cache::query(state, &sql, &[], cached).await?;
        return Ok(FetchedDetails::Unified(
            rows.iter().map(|row| (row_key(row), row.clone())).collect(),
        ));
    }
    let (sources, (perf, rates)) = Box::pin(async {
        tokio::try_join!(
            source_rows(state, owner, range, true, cached),
            metrics_rows(state, owner, range, true, cached),
        )
    })
    .await?;
    Ok(FetchedDetails::Split {
        sources,
        perf,
        rates,
    })
}

#[allow(clippy::too_many_lines)]
pub(super) fn apply_enrich(
    data: &mut [Value],
    fetched: &FetchedDetails,
) -> Result<Value, AppError> {
    let mut source_totals = json!({});
    let mut counts = [0_i64; 14]; // requests, known writes, writes, perf samples, latency, ttft, ttft samples, output, known reads, prompt, cached, ttft observed, latency observed
    let empty = json!({});
    for row in data {
        let key = row_key(row);
        let (provenance, perf, rate) = match fetched {
            FetchedDetails::Unified(rows) => {
                let hit = rows.get(&key);
                (hit.unwrap_or(&empty), hit, hit.unwrap_or(&empty))
            }
            FetchedDetails::Split {
                sources,
                perf,
                rates,
            } => (
                sources.get(&key).unwrap_or(&empty),
                perf.get(&key),
                rates.get(&key).unwrap_or(&empty),
            ),
        };
        super::input_units::correct_totals(row, provenance)?;
        let requests = ch_i64(row, "requests");
        let known = perf.map_or(0, |r| ch_i64(r, "cache_write_n"));
        let read_known = perf.map_or(0, |r| ch_i64(r, "cache_read_n"));
        let prompt = ch_i64(row, "prompt_tokens");
        let cached = ch_i64(row, "cached_tokens");
        let writes = perf.map_or(0, |r| ch_i64(r, "cache_writes"));
        let samples = perf.map_or(0, |r| ch_i64(r, "latency_samples"));
        let latency = perf.map_or(0, |r| ch_i64(r, "latency_sum"));
        let ttft = perf.map_or(0, |r| ch_i64(r, "ttft_sum"));
        let ttft_n = perf.map_or(0, |r| ch_i64(r, "ttft_samples"));
        let observed = perf.map_or(0, |r| ch_i64(r, "ttft_observed"));
        let output = perf.map_or(0, |r| ch_i64(r, "latency_output"));
        let eligible =
            super::usage_sources::cache_eligible_requests(provenance, requests, Some(prompt));
        for (name, value) in cache_write_metrics(
            writes, cached, prompt, requests, eligible, known, read_known,
        ) {
            row[name] = value;
        }
        row["cache_read_known_requests"] = json!(read_known);
        super::output_rate::accumulate(&mut source_totals, rate);
        super::usage_sources::accumulate(&mut source_totals, provenance);
        super::token_details::accumulate(&mut source_totals, provenance);
        for (name, value) in super::usage_sources::metrics(
            provenance,
            requests,
            [Some(prompt), Some(ch_i64(row, "completion_tokens"))],
            Some(cached),
            read_known,
        )
        .into_iter()
        .chain(super::token_details::metrics(provenance, requests))
        {
            row[name] = value;
        }
        let latency_observed = perf.map_or(0, |r| ch_i64(r, "latency_observed"));
        for (name, value) in
            super::latency::metrics(latency, samples, output, requests, latency_observed)
        {
            row[name] = value;
        }
        for (name, value) in super::output_rate::metrics(rate, requests) {
            row[name] = value;
        }
        for (name, value) in super::ttft_average::metrics(ttft, ttft_n, requests, observed) {
            row[name] = value;
        }
        row["original_micro"] =
            json!(ch_i64(row, "amount_micro").saturating_add(ch_i64(row, "discount_micro")));
        for (acc, value) in counts.iter_mut().zip([
            requests,
            known,
            writes,
            samples,
            latency,
            ttft,
            ttft_n,
            output,
            read_known,
            prompt,
            cached,
            observed,
            latency_observed,
            ch_i64(row, "completion_tokens"),
        ]) {
            *acc = acc.saturating_add(value);
        }
    }
    Ok(total_metrics(counts, &source_totals))
}

#[allow(dead_code)]
/// owner/range 只来自认证整数与校验后的日期，不接受用户 SQL。
pub async fn enrich(
    state: &okapi_kernel::state::CoreState,
    owner: &str,
    range: &str,
    data: &mut [Value],
    historical: bool,
    cached: bool,
) -> Result<Value, AppError> {
    if data.is_empty() {
        return Ok(total_metrics([0; 14], &json!({})));
    }
    let fetched = fetch_enrich(state, owner, range, historical, cached).await?;
    apply_enrich(data, &fetched)
}

fn total_metrics(counts: [i64; 14], source_totals: &Value) -> Value {
    let eligible =
        super::usage_sources::cache_eligible_requests(source_totals, counts[0], Some(counts[9]));
    let mut total = json!({
        "cache_read_known_requests": counts[8],
    });
    for (name, value) in cache_write_metrics(
        counts[2], counts[10], counts[9], counts[0], eligible, counts[1], counts[8],
    ) {
        total[name] = value;
    }
    for (name, value) in super::ttft_average::metrics(counts[5], counts[6], counts[0], counts[11]) {
        total[name] = value;
    }
    for (name, value) in
        super::latency::metrics(counts[4], counts[3], counts[7], counts[0], counts[12])
    {
        total[name] = value;
    }
    for (name, value) in super::output_rate::metrics(source_totals, counts[0]) {
        total[name] = value;
    }
    for (name, value) in super::usage_sources::metrics(
        source_totals,
        counts[0],
        [Some(counts[9]), Some(counts[13])],
        Some(counts[10]),
        counts[8],
    )
    .into_iter()
    .chain(super::token_details::metrics(source_totals, counts[0]))
    {
        total[name] = value;
    }
    total
}

pub(super) fn cache_rate(cached: i64, prompt: i64, requests: i64, known: i64) -> Value {
    nullable_ratio(cached, prompt, requests, known, 10_000)
}

fn nullable_ratio(sum: i64, divisor: i64, expected: i64, samples: i64, scale: i64) -> Value {
    if divisor > 0 && samples == expected {
        json!(scaled_ratio(sum, divisor, scale))
    } else {
        Value::Null
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rates_keep_precision_when_scaled_totals_exceed_i64() {
        assert_eq!(
            scaled_ratio(20_000_000_000_000, 200_000_000_000, 1_000_000),
            100_000_000
        );
        assert_eq!(
            cache_rate(2_000_000_000_000_000, 4_000_000_000_000_000, 10, 10),
            json!(5000)
        );
        assert_eq!(
            nullable_ratio(20_000_000_000_000, 1440, 10, 10, 1_000_000),
            json!(13_888_888_888_888_888_i64)
        );
        assert_eq!(
            scaled_ratio(-2_000_000_000_000_000, 4_000_000_000_000_000, 10_000),
            -5000
        );
        assert_eq!(scaled_ratio(i64::MAX, 1, 10_000), i64::MAX);
        assert_eq!(scaled_ratio(i64::MIN, 1, 10_000), i64::MIN);
        assert_eq!(scaled_ratio(1, 0, 1000), 0);
    }
    #[test]
    fn cache_rate_distinguishes_missing_zero_and_weighted_hits() {
        assert_eq!(cache_rate(0, 100, 1, 0), Value::Null);
        assert_eq!(cache_rate(0, 100, 1, 1), json!(0));
        assert_eq!(cache_rate(100, 1000, 2, 2), json!(1000));
        assert_eq!(cache_rate(100, 1000, 2, 1), Value::Null);
        assert_eq!(cache_rate(0, 0, 0, 0), Value::Null);
    }
    #[test]
    fn partial_cache_quantities_do_not_require_a_complete_hit_rate() {
        let mut counts = [0; 14];
        counts[0] = 8;
        counts[1] = 1;
        counts[2] = 20;
        counts[8] = 1;
        counts[9] = 673;
        counts[10] = 90;
        let total = total_metrics(counts, &json!({}));
        assert_eq!(total["cache_write_tokens"], Value::Null);
        assert_eq!(total["recorded_cache_write_tokens"], 20);
        assert_eq!(total["cache_hit_bp"], Value::Null);
        assert_eq!(total["cache_read_known_requests"], 1);
        counts[2] = 0;
        assert_eq!(
            total_metrics(counts, &json!({}))["recorded_cache_write_tokens"],
            0
        );
        counts[1] = 0;
        assert_eq!(
            total_metrics(counts, &json!({}))["recorded_cache_write_tokens"],
            Value::Null
        );
    }
    #[test]
    fn calendar_window_is_inclusive_and_rejects_invalid_ranges() {
        let today = parse_date("2024-03-01").unwrap();
        let (start, end) = CalendarWindow::bounds(today, 7, None, None).unwrap();
        assert_eq!(start.to_string(), "2024-02-24");
        assert_eq!((end - start).num_days(), 6);
        assert!(CalendarWindow::bounds(today, 7, Some("2024-02-29"), Some("2024-03-01")).is_ok());
        for (start, end) in [
            ("2023-02-29", "2024-03-01"),
            ("2024-03-01", "2024-03-02"),
            ("2024-03-01", "2024-02-29"),
            ("2022-01-01", "2024-01-01"),
        ] {
            assert!(CalendarWindow::bounds(today, 7, Some(start), Some(end)).is_err());
        }
        assert_eq!(nullable_ratio(0, 0, 0, 0, 1), Value::Null);
        assert_eq!(nullable_ratio(1200, 2, 4, 2, 1), Value::Null);
        assert_eq!(nullable_ratio(1200, 2, 2, 2, 1), json!(600));
    }

    #[test]
    fn cache_write_economy_metrics_report_write_share_and_read_write_ratio() {
        let mut counts = [0; 14];
        counts[0] = 5; // requests
        counts[1] = 4; // known writes (matches 4 eligible)
        counts[2] = 2_000; // cache writes
        counts[8] = 4; // known reads (matches 4 eligible)
        counts[9] = 10_000; // prompt
        counts[10] = 6_000; // cached reads
        let source = json!({
            "source_observed": 5,
            "source_prompt_upstream_n": 4,
            "source_prompt_upstream_tokens": 10_000,
            "source_cache_n": 4,
            "source_cache_prompt": 10_000,
            "source_cache_read": 6_000,
        });
        let total = total_metrics(counts, &source);
        // 写入占比 = 2_000 / 10_000 = 2000 bp (20%)
        assert_eq!(total["cache_write_bp"], json!(2_000));
        // 读写比 = 6_000 / 2_000 = 3.0× = 30000 bp
        assert_eq!(total["cache_read_write_ratio_bp"], json!(30_000));
        // 覆盖不完整时返回 null
        counts[1] = 3;
        let partial = total_metrics(counts, &source);
        assert_eq!(partial["cache_write_bp"], Value::Null);
        assert_eq!(partial["cache_read_write_ratio_bp"], Value::Null);
    }

    #[test]
    fn calendar_clock_skips_cache_near_midnight() {
        assert!(!near_midnight("2026-12-05 12:30:00"));
        assert!(!near_midnight("2026-12-05 23:59:44"));
        assert!(near_midnight("2026-12-05 23:59:45"));
        assert!(near_midnight("2026-12-05 23:59:59"));
        assert!(!near_midnight("2026-12-06 00:00:00"));
    }

    #[test]
    fn unified_details_sql_has_single_mv_scan_and_no_duplicate_aliases() {
        let sql = unified_details_sql("user_id = 7", "day >= toDate('2026-12-01')");
        assert!(!sql.contains("legacy_speech_units_v1"));
        assert!(!sql.contains("JOIN"));
        assert_eq!(sql.matches("FROM mv_analysis_5min").count(), 1);
        let select_body = sql
            .split("SELECT ")
            .nth(1)
            .and_then(|s| s.split(" FROM ").next())
            .expect("SELECT body");
        let mut seen = std::collections::HashSet::new();
        let mut exprs: Vec<(&str, &str)> = Vec::new();
        for part in select_body.split(',') {
            let mut split = part.split(" AS ");
            let expr = split.next().unwrap_or("").trim();
            let alias = split.next().map_or(expr, str::trim);
            assert!(
                seen.insert(alias.to_owned()),
                "duplicate alias `{alias}` in unified_details_sql"
            );
            exprs.push((expr, alias));
        }
        // ClickHouse 解析同一 SELECT 列表内的别名：若某列已 `AS <col>` 成标量，
        // 另一表达式再写 `*Merge(<col>)` 会触发 Code 43（Illegal type UInt64 of argument for *Merge）。
        for (expr, alias) in &exprs {
            if let Some(idx) = expr.find("Merge(") {
                let after = &expr[idx + "Merge(".len()..];
                if let Some(arg) = after.split(')').next().map(str::trim) {
                    assert!(
                        arg == *alias || !seen.contains(arg),
                        "expression `{expr} AS {alias}` calls *Merge({arg}) which collides with scalar SELECT alias `{arg}`"
                    );
                }
            }
        }
        assert!(seen.contains("source_prompt_total"));
        assert!(seen.contains("source_read_n"));
        assert!(seen.contains("detail_observed"));
        assert!(seen.contains("unit_observed"));
        assert!(seen.contains("output_rate_observed"));
        assert!(seen.contains("cache_writes"));
        assert!(seen.contains("latency_sum"));
        assert!(seen.contains("ttft_sum"));
        assert!(seen.contains("legacy_characters"));
        assert!(sql.contains("ts5 >= toDateTime('2026-11-30 00:00:00', 'UTC')"));
    }

    #[test]
    fn ts5_pruning_extracts_conservative_utc_envelopes_and_skips_unsafe_predicates() {
        assert_eq!(
            with_ts5_pruning("day >= toDate('2026-12-13') AND day <= toDate('2026-12-19')"),
            "ts5 >= toDateTime('2026-12-12 00:00:00', 'UTC') AND ts5 < toDateTime('2026-12-21 00:00:00', 'UTC') AND (day >= toDate('2026-12-13') AND day <= toDate('2026-12-19'))"
        );
        assert_eq!(
            with_ts5_pruning(
                "day >= toDate('2026-12-13') AND day <= toDate('2026-12-19') OR day = toDate('2026-12-19') OR day = toDate('2026-12-18')"
            ),
            "ts5 >= toDateTime('2026-12-12 00:00:00', 'UTC') AND ts5 < toDateTime('2026-12-21 00:00:00', 'UTC') AND (day >= toDate('2026-12-13') AND day <= toDate('2026-12-19') OR day = toDate('2026-12-19') OR day = toDate('2026-12-18'))"
        );
        assert_eq!(
            with_ts5_pruning("user_id = 7 AND day >= toDate('2026-12-01')"),
            "ts5 >= toDateTime('2026-11-30 00:00:00', 'UTC') AND (user_id = 7 AND day >= toDate('2026-12-01'))"
        );
        assert_eq!(
            with_ts5_pruning(
                "hour >= fromUnixTimestamp(1797600000) AND model IN ({rate_key_0:String})"
            ),
            "ts5 >= fromUnixTimestamp(1797600000) AND (hour >= fromUnixTimestamp(1797600000) AND model IN ({rate_key_0:String}))"
        );
        assert_eq!(
            with_ts5_pruning("hour >= now() - INTERVAL 7 DAY"),
            "ts5 >= now() - INTERVAL 7 DAY AND (hour >= now() - INTERVAL 7 DAY)"
        );
        // 不安全或已带 ts5 的谓词必须原样保留
        for untouched in [
            "ts5 >= fromUnixTimestamp(1797600000)",
            "day = today()",
            "day >= toDate('2026-12-01') OR user_id = 7",
            "NOT (day = toDate('2026-12-01'))",
        ] {
            assert_eq!(with_ts5_pruning(untouched), untouched);
        }
    }
}
