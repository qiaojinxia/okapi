//! 出口代理后台探测（IMPLEMENTATION §11.41 二期）：定时经每个启用中的代理请求探测地址，
//! 刷新出口 IP / 国家 / 延迟。出口 IP 变了发 `egress_ip_changed`——「静态」代理悄悄换了 IP，
//! 等于固定分配在它上面的账号全都换了 IP；有渠道在用的代理连续两轮不可达发 `egress_down`
//! （单次抖动只记日志：住宅代理偶尔一轮探不通很常见，次次都发通知会把真故障淹掉）。
//!
//! 只记事实、不碰熔断：探测地址不是上游，「能到 Cloudflare」证明不了「能到上游」，
//! 熔断只认真实请求的连接失败（`key_health`）。多副本时每一轮由 Redis 租约选出一个副本执行。

use crate::notify::Notifier;
use fred::interfaces::KeysInterface;
use futures::{StreamExt, stream};
use okapi_engine::state::AppState;
use okapi_kernel::policies::{EGRESS_PROBE_SETTING, ProbePolicy};
use serde_json::{Value, json};
use std::time::Duration;

/// 连续几轮探不通才算挂了、发 `egress_down`。
const DOWN_AFTER: i64 = 2;

pub async fn run(
    state: AppState,
    notifier: Notifier,
    mut stop: tokio::sync::watch::Receiver<bool>,
) {
    loop {
        if *stop.borrow() {
            return;
        }
        let setting = state.setting_cached(EGRESS_PROBE_SETTING).await;
        let policy = setting
            .as_ref()
            .as_ref()
            .map_or_else(|| Some(ProbePolicy::default()), ProbePolicy::parse)
            .unwrap_or_else(|| {
                tracing::warn!("invalid egress_probe_policy; background egress probing disabled");
                ProbePolicy {
                    enabled: false,
                    ..ProbePolicy::default()
                }
            });
        // 周期占位略短于间隔，活跃执行锁走统一维护心跳续租（避免代理数量多时单轮超时导致双副本重叠探测）
        let round_ttl =
            i64::try_from(policy.interval_secs.saturating_sub(5).max(30)).unwrap_or(600);
        if policy.enabled {
            let stopped = crate::maintenance::run_leased(
                &state.sched,
                state.node.as_ref(),
                "egress_probe",
                crate::maintenance::MAINT_LOCK_TTL_SECS,
                round_ttl,
                &mut stop,
                async {
                    match probe_round(&state, &policy, &notifier).await {
                        Ok(_) => true,
                        Err(error) => {
                            tracing::warn!(error = %error, "egress probe round failed");
                            false
                        }
                    }
                },
            )
            .await;
            if stopped {
                return;
            }
        }
        // 关闭时也按缺省间隔回来看一眼设置；租约让多副本里每轮只有一个在探
        let wait = if policy.enabled {
            policy.interval_secs
        } else {
            ProbePolicy::default().interval_secs
        };
        tokio::select! {
            _ = stop.changed() => return,
            () = tokio::time::sleep(Duration::from_secs(wait)) => {}
        }
    }
}

/// 探一轮：逐个代理测试（有界并发），落库，汇总告警。
pub async fn probe_round(
    state: &AppState,
    policy: &ProbePolicy,
    notifier: &Notifier,
) -> anyhow::Result<RoundReport> {
    let targets = okapi_store::egress::probe_targets(&state.pg).await?;
    let target = policy.target();
    // 连续失败计数跨三轮有效：中间漏一轮（换副本、重启）不清零，停探很久后从头数
    let streak_ttl = i64::try_from(policy.interval_secs.saturating_mul(3)).unwrap_or(i64::MAX);
    let outcomes = stream::iter(targets)
        .map(|proxy| probe_one(state, proxy, target, streak_ttl))
        .buffer_unordered(usize::from(policy.concurrency.max(1)))
        .filter_map(|outcome| async move { outcome })
        .collect::<Vec<_>>()
        .await;
    let report = RoundReport::from(&outcomes);
    let changed: Vec<Value> = outcomes
        .iter()
        .filter_map(|o| {
            o.change.as_ref().map(|c| {
                json!({"proxy_id": o.id, "name": o.name, "previous_ip": c.previous,
                       "current_ip": c.current, "channels": o.channel_count,
                       "assigned_keys": o.assigned_keys})
            })
        })
        .collect();
    if !changed.is_empty() {
        tracing::warn!(count = changed.len(), "egress proxy exit IP changed");
        notifier
            .dispatch("egress_ip_changed", &json!({ "proxies": changed }))
            .await;
    }
    let down: Vec<&Outcome> = outcomes
        .iter()
        .filter(|o| !o.ok && o.in_use && o.streak >= DOWN_AFTER)
        .collect();
    if !down.is_empty() {
        let ids: Vec<i64> = down.iter().map(|o| o.id).collect();
        tracing::warn!(count = down.len(), proxies = ?ids, "egress proxies in use are unreachable");
        let proxies: Vec<Value> = down
            .iter()
            .map(|o| {
                json!({"proxy_id": o.id, "name": o.name, "error": o.error,
                       "consecutive_failures": o.streak,
                       "channels": o.channel_count, "assigned_keys": o.assigned_keys})
            })
            .collect();
        notifier
            .dispatch("egress_down", &json!({ "proxies": proxies }))
            .await;
    }
    Ok(report)
}

/// 探一个代理：落库、更新连续失败计数，失败的每一轮都留日志（带代理与错误码）。
async fn probe_one(
    state: &AppState,
    proxy: okapi_store::egress::ProbeTarget,
    target: &str,
    streak_ttl: i64,
) -> Option<Outcome> {
    let url = match okapi_store::credential::open(
        state.master_key.as_deref(),
        &proxy.url_ciphertext,
    ) {
        Ok(url) => url,
        Err(error) => {
            tracing::warn!(proxy = proxy.id, %error, "egress probe skipped: address unreadable");
            return None;
        }
    };
    let result =
        okapi_providers::egress_probe::probe(&state.upstreams.http, Some(&url), target).await;
    let (record, ok) = match &result {
        Ok(r) => (
            okapi_store::egress::ProbeRecord {
                ok: true,
                exit_ip: r.exit_ip.as_deref(),
                exit_country: r.country.as_deref(),
                latency_ms: i32::try_from(r.latency_ms).ok(),
                error: None,
            },
            true,
        ),
        Err(e) => (
            okapi_store::egress::ProbeRecord {
                ok: false,
                exit_ip: None,
                exit_country: None,
                latency_ms: None,
                error: Some(e.code),
            },
            false,
        ),
    };
    let change = match okapi_store::egress::record_probe(&state.pg, proxy.id, record, false).await {
        Ok(change) => change,
        Err(error) => {
            tracing::warn!(proxy = proxy.id, %error, "egress probe result not recorded");
            None
        }
    };
    let streak_key = format!("egress:probe:fail:{}", proxy.id);
    let streak = if ok {
        let _: Result<i64, _> = state.sched.client().del(&streak_key).await;
        0
    } else {
        // Redis 不可用时按已达阈值处理：宁可多告警，不能把真故障压下去。
        // 滑动窗：固定窗从第一次失败起算，长故障时每 `streak_ttl` 归一次（线上代理 4 的日志是 1,2,3,1,2,3）
        state
            .sched
            .incr_sliding(&streak_key, streak_ttl)
            .await
            .unwrap_or(DOWN_AFTER)
    };
    let error = result.err().map(|e| e.code);
    if let Some(code) = error {
        if warn_this_round(proxy.in_use, streak) {
            tracing::warn!(
                proxy = proxy.id,
                name = %proxy.name,
                code,
                in_use = proxy.in_use,
                consecutive = streak,
                "egress probe failed"
            );
        } else {
            tracing::debug!(
                proxy = proxy.id,
                name = %proxy.name,
                code,
                consecutive = streak,
                "egress probe failed (unused proxy, repeated)"
            );
        }
    }
    Some(Outcome {
        id: proxy.id,
        name: proxy.name,
        in_use: proxy.in_use,
        channel_count: proxy.channel_count,
        assigned_keys: proxy.assigned_keys,
        ok,
        streak,
        error,
        change,
    })
}

/// 失败的每一轮留不留 WARN：在用的代理每轮都留（会影响请求）；没人用的代理死了不影响任何请求，
/// 只在第 1、3 轮和之后每 36 轮（约六小时）留一条——线上代理 3 死了八小时不止，十分钟一条 WARN 把真告警淹了。
fn warn_this_round(in_use: bool, streak: i64) -> bool {
    in_use || matches!(streak, 1 | 3) || (streak > 0 && streak % 36 == 0)
}

struct Outcome {
    id: i64,
    name: String,
    in_use: bool,
    channel_count: i64,
    assigned_keys: i64,
    ok: bool,
    /// 连续探不通的轮数（本轮通了为 0）。
    streak: i64,
    error: Option<&'static str>,
    change: Option<okapi_store::egress::ExitChange>,
}

/// 一轮的统计（日志与测试用）。
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct RoundReport {
    pub probed: usize,
    pub failed: usize,
    pub changed: usize,
}

impl From<&Vec<Outcome>> for RoundReport {
    fn from(outcomes: &Vec<Outcome>) -> Self {
        Self {
            probed: outcomes.len(),
            failed: outcomes.iter().filter(|o| !o.ok).count(),
            changed: outcomes.iter().filter(|o| o.change.is_some()).count(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_dead_proxy_nobody_uses_is_logged_sparsely_but_a_used_one_every_round() {
        let rounds: Vec<i64> = (1..=80).filter(|n| warn_this_round(false, *n)).collect();
        assert_eq!(rounds, [1, 3, 36, 72]);
        assert!((1..=80).all(|n| warn_this_round(true, n)));
        assert!(
            !warn_this_round(false, 0),
            "a successful round logs nothing"
        );
    }

    #[test]
    fn policy_defaults_and_bounds() {
        assert_eq!(
            ProbePolicy::parse(&Value::Null),
            Some(ProbePolicy::default())
        );
        assert!(ProbePolicy::parse(&json!({"enabled": false})).is_some_and(|p| !p.enabled));
        assert_eq!(
            ProbePolicy::parse(&json!({"target": "https://ip.example.com/json"}))
                .unwrap()
                .target(),
            "https://ip.example.com/json"
        );
        for bad in [
            json!({"interval_secs": 59}),
            json!({"interval_secs": 86_401}),
            json!({"concurrency": 0}),
            json!({"concurrency": 17}),
            json!({"target": "ftp://x"}),
            json!({"target": "not a url"}),
            json!({"intervalsecs": 600}),
        ] {
            assert!(ProbePolicy::parse(&bad).is_none(), "{bad}");
        }
    }
}
