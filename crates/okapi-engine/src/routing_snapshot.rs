//! 网关选路拓扑的无锁原子快照句柄（Phase 4，对标 `PriceBookHandle`）：
//! - 热路径通过 `ArcSwapOption<RoutingSnapshot>` 无锁 O(1) 读取，零 PG 连接、零加密开销；
//! - 失效（`mark_dirty`）时由单飞互斥锁将数百个并发模型的缓存穿透合并为 **1 次全量快照重载**，
//!   彻底消除 `cand_cache.invalidate_all()` 引发的 PG 连接池雪崩；
//! - 常规 TTL 到期走 Stale-While-Revalidate（热路径秒回内存快照，后台单飞刷新）。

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
use std::time::Duration;

const DEFAULT_SNAPSHOT_TTL: Duration = Duration::from_secs(5);
const DEFAULT_MODEL_CATALOG_TTL: Duration = Duration::from_secs(60);

pub struct RoutingSnapshotHandle {
    snapshot: ArcSwapOption<RoutingSnapshot>,
    /// 单调期望代际与已生效代际：仅在 `snapshot.store` 完成后推进 `applied_gen`，
    /// 避免“先清脏标记再查 PG”期间并发请求读到已停用渠道的旧快照，同时保证加载途中新到的失效不会丢失。
    desired_gen: AtomicU64,
    applied_gen: AtomicU64,
    swr_inflight: AtomicBool,
    refresh_lock: tokio::sync::Mutex<()>,
    ttl: Duration,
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
            snapshot: ArcSwapOption::empty(),
            desired_gen: AtomicU64::new(0),
            applied_gen: AtomicU64::new(0),
            swr_inflight: AtomicBool::new(false),
            refresh_lock: tokio::sync::Mutex::new(()),
            ttl,
        }
    }

    /// 标记当前快照过期：递增期望代际并保留现有快照引用，下一次读取将单飞原子替换为最新拓扑。
    pub fn mark_dirty(&self) {
        self.desired_gen.fetch_add(1, Ordering::Release);
    }

    #[must_use]
    pub fn is_dirty(&self) -> bool {
        self.applied_gen.load(Ordering::Acquire) < self.desired_gen.load(Ordering::Acquire)
    }

    /// 无锁获取当前内存快照（若有）。
    #[must_use]
    pub fn current(&self) -> Option<Arc<RoutingSnapshot>> {
        self.snapshot.load_full()
    }

    /// 供测试或预热直接原子注入一份已构建快照。
    pub fn store(&self, snapshot: Arc<RoutingSnapshot>) {
        let target = self.desired_gen.load(Ordering::Acquire);
        self.snapshot.store(Some(snapshot));
        self.applied_gen.fetch_max(target, Ordering::Release);
    }

    /// 热路径候选查询：
    /// 1. 常规请求且快照未标脏：无锁 O(1) 命中内存倒排表；超过 TTL 时触发后台单飞 SWR 刷新；
    /// 2. 首次冷启、已标脏或显式 `fresh`：进入单飞锁只向 PG 发 **1 条全量拓扑 SQL**，原子替换后返回。
    pub async fn candidates(
        self: &Arc<Self>,
        pg: &PgPool,
        master_key: Option<&str>,
        model: &str,
        pool_chain: &[&str],
        fresh: bool,
    ) -> Result<Vec<ChannelCandidate>, StoreError> {
        if !fresh
            && !self.is_dirty()
            && let Some(snap) = self.current()
        {
            if snap.age() >= self.ttl {
                self.spawn_swr_refresh(pg.clone(), master_key.map(str::to_owned));
            }
            return Ok(snap.candidates_for_model(model, pool_chain, Utc::now()));
        }
        let snap = self.refresh_singleflight(pg, master_key, fresh).await?;
        Ok(snap.candidates_for_model(model, pool_chain, Utc::now()))
    }

    async fn refresh_singleflight(
        &self,
        pg: &PgPool,
        master_key: Option<&str>,
        force: bool,
    ) -> Result<Arc<RoutingSnapshot>, StoreError> {
        let _guard = self.refresh_lock.lock().await;
        let target_gen = self.desired_gen.load(Ordering::Acquire);
        if !force
            && self.applied_gen.load(Ordering::Acquire) >= target_gen
            && let Some(snap) = self.current()
            && snap.age() < self.ttl
        {
            return Ok(snap);
        }
        // 在查询 PG 前拍下 target_gen；仅当新快照真正写入 ArcSwap 后才推进 applied_gen：
        // - 查询期间并发请求仍看到 is_dirty()==true，不会读到旧快照里已停用的渠道；
        // - 查询期间若再次 mark_dirty()（desired_gen > target_gen），applied_gen < desired_gen 保持为真，绝不丢失效。
        let loaded = load_routing_snapshot(pg, master_key).await?;
        let snap = Arc::new(loaded);
        self.snapshot.store(Some(Arc::clone(&snap)));
        self.applied_gen.fetch_max(target_gen, Ordering::Release);
        Ok(snap)
    }

    /// 非阻塞后台预热（启动或失效广播后调用）：若快照缺失、已标脏或超期则后台单飞重载，
    /// 让首个到达的数据面请求直接命中无锁内存快照。
    pub fn warm_background(self: &Arc<Self>, pg: PgPool, master_key: Option<String>) {
        if !self.is_dirty() && self.current().is_some_and(|snap| snap.age() < self.ttl) {
            return;
        }
        self.spawn_refresh(pg, master_key, false);
    }

    fn spawn_swr_refresh(self: &Arc<Self>, pg: PgPool, master_key: Option<String>) {
        self.spawn_refresh(pg, master_key, true);
    }

    fn spawn_refresh(self: &Arc<Self>, pg: PgPool, master_key: Option<String>, force: bool) {
        if self
            .swr_inflight
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            self.swr_inflight.store(false, Ordering::Release);
            return;
        };
        let this = Arc::clone(self);
        handle.spawn(async move {
            let result = this
                .refresh_singleflight(&pg, master_key.as_deref(), force)
                .await;
            if let Err(error) = result {
                tracing::debug!(%error, "routing snapshot background refresh failed");
            }
            this.swr_inflight.store(false, Ordering::Release);
        });
    }
}

/// 活跃模型目录与别名的无锁原子快照句柄（Wave 2）：
/// - 采用与 [`RoutingSnapshotHandle`] 相同的 `(desired_gen, applied_gen)` 单调代际栅栏与单飞刷新；
/// - `CacheInvalidation::Models` 失效瞬间将数百个并发模型的 PG 击穿折叠为 **1 次轻量目录重载**。
pub struct ModelCatalogHandle {
    snapshot: ArcSwapOption<ModelCatalogSnapshot>,
    desired_gen: AtomicU64,
    applied_gen: AtomicU64,
    swr_inflight: AtomicBool,
    refresh_lock: tokio::sync::Mutex<()>,
    ttl: Duration,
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
            snapshot: ArcSwapOption::empty(),
            desired_gen: AtomicU64::new(0),
            applied_gen: AtomicU64::new(0),
            swr_inflight: AtomicBool::new(false),
            refresh_lock: tokio::sync::Mutex::new(()),
            ttl,
        }
    }

    pub fn mark_dirty(&self) {
        self.desired_gen.fetch_add(1, Ordering::Release);
    }

    #[must_use]
    pub fn is_dirty(&self) -> bool {
        self.applied_gen.load(Ordering::Acquire) < self.desired_gen.load(Ordering::Acquire)
    }

    #[must_use]
    pub fn current(&self) -> Option<Arc<ModelCatalogSnapshot>> {
        self.snapshot.load_full()
    }

    pub fn store(&self, snapshot: Arc<ModelCatalogSnapshot>) {
        let target = self.desired_gen.load(Ordering::Acquire);
        self.snapshot.store(Some(snapshot));
        self.applied_gen.fetch_max(target, Ordering::Release);
    }

    pub async fn resolve(
        self: &Arc<Self>,
        pg: &PgPool,
        requested: &str,
    ) -> Result<Option<ResolvedModel>, StoreError> {
        if !self.is_dirty()
            && let Some(snap) = self.current()
        {
            if snap.age() >= self.ttl {
                self.spawn_refresh(pg.clone(), true);
            }
            return Ok(snap.resolve(requested));
        }
        let snap = self.refresh_singleflight(pg, false).await?;
        Ok(snap.resolve(requested))
    }

    pub fn warm_background(self: &Arc<Self>, pg: PgPool) {
        if !self.is_dirty() && self.current().is_some_and(|snap| snap.age() < self.ttl) {
            return;
        }
        self.spawn_refresh(pg, false);
    }

    async fn refresh_singleflight(
        &self,
        pg: &PgPool,
        force: bool,
    ) -> Result<Arc<ModelCatalogSnapshot>, StoreError> {
        let _guard = self.refresh_lock.lock().await;
        let target_gen = self.desired_gen.load(Ordering::Acquire);
        if !force
            && self.applied_gen.load(Ordering::Acquire) >= target_gen
            && let Some(snap) = self.current()
            && snap.age() < self.ttl
        {
            return Ok(snap);
        }
        let loaded = load_model_catalog_snapshot(pg).await?;
        let snap = Arc::new(loaded);
        self.snapshot.store(Some(Arc::clone(&snap)));
        self.applied_gen.fetch_max(target_gen, Ordering::Release);
        Ok(snap)
    }

    fn spawn_refresh(self: &Arc<Self>, pg: PgPool, force: bool) {
        if self
            .swr_inflight
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            self.swr_inflight.store(false, Ordering::Release);
            return;
        };
        let this = Arc::clone(self);
        handle.spawn(async move {
            let result = this.refresh_singleflight(&pg, force).await;
            if let Err(error) = result {
                tracing::debug!(%error, "model catalog snapshot background refresh failed");
            }
            this.swr_inflight.store(false, Ordering::Release);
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
            channel_name: format!("ch-{channel_id}"),
            provider: "openai".to_owned(),
            api_base: None,
            api_version: None,
            aws_region: None,
            oauth_token_url: None,
            extensions: serde_json::Value::Null,
            proxy_url: None,
            egress_proxy_id: None,
            egress_max_concurrency: None,
            egress_rotation: None,
            extra_headers: Vec::new(),
            credential: "sk-test".to_owned(),
            priority,
            weight: 1,
            trust_upstream_usage: false,
            max_concurrency: None,
            rpm_limit: None,
            daily_spend_cap_micro: None,
            model_mapping: json!({}),
            thinking_to_content: false,
            bill_by_response_model: false,
            strip_request_fields: Vec::new(),
            allowed_clients: Vec::new(),
            inject_request_fields: serde_json::Map::new(),
            request_overrides: serde_json::Value::Null,
            status_code_mapping: serde_json::Value::Null,
            advanced_routes: serde_json::Value::Null,
            responses_native: true,
            tool_loss_policy: None,
            capabilities: json!({}),
            cost_milli: 1000,
            same_key_retries: 1,
            first_output_timeout_secs: 30,
            pool_rank: 0,
            pool_role: "primary".to_owned(),
            pool_tags: Vec::new(),
            pool_model_filter: None,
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
