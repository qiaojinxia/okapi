//! 进程共享运行时状态（[`AppState`]）的构建与连接装配。

use crate::state::{self, AppState};
use okapi_ledger::BalanceLedger;
use okapi_pricing::PriceBookHandle;
use okapi_providers::PassUpstream;
use std::sync::Arc;
use std::time::Duration;

/// 下线时等待后台结算的上限。结算本身只是 Redis commit + 一次 PG 事务（含三次退避重试
/// 共约 4s），30s 足够；超时留给对账修复而不是无限期拖住编排层的 terminationGracePeriod。
pub const SETTLE_DRAIN_CAP: Duration = Duration::from_secs(30);

/// 按 PG 连接池大小构造结算/准入流控（`settle_gate` 钳制为连接池一半，留一半给前台点查）。
#[must_use]
pub fn flow_control_for_pool(pg_pool_max: u32) -> state::FlowControl {
    let pool = usize::try_from(pg_pool_max.max(1)).unwrap_or(usize::MAX);
    state::FlowControl {
        admission_turns: crate::user_turns::UserTurns::default(),
        settlement_turns: crate::user_turns::UserTurns::default(),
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
        archive_batcher: Arc::new(crate::conversation_archive::ArchiveBatcher::new()),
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
    let pg = okapi_store::connect_hot_pg(database_url, pool_max).await?;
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

/// 配置类缓存（设置、请求策略、内容过滤、渠道账号策略、池策略）的有效期。它们的写入都经控制台、
/// 写完按作用域失效（本进程 + 广播），有效期只兜没通知到的改动（手工改库）。原来 5–60 秒的有效期在
/// 线上的流量下（约一分钟一个请求）几乎每次都过期，每个请求都要回 PG 读一遍。
const CONFIG_CACHE_TTL: Duration = Duration::from_mins(5);

fn build_routing_caches() -> state::RoutingCaches {
    state::RoutingCaches {
        model_catalog: Arc::default(),
        routing_snapshot: Arc::default(),
        channel_cost_cache: moka::future::Cache::builder()
            .max_capacity(4096)
            .time_to_live(Duration::from_mins(1))
            .build(),
        channel_control_cache: moka::future::Cache::builder()
            .max_capacity(4096)
            .time_to_live(CONFIG_CACHE_TTL)
            .build(),
        channel_local_usage_cache: moka::future::Cache::builder()
            .max_capacity(4096)
            .time_to_live(Duration::from_secs(3))
            .build(),
        margin_cache: moka::future::Cache::builder()
            .max_capacity(1)
            .time_to_live(Duration::from_secs(10))
            .build(),
        request_policy: moka::future::Cache::builder()
            .max_capacity(1)
            .time_to_live(CONFIG_CACHE_TTL)
            .build(),
        content_filter: moka::future::Cache::builder()
            .max_capacity(1)
            .time_to_live(CONFIG_CACHE_TTL)
            .build(),
        pool_policies: moka::future::Cache::builder()
            .max_capacity(256)
            .time_to_live(CONFIG_CACHE_TTL)
            .build(),
        active_models_cache: moka::future::Cache::builder()
            .max_capacity(1)
            .time_to_live(Duration::from_mins(1))
            .build(),
        sync_cursor: Arc::default(),
        instance_id: Arc::from(uuid::Uuid::new_v4().to_string()),
    }
}

fn build_health_marks() -> state::HealthMarks {
    state::HealthMarks {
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
    }
}

/// 使用已建好的共享 PG / Redis / CH / NATS 客户端装配 [`AppState`]（`Role::All` 与 `Role::Worker` 共用）。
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
    let master_key = {
        let key = okapi_kernel::config::master_key_from_env();
        okapi_store::credential::warn_if_unprotected(key.as_deref());
        key.map(Arc::from)
    };
    let state = AppState {
        core: okapi_kernel::state::CoreState {
            pg,
            ledger,
            sched,
            pricebook: Arc::new(PriceBookHandle::new(book)),
            node: Arc::from(node),
            ch,
            stats_query_cache: okapi_kernel::state::build_query_cache(),
            console_caches: Arc::default(),
            nats,
            master_key,
            settings_cache: moka::future::Cache::builder()
                .max_capacity(256)
                .time_to_live(CONFIG_CACHE_TTL)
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
        routing: build_routing_caches(),
        health: build_health_marks(),
        flow: flow_control_for_pool(pg_pool_max),
        media: state::Media {
            image_download_gate: Arc::new(tokio::sync::Semaphore::new(4)),
            batch_submit_gate: Arc::new(tokio::sync::Semaphore::new(2)),
            image_storage: Arc::new(crate::images::tasks::objects::Storage::from_env()?),
        },
        data_plane: None,
    };
    // 出站连接的 SSRF 校验从第一个请求起就按库里的策略走，而不是先严格 / 先宽松再等第一次轮询
    crate::sync::sync_ssrf_policy(&state).await;
    // 路由拓扑与模型目录快照不在启动时预热：第一个请求单飞加载（多等几十毫秒，每个进程一次）。后台预热与启动后的
    // 写入谁先谁后说不准，同一份「刚改的库」有时看得见、有时要等 TTL；按需加载时，快照就是第一个请求那一刻的库
    Ok(state)
}
