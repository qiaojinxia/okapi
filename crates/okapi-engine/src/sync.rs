//! 运行时配置同步与跨副本缓存/价簿热更守护（SSRF、统计时区、Redis revision、NATS 广播与轮询兜底）。

use crate::state::{self, AppState};
use okapi_kernel::state::CoreState;
use std::time::Duration;

/// 把 `settings.ssrf_policy.allow_private` 及扩展运行时设置同步给出站连接（`okapi_providers` 进程级配置）。
/// 读不到（PG 暂不可用）就沿用上一次的值，不往宽松或严格任一边猜。
pub async fn sync_ssrf_policy(state: &CoreState) {
    sync_ssrf_only(state).await;
    for &key in okapi_providers::profiles::RUNTIME_SETTING_KEYS {
        if let Ok(value) = state.try_setting_cached(key).await {
            okapi_providers::profiles::apply_runtime_setting(key, value.as_ref().as_ref());
        }
    }
    sync_reporting_timezone(state).await;
}

async fn sync_ssrf_only(state: &CoreState) {
    match state.try_setting_cached("ssrf_policy").await {
        Ok(policy) => {
            let allow = policy
                .as_ref()
                .as_ref()
                .and_then(|value| value.get("allow_private"))
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false);
            okapi_providers::ssrf::set_allow_private(allow);
        }
        Err(error) => {
            tracing::warn!(
                error_code = error.code,
                "ssrf_policy 读取失败，沿用上一次的出站校验策略"
            );
        }
    }
}

/// 仅同步单条运行时设置（收到 `setting:<key>` 广播时调用，避免无关设置触发多余 PG 查询）。
pub async fn sync_setting_runtime(state: &CoreState, key: &str) {
    if key == "ssrf_policy" {
        sync_ssrf_only(state).await;
    } else if okapi_providers::profiles::RUNTIME_SETTING_KEYS.contains(&key) {
        if let Ok(value) = state.try_setting_cached(key).await {
            okapi_providers::profiles::apply_runtime_setting(key, value.as_ref().as_ref());
        }
    } else if key == okapi_store::timezone::SETTING {
        sync_reporting_timezone(state).await;
    }
}

/// 后台「统计时区」同步到本进程（CH 查询与 PG 会话时区都读它）。读不到就沿用当前值；
/// 真变了就清掉看板查询缓存，免得 1 分钟内还拿旧时区切出来的结果。
pub async fn sync_reporting_timezone(state: &CoreState) {
    if let Ok(value) = state
        .try_setting_cached(okapi_store::timezone::SETTING)
        .await
        && okapi_store::timezone::apply_setting(value.as_ref().as_ref())
    {
        state.stats_query_cache.invalidate_all();
    }
}

/// 管理员改了 `ssrf_policy` 之后，各进程最迟一个 settings 缓存 TTL（60s）加一个轮询周期内跟上。
pub fn spawn_ssrf_policy_sync(state: AppState) {
    let stop = state.settlements.subscribe_draining();
    tokio::spawn(okapi_kernel::supervision::run(
        "ssrf_policy_sync",
        stop.clone(),
        move || {
            let state = state.clone();
            let mut stop = stop.clone();
            async move {
                let mut tick = tokio::time::interval(Duration::from_secs(15));
                tick.tick().await; // 首个 tick 立即完成：构造时已经同步过一次
                loop {
                    tokio::select! {
                        _ = stop.changed() => return,
                        _ = tick.tick() => {}
                    }
                    if *stop.borrow() {
                        return;
                    }
                    sync_ssrf_policy(&state).await;
                }
            }
        },
    ));
}

/// PriceBook 热更兜底：PG 最新 epoch 比当前新则重载替换。
/// M2 的 NATS 广播是主通道，本轮询是丢广播时的 30s 自校验（DESIGN §3.3 失效路径）。
pub async fn refresh_pricebook_if_newer(
    state: &okapi_kernel::state::CoreState,
) -> anyhow::Result<bool> {
    // 空表读作 0，与 `load_pricing_source_rows` 一致：首次发布（epoch 1）才判得出"更新"
    let latest = okapi_store::pricing_epochs::latest_epoch(&state.pg).await?;
    if latest <= state.pricebook.epoch() {
        return Ok(false);
    }
    let book = okapi_kernel::pricing_loader::load_pricebook(&state.pg).await?;
    Ok(state.pricebook.swap_if_newer(book))
}

const NATS_RECONNECT_INITIAL: Duration = Duration::from_secs(1);
const NATS_RECONNECT_MAX: Duration = Duration::from_secs(30);
const NATS_HEALTHY_RESET: Duration = Duration::from_mins(1);

/// 订阅断流或重订失败后的退避时长：稳定运行超过 1 分钟则回落到 1s，否则翻倍封顶 30s。
fn next_nats_backoff(current: Duration, ran_for: Duration) -> Duration {
    if ran_for >= NATS_HEALTHY_RESET {
        NATS_RECONNECT_INITIAL
    } else {
        current.saturating_mul(2).min(NATS_RECONNECT_MAX)
    }
}

fn warm_snapshots_for_scope(state: &AppState, scope: &state::CacheInvalidation) {
    match scope {
        state::CacheInvalidation::All | state::CacheInvalidation::Models => {
            state.routing.routing_snapshot.warm_background(
                state.pg.clone(),
                state.master_key.as_deref().map(str::to_owned),
            );
            state
                .routing
                .model_catalog
                .warm_background(state.pg.clone());
        }
        state::CacheInvalidation::Channels | state::CacheInvalidation::Pools => {
            state.routing.routing_snapshot.warm_background(
                state.pg.clone(),
                state.master_key.as_deref().map(str::to_owned),
            );
        }
        state::CacheInvalidation::Margin | state::CacheInvalidation::Setting(_) => {}
    }
}

async fn apply_invalidation_scope(state: &AppState, scope: &state::CacheInvalidation) {
    // 只清本地：清完再广播/递增 revision 会打环
    state.invalidate_cache_local(scope).await;
    warm_snapshots_for_scope(state, scope);
    match scope {
        state::CacheInvalidation::All => {
            sync_ssrf_policy(state).await;
        }
        state::CacheInvalidation::Setting(key) => {
            sync_setting_runtime(state, key).await;
        }
        state::CacheInvalidation::Channels
        | state::CacheInvalidation::Models
        | state::CacheInvalidation::Pools
        | state::CacheInvalidation::Margin => {}
    }
}

/// 无 NATS 时 Redis revision 轮询间隔（主同步通道，显著优于 5–60s 本地 TTL）。
const REVISION_SYNC_INTERVAL_NO_NATS: Duration = Duration::from_secs(2);
/// 有 NATS 时 Redis revision 轮询间隔（轻量丢广播自愈安全网）。
const REVISION_SYNC_INTERVAL_WITH_NATS: Duration = Duration::from_secs(15);
const REVISION_SYNC_INTERVAL_MIN_MS: u64 = 200;
const REVISION_SYNC_INTERVAL_MAX_MS: u64 = 60_000;

fn revision_sync_interval(has_nats: bool) -> Duration {
    revision_sync_interval_from_raw(
        has_nats,
        std::env::var("OKAPI_REVISION_SYNC_INTERVAL_MS")
            .ok()
            .as_deref(),
    )
}

fn revision_sync_interval_from_raw(has_nats: bool, raw: Option<&str>) -> Duration {
    if let Some(ms) = raw
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|&v| v > 0)
    {
        return Duration::from_millis(
            ms.clamp(REVISION_SYNC_INTERVAL_MIN_MS, REVISION_SYNC_INTERVAL_MAX_MS),
        );
    }
    if has_nats {
        REVISION_SYNC_INTERVAL_WITH_NATS
    } else {
        REVISION_SYNC_INTERVAL_NO_NATS
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
struct RevisionActions {
    refresh_pricing: bool,
    force_reload_pricing: bool,
    scopes: Vec<state::CacheInvalidation>,
}

fn plan_revision_actions(topics: &[String]) -> RevisionActions {
    let mut actions = RevisionActions::default();
    let mut has_all = false;
    for raw in topics {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed == okapi_kernel::sched_redis::PRICING_REVISION_TOPIC {
            actions.refresh_pricing = true;
            continue;
        }
        if trimmed == okapi_kernel::sched_redis::PRICING_FLUSH_REVISION_TOPIC {
            actions.force_reload_pricing = true;
            continue;
        }
        let scope = state::CacheInvalidation::from_wire(trimmed);
        if matches!(scope, state::CacheInvalidation::All) {
            has_all = true;
        } else if !actions.scopes.contains(&scope) {
            actions.scopes.push(scope);
        }
    }
    if has_all {
        actions.scopes.clear();
        actions.scopes.push(state::CacheInvalidation::All);
    }
    actions
}

/// 将本轮检测到的变更 revision 主题落到本进程缓存与运行时配置上（供轮询器与单测共用）。
pub async fn apply_revision_topics(state: &AppState, topics: &[String]) {
    let _ = apply_revision_topics_checked(state, topics).await;
}

/// 应用变更主题并返回本轮失败的主题列表：仅失败项保留旧游标，下轮自动重试（防止瞬时 PG 抖动导致节点永久旧价计费）。
async fn apply_revision_topics_checked(state: &AppState, topics: &[String]) -> Vec<&'static str> {
    let mut failed: Vec<&'static str> = Vec::new();
    let actions = plan_revision_actions(topics);
    if actions.force_reload_pricing {
        match okapi_kernel::pricing_loader::load_pricebook(&state.pg).await {
            Ok(book) => {
                state.pricebook.replace(book);
                state.console_caches.public_catalog.invalidate_all();
                tracing::info!(
                    epoch = state.pricebook.epoch(),
                    "PriceBook 已通过 revision 同步强制重载"
                );
            }
            Err(err) => {
                failed.push(okapi_kernel::sched_redis::PRICING_FLUSH_REVISION_TOPIC);
                if actions.refresh_pricing {
                    failed.push(okapi_kernel::sched_redis::PRICING_REVISION_TOPIC);
                }
                tracing::warn!(error = %err, "revision 触发的 PriceBook 强制重载失败，保留游标待重试");
            }
        }
    } else if actions.refresh_pricing {
        match refresh_pricebook_if_newer(state).await {
            Ok(true) => {
                state.console_caches.public_catalog.invalidate_all();
                tracing::info!(
                    epoch = state.pricebook.epoch(),
                    "PriceBook 已通过 revision 同步热更"
                );
            }
            Ok(false) => {}
            Err(err) => {
                failed.push(okapi_kernel::sched_redis::PRICING_REVISION_TOPIC);
                tracing::warn!(error = %err, "revision 触发的 PriceBook 热更失败，保留游标待重试");
            }
        }
    }
    for scope in &actions.scopes {
        okapi_kernel::metrics::global().record_routing_invalidation_revision();
        apply_invalidation_scope(state, scope).await;
        tracing::debug!(?scope, "路由/配置缓存已通过 revision 同步按作用域失效");
    }
    failed
}

/// 无 NATS 轻量配置同步（有 NATS 时同时作为丢广播自愈安全网）：
/// 定期单次 `HGETALL sync:revisions` 对比本进程 [`okapi_kernel::sched_redis::RevisionCursor`]，
/// 仅对发生变更的主题按作用域失效本地缓存并同步运行时配置 / PriceBook。
pub fn spawn_revision_sync(state: AppState) {
    let interval = revision_sync_interval(state.nats.is_some());
    spawn_revision_sync_with_interval(state, interval);
}

/// 同 [`spawn_revision_sync`]，允许显式指定轮询间隔（供集成测试加速验证）。
pub fn spawn_revision_sync_with_interval(state: AppState, interval: Duration) {
    let stop = state.settlements.subscribe_draining();
    tokio::spawn(okapi_kernel::supervision::run(
        "revision_sync",
        stop.clone(),
        move || {
            let state = state.clone();
            let mut stop = stop.clone();
            async move {
                // 启动时先读一次基线快照：避免冷启动把刚预热的缓存全刷一遍；
                // 若启动瞬间 Redis 不可达，则以空基线进入轮询态，恢复后不漏掉期间其它副本的变更。
                match state.sched.sync_revisions_snapshot().await {
                    Ok(snapshot) => {
                        if let Ok(mut guard) = state.routing.sync_cursor.lock() {
                            guard.seed_if_unseeded(snapshot);
                        }
                    }
                    Err(err) => {
                        tracing::warn!(
                            error = %err,
                            "revision 同步启动基线读取失败，将在恢复后补齐变更"
                        );
                        if let Ok(mut guard) = state.routing.sync_cursor.lock() {
                            guard.mark_seeded_empty();
                        }
                    }
                }

                let mut tick = tokio::time::interval(interval);
                tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                tick.tick().await; // 跳过立即触发的首拍（刚采过启动基线）
                let mut degraded = false;

                loop {
                    tokio::select! {
                        _ = stop.changed() => return,
                        _ = tick.tick() => {}
                    }
                    if *stop.borrow() {
                        return;
                    }
                    match state.sched.sync_revisions_snapshot().await {
                        Ok(snapshot) => {
                            if degraded {
                                degraded = false;
                                tracing::info!("revision 同步已从 Redis 异常恢复");
                            }
                            let changed = match state.routing.sync_cursor.lock() {
                                Ok(mut guard) => guard.peek_diff(&snapshot),
                                Err(poisoned) => poisoned.into_inner().peek_diff(&snapshot),
                            };
                            if !changed.is_empty() {
                                let topics: Vec<String> =
                                    changed.iter().map(|(t, _)| t.clone()).collect();
                                let failed = apply_revision_topics_checked(&state, &topics).await;
                                let mut guard = state
                                    .routing
                                    .sync_cursor
                                    .lock()
                                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                                for (topic, rev) in changed {
                                    if !failed.contains(&topic.as_str()) {
                                        guard.commit(&topic, rev);
                                    }
                                }
                            }
                        }
                        Err(err) => {
                            if !degraded {
                                degraded = true;
                                tracing::warn!(
                                    error = %err,
                                    "revision 同步拉取失败（期间依赖 NATS / TTL 兜底）"
                                );
                            }
                        }
                    }
                }
            }
        },
    ));
}

fn is_self_nats_msg(state: &AppState, headers: Option<&async_nats::HeaderMap>) -> bool {
    headers
        .and_then(|h| h.get(state::NATS_ORIGIN_HEADER))
        .is_some_and(|origin| origin.as_str() == state.routing.instance_id.as_ref())
}

fn observe_nats_revision(state: &AppState, topic: &str, headers: Option<&async_nats::HeaderMap>) {
    if let Some(rev) = headers
        .and_then(|h| h.get(state::NATS_REVISION_HEADER))
        .and_then(|v| v.as_str().parse::<u64>().ok())
        && let Ok(mut guard) = state.routing.sync_cursor.lock()
    {
        guard.observe_remote_rev(topic, rev);
    }
}

/// routing.invalidate 广播订阅：任一实例改了渠道/池/模型/设置/熔断，全集群立即弃用旧缓存。
///
/// 由 `okapi_kernel::supervision` 托管并在断流后按退避自动重订、主动补刷本地路由缓存与 SSRF 策略，
/// 收到下线信号（`draining`）时优雅退出。
pub fn spawn_routing_invalidate_subscriber(state: AppState) {
    let Some(client) = state.nats.clone() else {
        return;
    };
    let stop = state.settlements.subscribe_draining();
    tokio::spawn(okapi_kernel::supervision::run(
        "routing_invalidate_sub",
        stop.clone(),
        move || {
            let state = state.clone();
            let client = client.clone();
            let mut stop = stop.clone();
            async move {
                use futures::StreamExt as _;
                let mut backoff = NATS_RECONNECT_INITIAL;
                let mut attempt: u64 = 0;
                loop {
                    if *stop.borrow() {
                        return;
                    }
                    let started = std::time::Instant::now();
                    let subscribed = tokio::select! {
                        _ = stop.changed() => return,
                        res = client.subscribe(state::ROUTING_INVALIDATE_SUBJECT) => res,
                    };
                    match subscribed {
                        Ok(mut sub) => {
                            if attempt > 0 {
                                // 断流期间可能漏过广播：重订后立刻补刷一次本地状态并后台预热快照
                                state.invalidate_routing_caches_local();
                                warm_snapshots_for_scope(&state, &state::CacheInvalidation::All);
                                sync_ssrf_policy(&state).await;
                                tracing::info!(
                                    attempt,
                                    "routing.invalidate 订阅已恢复并补刷本地缓存"
                                );
                            }
                            attempt = attempt.saturating_add(1);
                            loop {
                                let msg = tokio::select! {
                                    _ = stop.changed() => return,
                                    item = sub.next() => item,
                                };
                                let Some(msg) = msg else {
                                    break;
                                };
                                if is_self_nats_msg(&state, msg.headers.as_ref()) {
                                    continue;
                                }
                                let scope = std::str::from_utf8(&msg.payload).map_or(
                                    state::CacheInvalidation::All,
                                    state::CacheInvalidation::from_wire,
                                );
                                apply_invalidation_scope(&state, &scope).await;
                                observe_nats_revision(
                                    &state,
                                    &scope.to_wire(),
                                    msg.headers.as_ref(),
                                );
                                tracing::debug!(?scope, "路由缓存已按作用域失效");
                            }
                            let ran_for = started.elapsed();
                            backoff = next_nats_backoff(backoff, ran_for);
                            tracing::warn!(
                                retry_in_secs = backoff.as_secs(),
                                "routing.invalidate 订阅流断开，准备重订"
                            );
                        }
                        Err(err) => {
                            attempt = attempt.saturating_add(1);
                            tracing::warn!(
                                error = %err,
                                retry_in_secs = backoff.as_secs(),
                                "routing.invalidate 订阅失败，退避重试（期间依赖 TTL 兜底）"
                            );
                            backoff = next_nats_backoff(backoff, Duration::ZERO);
                        }
                    }
                    tokio::select! {
                        _ = stop.changed() => return,
                        () = tokio::time::sleep(backoff) => {}
                    }
                }
            }
        },
    ));
}

async fn handle_pricing_epoch_msg(state: &AppState, payload: &[u8]) -> bool {
    if payload == b"force" {
        match okapi_kernel::pricing_loader::load_pricebook(&state.pg).await {
            Ok(book) => {
                state.pricebook.replace(book);
                state.console_caches.public_catalog.invalidate_all();
                tracing::info!(epoch = state.pricebook.epoch(), "PriceBook 广播强制重载");
                true
            }
            Err(err) => {
                tracing::warn!(error = %err, "广播强制重载失败");
                false
            }
        }
    } else {
        match refresh_pricebook_if_newer(state).await {
            Ok(true) => {
                state.console_caches.public_catalog.invalidate_all();
                tracing::info!(epoch = state.pricebook.epoch(), "PriceBook 广播热更");
                true
            }
            Ok(false) => true,
            Err(err) => {
                tracing::warn!(error = %err, "广播热更失败");
                false
            }
        }
    }
}

/// pricing.epoch 广播订阅（主通道；30s 轮询为丢广播兜底，DESIGN §3.3）。
/// 由 `okapi_kernel::supervision` 托管并在断流重订时补拉最新 PriceBook，收到下线信号优雅退出。
pub fn spawn_epoch_subscriber(state: AppState) {
    let Some(client) = state.nats.clone() else {
        return;
    };
    let stop = state.settlements.subscribe_draining();
    tokio::spawn(okapi_kernel::supervision::run(
        "pricing_epoch_sub",
        stop.clone(),
        move || {
            let state = state.clone();
            let client = client.clone();
            let mut stop = stop.clone();
            async move {
                use futures::StreamExt as _;
                let mut backoff = NATS_RECONNECT_INITIAL;
                let mut attempt: u64 = 0;
                loop {
                    if *stop.borrow() {
                        return;
                    }
                    let started = std::time::Instant::now();
                    let subscribed = tokio::select! {
                        _ = stop.changed() => return,
                        res = client.subscribe("pricing.epoch") => res,
                    };
                    match subscribed {
                        Ok(mut sub) => {
                            if attempt > 0 {
                                match refresh_pricebook_if_newer(&state).await {
                                    Ok(true) => tracing::info!(
                                        epoch = state.pricebook.epoch(),
                                        attempt,
                                        "pricing.epoch 订阅已恢复并补拉最新 PriceBook"
                                    ),
                                    Ok(false) => {
                                        tracing::info!(attempt, "pricing.epoch 订阅已恢复");
                                    }
                                    Err(err) => {
                                        tracing::warn!(
                                            error = %err,
                                            "pricing.epoch 恢复后补拉失败"
                                        );
                                    }
                                }
                            }
                            attempt = attempt.saturating_add(1);
                            loop {
                                let msg = tokio::select! {
                                    _ = stop.changed() => return,
                                    item = sub.next() => item,
                                };
                                let Some(msg) = msg else {
                                    break;
                                };
                                if is_self_nats_msg(&state, msg.headers.as_ref()) {
                                    continue;
                                }
                                if handle_pricing_epoch_msg(&state, msg.payload.as_ref()).await {
                                    let topic = if msg.payload.as_ref() == b"force" {
                                        okapi_kernel::sched_redis::PRICING_FLUSH_REVISION_TOPIC
                                    } else {
                                        okapi_kernel::sched_redis::PRICING_REVISION_TOPIC
                                    };
                                    observe_nats_revision(&state, topic, msg.headers.as_ref());
                                }
                            }
                            let ran_for = started.elapsed();
                            backoff = next_nats_backoff(backoff, ran_for);
                            tracing::warn!(
                                retry_in_secs = backoff.as_secs(),
                                "pricing.epoch 订阅流断开，准备重订"
                            );
                        }
                        Err(err) => {
                            attempt = attempt.saturating_add(1);
                            tracing::warn!(
                                error = %err,
                                retry_in_secs = backoff.as_secs(),
                                "pricing.epoch 订阅失败，退避重试（期间依赖轮询兜底）"
                            );
                            backoff = next_nats_backoff(backoff, Duration::ZERO);
                        }
                    }
                    tokio::select! {
                        _ = stop.changed() => return,
                        () = tokio::time::sleep(backoff) => {}
                    }
                }
            }
        },
    ));
}

/// 30s 自校验轮询：广播丢失时的兜底（DESIGN §3.3）。
pub fn spawn_epoch_poller(state: AppState) {
    let stop = state.settlements.subscribe_draining();
    tokio::spawn(okapi_kernel::supervision::run(
        "pricing_epoch_poller",
        stop.clone(),
        move || {
            let state = state.clone();
            let mut stop = stop.clone();
            async move {
                let mut tick = tokio::time::interval(Duration::from_secs(30));
                loop {
                    tokio::select! {
                        _ = stop.changed() => return,
                        _ = tick.tick() => {}
                    }
                    if *stop.borrow() {
                        return;
                    }
                    match refresh_pricebook_if_newer(&state).await {
                        Ok(true) => {
                            state.console_caches.public_catalog.invalidate_all();
                            tracing::info!(epoch = state.pricebook.epoch(), "PriceBook 已热更");
                        }
                        Ok(false) => {}
                        Err(err) => tracing::warn!(error = %err, "PriceBook 轮询失败"),
                    }
                }
            }
        },
    ));
}

/// 启动共享状态的后台同步（epoch 轮询/广播、路由缓存失效广播、无 NATS revision 轻量同步、SSRF 与扩展运行时配置同步）。
/// 选路快照的后台定时刷新：每秒看一眼，快照过了 TTL 的六成就在后台重载，请求路径不再同步加载
/// （见 `RoutingSnapshotHandle::refresh_ahead`）。默认 30s TTL，约每 18 秒后台单飞预刷一次。
pub fn spawn_snapshot_refresher(state: AppState) {
    let stop = state.settlements.subscribe_draining();
    tokio::spawn(okapi_kernel::supervision::run(
        "snapshot_refresher",
        stop.clone(),
        move || {
            let state = state.clone();
            let mut stop = stop.clone();
            async move {
                let mut tick = tokio::time::interval(Duration::from_secs(1));
                tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                loop {
                    tokio::select! {
                        _ = stop.changed() => return,
                        _ = tick.tick() => {}
                    }
                    if *stop.borrow() {
                        return;
                    }
                    tokio::join!(
                        state
                            .routing
                            .routing_snapshot
                            .refresh_ahead(&state.pg, state.master_key.as_deref()),
                        state.routing.model_catalog.refresh_ahead(&state.pg),
                    );
                }
            }
        },
    ));
}

pub fn spawn_state_sync(state: &AppState) {
    spawn_snapshot_refresher(state.clone());
    spawn_epoch_poller(state.clone());
    spawn_epoch_subscriber(state.clone());
    spawn_routing_invalidate_subscriber(state.clone());
    spawn_revision_sync(state.clone());
    spawn_ssrf_policy_sync(state.clone());
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn nats_reconnect_backoff_grows_capped_and_resets_after_healthy_session() {
        assert_eq!(
            next_nats_backoff(Duration::from_secs(1), Duration::ZERO),
            Duration::from_secs(2)
        );
        assert_eq!(
            next_nats_backoff(Duration::from_secs(16), Duration::from_secs(10)),
            Duration::from_secs(30)
        );
        assert_eq!(
            next_nats_backoff(Duration::from_secs(30), Duration::from_secs(60)),
            Duration::from_secs(1)
        );
    }

    #[test]
    fn revision_sync_interval_defaults_and_env_clamping() {
        assert_eq!(
            revision_sync_interval_from_raw(false, None),
            Duration::from_secs(2)
        );
        assert_eq!(
            revision_sync_interval_from_raw(true, None),
            Duration::from_secs(15)
        );
        assert_eq!(
            revision_sync_interval_from_raw(false, Some("50")),
            Duration::from_millis(200)
        );
        assert_eq!(
            revision_sync_interval_from_raw(true, Some("120000")),
            Duration::from_secs(60)
        );
        assert_eq!(
            revision_sync_interval_from_raw(false, Some("3500")),
            Duration::from_millis(3500)
        );
        assert_eq!(
            revision_sync_interval_from_raw(false, Some("0")),
            Duration::from_secs(2)
        );
        assert_eq!(
            revision_sync_interval_from_raw(true, Some("invalid")),
            Duration::from_secs(15)
        );
    }

    #[test]
    fn plan_revision_actions_coalesces_all_and_keeps_pricing_distinct() {
        let planned = plan_revision_actions(&[
            "channels".into(),
            "models".into(),
            "channels".into(),
            "setting:site_notices".into(),
        ]);
        assert!(!planned.refresh_pricing);
        assert_eq!(
            planned.scopes,
            vec![
                state::CacheInvalidation::Channels,
                state::CacheInvalidation::Models,
                state::CacheInvalidation::Setting("site_notices".into()),
            ]
        );

        // `all` 合并其它路由缓存作用域，但保留独立的 `pricing` / `pricing_flush` 刷新标志
        let merged = plan_revision_actions(&[
            "channels".into(),
            "all".into(),
            "pricing".into(),
            "pricing_flush".into(),
            "pools".into(),
        ]);
        assert!(merged.refresh_pricing);
        assert!(merged.force_reload_pricing);
        assert_eq!(merged.scopes, vec![state::CacheInvalidation::All]);
    }

    #[tokio::test]
    async fn apply_revision_topics_invalidates_only_targeted_scopes() {
        let state = state::tests::test_app_state();
        state
            .routing
            .margin_cache
            .insert(0, Arc::new(["default|1".to_owned()].into()))
            .await;
        state
            .settings_cache
            .insert("site_notices".into(), Arc::new(None))
            .await;
        state
            .settings_cache
            .insert("request_policy".into(), Arc::new(None))
            .await;
        state
            .routing
            .request_policy
            .insert(
                0,
                Arc::new(okapi_kernel::policies::RequestPolicy::default()),
            )
            .await;
        let generations = |state: &AppState| {
            (
                state.routing.routing_snapshot.generation(),
                state.routing.model_catalog.generation(),
            )
        };
        let before = generations(&state);

        apply_revision_topics(&state, &["margin".into(), "setting:request_policy".into()]).await;

        assert!(state.routing.margin_cache.get(&0).await.is_none());
        assert!(state.settings_cache.get("request_policy").await.is_none());
        assert!(state.routing.request_policy.get(&0).await.is_none());
        assert_eq!(generations(&state), before, "两份快照都不重载");
        assert!(state.settings_cache.get("site_notices").await.is_some());

        apply_revision_topics(&state, &["channels".into()]).await;
        let (routing, catalog) = generations(&state);
        assert!(routing > before.0, "渠道变更让路由快照重载");
        assert_eq!(catalog, before.1, "模型目录不动");
        assert!(state.settings_cache.get("site_notices").await.is_some());
    }
}
