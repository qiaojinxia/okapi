//! 运行时水位采样、运维心跳上报与 Prometheus `/metrics` 端点渲染。

use super::AppState;
use std::sync::atomic::Ordering;

impl AppState {
    /// 采集当前角色的实时运行时水位，供 Prometheus `/metrics` 端点导出。
    #[must_use]
    pub fn runtime_metrics_snapshot(
        &self,
        role: &'static str,
    ) -> okapi_kernel::metrics::RuntimeSnapshot {
        okapi_kernel::metrics::RuntimeSnapshot {
            role,
            pg_pool_size: self.pg.size(),
            pg_pool_idle: self.pg.num_idle(),
            pricebook_epoch: self.pricebook.epoch(),
            settle_backlog: self.flow.settle_backlog.load(Ordering::Relaxed),
            settle_in_flight: self.core.settlements.in_flight(),
            settle_shedding: self.flow.settle_shedding.load(Ordering::Relaxed),
            // 模型 / 候选两项报的是快照规模（目录里的模型数、拓扑里的候选条目数），不再是缓存条目
            cache_models: self.routing.model_catalog.current().map_or(0, |snap| {
                u64::try_from(snap.model_count()).unwrap_or(u64::MAX)
            }),
            cache_candidates: self.routing.routing_snapshot.current().map_or(0, |snap| {
                u64::try_from(snap.entry_count()).unwrap_or(u64::MAX)
            }),
            cache_channel_cost: self.routing.channel_cost_cache.entry_count(),
            cache_channel_control: self.routing.channel_control_cache.entry_count(),
            cache_pool_policies: self.routing.pool_policies.entry_count(),
            cache_settings: self.settings_cache.entry_count(),
        }
    }

    /// 启动本进程的运维指标 Redis 心跳（每 10 秒上报一次结构化快照，供多副本控制台聚合）。
    pub fn spawn_metrics_publisher(&self, role: &'static str) {
        let state = self.clone();
        okapi_kernel::ops::metrics_sync::spawn_publisher(
            self.sched.client().clone(),
            (*self.node).to_owned(),
            role,
            move || state.runtime_metrics_snapshot(role),
        );
    }

    /// 标准 Prometheus `/metrics` 处理器（gateway 与 console 共用）。
    pub fn metrics_response(
        &self,
        role: &'static str,
        headers: &axum::http::HeaderMap,
    ) -> axum::response::Response {
        use axum::response::IntoResponse as _;
        if let Err(status) = okapi_kernel::metrics::check_scrape_access(headers) {
            return status.into_response();
        }
        let body =
            okapi_kernel::metrics::global().render_prometheus(&self.runtime_metrics_snapshot(role));
        (
            [(
                axum::http::header::CONTENT_TYPE,
                okapi_kernel::metrics::PROMETHEUS_CONTENT_TYPE,
            )],
            body,
        )
            .into_response()
    }
}
