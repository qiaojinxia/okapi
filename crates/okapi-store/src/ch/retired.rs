//! 收敛前（1a3267f6：61 张物化视图收成 6 张宽视图）留下的 ClickHouse 对象。建表只做 `CREATE … IF NOT EXISTS`、
//! 从不删旧对象，于是升级过来的库里它们一直挂在 `request_log_raw` 上：每次插入都要往 56 张没人读的物化视图
//! 各写一个块（线上一次插入约 1 秒）。全新的库里本来就没有它们；当前代码对旧日表名（`mv_user_day` 等）的
//! 读取都经 `calendar` 改写成 `mv_calendar_minute` 上的子查询，不直接读这些表。
//!
//! 名单是静态的：只删明确退役的对象，运维自己建的视图不碰。
use super::ChClient;
use crate::error::StoreError;

/// 依赖下面物化视图的普通视图（旧守卫的数据源），先删。
const RETIRED_VIEWS: &[&str] = &[
    "population_source_v2_mv_analysis_hour",
    "population_source_v2_mv_apikey_day",
    "population_source_v2_mv_calendar_client_hour",
    "population_source_v2_mv_calendar_minute",
    "population_source_v2_mv_channel_5min",
    "population_source_v2_mv_client_day",
    "population_source_v2_mv_cube_hour",
    "population_source_v2_mv_error_hour",
    "population_source_v2_mv_group_day",
    "population_source_v2_mv_key_model_day",
    "population_source_v2_mv_model_hour",
    "population_source_v2_mv_user_day",
    "population_source_v2_mv_user_model_day",
];

/// 收敛前的物化视图，以及每张旧视图的影子（`population_v1_*`，含仍在用的 4 个名字的旧影子）。
/// 隐式存储表（`.inner_id.*`）随视图一起删。
const RETIRED_MATERIALIZED_VIEWS: &[&str] = &[
    "mv_analysis_hour",
    "mv_apikey_day",
    "mv_cache_reporting_day",
    "mv_cache_reporting_hour",
    "mv_cache_totals_5min",
    "mv_cache_ttl_5min",
    "mv_cache_write_day",
    "mv_calendar_cache_reporting_hour",
    "mv_calendar_cache_write_hour",
    "mv_calendar_client_hour",
    "mv_channel_latency_5min",
    "mv_channel_ttft_5min",
    "mv_client_day",
    "mv_cube_hour",
    "mv_group_day",
    "mv_input_units_5min",
    "mv_key_model_day",
    "mv_latency_reporting_hour",
    "mv_model_latency_hour",
    "mv_model_ttft_hour",
    "mv_output_rate_5min",
    "mv_token_details_5min",
    "mv_ttft_reporting_hour",
    "mv_usage_sources_5min",
    "mv_user_day",
    "mv_user_model_day",
    "population_v1_mv_analysis_hour",
    "population_v1_mv_apikey_day",
    "population_v1_mv_cache_reporting_day",
    "population_v1_mv_cache_reporting_hour",
    "population_v1_mv_cache_totals_5min",
    "population_v1_mv_cache_ttl_5min",
    "population_v1_mv_cache_write_day",
    "population_v1_mv_calendar_cache_reporting_hour",
    "population_v1_mv_calendar_cache_write_hour",
    "population_v1_mv_calendar_client_hour",
    "population_v1_mv_calendar_minute",
    "population_v1_mv_channel_5min",
    "population_v1_mv_channel_latency_5min",
    "population_v1_mv_channel_ttft_5min",
    "population_v1_mv_client_day",
    "population_v1_mv_cube_hour",
    "population_v1_mv_error_hour",
    "population_v1_mv_group_day",
    "population_v1_mv_input_units_5min",
    "population_v1_mv_key_model_day",
    "population_v1_mv_latency_reporting_hour",
    "population_v1_mv_model_hour",
    "population_v1_mv_model_latency_hour",
    "population_v1_mv_model_ttft_hour",
    "population_v1_mv_output_rate_5min",
    "population_v1_mv_token_details_5min",
    "population_v1_mv_ttft_reporting_hour",
    "population_v1_mv_usage_sources_5min",
    "population_v1_mv_user_day",
    "population_v1_mv_user_model_day",
];

/// 删掉库里还在的退役对象，返回删了几个；一个都不在时只花一次查询。
pub(super) async fn drop_retired(ch: &ChClient) -> Result<usize, StoreError> {
    let names = RETIRED_VIEWS
        .iter()
        .chain(RETIRED_MATERIALIZED_VIEWS)
        .map(|name| format!("'{name}'"))
        .collect::<Vec<_>>()
        .join(",");
    // 直接发（不经查询入口的日表 / 守卫改写：名单里的名字在字面量里，不该被当成表引用改写）
    let url = format!(
        "{}/?database={}&session_timezone=UTC&{}",
        ch.base,
        ch.database,
        super::AGGREGATION_GUARD
    );
    let listed = ch
        .post(
            url,
            format!(
                "SELECT name FROM system.tables WHERE database = currentDatabase() AND name IN ({names}) FORMAT TabSeparated"
            ),
        )
        .await?;
    let present: std::collections::HashSet<&str> = listed.lines().map(str::trim).collect();
    let mut dropped = 0;
    for name in RETIRED_VIEWS.iter().chain(RETIRED_MATERIALIZED_VIEWS) {
        if present.contains(name) {
            ch.execute(&format!("DROP VIEW IF EXISTS {name}")).await?;
            dropped += 1;
        }
    }
    if dropped > 0 {
        tracing::info!(dropped, "retired ClickHouse views dropped");
    }
    Ok(dropped)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 名单里绝不能混进当前在用的对象：`ch_schema.sql` 里建的物化视图、守卫视图、`server_tool_minute_v1`。
    #[test]
    fn retired_names_never_include_current_objects() {
        let schema = include_str!("../ch_schema.sql");
        let current: Vec<&str> = schema
            .lines()
            .filter_map(|line| line.strip_prefix("CREATE MATERIALIZED VIEW IF NOT EXISTS "))
            .map(|rest| rest.split_whitespace().next().unwrap_or_default())
            .chain(["server_tool_minute_v1"])
            .collect();
        assert_eq!(current.len(), 6, "{current:?}");
        for name in RETIRED_VIEWS.iter().chain(RETIRED_MATERIALIZED_VIEWS) {
            assert!(!current.contains(name), "{name} is still in use");
            assert!(!name.starts_with("population_guard_"), "{name}");
        }
        assert_eq!(RETIRED_MATERIALIZED_VIEWS.len(), 56);
        assert_eq!(RETIRED_VIEWS.len(), 13);
    }
}
