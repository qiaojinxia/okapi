//! 负毛利自动熔断评估（IMPLEMENTATION §11.34）：worker 每轮读 `settings.margin_breaker`，
//! 按（分组, 渠道）聚合 CH `mv_margin_hour` 窗口内**成本已知**的行，亏钱的对写进
//! Redis `mb:blocks`（契约见 `okapi_kernel::margin`）。到期条目剪掉；管理员 `lifted` 的对跳过。

use okapi_kernel::margin::{self, BlockEntry, BlockState, BreakerConfig};
use okapi_store::ChClient;
use sqlx::PgPool;
use std::collections::HashMap;

/// 一轮评估的结果。
#[derive(Debug, Default)]
pub struct Report {
    /// 本轮新熔断的对（通知只发这些；续期不重复吵）。
    pub tripped: Vec<Tripped>,
    /// 仍在熔断中（含本轮新增）。
    pub blocked_total: usize,
    /// 到期剪除的字段数。
    pub pruned: usize,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct Tripped {
    pub group_code: String,
    pub channel_id: i64,
    pub requests: i64,
    pub amount_micro: i64,
    pub cost_micro: i64,
    pub margin_bp: i64,
}

/// 一轮评估 + 通知：本轮**新**熔断的对告警一条并派发 `margin_breaker` 事件（续期不重复吵）。
///
/// 载荷在这里拼而不是在 worker 主循环里，是为了让用例能在 mock sink 上核对真实形状——
/// 拼在循环里的话，测试只能照抄一份 json!，改坏了也照样绿。
pub async fn evaluate_and_notify(
    pg: &PgPool,
    ch: Option<&ChClient>,
    redis: &fred::clients::Client,
    now: chrono::DateTime<chrono::Utc>,
    notifier: &super::notify::Notifier,
) -> anyhow::Result<Report> {
    let report = evaluate(pg, ch, redis, now).await?;
    if !report.tripped.is_empty() {
        tracing::warn!(
            tripped = report.tripped.len(),
            blocked_total = report.blocked_total,
            "负毛利熔断：分组×渠道已从候选摘除（/admin/margin-breaker 可解除）"
        );
        for item in &report.tripped {
            if let Err(error) = okapi_store::admin::record_audit(
                pg,
                "worker",
                "margin_breaker.trip",
                &format!("{}:{}", item.group_code, item.channel_id),
                serde_json::json!({
                    "group_code": item.group_code,
                    "channel_id": item.channel_id,
                    "requests": item.requests,
                    "amount_micro": item.amount_micro,
                    "cost_micro": item.cost_micro,
                    "margin_bp": item.margin_bp,
                }),
            )
            .await
            {
                tracing::warn!(
                    group_code = %item.group_code,
                    channel_id = item.channel_id,
                    %error,
                    "负毛利熔断审计写入失败"
                );
            }
        }
        notifier
            .dispatch(
                "margin_breaker",
                &serde_json::json!({
                    "tripped": report.tripped,
                    "blocked_total": report.blocked_total,
                }),
            )
            .await;
    }
    Ok(report)
}

/// 读配置（PG settings；缺省关）。
pub async fn load_config(pg: &PgPool) -> anyhow::Result<BreakerConfig> {
    let value = okapi_store::housekeeping::load_setting(pg, "margin_breaker").await?;
    Ok(BreakerConfig::from_setting(value.as_ref()))
}

/// 窗口内按（分组, 渠道）聚合的成本已知样本。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairSample {
    pub group_code: String,
    pub channel_id: i64,
    pub requests: i64,
    pub amount_micro: i64,
    pub cost_micro: i64,
}

/// 只拼夹过的整数进 SQL；group_code / channel_id 是聚合键的输出不是输入。
pub async fn sample_pairs(ch: &ChClient, window_hours: i64) -> anyhow::Result<Vec<PairSample>> {
    let hours = window_hours.clamp(1, 168);
    let start = format!("toStartOfHour(now() - INTERVAL {hours} HOUR)");
    // 专用小表是后加的：它最早的一小时可能不完整，早于窗口起点才算覆盖住整个窗口，否则退回宽表
    // （新装的站点历史短于窗口时也走宽表，两边结果相同）。
    let covered = ch
        .query_json_each_row(&format!(
            "SELECT count() > 0 AND min(hour) < {start} AS covered FROM mv_margin_hour"
        ))
        .await?
        .first()
        .is_some_and(|row| ch_i64(row, "covered") == 1);
    let (table, bucket) = if covered {
        ("mv_margin_hour", "hour")
    } else {
        ("mv_analysis_5min", "ts5")
    };
    let sql = format!(
        "SELECT group_code, channel_id, \
                countIfMerge(cost_known) AS known, \
                sumMerge(known_amount) AS amount, \
                sumMerge(known_cost) AS cost \
         FROM {table} \
         WHERE {bucket} >= {start} AND channel_id > 0 \
         GROUP BY group_code, channel_id \
         HAVING known > 0"
    );
    let rows = ch.query_json_each_row(&sql).await?;
    Ok(rows
        .iter()
        .map(|r| PairSample {
            group_code: r["group_code"].as_str().unwrap_or("").to_owned(),
            channel_id: ch_i64(r, "channel_id"),
            requests: ch_i64(r, "known"),
            amount_micro: ch_i64(r, "amount"),
            cost_micro: ch_i64(r, "cost"),
        })
        .collect())
}

/// CH JSONEachRow 里 64 位整数以字符串下发（防 JS 精度丢失）。
fn ch_i64(row: &serde_json::Value, key: &str) -> i64 {
    match &row[key] {
        serde_json::Value::Number(n) => n.as_i64().unwrap_or(0),
        serde_json::Value::String(s) => s.parse().unwrap_or(0),
        _ => 0,
    }
}

/// 一轮评估。`ch = None`（未配 ClickHouse）时只做剪除，不评估。
pub async fn evaluate(
    pg: &PgPool,
    ch: Option<&ChClient>,
    redis: &fred::clients::Client,
    now: chrono::DateTime<chrono::Utc>,
) -> anyhow::Result<Report> {
    let cfg = load_config(pg).await?;
    let now_s = now.timestamp();
    if !cfg.enabled {
        // 关掉功能 = 立刻放行一切，包括残留的 lifted 记录
        margin::clear_blocks(redis).await?;
        return Ok(Report::default());
    }
    let mut existing = margin::load_blocks(redis)
        .await
        .ok_or_else(|| anyhow::anyhow!("redis hgetall mb:blocks failed"))?;

    // 到期剪除（blocked 到期 = 放行一轮重新采样；lifted 到期 = 恢复评估）
    let expired: Vec<String> = existing
        .iter()
        .filter(|(_, e)| e.until <= now_s)
        .map(|(k, _)| k.clone())
        .collect();
    let pruned = margin::prune_expired(redis, now_s).await?;
    for k in &expired {
        existing.remove(k);
    }

    let mut report = Report {
        pruned,
        ..Report::default()
    };
    let Some(ch) = ch else {
        report.blocked_total = count_blocked(&existing, now_s);
        return Ok(report);
    };

    for s in sample_pairs(ch, cfg.window_hours).await? {
        if s.group_code.is_empty() || !cfg.trips(s.requests, s.amount_micro, s.cost_micro) {
            continue;
        }
        let field = margin::field(&s.group_code, s.channel_id);
        let bp = margin::margin_bp(s.amount_micro, s.cost_micro);
        let entry = match existing.get(&field) {
            // 管理员解除期内不碰
            Some(e) if e.state == BlockState::Lifted => continue,
            // 仍在熔断：续期 + 刷新样本，不算新增
            Some(e) => BlockEntry {
                since: e.since,
                until: now_s + cfg.cooldown_secs,
                requests: s.requests,
                amount_micro: s.amount_micro,
                cost_micro: s.cost_micro,
                margin_bp: bp,
                state: BlockState::Blocked,
            },
            None => BlockEntry {
                state: BlockState::Blocked,
                since: now_s,
                until: now_s + cfg.cooldown_secs,
                requests: s.requests,
                amount_micro: s.amount_micro,
                cost_micro: s.cost_micro,
                margin_bp: bp,
            },
        };
        if !margin::compare_set_block(redis, &field, existing.get(&field), &entry).await? {
            continue;
        }
        if !existing.contains_key(&field) {
            report.tripped.push(Tripped {
                group_code: s.group_code.clone(),
                channel_id: s.channel_id,
                requests: s.requests,
                amount_micro: s.amount_micro,
                cost_micro: s.cost_micro,
                margin_bp: bp,
            });
        }
        existing.insert(field, entry);
    }
    report.blocked_total = count_blocked(&existing, now_s);
    Ok(report)
}

fn count_blocked(entries: &HashMap<String, BlockEntry>, now_s: i64) -> usize {
    entries.values().filter(|e| e.blocks_at(now_s)).count()
}
