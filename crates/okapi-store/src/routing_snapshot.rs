//! 全量活跃路由拓扑内存快照（Phase 4）：
//! 一次 SQL 加载全量活跃渠道、密钥（一次性解密）、池成员与出口代理绑定，构建
//! `pool_code -> model -> Vec<EntryIdx>` 倒排索引；网关热路径选路变 O(1) 无锁内存查表
//! （< 20 µs、零 SQL、零缓存失效风暴），且在内存中实时评估 `cooldown_until < now`。

use crate::channels::{
    ChannelCandidate, ChannelStaticConfig, DEFAULT_POOL, EgressMember, ResolvedModel,
    extra_headers_from, responses_native_for, retry_knobs,
};
use crate::error::StoreError;
use chrono::{DateTime, Utc};
use sqlx::PgPool;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[derive(Debug, Clone)]
struct SnapshotEntry {
    candidate: ChannelCandidate,
    cooldown_until: Option<DateTime<Utc>>,
}

/// 不可变路由拓扑快照：可安全放入 `ArcSwap` 供多线程并发无锁读取。
#[derive(Debug)]
pub struct RoutingSnapshot {
    entries: Vec<SnapshotEntry>,
    /// `pool_code -> model -> pre-sorted indices (priority DESC, channel_key_id ASC)`。
    /// 使用嵌套 HashMap 让热路径 `get(pool)?.get(model)` 零堆分配。
    by_pool_model: HashMap<String, HashMap<String, Vec<usize>>>,
    built_at: Instant,
}

/// 构建快照的单条输入（池名、服务模型列表、冷却截止、预解密候选）。
pub type SnapshotItem = (String, Vec<String>, Option<DateTime<Utc>>, ChannelCandidate);

impl RoutingSnapshot {
    /// 从原始条目构建倒排索引与排序好的候选切片（纯内存函数，便于单测）。
    #[must_use]
    pub fn from_entries(items: Vec<SnapshotItem>) -> Self {
        let mut entries = Vec::with_capacity(items.len());
        let mut by_pool_model: HashMap<String, HashMap<String, Vec<usize>>> = HashMap::new();
        for (pool_code, models, cooldown_until, candidate) in items {
            let idx = entries.len();
            entries.push(SnapshotEntry {
                candidate,
                cooldown_until,
            });
            let pool_map = by_pool_model.entry(pool_code).or_default();
            for model in models {
                pool_map.entry(model).or_default().push(idx);
            }
        }
        // 与 `candidates_for_model` SQL 一致：同一池内按 (priority DESC, channel_key_id ASC) 排序。
        for pool_map in by_pool_model.values_mut() {
            for idxs in pool_map.values_mut() {
                idxs.sort_unstable_by(|&a, &b| {
                    let ea = &entries[a].candidate;
                    let eb = &entries[b].candidate;
                    eb.priority
                        .cmp(&ea.priority)
                        .then_with(|| ea.channel_key_id.cmp(&eb.channel_key_id))
                });
            }
        }
        Self {
            entries,
            by_pool_model,
            built_at: Instant::now(),
        }
    }

    #[must_use]
    pub fn age(&self) -> Duration {
        self.built_at.elapsed()
    }

    #[must_use]
    pub fn entry_count(&self) -> usize {
        self.entries.len()
    }

    /// O(1) 内存选路查询：按池链顺序合并候选、去重 `channel_key_id`（靠前池优先）、
    /// 并实时过滤冷却期中的密钥（冷却到期立刻生效，无需等下次刷新）。
    #[must_use]
    pub fn candidates_for_model(
        &self,
        model: &str,
        pools: &[&str],
        now: DateTime<Utc>,
    ) -> Vec<ChannelCandidate> {
        let default_chain = [DEFAULT_POOL];
        let chain: &[&str] = if pools.is_empty() {
            &default_chain
        } else {
            pools
        };
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        for (rank, &pool_code) in chain.iter().enumerate() {
            let Some(idxs) = self
                .by_pool_model
                .get(pool_code)
                .and_then(|pool_map| pool_map.get(model))
            else {
                continue;
            };
            if out.capacity() < out.len() + idxs.len() {
                out.reserve(idxs.len());
                seen.reserve(idxs.len());
            }
            let pool_rank = i32::try_from(rank).unwrap_or(i32::MAX);
            for &idx in idxs {
                let entry = &self.entries[idx];
                if entry.cooldown_until.is_some_and(|until| until >= now) {
                    continue;
                }
                if !seen.insert(entry.candidate.channel_key_id) {
                    continue;
                }
                let mut cand = entry.candidate.clone();
                cand.pool_rank = pool_rank;
                out.push(cand);
            }
        }
        out
    }
}

impl RoutingSnapshot {
    /// 池列表里第一个登记了该型号的池（分组的有序池列表据此为每个型号挑主池）。快照只收启用的渠道
    /// 与 key，所以「登记」= 池里有能服务它的启用渠道；不看冷却截止：一时冷却只影响此刻的候选，
    /// 不改变谁是这个型号的主池、用谁的调度策略。
    #[must_use]
    pub fn first_pool_serving<'a>(&self, model: &str, pools: &[&'a str]) -> Option<&'a str> {
        pools.iter().copied().find(|pool| {
            self.by_pool_model
                .get(*pool)
                .is_some_and(|models| models.contains_key(model))
        })
    }
}

/// 渠道 `models` 与密钥 `model_subset` 求交集（`subset = None` 表示继承渠道全部模型）。
fn served_models(models: &serde_json::Value, subset: Option<&serde_json::Value>) -> Vec<String> {
    let Some(channel_models) = models.as_array() else {
        return Vec::new();
    };
    let subset_set: Option<HashSet<&str>> = subset
        .and_then(serde_json::Value::as_array)
        .map(|arr| arr.iter().filter_map(serde_json::Value::as_str).collect());
    let mut out = Vec::with_capacity(channel_models.len());
    let mut dedup = HashSet::with_capacity(channel_models.len());
    for item in channel_models {
        let Some(name) = item.as_str() else {
            continue;
        };
        if let Some(ref allowed) = subset_set
            && !allowed.contains(name)
        {
            continue;
        }
        if dedup.insert(name) {
            out.push(name.to_owned());
        }
    }
    out
}

#[derive(sqlx::FromRow)]
struct ActiveChannelRow {
    channel_id: i64,
    channel_name: String,
    provider: String,
    api_base: Option<String>,
    models: serde_json::Value,
    priority: i32,
    trust_upstream_usage: bool,
    model_mapping: serde_json::Value,
    thinking_to_content: bool,
    bill_by_response_model: bool,
    strip_request_fields: Option<serde_json::Value>,
    inject_request_fields: Option<serde_json::Value>,
    allowed_clients: Option<serde_json::Value>,
    request_overrides: Option<serde_json::Value>,
    status_code_mapping: Option<serde_json::Value>,
    advanced_routes: Option<serde_json::Value>,
    responses_native: Option<bool>,
    tool_loss_policy: Option<String>,
    api_version: Option<String>,
    aws_region: Option<String>,
    oauth_token_url: Option<String>,
    extensions: Option<serde_json::Value>,
    channel_egress_mode: Option<String>,
    channel_egress_proxy_id: Option<i64>,
    channel_egress_group_code: Option<String>,
    extra_headers: Option<serde_json::Value>,
    capabilities: serde_json::Value,
    cost_milli: i64,
    retry_policy: Option<serde_json::Value>,
}

#[derive(sqlx::FromRow)]
struct ActiveKeyRow {
    channel_key_id: i64,
    channel_id: i64,
    weight: i32,
    max_concurrency: Option<i32>,
    rpm_limit: Option<i32>,
    daily_spend_cap_micro: Option<i64>,
    model_subset: Option<serde_json::Value>,
    cooldown_until: Option<DateTime<Utc>>,
    credential_ciphertext: Vec<u8>,
    key_egress_proxy_id: Option<i64>,
}

#[derive(sqlx::FromRow)]
struct EnabledPoolChannelRow {
    pool_code: String,
    channel_id: i64,
    pool_role: String,
    pool_tags: serde_json::Value,
    pool_model_filter: Option<serde_json::Value>,
    priority_override: Option<i32>,
    weight_override: Option<i32>,
}

#[derive(sqlx::FromRow)]
struct HealthyProxyRow {
    id: i64,
    url_ciphertext: Vec<u8>,
    max_concurrency: Option<i32>,
}

#[derive(sqlx::FromRow)]
struct ProxyGroupMemberRow {
    code: String,
    mode: String,
    proxy_id: Option<i64>,
    priority: Option<i32>,
    weight: Option<i32>,
}

struct EgressDefault {
    mode: String,
    proxy_id: Option<i64>,
    group_code: Option<String>,
}

impl EgressDefault {
    fn from_setting(value: Option<&serde_json::Value>) -> Self {
        let mode = value
            .and_then(|v| v.get("mode"))
            .and_then(serde_json::Value::as_str);
        match mode {
            Some("proxy") => {
                let proxy_id = value
                    .and_then(|v| v.get("proxy_id"))
                    .and_then(|raw| match raw {
                        serde_json::Value::Number(n) => {
                            let s = n.to_string();
                            ((1..=18).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit()))
                                .then(|| s.parse::<i64>().ok())
                                .flatten()
                        }
                        serde_json::Value::String(s)
                            if (1..=18).contains(&s.len())
                                && s.bytes().all(|b| b.is_ascii_digit()) =>
                        {
                            s.parse::<i64>().ok()
                        }
                        _ => None,
                    });
                Self {
                    mode: "proxy".to_owned(),
                    proxy_id,
                    group_code: None,
                }
            }
            Some("group") => Self {
                mode: "group".to_owned(),
                proxy_id: None,
                group_code: value
                    .and_then(|v| v.get("group_code"))
                    .and_then(serde_json::Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned),
            },
            _ => Self {
                mode: "direct".to_owned(),
                proxy_id: None,
                group_code: None,
            },
        }
    }
}

struct ProxyGroupTopology {
    mode: String,
    /// 已按 `(priority DESC, proxy_id ASC)` 排好序的成员列表 `(proxy_id, priority, weight)`。
    members: Vec<(i64, i32, i32)>,
}

#[derive(Clone, Copy)]
enum EgressPlan<'a> {
    Direct,
    Single(i64),
    Rotate(&'a str),
}

fn open_cached(
    cache: &mut HashMap<i64, String>,
    id: i64,
    ciphertext: &[u8],
    master_key: Option<&str>,
) -> Result<String, StoreError> {
    if let Some(plain) = cache.get(&id) {
        return Ok(plain.clone());
    }
    let plain = crate::credential::open(master_key, ciphertext)?;
    cache.insert(id, plain.clone());
    Ok(plain)
}

struct SnapshotInputs {
    channels: Vec<ActiveChannelRow>,
    keys: Vec<ActiveKeyRow>,
    pool_channels: Vec<EnabledPoolChannelRow>,
    egress_default: EgressDefault,
    proxies_by_id: HashMap<i64, HealthyProxyRow>,
    groups: HashMap<String, ProxyGroupTopology>,
}

/// 分表并行拉取活跃渠道、密钥与池绑定（反笛卡尔积）：避免每个渠道的 14 个 JSONB 字段随 `keys × pools` 重复传输与解析。
#[allow(clippy::too_many_lines)]
async fn fetch_snapshot_inputs(pool: &PgPool) -> Result<SnapshotInputs, StoreError> {
    let (channels, keys, pool_channels, healthy_proxies, group_rows, default_setting) =
        tokio::try_join!(
            sqlx::query_as::<_, ActiveChannelRow>(
                r"
                SELECT c.id AS channel_id,
                       c.name AS channel_name,
                       c.provider,
                       c.api_base,
                       c.models,
                       c.priority,
                       c.trust_upstream_usage,
                       c.model_mapping,
                       COALESCE((c.settings ->> 'thinking_to_content')::boolean, false) AS thinking_to_content,
                       COALESCE((c.settings ->> 'bill_by_response_model')::boolean, false) AS bill_by_response_model,
                       c.settings -> 'strip_request_fields' AS strip_request_fields,
                       c.settings -> 'inject_request_fields' AS inject_request_fields,
                       c.settings -> 'allowed_clients' AS allowed_clients,
                       c.settings -> 'request_overrides' AS request_overrides,
                       c.settings -> 'status_code_mapping' AS status_code_mapping,
                       c.settings -> 'advanced_routes' AS advanced_routes,
                       (c.settings ->> 'responses_native')::boolean AS responses_native,
                       NULLIF(c.settings ->> 'tool_loss_policy', '') AS tool_loss_policy,
                       NULLIF(c.settings ->> 'api_version', '') AS api_version,
                       NULLIF(c.settings ->> 'aws_region', '') AS aws_region,
                       NULLIF(c.settings ->> 'oauth_token_url', '') AS oauth_token_url,
                       c.settings -> 'extensions' AS extensions,
                       c.egress_mode AS channel_egress_mode,
                       c.egress_proxy_id AS channel_egress_proxy_id,
                       c.egress_group_code AS channel_egress_group_code,
                       c.settings -> 'extra_headers' AS extra_headers,
                       c.capabilities,
                       GREATEST(COALESCE((c.upstream_unit_cost ->> 'relative_cost_milli')::bigint, 1000), 0) AS cost_milli,
                       c.retry_policy
                FROM channels c
                WHERE c.status = 1 AND c.deleted_at IS NULL
                ",
            )
            .fetch_all(pool),
            sqlx::query_as::<_, ActiveKeyRow>(
                r"
                SELECT ck.id AS channel_key_id,
                       ck.channel_id,
                       ck.weight,
                       ck.max_concurrency,
                       ck.rpm_limit,
                       ck.daily_spend_cap_micro,
                       ck.model_subset,
                       ck.cooldown_until,
                       ck.credential_ciphertext,
                       ck.egress_proxy_id AS key_egress_proxy_id
                FROM channel_keys ck
                JOIN channels c ON c.id = ck.channel_id
                WHERE c.status = 1 AND c.deleted_at IS NULL AND ck.status = 1
                ",
            )
            .fetch_all(pool),
            sqlx::query_as::<_, EnabledPoolChannelRow>(
                r"
                SELECT pc.pool_code,
                       pc.channel_id,
                       pc.role AS pool_role,
                       pc.tags AS pool_tags,
                       pc.model_filter AS pool_model_filter,
                       pc.priority_override,
                       pc.weight_override
                FROM pool_channels pc
                JOIN channels c ON c.id = pc.channel_id
                WHERE c.status = 1 AND c.deleted_at IS NULL AND pc.enabled = true
                ",
            )
            .fetch_all(pool),
            sqlx::query_as::<_, HealthyProxyRow>(
                "SELECT id, url_ciphertext, max_concurrency \
                 FROM proxies \
                 WHERE status = 1 AND (cooldown_until IS NULL OR cooldown_until <= now())",
            )
            .fetch_all(pool),
            sqlx::query_as::<_, ProxyGroupMemberRow>(
                "SELECT g.code, g.mode, m.proxy_id, m.priority, m.weight \
                 FROM proxy_groups g \
                 LEFT JOIN proxy_group_members m ON m.group_code = g.code \
                 ORDER BY g.code, m.priority DESC NULLS LAST, m.proxy_id",
            )
            .fetch_all(pool),
            sqlx::query_scalar::<_, serde_json::Value>(
                "SELECT value FROM settings WHERE key = 'egress_default'",
            )
            .fetch_optional(pool),
        )?;
    let egress_default = EgressDefault::from_setting(default_setting.as_ref());
    let proxies_by_id = healthy_proxies.into_iter().map(|p| (p.id, p)).collect();
    let mut groups: HashMap<String, ProxyGroupTopology> = HashMap::new();
    for row in group_rows {
        let entry = groups
            .entry(row.code)
            .or_insert_with(|| ProxyGroupTopology {
                mode: row.mode,
                members: Vec::new(),
            });
        if let Some(proxy_id) = row.proxy_id {
            entry
                .members
                .push((proxy_id, row.priority.unwrap_or(0), row.weight.unwrap_or(1)));
        }
    }
    Ok(SnapshotInputs {
        channels,
        keys,
        pool_channels,
        egress_default,
        proxies_by_id,
        groups,
    })
}

/// 按 `channel_egress + egress_pick(healthy_only = true)` 口径判定出口计划；无可用健康出口返回 `None`。
fn plan_egress<'a>(
    ch: &'a ParsedChannel,
    key_egress_proxy_id: Option<i64>,
    default: &'a EgressDefault,
    proxies: &HashMap<i64, HealthyProxyRow>,
    groups: &HashMap<String, ProxyGroupTopology>,
) -> Option<EgressPlan<'a>> {
    let (eff_mode, eff_proxy_id, eff_group_code) = match ch.channel_egress_mode.as_deref() {
        Some(mode) => (
            mode,
            ch.channel_egress_proxy_id,
            ch.channel_egress_group_code.as_deref(),
        ),
        None => (
            default.mode.as_str(),
            default.proxy_id,
            default.group_code.as_deref(),
        ),
    };
    match eff_mode {
        "direct" => Some(EgressPlan::Direct),
        "proxy" => eff_proxy_id
            .filter(|id| proxies.contains_key(id))
            .map(EgressPlan::Single),
        "group" => {
            let code = eff_group_code?;
            let group = groups.get(code)?;
            match group.mode.as_str() {
                "pinned" => {
                    let pid = key_egress_proxy_id?;
                    (proxies.contains_key(&pid)
                        && group.members.iter().any(|(id, _, _)| *id == pid))
                    .then_some(EgressPlan::Single(pid))
                }
                "rotate" => group
                    .members
                    .iter()
                    .any(|(id, _, _)| proxies.contains_key(id))
                    .then_some(EgressPlan::Rotate(code)),
                _ => None,
            }
        }
        _ => None,
    }
}

struct ResolvedEgress {
    proxy_url: Option<String>,
    proxy_id: Option<i64>,
    max_concurrency: Option<i32>,
    rotation: Option<Arc<[EgressMember]>>,
}

#[derive(Default)]
struct EgressDecryptCache {
    proxies: HashMap<i64, String>,
    rotations: HashMap<String, Arc<[EgressMember]>>,
}

fn resolve_row_egress(
    plan: EgressPlan<'_>,
    proxies: &HashMap<i64, HealthyProxyRow>,
    groups: &HashMap<String, ProxyGroupTopology>,
    cache: &mut EgressDecryptCache,
    master_key: Option<&str>,
) -> Result<Option<ResolvedEgress>, StoreError> {
    match plan {
        EgressPlan::Direct => Ok(Some(ResolvedEgress {
            proxy_url: None,
            proxy_id: None,
            max_concurrency: None,
            rotation: None,
        })),
        EgressPlan::Single(pid) => {
            let proxy = &proxies[&pid];
            let url = open_cached(&mut cache.proxies, pid, &proxy.url_ciphertext, master_key)?;
            Ok(Some(ResolvedEgress {
                proxy_url: Some(url),
                proxy_id: Some(pid),
                max_concurrency: proxy.max_concurrency,
                rotation: None,
            }))
        }
        EgressPlan::Rotate(code) => {
            let members = if let Some(cached) = cache.rotations.get(code) {
                Arc::clone(cached)
            } else {
                let mut built = Vec::new();
                for &(pid, priority, weight) in &groups[code].members {
                    let Some(proxy) = proxies.get(&pid) else {
                        continue;
                    };
                    let url =
                        open_cached(&mut cache.proxies, pid, &proxy.url_ciphertext, master_key)?;
                    built.push(EgressMember {
                        proxy_id: pid,
                        url,
                        priority,
                        weight,
                        max_concurrency: proxy.max_concurrency,
                    });
                }
                let arc: Arc<[EgressMember]> = Arc::from(built);
                cache.rotations.insert(code.to_owned(), Arc::clone(&arc));
                arc
            };
            let Some(first) = members.first() else {
                return Ok(None);
            };
            Ok(Some(ResolvedEgress {
                proxy_url: Some(first.url.clone()),
                proxy_id: Some(first.proxy_id),
                max_concurrency: first.max_concurrency,
                rotation: Some(members),
            }))
        }
    }
}

fn parse_string_list_setting(
    raw: Option<serde_json::Value>,
    channel_id: i64,
    setting_name: &'static str,
) -> Vec<String> {
    raw.and_then(|v| {
        if v.is_null() {
            return Some(Vec::new());
        }
        serde_json::from_value(v)
            .inspect_err(|error| {
                tracing::warn!(channel_id, setting = setting_name, %error, "channel setting is not a string list; ignored");
            })
            .ok()
    })
    .unwrap_or_default()
}

#[allow(clippy::struct_excessive_bools)]
struct ParsedChannel {
    channel_id: i64,
    channel_name: String,
    provider: String,
    api_base: Option<String>,
    models: serde_json::Value,
    priority: i32,
    trust_upstream_usage: bool,
    model_mapping: serde_json::Value,
    thinking_to_content: bool,
    bill_by_response_model: bool,
    strip_request_fields: Vec<String>,
    inject_request_fields: serde_json::Map<String, serde_json::Value>,
    allowed_clients: Vec<String>,
    request_overrides: serde_json::Value,
    status_code_mapping: serde_json::Value,
    advanced_routes: serde_json::Value,
    responses_native: bool,
    tool_loss_policy: Option<String>,
    api_version: Option<String>,
    aws_region: Option<String>,
    oauth_token_url: Option<String>,
    extensions: serde_json::Value,
    channel_egress_mode: Option<String>,
    channel_egress_proxy_id: Option<i64>,
    channel_egress_group_code: Option<String>,
    extra_headers: Vec<(String, String)>,
    capabilities: serde_json::Value,
    cost_milli: i64,
    same_key_retries: i16,
    first_output_timeout_secs: u64,
}

impl ParsedChannel {
    fn from_row(r: ActiveChannelRow) -> Self {
        let responses_native = responses_native_for(&r.provider, r.responses_native);
        let (same_key_retries, first_output_timeout_secs) = retry_knobs(r.retry_policy.as_ref());
        let allowed_clients =
            parse_string_list_setting(r.allowed_clients, r.channel_id, "allowed_clients");
        let strip_request_fields =
            parse_string_list_setting(r.strip_request_fields, r.channel_id, "strip_request_fields");
        Self {
            channel_id: r.channel_id,
            channel_name: r.channel_name,
            provider: r.provider,
            api_base: r.api_base,
            models: r.models,
            priority: r.priority,
            trust_upstream_usage: r.trust_upstream_usage,
            model_mapping: r.model_mapping,
            thinking_to_content: r.thinking_to_content,
            bill_by_response_model: r.bill_by_response_model,
            strip_request_fields,
            inject_request_fields: r
                .inject_request_fields
                .and_then(|v| v.as_object().cloned())
                .unwrap_or_default(),
            allowed_clients,
            request_overrides: r.request_overrides.unwrap_or(serde_json::Value::Null),
            status_code_mapping: r.status_code_mapping.unwrap_or(serde_json::Value::Null),
            advanced_routes: r.advanced_routes.unwrap_or(serde_json::Value::Null),
            responses_native,
            tool_loss_policy: r.tool_loss_policy,
            api_version: r.api_version,
            aws_region: r.aws_region,
            oauth_token_url: r.oauth_token_url,
            extensions: r.extensions.unwrap_or_default(),
            channel_egress_mode: r.channel_egress_mode,
            channel_egress_proxy_id: r.channel_egress_proxy_id,
            channel_egress_group_code: r.channel_egress_group_code,
            extra_headers: extra_headers_from(r.extra_headers),
            capabilities: r.capabilities,
            cost_milli: r.cost_milli,
            same_key_retries,
            first_output_timeout_secs,
        }
    }
    fn to_static_config(
        &self,
        pool_role: String,
        pool_tags: Vec<String>,
        pool_model_filter: Option<Vec<String>>,
    ) -> ChannelStaticConfig {
        ChannelStaticConfig {
            channel_name: self.channel_name.clone(),
            provider: self.provider.clone(),
            api_base: self.api_base.clone(),
            model_mapping: self.model_mapping.clone(),
            strip_request_fields: self.strip_request_fields.clone(),
            allowed_clients: self.allowed_clients.clone(),
            inject_request_fields: self.inject_request_fields.clone(),
            request_overrides: self.request_overrides.clone(),
            status_code_mapping: self.status_code_mapping.clone(),
            advanced_routes: self.advanced_routes.clone(),
            tool_loss_policy: self.tool_loss_policy.clone(),
            api_version: self.api_version.clone(),
            aws_region: self.aws_region.clone(),
            oauth_token_url: self.oauth_token_url.clone(),
            extensions: self.extensions.clone(),
            extra_headers: self.extra_headers.clone(),
            capabilities: self.capabilities.clone(),
            pool_role,
            pool_tags,
            pool_model_filter,
        }
    }
}

struct ParsedPoolChannel {
    pool_code: String,
    priority_override: Option<i32>,
    weight_override: Option<i32>,
    /// 该 `(channel, pool)` 组合下全部密钥共享的不可变静态配置，构建候选时仅增加一次 `Arc` 引用计数。
    config: Arc<ChannelStaticConfig>,
}

fn build_candidate(
    ch: &ParsedChannel,
    key: &ActiveKeyRow,
    pc: &ParsedPoolChannel,
    credential: String,
    egress: &ResolvedEgress,
) -> ChannelCandidate {
    ChannelCandidate {
        channel_id: ch.channel_id,
        channel_key_id: key.channel_key_id,
        config: Arc::clone(&pc.config),
        credential,
        priority: pc.priority_override.unwrap_or(ch.priority),
        weight: pc.weight_override.unwrap_or(key.weight),
        trust_upstream_usage: ch.trust_upstream_usage,
        max_concurrency: key.max_concurrency,
        rpm_limit: key.rpm_limit,
        daily_spend_cap_micro: key.daily_spend_cap_micro,
        thinking_to_content: ch.thinking_to_content,
        bill_by_response_model: ch.bill_by_response_model,
        responses_native: ch.responses_native,
        proxy_url: egress.proxy_url.clone(),
        egress_proxy_id: egress.proxy_id,
        egress_max_concurrency: egress.proxy_id.and(egress.max_concurrency),
        egress_rotation: egress.rotation.clone(),
        cost_milli: ch.cost_milli,
        same_key_retries: ch.same_key_retries,
        first_output_timeout_secs: ch.first_output_timeout_secs,
        pool_rank: 0,
        count_in_flight: false,
        warm_affinity: false,
    }
}

/// 分表并行拉取全站活跃渠道、密钥、池成员与健康代理拓扑，每渠道仅解析一次 JSONB 配置、每把密钥仅解密一次，
/// 消除 `channels × keys × pools` 笛卡尔积 SQL 传输与重复 JSON 解析。
#[allow(clippy::too_many_lines)]
pub async fn load_routing_snapshot(
    pool: &PgPool,
    master_key: Option<&str>,
) -> Result<RoutingSnapshot, StoreError> {
    let inputs = fetch_snapshot_inputs(pool).await?;
    let channels_by_id: HashMap<i64, ParsedChannel> = inputs
        .channels
        .into_iter()
        .map(|row| (row.channel_id, ParsedChannel::from_row(row)))
        .collect();
    let mut pools_by_channel: HashMap<i64, Vec<ParsedPoolChannel>> = HashMap::new();
    for row in inputs.pool_channels {
        let Some(ch) = channels_by_id.get(&row.channel_id) else {
            continue;
        };
        let pool_tags: Vec<String> = serde_json::from_value(row.pool_tags).unwrap_or_default();
        let pool_model_filter: Option<Vec<String>> = row
            .pool_model_filter
            .and_then(|v| serde_json::from_value(v).ok());
        let config = Arc::new(ch.to_static_config(row.pool_role, pool_tags, pool_model_filter));
        pools_by_channel
            .entry(row.channel_id)
            .or_default()
            .push(ParsedPoolChannel {
                pool_code: row.pool_code,
                priority_override: row.priority_override,
                weight_override: row.weight_override,
                config,
            });
    }

    let mut egress_cache = EgressDecryptCache::default();
    let mut items = Vec::with_capacity(inputs.keys.len());
    let mut candidate_rows = 0_usize;
    let mut first_row_error: Option<StoreError> = None;

    for key in inputs.keys {
        let Some(ch) = channels_by_id.get(&key.channel_id) else {
            continue;
        };
        let Some(memberships) = pools_by_channel.get(&key.channel_id) else {
            continue;
        };
        let Some(plan) = plan_egress(
            ch,
            key.key_egress_proxy_id,
            &inputs.egress_default,
            &inputs.proxies_by_id,
            &inputs.groups,
        ) else {
            continue;
        };
        let models = served_models(&ch.models, key.model_subset.as_ref());
        if models.is_empty() {
            continue;
        }
        candidate_rows += memberships.len();
        // 故障隔离：单把损坏/密文不可解的密钥不得拖垮全站健康渠道快照；仅当所有活跃行全部失败
        // （例如全局 master_key 缺失或配错）时才 fail-closed 向上报错。
        // `inputs.keys` 按主键去重，每把密钥仅解密一次，无需额外缓存克隆。
        let credential = match crate::credential::open(master_key, &key.credential_ciphertext) {
            Ok(cred) => cred,
            Err(error) => {
                tracing::error!(
                    channel_id = ch.channel_id,
                    channel_key_id = key.channel_key_id,
                    %error,
                    "skipping unreadable channel key credential in routing snapshot"
                );
                first_row_error.get_or_insert(error);
                continue;
            }
        };
        let is_rotate = matches!(plan, EgressPlan::Rotate(_));
        let egress = match resolve_row_egress(
            plan,
            &inputs.proxies_by_id,
            &inputs.groups,
            &mut egress_cache,
            master_key,
        ) {
            Ok(Some(egress)) => egress,
            Ok(None) => continue,
            Err(error) => {
                let msg = if is_rotate {
                    "skipping channel key with unreadable rotation egress in routing snapshot"
                } else {
                    "skipping channel key with unreadable egress credential in routing snapshot"
                };
                tracing::error!(
                    channel_id = ch.channel_id,
                    channel_key_id = key.channel_key_id,
                    %error,
                    "{msg}"
                );
                first_row_error.get_or_insert(error);
                continue;
            }
        };
        for pc in memberships {
            let candidate = build_candidate(ch, &key, pc, credential.clone(), &egress);
            items.push((
                pc.pool_code.clone(),
                models.clone(),
                key.cooldown_until,
                candidate,
            ));
        }
    }
    if candidate_rows > 0
        && items.is_empty()
        && let Some(err) = first_row_error
    {
        return Err(err);
    }
    Ok(RoutingSnapshot::from_entries(items))
}

/// 全量活跃模型目录与别名规则的内存快照（Wave 2）：
/// 消除 `CacheInvalidation::Models` 失效瞬间百级模型并发穿透与未知模型请求导致的 PG `model_aliases LIKE` 全扫。
#[derive(Debug)]
pub struct ModelCatalogSnapshot {
    models: HashMap<String, ResolvedModel>,
    /// 全部启用别名的精确映射（`pattern -> target_model`），优先级高于通配。
    exact_aliases: HashMap<String, String>,
    /// 含 `*` 通配符的启用别名，已按 PG 侧 `priority DESC, pattern ASC` 排好序。
    wildcard_aliases: Vec<(String, String)>,
    built_at: Instant,
}

/// 零分配 O(N+M) 星号通配匹配：仅 `*` 匹配任意 0+ 字符，其余字符（含 `%`/`_`/`\`）按字面匹配；
/// 因 UTF-8 自同步性质且 `*`（0x2A）永不出现在多字节序列内部，按字节双指针与按字符完全等价。
fn wildcard_match(pattern: &str, text: &str) -> bool {
    let p = pattern.as_bytes();
    let t = text.as_bytes();
    let (mut pat_idx, mut txt_idx) = (0, 0);
    let mut star_pat: Option<usize> = None;
    let mut star_txt = 0;

    while txt_idx < t.len() {
        if pat_idx < p.len() && p[pat_idx] == b'*' {
            star_pat = Some(pat_idx);
            pat_idx += 1;
            star_txt = txt_idx;
        } else if pat_idx < p.len() && p[pat_idx] == t[txt_idx] {
            pat_idx += 1;
            txt_idx += 1;
        } else if let Some(sp) = star_pat {
            pat_idx = sp + 1;
            star_txt += 1;
            txt_idx = star_txt;
        } else {
            return false;
        }
    }
    while pat_idx < p.len() && p[pat_idx] == b'*' {
        pat_idx += 1;
    }
    pat_idx == p.len()
}

impl ModelCatalogSnapshot {
    /// 从已按 `priority DESC, pattern ASC` 排序的启用别名与活跃模型列表构建内存索引。
    #[must_use]
    pub fn from_parts(models: Vec<ResolvedModel>, aliases: Vec<(String, String)>) -> Self {
        let mut model_map = HashMap::with_capacity(models.len());
        for m in models {
            model_map.insert(m.canonical.clone(), m);
        }
        let mut exact_aliases = HashMap::with_capacity(aliases.len());
        let mut wildcard_aliases = Vec::new();
        for (pattern, target) in aliases {
            exact_aliases
                .entry(pattern.clone())
                .or_insert_with(|| target.clone());
            if pattern.contains('*') {
                wildcard_aliases.push((pattern, target));
            }
        }
        Self {
            models: model_map,
            exact_aliases,
            wildcard_aliases,
            built_at: Instant::now(),
        }
    }

    #[must_use]
    pub fn age(&self) -> Duration {
        self.built_at.elapsed()
    }

    #[must_use]
    pub fn model_count(&self) -> usize {
        self.models.len()
    }

    /// 与 [`crate::channels::resolve_model`] SQL 严格同语义：
    /// 1. 活跃模型真名直命中优先（O(1)）；
    /// 2. 否则按别名优先级（精确 > 通配，同级 `priority DESC, pattern ASC`）选出唯一最高优别名；
    ///    若该别名指向未启用/不存在模型，直接返回 `None`（与 PG `LIMIT 1` 子查询一致，不越级降落到低优通配）。
    #[must_use]
    pub fn resolve(&self, requested: &str) -> Option<ResolvedModel> {
        if let Some(direct) = self.models.get(requested) {
            return Some(direct.clone());
        }
        if let Some(target) = self.exact_aliases.get(requested) {
            return self.models.get(target).cloned();
        }
        for (pattern, target) in &self.wildcard_aliases {
            if wildcard_match(pattern, requested) {
                return self.models.get(target).cloned();
            }
        }
        None
    }
}

#[derive(sqlx::FromRow)]
struct ActiveModelDb {
    canonical: String,
    max_output: Option<i32>,
    fallback_models: serde_json::Value,
}

/// 并行拉取全部启用模型与启用别名，构建无锁内存目录快照（通常 < 1 ms）。
pub async fn load_model_catalog_snapshot(
    pool: &PgPool,
) -> Result<ModelCatalogSnapshot, StoreError> {
    let (model_rows, aliases) = tokio::try_join!(
        sqlx::query_as::<_, ActiveModelDb>(
            "SELECT model_name AS canonical, max_output, fallback_models \
             FROM models WHERE status = 1",
        )
        .fetch_all(pool),
        sqlx::query_as::<_, (String, String)>(
            "SELECT pattern, target_model FROM model_aliases \
             WHERE enabled ORDER BY priority DESC, pattern ASC",
        )
        .fetch_all(pool),
    )?;
    let models = model_rows
        .into_iter()
        .map(|r| ResolvedModel {
            canonical: r.canonical,
            max_output: r.max_output,
            fallback_models: serde_json::from_value(r.fallback_models).unwrap_or_default(),
        })
        .collect();
    Ok(ModelCatalogSnapshot::from_parts(models, aliases))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeDelta;
    use serde_json::json;

    fn sample_candidate(channel_id: i64, key_id: i64, priority: i32) -> ChannelCandidate {
        ChannelCandidate {
            channel_id,
            channel_key_id: key_id,
            config: Arc::new(ChannelStaticConfig {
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

    #[test]
    fn snapshot_orders_by_pool_chain_priority_dedups_keys_and_evaluates_live_cooldown() {
        let now = Utc::now();
        let cooled = Some(now + TimeDelta::seconds(30));
        let expired = Some(now - TimeDelta::seconds(1));

        let snap = RoutingSnapshot::from_entries(vec![
            (
                "primary".to_owned(),
                vec!["gpt-5".to_owned()],
                None,
                sample_candidate(1, 10, 5),
            ),
            (
                "primary".to_owned(),
                vec!["gpt-5".to_owned()],
                expired,
                sample_candidate(2, 20, 10),
            ),
            (
                "primary".to_owned(),
                vec!["gpt-5".to_owned()],
                cooled,
                sample_candidate(3, 30, 99),
            ),
            // 同一 key 也在 fallback 池里，主池命中后不得重复出现
            (
                "fallback".to_owned(),
                vec!["gpt-5".to_owned()],
                None,
                sample_candidate(1, 10, 100),
            ),
            (
                "fallback".to_owned(),
                vec!["gpt-5".to_owned()],
                None,
                sample_candidate(4, 40, 1),
            ),
        ]);

        let got = snap.candidates_for_model("gpt-5", &["primary", "fallback"], now);
        let summary: Vec<(i64, i32, i32)> = got
            .iter()
            .map(|c| (c.channel_key_id, c.pool_rank, c.priority))
            .collect();
        // primary 内 priority DESC: key 20 (prio 10, expired cooldown) -> key 10 (prio 5); key 30 被冷却跳过;
        // fallback 内 key 10 去重跳过 -> key 40 (pool_rank 1)
        assert_eq!(summary, vec![(20, 0, 10), (10, 0, 5), (40, 1, 1)]);

        // 31 秒后 key 30 冷却自然到期，无需重新加载快照即可被选出
        let later = snap.candidates_for_model(
            "gpt-5",
            &["primary", "fallback"],
            now + TimeDelta::seconds(31),
        );
        assert_eq!(later[0].channel_key_id, 30);
    }

    #[test]
    fn served_models_intersects_channel_models_with_optional_subset() {
        let models = json!(["gpt-5", "claude-4", "gpt-5"]);
        assert_eq!(served_models(&models, None), vec!["gpt-5", "claude-4"]);
        let subset = json!(["claude-4", "unknown"]);
        assert_eq!(served_models(&models, Some(&subset)), vec!["claude-4"]);
    }

    #[test]
    fn empty_pool_chain_falls_back_to_default_pool() {
        let snap = RoutingSnapshot::from_entries(vec![(
            DEFAULT_POOL.to_owned(),
            vec!["gpt-5".to_owned()],
            None,
            sample_candidate(1, 1, 1),
        )]);
        let got = snap.candidates_for_model("gpt-5", &[], Utc::now());
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].channel_key_id, 1);
    }

    #[test]
    fn model_catalog_matches_pg_precedence_and_literal_like_escapes() {
        let model = |name: &str, max_output: Option<i32>| ResolvedModel {
            canonical: name.to_owned(),
            max_output,
            fallback_models: Vec::new(),
        };
        let catalog = ModelCatalogSnapshot::from_parts(
            vec![
                model("gpt-5", Some(16_384)),
                model("claude-4", Some(8_192)),
                model("gpt-underscore", Some(4_096)),
            ],
            vec![
                // 已按 priority DESC, pattern ASC 排好序
                ("gpt-5".to_owned(), "claude-4".to_owned()),
                ("dead-exact".to_owned(), "inactive-target".to_owned()),
                ("dead-*".to_owned(), "gpt-5".to_owned()),
                ("gpt_4*".to_owned(), "gpt-underscore".to_owned()),
                ("claude-*".to_owned(), "claude-4".to_owned()),
                ("a**b*c".to_owned(), "gpt-5".to_owned()),
            ],
        );

        // 1. 活跃模型真名直命中优先于同名精确别名
        assert_eq!(catalog.resolve("gpt-5").unwrap().canonical, "gpt-5");
        assert_eq!(catalog.resolve("gpt-5").unwrap().max_output, Some(16_384));

        // 2. 精确别名即使指向停用模型也阻断低优通配（对齐 PG LIMIT 1 子查询）
        assert!(catalog.resolve("dead-exact").is_none());
        assert_eq!(catalog.resolve("dead-other").unwrap().canonical, "gpt-5");

        // 3. `_` / `%` / `\` 按字面匹配，仅 `*` 作通配符
        assert_eq!(
            catalog.resolve("gpt_4o").unwrap().canonical,
            "gpt-underscore"
        );
        assert!(catalog.resolve("gpt-4o").is_none());

        // 4. 正常通配与多星号/UTF-8 匹配
        assert_eq!(
            catalog.resolve("claude-sonnet-4").unwrap().canonical,
            "claude-4"
        );
        assert_eq!(catalog.resolve("a中b文c").unwrap().canonical, "gpt-5");
        assert!(catalog.resolve("unknown-model").is_none());
    }

    #[test]
    fn egress_default_parses_direct_numeric_and_string_proxy_and_group() {
        let direct = EgressDefault::from_setting(None);
        assert_eq!(direct.mode, "direct");
        assert_eq!(direct.proxy_id, None);
        assert_eq!(direct.group_code, None);

        let num_proxy =
            EgressDefault::from_setting(Some(&json!({"mode": "proxy", "proxy_id": 42})));
        assert_eq!(num_proxy.mode, "proxy");
        assert_eq!(num_proxy.proxy_id, Some(42));

        let str_proxy =
            EgressDefault::from_setting(Some(&json!({"mode": "proxy", "proxy_id": "108"})));
        assert_eq!(str_proxy.mode, "proxy");
        assert_eq!(str_proxy.proxy_id, Some(108));

        let group =
            EgressDefault::from_setting(Some(&json!({"mode": "group", "group_code": "us-rot"})));
        assert_eq!(group.mode, "group");
        assert_eq!(group.group_code.as_deref(), Some("us-rot"));

        let empty_group =
            EgressDefault::from_setting(Some(&json!({"mode": "group", "group_code": ""})));
        assert_eq!(empty_group.group_code, None);
    }

    #[test]
    fn candidates_share_static_config_arc_and_cow_on_config_mut() {
        let now = Utc::now();
        let snap = RoutingSnapshot::from_entries(vec![(
            "default".to_owned(),
            vec!["gpt-5".to_owned()],
            None,
            sample_candidate(1, 10, 5),
        )]);
        let first = snap.candidates_for_model("gpt-5", &["default"], now);
        let mut second = snap.candidates_for_model("gpt-5", &["default"], now);
        assert!(Arc::ptr_eq(&first[0].config, &second[0].config));
        assert_eq!(first[0].provider, "openai");

        second[0].config_mut().provider = "anthropic".to_owned();
        assert!(!Arc::ptr_eq(&first[0].config, &second[0].config));
        assert_eq!(first[0].provider, "openai");
        assert_eq!(second[0].provider, "anthropic");
    }
}
