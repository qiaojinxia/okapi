//! 网关选路拓扑与模型目录的无锁原子快照句柄（Phase 4，对标 `PriceBookHandle`）：
//! - 热路径通过 `ArcSwapOption` 无锁 O(1) 读取，零 PG 连接、零加密开销；选路只读这两份快照，
//!   前面不再叠进程缓存——「改了多久生效」只看这里；
//! - 改了路由数据的写入方失效（`mark_dirty`，代际 +1，见 [`RoutingSnapshotHandle::generation`]），
//!   单飞互斥锁把并发请求合并为 **1 次全量重载**；
//! - TTL 只兜底没通知到的改动（手工改库、时间到了才变的条件）：过了六成后台单飞提前刷新，到了 TTL
//!   还没刷新上就在请求里同步重载——交给请求的快照绝不比 TTL 更旧。

use arc_swap::ArcSwapOption;
use chrono::Utc;
use okapi_store::ChannelCandidate;
use okapi_store::channels::ResolvedModel;
use okapi_store::error::StoreError;
use okapi_store::routing_snapshot::{
    ModelCatalogSnapshot, RoutingSnapshot, load_model_catalog_snapshot, load_routing_snapshot,
};
use sqlx::PgPool;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

/// 没通知到的改动最多旧这么久（控制台写入与 key_health 变更均主动推失效，TTL 只兜底手工改库与代理冷却到期）。
/// 30s TTL（18s 后台单飞预刷）较原先 5s 将空闲态后台 PG 拓扑重载频次降低 6 倍。
const DEFAULT_SNAPSHOT_TTL: Duration = Duration::from_secs(30);
const DEFAULT_MODEL_CATALOG_TTL: Duration = DEFAULT_SNAPSHOT_TTL;
/// 加载失败后的退避上限：与 30s TTL 解耦，防止单次瞬时 PG 抖动把整站锁在失败退避里 30 秒。
const MAX_FAILURE_BACKOFF: Duration = Duration::from_secs(1);

fn failure_backoff(ttl: Duration) -> Duration {
    ttl.min(MAX_FAILURE_BACKOFF)
}

/// 保证后台 SWR 刷新任务即使 panic 也会清除 `swr_inflight`，防止后续永久失去后台预刷能力。
struct SwrInflightGuard(Arc<AtomicBool>);

impl Drop for SwrInflightGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}
/// 快照的 TTL 是硬上限：控制台的写入、key 进出轮转（`key_health`）都会通知失效，TTL 兜的是没通知到的
/// （手工改库、出口代理冷却到期这类时间条件）。旧过 TTL 还照样交出去的话，空闲很久后的第一个请求拿到的
/// 是很久以前的拓扑：已恢复的唯一账号被当成不存在（整站 503），已封禁、额度耗尽的 key 继续接流量。
/// 持续有流量时提前在后台刷新，热路径基本碰不到同步重载。
fn revalidate_after(ttl: Duration) -> Duration {
    ttl * 3 / 5
}

/// 非 `fresh`、未标脏且已有快照时，这份快照怎么用。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Freshness {
    /// 还新：直接用。
    Serve,
    /// 过了 TTL 的六成：先用，后台单飞刷新。
    ServeAndRevalidate,
    /// 到了 TTL：在请求里同步重载。
    Reload,
}

fn freshness(age: Duration, ttl: Duration) -> Freshness {
    if age < revalidate_after(ttl) {
        Freshness::Serve
    } else if age < ttl {
        Freshness::ServeAndRevalidate
    } else {
        Freshness::Reload
    }
}

/// 快照给出空候选、且已旧过这个时长时，先同步重载确认一次：空结果就是这次请求直接 503。
/// 刚加载的快照不重复确认，所以确认频率最多每个时长一次；与 30s TTL 解耦，上限 1s，
/// 避免唯一 key 或出口代理冷却到期后整站多卡 5 秒 503。
const MAX_EMPTY_RECHECK_AGE: Duration = Duration::from_secs(1);

fn empty_recheck_age(ttl: Duration) -> Duration {
    (ttl / 5).min(MAX_EMPTY_RECHECK_AGE)
}

/// 最近一次全量加载：排队等锁的请求据此沿用别人刚做完的加载，加载刚失败时据此退避。
struct RefreshAttempt {
    started: Instant,
    finished: Instant,
    error: Option<String>,
}

fn recent_failure(what: &str, error: &str, finished: Instant) -> StoreError {
    StoreError::Sqlx(sqlx::Error::Protocol(format!(
        "{what} reload failed {}ms ago and is backing off: {error}",
        finished.elapsed().as_millis()
    )))
}

/// 模型目录查不到请求的模型、而目录已旧过这个时长时，先重载确认：新加的模型 / 别名不必等 TTL 或别的
/// 副本的失效广播（改快照前未缓存过的名字是直接查库的）。刚加载的目录不重复确认，所以每个进程每秒
/// 最多因此重载一次，乱填模型名的请求放大不了 PG 负载。
const CATALOG_MISS_RECHECK_AGE: Duration = Duration::from_secs(1);
/// 模型目录加载失败后，这段时间内请求不再各自重试。
const CATALOG_FAILURE_BACKOFF: Duration = Duration::from_secs(1);

#[cfg(test)]
type TestCatalogLoader = Arc<
    dyn Fn() -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<ModelCatalogSnapshot, StoreError>> + Send>,
        > + Send
        + Sync,
>;

#[cfg(test)]
type TestLoader = Arc<
    dyn Fn() -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<RoutingSnapshot, StoreError>> + Send>,
        > + Send
        + Sync,
>;

/// 无锁快照句柄共用骨架：封装 `ArcSwapOption<T>`、`(desired_gen, applied_gen)` 单调代际栅栏、
/// 单飞刷新锁与后台 SWR 占槽守卫，消除 `RoutingSnapshotHandle` 与 `ModelCatalogHandle` 重复状态机。
struct SnapshotCore<T> {
    snapshot: ArcSwapOption<T>,
    desired_gen: AtomicU64,
    applied_gen: AtomicU64,
    swr_inflight: Arc<AtomicBool>,
    refresh_lock: tokio::sync::Mutex<()>,
    ttl: Duration,
}

impl<T> SnapshotCore<T> {
    fn new(ttl: Duration) -> Self {
        Self {
            snapshot: ArcSwapOption::empty(),
            desired_gen: AtomicU64::new(0),
            applied_gen: AtomicU64::new(0),
            swr_inflight: Arc::new(AtomicBool::new(false)),
            refresh_lock: tokio::sync::Mutex::new(()),
            ttl,
        }
    }

    fn mark_dirty(&self) {
        self.desired_gen.fetch_add(1, Ordering::Release);
    }

    fn is_dirty(&self) -> bool {
        self.applied_gen.load(Ordering::Acquire) < self.desired_gen.load(Ordering::Acquire)
    }

    fn generation(&self) -> u64 {
        self.desired_gen.load(Ordering::Acquire)
    }

    fn current(&self) -> Option<Arc<T>> {
        self.snapshot.load_full()
    }

    fn store_for_gen(&self, snapshot: Arc<T>, target_gen: u64) {
        self.snapshot.store(Some(snapshot));
        self.applied_gen.fetch_max(target_gen, Ordering::Release);
    }

    fn store(&self, snapshot: Arc<T>) {
        let target = self.desired_gen.load(Ordering::Acquire);
        self.store_for_gen(snapshot, target);
    }

    fn try_claim_swr(&self) -> Option<(SwrInflightGuard, tokio::runtime::Handle)> {
        if self
            .swr_inflight
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return None;
        }
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            self.swr_inflight.store(false, Ordering::Release);
            return None;
        };
        Some((SwrInflightGuard(Arc::clone(&self.swr_inflight)), handle))
    }
}

pub struct RoutingSnapshotHandle {
    core: SnapshotCore<RoutingSnapshot>,
    last_attempt: Mutex<Option<RefreshAttempt>>,
    /// 全量加载次数（含失败），测试与排查用。
    loads: AtomicU64,
    #[cfg(test)]
    test_loader: Mutex<Option<TestLoader>>,
}

impl Default for RoutingSnapshotHandle {
    fn default() -> Self {
        Self::with_ttl(DEFAULT_SNAPSHOT_TTL)
    }
}

impl RoutingSnapshotHandle {
    #[must_use]
    pub fn with_ttl(ttl: Duration) -> Self {
        Self {
            core: SnapshotCore::new(ttl),
            last_attempt: Mutex::new(None),
            loads: AtomicU64::new(0),
            #[cfg(test)]
            test_loader: Mutex::new(None),
        }
    }

    /// 标记当前快照过期：递增期望代际并保留现有快照引用，下一次读取将单飞原子替换为最新拓扑。
    pub fn mark_dirty(&self) {
        self.core.mark_dirty();
    }

    #[must_use]
    pub fn is_dirty(&self) -> bool {
        self.core.is_dirty()
    }

    /// 快照的版本号：收到过多少次失效（期望代际）。只增不减；跨副本的失效到没到，看它涨没涨。
    #[must_use]
    pub fn generation(&self) -> u64 {
        self.core.generation()
    }

    /// 无锁获取当前内存快照（若有）。
    #[must_use]
    pub fn current(&self) -> Option<Arc<RoutingSnapshot>> {
        self.core.current()
    }

    /// 供测试或预热直接原子注入一份已构建快照。
    pub fn store(&self, snapshot: Arc<RoutingSnapshot>) {
        self.core.store(snapshot);
    }

    /// 热路径候选查询：
    /// 1. 常规请求、未标脏且快照没过 TTL：无锁 O(1) 命中内存倒排表，过了六成时顺带后台单飞刷新；
    /// 2. 到了 TTL：在请求里同步重载，重载失败（PG 不可用）才退回旧快照接着选路；
    /// 3. 旧快照给出空候选时先同步重载确认一次（见 `empty_recheck_age`）；
    /// 4. 首次冷启、已标脏或显式 `fresh`：进单飞锁做 **1 次全量拓扑加载**，原子替换后返回。
    pub async fn candidates(
        self: &Arc<Self>,
        pg: &PgPool,
        master_key: Option<&str>,
        model: &str,
        pool_chain: &[&str],
        fresh: bool,
    ) -> Result<Vec<ChannelCandidate>, StoreError> {
        let arrived = Instant::now();
        if !fresh && let Some(snap) = self.current() {
            if !self.is_dirty() {
                let age = snap.age();
                let force = match freshness(age, self.core.ttl) {
                    Freshness::Reload => false,
                    serve => {
                        if serve == Freshness::ServeAndRevalidate {
                            self.spawn_refresh(pg.clone(), master_key.map(str::to_owned));
                        }
                        let found = snap.candidates_for_model(model, pool_chain, Utc::now());
                        if !found.is_empty() || age < empty_recheck_age(self.core.ttl) {
                            return Ok(found);
                        }
                        // 空候选：哪怕没过 TTL 也要拿新拓扑确认
                        true
                    }
                };
                // PG 不可用时宁可按旧快照选路，也别让整站报错（加载失败已在 `refresh_singleflight` 里记过）
                let current = match self
                    .refresh_singleflight(pg, master_key, arrived, force)
                    .await
                {
                    Ok(reloaded) => reloaded,
                    Err(_) => snap,
                };
                return Ok(current.candidates_for_model(model, pool_chain, Utc::now()));
            }
            // 快照已标脏但内存仍有最近一次有效拓扑：尝试单飞重载，PG 瞬态故障时退回旧快照避免整站 503。
            let current = match self
                .refresh_singleflight(pg, master_key, arrived, false)
                .await
            {
                Ok(reloaded) => reloaded,
                Err(_) => snap,
            };
            return Ok(current.candidates_for_model(model, pool_chain, Utc::now()));
        }
        let snap = self
            .refresh_singleflight(pg, master_key, arrived, fresh)
            .await?;
        Ok(snap.candidates_for_model(model, pool_chain, Utc::now()))
    }

    /// 池列表里第一个登记了该型号的池（见 `RoutingSnapshot::first_pool_serving`）。有可用快照就直接查，
    /// 冷启或已标脏时先单飞加载一次；加载失败退回旧快照，连旧快照都没有时返回 None（调用方按列表首个处理）。
    pub async fn first_pool_serving(
        self: &Arc<Self>,
        pg: &PgPool,
        master_key: Option<&str>,
        model: &str,
        pools: &[&str],
    ) -> Option<String> {
        let snap = match self.current() {
            Some(snap) if !self.is_dirty() => snap,
            current => match self
                .refresh_singleflight(pg, master_key, Instant::now(), false)
                .await
            {
                Ok(reloaded) => reloaded,
                Err(_) => current?,
            },
        };
        snap.first_pool_serving(model, pools).map(str::to_owned)
    }

    /// `arrived` 是调用方开始等快照的时刻：在它之后才开始的加载，结果对调用方就算够新。
    async fn refresh_singleflight(
        &self,
        pg: &PgPool,
        master_key: Option<&str>,
        arrived: Instant,
        force: bool,
    ) -> Result<Arc<RoutingSnapshot>, StoreError> {
        let _guard = self.core.refresh_lock.lock().await;
        if let Some(settled) = self.settled_since(arrived) {
            return settled;
        }
        let target_gen = self.core.generation();
        if !force
            && !self.is_dirty()
            && let Some(snap) = self.current()
            && snap.age() < revalidate_after(self.core.ttl)
        {
            return Ok(snap);
        }
        // 在查询 PG 前拍下 target_gen；仅当新快照真正写入 ArcSwap 后才推进 applied_gen：
        // - 查询期间并发请求仍看到 is_dirty()==true，不会读到旧快照里已停用的渠道；
        // - 查询期间若再次 mark_dirty()（desired_gen > target_gen），applied_gen < desired_gen 保持为真，绝不丢失效。
        let started = Instant::now();
        self.loads.fetch_add(1, Ordering::Relaxed);
        let loaded = self.load(pg, master_key).await;
        self.record_attempt(started, loaded.as_ref().err());
        let snap = Arc::new(loaded.inspect_err(|error| {
            tracing::warn!(%error, "routing snapshot reload failed");
        })?);
        self.core.store_for_gen(Arc::clone(&snap), target_gen);
        Ok(snap)
    }

    /// 拿到锁时先看最近一次加载：
    /// - 它在调用方到达之后才开始：直接沿用它的结果（成功就用它装好的快照，失败就报同一个错）。
    ///   一串同时到达的 `fresh` 请求（Codex WebSocket 每一轮都是）因此合用一次全量加载，
    ///   而不是在锁上排队各做一遍；
    /// - 它刚失败（一个 TTL 内）：直接报错退避，别让排队的请求一个接一个等 PG 连接超时。
    fn settled_since(&self, arrived: Instant) -> Option<Result<Arc<RoutingSnapshot>, StoreError>> {
        let last = self
            .last_attempt
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let attempt = last.as_ref()?;
        match &attempt.error {
            None if attempt.started >= arrived => self.current().map(Ok),
            Some(error)
                if attempt.started >= arrived
                    || attempt.finished.elapsed() < failure_backoff(self.core.ttl) =>
            {
                Some(Err(recent_failure(
                    "routing snapshot",
                    error,
                    attempt.finished,
                )))
            }
            _ => None,
        }
    }

    fn record_attempt(&self, started: Instant, error: Option<&StoreError>) {
        let attempt = RefreshAttempt {
            started,
            finished: Instant::now(),
            error: error.map(ToString::to_string),
        };
        *self
            .last_attempt
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = Some(attempt);
    }

    async fn load(
        &self,
        pg: &PgPool,
        master_key: Option<&str>,
    ) -> Result<RoutingSnapshot, StoreError> {
        #[cfg(test)]
        {
            let loader = self
                .test_loader
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .clone();
            if let Some(loader) = loader {
                return loader().await;
            }
        }
        load_routing_snapshot(pg, master_key).await
    }

    /// 后台定时刷新（[`crate::sync::spawn_snapshot_refresher`] 每秒调一次）：快照还没有、已标脏或过了 TTL 的六成
    /// 就单飞重载，让请求总落在「直接用」分支。低流量时（线上约一分钟一个请求）每个请求来时快照都已过 TTL，
    /// 不提前刷新的话几乎每个请求都要在请求里同步全量加载一次。
    pub async fn refresh_ahead(self: &Arc<Self>, pg: &PgPool, master_key: Option<&str>) {
        let due = self.is_dirty()
            || self
                .current()
                .is_none_or(|snap| snap.age() >= revalidate_after(self.core.ttl));
        if due {
            // 失败已在 `refresh_singleflight` 里记过；请求照常按旧快照或同步加载兜底
            let _ = self
                .refresh_singleflight(pg, master_key, Instant::now(), false)
                .await;
        }
    }

    /// 非阻塞后台预热（失效广播后调用）：若快照缺失、已标脏或超期则后台单飞重载，
    /// 让首个到达的数据面请求直接命中无锁内存快照。
    pub fn warm_background(self: &Arc<Self>, pg: PgPool, master_key: Option<String>) {
        if !self.is_dirty()
            && self
                .current()
                .is_some_and(|snap| snap.age() < self.core.ttl)
        {
            return;
        }
        self.spawn_refresh(pg, master_key);
    }

    fn spawn_refresh(self: &Arc<Self>, pg: PgPool, master_key: Option<String>) {
        let arrived = Instant::now();
        let Some((guard, handle)) = self.core.try_claim_swr() else {
            return;
        };
        let this = Arc::clone(self);
        handle.spawn(async move {
            let _guard = guard;
            let result = this
                .refresh_singleflight(&pg, master_key.as_deref(), arrived, false)
                .await;
            if let Err(error) = result {
                tracing::debug!(%error, "routing snapshot background refresh failed");
            }
        });
    }
}

/// 活跃模型目录与别名的无锁原子快照句柄（Wave 2）：
/// - 采用与 [`RoutingSnapshotHandle`] 相同的 `(desired_gen, applied_gen)` 单调代际栅栏与单飞刷新；
/// - `CacheInvalidation::Models` 失效瞬间将数百个并发模型的 PG 击穿折叠为 **1 次轻量目录重载**。
pub struct ModelCatalogHandle {
    core: SnapshotCore<ModelCatalogSnapshot>,
    last_failure: Mutex<Option<(Instant, String)>>,
    /// 目录加载次数（含失败），测试与排查用。
    loads: AtomicU64,
    #[cfg(test)]
    test_loader: Mutex<Option<TestCatalogLoader>>,
}

impl Default for ModelCatalogHandle {
    fn default() -> Self {
        Self::with_ttl(DEFAULT_MODEL_CATALOG_TTL)
    }
}

impl ModelCatalogHandle {
    #[must_use]
    pub fn with_ttl(ttl: Duration) -> Self {
        Self {
            core: SnapshotCore::new(ttl),
            last_failure: Mutex::new(None),
            loads: AtomicU64::new(0),
            #[cfg(test)]
            test_loader: Mutex::new(None),
        }
    }

    pub fn mark_dirty(&self) {
        self.core.mark_dirty();
    }

    #[must_use]
    pub fn is_dirty(&self) -> bool {
        self.core.is_dirty()
    }

    /// 目录的版本号：收到过多少次失效（期望代际），同 [`RoutingSnapshotHandle::generation`]。
    #[must_use]
    pub fn generation(&self) -> u64 {
        self.core.generation()
    }

    #[must_use]
    pub fn current(&self) -> Option<Arc<ModelCatalogSnapshot>> {
        self.core.current()
    }

    pub fn store(&self, snapshot: Arc<ModelCatalogSnapshot>) {
        self.core.store(snapshot);
    }

    /// 与路由快照同一套陈旧度规则（`freshness`）：过了 TTL 的六成后台刷新，到了 TTL 在请求里同步重载
    /// （失败才退回旧目录）；另外查不到时按 `CATALOG_MISS_RECHECK_AGE` 先重载确认。
    pub async fn resolve(
        self: &Arc<Self>,
        pg: &PgPool,
        requested: &str,
    ) -> Result<Option<ResolvedModel>, StoreError> {
        let arrived = Instant::now();
        if !self.is_dirty()
            && let Some(snap) = self.current()
        {
            let age = snap.age();
            let force = match freshness(age, self.core.ttl) {
                Freshness::Reload => false,
                serve => {
                    if serve == Freshness::ServeAndRevalidate {
                        self.spawn_refresh(pg.clone());
                    }
                    let found = snap.resolve(requested);
                    if found.is_some() || age < CATALOG_MISS_RECHECK_AGE {
                        return Ok(found);
                    }
                    true
                }
            };
            let current = self
                .refresh_singleflight(pg, arrived, force)
                .await
                .unwrap_or(snap);
            return Ok(current.resolve(requested));
        }
        let snap = match self.refresh_singleflight(pg, arrived, false).await {
            Ok(snap) => snap,
            Err(err) => {
                if let Some(stale) = self.current() {
                    tracing::warn!(
                        error = %err,
                        "模型目录脏刷新失败，已降级沿用旧快照"
                    );
                    stale
                } else {
                    return Err(err);
                }
            }
        };
        Ok(snap.resolve(requested))
    }

    /// 后台定时刷新，同 [`RoutingSnapshotHandle::refresh_ahead`]。
    pub async fn refresh_ahead(self: &Arc<Self>, pg: &PgPool) {
        let due = self.is_dirty()
            || self
                .current()
                .is_none_or(|snap| snap.age() >= revalidate_after(self.core.ttl));
        if due {
            let _ = self.refresh_singleflight(pg, Instant::now(), false).await;
        }
    }

    pub fn warm_background(self: &Arc<Self>, pg: PgPool) {
        if !self.is_dirty()
            && self
                .current()
                .is_some_and(|snap| snap.age() < self.core.ttl)
        {
            return;
        }
        self.spawn_refresh(pg);
    }

    /// `arrived` 之后才装好的目录（排队期间别人刚重载过）直接沿用，不再各自重载一遍。
    async fn refresh_singleflight(
        &self,
        pg: &PgPool,
        arrived: Instant,
        force: bool,
    ) -> Result<Arc<ModelCatalogSnapshot>, StoreError> {
        let _guard = self.core.refresh_lock.lock().await;
        let target_gen = self.core.generation();
        if !self.is_dirty()
            && let Some(snap) = self.current()
            && (snap.age() < arrived.elapsed()
                || (!force && snap.age() < revalidate_after(self.core.ttl)))
        {
            return Ok(snap);
        }
        if let Some((failed_at, error)) = self
            .last_failure
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .as_ref()
            && failed_at.elapsed() < CATALOG_FAILURE_BACKOFF
        {
            return Err(recent_failure("model catalog", error, *failed_at));
        }
        self.loads.fetch_add(1, Ordering::Relaxed);
        let loaded = self.load(pg).await;
        *self
            .last_failure
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = loaded
            .as_ref()
            .err()
            .map(|error| (Instant::now(), error.to_string()));
        let snap = Arc::new(loaded.inspect_err(|error| {
            tracing::warn!(%error, "model catalog reload failed");
        })?);
        self.core.store_for_gen(Arc::clone(&snap), target_gen);
        Ok(snap)
    }

    async fn load(&self, pg: &PgPool) -> Result<ModelCatalogSnapshot, StoreError> {
        #[cfg(test)]
        {
            let loader = self
                .test_loader
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .clone();
            if let Some(loader) = loader {
                return loader().await;
            }
        }
        load_model_catalog_snapshot(pg).await
    }

    fn spawn_refresh(self: &Arc<Self>, pg: PgPool) {
        let arrived = Instant::now();
        let Some((guard, handle)) = self.core.try_claim_swr() else {
            return;
        };
        let this = Arc::clone(self);
        handle.spawn(async move {
            let _guard = guard;
            let result = this.refresh_singleflight(&pg, arrived, false).await;
            if let Err(error) = result {
                tracing::debug!(%error, "model catalog snapshot background refresh failed");
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_candidate(channel_id: i64, key_id: i64, priority: i32) -> ChannelCandidate {
        ChannelCandidate {
            channel_id,
            channel_key_id: key_id,
            config: Arc::new(okapi_store::ChannelStaticConfig {
                channel_name: format!("ch-{channel_id}"),
                provider: "openai".to_owned(),
                api_base: None,
                model_mapping: json!({}),
                strip_request_fields: Vec::new(),
                allowed_clients: Vec::new(),
                inject_request_fields: serde_json::Map::new(),
                request_overrides: serde_json::Value::Null,
                status_code_mapping: serde_json::Value::Null,
                advanced_routes: serde_json::Value::Null,
                tool_loss_policy: None,
                api_version: None,
                aws_region: None,
                oauth_token_url: None,
                extensions: serde_json::Value::Null,
                extra_headers: Vec::new(),
                capabilities: json!({}),
                pool_role: "primary".to_owned(),
                pool_tags: Vec::new(),
                pool_model_filter: None,
            }),
            credential: "sk-test".to_owned(),
            priority,
            weight: 1,
            trust_upstream_usage: false,
            max_concurrency: None,
            rpm_limit: None,
            daily_spend_cap_micro: None,
            thinking_to_content: false,
            bill_by_response_model: false,
            responses_native: true,
            proxy_url: None,
            egress_proxy_id: None,
            egress_max_concurrency: None,
            egress_rotation: None,
            cost_milli: 1000,
            same_key_retries: 1,
            first_output_timeout_secs: 30,
            pool_rank: 0,
            count_in_flight: false,
            warm_affinity: false,
        }
    }

    #[tokio::test]
    async fn warm_snapshot_serves_candidates_lock_free_without_touching_pg() {
        // 故意给一个不连任何 PG 的 lazy pool：证明热路径完全零 SQL 往返
        let pg = sqlx::PgPool::connect_lazy("postgres://127.0.0.1:1/never_connected").unwrap();
        let handle = Arc::new(RoutingSnapshotHandle::with_ttl(Duration::from_secs(60)));
        handle.store(Arc::new(RoutingSnapshot::from_entries(vec![
            (
                "default".to_owned(),
                vec!["gpt-5".to_owned(), "claude-4".to_owned()],
                None,
                sample_candidate(1, 101, 10),
            ),
            (
                "backup".to_owned(),
                vec!["gpt-5".to_owned()],
                None,
                sample_candidate(2, 202, 5),
            ),
        ])));

        let got = handle
            .candidates(&pg, None, "gpt-5", &["default", "backup"], false)
            .await
            .expect("must hit in-memory snapshot without PG");
        assert_eq!(got.len(), 2);
        assert_eq!((got[0].channel_key_id, got[0].pool_rank), (101, 0));
        assert_eq!((got[1].channel_key_id, got[1].pool_rank), (202, 1));

        let claude = handle
            .candidates(&pg, None, "claude-4", &["default"], false)
            .await
            .expect("second model hits same snapshot");
        assert_eq!(claude.len(), 1);
        assert_eq!(claude[0].channel_key_id, 101);

        // mark_dirty 保留旧快照引用，同时推进 desired_gen 供下一次单飞刷新
        handle.mark_dirty();
        assert!(handle.is_dirty());
        assert!(handle.current().is_some());

        // 连续多次失效后，注入新快照才会把 applied_gen 追平并清除脏状态
        handle.mark_dirty();
        assert!(handle.is_dirty());
        handle.store(Arc::new(RoutingSnapshot::from_entries(Vec::new())));
        assert!(!handle.is_dirty());
    }

    fn snapshot_serving(models: &[&str], key_id: i64) -> RoutingSnapshot {
        RoutingSnapshot::from_entries(vec![(
            "default".to_owned(),
            models.iter().map(|m| (*m).to_owned()).collect(),
            None,
            sample_candidate(1, key_id, 10),
        )])
    }

    /// 替换全量加载：成功时给出 key 999 同时服务 gpt-5 与 claude-4 的新拓扑，失败时报错；先等 `delay`。
    fn install_loader(handle: &RoutingSnapshotHandle, fail: bool, delay: Duration) {
        let loader: TestLoader = Arc::new(move || {
            Box::pin(async move {
                tokio::time::sleep(delay).await;
                if fail {
                    Err(StoreError::InvalidData("test_reload_failed"))
                } else {
                    Ok(snapshot_serving(&["gpt-5", "claude-4"], 999))
                }
            })
        });
        *handle.test_loader.lock().unwrap() = Some(loader);
    }

    async fn key_ids(
        handle: &Arc<RoutingSnapshotHandle>,
        model: &str,
        fresh: bool,
    ) -> Result<Vec<i64>, StoreError> {
        let pg = sqlx::PgPool::connect_lazy("postgres://127.0.0.1:1/never_connected").unwrap();
        let found = handle
            .candidates(&pg, None, model, &["default"], fresh)
            .await?;
        Ok(found.iter().map(|c| c.channel_key_id).collect())
    }

    fn loads(handle: &RoutingSnapshotHandle) -> u64 {
        handle.loads.load(Ordering::Relaxed)
    }

    #[test]
    fn freshness_bounds_how_stale_a_served_snapshot_can_be() {
        let ttl = Duration::from_secs(5);
        assert_eq!(freshness(Duration::ZERO, ttl), Freshness::Serve);
        assert_eq!(
            freshness(Duration::from_millis(2_999), ttl),
            Freshness::Serve
        );
        assert_eq!(
            freshness(Duration::from_secs(3), ttl),
            Freshness::ServeAndRevalidate
        );
        assert_eq!(
            freshness(Duration::from_millis(4_999), ttl),
            Freshness::ServeAndRevalidate
        );
        assert_eq!(freshness(ttl, ttl), Freshness::Reload);
        assert_eq!(freshness(Duration::from_hours(3), ttl), Freshness::Reload);
    }

    #[tokio::test]
    async fn snapshot_past_the_stale_bound_is_reloaded_inside_the_request() {
        let handle = Arc::new(RoutingSnapshotHandle::with_ttl(Duration::from_millis(200)));
        install_loader(&handle, false, Duration::ZERO);
        handle.store(Arc::new(snapshot_serving(&["gpt-5"], 101)));
        assert_eq!(key_ids(&handle, "gpt-5", false).await.unwrap(), vec![101]);
        assert_eq!(
            loads(&handle),
            0,
            "a snapshot within its TTL is served without loading"
        );

        // 到了 TTL（线上是空闲几小时后的第一个请求）：请求自己重载，不再把旧拓扑交出去
        tokio::time::sleep(Duration::from_millis(250)).await;
        assert_eq!(key_ids(&handle, "gpt-5", false).await.unwrap(), vec![999]);
        assert_eq!(loads(&handle), 1);
    }

    /// 后台定时刷新：快照还新时什么都不做；过了 TTL 的六成就重载，请求再来时直接用新快照、不用在请求里加载。
    #[tokio::test]
    async fn refresh_ahead_reloads_an_aging_snapshot_so_requests_never_load() {
        let handle = Arc::new(RoutingSnapshotHandle::with_ttl(Duration::from_millis(500)));
        install_loader(&handle, false, Duration::ZERO);
        let pg = sqlx::PgPool::connect_lazy("postgres://127.0.0.1:1/never_connected").unwrap();

        handle.refresh_ahead(&pg, None).await;
        assert_eq!(loads(&handle), 1, "no snapshot yet: load one");
        handle.refresh_ahead(&pg, None).await;
        assert_eq!(loads(&handle), 1, "a fresh snapshot is left alone");

        tokio::time::sleep(Duration::from_millis(320)).await; // 过了 TTL 的六成，还没到 TTL
        handle.refresh_ahead(&pg, None).await;
        assert_eq!(
            loads(&handle),
            2,
            "an aging snapshot is reloaded in the background"
        );

        tokio::time::sleep(Duration::from_millis(250)).await; // 离上次加载不到 TTL
        assert_eq!(key_ids(&handle, "gpt-5", false).await.unwrap(), vec![999]);
        assert_eq!(loads(&handle), 2, "the request is served without loading");
    }

    #[tokio::test]
    async fn snapshot_within_the_bound_is_served_while_revalidating_in_background() {
        let handle = Arc::new(RoutingSnapshotHandle::with_ttl(Duration::from_millis(
            1_000,
        )));
        install_loader(&handle, false, Duration::ZERO);
        handle.store(Arc::new(snapshot_serving(&["gpt-5"], 101)));
        tokio::time::sleep(Duration::from_millis(700)).await;

        assert_eq!(key_ids(&handle, "gpt-5", false).await.unwrap(), vec![101]);
        for _ in 0..100 {
            if loads(&handle) == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(
            loads(&handle),
            1,
            "the stale hit kicks off one background reload"
        );
        assert_eq!(key_ids(&handle, "gpt-5", false).await.unwrap(), vec![999]);
    }

    #[tokio::test]
    async fn empty_candidates_from_an_aging_snapshot_are_confirmed_by_a_reload() {
        let handle = Arc::new(RoutingSnapshotHandle::with_ttl(Duration::from_millis(500)));
        install_loader(&handle, false, Duration::ZERO);
        handle.store(Arc::new(snapshot_serving(&["gpt-5"], 101)));
        assert_eq!(
            key_ids(&handle, "claude-4", false).await.unwrap(),
            Vec::<i64>::new()
        );
        assert_eq!(
            loads(&handle),
            0,
            "a just-loaded snapshot is trusted to be empty"
        );

        // 快照已有些旧、又说一个候选都没有：先重载确认（线上就是刚恢复的唯一账号），别直接 503
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(
            key_ids(&handle, "claude-4", false).await.unwrap(),
            vec![999]
        );
        assert_eq!(loads(&handle), 1);
        assert_eq!(key_ids(&handle, "gpt-5", false).await.unwrap(), vec![999]);
        assert_eq!(
            loads(&handle),
            1,
            "non-empty answers never trigger the recheck"
        );
    }

    #[tokio::test]
    async fn concurrent_fresh_requests_share_reloads_instead_of_one_each() {
        let handle = Arc::new(RoutingSnapshotHandle::with_ttl(Duration::from_secs(5)));
        install_loader(&handle, false, Duration::from_millis(50));
        handle.store(Arc::new(snapshot_serving(&["gpt-5"], 101)));

        let tasks: Vec<_> = (0..8)
            .map(|_| {
                let handle = Arc::clone(&handle);
                tokio::spawn(async move { key_ids(&handle, "gpt-5", true).await })
            })
            .collect();
        for task in tasks {
            assert_eq!(task.await.unwrap().unwrap(), vec![999]);
        }
        // 第一个请求的加载在其余请求到达前就开始了，其余 7 个合用紧接着的那一次
        assert!(
            loads(&handle) <= 2,
            "8 fresh requests ran {} full loads",
            loads(&handle)
        );
    }

    #[tokio::test]
    async fn failed_reload_routes_on_the_last_snapshot_and_backs_off() {
        let handle = Arc::new(RoutingSnapshotHandle::with_ttl(Duration::from_millis(300)));
        install_loader(&handle, true, Duration::ZERO);
        handle.store(Arc::new(snapshot_serving(&["gpt-5"], 101)));
        tokio::time::sleep(Duration::from_millis(650)).await;

        // PG 不可用：普通请求按旧快照选路，不让整站报错
        assert_eq!(key_ids(&handle, "gpt-5", false).await.unwrap(), vec![101]);
        assert_eq!(loads(&handle), 1);
        // 刚失败的一个 TTL 内不再重试：fresh 请求直接拿到错误，而不是再排队等一次超时
        assert!(key_ids(&handle, "gpt-5", true).await.is_err());
        assert_eq!(loads(&handle), 1);
        tokio::time::sleep(Duration::from_millis(350)).await;
        assert!(key_ids(&handle, "gpt-5", true).await.is_err());
        assert_eq!(
            loads(&handle),
            2,
            "after the backoff the next request tries again"
        );
    }

    #[tokio::test]
    async fn dirty_snapshot_falls_back_on_transient_error_and_caps_failure_backoff() {
        let handle = Arc::new(RoutingSnapshotHandle::with_ttl(Duration::from_secs(30)));
        install_loader(&handle, true, Duration::ZERO);
        handle.store(Arc::new(snapshot_serving(&["gpt-5"], 101)));
        handle.mark_dirty();

        // 已标脏但 PG 短暂故障：非 fresh 请求退回旧快照，不引发整站 503。
        assert_eq!(key_ids(&handle, "gpt-5", false).await.unwrap(), vec![101]);
        assert_eq!(loads(&handle), 1);

        // 失败退避上限固定为 1s（而非 30s TTL）：1s 后恢复正常即可立即重载。
        assert_eq!(
            failure_backoff(Duration::from_secs(30)),
            MAX_FAILURE_BACKOFF
        );
        install_loader(&handle, false, Duration::ZERO);
        tokio::time::sleep(MAX_FAILURE_BACKOFF + Duration::from_millis(50)).await;
        assert_eq!(key_ids(&handle, "gpt-5", false).await.unwrap(), vec![999]);
        assert_eq!(loads(&handle), 2);
    }

    #[test]
    fn swr_inflight_guard_clears_flag_on_drop() {
        let flag = Arc::new(AtomicBool::new(true));
        {
            let _guard = SwrInflightGuard(Arc::clone(&flag));
            assert!(flag.load(Ordering::Acquire));
        }
        assert!(!flag.load(Ordering::Acquire));
    }

    fn catalog_of(models: &[&str]) -> ModelCatalogSnapshot {
        ModelCatalogSnapshot::from_parts(
            models
                .iter()
                .map(|m| ResolvedModel {
                    canonical: (*m).to_owned(),
                    max_output: None,
                    fallback_models: Vec::new(),
                })
                .collect(),
            Vec::new(),
        )
    }

    /// 替换目录加载：成功时给出含 gpt-5 与 fresh-model 的新目录，失败时报错。
    fn install_catalog_loader(handle: &ModelCatalogHandle, fail: bool) {
        let loader: TestCatalogLoader = Arc::new(move || {
            Box::pin(async move {
                if fail {
                    Err(StoreError::InvalidData("test_catalog_reload_failed"))
                } else {
                    Ok(catalog_of(&["gpt-5", "fresh-model"]))
                }
            })
        });
        *handle.test_loader.lock().unwrap() = Some(loader);
    }

    async fn resolves(handle: &Arc<ModelCatalogHandle>, model: &str) -> Option<String> {
        let pg = sqlx::PgPool::connect_lazy("postgres://127.0.0.1:1/never_connected").unwrap();
        handle
            .resolve(&pg, model)
            .await
            .unwrap()
            .map(|resolved| resolved.canonical)
    }

    #[tokio::test]
    async fn catalog_miss_is_confirmed_by_a_reload_once_the_catalog_is_not_brand_new() {
        let handle = Arc::new(ModelCatalogHandle::with_ttl(Duration::from_secs(60)));
        install_catalog_loader(&handle, false);
        handle.store(Arc::new(catalog_of(&["gpt-5"])));
        assert_eq!(resolves(&handle, "fresh-model").await, None);
        assert_eq!(
            handle.loads.load(Ordering::Relaxed),
            0,
            "a brand-new catalog is trusted"
        );

        // 别的副本刚加的模型 / 别名：查不到时先重载确认，不必等 60 秒 TTL 或失效广播
        tokio::time::sleep(CATALOG_MISS_RECHECK_AGE + Duration::from_millis(100)).await;
        assert_eq!(
            resolves(&handle, "fresh-model").await.as_deref(),
            Some("fresh-model")
        );
        assert_eq!(handle.loads.load(Ordering::Relaxed), 1);
        assert_eq!(resolves(&handle, "gpt-5").await.as_deref(), Some("gpt-5"));
        assert_eq!(handle.loads.load(Ordering::Relaxed), 1, "hits never reload");
    }

    #[tokio::test]
    async fn catalog_past_its_ttl_is_reloaded_and_failures_back_off() {
        let handle = Arc::new(ModelCatalogHandle::with_ttl(Duration::from_millis(300)));
        install_catalog_loader(&handle, true);
        handle.store(Arc::new(catalog_of(&["gpt-5"])));
        tokio::time::sleep(Duration::from_millis(350)).await;

        // 到了 TTL 在请求里重载；PG 不可用时退回旧目录照常解析
        assert_eq!(resolves(&handle, "gpt-5").await.as_deref(), Some("gpt-5"));
        assert_eq!(handle.loads.load(Ordering::Relaxed), 1);
        // 刚失败：退避期内不再重试
        assert_eq!(resolves(&handle, "gpt-5").await.as_deref(), Some("gpt-5"));
        assert_eq!(handle.loads.load(Ordering::Relaxed), 1);

        install_catalog_loader(&handle, false);
        tokio::time::sleep(CATALOG_FAILURE_BACKOFF + Duration::from_millis(100)).await;
        assert_eq!(
            resolves(&handle, "fresh-model").await.as_deref(),
            Some("fresh-model")
        );
        assert_eq!(handle.loads.load(Ordering::Relaxed), 2);
    }

    #[tokio::test]
    async fn catalog_refresh_ahead_reloads_only_once_the_catalog_ages() {
        let handle = Arc::new(ModelCatalogHandle::with_ttl(Duration::from_millis(500)));
        install_catalog_loader(&handle, false);
        let pg = sqlx::PgPool::connect_lazy("postgres://127.0.0.1:1/never_connected").unwrap();
        handle.store(Arc::new(catalog_of(&["gpt-5"])));

        handle.refresh_ahead(&pg).await;
        assert_eq!(
            handle.loads.load(Ordering::Relaxed),
            0,
            "fresh catalog left alone"
        );
        tokio::time::sleep(Duration::from_millis(320)).await;
        handle.refresh_ahead(&pg).await;
        assert_eq!(handle.loads.load(Ordering::Relaxed), 1);
        assert_eq!(
            resolves(&handle, "fresh-model").await.as_deref(),
            Some("fresh-model")
        );
        assert_eq!(
            handle.loads.load(Ordering::Relaxed),
            1,
            "served from the refreshed catalog"
        );
    }

    #[tokio::test]
    async fn warm_model_catalog_resolves_lock_free_without_touching_pg() {
        let pg = sqlx::PgPool::connect_lazy("postgres://127.0.0.1:1/never_connected").unwrap();
        let handle = Arc::new(ModelCatalogHandle::with_ttl(Duration::from_secs(60)));
        handle.store(Arc::new(ModelCatalogSnapshot::from_parts(
            vec![ResolvedModel {
                canonical: "gpt-5".to_owned(),
                max_output: Some(16_384),
                fallback_models: vec!["gpt-4o".to_owned()],
            }],
            vec![("gpt-5-*".to_owned(), "gpt-5".to_owned())],
        )));

        let direct = handle
            .resolve(&pg, "gpt-5")
            .await
            .expect("must hit in-memory model catalog without PG")
            .expect("model exists");
        assert_eq!(direct.canonical, "gpt-5");
        assert_eq!(direct.max_output, Some(16_384));

        let aliased = handle
            .resolve(&pg, "gpt-5-mini")
            .await
            .expect("wildcard alias hits in-memory catalog")
            .expect("alias matches");
        assert_eq!(aliased.canonical, "gpt-5");

        assert!(handle.resolve(&pg, "missing").await.unwrap().is_none());

        handle.mark_dirty();
        assert!(handle.is_dirty());
        handle.store(Arc::new(ModelCatalogSnapshot::from_parts(
            Vec::new(),
            Vec::new(),
        )));
        assert!(!handle.is_dirty());
    }
}
