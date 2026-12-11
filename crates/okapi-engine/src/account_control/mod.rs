//! Shared channel admission, independent of ingress, OAuth and provider extensions.
pub mod forecast;
pub mod policy;
pub mod quota;
pub mod urgency;

use super::{
    diagnostics,
    scheduler::{CandidateSet, Strategy},
    state::AppState,
};
use crate::channel_permit::{CHANNEL_CONTROL_PREFIX, blocked};
use okapi_providers::UpstreamError;
use okapi_store::{ChannelCandidate, channel_usage::LocalUsage};
use policy::{ForecastMode, LocalPeriod, Policy};
use std::{future::Future, sync::Arc};

pub async fn policy(state: &AppState, channel: i64) -> Result<Arc<Policy>, UpstreamError> {
    if let Some(value) = state.routing.channel_control_cache.get(&channel).await {
        return Ok(value);
    }
    Box::pin(
        state
            .routing
            .channel_control_cache
            .try_get_with(channel, async {
                let settings = okapi_store::channels::enabled_channel_settings(&state.pg, channel)
                    .await
                    .map_err(|_| "unavailable")?;
                let settings = settings.ok_or("channel_disabled")?;
                let policy = Policy::parse(&settings).map_err(|_| "invalid_policy")?;
                Ok::<_, &'static str>(Arc::new(policy))
            }),
    )
    .await
    .map_err(|reason| blocked(*reason))
}

/// 诊断里最多记这么多条被排除的 key。
const MAX_EXCLUDED: usize = 24;

/// `blocked()` 的原因（去掉 `channel_control:` 前缀）。
fn reason(error: &UpstreamError) -> String {
    match error {
        UpstreamError::Build(text) => text
            .strip_prefix(CHANNEL_CONTROL_PREFIX)
            .unwrap_or(text)
            .to_owned(),
        other => other.error_code().to_owned(),
    }
}

/// 非幂等提交（图片生成 / 视频生成）失败后的去向。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SubmitFailure {
    /// 准入被拒：请求还没发给上游，换下一个渠道，不记 key 故障。
    NotSent,
    /// 上游明确拒收（401 / 402 / 403 / 429）：一定没开始生成，记 key 故障后换下一个渠道。
    Refused,
    /// 其余（5xx / 超时 / 断连……）：上游可能已经开始生成，换渠道重发会重复出图出片、重复计费，
    /// 到此为止；`key_fault` 时照常记 key 故障，连续失败的 key 冷却后后面的请求自然去别的渠道。
    Uncertain { key_fault: bool },
}

impl SubmitFailure {
    #[must_use]
    pub fn of(error: &UpstreamError) -> Self {
        if error.error_code() == okapi_api::codes::NO_AVAILABLE_CHANNEL {
            return Self::NotSent;
        }
        if matches!(
            error,
            UpstreamError::Status {
                status: 401 | 402 | 403 | 429,
                ..
            }
        ) {
            return Self::Refused;
        }
        Self::Uncertain {
            key_fault: error.retriable_before_first_token(),
        }
    }

    /// 能否换下一个渠道。
    #[must_use]
    pub fn try_next(self) -> bool {
        matches!(self, Self::NotSent | Self::Refused)
    }

    /// 要不要给这把 key 记一次故障。
    #[must_use]
    pub fn key_fault(self) -> bool {
        match self {
            Self::NotSent => false,
            Self::Refused => true,
            Self::Uncertain { key_fault } => key_fault,
        }
    }
}

pub fn attempt_error(error: &UpstreamError) -> okapi_kernel::error::AppError {
    okapi_kernel::error::AppError::new(
        if error.error_code() == okapi_api::codes::NO_AVAILABLE_CHANNEL {
            axum::http::StatusCode::SERVICE_UNAVAILABLE
        } else {
            axum::http::StatusCode::BAD_GATEWAY
        },
        error.error_code(),
    )
}

fn quota_blocked(
    policy: &Policy,
    quota: &okapi_providers::account::quota::Snapshot,
    now: i64,
    warm: bool,
) -> bool {
    quota_block(policy, quota, now, warm).is_some()
}

/// 窗口的封顶线。`warm`（会话粘性命中且缓存还热）且配了保留线时用保留线（不低于放置线），
/// 否则用放置线 `quota_limits`；没配放置线就没有封顶——保留线单独存在没有意义。
fn cap_for(policy: &Policy, window_secs: i64, warm: bool) -> Option<&u8> {
    let place = policy.quota_limits.get(&window_secs)?;
    match policy.quota_keep_limits.get(&window_secs) {
        Some(keep) if warm => Some(keep.max(place)),
        _ => Some(place),
    }
}

/// 账号为什么被上游额度挡下：写进请求诊断的结构化原因（哪条规则、哪个窗口、用了多少、
/// 上限多少、何时重置），不只是一个 `upstream_quota`。用尽 / 低于停用线时的 `resets_at` 取最近一次
/// 窗口重置，是「最早可能恢复」的时刻。
fn quota_block(
    policy: &Policy,
    quota: &okapi_providers::account::quota::Snapshot,
    now: i64,
    warm: bool,
) -> Option<serde_json::Value> {
    if let Some(headroom) = quota.headroom(now) {
        if headroom == 0 {
            return Some(serde_json::json!({
                "rule": "exhausted",
                "headroom_percent": 0,
                "resets_at": quota.next_reset(now),
            }));
        }
        if policy.quota_aware && headroom <= 100 - policy.quota_threshold_pct {
            return Some(serde_json::json!({
                "rule": "threshold",
                "headroom_percent": headroom,
                "threshold_percent": policy.quota_threshold_pct,
                "window": quota.threshold_window,
                "resets_at": quota.next_reset(now),
            }));
        }
    }
    if !quota.fresh(now) {
        return None;
    }
    quota.windows.iter().find_map(|window| {
        let cap = window
            .window_secs
            .and_then(|seconds| cap_for(policy, seconds, warm))?;
        (window.resets_at.is_none_or(|at| at > now) && window.used_percent >= *cap).then(|| {
            serde_json::json!({
                "rule": "window_limit",
                "window": window.name,
                "window_secs": window.window_secs,
                "used_percent": window.used_percent,
                "limit_percent": cap,
                "resets_at": window.resets_at,
            })
        })
    })
}

/// 额度观测怎样参与同一层里的先后（排除在任何情况下都生效）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum QuotaOrder {
    /// 缺省策略：按余量分三档，档内保持池策略排好的顺序。
    HeadroomTiers,
    /// 按使用量 / 并发 / 时延的池：只筛不排，层内先后全由池策略决定。
    Keep,
    /// `soonest_reset` 池：层内按最近一次窗口重置升序，先用快要重置的额度。
    SoonestReset,
    /// `expiry_urgency` 池：多窗口（5h + 7d）过期紧迫度清仓优先 + 长短任务匹配。
    ExpiryUrgency {
        urgency: okapi_domain::pool_policy::ResolvedUrgencyPolicy,
        heavy_request: bool,
    },
}

impl QuotaOrder {
    /// 池策略对应的额度排序。
    #[must_use]
    pub fn of(strategy: Strategy) -> Self {
        match strategy {
            Strategy::PriorityWeighted => Self::HeadroomTiers,
            Strategy::SoonestReset => Self::SoonestReset,
            Strategy::ExpiryUrgency => Self::ExpiryUrgency {
                urgency: okapi_domain::pool_policy::ResolvedUrgencyPolicy::default(),
                heavy_request: false,
            },
            Strategy::LeastLatency | Strategy::LeastUsage | Strategy::LeastConcurrency => {
                Self::Keep
            }
        }
    }

    /// 结合渠道池生效策略与当前请求输入 Token 数构造额度排序模式。
    #[must_use]
    pub fn for_policy(
        strategy: Strategy,
        policy: &okapi_domain::pool_policy::EffectivePoolPolicy,
        prompt_tokens: u32,
    ) -> Self {
        match strategy {
            Strategy::ExpiryUrgency => Self::ExpiryUrgency {
                urgency: policy.urgency,
                heavy_request: urgency::is_heavy_request(prompt_tokens, &policy.urgency),
            },
            other => Self::of(other),
        }
    }
}

/// 余量分档：≥50 高、20–49 中、<20 低；没有观测按中档——既不冒充空闲账号，也不压到最后。
/// 只分三档：余量每 5 分钟才观测一次，按精确余量排，两次观测之间的新会话会全涌向同一个账号。
const fn headroom_tier(headroom: Option<u8>) -> u8 {
    match headroom {
        Some(value) if value >= 50 => 2,
        Some(value) if value >= 20 => 1,
        Some(_) => 0,
        None => 1,
    }
}

/// 候选被渠道自己的本地上限挡下：是哪一项，以及它的周期何时结束（累计上限没有结束时刻）。
#[derive(Clone, Debug)]
struct LocalBlock {
    reason: &'static str,
    resets_at: Option<i64>,
}

impl LocalBlock {
    fn new(reason: &'static str, usage: &LocalUsage) -> Self {
        Self {
            reason,
            resets_at: usage.window_end.map(|at| at.timestamp()),
        }
    }
}

async fn local_usage(
    state: &AppState,
    channel: i64,
    period: LocalPeriod,
) -> Result<LocalUsage, UpstreamError> {
    let key = (channel, period.name());
    if let Some(hit) = state.routing.channel_local_usage_cache.get(&key).await {
        return Ok(hit);
    }
    Box::pin(
        state
            .routing
            .channel_local_usage_cache
            .try_get_with(key, async {
                okapi_store::channel_usage::local_usage(&state.pg, channel, period.name())
                    .await
                    .map_err(|_| "local_usage_unavailable")
            }),
    )
    .await
    .map_err(|reason| blocked(*reason))
}

/// 渠道的本地上限（`local_cost` / `local_tokens`）到了没有：读这条渠道已落账的用量，周期内到了上限就不再接新请求。
/// 只拦新请求——在途请求结算后才计入，所以可能略超。两项上限各有周期，周期相同只读一次；
/// 没设上限的渠道不产生查询。两项都到了时报成本。
async fn local_block(
    state: &AppState,
    channel: i64,
    policy: &Policy,
) -> Result<Option<LocalBlock>, UpstreamError> {
    let mut cost_usage = None;
    if let Some(limit) = &policy.local_cost {
        let usage = local_usage(state, channel, limit.period).await?;
        if usage.cost_micro >= limit.cap_micro {
            return Ok(Some(LocalBlock::new("local_cost", &usage)));
        }
        cost_usage = Some((limit.period, usage));
    }
    if let Some(limit) = &policy.local_tokens {
        let usage = match cost_usage {
            Some((period, usage)) if period == limit.period => usage,
            _ => local_usage(state, channel, limit.period).await?,
        };
        if usage.tokens >= limit.cap {
            return Ok(Some(LocalBlock::new("local_tokens", &usage)));
        }
    }
    Ok(None)
}

/// Pre-filter before sticky promotion; blocked account affinity never overrides admission.
/// 被挡下的 key 与原因记进请求诊断（`excluded`，只在管理端日志里）：选路被筛空时，
/// 「没有可用渠道」到底是停用、本地上限还是上游额度，看日志就知道；额度类原因带窗口、
/// 用量、上限与重置时刻。留下的候选按 `order` 在层内调整先后（见 [`QuotaOrder`]）。
/// 返回被额度挡下的候选里最早的重置时刻（Unix 秒），候选全空时据此告诉客户端何时再试。
#[allow(clippy::too_many_lines)] // 逐 key 准入与诊断记录共用同一份缓存，拆开要来回传四张表
pub async fn retain_available(
    state: &AppState,
    candidates: &mut impl CandidateSet,
    order: QuotaOrder,
    shape: Option<&forecast::RequestShape>,
) -> Option<i64> {
    let mut excluded: Vec<serde_json::Value> = Vec::new();
    let mut earliest_reset: Option<i64> = None;
    let now = chrono::Utc::now().timestamp();
    // 额度预判输入与各候选 key 的额度观测并发各用一次管道读齐；没有订阅渠道的候选集零往返
    let (forecast_state, quota_observations) = tokio::join!(
        Box::pin(async {
            match shape {
                Some(_) if candidates.iter().any(|c| has_quota_hook(&c.provider)) => {
                    let keys: Vec<i64> = candidates.iter().map(|c| c.channel_key_id).collect();
                    forecast::load(state, &keys).await
                }
                _ => std::collections::HashMap::new(),
            }
        }),
        Box::pin(quota::read_batch_with_burn(state, candidates.iter())),
    );
    // 候选集跨多条渠道时，按去重后的 channel_id 并发加载策略与本地上限，避免循环内串行往返 PG
    let mut unique_channels = Vec::new();
    let mut seen_channels = std::collections::HashSet::new();
    for candidate in candidates.iter() {
        if seen_channels.insert(candidate.channel_id) {
            unique_channels.push(candidate.channel_id);
        }
    }
    let channel_checks = Box::pin(futures::future::join_all(unique_channels.into_iter().map(
        |channel_id| async move {
            let loaded = policy(state, channel_id)
                .await
                .map_err(|error| reason(&error));
            let local = match &loaded {
                Ok(policy) => Some(
                    local_block(state, channel_id, policy)
                        .await
                        .map_err(|error| reason(&error)),
                ),
                Err(_) => None,
            };
            (channel_id, loaded, local)
        },
    )))
    .await;
    let mut policies: std::collections::HashMap<i64, Result<Arc<Policy>, String>> =
        std::collections::HashMap::with_capacity(channel_checks.len());
    let mut local_blocks: std::collections::HashMap<i64, Result<Option<LocalBlock>, String>> =
        std::collections::HashMap::with_capacity(channel_checks.len());
    for (channel_id, loaded, local) in channel_checks {
        policies.insert(channel_id, loaded);
        if let Some(local) = local {
            local_blocks.insert(channel_id, local);
        }
    }
    let mut assessments: Vec<serde_json::Value> = Vec::new();
    let mut enforcing = false;
    let mut exclude =
        |candidate: &ChannelCandidate, reason: &str, detail: Option<serde_json::Value>| {
            if excluded.len() < MAX_EXCLUDED {
                let mut entry = serde_json::json!({
                    "channel_id": candidate.channel_id,
                    "channel_key_id": candidate.channel_key_id,
                    "reason": reason,
                });
                if let Some(serde_json::Value::Object(detail)) = detail {
                    entry
                        .as_object_mut()
                        .into_iter()
                        .for_each(|e| e.extend(detail.clone()));
                }
                excluded.push(entry);
            }
        };
    let mut available = std::collections::HashSet::with_capacity(candidates.len());
    let mut headroom = std::collections::HashMap::new();
    let mut resets = std::collections::HashMap::new();
    let mut urgencies = std::collections::HashMap::new();
    for candidate in candidates.iter() {
        let Some(policy) = policies.get(&candidate.channel_id) else {
            continue;
        };
        let policy = match policy {
            Ok(policy) => policy,
            Err(reason) => {
                exclude(candidate, reason, None);
                continue;
            }
        };
        // 读不到用量按挡下处理：设了上限的渠道，不知道用了多少就不放行
        let Some(local) = local_blocks.get(&candidate.channel_id) else {
            continue;
        };
        match local {
            Ok(None) => {}
            Ok(Some(block)) => {
                if let Some(at) = block.resets_at {
                    earliest_reset = Some(earliest_reset.map_or(at, |seen| seen.min(at)));
                }
                exclude(
                    candidate,
                    block.reason,
                    block
                        .resets_at
                        .map(|at| serde_json::json!({ "resets_at": at })),
                );
                continue;
            }
            Err(reason) => {
                exclude(candidate, reason, None);
                continue;
            }
        }
        // 缓存还热的会话可以用到保留线；其余按放置线（没配保留线时两者相同）
        let warm = shape.is_some_and(|s| s.warm_key == Some(candidate.channel_key_id));
        let observed = quota_observations.get(&candidate.channel_key_id);
        if let Some((quota, _)) = observed {
            if let Some(detail) = quota_block(policy, quota, now, warm) {
                if let Some(at) = detail["resets_at"].as_i64() {
                    earliest_reset = Some(earliest_reset.map_or(at, |seen| seen.min(at)));
                }
                exclude(candidate, "upstream_quota", Some(detail));
                continue;
            }
            if let Some(remaining) = quota.headroom(now) {
                headroom.insert(candidate.channel_key_id, remaining);
            }
            if let Some(at) = quota.next_reset(now) {
                resets.insert(candidate.channel_key_id, at);
            }
            if let QuotaOrder::ExpiryUrgency {
                urgency: cfg,
                heavy_request,
            } = order
                && let Some(score) = urgency::score_snapshot(quota, now, &cfg, heavy_request)
            {
                urgencies.insert(candidate.channel_key_id, score);
            }
        }
        if let Some(shape) = shape.filter(|_| policy.quota_forecast != ForecastMode::Off)
            && let Some(assessment) = forecast::assess(
                policy,
                candidate,
                observed,
                forecast_state.get(&candidate.channel_key_id),
                shape,
                now,
            )
        {
            assessments.push(assessment.entry);
            if policy.quota_forecast == ForecastMode::Enforce {
                enforcing = true;
                if let Some(detail) = assessment.block {
                    if let Some(at) = detail["resets_at"].as_i64() {
                        earliest_reset = Some(earliest_reset.map_or(at, |seen| seen.min(at)));
                    }
                    exclude(candidate, "forecast", Some(detail));
                    continue;
                }
            }
        }
        available.insert(candidate.channel_key_id);
    }
    candidates.retain(|c| available.contains(&c.channel_key_id));
    if let Some(shape) = shape {
        let mode = if enforcing {
            ForecastMode::Enforce
        } else {
            ForecastMode::Shadow
        };
        forecast::trace_assessments(mode, shape, &assessments);
    }
    if !excluded.is_empty()
        && let Some(trace) = diagnostics::Trace::current()
    {
        trace.set("excluded", serde_json::Value::Array(excluded));
    }
    order_by_quota(candidates, &headroom, &resets, &urgencies, order);
    earliest_reset
}

/// 按多窗口紧迫度分数对候选做层内排序（`retain_available` 与 Dry-Run 模拟共用，保证排序口径一致）。
pub fn order_by_urgency<S: std::hash::BuildHasher>(
    candidates: &mut impl CandidateSet,
    urgencies: &std::collections::HashMap<i64, urgency::UrgencyScore, S>,
) {
    use super::scheduler::role_rank;
    let mut layers: std::collections::HashMap<(i32, u8, i32), Vec<u64>> =
        std::collections::HashMap::new();
    for c in candidates.iter() {
        if let Some(u) = urgencies.get(&c.channel_key_id) {
            layers
                .entry((c.pool_rank, role_rank(&c.pool_role), c.priority))
                .or_default()
                .push(u.score);
        }
    }
    let medians: std::collections::HashMap<_, _> = layers
        .into_iter()
        .map(|(layer, mut values)| {
            values.sort_unstable();
            let lo = values[(values.len() - 1) / 2];
            let hi = values[values.len() / 2];
            (layer, lo.saturating_add(hi) / 2)
        })
        .collect();
    candidates.sort_by_key(|c| {
        let role = role_rank(&c.pool_role);
        let (heavy_safe, score, observed) = urgencies.get(&c.channel_key_id).map_or_else(
            || {
                let med = medians
                    .get(&(c.pool_rank, role, c.priority))
                    .copied()
                    .unwrap_or(0);
                (true, med, false)
            },
            |u| (u.heavy_safe, u.score, true),
        );
        (
            c.pool_rank,
            role,
            std::cmp::Reverse(c.priority),
            std::cmp::Reverse(heavy_safe),
            std::cmp::Reverse(score),
            std::cmp::Reverse(observed),
        )
    });
}

/// 层内按额度观测调整先后。稳定排序：键相同的候选保持池策略排好的先后
/// （加权随机 / 时延 / 用量 / 并发）；层（池序、角色层级、priority）本身从不被推翻。
fn order_by_quota(
    candidates: &mut impl CandidateSet,
    headroom: &std::collections::HashMap<i64, u8>,
    resets: &std::collections::HashMap<i64, i64>,
    urgencies: &std::collections::HashMap<i64, urgency::UrgencyScore>,
    order: QuotaOrder,
) {
    use super::scheduler::role_rank;
    match order {
        QuotaOrder::Keep => {}
        QuotaOrder::ExpiryUrgency { .. } => order_by_urgency(candidates, urgencies),
        QuotaOrder::HeadroomTiers => candidates.sort_by_key(|c| {
            (
                c.pool_rank,
                role_rank(&c.pool_role),
                std::cmp::Reverse(c.priority),
                std::cmp::Reverse(headroom_tier(headroom.get(&c.channel_key_id).copied())),
            )
        }),
        QuotaOrder::SoonestReset => {
            // 没有观测的 key 按本层已知重置时刻的中位数排：不抢在确实快重置的前面，也不被饿死
            let mut layers: std::collections::HashMap<(i32, u8, i32), Vec<i64>> =
                std::collections::HashMap::new();
            for c in candidates.iter() {
                if let Some(at) = resets.get(&c.channel_key_id) {
                    layers
                        .entry((c.pool_rank, role_rank(&c.pool_role), c.priority))
                        .or_default()
                        .push(*at);
                }
            }
            let medians: std::collections::HashMap<_, _> = layers
                .into_iter()
                .map(|(layer, mut values)| {
                    values.sort_unstable();
                    (layer, values[values.len() / 2])
                })
                .collect();
            candidates.sort_by_key(|c| {
                let role = role_rank(&c.pool_role);
                let at = resets
                    .get(&c.channel_key_id)
                    .copied()
                    .or_else(|| medians.get(&(c.pool_rank, role, c.priority)).copied());
                (
                    c.pool_rank,
                    role,
                    std::cmp::Reverse(c.priority),
                    at.unwrap_or(i64::MAX),
                )
            });
        }
    }
}

/// Every wire attempt, including same-key retries, passes the shared upstream quota gate.
/// A policy denial is never treated as a credential failure.
pub fn execute<'a, T: okapi_providers::response_lifetime::ResponseLifetime + 'a>(
    state: &'a AppState,
    candidate: &'a ChannelCandidate,
    model: &'a str,
    endpoint: &'a str,
    future: impl Future<Output = Result<T, UpstreamError>> + 'a,
) -> impl Future<Output = Result<T, UpstreamError>> + 'a {
    // Keep the shared gate's PG/Redis futures off every ingress task's stack.
    Box::pin(async move {
        // 额度观测按候选里已有的凭证核对账号身份（同选路排序用的 `read_for`），不再回 PG 读凭证和 provider
        admit_against(
            state,
            candidate.channel_id,
            candidate.warm_affinity,
            quota::read_for(state, candidate),
        )
        .await?;
        let mut permit = crate::channel_permit::ChannelPermit::acquire(&state.sched, candidate)
            .await?
            .ok_or_else(|| blocked("concurrency"))?;
        let result = tokio::select! {
            result = diagnostics::upstream(candidate, model, endpoint, future) => result,
            () = permit.expired() => Err(blocked("concurrency_lease_lost")),
        }?;
        Ok(result.with_guard(permit))
    })
}

pub async fn admit(state: &AppState, channel: i64, key: Option<i64>) -> Result<(), UpstreamError> {
    admit_with(state, channel, key, false).await
}

/// 同 [`admit`]；`warm` 为真（本次尝试的候选是缓存还热的粘性账号）时封顶线取保留线。
pub async fn admit_with(
    state: &AppState,
    channel: i64,
    key: Option<i64>,
    warm: bool,
) -> Result<(), UpstreamError> {
    // 装箱：准入被批量上传、计数等多处内联，别把它们的 future 撑大
    Box::pin(admit_against(state, channel, warm, async move {
        match key {
            Some(key) => quota::read(state, key).await,
            None => None,
        }
    }))
    .await
}

/// 账号准入：渠道策略 → 本地上限 → 上游额度观测（`quota`：这把 key 此刻的观测，没有就是 None）。
async fn admit_against(
    state: &AppState,
    channel: i64,
    warm: bool,
    quota: impl Future<Output = Option<okapi_providers::account::quota::Snapshot>>,
) -> Result<(), UpstreamError> {
    let policy = policy(state, channel).await?;
    if let Some(block) = local_block(state, channel, &policy).await? {
        return Err(blocked(block.reason));
    }
    if let Some(quota) = quota.await
        && quota_blocked(&policy, &quota, chrono::Utc::now().timestamp(), warm)
    {
        return Err(blocked("upstream_quota"));
    }
    Ok(())
}

/// 这个 provider 有没有额度观测能力（订阅渠道）。
pub fn has_quota_hook(provider: &str) -> bool {
    okapi_providers::registry::lookup(provider)
        .is_some_and(|adapter| adapter.account.quota.is_some())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn independent_window_caps_follow_actual_duration_and_reset() {
        for provider in ["anthropic_max", "codex"] {
            let data = if provider == "anthropic_max" {
                json!({"five_hour":{"utilization":20,"resets_at":"1970-01-01T00:30:00Z"},"seven_day":{"utilization":80,"resets_at":"1970-01-01T00:40:00Z"}})
            } else {
                // Reversed primary/secondary ordering cannot swap the limits.
                json!({"rate_limit":{"primary_window":{"used_percent":80,"limit_window_seconds":604_800,"reset_at":2400},"secondary_window":{"used_percent":20,"limit_window_seconds":18000,"reset_at":1800}}})
            };
            let quota = okapi_providers::oauth::quota::parse(provider, &data, 1000).unwrap();
            let policy = Policy::parse(
                &json!({"account_control":{"quota_limits":{"18000":90,"604800":80}}}),
            )
            .unwrap();
            assert!(quota_blocked(&policy, &quota, 1000, false));
            let policy = Policy::parse(
                &json!({"account_control":{"quota_limits":{"18000":20,"604800":90}}}),
            )
            .unwrap();
            assert!(quota_blocked(&policy, &quota, 1000, false));
            // 两次轮询之间（观测后 200 秒）阈值仍然生效；过了有效期才放行
            assert!(quota_blocked(&policy, &quota, 1200, false));
            assert!(!quota_blocked(&policy, &quota, 1601, false));
            let policy = Policy::parse(
                &json!({"account_control":{"quota_limits":{"18000":21,"604800":81}}}),
            )
            .unwrap();
            assert!(!quota_blocked(&policy, &quota, 1000, false));
            let mut fresh = quota.clone();
            fresh.observed_at = 1900;
            let policy =
                Policy::parse(&json!({"account_control":{"quota_limits":{"18000":20}}})).unwrap();
            assert!(!quota_blocked(&policy, &fresh, 1900, false));
        }
    }

    fn quota(windows: &serde_json::Value) -> okapi_providers::account::quota::Snapshot {
        serde_json::from_value(json!({"observed_at": 1000, "allowed": null, "windows": windows}))
            .unwrap()
    }

    /// 诊断里的额度原因说清是哪条规则、哪个窗口、用了多少、上限多少、何时重置。
    #[test]
    fn quota_block_explains_the_rule_window_and_reset() {
        let windows = json!([
            {"name": "five_hour", "used_percent": 20, "resets_at": 1800, "window_secs": 18000},
            {"name": "seven_day", "used_percent": 85, "resets_at": 2400, "window_secs": 604_800},
        ]);
        let policy =
            Policy::parse(&json!({"account_control":{"quota_limits":{"604800":80}}})).unwrap();
        assert_eq!(
            quota_block(&policy, &quota(&windows), 1000, false).unwrap(),
            json!({"rule": "window_limit", "window": "seven_day", "window_secs": 604_800,
                   "used_percent": 85, "limit_percent": 80, "resets_at": 2400})
        );
        let policy = Policy::parse(
            &json!({"account_control":{"quota_aware": true, "quota_threshold_pct": 90}}),
        )
        .unwrap();
        let tight = json!([{"name": "five_hour", "used_percent": 95, "resets_at": 1800, "window_secs": 18000}]);
        assert_eq!(
            quota_block(&policy, &quota(&tight), 1000, false).unwrap(),
            json!({"rule": "threshold", "headroom_percent": 5, "threshold_percent": 90, "window": null,
                   "resets_at": 1800})
        );
        let full = json!([{"name": "five_hour", "used_percent": 100, "resets_at": 1800, "window_secs": 18000}]);
        assert_eq!(
            quota_block(&policy, &quota(&full), 1000, false).unwrap()["rule"],
            "exhausted"
        );
        assert!(quota_block(&policy, &quota(&windows), 1000, false).is_none());
    }

    fn keys(candidates: &[ChannelCandidate]) -> Vec<i64> {
        candidates.iter().map(|c| c.channel_key_id).collect()
    }

    /// 缺省策略只按余量分三档：同一档里保持池策略排好的先后，不按精确余量把新会话全推给一个账号；
    /// 其它负载类策略只筛不排；层本身从不被推翻。
    #[test]
    fn headroom_tiers_keep_strategy_order_and_keep_leaves_it_alone() {
        use crate::scheduler::tests::cand_with_key;
        let original = vec![
            cand_with_key(9, 10),
            cand_with_key(1, 0),
            cand_with_key(2, 0),
            cand_with_key(3, 0),
            cand_with_key(4, 0),
        ];
        let headroom = std::collections::HashMap::from([(9, 5_u8), (1, 55), (2, 90), (3, 10)]);
        let resets = std::collections::HashMap::new();
        let empty_urg = std::collections::HashMap::new();
        let mut tiered = original.clone();
        order_by_quota(
            &mut tiered,
            &headroom,
            &resets,
            &empty_urg,
            QuotaOrder::HeadroomTiers,
        );
        assert_eq!(keys(&tiered), vec![9, 1, 2, 4, 3]);
        let mut kept = original.clone();
        order_by_quota(&mut kept, &headroom, &resets, &empty_urg, QuotaOrder::Keep);
        assert_eq!(keys(&kept), keys(&original));
    }

    /// soonest_reset：层内按最近一次重置升序，没有观测的按本层中位数，层不被推翻。
    #[test]
    fn soonest_reset_orders_within_layer_with_median_for_unknown() {
        use crate::scheduler::tests::cand_with_key;
        let mut candidates = vec![
            cand_with_key(9, 10),
            cand_with_key(1, 0),
            cand_with_key(3, 0),
            cand_with_key(2, 0),
            cand_with_key(4, 0),
        ];
        let resets =
            std::collections::HashMap::from([(9, 9_000_i64), (1, 3_000), (2, 1_000), (4, 5_000)]);
        order_by_quota(
            &mut candidates,
            &std::collections::HashMap::new(),
            &resets,
            &std::collections::HashMap::new(),
            QuotaOrder::SoonestReset,
        );
        assert_eq!(keys(&candidates), vec![9, 2, 1, 3, 4]);
    }

    /// expiry_urgency：层内按 (heavy_safe DESC, urgency_score DESC) 排，未知账号按中位数，
    /// 优先级与角色层（primary < backup）绝不被推翻。
    #[test]
    fn expiry_urgency_respects_heavy_safety_median_and_role_layers() {
        use crate::scheduler::tests::cand_with_key;
        let mut backup = cand_with_key(10, 100);
        backup.pool_role = "backup".to_owned();
        let mut candidates = vec![
            backup,
            cand_with_key(1, 0), // 低分
            cand_with_key(2, 0), // 高分但 heavy_safe = false
            cand_with_key(3, 0), // 未观测 -> 吃中位数 (500)
            cand_with_key(4, 0), // 高分且 heavy_safe = true
        ];
        let urgencies = std::collections::HashMap::from([
            (
                10,
                urgency::UrgencyScore {
                    heavy_safe: true,
                    score: 99_999,
                    dominant_window: "seven_day".into(),
                    min_headroom_pct: 90,
                },
            ),
            (
                1,
                urgency::UrgencyScore {
                    heavy_safe: true,
                    score: 100,
                    dominant_window: "five_hour".into(),
                    min_headroom_pct: 80,
                },
            ),
            (
                2,
                urgency::UrgencyScore {
                    heavy_safe: false,
                    score: 5_000,
                    dominant_window: "five_hour".into(),
                    min_headroom_pct: 8,
                },
            ),
            (
                4,
                urgency::UrgencyScore {
                    heavy_safe: true,
                    score: 2_000,
                    dominant_window: "seven_day".into(),
                    min_headroom_pct: 60,
                },
            ),
        ]);
        order_by_urgency(&mut candidates, &urgencies);
        // primary 层内：4 (safe, 2000) -> 3 (unobserved -> safe, median 2000) -> 1 (safe, 100) -> 2 (unsafe, 5000)
        // 最后是 backup(10)
        assert_eq!(keys(&candidates), vec![4, 3, 1, 2, 10]);
    }
}
