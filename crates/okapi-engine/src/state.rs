//! 进程共享状态定义与角色生命周期派生：
//! - `caches`：路由/策略短缓存读取与跨副本定向失效
//! - `flow`：准入泄压、预扣排队与结算写入口
//! - `settlement`：普通成功结算的进程内微批组提交
//! - `metrics`：运行时水位采样与 Prometheus `/metrics` 渲染

mod caches;
mod flow;
mod metrics;
mod settlement;

pub use caches::{
    CacheInvalidation, CacheInvalidator, NATS_ORIGIN_HEADER, NATS_REVISION_HEADER,
    ROUTING_INVALIDATE_SUBJECT, Retained, no_candidates_code,
};
use flow::BacklogGuard;
pub use settlement::{SettlementBatcher, VIDEO_ENDPOINT};

use moka::future::Cache;
use okapi_kernel::state::{CoreState, TtlCell};
use okapi_providers::{
    AnthropicUpstream, AzureUpstream, BedrockUpstream, OpenAiUpstream, PassUpstream, VertexUpstream,
};
use std::sync::Arc;

/// gateway 共享状态：热路径只碰 Redis 与上游（IMPLEMENTATION §2.1）。
/// 鉴权缓存在 Redis（docs/database.md §2.1 auth:key:*，console 跨进程失效）；
/// 进程内短缓存消除热路径 PG 读，console 写路径主动失效（同进程即时，多副本靠 TTL 收敛）。
///
/// 按用途分组（§11.58）：各角色共用的部分在 `core`（`kernel::state::CoreState`，本类型 `Deref` 到它，
/// `state.pg` / `state.sched` 等照旧可用）；其余是数据面的——上游客户端、路由缓存、健康标记、
/// 准入与结算的流控、媒体端点的闸与对象存储。
#[derive(Clone)]
pub struct AppState {
    pub core: CoreState,
    pub upstreams: Upstreams,
    pub routing: RoutingCaches,
    pub health: HealthMarks,
    pub flow: FlowControl,
    pub media: Media,
    pub data_plane: Option<Arc<dyn crate::bridge::DataPlaneBridge>>,
}

impl std::ops::Deref for AppState {
    type Target = CoreState;
    fn deref(&self) -> &CoreState {
        &self.core
    }
}

impl std::ops::DerefMut for AppState {
    fn deref_mut(&mut self) -> &mut CoreState {
        &mut self.core
    }
}

/// 接口隔离（ISP）：仅依赖 `CoreState` 的控制面处理器可直接提取 `State<CoreState>`，
/// 无需暴露数据面路由缓存、上游连接池或流控状态。
impl axum::extract::FromRef<AppState> for CoreState {
    fn from_ref(state: &AppState) -> Self {
        state.core.clone()
    }
}

/// 接口隔离（ISP）：仅需受 SSRF 保护的出站 HTTP 连接池的处理器可直接提取 `State<HttpPool>`，
/// 无需拉入全量 `AppState` 或自行构造绕过 `GuardedResolver` 的 `reqwest::Client`。
impl axum::extract::FromRef<AppState> for okapi_providers::HttpPool {
    fn from_ref(state: &AppState) -> Self {
        state.upstreams.http.clone()
    }
}

/// 接口隔离（ISP）：仅需复用受 SSRF 保护的透传客户端（Turnstile / OAuth / 支付）的处理器
/// 可直接提取 `State<PassUpstream>`，无需拉入全量 `AppState`。
impl axum::extract::FromRef<AppState> for PassUpstream {
    fn from_ref(state: &AppState) -> Self {
        state.upstreams.pass.clone()
    }
}

/// 接口隔离（ISP）：仅需调用数据面中继（Playground / 渠道试用 / 验真）的处理器可直接提取
/// `State<DataPlane>`，无需暴露路由缓存、流控或全量 `AppState`。
#[derive(Clone, Default)]
pub struct DataPlane(Option<Arc<dyn crate::bridge::DataPlaneBridge>>);

impl DataPlane {
    /// 以已构造的桥接器包装（供测试或独立装配使用）。
    #[must_use]
    pub fn from_bridge(bridge: Arc<dyn crate::bridge::DataPlaneBridge>) -> Self {
        Self(Some(bridge))
    }

    /// 借用底层数据面桥接器；未挂载时 fail-closed 返回 503。
    pub fn get(
        &self,
    ) -> Result<&dyn crate::bridge::DataPlaneBridge, okapi_kernel::error::AppError> {
        self.0.as_deref().ok_or_else(|| {
            okapi_kernel::error::AppError::new(
                axum::http::StatusCode::SERVICE_UNAVAILABLE,
                okapi_api::codes::OVERLOADED,
            )
            .with_param("data_plane_unavailable")
        })
    }
}

impl axum::extract::FromRef<AppState> for DataPlane {
    fn from_ref(state: &AppState) -> Self {
        Self(state.data_plane.clone())
    }
}

/// 上游客户端：共享 HTTP 连接池、各家协议客户端、签名与鉴权，以及订阅凭证刷新的单飞闸。
#[derive(Clone)]
pub struct Upstreams {
    /// 进程级共享出站连接池（代理缓存、探针、WS 握手与 OAuth 凭证接口统一复用，不再从具体厂商客户端借用）。
    pub http: okapi_providers::HttpPool,
    /// OpenAI 方言上游（openai / openai_compat / codex 等；Azure 与它共用连接池）。
    pub openai: OpenAiUpstream,
    pub inference: okapi_providers::inference::Registry,
    /// Azure OpenAI 上游（部署 URL + api-key 头 + api-version；与 `openai` 共用连接池）。
    pub azure: AzureUpstream,
    /// Anthropic 原生上游（/v1/messages）。
    pub anthropic: AnthropicUpstream,
    /// Amazon Bedrock（InvokeModel，Anthropic 方言 + SigV4 / API key；§11.35）。
    pub bedrock: BedrockUpstream,
    /// Google Vertex AI（服务账号 OAuth；Claude rawPredict / Gemini generateContent；§11.35）。
    pub vertex: VertexUpstream,
    /// custom_pass 透传传输。
    pub pass: PassUpstream,
    /// 订阅 OAuth 凭证刷新的进程内单飞闸（§11.38，四步锁第一步）。
    pub refresh_gate: Arc<super::oauth_cred::RefreshGate>,
}

/// 选路用的快照与进程内短缓存（渠道 / 模型 / 别名 / 分组绑定变更后由 `invalidate_routing_caches` 一并失效）。
/// 模型解析与候选渠道直接读两份快照，前面不叠缓存。
#[derive(Clone)]
pub struct RoutingCaches {
    /// 全量活跃模型目录与别名无锁原子快照（Wave 2）：模型解析直接查它。
    pub model_catalog: Arc<super::routing_snapshot::ModelCatalogHandle>,
    /// 全量活跃路由拓扑无锁原子快照（Phase 4）：候选渠道直接查它。
    pub routing_snapshot: Arc<super::routing_snapshot::RoutingSnapshotHandle>,
    /// 渠道相对成本系数缓存（channel_id → 千分比，60s；结算路径折算上游成本用）。
    pub channel_cost_cache: Cache<i64, i64>,
    pub channel_control_cache: Cache<i64, Arc<super::account_control::policy::Policy>>,
    /// 渠道本地周期用量短缓存（3s + singleflight；结算后即时按 channel_id 失效），
    /// 避免配了 `local_cost` / `local_tokens` 的渠道在每次热路径请求上直打 PG。
    pub channel_local_usage_cache:
        Cache<(i64, &'static str), okapi_store::channel_usage::LocalUsage>,
    /// 负毛利熔断表进程缓存（§11.34）：单值槽 → 此刻生效的 `<group>|<channel_id>` 集合，10s；
    /// 一次 HGETALL 供所有请求共用，HASH 为空时只是一次空往返。
    pub margin_cache: Arc<TtlCell<Arc<std::collections::HashSet<String>>>>,
    /// 请求策略（`settings.request_policy`）的解析结果，10s；写设置时随路由缓存一起失效。
    pub request_policy: Arc<TtlCell<Arc<okapi_kernel::policies::RequestPolicy>>>,
    /// 内容合规 / 敏感词过滤器的编译缓存（`settings.content_filter`），10s；写设置时定向失效。
    pub content_filter: Arc<TtlCell<Arc<okapi_kernel::content_filter::CompiledContentFilter>>>,
    /// 渠道池策略文档缓存（pool_code → StoredPoolPolicy，5s；改池策略走 `routing.invalidate`，不再全站 auth_flush）。
    pub pool_policies: Cache<String, Arc<okapi_store::pool_policy::StoredPoolPolicy>>,
    /// 启用中模型目录缓存（`GET /v1/models`、`GET /v1beta/models` 与批量模型清单共用，60s；由 `Models` 作用域即时失效）。
    pub active_models_cache: Arc<TtlCell<Arc<Vec<okapi_store::pricing::ActiveModelCard>>>>,
    /// 本进程已应用的 Redis `sync:revisions` 游标（`okapi all` 下多角色共用同一份 `Arc`，免自回声重复失效）。
    pub sync_cursor: Arc<std::sync::Mutex<okapi_kernel::sched_redis::RevisionCursor>>,
    /// 本进程唯一实例标识（附着于 NATS 广播头 `x-okapi-origin`，用于跳过写节点的自回声失效）。
    pub instance_id: Arc<str>,
}

/// 渠道 key 与出口代理的健康标记：本地标记加 5s 集群脏集缓存，成功时才回 PG 清零。
#[derive(Clone)]
pub struct HealthMarks {
    /// 本进程登记过瞬态失败的渠道 key（24h）：该 key 下一次成功才回 PG 清零连续失败计数
    /// （`key_health`），健康 key 的成功请求零额外 IO。
    pub key_failures: Cache<i64, ()>,
    /// 本进程登记过连接失败的出口代理（24h，§11.41）：同上，下一次经它成功才回 PG 清零。
    pub egress_failures: Cache<i64, ()>,
    /// 一分钟内后台核实过的出口代理（§11.41）：分不清是代理还是目标的连接失败，同一代理只核实一次。
    pub egress_verifying: Cache<i64, ()>,
    /// 跨副本共享的失败渠道 key 集合缓存（5s，源自 Redis `health:dirty:ck`）：
    /// 副本 A 登记失败后，副本 B 成功请求也可在零额外热路径 IO 下感知并清零 PG 计数。
    pub dirty_keys_cache: Arc<TtlCell<Arc<std::collections::HashSet<i64>>>>,
    /// 跨副本共享的失败出口代理集合缓存（5s，源自 Redis `health:dirty:egress`）。
    pub dirty_egress_cache: Arc<TtlCell<Arc<std::collections::HashSet<i64>>>>,
}

/// 准入与结算的流控：按用户排队、结算写入闸与积压泄压。
#[derive(Clone)]
pub struct FlowControl {
    /// 同一用户的预扣先在进程内排队，再拿 PG 连接与用户锁（`user_turns`）。
    pub admission_turns: super::user_turns::UserTurns,
    /// 同一用户的结算另排一队：等全局结算闸的结算不能挡住该用户新请求的准入。
    pub settlement_turns: super::user_turns::UserTurns,
    /// 结算写入闸（压测驱动修正 #3，docs/perf-report.md）：
    /// 后台结算任务先过信号量再碰 PG，把 pool 竞争者钳制住——
    /// 高 RPS 下等待发生在信号量（无超时）而非 pool acquire（5s 超时丢账）。
    pub settle_gate: Arc<tokio::sync::Semaphore>,
    /// 正在 `settle_write` 里排队或写 PG 的结算数（与 `settlements` 不同：不含仍在流式
    /// 泵送的请求）。PG 记账速率是它的唯一出口，进量持续高于出口就无界增长——
    /// 超过 `settle_backlog_max` 时数据面泄压（§12.2）。
    pub settle_backlog: Arc<std::sync::atomic::AtomicUsize>,
    /// 结算积压上界（`OKAPI_SETTLE_BACKLOG_MAX`，缺省 20000；0 = 不设限，压测网关自身开销用）。
    pub settle_backlog_max: usize,
    /// 当前是否处于泄压态——只在状态翻转时各记一条 WARN，不按请求刷日志。
    pub settle_shedding: Arc<std::sync::atomic::AtomicBool>,
    /// 普通成功结算的进程内微批组提交器（每批最多 64 笔 / 2ms 聚合窗口，显著降低 PG WAL 与渠道热点行锁竞争）。
    pub settle_batcher: Arc<settlement::SettlementBatcher>,
    /// 对话存档的进程内有界微批落盘器（独立于财务结算 `settlements`，按条数/字节/200ms 批量写 CH/PG）。
    pub archive_batcher: Arc<super::conversation_archive::ArchiveBatcher>,
    /// Unit tests must not expose their settlement journal to a live worker.
    #[cfg(test)]
    pub(crate) settlement_journal_tag: Arc<str>,
}

/// 媒体端点：图片下载与批量提交的并发闸、私有对象存储。
#[derive(Clone)]
pub struct Media {
    /// Image download buffers stay bounded until each response body finishes or is dropped.
    pub image_download_gate: Arc<tokio::sync::Semaphore>,
    pub batch_submit_gate: Arc<tokio::sync::Semaphore>,
    /// Private image object stores; credentials stay in process configuration.
    pub image_storage: Arc<super::image_storage::Storage>,
}

impl AppState {
    /// 为共享同一进程运行时（`okapi all`）衍生一份隔离的 PostgreSQL 连接池、结算计数与流控闸；
    /// PriceBook、路由缓存、settings 缓存、健康标记、上游连接池、OAuth 单飞闸、Redis/NATS/CH 共用同一份实例。
    #[must_use]
    pub fn with_isolated_pg(&self, pg: sqlx::PgPool, pg_pool_max: u32) -> Self {
        Self {
            core: CoreState {
                pg,
                ledger: self.core.ledger.clone(),
                sched: self.core.sched.clone(),
                pricebook: Arc::clone(&self.core.pricebook),
                node: Arc::clone(&self.core.node),
                ch: self.core.ch.clone(),
                stats_query_cache: self.core.stats_query_cache.clone(),
                console_caches: self.core.console_caches.clone(),
                nats: self.core.nats.clone(),
                master_key: self.core.master_key.clone(),
                settings_cache: self.core.settings_cache.clone(),
                in_flight: self.core.in_flight.clone(),
                settlements: okapi_kernel::shutdown::Pending::default(),
            },
            upstreams: self.upstreams.clone(),
            routing: self.routing.clone(),
            health: self.health.clone(),
            flow: super::flow_control_for_pool(pg_pool_max),
            media: self.media.clone(),
            // 清除旧桥接快照，避免子状态通过 `GatewayDataPlane` 继续访问父状态的 PG 池与 `settlements` 计数。
            data_plane: None,
        }
    }

    /// 同一进程里共用 `self` 这份 PG 池的另一个角色（`okapi all` 的控制台与 worker）：连同结算 / 准入流控
    /// 一起共用——两份流控各把闸开到池的一半，合起来就占满整个池，鉴权回源、维护任务取不到连接；
    /// 在途结算计数各自一份，各角色下线时只等自己的。
    #[must_use]
    pub fn sharing_pg(&self) -> Self {
        let mut sibling = self.clone();
        sibling.core.settlements = okapi_kernel::shutdown::Pending::default();
        sibling.data_plane = None;
        sibling
    }

    /// Attach the in-process data-plane bridge used by control-plane relay endpoints.
    #[must_use]
    pub fn with_data_plane(mut self, bridge: Arc<dyn crate::bridge::DataPlaneBridge>) -> Self {
        self.data_plane = Some(bridge);
        self
    }

    /// 覆盖路由与模型目录快照的 TTL（主要用于集成测试在短窗口内验证未通知变更的过期收敛）。
    #[must_use]
    pub fn with_snapshot_ttl(mut self, ttl: std::time::Duration) -> Self {
        self.routing.model_catalog =
            Arc::new(super::routing_snapshot::ModelCatalogHandle::with_ttl(ttl));
        self.routing.routing_snapshot = Arc::new(
            super::routing_snapshot::RoutingSnapshotHandle::with_ttl(ttl),
        );
        self
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn test_app_state() -> AppState {
        let pg = sqlx::PgPool::connect_lazy("postgres://127.0.0.1:5432/okapi_gw")
            .expect("lazy pool parses");
        let redis = fred::prelude::Builder::from_config(fred::prelude::Config::default())
            .build()
            .expect("redis client builds without connect");
        let sched = okapi_kernel::sched_redis::SchedulerRedis::new(redis.clone());
        let ledger = okapi_ledger::BalanceLedger::new(redis);
        let in_flight = okapi_kernel::inflight::InFlightGauge::new(sched.clone(), "test-node");
        let resources = okapi_providers::inference::Resources::new().expect("resources");
        let inference =
            okapi_providers::inference::Registry::builtin(&resources).expect("inference registry");
        let openai = resources.openai.clone();

        AppState {
            core: CoreState {
                pg,
                ledger,
                sched,
                pricebook: Arc::new(okapi_pricing::PriceBookHandle::new(
                    okapi_pricing::book::compile(okapi_pricing::PriceBookSource {
                        epoch: 0,
                        models: Vec::new(),
                        groups: Vec::new(),
                        overrides: Vec::new(),
                        rules: Vec::new(),
                    })
                    .expect("empty pricebook compiles"),
                )),
                node: Arc::from("test-node"),
                ch: None,
                stats_query_cache: okapi_kernel::state::build_query_cache(),
                console_caches: Arc::default(),
                nats: None,
                master_key: None,
                settings_cache: Cache::builder().max_capacity(16).build(),
                in_flight,
                settlements: okapi_kernel::shutdown::Pending::default(),
            },
            upstreams: Upstreams {
                pass: okapi_providers::PassUpstream::with_http(resources.http.clone()),
                http: resources.http,
                azure: okapi_providers::AzureUpstream::new(openai.clone()),
                openai,
                inference,
                anthropic: resources.anthropic,
                bedrock: resources.bedrock,
                vertex: resources.vertex,
                refresh_gate: Arc::default(),
            },
            routing: RoutingCaches {
                model_catalog: Arc::default(),
                routing_snapshot: Arc::default(),
                channel_cost_cache: Cache::builder().max_capacity(16).build(),
                channel_control_cache: Cache::builder().max_capacity(16).build(),
                channel_local_usage_cache: Cache::builder().max_capacity(16).build(),
                margin_cache: Arc::new(TtlCell::new(std::time::Duration::from_secs(600))),
                request_policy: Arc::new(TtlCell::new(std::time::Duration::from_secs(600))),
                content_filter: Arc::new(TtlCell::new(std::time::Duration::from_secs(600))),
                pool_policies: Cache::builder().max_capacity(16).build(),
                active_models_cache: Arc::new(TtlCell::new(std::time::Duration::from_secs(600))),
                sync_cursor: Arc::default(),
                instance_id: Arc::from(uuid::Uuid::new_v4().to_string()),
            },
            health: HealthMarks {
                key_failures: Cache::builder().max_capacity(16).build(),
                egress_failures: Cache::builder().max_capacity(16).build(),
                egress_verifying: Cache::builder().max_capacity(16).build(),
                dirty_keys_cache: Arc::new(TtlCell::new(std::time::Duration::from_secs(600))),
                dirty_egress_cache: Arc::new(TtlCell::new(std::time::Duration::from_secs(600))),
            },
            flow: crate::flow_control_for_pool(16),
            media: Media {
                image_download_gate: Arc::new(tokio::sync::Semaphore::new(4)),
                batch_submit_gate: Arc::new(tokio::sync::Semaphore::new(2)),
                image_storage: Arc::new(
                    crate::image_storage::Storage::from_env().expect("storage"),
                ),
            },
            data_plane: None,
        }
    }

    #[tokio::test]
    async fn isolated_pg_shares_runtime_caches_and_isolates_pool_flow() {
        let bg_pg = sqlx::PgPool::connect_lazy("postgres://127.0.0.1:5432/okapi_bg")
            .expect("lazy pool parses");
        let bridge: Arc<dyn crate::bridge::DataPlaneBridge> = Arc::new(
            crate::bridge::HttpDataPlaneBridge::new("http://127.0.0.1:18080")
                .expect("valid bridge url"),
        );
        let gw = test_app_state().with_data_plane(Arc::clone(&bridge));

        let bg = gw.with_isolated_pg(bg_pg, 4);
        assert!(bg.data_plane.is_none());
        assert!(Arc::ptr_eq(&gw.core.pricebook, &bg.core.pricebook));
        assert!(Arc::ptr_eq(
            &gw.routing.sync_cursor,
            &bg.routing.sync_cursor
        ));
        assert!(Arc::ptr_eq(
            &gw.upstreams.refresh_gate,
            &bg.upstreams.refresh_gate
        ));
        assert_eq!(gw.flow.settle_gate.available_permits(), 8);
        assert_eq!(bg.flow.settle_gate.available_permits(), 2);
        // 同一后台池上的第二个角色：同一道闸（合起来仍是池的一半），在途结算各算各的
        let sibling = bg.clone().with_data_plane(bridge).sharing_pg();
        assert!(sibling.data_plane.is_none());
        assert!(Arc::ptr_eq(&bg.flow.settle_gate, &sibling.flow.settle_gate));

        gw.routing
            .margin_cache
            .set(Arc::new(["default|1".to_owned()].into()));
        assert!(bg.routing.margin_cache.get().is_some());
        let generation = gw.routing.model_catalog.generation();
        bg.invalidate_routing_caches_local();
        assert!(gw.routing.margin_cache.get().is_none());
        assert!(
            gw.routing.model_catalog.generation() > generation,
            "两个角色共用同一份模型目录"
        );

        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        gw.core.settlements.spawn(async move {
            let _ = started_tx.send(());
            let _ = release_rx.await;
        });
        started_rx.await.expect("settlement task started");
        assert_eq!(gw.core.settlements.in_flight(), 1);
        assert_eq!(bg.core.settlements.in_flight(), 0);
        sibling.core.settlements.spawn(std::future::pending::<()>());
        assert_eq!(sibling.core.settlements.in_flight(), 1);
        assert_eq!(bg.core.settlements.in_flight(), 0);
        let _ = release_tx.send(());
        gw.core
            .settlements
            .wait_idle(std::time::Duration::from_secs(2))
            .await;
    }
}
