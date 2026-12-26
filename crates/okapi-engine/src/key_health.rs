//! 渠道 key 健康反馈（各入口共用）：瞬态失败按「连续」计数，同一把 key 的下一次成功清零。
//!
//! 失败计数与冷却在 PG（`channels::mark_key_failure`）；成功清零只在本进程见过该 key
//! 瞬态失败时才回 PG，健康 key 的成功请求不多一次往返。其它副本各清自己见过的；
//! 遗漏的旧计数由存储层的半开窗口衰减，不会长期累积。
//!
//! key 进出轮转（冷却 / 限流 / 配额耗尽 / 失效，以及探测恢复、冷却到期恢复）都经这里写：选路快照只收
//! 正常的 key，这里写完就通知快照（本进程立即、其它副本经广播），网关和 worker 不用各自记得去失效。
//!
//! 出口代理（IMPLEMENTATION §11.41）同一套做法：连接阶段失败（`KeyFailure::Unreachable`）不动
//! key——请求没送到上游，凭证无从判断。这次尝试走了代理时：确定坏在代理这一跳的（连不上代理 /
//! 代理拒绝认证）记到代理的被动熔断上；分不清是代理还是目标的（隧道中断、目标 TLS 失败、超时）
//! 先在后台经同一代理探一次独立的探测地址，探不通才熔断代理——一个上游挂了，不能把同一代理上的
//! 其他渠道一起拖下水（全局默认出口是代理时就是整站）。
use super::state::AppState;
use okapi_kernel::policies::{EGRESS_PROBE_SETTING as PROBE_SETTING, ProbePolicy};
use okapi_providers::account_fault::ChannelModelFault;
use okapi_store::ChannelCandidate;
use okapi_store::channels::{self, KeyFailure};

const MODEL_UNAVAILABLE_COOLDOWN_SECS: i64 = 60;
const REGION_RESTRICTED_COOLDOWN_SECS: i64 = 120;

/// 单渠道单模型故障（模型未开通 / 部署缺失 / 出口地区受限）：
/// 只在 Redis 对 `(channel_key, model)` 施加短冷却，不动 PG `channel_keys`，避免误伤同 key 其它模型。
pub async fn model_failure(
    state: &AppState,
    cand: &ChannelCandidate,
    model: &str,
    fault: ChannelModelFault,
) {
    let (outcome, secs) = match fault {
        ChannelModelFault::ModelUnavailable => {
            ("model_unavailable", MODEL_UNAVAILABLE_COOLDOWN_SECS)
        }
        ChannelModelFault::RegionRestricted => {
            ("region_restricted", REGION_RESTRICTED_COOLDOWN_SECS)
        }
    };
    okapi_kernel::metrics::global().record_upstream_outcome(&cand.provider, outcome);
    state
        .sched
        .model_cooldown_set(cand.channel_key_id, model, secs)
        .await;
}

/// 同 [`failure`]，并对无显式 `Retry-After` 的 529 过载套用 Redis 指数退避（15→30→60→120→300s），
/// 同时打脏标记以便 key 恢复成功时重置过载连续计数。
pub async fn failure_for_status(
    state: &AppState,
    cand: &ChannelCandidate,
    code: &str,
    upstream_status: Option<i16>,
    mut kind: KeyFailure,
) {
    let mut overload_backoff = false;
    if upstream_status == Some(529)
        && let KeyFailure::RateLimited {
            retry_after_secs: retry @ None,
        } = &mut kind
    {
        *retry = Some(state.sched.overload_backoff_secs(cand.channel_key_id).await);
        overload_backoff = true;
    }
    failure(state, cand, code, kind).await;
    if overload_backoff {
        state
            .health
            .key_failures
            .insert(cand.channel_key_id, ())
            .await;
        state.sched.health_mark_key_dirty(cand.channel_key_id).await;
        state.health.dirty_keys_cache.invalidate(&0).await;
    }
}

/// 登记一次上游失败。只有瞬态失败参与连续计数，也只有它留本地标记等成功来清。
pub async fn failure(state: &AppState, cand: &ChannelCandidate, code: &str, kind: KeyFailure) {
    record_failure_parts(
        state,
        &cand.provider,
        cand.channel_key_id,
        cand.egress_proxy_id,
        cand.proxy_url.as_deref(),
        code,
        kind,
    )
    .await;
}

/// 按离散字段登记一次上游失败（供 `custom_pass` 等不构造完整 `ChannelCandidate` 的入口复用）。
pub async fn record_failure_parts(
    state: &AppState,
    provider: &str,
    channel_key_id: i64,
    egress_proxy_id: Option<i64>,
    proxy_url: Option<&str>,
    code: &str,
    kind: KeyFailure,
) {
    let outcome = match kind {
        KeyFailure::Request => "request_error",
        KeyFailure::Unreachable { .. } => "unreachable",
        KeyFailure::Transient => "transient",
        KeyFailure::RateLimited { .. } => "rate_limited",
        KeyFailure::QuotaExhausted => "quota_exhausted",
        KeyFailure::Invalid => "invalid",
    };
    okapi_kernel::metrics::global().record_upstream_outcome(provider, outcome);
    // 登记失败不阻断请求，但要留痕：计数丢了，熔断和冷却就不会触发，坏 key 会继续接流量
    if let Err(error) = mark_failed(state, channel_key_id, code, kind).await {
        tracing::warn!(channel_key_id, code, %error, "channel key failure could not be recorded");
    }
    if matches!(kind, KeyFailure::Transient) {
        state.health.key_failures.insert(channel_key_id, ()).await;
        state.sched.health_mark_key_dirty(channel_key_id).await;
        state.health.dirty_keys_cache.invalidate(&0).await;
    }
    if let KeyFailure::Unreachable { proxy_hop } = kind
        && let Some(proxy) = egress_proxy_id
    {
        let timed_out = code == okapi_api::codes::UPSTREAM_TIMEOUT;
        // 少见分支装箱：别让每个调用方的 future 都背上归因与核实的状态
        Box::pin(proxy_unreachable(
            state, proxy, proxy_url, proxy_hop, timed_out,
        ))
        .await;
    }
}

/// 登记一次 key 级失败（状态机见 [`KeyFailure`]）；这次写入把 key 摘出轮转时通知选路快照。
pub async fn mark_failed(
    state: &AppState,
    channel_key_id: i64,
    code: &str,
    kind: KeyFailure,
) -> Result<(), okapi_store::StoreError> {
    if channels::mark_key_failure(&state.pg, channel_key_id, code, kind).await? {
        state.invalidate_cache(crate::state::CacheInvalidation::Channels);
    }
    Ok(())
}

/// 探通的 key 放回轮转（口径见 `channels::restore_key_after_probe`）；放回了就通知选路快照。
pub async fn restore_after_probe(
    state: &AppState,
    channel_key_id: i64,
) -> Result<bool, okapi_store::StoreError> {
    let restored = channels::restore_key_after_probe(&state.pg, channel_key_id).await?;
    if restored {
        state.invalidate_cache(crate::state::CacheInvalidation::Channels);
    }
    Ok(restored)
}

/// 冷却期已过的 key 放回轮转（口径见 `housekeeping::recover_cooled_keys`）；有放回的就通知选路快照。
pub async fn recover_cooled(state: &AppState) -> Result<u64, okapi_store::StoreError> {
    let recovered = okapi_store::housekeeping::recover_cooled_keys(&state.pg).await?;
    if recovered > 0 {
        state.invalidate_cache(crate::state::CacheInvalidation::Channels);
    }
    Ok(recovered)
}

/// 一次经代理的连接阶段失败（HTTP 与 WebSocket 路径共用）。`proxy_hop` 见
/// [`okapi_providers::UpstreamError::proxy_hop_failed`]。
pub async fn proxy_unreachable(
    state: &AppState,
    proxy: i64,
    proxy_url: Option<&str>,
    proxy_hop: bool,
    timed_out: bool,
) {
    if proxy_hop {
        let reason = if timed_out {
            "connect_timeout"
        } else {
            "connect_failed"
        };
        record_proxy_failure(state, proxy, reason, false).await;
    } else if let Some(url) = proxy_url {
        verify_proxy(state, proxy, url.to_owned()).await;
    }
}

async fn record_proxy_failure(state: &AppState, proxy: i64, reason: &str, confirmed: bool) {
    state.health.egress_failures.insert(proxy, ()).await;
    state.sched.health_mark_egress_dirty(proxy).await;
    state.health.dirty_egress_cache.invalidate(&0).await;
    let tripped = match okapi_store::egress::mark_failure(&state.pg, proxy, reason, confirmed).await
    {
        Ok(tripped) => tripped,
        Err(error) => {
            tracing::warn!(proxy, reason, %error, "egress proxy failure could not be recorded");
            false
        }
    };
    if tripped {
        // 刚熔断：让选路快照立即重载，别再把请求送进这个代理
        state.invalidate_cache(crate::state::CacheInvalidation::Channels);
    }
}

/// 后台核实：经这个代理请求后台探测用的地址，探不通即确认是代理坏了，直接熔断；探得通说明是
/// 这条渠道的目标连不上，代理不背锅。同一代理一分钟内只核实一次；后台探测关掉时也不核实
/// （管理员不想要任何探测流量），分不清的失败就不记到代理上。
async fn verify_proxy(state: &AppState, proxy: i64, proxy_url: String) {
    let setting = state.setting_cached(PROBE_SETTING).await;
    let policy = setting
        .as_ref()
        .as_ref()
        .map_or_else(|| Some(ProbePolicy::default()), ProbePolicy::parse)
        .unwrap_or_default();
    if !policy.enabled
        || !state
            .health
            .egress_verifying
            .entry(proxy)
            .or_insert(())
            .await
            .is_fresh()
    {
        return;
    }
    let state = state.clone();
    // detach 说明：后台核实，最长一次探测的时长；进程退出时丢掉只是少记一次熔断
    tokio::spawn(async move {
        let probe = okapi_providers::egress_probe::probe(
            &state.upstreams.http,
            Some(&proxy_url),
            policy.target(),
        )
        .await;
        if let Err(error) = probe {
            record_proxy_failure(&state, proxy, error.code, true).await;
        }
    });
}

async fn cluster_key_dirty(state: &AppState, channel_key_id: i64) -> bool {
    let set = state
        .health
        .dirty_keys_cache
        .get_with(0, async {
            std::sync::Arc::new(state.sched.health_dirty_keys().await.unwrap_or_default())
        })
        .await;
    set.contains(&channel_key_id)
}

async fn cluster_egress_dirty(state: &AppState, proxy_id: i64) -> bool {
    let set = state
        .health
        .dirty_egress_cache
        .get_with(0, async {
            std::sync::Arc::new(state.sched.health_dirty_egress().await.unwrap_or_default())
        })
        .await;
    set.contains(&proxy_id)
}

/// 上游给出了可用响应：这把 key 是好的，清掉它的连续失败计数；走的出口代理同理。
/// 本地标记与 5s 缓存的集群脏集任一命中即回 PG 清零，健康 key 零额外热路径 IO。
pub async fn success(state: &AppState, cand: &ChannelCandidate) {
    record_success_parts(
        state,
        &cand.provider,
        cand.channel_key_id,
        cand.egress_proxy_id,
    )
    .await;
}

/// 按离散字段记录一次上游成功（供 `custom_pass` 等不构造完整 `ChannelCandidate` 的入口复用）。
pub async fn record_success_parts(
    state: &AppState,
    provider: &str,
    channel_key_id: i64,
    egress_proxy_id: Option<i64>,
) {
    okapi_kernel::metrics::global().record_upstream_outcome(provider, "ok");
    // 装箱保持调用方（images / chat / audio 等大状态机）的 future 尺寸精简
    Box::pin(async {
        if let Some(proxy) = egress_proxy_id
            && (state.health.egress_failures.contains_key(&proxy)
                || cluster_egress_dirty(state, proxy).await)
        {
            state.health.egress_failures.invalidate(&proxy).await;
            state.sched.health_clear_egress_dirty(proxy).await;
            state.health.dirty_egress_cache.invalidate(&0).await;
            let _ = okapi_store::egress::clear_failures(&state.pg, proxy).await;
        }
        if !state.health.key_failures.contains_key(&channel_key_id)
            && !cluster_key_dirty(state, channel_key_id).await
        {
            return;
        }
        state.health.key_failures.invalidate(&channel_key_id).await;
        state.sched.health_clear_key_dirty(channel_key_id).await;
        state.health.dirty_keys_cache.invalidate(&0).await;
        state.sched.overload_backoff_reset(channel_key_id).await;
        let _ = channels::clear_key_failures(&state.pg, channel_key_id).await;
    })
    .await;
}
