//! 各角色共用的状态（IMPLEMENTATION §11.58）：连接（PG / 余额账本 / 调度 Redis / ClickHouse / NATS）、
//! 价簿、节点名、主密钥、settings 缓存、下线跟踪、在途量与看板查询缓存。
//!
//! gateway 的 `AppState` 在它之上挂数据面的分组（上游客户端、路由缓存、健康标记、流控、媒体），
//! 并 `Deref` 到它——`state.pg`、`state.sched` 这类访问在三个角色里照旧可用。只用到这里的函数
//! 收 `&CoreState`，调用方传 `&AppState` 时自动解引用。
use super::error::AppError;
use super::inflight::InFlightGauge;
use super::sched_redis::SchedulerRedis;
use moka::future::Cache;
use okapi_ledger::BalanceLedger;
use okapi_pricing::PriceBookHandle;
use okapi_store::ChClient;
use sqlx::PgPool;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// 看板查询缓存条目：支持 Stale-While-Revalidate（过期后先秒回旧值、后台单飞刷新）。
/// 入缓存时预估字节权重并缓存于 `approx_bytes`，避免 moka weigher 在插入/淘汰时反复把结果集重新序列化为 JSON。
#[derive(Clone, Debug)]
pub struct CachedQueryRows {
    pub rows: Arc<Vec<serde_json::Value>>,
    pub fresh_until: Instant,
    pub approx_bytes: u32,
}

impl CachedQueryRows {
    pub fn fresh(rows: Arc<Vec<serde_json::Value>>, fresh_ttl: Duration) -> Self {
        let approx_bytes = u32::try_from(estimate_json_slice_bytes(rows.as_slice()))
            .unwrap_or(u32::MAX)
            .max(1);
        Self {
            rows,
            fresh_until: Instant::now() + fresh_ttl,
            approx_bytes,
        }
    }

    pub fn is_fresh(&self) -> bool {
        Instant::now() < self.fresh_until
    }
}

fn estimate_json_slice_bytes(values: &[serde_json::Value]) -> usize {
    values
        .iter()
        .fold(24usize, |acc, v| acc.saturating_add(estimate_json_bytes(v)))
}

fn estimate_json_bytes(value: &serde_json::Value) -> usize {
    match value {
        serde_json::Value::Null => 4,
        serde_json::Value::Bool(_) => 5,
        serde_json::Value::Number(_) => 16,
        serde_json::Value::String(s) => s.len().saturating_add(24),
        serde_json::Value::Array(items) => estimate_json_slice_bytes(items),
        serde_json::Value::Object(map) => map.iter().fold(48usize, |acc, (k, v)| {
            acc.saturating_add(k.len())
                .saturating_add(24)
                .saturating_add(estimate_json_bytes(v))
        }),
    }
}

/// 控制台看板查询缓存：SQL + 绑定参数 → 结果行（30s 新鲜窗 + 180s SWR 容忍窗）。
pub type QueryCache = Cache<String, CachedQueryRows>;

/// 已发布定价快照（按不可变 `epoch` 缓存在内存，避免公开目录每次重复传输并序列化数百 KB JSONB）。
#[derive(Clone, Debug)]
pub struct CachedPublishedPricing {
    pub epoch: i64,
    pub published_json: Arc<serde_json::Value>,
    pub base_price_per_1m_micro: i64,
}

/// 公开价目/模型/分组/统计 API 的序列化响应载荷，供并发 singleflight 去重与可选短缓存复用。
#[derive(Clone, Debug)]
pub struct CachedCatalogResponse {
    pub body: axum::body::Bytes,
    pub page_headers: Option<(i64, i64, i64)>,
}

/// 公开目录请求并发 singleflight 在途槽位（零 TTL：请求结束后立刻移除，顺序读取零陈旧）。
pub type CatalogInflightSlot =
    tokio::sync::watch::Receiver<Option<Result<Arc<CachedCatalogResponse>, AppError>>>;

/// 单值 TTL 缓存槽（带同槽单飞锁）：替代 `max_capacity(1..=4)` 的重量级 `moka` 实例，
/// 避免单键短缓存常驻 TinyLFU 频率草图与分桶结构。
pub struct TtlCell<T> {
    ttl: Duration,
    slot: std::sync::RwLock<Option<(Instant, T)>>,
    refresh: tokio::sync::Mutex<()>,
}

impl<T: Clone> TtlCell<T> {
    #[must_use]
    pub fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            slot: std::sync::RwLock::new(None),
            refresh: tokio::sync::Mutex::new(()),
        }
    }

    #[must_use]
    pub fn get(&self) -> Option<T> {
        let guard = self
            .slot
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let (expires_at, value) = guard.as_ref()?;
        (Instant::now() < *expires_at).then(|| value.clone())
    }

    pub fn set(&self, value: T) {
        let mut guard = self
            .slot
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *guard = Some((Instant::now() + self.ttl, value));
    }

    pub fn invalidate(&self) {
        let mut guard = self
            .slot
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *guard = None;
    }

    pub async fn get_or_init<Fut>(&self, fetch: Fut) -> T
    where
        Fut: std::future::Future<Output = T>,
    {
        if let Some(hit) = self.get() {
            return hit;
        }
        let _guard = self.refresh.lock().await;
        if let Some(hit) = self.get() {
            return hit;
        }
        let fresh = fetch.await;
        self.set(fresh.clone());
        fresh
    }

    pub async fn get_or_try_init<E, Fut>(&self, fetch: Fut) -> Result<T, E>
    where
        Fut: std::future::Future<Output = Result<T, E>>,
    {
        if let Some(hit) = self.get() {
            return Ok(hit);
        }
        let _guard = self.refresh.lock().await;
        if let Some(hit) = self.get() {
            return Ok(hit);
        }
        let fresh = fetch.await?;
        self.set(fresh.clone());
        Ok(fresh)
    }
}

/// 控制台低开销高频短缓存（按 `CoreState` 实例隔离，避免测试串扰）：
/// - `users` / `api_keys` / `channels`: 60s 显示名缓存，日志翻页免重复打 3 次 PG
/// - `site_inventory`: 15s 站点资产计数单值槽
/// - `analysis_freshness`: 5s 水位与积压快照单值槽
/// - `published_pricing`: 不可变 `pricing_epochs` 快照按 epoch 缓存
/// - `public_catalog`: 公开价目/模型/分组/统计的可选 15s 响应缓存（由 `routing.invalidate` 即时失效）
/// - `catalog_inflight`: 公开目录零 TTL 并发 singleflight 合并表
pub struct ConsoleCaches {
    pub users: Cache<i64, String>,
    pub api_keys: Cache<i64, (String, String, i64)>,
    pub channels: Cache<i64, (String, String)>,
    pub site_inventory: TtlCell<Arc<serde_json::Value>>,
    pub analysis_freshness: TtlCell<Arc<serde_json::Value>>,
    pub published_pricing: Cache<i64, Arc<CachedPublishedPricing>>,
    pub public_catalog: Cache<String, Arc<CachedCatalogResponse>>,
    pub catalog_inflight:
        Arc<std::sync::Mutex<std::collections::HashMap<String, CatalogInflightSlot>>>,
    /// 单调闩锁：一旦检测到库中存在任意用户，稳态下 `/api/setup/status` 零 PG 查询直出 `false`。
    pub has_users: std::sync::atomic::AtomicBool,
}

impl Default for ConsoleCaches {
    fn default() -> Self {
        Self {
            users: Cache::builder()
                .max_capacity(8_192)
                .time_to_live(Duration::from_secs(60))
                .build(),
            api_keys: Cache::builder()
                .max_capacity(8_192)
                .time_to_live(Duration::from_secs(60))
                .build(),
            channels: Cache::builder()
                .max_capacity(2_048)
                .time_to_live(Duration::from_secs(60))
                .build(),
            site_inventory: TtlCell::new(Duration::from_secs(15)),
            analysis_freshness: TtlCell::new(Duration::from_secs(5)),
            published_pricing: Cache::builder()
                .max_capacity(8)
                .time_to_live(Duration::from_secs(300))
                .build(),
            public_catalog: Cache::builder()
                .max_capacity(8 * 1024 * 1024)
                .weigher(|key: &String, entry: &Arc<CachedCatalogResponse>| {
                    u32::try_from(key.len().saturating_add(entry.body.len()).max(1))
                        .unwrap_or(u32::MAX)
                })
                .time_to_live(Duration::from_secs(15))
                .build(),
            catalog_inflight: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            has_users: std::sync::atomic::AtomicBool::new(false),
        }
    }
}

pub fn build_query_cache() -> QueryCache {
    Cache::builder()
        .max_capacity(16 * 1024 * 1024)
        .weigher(|key: &String, entry: &CachedQueryRows| {
            u32::try_from(key.len())
                .unwrap_or(u32::MAX)
                .saturating_add(entry.approx_bytes)
                .max(1)
        })
        // SWR 容忍窗 3 分钟：30s 内直接命中，30–180s 秒回旧值并后台单飞刷新
        .time_to_live(Duration::from_secs(180))
        .build()
}

#[derive(Clone)]
pub struct CoreState {
    pub pg: PgPool,
    pub ledger: BalanceLedger,
    /// 调度/鉴权 Redis：会话粘性 + 并发信号量 + auth:key 缓存。
    pub sched: SchedulerRedis,
    pub pricebook: Arc<PriceBookHandle>,
    pub node: Arc<str>,
    /// 统计查询（console 门户/管理用）；None = 统计接口 fail-closed 501。
    pub ch: Option<ChClient>,
    /// 控制台看板查询缓存（30s 新鲜窗 + 180s SWR、按字节限容、同键单飞；读写在 `console::stats_cache`）。
    pub stats_query_cache: QueryCache,
    /// 控制台展示名 / 资产清点 / 新鲜度短缓存（按进程实例隔离；Arc 包装避免 CoreState 膨胀）。
    pub console_caches: Arc<ConsoleCaches>,
    /// NATS（epoch 广播等）；None = 单机形态走轮询/直连。
    pub nats: Option<async_nats::Client>,
    /// 信封加密主密钥（hex）；None = TOTP 注册不可用（fail-closed）。
    pub master_key: Option<Arc<str>>,
    /// settings 表热路径缓存（60s TTL；用户×模型限流等低频配置）。
    pub settings_cache: Cache<String, Arc<Option<serde_json::Value>>>,
    /// 本进程在途数据面请求数（surge 规则的负载输入，DESIGN §3.4）。
    /// 计数覆盖响应体流完为止；仅在价簿含 surge 规则时才挂计数中间件。
    pub in_flight: InFlightGauge,
    /// 后台结算任务计数（响应先行、结算后台的两条 chat 路径）；优雅下线等它归零（§14.3）。
    pub settlements: crate::shutdown::Pending,
}

impl CoreState {
    /// 是否记录请求来源 IP（`settings.record_ip_log`）。缺省 true——此前一直在记，
    /// 缺省关掉会让存量站点的日志无声地少一列。只认显式的 `false`。
    pub async fn record_ip_log(&self) -> bool {
        self.setting_cached("record_ip_log")
            .await
            .as_ref()
            .as_ref()
            .and_then(serde_json::Value::as_bool)
            != Some(false)
    }

    /// 对话存档策略（`settings.conversation_archive`）。缺省关闭，热路径命中 60s 内存缓存。
    pub async fn conversation_archive_policy(&self) -> crate::policies::ConversationArchivePolicy {
        let value = self
            .setting_cached(crate::policies::CONVERSATION_ARCHIVE_SETTING)
            .await;
        crate::policies::ConversationArchivePolicy::from_setting(value.as_ref().as_ref())
    }

    /// 直接读库、不经缓存。认证链接用的站点地址、OAuth 与支付凭据这类设置，管理员改了要在每个
    /// 副本上立刻生效，不能吃缓存的 60 秒 TTL；[`Self::try_setting_cached`] 未命中时也走这里。
    pub async fn setting_fresh(&self, key: &str) -> Result<Option<serde_json::Value>, AppError> {
        let Some(value) = okapi_store::admin::get_setting(&self.pg, key).await? else {
            return Ok(None);
        };
        let opened = okapi_store::settings_crypto::open_setting_value(
            self.master_key.as_deref(),
            key,
            value,
        )?;
        Ok(Some(opened))
    }

    /// Typed settings read: absence is cacheable; database failure is not absence.
    /// 命中热路径零分配返回；未命中走 `Box::pin(try_get_with)` 同键 singleflight 去重，
    /// 既防止缓存失效瞬间并发穿透 PG，又避免在所有调用方状态机里内联展开大 Future。
    pub async fn try_setting_cached(
        &self,
        key: &str,
    ) -> Result<Arc<Option<serde_json::Value>>, AppError> {
        if let Some(hit) = self.settings_cache.get(key).await {
            return Ok(hit);
        }
        Box::pin(self.settings_cache.try_get_with(key.to_owned(), async {
            self.setting_fresh(key).await.map(Arc::new)
        }))
        .await
        .map_err(|err| (*err).clone())
    }

    /// Best-effort reads are reserved for non-security display/telemetry defaults.
    pub async fn setting_cached(&self, key: &str) -> Arc<Option<serde_json::Value>> {
        match self.try_setting_cached(key).await {
            Ok(value) => value,
            Err(error) => {
                tracing::warn!(key, error_code = error.code, "settings read unavailable");
                Arc::new(None)
            }
        }
    }
}
