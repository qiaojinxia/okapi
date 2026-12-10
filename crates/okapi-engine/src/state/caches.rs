//! 路由/配置短缓存查询、定向失效与跨副本同步广播。

use super::AppState;
use std::sync::Arc;

/// 路由/配置缓存失效广播主题（与 `pricing.epoch` 同一条 NATS 通道）。
pub const ROUTING_INVALIDATE_SUBJECT: &str = "routing.invalidate";

/// `routing.invalidate` 广播的作用域：按变更域定向失效，避免改一条无关设置（如公告、存档策略）
/// 或单次毛利熔断把全集群所有网关的 `cand_cache` / `model_cache` / `settings_cache` 一锅端。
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
        let next_quota_reset =
            crate::account_control::retain_available(self, candidates, order, shape).await;
        let blocked = self.margin_blocked_fields().await;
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
        self.console_caches.public_catalog.invalidate_all();
        let local_refreshed = match crate::refresh_pricebook_if_newer(self).await {
            Ok(_) => true,
            Err(err) => {
                tracing::warn!(error = %err, epoch, "发布定价后本进程立即刷新 PriceBook 失败（下轮同步补齐）");
                false
            }
        };
        let nats_fut = async {
            if let Some(nats) = &self.nats
                && let Err(err) = nats
                    .publish("pricing.epoch", epoch.to_string().into())
                    .await
            {
                tracing::debug!(error = %err, epoch, "pricing.epoch 广播发送失败（revision / 轮询兜底）");
            }
        };
        let rev_fut = self
            .sched
            .sync_revision_bump(okapi_kernel::sched_redis::PRICING_REVISION_TOPIC);
        let ((), bumped) = tokio::join!(nats_fut, rev_fut);
        if local_refreshed
            && let Some(rev) = bumped
            && let Ok(mut guard) = self.routing.sync_cursor.lock()
        {
            guard.observe_local_bump(okapi_kernel::sched_redis::PRICING_REVISION_TOPIC, rev);
        }
    }

    fn publish_invalidation(&self, scope: CacheInvalidation) {
        let wire = scope.into_wire();
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        if let Some(nats) = self.nats.clone() {
            okapi_kernel::metrics::global().record_routing_invalidation(true);
            let payload = wire.clone();
            // detach 说明：fire-and-forget 广播，失败由 revision 同步与 TTL 兜底
            handle.spawn(async move {
                if let Err(err) = nats
                    .publish(ROUTING_INVALIDATE_SUBJECT, payload.into())
                    .await
                {
                    tracing::debug!(error = %err, "路由缓存失效广播发送失败（revision / TTL 兜底）");
                }
            });
        }
        // 无 NATS 时的主同步通道（有 NATS 时兼作丢广播安全网）：递增 Redis 单调 revision，
        // 严格连续时推进本副本游标以避免 2s 后自回声重复失效。
        let sched = self.sched.clone();
        let cursor = Arc::clone(&self.routing.sync_cursor);
        handle.spawn(async move {
            if let Some(rev) = sched.sync_revision_bump(&wire).await
                && let Ok(mut guard) = cursor.lock()
            {
                guard.observe_local_bump(&wire, rev);
            }
        });
    }

    /// 按作用域只失效本进程缓存（广播接收端调用，避免收到自己的广播再转发打环）。
    pub async fn invalidate_cache_local(&self, scope: &CacheInvalidation) {
        match scope {
            CacheInvalidation::Setting(key) => {
                okapi_kernel::metrics::global().record_routing_invalidation(false);
                self.settings_cache.invalidate(key).await;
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
                self.routing.model_cache.invalidate_all();
                self.routing.model_catalog.mark_dirty();
                self.routing.active_models_cache.invalidate_all();
                // 先标脏再清候选缓存：反过来的话，夹在中间的请求会拿没标脏的旧快照把候选缓存又填回去、再管 5 秒
                self.routing.routing_snapshot.mark_dirty();
                self.routing.cand_cache.invalidate_all();
                self.routing.channel_cost_cache.invalidate_all();
                self.routing.channel_control_cache.invalidate_all();
                self.routing.channel_local_usage_cache.invalidate_all();
                self.routing.margin_cache.invalidate_all();
                self.routing.request_policy.invalidate_all();
                self.routing.content_filter.invalidate_all();
                self.routing.pool_policies.invalidate_all();
                self.settings_cache.invalidate_all();
                self.console_caches.public_catalog.invalidate_all();
            }
            CacheInvalidation::Channels => {
                self.routing.routing_snapshot.mark_dirty();
                self.routing.cand_cache.invalidate_all();
                self.routing.channel_cost_cache.invalidate_all();
                self.routing.channel_control_cache.invalidate_all();
                self.routing.channel_local_usage_cache.invalidate_all();
                self.console_caches.public_catalog.invalidate_all();
            }
            CacheInvalidation::Models => {
                self.routing.model_cache.invalidate_all();
                self.routing.model_catalog.mark_dirty();
                self.routing.active_models_cache.invalidate_all();
                self.routing.routing_snapshot.mark_dirty();
                self.routing.cand_cache.invalidate_all();
                self.console_caches.public_catalog.invalidate_all();
            }
            CacheInvalidation::Pools => {
                self.routing.routing_snapshot.mark_dirty();
                self.routing.cand_cache.invalidate_all();
                self.routing.pool_policies.invalidate_all();
                self.console_caches.public_catalog.invalidate_all();
            }
            CacheInvalidation::Margin => {
                self.routing.margin_cache.invalidate_all();
            }
            CacheInvalidation::Setting(key) => {
                self.settings_cache.invalidate_all();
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
            .model_cache
            .insert("gpt-5".into(), Arc::new(None))
            .await;
        state
            .routing
            .active_models_cache
            .insert(0, Arc::new(Vec::new()))
            .await;
        state
            .routing
            .cand_cache
            .insert("gpt-5|default".into(), Arc::new(Vec::new()))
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
        state
            .settings_cache
            .insert("site_notices".into(), Arc::new(None))
            .await;
        state
            .settings_cache
            .insert("request_policy".into(), Arc::new(None))
            .await;
        state
            .settings_cache
            .insert("content_filter".into(), Arc::new(None))
            .await;
    }

    // rustfmt 展开后过了 100 行（原先靠写得紧凑压在上限内）；拆分留到改这里的时候做
    #[allow(clippy::too_many_lines)]
    #[tokio::test]
    async fn scoped_cache_invalidation_preserves_unrelated_caches() {
        let state = test_app_state();

        // 1. Margin scope only clears margin_cache
        seed_all_caches(&state).await;
        state
            .invalidate_cache_local(&CacheInvalidation::Margin)
            .await;
        assert!(state.routing.margin_cache.get(&0).await.is_none());
        assert!(
            state
                .routing
                .cand_cache
                .get("gpt-5|default")
                .await
                .is_some()
        );
        assert!(state.routing.model_cache.get("gpt-5").await.is_some());
        assert!(state.settings_cache.get("site_notices").await.is_some());

        // 2. Setting("site_notices") only clears that single settings key
        seed_all_caches(&state).await;
        state
            .invalidate_cache_local(&CacheInvalidation::Setting("site_notices".to_owned()))
            .await;
        assert!(state.settings_cache.get("site_notices").await.is_none());
        assert!(state.settings_cache.get("request_policy").await.is_some());
        assert!(state.routing.request_policy.get(&0).await.is_some());
        assert!(
            state
                .routing
                .cand_cache
                .get("gpt-5|default")
                .await
                .is_some()
        );

        // 3. Setting("request_policy") clears that key + request_policy cache only
        seed_all_caches(&state).await;
        state
            .invalidate_cache_local(&CacheInvalidation::Setting("request_policy".to_owned()))
            .await;
        assert!(state.settings_cache.get("request_policy").await.is_none());
        assert!(state.routing.request_policy.get(&0).await.is_none());
        assert!(state.routing.content_filter.get(&0).await.is_some());
        assert!(state.settings_cache.get("site_notices").await.is_some());
        assert!(
            state
                .routing
                .cand_cache
                .get("gpt-5|default")
                .await
                .is_some()
        );

        // 3b. Setting("content_filter") clears that key + content_filter cache only
        seed_all_caches(&state).await;
        state
            .invalidate_cache_local(&CacheInvalidation::Setting("content_filter".to_owned()))
            .await;
        assert!(state.settings_cache.get("content_filter").await.is_none());
        assert!(state.routing.content_filter.get(&0).await.is_none());
        assert!(state.routing.request_policy.get(&0).await.is_some());
        assert!(state.settings_cache.get("site_notices").await.is_some());
        assert!(
            state
                .routing
                .cand_cache
                .get("gpt-5|default")
                .await
                .is_some()
        );

        // 4. Channels scope preserves model_cache / model_catalog / pool_policies / settings_cache
        seed_all_caches(&state).await;
        state.routing.model_catalog.store(Arc::new(
            okapi_store::routing_snapshot::ModelCatalogSnapshot::from_parts(Vec::new(), Vec::new()),
        ));
        state
            .invalidate_cache_local(&CacheInvalidation::Channels)
            .await;
        assert!(
            state
                .routing
                .cand_cache
                .get("gpt-5|default")
                .await
                .is_none()
        );
        assert!(state.routing.channel_cost_cache.get(&1).await.is_none());
        assert!(state.routing.model_cache.get("gpt-5").await.is_some());
        assert!(!state.routing.model_catalog.is_dirty());
        assert!(state.routing.active_models_cache.get(&0).await.is_some());
        assert!(state.routing.pool_policies.get("default").await.is_some());
        assert!(state.settings_cache.get("site_notices").await.is_some());

        // 5. Models scope clears model_cache + model_catalog + active_models_cache + cand_cache, preserves channel_cost + pool_policies
        seed_all_caches(&state).await;
        state
            .invalidate_cache_local(&CacheInvalidation::Models)
            .await;
        assert!(state.routing.model_cache.get("gpt-5").await.is_none());
        assert!(state.routing.model_catalog.is_dirty());
        assert!(state.routing.active_models_cache.get(&0).await.is_none());
        assert!(
            state
                .routing
                .cand_cache
                .get("gpt-5|default")
                .await
                .is_none()
        );
        assert!(state.routing.channel_cost_cache.get(&1).await.is_some());
        assert!(state.routing.pool_policies.get("default").await.is_some());

        // 6. Pools scope clears cand_cache + pool_policies, preserves model_cache + active_models_cache + channel_cost
        seed_all_caches(&state).await;
        state
            .invalidate_cache_local(&CacheInvalidation::Pools)
            .await;
        assert!(
            state
                .routing
                .cand_cache
                .get("gpt-5|default")
                .await
                .is_none()
        );
        assert!(state.routing.pool_policies.get("default").await.is_none());
        assert!(state.routing.model_cache.get("gpt-5").await.is_some());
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
