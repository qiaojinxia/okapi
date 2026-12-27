//! 调度：priority 降序分层 + 层内排列，返回 failover 尝试序。
//!
//! 层内怎么排由池的 routing_strategy 决定（docs/database.md §3.7）：
//! - `priority_weighted`（默认）：成本修正后加权随机。有效权重 = weight × 1000 / cost_milli。
//! - `least_latency`：按时延 EWMA 升序，无样本者按本层中位数插队。
//! - `least_usage`：按 key 当日消费 ÷ 权重升序（`spend:ck:*`）。
//! - `least_concurrency`：按 key 在途请求数 ÷ 权重升序（`conc:ck:*` 租约）。
//! - `soonest_reset`：订阅账号先用额度窗口最快重置的（读额度观测，在 `account_control` 准入时排）。
//! - `expiry_urgency`：多窗口（5h/7d）过期紧迫度综合清仓优先 + 长短任务匹配（在 `account_control` 准入时排）。
//!
//! 后两种读数相同（包括都为 0）时按 `priority_weighted` 的同一抽样随机排，空闲时与默认策略
//! 一样按权重分流；没有读数的 key 按 0 处理——当日没花过钱、眼下没有在途，本来就该先用它。
//!
//! priority 分层在所有策略下都严格生效——层是运维显式表达的"先用谁"，
//! 不该被时延或权重推翻。分层键是 (pool_rank, priority)：主池的全部层排完才进
//! 降级池（IMPLEMENTATION §11.14）——降级池里优先级再高的渠道，也是"主池打不通
//! 才轮到"的备胎。

use okapi_store::{ChannelCandidate, ChannelStaticConfig};
use rand::RngExt;
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

/// 池的选路策略。字符串来自库（CHECK 约束保证取值），未知值按默认处理。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Strategy {
    PriorityWeighted,
    LeastLatency,
    LeastUsage,
    LeastConcurrency,
    SoonestReset,
    ExpiryUrgency,
}

impl Strategy {
    #[must_use]
    pub fn parse(raw: Option<&str>) -> Self {
        match raw {
            Some("least_latency") => Self::LeastLatency,
            Some("least_usage") => Self::LeastUsage,
            Some("least_concurrency") => Self::LeastConcurrency,
            Some("soonest_reset") => Self::SoonestReset,
            Some("expiry_urgency") => Self::ExpiryUrgency,
            _ => Self::PriorityWeighted,
        }
    }
}

/// 分层与权重控制开关（由 `EffectivePoolPolicy` 派生；缺省行为与既有调度完全一致）。
#[derive(Debug, Clone, Copy)]
pub struct LayerOptions {
    /// 是否严格按 priority 分层（缺省 true）。
    pub respect_priority_layers: bool,
    /// 加权抽样时是否忽略 `cost_milli` 除数（缺省 false）。
    pub ignore_cost_in_weight: bool,
    /// 是否命中灰度流量桶（true: canary → primary → backup；false: primary → backup）。
    pub canary_active: bool,
}

impl Default for LayerOptions {
    fn default() -> Self {
        Self {
            respect_priority_layers: true,
            ignore_cost_in_weight: false,
            canary_active: false,
        }
    }
}

/// 层内抽样权重（整数运算，非计费路径）。
fn effective_weight_with(c: &ChannelCandidate, ignore_cost: bool) -> i64 {
    if ignore_cost {
        i64::from(c.weight.max(1))
    } else {
        (i64::from(c.weight.max(1)) * 1000 / c.cost_milli.max(1)).max(1)
    }
}

#[cfg(test)]
fn effective_weight(c: &ChannelCandidate) -> i64 {
    effective_weight_with(c, false)
}

/// 分层键：池序升序（主池先）、成员角色层级升序（canary/primary/backup）、层内 priority 降序。
type LayerKey = (i32, u8, std::cmp::Reverse<i32>);

/// 成员角色固定层级：`canary(0) < primary(1) < backup(2)`。
/// 灰度未命中时 `canary` 已被前置过滤，因此剩余候选在任意二次排序中沿用同一角色层级均保序。
#[must_use]
pub fn role_rank(role: &str) -> u8 {
    match role {
        "canary" => 0,
        "backup" => 2,
        _ => 1,
    }
}

fn role_tier(role: &str, canary_active: bool) -> u8 {
    if canary_active {
        role_rank(role)
    } else {
        u8::from(role == "backup")
    }
}

fn layer_key(c: &ChannelCandidate, opts: LayerOptions) -> LayerKey {
    let prio = if opts.respect_priority_layers {
        c.priority
    } else {
        0
    };
    (
        c.pool_rank,
        role_tier(&c.pool_role, opts.canary_active),
        std::cmp::Reverse(prio),
    )
}

/// Shared candidate snapshots remain borrowed until a wire attempt needs ownership.
/// Only indices are filtered/reordered, so cached credentials/settings are not copied.
pub struct CandidateQueue {
    source: Arc<Vec<ChannelCandidate>>,
    indices: Vec<usize>,
    /// 发出的候选带上 `count_in_flight`（`least_concurrency` 池要读在途数）。
    count_in_flight: bool,
    /// 会话粘性命中且缓存还热的那把 key：发出时给它打上 `warm_affinity`（额度准入用保留线）。
    warm_key: Option<i64>,
}

pub trait CandidateSet: Send + Sync {
    fn len(&self) -> usize;
    fn is_empty(&self) -> bool {
        self.len() == 0
    }
    fn iter(&self) -> impl Iterator<Item = &ChannelCandidate> + Send;
    fn retain(&mut self, predicate: impl FnMut(&ChannelCandidate) -> bool);
    fn sort_by_key<K: Ord>(&mut self, key: impl FnMut(&ChannelCandidate) -> K);
}

impl CandidateSet for Vec<ChannelCandidate> {
    fn len(&self) -> usize {
        Vec::len(self)
    }
    fn iter(&self) -> impl Iterator<Item = &ChannelCandidate> + Send {
        self.as_slice().iter()
    }
    fn retain(&mut self, predicate: impl FnMut(&ChannelCandidate) -> bool) {
        Vec::retain(self, predicate);
    }
    fn sort_by_key<K: Ord>(&mut self, key: impl FnMut(&ChannelCandidate) -> K) {
        self.as_mut_slice().sort_by_key(key);
    }
}

impl CandidateSet for CandidateQueue {
    fn len(&self) -> usize {
        self.indices.len()
    }
    fn iter(&self) -> impl Iterator<Item = &ChannelCandidate> + Send {
        self.indices.iter().map(|&i| &self.source[i])
    }
    fn retain(&mut self, mut predicate: impl FnMut(&ChannelCandidate) -> bool) {
        self.indices.retain(|&i| predicate(&self.source[i]));
    }
    fn sort_by_key<K: Ord>(&mut self, mut key: impl FnMut(&ChannelCandidate) -> K) {
        self.indices.sort_by_key(|&i| key(&self.source[i]));
    }
}

impl CandidateQueue {
    pub fn weighted(source: Arc<Vec<ChannelCandidate>>) -> Self {
        Self::weighted_with(source, LayerOptions::default())
    }
    pub fn weighted_with(source: Arc<Vec<ChannelCandidate>>, opts: LayerOptions) -> Self {
        let indices = weighted_indices(&source, opts);
        Self::ordered(source, indices)
    }
    pub fn by_latency<S: std::hash::BuildHasher>(
        source: Arc<Vec<ChannelCandidate>>,
        latency: &HashMap<i64, u32, S>,
    ) -> Self {
        Self::by_latency_with(source, latency, LayerOptions::default())
    }
    pub fn by_latency_with<S: std::hash::BuildHasher>(
        source: Arc<Vec<ChannelCandidate>>,
        latency: &HashMap<i64, u32, S>,
        opts: LayerOptions,
    ) -> Self {
        let indices = latency_indices(&source, latency, opts);
        Self::ordered(source, indices)
    }
    /// `least_usage` / `least_concurrency`：层内按 读数 ÷ 权重 升序。
    pub fn by_load<S: std::hash::BuildHasher>(
        source: Arc<Vec<ChannelCandidate>>,
        load: &HashMap<i64, i64, S>,
    ) -> Self {
        Self::by_load_with(source, load, LayerOptions::default())
    }
    pub fn by_load_with<S: std::hash::BuildHasher>(
        source: Arc<Vec<ChannelCandidate>>,
        load: &HashMap<i64, i64, S>,
        opts: LayerOptions,
    ) -> Self {
        let indices = load_indices(&source, load, opts);
        Self::ordered(source, indices)
    }
    fn ordered(source: Arc<Vec<ChannelCandidate>>, indices: Vec<usize>) -> Self {
        Self {
            source,
            indices,
            count_in_flight: false,
            warm_key: None,
        }
    }
    /// 登记缓存还热的粘性账号：它被发出时带 `warm_affinity`。
    #[must_use]
    pub fn with_warm_key(mut self, key: Option<i64>) -> Self {
        self.warm_key = key;
        self
    }
    /// 发出的每个候选都登记在途（不设并发上限也登记，只计数）。
    #[must_use]
    pub fn counting_in_flight(mut self) -> Self {
        self.count_in_flight = true;
        self
    }
    pub fn is_empty(&self) -> bool {
        self.indices.is_empty()
    }
    pub fn remove(&mut self, position: usize) -> usize {
        self.indices.remove(position)
    }
    pub fn insert(&mut self, position: usize, index: usize) {
        self.indices.insert(position, index);
    }
}

impl IntoIterator for CandidateQueue {
    type Item = ChannelCandidate;
    type IntoIter = CandidateIter;
    fn into_iter(self) -> Self::IntoIter {
        CandidateIter {
            source: self.source,
            indices: self.indices.into_iter(),
            count_in_flight: self.count_in_flight,
            warm_key: self.warm_key,
        }
    }
}

pub struct CandidateIter {
    source: Arc<Vec<ChannelCandidate>>,
    indices: std::vec::IntoIter<usize>,
    count_in_flight: bool,
    warm_key: Option<i64>,
}
impl Iterator for CandidateIter {
    type Item = ChannelCandidate;
    fn next(&mut self) -> Option<Self::Item> {
        self.indices.next().map(|i| {
            let mut candidate = self.source[i].clone();
            // 候选快照会缓存几秒：轮换组在每次真正发出前重抽，而不是一个 TTL 内钉死一个出口
            candidate.reroll_egress();
            candidate.count_in_flight |= self.count_in_flight;
            candidate.warm_affinity = self.warm_key == Some(candidate.channel_key_id);
            candidate
        })
    }
}

fn layers(candidates: &[ChannelCandidate], opts: LayerOptions) -> BTreeMap<LayerKey, Vec<usize>> {
    let mut groups: BTreeMap<LayerKey, Vec<usize>> = BTreeMap::new();
    for (index, candidate) in candidates.iter().enumerate() {
        groups
            .entry(layer_key(candidate, opts))
            .or_default()
            .push(index);
    }
    groups
}

#[allow(clippy::cast_precision_loss)] // i32 weight × 1000 is below 2^42, exactly representable.
fn weighted_indices(candidates: &[ChannelCandidate], opts: LayerOptions) -> Vec<usize> {
    let mut rng = rand::rng();
    // Independent exponential clocks give the same weighted sampling without
    // replacement distribution as repeated draws, in O(n log n), not O(n²).
    let mut scores: Vec<_> = candidates
        .iter()
        .enumerate()
        .map(|(i, candidate)| {
            let uniform = 1.0 - rng.random::<f64>(); // (0,1], so ln is always finite.
            (
                layer_key(candidate, opts),
                -uniform.ln() / effective_weight_with(candidate, opts.ignore_cost_in_weight) as f64,
                i,
            )
        })
        .collect();
    scores.sort_unstable_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.total_cmp(&b.1))
            .then(a.2.cmp(&b.2))
    });
    scores.into_iter().map(|(_, _, index)| index).collect()
}

fn latency_indices<S: std::hash::BuildHasher>(
    candidates: &[ChannelCandidate],
    latency: &HashMap<i64, u32, S>,
    opts: LayerOptions,
) -> Vec<usize> {
    let mut ordered = Vec::with_capacity(candidates.len());
    for (_, mut bucket) in layers(candidates, opts) {
        let mut samples: Vec<_> = bucket
            .iter()
            .filter_map(|&i| latency.get(&candidates[i].channel_key_id).copied())
            .collect();
        samples.sort_unstable();
        let fallback = samples.get(samples.len() / 2).copied().unwrap_or(0);
        bucket.sort_by_key(|&i| {
            latency
                .get(&candidates[i].channel_key_id)
                .copied()
                .unwrap_or(fallback)
        });
        ordered.append(&mut bucket);
    }
    ordered
}

/// 层内按 读数 ÷ 权重 升序；读数相同按 [`weighted_indices`] 的同一抽样（指数时钟）随机排。
#[allow(clippy::cast_precision_loss)] // i32 weight × 1000 is below 2^42, exactly representable.
fn load_indices<S: std::hash::BuildHasher>(
    candidates: &[ChannelCandidate],
    load: &HashMap<i64, i64, S>,
    opts: LayerOptions,
) -> Vec<usize> {
    let mut rng = rand::rng();
    let mut scores: Vec<_> = candidates
        .iter()
        .enumerate()
        .map(|(i, candidate)| {
            let reading = load
                .get(&candidate.channel_key_id)
                .copied()
                .unwrap_or(0)
                .max(0);
            let share = i128::from(reading) * 1000 / i128::from(candidate.weight.max(1));
            let uniform = 1.0 - rng.random::<f64>(); // (0,1], so ln is always finite.
            (
                layer_key(candidate, opts),
                share,
                -uniform.ln() / effective_weight_with(candidate, opts.ignore_cost_in_weight) as f64,
                i,
            )
        })
        .collect();
    scores.sort_unstable_by(|a, b| {
        a.0.cmp(&b.0)
            .then(a.1.cmp(&b.1))
            .then_with(|| a.2.total_cmp(&b.2))
            .then(a.3.cmp(&b.3))
    });
    scores.into_iter().map(|(_, _, _, index)| index).collect()
}

fn move_ordered(candidates: Vec<ChannelCandidate>, indices: Vec<usize>) -> Vec<ChannelCandidate> {
    let mut candidates: Vec<_> = candidates.into_iter().map(Some).collect();
    indices
        .into_iter()
        .filter_map(|i| candidates[i].take())
        .collect()
}

pub fn order_candidates(candidates: Vec<ChannelCandidate>) -> Vec<ChannelCandidate> {
    let indices = weighted_indices(&candidates, LayerOptions::default());
    move_ordered(candidates, indices)
}

pub fn order_candidates_by_latency<S: std::hash::BuildHasher>(
    candidates: Vec<ChannelCandidate>,
    latency: &HashMap<i64, u32, S>,
) -> Vec<ChannelCandidate> {
    let indices = latency_indices(&candidates, latency, LayerOptions::default());
    move_ordered(candidates, indices)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn cand(priority: i32, weight: i32, cost_milli: i64) -> ChannelCandidate {
        ChannelCandidate {
            channel_id: 1,
            channel_key_id: 1,
            config: Arc::new(ChannelStaticConfig {
                channel_name: "t".to_owned(),
                provider: "openai".to_owned(),
                api_base: None,
                model_mapping: serde_json::json!({}),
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
                capabilities: serde_json::json!({}),
                pool_role: "primary".to_owned(),
                pool_tags: Vec::new(),
                pool_model_filter: None,
            }),
            credential: String::new(),
            priority,
            weight,
            trust_upstream_usage: false,
            same_key_retries: 1,
            first_output_timeout_secs: 30,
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
            cost_milli,
            pool_rank: 0,
            count_in_flight: false,
            warm_affinity: false,
        }
    }

    fn cand_in_pool(key: i64, pool_rank: i32, priority: i32) -> ChannelCandidate {
        let mut c = cand(priority, 1, 1000);
        c.channel_key_id = key;
        c.pool_rank = pool_rank;
        c
    }

    /// 降级池整体排在主池之后：备池里 priority 100 的渠道也要等主池 priority 0 的层用完。
    #[test]
    fn fallback_pool_layers_after_primary() {
        let ordered = order_candidates(vec![
            cand_in_pool(1, 1, 100),
            cand_in_pool(2, 0, 0),
            cand_in_pool(3, 0, 10),
        ]);
        assert_eq!(
            ordered.iter().map(|c| c.channel_key_id).collect::<Vec<_>>(),
            vec![3, 2, 1],
            "主池按 priority 降序排完，降级池最后"
        );
        let mut lat = HashMap::new();
        lat.insert(1, 1_u32);
        lat.insert(2, 900);
        let by_lat =
            order_candidates_by_latency(vec![cand_in_pool(1, 1, 0), cand_in_pool(2, 0, 0)], &lat);
        assert_eq!(
            by_lat[0].channel_key_id, 2,
            "least_latency 也不能把降级池提到主池之前"
        );
    }

    /// 成本感知：便宜渠道权重放大、贵渠道缩小；下限 1 防止饿死。
    #[test]
    fn effective_weight_cost_adjustment() {
        assert_eq!(effective_weight(&cand(0, 10, 1000)), 10, "中性成本原样");
        assert_eq!(effective_weight(&cand(0, 10, 500)), 20, "半价 → 双倍权重");
        assert_eq!(effective_weight(&cand(0, 10, 2000)), 5, "双倍成本 → 半权重");
        assert_eq!(effective_weight(&cand(0, 1, 100_000)), 1, "极贵也不为零");
    }

    /// priority 分层严格优先，与成本无关。
    #[test]
    fn priority_layers_ignore_cost() {
        let ordered = order_candidates(vec![cand(0, 100, 1), cand(10, 1, 100_000)]);
        assert_eq!(ordered[0].priority, 10, "高优先级层先行，成本只影响层内");
        assert_eq!(ordered[1].priority, 0);
    }

    pub(crate) fn cand_with_key(key: i64, priority: i32) -> ChannelCandidate {
        let mut c = cand(priority, 1, 1000);
        c.channel_key_id = key;
        c
    }

    /// least_latency：层内按 EWMA 升序，层与层的先后不被时延推翻。
    #[test]
    fn least_latency_orders_within_layer_only() {
        let mut lat = HashMap::new();
        lat.insert(1, 900_u32); // 高优先层里的慢 key
        lat.insert(2, 100); // 高优先层里的快 key
        lat.insert(3, 10); // 低优先层里最快的 key

        let ordered = order_candidates_by_latency(
            vec![
                cand_with_key(1, 10),
                cand_with_key(2, 10),
                cand_with_key(3, 0),
            ],
            &lat,
        );
        assert_eq!(
            ordered.iter().map(|c| c.channel_key_id).collect::<Vec<_>>(),
            vec![2, 1, 3],
            "层内按时延升序；低优先层再快也排在高优先层之后"
        );
    }

    /// 无样本的 key 按本层中位数参与：既不抢占全部流量，也不被永久饿死。
    #[test]
    fn unsampled_key_joins_at_median() {
        // 判据要钉死的是"**中位数**"，不是"某个来自样本的值"。
        // 旧版只喂两个样本 {50,500} 并断言相对位置，把 fallback 换成**最小值**
        // 照样绿（并列时输入序决定胜负，恰好还是原来的相对位置）——变异测试实测活了下来。
        // 取最小和取 0 一样坏：无样本的新渠道会排到本层最快渠道的位置，
        // 抢在已验证的好渠道前面拿流量。
        //
        // 并列时的胜负由输入序定，而"杀掉取最小"与"杀掉取最大"需要相反的输入序，
        // 一次排序做不到，故分两个子 case。样本 {10,100,1000}，中位数 = 100。
        let mut lat = HashMap::new();
        lat.insert(10, 10_u32);
        lat.insert(100, 100);
        lat.insert(1000, 1000);
        let others = || {
            vec![
                cand_with_key(10, 0),
                cand_with_key(100, 0),
                cand_with_key(1000, 0),
            ]
        };
        let pos_in = |ordered: &[ChannelCandidate], k: i64| {
            ordered.iter().position(|c| c.channel_key_id == k).unwrap()
        };

        // A：无样本者排在输入最前。取最小 → 它会并列到最快那个之前，被下面第一条断言杀掉。
        let mut a = vec![cand_with_key(7, 0)];
        a.extend(others());
        let a = order_candidates_by_latency(a, &lat);
        assert!(
            pos_in(&a, 10) < pos_in(&a, 7),
            "无样本 key 不得排到本层最快 key 之前（取最小或取 0 都会这样）"
        );

        // B：无样本者排在输入最后。取最大 → 它会并列到最慢那个之后，被下面第二条断言杀掉。
        let mut b = others();
        b.push(cand_with_key(7, 0));
        let b = order_candidates_by_latency(b, &lat);
        assert!(
            pos_in(&b, 7) < pos_in(&b, 1000),
            "无样本 key 不得排到本层最慢 key 之后（取最大会这样，等于永远排不上）"
        );
    }

    #[test]
    fn cached_candidates_are_borrowed_until_attempted() {
        let source = Arc::new(vec![cand(10, 1, 1000), cand(0, 1, 1000)]);
        let mut queue = CandidateQueue::weighted(source.clone());
        queue.retain(|candidate| candidate.priority == 10);
        let reference = queue.iter().next().unwrap();
        assert!(std::ptr::eq(reference, &raw const source[0]));
        assert_eq!(Arc::strong_count(&source), 2);
        let mut attempted = queue.into_iter().next().unwrap();
        attempted.credential.push_str("-owned");
        assert_ne!(source[0].credential, attempted.credential);
    }
    #[test]
    fn weighted_race_preserves_weight_proportions_and_without_replacement() {
        let source = Arc::new(vec![cand(0, 1, 1000), cand(0, 3, 1000)]);
        let mut first_heavy = 0;
        for _ in 0..5000 {
            let queue = CandidateQueue::weighted(source.clone());
            let weights: Vec<_> = queue.iter().map(|candidate| candidate.weight).collect();
            assert_eq!(weights.len(), 2);
            assert_eq!(weights.iter().sum::<i32>(), 4);
            first_heavy += usize::from(weights[0] == 3);
        }
        assert!(
            (3300..4200).contains(&first_heavy),
            "heavy first {first_heavy}/5000"
        );
    }

    /// 策略解析：未知值退回默认，避免库里出现新值时热路径 panic。
    #[test]
    fn strategy_parse_falls_back_to_default() {
        assert_eq!(
            Strategy::parse(Some("least_latency")),
            Strategy::LeastLatency
        );
        assert_eq!(Strategy::parse(Some("least_usage")), Strategy::LeastUsage);
        assert_eq!(
            Strategy::parse(Some("least_concurrency")),
            Strategy::LeastConcurrency
        );
        assert_eq!(
            Strategy::parse(Some("soonest_reset")),
            Strategy::SoonestReset
        );
        assert_eq!(
            Strategy::parse(Some("nonsense")),
            Strategy::PriorityWeighted
        );
        assert_eq!(Strategy::parse(None), Strategy::PriorityWeighted);
    }

    fn keys(queue: &CandidateQueue) -> Vec<i64> {
        queue.iter().map(|c| c.channel_key_id).collect()
    }

    /// least_usage / least_concurrency：层内按 读数 ÷ 权重 升序；没有读数按 0；
    /// 高优先层读数再大也在前，降级池读数再小也在后。
    #[test]
    fn least_load_orders_by_share_of_weight_within_layer_only() {
        let mut busy_light = cand_with_key(1, 10); // 300 ÷ 1 = 300
        busy_light.weight = 1;
        let mut busy_heavy = cand_with_key(2, 10); // 600 ÷ 3 = 200
        busy_heavy.weight = 3;
        let idle = cand_with_key(3, 10); // 无读数 = 0
        let lower_layer = cand_with_key(4, 0); // 低优先层，读数 0
        let fallback = cand_in_pool(5, 1, 100); // 降级池，读数 0
        let source = Arc::new(vec![fallback, lower_layer, busy_light, busy_heavy, idle]);
        let load = HashMap::from([(1, 300_i64), (2, 600), (4, 0)]);
        for _ in 0..50 {
            assert_eq!(
                keys(&CandidateQueue::by_load(source.clone(), &load)),
                vec![3, 2, 1, 4, 5]
            );
        }
    }

    /// 读数相同（含都为 0）时退回权重抽样：空闲时与 priority_weighted 一样按权重分流，
    /// 而不是永远先给输入序里的第一把 key。
    #[test]
    fn least_load_ties_split_by_weight() {
        let mut light = cand_with_key(1, 0);
        light.weight = 1;
        let mut heavy = cand_with_key(2, 0);
        heavy.weight = 3;
        let source = Arc::new(vec![light, heavy]);
        let load = HashMap::from([(1, 7_i64), (2, 21)]); // 7 ÷ 1 = 21 ÷ 3
        let mut heavy_first = 0;
        for _ in 0..5000 {
            heavy_first +=
                usize::from(keys(&CandidateQueue::by_load(source.clone(), &load))[0] == 2);
        }
        assert!(
            (3300..4200).contains(&heavy_first),
            "heavy first {heavy_first}/5000"
        );
        let idle = HashMap::new();
        let mut heavy_first = 0;
        for _ in 0..5000 {
            heavy_first +=
                usize::from(keys(&CandidateQueue::by_load(source.clone(), &idle))[0] == 2);
        }
        assert!(
            (3300..4200).contains(&heavy_first),
            "idle heavy first {heavy_first}/5000"
        );
    }

    /// 缓存还热的粘性账号被发出时带 warm_affinity，其余不带；缓存里的快照不被改动。
    #[test]
    fn warm_affinity_marks_only_the_sticky_candidate_when_emitted() {
        let source = Arc::new(vec![cand_with_key(1, 0), cand_with_key(2, 0)]);
        let flags = |warm: Option<i64>| -> Vec<(i64, bool)> {
            CandidateQueue::weighted(source.clone())
                .with_warm_key(warm)
                .into_iter()
                .map(|c| (c.channel_key_id, c.warm_affinity))
                .collect()
        };
        assert!(flags(None).iter().all(|(_, warm)| !warm));
        let marked = flags(Some(2));
        assert_eq!(marked.iter().filter(|(_, warm)| *warm).count(), 1);
        assert!(marked.contains(&(2, true)) && marked.contains(&(1, false)));
        assert!(
            flags(Some(99)).iter().all(|(_, warm)| !warm),
            "粘性账号不在候选里就谁也不标"
        );
        assert!(source.iter().all(|c| !c.warm_affinity));
    }

    /// 只有 least_concurrency 的队列发出的候选带 count_in_flight；缓存里的快照不被改动。
    #[test]
    fn counting_queue_marks_emitted_candidates_only() {
        let source = Arc::new(vec![cand_with_key(1, 0), cand_with_key(2, 0)]);
        let plain: Vec<_> = CandidateQueue::by_load(source.clone(), &HashMap::new())
            .into_iter()
            .collect();
        assert!(plain.iter().all(|c| !c.count_in_flight));
        let counted: Vec<_> = CandidateQueue::by_load(source.clone(), &HashMap::new())
            .counting_in_flight()
            .into_iter()
            .collect();
        assert!(counted.iter().all(|c| c.count_in_flight));
        assert!(source.iter().all(|c| !c.count_in_flight));
    }
}
