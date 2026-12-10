//! 运营看板查询（IMPLEMENTATION §10 指标字典）。
//!
//! 只读 ClickHouse 物化视图；升级前的 TTFT 在原始明细完整时重算。
//! 不碰热路径、不落 PG 写。CH 不可用时按既有约定 501 `stats_disabled`。
//!
//! SQL 用 format! 拼装但**只插入 clamp 过的整数**（与 leaderboard 同一纪律），
//! 请求里的字符串一律不进 SQL。
//!
//! 本文件放共用的窗口参数、取数小工具与成本覆盖率注解；各看板端点按主题分在子模块
//! （channels / models / overview / health / finance / portal），并从这里原路径再导出。

use crate::ch_access::{ch_i64, ch_or_disabled};
use okapi_kernel::error::AppError;
use okapi_kernel::state::CoreState;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

mod channels;
mod finance;
mod health;
mod models;
mod overview;
mod portal;

pub use self::channels::{TimelineQuery, channel_timeline, channel_usage, channels};
pub use self::finance::{cashflow, groups, margin};
pub use self::health::{clients, diagnose, errors};
pub use self::models::{model_trend, models};
pub use self::overview::{OverviewQuery, RealtimeQuery, overview, realtime};
pub use self::portal::{BreakdownQuery, my_breakdown, my_daily};

#[derive(Deserialize)]
pub struct WindowQuery {
    #[serde(default)]
    pub cached: bool,
    /// 回看天数（1–90，缺省 7）。
    #[serde(default)]
    pub days: Option<u32>,
    #[serde(default)]
    pub limit: Option<u32>,
    #[serde(default)]
    pub offset: i64,
    /// 只回有失败、且错误率不低于这个基点数的行（渠道健康的「待办」用）：先筛再分页，
    /// 请求量排不进前 N 的故障渠道也不会漏。缺省不筛。
    #[serde(default)]
    pub min_error_bp: Option<u32>,
}

impl WindowQuery {
    fn days(&self) -> u32 {
        self.days.unwrap_or(7).clamp(1, 90)
    }
    fn limit(&self) -> u32 {
        self.limit.unwrap_or(20).clamp(1, 100)
    }
    fn offset(&self) -> i64 {
        self.offset.max(0)
    }
}

// Window totals are computed before LIMIT. An out-of-range page has no row to
// carry them, so recover just the totals instead of reporting an empty dataset.
async fn page_summary(
    state: &CoreState,
    rows: &[Value],
    sql: &str,
    cached: bool,
) -> Result<Value, AppError> {
    if let Some(row) = rows.first() {
        return Ok(row.clone());
    }
    Ok(super::stats_cache::query(state, sql, &[], cached)
        .await?
        .first()
        .cloned()
        .unwrap_or_else(|| json!({})))
}

/// 占比 → 基点（万分之一；整数运算，分母 0 返 0）。
pub(super) fn rate_bp(part: i64, total: i64) -> i64 {
    scaled_ratio(part, total, 10_000)
}

/// Scale after widening: saturating the numerator first silently understates large totals.
/// Only the final result saturates, retaining signed changes and margin rates.
pub(super) fn scaled_ratio(part: i64, total: i64, scale: i64) -> i64 {
    if total <= 0 {
        return 0;
    }
    let value = i128::from(part) * i128::from(scale) / i128::from(total);
    i64::try_from(value.clamp(i128::from(i64::MIN), i128::from(i64::MAX))).unwrap_or_default()
}

/// Known zero cost counts as covered; absent historical costs never become fictitious margin.
fn apply_cost_coverage(row: &mut Value, records: i64, values: [i64; 3]) {
    let [known, revenue, cost] = values;
    let margin = revenue.saturating_sub(cost);
    row["financial_records"] = json!(records);
    row["cost_known_records"] = json!(known);
    row["cost_known_requests"] = json!(known);
    row["cost_coverage_bp"] = if records > 0 {
        json!(rate_bp(known, records))
    } else {
        Value::Null
    };
    row["known_cost_micro"] = json!(cost);
    row["known_amount_micro"] = json!(revenue);
    row["known_margin_micro"] = if known > 0 {
        json!(margin)
    } else {
        Value::Null
    };
    row["margin_micro"] = if known == records && records > 0 {
        json!(margin)
    } else {
        Value::Null
    };
    row["margin_rate_bp"] = if known == records && revenue > 0 {
        json!(rate_bp(margin, revenue))
    } else {
        Value::Null
    };
}

/// 批量加载渠道展示名 `(name, provider)`：优先命中 60s `console_caches.channels`，仅回源 PG 缺失 ID。
pub(super) async fn load_channel_meta(
    state: &CoreState,
    ids: &[i64],
) -> Result<HashMap<i64, (String, String)>, AppError> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let unique: Vec<i64> = ids
        .iter()
        .copied()
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let mut found = HashMap::with_capacity(unique.len());
    let mut missing = Vec::new();
    for id in unique {
        if let Some(hit) = state.console_caches.channels.get(&id).await {
            found.insert(id, hit);
        } else {
            missing.push(id);
        }
    }
    if !missing.is_empty() {
        let rows: Vec<(i64, String, String)> =
            sqlx::query_as("SELECT id, name, provider FROM channels WHERE id = ANY($1)")
                .bind(&missing)
                .fetch_all(&state.pg)
                .await
                .map_err(okapi_store::StoreError::from)?;
        for (id, name, provider) in rows {
            let entry = (name, provider);
            state
                .console_caches
                .channels
                .insert(id, entry.clone())
                .await;
            found.insert(id, entry);
        }
    }
    Ok(found)
}
