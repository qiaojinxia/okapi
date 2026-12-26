//! 路由/配置短缓存查询、定向失效与跨副本同步广播。

use super::{AppState, RoutingCaches};
use okapi_kernel::state::CoreState;
use std::sync::Arc;

/// 路由/配置缓存失效广播主题（与 `pricing.epoch` 同一条 NATS 通道）。
pub const ROUTING_INVALIDATE_SUBJECT: &str = "routing.invalidate";
/// 广播发送端进程标识头：订阅端跳过自身发出的广播，消除写节点自回声二次失效。
pub const NATS_ORIGIN_HEADER: &str = "x-okapi-origin";
/// 广播携带的 Redis `sync:revisions` 版本号头：兄弟节点收到后推进本地游标，消除 15s 后的二次失效。
pub const NATS_REVISION_HEADER: &str = "x-okapi-rev";

/// `routing.invalidate` 广播的作用域：按变更域定向失效，避免改一条无关设置（如公告、存档策略）
/// 或单次毛利熔断让全集群所有网关重载路由快照、清空 `settings_cache`。
///
/// 线协议兼容旧副本：旧版本发 `"1"` 或空串一律解析为 [`Self::All`]。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CacheInvalidation {
    /// 全量失效（兼容旧协议 `"1"` / `""`、运维手动清缓存、NATS 断流重连补刷）。
    All,
    /// 渠道 / 渠道 key / 出口代理 / OAuth 凭据 / 冷却或余额状态变更。
    Channels,
    /// 模型 / 别名变更。
    Models,
    /// 渠道池 / 分组绑定 / 池策略变更。
    Pools,
    /// 负毛利熔断状态变更。
    Margin,
    /// 单条 `settings` 键变更（定向失效该键，并在命中 `request_policy` 时同步清策略缓存）。
    Setting(String),
}

impl CacheInvalidation {
    #[must_use]
    pub fn to_wire(&self) -> String {
        match self {
            Self::All => "all".to_owned(),
            Self::Channels => "channels".to_owned(),
            Self::Models => "models".to_owned(),
            Self::Pools => "pools".to_owned(),
            Self::Margin => "margin".to_owned(),
            Self::Setting(key) => format!("setting:{key}"),
        }
    }

    #[must_use]
    pub fn into_wire(self) -> String {
        self.to_wire()
    }

    #[must_use]
    pub fn from_wire(raw: &str) -> Self {
        let trimmed = raw.trim();
        match trimmed {
            "" | "1" | "all" => Self::All,
            "channels" => Self::Channels,
            "models" => Self::Models,
            "pools" => Self::Pools,
            "margin" => Self::Margin,
            other => other
                .strip_prefix("setting:")
                .filter(|k| !k.is_empty())
                .map_or(Self::All, |k| Self::Setting(k.to_owned())),
        }
    }
}

/// 候选筛空时的错误码：被负毛利熔断筛空回 `margin_blocked`——回 `no_available_channel`
/// 会让人以为渠道全挂了（§11.34）。
#[must_use]
pub fn no_candidates_code(margin_removed: usize) -> &'static str {
    if margin_removed > 0 {
        okapi_api::codes::MARGIN_BLOCKED
    } else {
        okapi_api::codes::NO_AVAILABLE_CHANNEL
    }
}

/// [`AppState::retain_margin_ok_ordered`] 筛完之后的结果。
pub struct Retained {
    /// 被负毛利熔断摘掉的条数（见 [`no_candidates_code`]）。
    pub margin_removed: usize,
    /// 被上游额度挡下的账号里最早的窗口重置时刻（Unix 秒）。
    pub next_quota_reset: Option<i64>,
}

impl AppState {
    /// 启用中模型目录卡片（60s 进程缓存，同键 singleflight 防击穿，由 `CacheInvalidation::Models` 跨副本即时失效）。
    pub async fn active_model_cards(
        &self,
    ) -> Result<Arc<Vec<okapi_store::pricing::ActiveModelCard>>, okapi_kernel::error::AppError>
    {
        if let Some(hit) = self.routing.active_models_cache.get(&0).await {
            return Ok(hit);
        }
        Box::pin(self.routing.active_models_cache.try_get_with(0, async {
            okapi_store::pricing::list_active_model_cards(&self.pg)
                .await
                .map(Arc::new)
                .map_err(okapi_kernel::error::AppError::from)
        }))
        .await
        .map_err(|err| (*err).clone())
    }

    /// 渠道相对成本系数（60s 进程缓存，同键 singleflight 防击穿；缺省 1000）。
    /// None = 渠道不存在或 PG 读失败（不缓存，不猜成本：记录留 None，毛利口径里按"成本未知"处理）。
    pub async fn channel_cost_milli(&self, channel_id: i64) -> Option<i64> {
        if let Some(hit) = self.routing.channel_cost_cache.get(&channel_id).await {
            return Some(hit);
        }
        Box::pin(
            self.routing
                .channel_cost_cache
                .optionally_get_with(channel_id, async {
                    okapi_store::admin::channel_cost_milli(&self.pg, channel_id)
                        .await
                        .ok()
                        .flatten()
                }),
        )
        .await
    }

    /// 此刻生效的请求策略（10s 进程缓存，同键 singleflight）：没配 = 缺省（现行行为）；
    /// 配坏了 = 缺省并留日志，不让一个写坏的值把重试行为悄悄变掉。
    pub async fn request_policy(&self) -> Arc<okapi_kernel::policies::RequestPolicy> {
        use okapi_kernel::policies::{REQUEST_POLICY_SETTING, RequestPolicy};
        if let Some(hit) = self.routing.request_policy.get(&0).await {
            return hit;
        }
        Box::pin(self.routing.request_policy.get_with(0, async {
            let setting = self.setting_cached(REQUEST_POLICY_SETTING).await;
            let policy = match setting.as_ref() {
                None => RequestPolicy::default(),
                Some(value) => RequestPolicy::parse(value).unwrap_or_else(|| {
                    tracing::warn!("invalid request_policy setting; defaults in effect");
                    RequestPolicy::default()
                }),
            };
            Arc::new(policy)
        }))
        .await
    }

    /// 此刻生效的内容合规 / 敏感词编译器（10s 进程缓存，同键 singleflight）：
    /// 没配 = 关闭态；配置损坏 = 退回关闭态并打日志，不让坏配置阻断全站流量。
    pub async fn content_filter(&self) -> Arc<okapi_kernel::content_filter::CompiledContentFilter> {
        use okapi_kernel::content_filter::{CONTENT_FILTER_SETTING, CompiledContentFilter};
        if let Some(hit) = self.routing.content_filter.get(&0).await {
            return hit;
        }
        Box::pin(self.routing.content_filter.get_with(0, async {
            let setting = self.setting_cached(CONTENT_FILTER_SETTING).await;
            let compiled = match setting.as_ref() {
                None => CompiledContentFilter::disabled(),
                Some(value) => CompiledContentFilter::from_value(value).unwrap_or_else(|err| {
                    tracing::warn!(
                        param = %err.param(),
                        "invalid content_filter setting; disabled fallback in effect"
                    );
                    CompiledContentFilter::disabled()
                }),
            };
            Arc::new(compiled)
        }))
        .await
    }

    /// 此刻生效的负毛利熔断对（`<group>|<channel_id>`，10s 进程缓存，同键 singleflight；§11.34）。
    /// Redis 故障按空集处理（fail-open：熔断是止损手段，不该因缓存抖动把请求拒掉）。
    pub async fn margin_blocked_fields(&self) -> Arc<std::collections::HashSet<String>> {
        if let Some(hit) = self.routing.margin_cache.get(&0).await {
            return hit;
        }
        Box::pin(self.routing.margin_cache.get_with(0, async {
            let now = chrono::Utc::now().timestamp();
            let set: std::collections::HashSet<String> = self
                .sched
                .margin_blocks()
                .await
                .unwrap_or_default()
                .into_iter()
                .filter(|(_, e)| e.blocks_at(now))
                .map(|(k, _)| k)
                .collect();
            Arc::new(set)
        }))
        .await
    }

    /// 把该分组当前被熔断的渠道从候选里摘掉；返回摘掉的条数，供调用方区分
    /// "被熔断筛空"（`margin_blocked`）与"本来就没候选"（`no_available_channel`）。
    pub async fn retain_margin_ok(
        &self,
        group: &str,
        candidates: &mut impl crate::scheduler::CandidateSet,
    ) -> usize {
        self.retain_margin_ok_ordered(
            group,
            candidates,
            crate::account_control::QuotaOrder::HeadroomTiers,
            None,
        )
        .await
        .margin_removed
    }

    /// 同 [`Self::retain_margin_ok`]，额度观测按池策略参与层内排序（见 `QuotaOrder`）；
    /// `shape` 给出请求的形状时，额度预判据此评估每个订阅候选（见 `account_control::forecast`）。
    pub async fn retain_margin_ok_ordered(
        &self,
        group: &str,
        candidates: &mut impl crate::scheduler::CandidateSet,
        order: crate::account_control::QuotaOrder,
        shape: Option<&crate::account_control::forecast::RequestShape>,
    ) -> Retained {
        let (next_quota_reset, blocked) = tokio::join!(
            crate::account_control::retain_available(self, candidates, order, shape),
            self.margin_blocked_fields(),
        );
        if blocked.is_empty() {
            return Retained {
                margin_removed: 0,
                next_quota_reset,
            };
        }
        let before = candidates.len();
        candidates.retain(|c| !blocked.contains(&okapi_kernel::margin::field(group, c.channel_id)));
        Retained {
            margin_removed: before - candidates.len(),
            next_quota_reset,
        }
    }

    /// 读取渠道池生效策略快照（5s 进程缓存，同键 singleflight 防击穿，由 `routing.invalidate` 跨副本即时失效；
    /// 查不到行或瞬态 DB 异常时安全回退默认策略且不缓存错误，不阻断热路径）。
    pub async fn load_pool_policy(
        &self,
        pool_code: &str,
    ) -> Arc<okapi_store::pool_policy::StoredPoolPolicy> {
        if let Some(hit) = self.routing.pool_policies.get(pool_code).await {
            return hit;
        }
        match Box::pin(
            self.routing
                .pool_policies
                .try_get_with(pool_code.to_owned(), async {
                    let loaded =
                        match okapi_store::pool_policy::load_pool_policy(&self.pg, pool_code)
                            .await?
                        {
                            Some(policy) => policy,
                            None => okapi_store::pool_policy::StoredPoolPolicy::fallback_default(
                                pool_code,
                            ),
                        };
                    Ok::<_, okapi_store::StoreError>(Arc::new(loaded))
                }),
        )
        .await
        {
            Ok(policy) => policy,
            Err(error) => {
                tracing::warn!(
                    pool_code,
                    %error,
                    "load_pool_policy failed; falling back to default policy"
                );
                Arc::new(okapi_store::pool_policy::StoredPoolPolicy::fallback_default(pool_code))
            }
        }
    }
}

/// 接口隔离（ISP）：仅需触发缓存失效或定价 epoch 广播的控制面处理器可直接提取
/// `State<CacheInvalidator>`，无需暴露上游客户端、流控、媒体或全量 `AppState`。
#[derive(Clone)]
pub struct CacheInvalidator {
    core: CoreState,
    routing: RoutingCaches,
}

impl axum::extract::FromRef<AppState> for CacheInvalidator {
    fn from_ref(state: &AppState) -> Self {
        Self {
            core: state.core.clone(),
            routing: state.routing.clone(),
        }
    }
}

impl CacheInvalidator {
    /// 按作用域广播路由/配置缓存失效。
    /// 非 `Setting` 作用域均只需同步清理本地缓存并 fire-and-forget 广播给其它副本；
    /// 单条 `settings` 键请调用 [`Self::invalidate_setting_cache`]。
    pub fn invalidate_cache(&self, scope: CacheInvalidation) {
        self.invalidate_cache_local_sync(&scope);
        self.publish_invalidation(scope);
    }

    /// 定向失效单条 `settings` 键缓存（命中 `request_policy` 时一并清策略缓存），
    /// 并经 `routing.invalidate` 广播 `"setting:<key>"` 到集群内其它副本。
    pub async fn invalidate_setting_cache(&self, key: &str) {
        let scope = CacheInvalidation::Setting(key.to_owned());
        self.invalidate_cache_local(&scope).await;
        self.publish_invalidation(scope);
    }

    /// 全量路由缓存失效（兼容旧调用点、运维手动清缓存、回滚定价等跨域变更）。
    /// 失效本进程全部路由/设置缓存，并广播给其它实例。
    pub fn invalidate_routing_caches(&self) {
        self.invalidate_cache(CacheInvalidation::All);
    }

    /// 广播新发布的定价 epoch：本进程立即热更 PriceBook，同时并行发 NATS `pricing.epoch`
    ///（若已配置）并递增 Redis `sync:revisions["pricing"]`（无 NATS 时 2s 收敛，有 NATS 时丢广播兜底）。
    pub async fn publish_pricing_epoch(&self, epoch: i64) {
        self.core.console_caches.public_catalog.invalidate_all();
        let local_refreshed = match crate::refresh_pricebook_if_newer(&self.core).await {
            Ok(_) => true,
            Err(err) => {
                tracing::warn!(error = %err, epoch, "发布定价后本进程立即刷新 PriceBook 失败（下轮同步补齐）");
                false
            }
        };
        let bumped = self
            .core
            .sched
            .sync_revision_bump(okapi_kernel::sched_redis::PRICING_REVISION_TOPIC)
            .await;
        if local_refreshed
            && let Some(rev) = bumped
            && let Ok(mut guard) = self.routing.sync_cursor.lock()
        {
            guard.observe_local_bump(okapi_kernel::sched_redis::PRICING_REVISION_TOPIC, rev);
        }
        if let Some(nats) = &self.core.nats {
            let mut headers = async_nats::HeaderMap::new();
            headers.insert(NATS_ORIGIN_HEADER, self.routing.instance_id.as_ref());
            if let Some(rev) = bumped {
                headers.insert(NATS_REVISION_HEADER, rev.to_string().as_str());
            }
            if let Err(err) = nats
                .publish_with_headers("pricing.epoch", headers, epoch.to_string().into())
                .await
            {
                tracing::debug!(error = %err, epoch, "pricing.epoch 广播发送失败（revision / 轮询兜底）");
            }
        }
    }

    /// 运维/MCP 强制刷新 PriceBook：先在本进程从 PG 全量重载并清公开目录缓存，再通过 NATS
    /// `pricing.epoch`（`"force"`）与 Redis `sync:revisions["pricing_flush"]` 广播给集群内其它副本。
    pub async fn flush_pricebook(&self) -> Result<(), okapi_kernel::error::AppError> {
        let book = okapi_kernel::pricing_loader::load_pricebook(&self.core.pg)
            .await
            .map_err(|err| {
                tracing::error!(error = %err, "pricebook 重载失败");
                okapi_kernel::error::AppError::internal()
            })?;
        self.core.pricebook.replace(book);
        self.core.console_caches.public_catalog.invalidate_all();

        let bumped = self
            .core
            .sched
            .sync_revision_bump(okapi_kernel::sched_redis::PRICING_FLUSH_REVISION_TOPIC)
            .await;
        if let Some(rev) = bumped
            && let Ok(mut guard) = self.routing.sync_cursor.lock()
        {
            guard.observe_local_bump(okapi_kernel::sched_redis::PRICING_FLUSH_REVISION_TOPIC, rev);
        }
        if let Some(nats) = &self.core.nats {
            let mut headers = async_nats::HeaderMap::new();
            headers.insert(NATS_ORIGIN_HEADER, self.routing.instance_id.as_ref());
            if let Some(rev) = bumped {
                headers.insert(NATS_REVISION_HEADER, rev.to_string().as_str());
            }
            if let Err(err) = nats
                .publish_with_headers("pricing.epoch", headers, "force".into())
                .await
            {
                tracing::debug!(error = %err, "pricebook force reload 广播发送失败（revision 兜底）");
            }
        }
        Ok(())
    }

    fn publish_invalidation(&self, scope: CacheInvalidation) {
        let wire = scope.into_wire();
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let nats = self.core.nats.clone();
        let sched = self.core.sched.clone();
        let cursor = Arc::clone(&self.routing.sync_cursor);
        let origin = Arc::clone(&self.routing.instance_id);
        // 先推进 Redis 单调 revision，再携带 origin 与 rev 广播 NATS：
        // - 写节点跳过自回声；
        // - 兄弟节点应用后推进 sync_cursor，不再在 15s 后的轮询中重复失效。
        handle.spawn(async move {
            let bumped = sched.sync_revision_bump(&wire).await;
            if let Some(rev) = bumped
                && let Ok(mut guard) = cursor.lock()
            {
                guard.observe_local_bump(&wire, rev);
            }
            if let Some(nats) = nats {
                okapi_kernel::metrics::global().record_routing_invalidation(true);
                let mut headers = async_nats::HeaderMap::new();
                headers.insert(NATS_ORIGIN_HEADER, origin.as_ref());
                if let Some(rev) = bumped {
                    headers.insert(NATS_REVISION_HEADER, rev.to_string().as_str());
                }
                if let Err(err) = nats
                    .publish_with_headers(ROUTING_INVALIDATE_SUBJECT, headers, wire.into())
                    .await
                {
                    tracing::debug!(error = %err, "路由缓存失效广播发送失败（revision / TTL 兜底）");
                }
            }
        });
    }

    /// 按作用域只失效本进程缓存（广播接收端调用，避免收到自己的广播再转发打环）。
    pub async fn invalidate_cache_local(&self, scope: &CacheInvalidation) {
        match scope {
            CacheInvalidation::Setting(key) => {
                okapi_kernel::metrics::global().record_routing_invalidation(false);
                self.core.settings_cache.invalidate(key).await;
                if key == okapi_kernel::policies::REQUEST_POLICY_SETTING {
                    self.routing.request_policy.invalidate_all();
                }
                if key == okapi_kernel::content_filter::CONTENT_FILTER_SETTING {
                    self.routing.content_filter.invalidate_all();
                }
            }
            other => self.invalidate_cache_local_sync(other),
        }
    }

    fn invalidate_cache_local_sync(&self, scope: &CacheInvalidation) {
        okapi_kernel::metrics::global().record_routing_invalidation(false);
        match scope {
            CacheInvalidation::All => {
                self.routing.model_catalog.mark_dirty();
                self.routing.active_models_cache.invalidate_all();
                self.routing.routing_snapshot.mark_dirty();
                self.routing.channel_cost_cache.invalidate_all();
                self.routing.channel_control_cache.invalidate_all();
                self.routing.channel_local_usage_cache.invalidate_all();
                self.routing.margin_cache.invalidate_all();
                self.routing.request_policy.invalidate_all();
                self.routing.content_filter.invalidate_all();
                self.routing.pool_policies.invalidate_all();
                self.core.settings_cache.invalidate_all();
                self.core.console_caches.public_catalog.invalidate_all();
            }
            CacheInvalidation::Channels => {
                self.routing.routing_snapshot.mark_dirty();
                self.routing.channel_cost_cache.invalidate_all();
                self.routing.channel_control_cache.invalidate_all();
                self.routing.channel_local_usage_cache.invalidate_all();
                self.core.console_caches.public_catalog.invalidate_all();
            }
            CacheInvalidation::Models => {
                self.routing.model_catalog.mark_dirty();
                self.routing.active_models_cache.invalidate_all();
                self.routing.routing_snapshot.mark_dirty();
                self.core.console_caches.public_catalog.invalidate_all();
            }
            CacheInvalidation::Pools => {
                self.routing.routing_snapshot.mark_dirty();
                self.routing.pool_policies.invalidate_all();
                self.core.console_caches.public_catalog.invalidate_all();
            }
            CacheInvalidation::Margin => {
                self.routing.margin_cache.invalidate_all();
            }
            CacheInvalidation::Setting(key) => {
                self.core.settings_cache.invalidate_all();
                if key == okapi_kernel::policies::REQUEST_POLICY_SETTING {
                    self.routing.request_policy.invalidate_all();
                }
                if key == okapi_kernel::content_filter::CONTENT_FILTER_SETTING {
                    self.routing.content_filter.invalidate_all();
                }
            }
        }
    }

    /// 只失效本进程全部路由缓存（兼容测试与 NATS 断流重连补刷）。
    pub fn invalidate_routing_caches_local(&self) {
        self.invalidate_cache_local_sync(&CacheInvalidation::All);
    }
}

impl AppState {
    /// 获取绑定到当前状态的缓存失效句柄（供仍持有 `&AppState` 的内部调用方复用）。
    #[must_use]
    pub fn cache_invalidator(&self) -> CacheInvalidator {
        <CacheInvalidator as axum::extract::FromRef<Self>>::from_ref(self)
    }

    /// 按作用域广播路由/配置缓存失效。
    pub fn invalidate_cache(&self, scope: CacheInvalidation) {
        self.cache_invalidator().invalidate_cache(scope);
    }

    /// 定向失效单条 `settings` 键缓存，并广播 `"setting:<key>"` 到集群内其它副本。
    pub async fn invalidate_setting_cache(&self, key: &str) {
        self.cache_invalidator().invalidate_setting_cache(key).await;
    }

    /// 全量路由缓存失效并广播给其它实例。
    pub fn invalidate_routing_caches(&self) {
        self.cache_invalidator().invalidate_routing_caches();
    }

    /// 广播新发布的定价 epoch。
    pub async fn publish_pricing_epoch(&self, epoch: i64) {
        self.cache_invalidator().publish_pricing_epoch(epoch).await;
    }

    /// 强制重载本地 PriceBook 并广播给集群内其它副本。
    pub async fn flush_pricebook(&self) -> Result<(), okapi_kernel::error::AppError> {
        self.cache_invalidator().flush_pricebook().await
    }

    /// 按作用域只失效本进程缓存（广播接收端调用）。
    pub async fn invalidate_cache_local(&self, scope: &CacheInvalidation) {
        self.cache_invalidator().invalidate_cache_local(scope).await;
    }

    /// 只失效本进程全部路由缓存（兼容测试与 NATS 断流重连补刷）。
    pub fn invalidate_routing_caches_local(&self) {
        self.cache_invalidator().invalidate_routing_caches_local();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::tests::test_app_state;
    use moka::future::Cache;

    #[test]
    fn cache_invalidation_wire_roundtrip_and_legacy_compat() {
        for scope in [
            CacheInvalidation::All,
            CacheInvalidation::Channels,
            CacheInvalidation::Models,
            CacheInvalidation::Pools,
            CacheInvalidation::Margin,
            CacheInvalidation::Setting("site_notices".to_owned()),
            CacheInvalidation::Setting("request_policy".to_owned()),
        ] {
            let wire = scope.to_wire();
            assert_eq!(CacheInvalidation::from_wire(&wire), scope);
        }
        assert_eq!(CacheInvalidation::from_wire("1"), CacheInvalidation::All);
        assert_eq!(CacheInvalidation::from_wire(""), CacheInvalidation::All);
        assert_eq!(
            CacheInvalidation::from_wire("setting:"),
            CacheInvalidation::All
        );
        assert_eq!(
            CacheInvalidation::from_wire("unknown_future_scope"),
            CacheInvalidation::All
        );
    }

    async fn seed_all_caches(state: &AppState) {
        state
            .routing
            .active_models_cache
            .insert(0, Arc::new(Vec::new()))
            .await;
        state.routing.channel_cost_cache.insert(1, 1000).await;
        state
            .routing
            .margin_cache
            .insert(0, Arc::new(["default|1".to_owned()].into()))
            .await;
        state
            .routing
            .request_policy
            .insert(
                0,
                Arc::new(okapi_kernel::policies::RequestPolicy::default()),
            )
            .await;
        state
            .routing
            .content_filter
            .insert(
                0,
                Arc::new(okapi_kernel::content_filter::CompiledContentFilter::disabled()),
            )
            .await;
        state
            .routing
            .pool_policies
            .insert(
                "default".into(),
                Arc::new(okapi_store::pool_policy::StoredPoolPolicy::fallback_default("default")),
            )
            .await;
        for key in ["site_notices", "request_policy", "content_filter"] {
            state
                .settings_cache
                .insert(key.into(), Arc::new(None))
                .await;
        }
    }

    /// 失效一次后两份快照（路由拓扑、模型目录）的版本号各涨了没有。
    async fn bumped(state: &AppState, scope: CacheInvalidation) -> (bool, bool) {
        let routing = state.routing.routing_snapshot.generation();
        let catalog = state.routing.model_catalog.generation();
        state.invalidate_cache_local(&scope).await;
        (
            state.routing.routing_snapshot.generation() > routing,
            state.routing.model_catalog.generation() > catalog,
        )
    }

    #[tokio::test]
    async fn scoped_cache_invalidation_preserves_unrelated_caches() {
        let state = test_app_state();
        let setting = |key: &str| CacheInvalidation::Setting(key.to_owned());

        // 哪些作用域让哪份快照重载：(路由拓扑, 模型目录)
        for (scope, expected) in [
            (CacheInvalidation::Margin, (false, false)),
            (setting("site_notices"), (false, false)),
            (setting("request_policy"), (false, false)),
            (CacheInvalidation::Channels, (true, false)),
            (CacheInvalidation::Pools, (true, false)),
            (CacheInvalidation::Models, (true, true)),
            (CacheInvalidation::All, (true, true)),
        ] {
            assert_eq!(bumped(&state, scope.clone()).await, expected, "{scope:?}");
        }

        // 1. Margin scope only clears margin_cache
        seed_all_caches(&state).await;
        state
            .invalidate_cache_local(&CacheInvalidation::Margin)
            .await;
        assert!(state.routing.margin_cache.get(&0).await.is_none());
        assert!(state.settings_cache.get("site_notices").await.is_some());

        // 2. Setting("site_notices") only clears that single settings key
        seed_all_caches(&state).await;
        state.invalidate_cache_local(&setting("site_notices")).await;
        assert!(state.settings_cache.get("site_notices").await.is_none());
        assert!(state.settings_cache.get("request_policy").await.is_some());
        assert!(state.routing.request_policy.get(&0).await.is_some());

        // 3. Setting("request_policy") clears that key + request_policy cache only
        seed_all_caches(&state).await;
        state
            .invalidate_cache_local(&setting("request_policy"))
            .await;
        assert!(state.settings_cache.get("request_policy").await.is_none());
        assert!(state.routing.request_policy.get(&0).await.is_none());
        assert!(state.routing.content_filter.get(&0).await.is_some());
        assert!(state.settings_cache.get("site_notices").await.is_some());

        // 3b. Setting("content_filter") clears that key + content_filter cache only
        seed_all_caches(&state).await;
        state
            .invalidate_cache_local(&setting("content_filter"))
            .await;
        assert!(state.settings_cache.get("content_filter").await.is_none());
        assert!(state.routing.content_filter.get(&0).await.is_none());
        assert!(state.routing.request_policy.get(&0).await.is_some());
        assert!(state.settings_cache.get("site_notices").await.is_some());

        // 4. Channels scope clears channel_cost, preserves active models / pool_policies / settings
        seed_all_caches(&state).await;
        state
            .invalidate_cache_local(&CacheInvalidation::Channels)
            .await;
        assert!(state.routing.channel_cost_cache.get(&1).await.is_none());
        assert!(state.routing.active_models_cache.get(&0).await.is_some());
        assert!(state.routing.pool_policies.get("default").await.is_some());
        assert!(state.settings_cache.get("site_notices").await.is_some());

        // 5. Models scope clears active models, preserves channel_cost + pool_policies
        seed_all_caches(&state).await;
        state
            .invalidate_cache_local(&CacheInvalidation::Models)
            .await;
        assert!(state.routing.active_models_cache.get(&0).await.is_none());
        assert!(state.routing.channel_cost_cache.get(&1).await.is_some());
        assert!(state.routing.pool_policies.get("default").await.is_some());

        // 6. Pools scope clears pool_policies, preserves active models + channel_cost
        seed_all_caches(&state).await;
        state
            .invalidate_cache_local(&CacheInvalidation::Pools)
            .await;
        assert!(state.routing.pool_policies.get("default").await.is_none());
        assert!(state.routing.active_models_cache.get(&0).await.is_some());
        assert!(state.routing.channel_cost_cache.get(&1).await.is_some());
    }

    #[tokio::test]
    async fn moka_try_get_with_coalesces_concurrent_misses_and_never_caches_errors() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let cache: Cache<String, Arc<usize>> = Cache::builder().max_capacity(8).build();
        let loads = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(tokio::sync::Barrier::new(8));

        // First wave: 8 concurrent callers fail — error is coalesced and NOT cached.
        let mut failing = Vec::new();
        for _ in 0..8 {
            let cache = cache.clone();
            let loads = Arc::clone(&loads);
            let barrier = Arc::clone(&barrier);
            failing.push(tokio::spawn(async move {
                barrier.wait().await;
                cache
                    .try_get_with("k".to_owned(), async {
                        loads.fetch_add(1, Ordering::SeqCst);
                        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                        Err::<Arc<usize>, &'static str>("db_down")
                    })
                    .await
            }));
        }
        for handle in failing {
            assert!(handle.await.expect("join").is_err());
        }
        assert_eq!(loads.load(Ordering::SeqCst), 1);

        // Second wave: 8 concurrent callers succeed — singleflight executes loader once.
        let mut succeeding = Vec::new();
        for _ in 0..8 {
            let cache = cache.clone();
            let loads = Arc::clone(&loads);
            let barrier = Arc::clone(&barrier);
            succeeding.push(tokio::spawn(async move {
                barrier.wait().await;
                cache
                    .try_get_with("k".to_owned(), async {
                        let n = loads.fetch_add(1, Ordering::SeqCst) + 1;
                        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                        Ok::<Arc<usize>, &'static str>(Arc::new(n))
                    })
                    .await
            }));
        }
        for handle in succeeding {
            assert_eq!(*handle.await.expect("join").expect("ok"), 2);
        }
        assert_eq!(loads.load(Ordering::SeqCst), 2);
    }
}
