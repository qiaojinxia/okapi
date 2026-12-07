//! 测量来源一律直接读各自的预聚合物化视图。
//!
//! 每个来源 MV 都由 `request_log_raw` 的每一次写入无条件喂入，新数据按构造就是完整的。
//! 开发阶段不保留旧历史的兼容（库可以重置），所以不再有「逐粒度对账 → 回原始表补齐」
//! 的恢复路径：那条路径把一次查询膨胀到几十 KB，ClickHouse 光规划就要秒级。
use crate::ch_access::ch_i64;
use okapi_kernel::error::AppError;
use okapi_kernel::state::CoreState;

/// 预聚合来源：`aggregate` 是不带 GROUP BY 的 `SELECT {keys}, … FROM mv_… WHERE …`。
pub(super) fn aggregate_source(keys: &str, aggregate: &str) -> String {
    format!("({aggregate} GROUP BY {keys})")
}

#[derive(Clone, Copy, Debug, Default)]
pub(super) struct Coverage {
    pub historical_units: bool,
}

/// 全局存在性快速探测 SQL：全库无历史语音字符校准记录时（现代部署 99.9% 场景）命中短缓存直接短路，
/// 避免每次带不同过滤条件的分析请求白跑 1–2 趟 `legacy_speech_units_v1 FINAL`。
const GLOBAL_LEGACY_SPEECH_PROBE_SQL: &str = "SELECT toUInt64(1) AS n FROM legacy_speech_units_v1 FINAL WHERE basis='legacy_speech_contract_v1' LIMIT 1";

impl Coverage {
    async fn any_global_historical_units(
        state: &CoreState,
        allow_cache: bool,
    ) -> Result<bool, AppError> {
        let rows =
            super::stats_cache::query(state, GLOBAL_LEGACY_SPEECH_PROBE_SQL, &[], allow_cache)
                .await?;
        Ok(rows.first().is_some_and(|row| ch_i64(row, "n") > 0))
    }

    async fn has_historical_units(
        state: &CoreState,
        predicate: &str,
        params: &[(&str, &str)],
        cached: bool,
        allow_global_cache: bool,
    ) -> Result<bool, AppError> {
        // 先走全局空表短路：若整张历史校准表为空，任何窗口/过滤条件都必定无历史口径，0 额外 CH 查询。
        if !Self::any_global_historical_units(state, allow_global_cache).await? {
            return Ok(false);
        }
        // 仅判定存在性：LIMIT 1 命中即停，不再全量 COUNT；允许缓存时复用 stats_query_cache 消除重复 FINAL 扫描。
        let history_sql = format!(
            "WITH toStartOfHour(ts) AS hour SELECT toUInt64(1) AS n FROM legacy_speech_units_v1 FINAL WHERE {predicate} AND basis='legacy_speech_contract_v1' LIMIT 1"
        );
        let history = super::stats_cache::query(state, &history_sql, params, cached).await?;
        Ok(history.first().is_some_and(|row| ch_i64(row, "n") > 0))
    }

    /// 唯一还要探测的是窗口里有没有历史字符口径（老语音计费）：有的话 `prompt_tokens`
    /// 要做字符校正。
    pub async fn read(
        state: &CoreState,
        predicate: &str,
        params: &[(&str, &str)],
        cached: bool,
        allow_global_cache: bool,
    ) -> Result<Self, AppError> {
        Ok(Self {
            historical_units: Self::has_historical_units(
                state,
                predicate,
                params,
                cached,
                allow_global_cache,
            )
            .await?,
        })
    }
}
