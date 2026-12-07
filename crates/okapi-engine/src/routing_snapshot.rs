//! 网关选路拓扑的无锁原子快照句柄（Phase 4，对标 `PriceBookHandle`）：
//! - 热路径通过 `ArcSwapOption<RoutingSnapshot>` 无锁 O(1) 读取，零 PG 连接、零加密开销；
//! - 失效（`mark_dirty`）时由单飞互斥锁将数百个并发模型的缓存穿透合并为 **1 次全量快照重载**，
//!   彻底消除 `cand_cache.invalidate_all()` 引发的 PG 连接池雪崩；
//! - 常规 TTL 到期走 Stale-While-Revalidate（热路径秒回内存快照，后台单飞刷新）。

use arc_swap::ArcSwapOption;
use chrono::Utc;
use okapi_store::ChannelCandidate;
use okapi_store::error::StoreError;
use okapi_store::routing_snapshot::{RoutingSnapshot, load_routing_snapshot};
use sqlx::PgPool;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

const DEFAULT_SNAPSHOT_TTL: Duration = Duration::from_secs(5);

pub struct RoutingSnapshotHandle {
    snapshot: ArcSwapOption<RoutingSnapshot>,
    dirty: AtomicBool,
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
            dirty: AtomicBool::new(false),
            swr_inflight: AtomicBool::new(false),
            refresh_lock: tokio::sync::Mutex::new(()),
            ttl,
        }
    }

    /// 标记当前快照过期：保留现有快照避免空窗，下一次 miss 时单飞原子替换为最新拓扑。
    pub fn mark_dirty(&self) {
        self.dirty.store(true, Ordering::Release);
    }

    #[must_use]
    pub fn is_dirty(&self) -> bool {
        self.dirty.load(Ordering::Acquire)
    }

    /// 无锁获取当前内存快照（若有）。
    #[must_use]
    pub fn current(&self) -> Option<Arc<RoutingSnapshot>> {
        self.snapshot.load_full()
    }

    /// 供测试或预热直接原子注入一份已构建快照。
    pub fn store(&self, snapshot: Arc<RoutingSnapshot>) {
        self.snapshot.store(Some(snapshot));
        self.dirty.store(false, Ordering::Release);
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
        if !force
            && !self.is_dirty()
            && let Some(snap) = self.current()
            && snap.age() < self.ttl
        {
            return Ok(snap);
        }
        // 在查询 PG 前记录清除起点：若查询期间又来了新的失效信号（dirty 再次变 true），
        // 下一次查询仍会感知并补刷，不会丢失效事件。
        self.dirty.store(false, Ordering::Release);
        match load_routing_snapshot(pg, master_key).await {
            Ok(loaded) => {
                let snap = Arc::new(loaded);
                self.snapshot.store(Some(Arc::clone(&snap)));
                Ok(snap)
            }
            Err(err) => {
                self.dirty.store(true, Ordering::Release);
                Err(err)
            }
        }
    }

    fn spawn_swr_refresh(self: &Arc<Self>, pg: PgPool, master_key: Option<String>) {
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
                .refresh_singleflight(&pg, master_key.as_deref(), true)
                .await;
            if let Err(error) = result {
                tracing::debug!(%error, "routing snapshot background SWR refresh failed");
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

        // mark_dirty 保留旧快照引用，同时置脏标志供下一次单飞刷新
        handle.mark_dirty();
        assert!(handle.is_dirty());
        assert!(handle.current().is_some());
    }
}
