//! okapi-engine：三角色（gateway / console / worker）共享的运行时与数据面执行底座。
//!
//! 职责明确拆为三层，均不含任何 HTTP 路由表，使 `okapi-gateway`、`okapi-console`、`okapi-worker`
//! 保持平级兄弟 crate 并行编译：
//! - **共享状态与同步**：`state`、`bridge`、`auth`、`conversation_archive`、`diagnostics`、`settlement_retry`、`user_turns`
//! - **渠道凭证与账号治理**：`account_control`、`channel_*`、`credentials`、`key_gate`、`key_health`、`model_verify`、`oauth_cred`
//! - **数据面执行与异步媒体**：`admission`、`candidates`、`dialect`、`execution_plan`、`extensions`、`failure`、
//!   `ingress`、`openai_dialect`、`policy_pipeline`、`request_policy`、`rule_inputs`、`scheduler`、`server_tools`、
//!   `stream_policy`、`upstream_cost`、`upstream_failure`、`images`、`videos`

// ---- 共享状态、桥接与后台落账 ----
pub mod auth;
pub mod bridge;
pub mod conversation_archive;
pub mod diagnostics;
pub mod settlement_retry;
pub mod state;
pub mod user_turns;

// ---- 渠道凭证、账号控制与验真 ----
pub mod account_control;
pub mod channel_balance;
pub mod channel_permit;
pub mod channel_probe;
pub mod channel_test;
pub mod credentials;
pub mod key_gate;
pub mod key_health;
pub mod model_verify;
pub mod oauth_cred;

// ---- 数据面准入、调度、协议执行与异步媒体 ----
pub mod admission;
pub mod candidates;
pub mod content_filter;
pub mod dialect;
pub mod execution_plan;
pub mod extensions;
pub mod failure;
pub mod images;
pub mod ingress;
pub mod openai_dialect;
pub mod policy_pipeline;
pub mod request_policy;
pub mod rule_inputs;
pub mod scheduler;
pub mod server_tools;
pub mod stream_policy;
pub mod upstream_cost;
pub mod upstream_failure;
pub mod videos;

use okapi_ledger::BalanceLedger;
use okapi_pricing::PriceBookHandle;
use okapi_providers::PassUpstream;
use state::AppState;
use std::sync::Arc;
use std::time::Duration;

/// 下线时等待后台结算的上限。结算本身只是 Redis commit + 一次 PG 事务（含三次退避重试
/// 共约 4s），30s 足够；超时留给对账修复而不是无限期拖住编排层的 terminationGracePeriod。
pub const SETTLE_DRAIN_CAP: Duration = Duration::from_secs(30);

pub use conversation_archive::ARCHIVE_DRAIN_CAP;

/// 按 PG 连接池大小构造结算/准入流控（`settle_gate` 钳制为连接池一半，留一半给前台点查）。
pub fn flow_control_for_pool(pg_pool_max: u32) -> state::FlowControl {
    let pool = usize::try_from(pg_pool_max.max(1)).unwrap_or(usize::MAX);
    state::FlowControl {
        admission_turns: user_turns::UserTurns::default(),
        settlement_turns: user_turns::UserTurns::default(),
        // 容量 = pool 的一半：留一半连接给点查/鉴权回源等前台路径
        settle_gate: Arc::new(tokio::sync::Semaphore::new(pool.div_ceil(2))),
        settle_backlog: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        // 缺省 ≈ 档位一 PG 记账速率（约 1k TPS）× 30s 下线窗口（§12.2 / §14.3）
        settle_backlog_max: okapi_store::env_config::number(
            "OKAPI_SETTLE_BACKLOG_MAX",
            20_000usize,
            |_| true,
        ),
        settle_shedding: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        settle_batcher: Arc::new(state::SettlementBatcher::new()),
        archive_batcher: Arc::new(conversation_archive::ArchiveBatcher::new()),
        #[cfg(test)]
        settlement_journal_tag: Arc::from(format!("retry-test-{}", uuid::Uuid::new_v4())),
    }
}

/// 可选连接 NATS；连接失败降级为单机轮询/直连，不阻断启动。
pub async fn connect_nats_optional(nats_url: Option<&str>) -> Option<async_nats::Client> {
    match nats_url {
        Some(url) => match async_nats::connect(url).await {
            Ok(client) => {
                tracing::info!("NATS 已连接（epoch 广播/事件总线可用）");
                Some(client)
            }
            Err(err) => {
                tracing::warn!(error = %err, "NATS 连接失败，回退单机形态（轮询/直连）");
                None
            }
        },
        None => None,
    }
}

/// 可选初始化 ClickHouse HTTP 客户端。
pub fn build_ch_optional(
    clickhouse_url: Option<&str>,
) -> anyhow::Result<Option<okapi_store::ChClient>> {
    match clickhouse_url {
        Some(url) => Ok(Some(
            okapi_store::ChClient::new(url, "okapi")
                .map_err(|e| anyhow::anyhow!("clickhouse client: {e}"))?,
        )),
        None => Ok(None),
    }
}

/// 装配共享运行时状态（bin 启动与集成测试共用）。
pub async fn build_state(
    database_url: &str,
    redis_url: &str,
    node: &str,
    clickhouse_url: Option<&str>,
    nats_url: Option<&str>,
) -> anyhow::Result<AppState> {
    let pool_max = okapi_store::default_pg_pool_size();
    let pg = okapi_store::connect_pg_with_max(database_url, pool_max).await?;
    okapi_store::run_migrations(&pg).await?;
    let redis = okapi_store::connect_redis(redis_url).await?;
    let ch = build_ch_optional(clickhouse_url)?;
    let nats = connect_nats_optional(nats_url).await;
    build_state_with_clients(pg, pool_max, redis, node, ch, nats).await
}

/// Assemble services around shared connections, including worker endpoint execution.
/// The caller has already applied migrations; this never opens another storage pool.
pub async fn build_state_with_resources(
    pg: sqlx::PgPool,
    redis: fred::clients::Client,
    node: &str,
    clickhouse_url: Option<&str>,
    nats_url: Option<&str>,
) -> anyhow::Result<AppState> {
    let ch = build_ch_optional(clickhouse_url)?;
    let nats = connect_nats_optional(nats_url).await;
    build_state_with_clients(
        pg,
        okapi_store::default_pg_pool_size(),
        redis,
        node,
        ch,
        nats,
    )
    .await
}

/// 使用已建好的共享 PG / Redis / CH / NATS 客户端装配 [`AppState`]（`Role::All` 与 `Role::Worker` 共用）。
#[allow(clippy::too_many_lines)] // Service graph construction lists resource/cache fields together.
pub async fn build_state_with_clients(
    pg: sqlx::PgPool,
    pg_pool_max: u32,
    redis: fred::clients::Client,
    node: &str,
    ch: Option<okapi_store::ChClient>,
    nats: Option<async_nats::Client>,
) -> anyhow::Result<AppState> {
    let ledger = BalanceLedger::new(redis.clone());
    let sched = okapi_kernel::sched_redis::SchedulerRedis::new(redis);
    let in_flight = okapi_kernel::inflight::InFlightGauge::new(sched.clone(), node);

    let book = okapi_kernel::pricing_loader::load_pricebook(&pg).await?;
    tracing::info!(epoch = book.epoch(), "PriceBook 已装载");

    let resources = okapi_providers::inference::Resources::new()
        .map_err(|e| anyhow::anyhow!("provider resources: {e}"))?;
    let inference = okapi_providers::inference::Registry::builtin(&resources)
        .map_err(|e| anyhow::anyhow!("provider registration: {e}"))?;
    let upstream = resources.openai.clone();
    let state = AppState {
        core: okapi_kernel::state::CoreState {
            pg,
            ledger,
            sched,
            pricebook: Arc::new(PriceBookHandle::new(book)),
            node: Arc::from(node),
            ch,
            stats_query_cache: okapi_kernel::state::build_query_cache(),
            nats,
            master_key: {
                let key = okapi_kernel::config::master_key_from_env();
                okapi_store::credential::warn_if_unprotected(key.as_deref());
                key.map(Arc::from)
            },
            settings_cache: moka::future::Cache::builder()
                .max_capacity(256)
                .time_to_live(std::time::Duration::from_mins(1))
                .build(),
            in_flight,
            settlements: okapi_kernel::shutdown::Pending::default(),
        },
        upstreams: state::Upstreams {
            pass: PassUpstream::with_http(resources.http.clone()),
            http: resources.http,
            azure: okapi_providers::AzureUpstream::new(upstream.clone()),
            openai: upstream,
            inference,
            anthropic: resources.anthropic,
            bedrock: resources.bedrock,
            vertex: resources.vertex,
            refresh_gate: Arc::default(),
        },
        routing: state::RoutingCaches {
            model_cache: moka::future::Cache::builder()
                .time_to_live(Duration::from_mins(1))
                .max_capacity(100_000)
                .build(),
            cand_cache: moka::future::Cache::builder()
                .time_to_live(Duration::from_secs(5))
                .max_capacity(100_000)
                .build(),
            channel_cost_cache: moka::future::Cache::builder()
                .max_capacity(4096)
                .time_to_live(std::time::Duration::from_mins(1))
                .build(),
            channel_control_cache: moka::future::Cache::builder()
                .max_capacity(4096)
                .time_to_live(Duration::from_secs(5))
                .build(),
            margin_cache: moka::future::Cache::builder()
                .max_capacity(1)
                .time_to_live(Duration::from_secs(10))
                .build(),
            request_policy: moka::future::Cache::builder()
                .max_capacity(1)
                .time_to_live(Duration::from_secs(10))
                .build(),
            content_filter: moka::future::Cache::builder()
                .max_capacity(1)
                .time_to_live(Duration::from_secs(10))
                .build(),
            pool_policies: moka::future::Cache::builder()
                .max_capacity(256)
                .time_to_live(Duration::from_secs(5))
                .build(),
            active_models_cache: moka::future::Cache::builder()
                .max_capacity(1)
                .time_to_live(Duration::from_mins(1))
                .build(),
            sync_cursor: Arc::default(),
        },
        health: state::HealthMarks {
            key_failures: moka::future::Cache::builder()
                .max_capacity(100_000)
                .time_to_live(Duration::from_hours(24))
                .build(),
            egress_failures: moka::future::Cache::builder()
                .max_capacity(10_000)
                .time_to_live(Duration::from_hours(24))
                .build(),
            egress_verifying: moka::future::Cache::builder()
                .max_capacity(10_000)
                .time_to_live(Duration::from_mins(1))
                .build(),
            dirty_keys_cache: moka::future::Cache::builder()
                .max_capacity(1)
                .time_to_live(Duration::from_secs(5))
                .build(),
            dirty_egress_cache: moka::future::Cache::builder()
                .max_capacity(1)
                .time_to_live(Duration::from_secs(5))
                .build(),
        },
        flow: flow_control_for_pool(pg_pool_max),
        media: state::Media {
            image_download_gate: Arc::new(tokio::sync::Semaphore::new(4)),
            batch_submit_gate: Arc::new(tokio::sync::Semaphore::new(2)),
            image_storage: Arc::new(images::tasks::objects::Storage::from_env()?),
        },
        data_plane: None,
    };
    // 出站连接的 SSRF 校验从第一个请求起就按库里的策略走，而不是先严格 / 先宽松再等第一次轮询
    sync_ssrf_policy(&state).await;
    Ok(state)
}

/// 把 `settings.ssrf_policy.allow_private` 及扩展运行时设置同步给出站连接（`okapi_providers` 进程级配置）。
/// 读不到（PG 暂不可用）就沿用上一次的值，不往宽松或严格任一边猜。
pub async fn sync_ssrf_policy(state: &AppState) {
    sync_ssrf_only(state).await;
    for &key in okapi_providers::profiles::RUNTIME_SETTING_KEYS {
        if let Ok(value) = state.try_setting_cached(key).await {
            okapi_providers::profiles::apply_runtime_setting(key, value.as_ref().as_ref());
        }
    }
    sync_reporting_timezone(state).await;
}

async fn sync_ssrf_only(state: &AppState) {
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
pub async fn sync_setting_runtime(state: &AppState, key: &str) {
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
pub async fn sync_reporting_timezone(state: &AppState) {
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
pub async fn refresh_pricebook_if_newer(state: &AppState) -> anyhow::Result<bool> {
    // 空表读作 0，与 `load_pricing_source_rows` 一致：首次发布（epoch 1）才判得出"更新"
    let latest = sqlx::query_scalar!(
        r#"SELECT COALESCE(MAX(epoch), 0)::bigint AS "epoch!" FROM pricing_epochs"#
    )
    .fetch_one(&state.pg)
    .await?;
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

async fn apply_invalidation_scope(state: &AppState, scope: &state::CacheInvalidation) {
    // 只清本地：清完再广播/递增 revision 会打环
    state.invalidate_cache_local(scope).await;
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
        std::env::var("OKAPI_REVISION_SYNC_INTERVAL_MS").ok().as_deref(),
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
    let actions = plan_revision_actions(topics);
    if actions.refresh_pricing {
        match refresh_pricebook_if_newer(state).await {
            Ok(true) => {
                tracing::info!(
                    epoch = state.pricebook.epoch(),
                    "PriceBook 已通过 revision 同步热更"
                );
            }
            Ok(false) => {}
            Err(err) => {
                tracing::warn!(error = %err, "revision 触发的 PriceBook 热更失败");
            }
        }
    }
    for scope in &actions.scopes {
        okapi_kernel::metrics::global().record_routing_invalidation_revision();
        apply_invalidation_scope(state, scope).await;
        tracing::debug!(?scope, "路由/配置缓存已通过 revision 同步按作用域失效");
    }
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
                                Ok(mut guard) => guard.diff(&snapshot),
                                Err(poisoned) => poisoned.into_inner().diff(&snapshot),
                            };
                            if !changed.is_empty() {
                                apply_revision_topics(&state, &changed).await;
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
                                // 断流期间可能漏过广播：重订后立刻补刷一次本地状态
                                state.invalidate_routing_caches_local();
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
                                let scope = std::str::from_utf8(&msg.payload).map_or(
                                    state::CacheInvalidation::All,
                                    state::CacheInvalidation::from_wire,
                                );
                                apply_invalidation_scope(&state, &scope).await;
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
                                if msg.is_none() {
                                    break;
                                }
                                match refresh_pricebook_if_newer(&state).await {
                                    Ok(true) => {
                                        tracing::info!(
                                            epoch = state.pricebook.epoch(),
                                            "PriceBook 广播热更"
                                        );
                                    }
                                    Ok(false) => {}
                                    Err(err) => tracing::warn!(error = %err, "广播热更失败"),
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
pub fn spawn_state_sync(state: &AppState) {
    spawn_epoch_poller(state.clone());
    spawn_epoch_subscriber(state.clone());
    spawn_routing_invalidate_subscriber(state.clone());
    spawn_revision_sync(state.clone());
    spawn_ssrf_policy_sync(state.clone());
}

#[cfg(test)]
mod tests {
    use super::*;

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

        // `all` 合并其它路由缓存作用域，但保留独立的 `pricing` 刷新标志
        let merged = plan_revision_actions(&[
            "channels".into(),
            "all".into(),
            "pricing".into(),
            "pools".into(),
        ]);
        assert!(merged.refresh_pricing);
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
            .routing
            .cand_cache
            .insert("gpt-5|default".into(), Arc::new(Vec::new()))
            .await;
        state
            .routing
            .model_cache
            .insert("gpt-5".into(), Arc::new(None))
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
            .insert(0, Arc::new(okapi_kernel::policies::RequestPolicy::default()))
            .await;

        apply_revision_topics(
            &state,
            &["margin".into(), "setting:request_policy".into()],
        )
        .await;

        assert!(state.routing.margin_cache.get(&0).await.is_none());
        assert!(state.settings_cache.get("request_policy").await.is_none());
        assert!(state.routing.request_policy.get(&0).await.is_none());
        assert!(state.routing.cand_cache.get("gpt-5|default").await.is_some());
        assert!(state.routing.model_cache.get("gpt-5").await.is_some());
        assert!(state.settings_cache.get("site_notices").await.is_some());

        apply_revision_topics(&state, &["channels".into()]).await;
        assert!(state.routing.cand_cache.get("gpt-5|default").await.is_none());
        assert!(state.routing.model_cache.get("gpt-5").await.is_some());
        assert!(state.settings_cache.get("site_notices").await.is_some());
    }

    #[test]
    fn workspace_crate_dependency_boundaries_are_enforced() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("crates dir");
        let rules: &[(&str, &[&str])] = &[
            ("okapi-domain", &[]),
            ("okapi-api", &["okapi-domain"]),
            ("okapi-pricing", &["okapi-domain"]),
            ("okapi-store", &["okapi-domain"]),
            ("okapi-providers", &["okapi-api", "okapi-domain"]),
            ("okapi-ledger", &["okapi-domain", "okapi-pricing", "okapi-store"]),
            (
                "okapi-kernel",
                &[
                    "okapi-api",
                    "okapi-domain",
                    "okapi-ledger",
                    "okapi-pricing",
                    "okapi-store",
                ],
            ),
            (
                "okapi-engine",
                &[
                    "okapi-api",
                    "okapi-domain",
                    "okapi-kernel",
                    "okapi-ledger",
                    "okapi-pricing",
                    "okapi-providers",
                    "okapi-store",
                ],
            ),
            (
                "okapi-gateway",
                &[
                    "okapi-api",
                    "okapi-domain",
                    "okapi-engine",
                    "okapi-kernel",
                    "okapi-ledger",
                    "okapi-pricing",
                    "okapi-providers",
                    "okapi-store",
                ],
            ),
            (
                "okapi-console",
                &[
                    "okapi-api",
                    "okapi-domain",
                    "okapi-engine",
                    "okapi-kernel",
                    "okapi-ledger",
                    "okapi-pricing",
                    "okapi-providers",
                    "okapi-store",
                ],
            ),
            (
                "okapi-worker",
                &[
                    "okapi-domain",
                    "okapi-engine",
                    "okapi-kernel",
                    "okapi-ledger",
                    "okapi-providers",
                    "okapi-store",
                ],
            ),
        ];

        for &(crate_name, allowed) in rules {
            let path = root.join(crate_name).join("Cargo.toml");
            let content = std::fs::read_to_string(&path)
                .unwrap_or_else(|e| panic!("failed to read {}: {e}", path.display()));
            let mut in_deps = false;
            for line in content.lines() {
                let trimmed = line.trim();
                if trimmed.starts_with('[') {
                    in_deps = trimmed == "[dependencies]";
                    continue;
                }
                if !in_deps || trimmed.is_empty() || trimmed.starts_with('#') {
                    continue;
                }
                if let Some((key, _)) = trimmed.split_once('=') {
                    let dep = key.trim();
                    if dep.starts_with("okapi-") {
                        assert!(
                            allowed.contains(&dep),
                            "architecture boundary violation: `{crate_name}` must not depend on `{dep}` (allowed: {allowed:?})"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn sibling_role_sources_never_reference_gateway_or_alias_engine_as_gateway() {
        fn visit_rs_files(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
            for entry in std::fs::read_dir(dir)
                .unwrap_or_else(|e| panic!("failed to read {}: {e}", dir.display()))
            {
                let path = entry.expect("dir entry").path();
                if path.is_dir() {
                    visit_rs_files(&path, out);
                } else if path.extension().and_then(|s| s.to_str()) == Some("rs") {
                    out.push(path);
                }
            }
        }

        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("crates dir");
        for role_crate in ["okapi-console", "okapi-worker"] {
            let mut files = Vec::new();
            visit_rs_files(&root.join(role_crate).join("src"), &mut files);
            assert!(!files.is_empty(), "{role_crate}/src must contain rust sources");
            for path in files {
                let content = std::fs::read_to_string(&path)
                    .unwrap_or_else(|e| panic!("failed to read {}: {e}", path.display()));
                for (idx, line) in content.lines().enumerate() {
                    let code = line.split("//").next().unwrap_or("");
                    assert!(
                        !code.contains("okapi_gateway"),
                        "architecture boundary violation: {}:{} references `okapi_gateway` directly",
                        path.display(),
                        idx + 1
                    );
                    assert!(
                        !(code.contains("okapi_engine") && code.contains("as gateway")),
                        "naming boundary violation: {}:{} aliases `okapi_engine` as `gateway`",
                        path.display(),
                        idx + 1
                    );
                }
            }
        }
    }
}
