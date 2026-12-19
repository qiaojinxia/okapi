//! 首页总览（今日 / 昨日 / 七日三个窗口）与实时 KPI。
use super::super::query::Query;
use super::{apply_cost_coverage, ch_i64, ch_or_disabled, rate_bp};
use axum::Json;
use axum::extract::State;
use axum::http::HeaderMap;
use okapi_api::permissions;
use okapi_kernel::error::AppError;
use okapi_kernel::state::CoreState;
use serde::Deserialize;
use serde_json::{Value, json};

/// GET /admin/stats/margin：经营口径逐日聚合（实收 / 标价 / 让利 / 毛利）。
/// 数据源 mv_user_day 的 original / discount / upstream_cost 三列，此前无查询出口。
///
/// **已知边界**：`upstream_cost` 目前全链路恒为 0——chsink `build_ch_row` 硬编码，
/// 而渠道只配了调度用的相对成本系数（`relative_cost_milli`），无法推出绝对成本。
/// 故 margin 字段先按公式返回（成本采集落地即生效），前端不据此出图。
/// overview 今日档与窗口档共用的列集合。`uniqExact(user_id)` 只能在 MV 的原始维度列上
/// 求值，故两档都直查 mv_user_day 而非在其上二次聚合。
pub(super) const OVERVIEW_COLS: &str = "countMerge(financial_records) AS financial_records,countMerge(requests) AS requests, \
                             sumMerge(tokens) AS tokens, \
                             sumMerge(amount) AS amount_micro, \
                             sumMerge(original) AS original_micro, \
                             sumMerge(discount) AS discount_micro, \
                             sumMerge(upstream_cost) AS upstream_cost_micro, \
                             sumMerge(errors) AS errors, \
                             uniqExactIf(user_id, finalizeAggregation(u.requests)>0) AS active_users";

fn attach_overview_sources(rows: &mut [Value], source: &Value) -> Result<(), AppError> {
    if let Some(row) = rows.first_mut() {
        super::super::input_units::correct_totals(row, source)?;
        let requests = ch_i64(row, "requests");
        let metrics = super::super::usage_sources::metrics(
            source,
            requests,
            [None, None],
            None,
            ch_i64(source, "source_read_n"),
        );
        if let Some(object) = row.as_object_mut() {
            object.extend(metrics);
            object.extend(super::super::token_details::metrics(source, requests));
        }
    }
    Ok(())
}

async fn overview_totals(
    state: &CoreState,
    predicate: &str,
    cached: bool,
) -> Result<Vec<Value>, AppError> {
    // Calendar conversion may replace the daily table with an aliased subquery.
    // Give the outer facts their own alias so that conversion cannot add two aliases.
    let totals_sql =
        format!("SELECT {OVERVIEW_COLS} FROM (SELECT * FROM mv_user_day WHERE {predicate}) AS u");
    let rows = super::super::stats_cache::query(state, &totals_sql, &[], cached).await?;
    Ok(std::sync::Arc::unwrap_or_clone(rows))
}

pub(super) async fn overview_sources(
    state: &CoreState,
    predicate: &str,
    cached: bool,
    historical: bool,
) -> Result<Vec<Value>, AppError> {
    let source =
        super::super::token_details::with_provenance("", "mv_user_day", predicate, historical);
    let sources_sql = format!("SELECT * FROM {source}");
    let (mut rows, sources) = tokio::try_join!(
        overview_totals(state, predicate, cached),
        super::super::stats_cache::query(state, &sources_sql, &[], cached),
    )?;
    let empty = json!({});
    let source = sources.first().unwrap_or(&empty);
    attach_overview_sources(&mut rows, source)?;
    Ok(rows)
}

/// 将今日 / 昨日 / 窗口三档 `mv_user_day`（底层 `mv_calendar_minute`）合并为单次条件聚合扫描，
/// 消除 3× 重复扫描（`uniqExactIf` 仍按各自窗口独立去重，结果与三路查询完全一致）。
fn combined_overview_totals_sql(
    union_filter: &str,
    today_filter: &str,
    yesterday_filter: &str,
    range: &str,
) -> String {
    let bucket_cols = |prefix: &str, cond: &str| {
        format!(
            "countMergeIf(financial_records, {cond}) AS {prefix}_financial_records, \
             countMergeIf(requests, {cond}) AS {prefix}_requests, \
             sumMergeIf(tokens, {cond}) AS {prefix}_tokens, \
             sumMergeIf(amount, {cond}) AS {prefix}_amount_micro, \
             sumMergeIf(original, {cond}) AS {prefix}_original_micro, \
             sumMergeIf(discount, {cond}) AS {prefix}_discount_micro, \
             sumMergeIf(upstream_cost, {cond}) AS {prefix}_upstream_cost_micro, \
             sumMergeIf(errors, {cond}) AS {prefix}_errors, \
             uniqExactIf(user_id, ({cond}) AND finalizeAggregation(u.requests)>0) AS {prefix}_active_users"
        )
    };
    format!(
        "SELECT {}, {}, {} FROM (SELECT * FROM mv_user_day WHERE {union_filter}) AS u",
        bucket_cols("today", today_filter),
        bucket_cols("yesterday", yesterday_filter),
        bucket_cols("window", range),
    )
}

fn unpack_combined_bucket(row: &Value, prefix: &str) -> Vec<Value> {
    let mut obj = serde_json::Map::with_capacity(9);
    for field in [
        "financial_records",
        "requests",
        "tokens",
        "amount_micro",
        "original_micro",
        "discount_micro",
        "upstream_cost_micro",
        "errors",
        "active_users",
    ] {
        let key = format!("{prefix}_{field}");
        obj.insert(
            field.to_owned(),
            row.get(&key).cloned().unwrap_or(Value::Null),
        );
    }
    vec![Value::Object(obj)]
}

async fn overview_totals_combined(
    state: &CoreState,
    union_filter: &str,
    today_filter: &str,
    yesterday_filter: &str,
    range: &str,
    cached: bool,
) -> Result<(Vec<Value>, Vec<Value>, Vec<Value>), AppError> {
    let sql = combined_overview_totals_sql(union_filter, today_filter, yesterday_filter, range);
    let rows = super::super::stats_cache::query(state, &sql, &[], cached).await?;
    let Some(row) = rows.first() else {
        return Ok((Vec::new(), Vec::new(), Vec::new()));
    };
    Ok((
        unpack_combined_bucket(row, "today"),
        unpack_combined_bucket(row, "yesterday"),
        unpack_combined_bucket(row, "window"),
    ))
}

/// 常态（无历史语音字符校准）下将今日/昨日/窗口 3 路 provenance 与成本覆盖率合并为
/// 单次 `mv_analysis_5min GROUP BY day` 扫描，由 Rust 按日期区间折算三档，减少 75% 宽表扫描。
fn daily_overview_analysis_sql(union_filter: &str) -> String {
    let filter = super::super::usage_details::with_ts5_pruning(union_filter);
    format!(
        "SELECT toDate(ts5) AS day, \
                countIfMerge(cost_known) AS known, \
                sumMerge(known_amount) AS revenue, \
                sumMerge(known_cost) AS cost, \
                {}, {}, {} \
         FROM mv_analysis_5min \
         WHERE {filter} \
         GROUP BY day",
        super::super::usage_sources::merged_sql(),
        super::super::token_details::merged_sql(&super::super::token_details::FIELDS),
        super::super::input_units::MERGED,
    )
}

fn fold_daily_analysis(rows: &[Value], start: &str, end: &str) -> ([i64; 3], Value) {
    let mut known = [0_i64; 3];
    let mut source = serde_json::Map::new();
    let mut matched = false;
    for row in rows
        .iter()
        .filter(|r| r["day"].as_str().is_some_and(|d| d >= start && d <= end))
    {
        matched = true;
        for (sum, key) in known.iter_mut().zip(["known", "revenue", "cost"]) {
            *sum = sum.saturating_add(ch_i64(row, key));
        }
        for field in super::super::usage_sources::FIELDS
            .into_iter()
            .chain(super::super::token_details::FIELDS)
            .chain(super::super::input_units::FIELDS)
        {
            let prev = source.get(field).and_then(Value::as_i64).unwrap_or(0);
            source.insert(
                field.to_owned(),
                json!(prev.saturating_add(ch_i64(row, field))),
            );
        }
    }
    (
        known,
        if matched {
            Value::Object(source)
        } else {
            json!({})
        },
    )
}

pub(super) fn pack_overview(rows: &[Value], known: [i64; 3]) -> Value {
    let Some(r) = rows.first() else {
        return json!({});
    };
    let amount = ch_i64(r, "amount_micro");
    let cost = ch_i64(r, "upstream_cost_micro");
    let requests = ch_i64(r, "requests");
    let errors = ch_i64(r, "errors");
    let mut result = json!({
        "requests": requests,
        "errors": errors,
        "error_rate_bp": rate_bp(errors, requests),
        "tokens": ch_i64(r, "tokens"),
        "amount_micro": amount,
        "original_micro": ch_i64(r, "original_micro"),
        "discount_micro": ch_i64(r, "discount_micro"),
        "upstream_cost_micro": cost,
        // 毛利 = 实付 − 上游成本；可为负（折扣过深/上游涨价的告警信号）
        "margin_micro": amount.saturating_sub(cost),
        "margin_rate_bp": rate_bp(amount.saturating_sub(cost), amount),
        "active_users": ch_i64(r, "active_users"),
    });
    if let Some(object) = result.as_object_mut() {
        for field in [
            "token_usage_basis",
            "token_provenance",
            "cache_hit_bp",
            "cache_hit_basis",
            "measured_cache_hit_bp",
            "measured_cache_hit_requests",
            "measured_cache_hit_coverage_bp",
            "observed_cache_hit_bp",
            "settled_cache_hit_bp",
            "token_detail_observations",
            "token_detail_history",
            "token_detail_basis",
            "input_units",
        ] {
            object.insert(field.to_owned(), r[field].clone());
        }
    }
    apply_cost_coverage(&mut result, ch_i64(r, "financial_records"), known);
    result
}

#[derive(Deserialize, Default)]
pub struct OverviewQuery {
    #[serde(default)]
    pub cached: bool,
    pub days: Option<u32>,
    pub start_date: Option<String>,
    pub end_date: Option<String>,
}

struct OverviewSlice {
    today: Vec<Value>,
    yesterday: Vec<Value>,
    window: Vec<Value>,
    today_known: [i64; 3],
    yesterday_known: [i64; 3],
    window_known: [i64; 3],
}

#[allow(clippy::too_many_arguments)]
async fn load_historical_overview(
    state: &CoreState,
    union_filter: &str,
    today_filter: &str,
    yesterday_filter: &str,
    range: &str,
    today_date: &str,
    yesterday_date: &str,
    window_start: &str,
    window_end: &str,
    cached: bool,
) -> Result<OverviewSlice, AppError> {
    let coverage_filter = super::super::usage_details::with_ts5_pruning(union_filter);
    let coverage_sql = format!(
        "SELECT toDate(ts5) AS day, countIfMerge(cost_known) AS known, sumMerge(known_amount) AS revenue, sumMerge(known_cost) AS cost FROM mv_analysis_5min WHERE {coverage_filter} GROUP BY day"
    );
    let (today, yesterday, window, coverage) = tokio::try_join!(
        overview_sources(state, today_filter, cached, true),
        overview_sources(state, yesterday_filter, cached, true),
        overview_sources(state, range, cached, true),
        super::super::stats_cache::query(state, &coverage_sql, &[], cached),
    )?;
    let known_for = |start: &str, end: &str| {
        let mut sums = [0_i64; 3];
        for row in coverage
            .iter()
            .filter(|r| r["day"].as_str().is_some_and(|d| d >= start && d <= end))
        {
            for (sum, key) in sums.iter_mut().zip(["known", "revenue", "cost"]) {
                *sum = sum.saturating_add(ch_i64(row, key));
            }
        }
        sums
    };
    Ok(OverviewSlice {
        today,
        yesterday,
        window,
        today_known: known_for(today_date, today_date),
        yesterday_known: known_for(yesterday_date, yesterday_date),
        window_known: known_for(window_start, window_end),
    })
}

/// GET /admin/stats/overview：所选日历窗口 KPI，另附今日与昨日全天参考。
/// 与 `margin` 的按日趋势同源；日期校验、时区及边界复用分析页的口径。
pub async fn overview(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Query(q): Query<OverviewQuery>,
) -> Result<Json<Value>, AppError> {
    super::super::admin::guard(&state, &headers, permissions::BILLING_READ).await?;
    let ch = ch_or_disabled(&state)?;
    let allow_cache = super::super::stats_cache::allowed(&headers);
    let (calendar, historical) = tokio::try_join!(
        super::super::usage_details::CalendarWindow::read(
            ch,
            q.days.unwrap_or(7).clamp(1, 366),
            q.start_date.as_deref(),
            q.end_date.as_deref(),
        ),
        super::super::measurement_coverage::Coverage::any_global_historical_units(
            &state,
            allow_cache,
        ),
    )?;
    let days = calendar.days();
    let range = calendar.day_filter();

    // 取实际昨日全天，而非自定义区间终点的前一天；仅作参考，不计算今日涨跌。
    let cached = super::super::stats_cache::prefer_cached(&headers, q.cached);
    let today_date = chrono::NaiveDate::parse_from_str(&calendar.today, "%Y-%m-%d")
        .map_err(|_| AppError::internal())?;
    let yesterday_naive = today_date - chrono::Days::new(1);
    let yesterday_date = yesterday_naive.to_string();
    let today_filter = format!("day = toDate('{}')", calendar.today);
    let yesterday_filter = format!("day = toDate('{yesterday_date}')");
    let window_start = calendar.start.to_string();
    let window_end = calendar.end.to_string();
    // 常规 7d/30d 窗口已包含今日与昨日，合并并集条件可消除多余的 OR 分支。
    let union_filter = if calendar.start <= yesterday_naive && calendar.end >= today_date {
        range.clone()
    } else {
        format!("{range} OR {today_filter} OR {yesterday_filter}")
    };

    let slice = if historical {
        Box::pin(load_historical_overview(
            &state,
            &union_filter,
            &today_filter,
            &yesterday_filter,
            &range,
            &calendar.today,
            &yesterday_date,
            &window_start,
            &window_end,
            cached,
        ))
        .await?
    } else {
        let analysis_sql = daily_overview_analysis_sql(&union_filter);
        let ((mut today, mut yesterday, mut window), daily_analysis) = tokio::try_join!(
            overview_totals_combined(
                &state,
                &union_filter,
                &today_filter,
                &yesterday_filter,
                &range,
                cached,
            ),
            super::super::stats_cache::query(&state, &analysis_sql, &[], cached),
        )?;
        let (today_known, today_src) =
            fold_daily_analysis(&daily_analysis, &calendar.today, &calendar.today);
        let (yesterday_known, yesterday_src) =
            fold_daily_analysis(&daily_analysis, &yesterday_date, &yesterday_date);
        let (window_known, window_src) =
            fold_daily_analysis(&daily_analysis, &window_start, &window_end);
        attach_overview_sources(&mut today, &today_src)?;
        attach_overview_sources(&mut yesterday, &yesterday_src)?;
        attach_overview_sources(&mut window, &window_src)?;
        OverviewSlice {
            today,
            yesterday,
            window,
            today_known,
            yesterday_known,
            window_known,
        }
    };

    Ok(Json(json!({
        "days": days,
        "calendar": calendar.json(),
        "today": pack_overview(&slice.today, slice.today_known),
        "yesterday": pack_overview(&slice.yesterday, slice.yesterday_known),
        "window": pack_overview(&slice.window, slice.window_known),
    })))
}

/// GET /admin/stats/realtime：秒级实时 KPI（Redis 秒桶，完全不碰 CH）。
///
/// 这是 MV 看板答不了的那一档：MV 随 chsink 批写增量刷新，最快也是 1–3s 后可见，
/// 且最细粒度是 5min（mv_channel_5min）。发布新价、封一条渠道、被刷量——
/// 这些时刻站长要的是"此刻每秒多少请求"，秒桶正是为此而存在
/// （DESIGN §5 已把它列为数据源，此前一直没有写入方与出口）。
///
/// CH 未启用也照常工作：实时档只依赖 Redis，而 Redis 是必须组件。
pub async fn realtime(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Query(q): Query<RealtimeQuery>,
) -> Result<Json<Value>, AppError> {
    super::super::admin::guard(&state, &headers, permissions::BILLING_READ).await?;
    let window = q.window();
    let series = state.sched.kpi_window(window).await;

    let requests: i64 = series.iter().map(|s| s.requests).sum();
    let errors: i64 = series.iter().map(|s| s.errors).sum();
    let tokens: i64 = series.iter().map(|s| s.tokens).sum();
    let amount: i64 = series.iter().map(|s| s.amount_micro).sum();
    // QPS 取窗口末尾 10 秒的均值：单秒采样在中小站点抖动过大（一秒 3 个、
    // 下一秒 0 个），10 秒平滑后既跟得上变化又不至于让数字乱跳。
    let tail: i64 = series.iter().rev().take(10).map(|s| s.requests).sum();
    let tail_len = i64::try_from(series.len().min(10)).unwrap_or(1).max(1);

    let points: Vec<Value> = series
        .iter()
        .map(|s| {
            json!({
                "ts": s.ts,
                "requests": s.requests,
                "tokens": s.tokens,
                "errors": s.errors,
                "amount_micro": s.amount_micro,
            })
        })
        .collect();

    Ok(Json(json!({
        "window_secs": window,
        // 千分之一请求/秒：与 error_rate_bp、tokens_per_1k_sec 同一纪律——
        // 后端只出整数，小数点由前端按 locale 决定怎么摆。
        "qps_milli": tail.saturating_mul(1_000) / tail_len,
        "requests": requests,
        "errors": errors,
        "error_rate_bp": rate_bp(errors, requests),
        "tokens": tokens,
        "amount_micro": amount,
        "series": points,
    })))
}

#[derive(Deserialize)]
pub struct RealtimeQuery {
    /// 回看秒数（1–300，缺省 60）。
    #[serde(default)]
    pub window: Option<i64>,
}

impl RealtimeQuery {
    fn window(&self) -> i64 {
        self.window
            .unwrap_or(60)
            .clamp(1, okapi_kernel::sched_redis::KPI_WINDOW_MAX)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn daily_overview_analysis_collapses_into_single_mv_scan_and_folds_windows_accurately() {
        let union_filter = "day >= toDate('2026-06-01') AND day <= toDate('2026-06-03')";
        let sql = daily_overview_analysis_sql(union_filter);
        assert_eq!(sql.matches("FROM mv_analysis_5min").count(), 1);
        assert!(sql.contains("SELECT toDate(ts5) AS day"));
        assert!(sql.contains("GROUP BY day"));

        let totals_sql = combined_overview_totals_sql(
            union_filter,
            "day = toDate('2026-06-03')",
            "day = toDate('2026-06-02')",
            union_filter,
        );
        assert_eq!(totals_sql.matches("FROM mv_user_day").count(), 1);
        assert!(
            totals_sql
                .contains("countMergeIf(requests, day = toDate('2026-06-03')) AS today_requests")
        );
        assert!(
            totals_sql.contains(
                "countMergeIf(requests, day = toDate('2026-06-02')) AS yesterday_requests"
            )
        );
        assert!(totals_sql.contains("uniqExactIf(user_id,"));

        let daily_rows = vec![
            json!({
                "day": "2026-06-01",
                "known": "2",
                "revenue": "100",
                "cost": "40",
                "source_observed": "2",
                "source_prompt_total": "1000",
                "source_cached_total": "200",
                "detail_observed": "2",
                "unit_observed": "2",
                "unit_token_n": "2",
            }),
            json!({
                "day": "2026-06-02",
                "known": "3",
                "revenue": "300",
                "cost": "120",
                "source_observed": "3",
                "source_prompt_total": "2000",
                "source_cached_total": "500",
                "detail_observed": "3",
                "unit_observed": "3",
                "unit_token_n": "3",
            }),
            json!({
                "day": "2026-06-03",
                "known": "1",
                "revenue": "50",
                "cost": "10",
                "source_observed": "1",
                "source_prompt_total": "500",
                "source_cached_total": "100",
                "detail_observed": "1",
                "unit_observed": "1",
                "unit_token_n": "1",
            }),
        ];

        let (today_known, today_src) = fold_daily_analysis(&daily_rows, "2026-06-03", "2026-06-03");
        assert_eq!(today_known, [1, 50, 10]);
        assert_eq!(ch_i64(&today_src, "source_prompt_total"), 500);
        assert_eq!(ch_i64(&today_src, "legacy_characters"), 0);

        let (yest_known, yest_src) = fold_daily_analysis(&daily_rows, "2026-06-02", "2026-06-02");
        assert_eq!(yest_known, [3, 300, 120]);
        assert_eq!(ch_i64(&yest_src, "source_cached_total"), 500);

        let (win_known, win_src) = fold_daily_analysis(&daily_rows, "2026-06-01", "2026-06-03");
        assert_eq!(win_known, [6, 450, 170]);
        assert_eq!(ch_i64(&win_src, "source_observed"), 6);
        assert_eq!(ch_i64(&win_src, "source_prompt_total"), 3500);
        assert_eq!(ch_i64(&win_src, "source_cached_total"), 800);
        assert_eq!(ch_i64(&win_src, "unit_token_n"), 6);

        let (empty_known, empty_src) = fold_daily_analysis(&daily_rows, "2026-05-01", "2026-05-07");
        assert_eq!(empty_known, [0, 0, 0]);
        assert_eq!(empty_src, json!({}));
    }
}
