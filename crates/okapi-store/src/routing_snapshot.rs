//! 全量活跃路由拓扑内存快照（Phase 4）：
//! 一次 SQL 加载全量活跃渠道、密钥（一次性解密）、池成员与出口代理绑定，构建
//! `pool_code -> model -> Vec<EntryIdx>` 倒排索引；网关热路径选路变 O(1) 无锁内存查表
//! （< 20 µs、零 SQL、零缓存失效风暴），且在内存中实时评估 `cooldown_until < now`。

use crate::channels::{
    ChannelCandidate, DEFAULT_POOL, extra_headers_from, responses_native_for, retry_knobs,
    rotation_members,
};
use crate::egress::Resolved;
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
struct SnapshotRow {
    pool_code: String,
    pool_role: String,
    pool_tags: serde_json::Value,
    pool_model_filter: Option<serde_json::Value>,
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
    egress_mode: String,
    egress_proxy_id: Option<i64>,
    egress_url: Option<Vec<u8>>,
    egress_max_concurrency: Option<i32>,
    egress_members: Option<serde_json::Value>,
    extra_headers: Option<serde_json::Value>,
    capabilities: serde_json::Value,
    cost_milli: i64,
    retry_policy: Option<serde_json::Value>,
    channel_key_id: i64,
    weight: i32,
    max_concurrency: Option<i32>,
    rpm_limit: Option<i32>,
    daily_spend_cap_micro: Option<i64>,
    model_subset: Option<serde_json::Value>,
    cooldown_until: Option<DateTime<Utc>>,
    credential_ciphertext: Vec<u8>,
}

/// 单条 SQL 拉取全站活跃渠道 × 密钥 × 启用的池成员拓扑，一次性解密并建立内存倒排索引。
#[allow(clippy::too_many_lines)]
pub async fn load_routing_snapshot(
    pool: &PgPool,
    master_key: Option<&str>,
) -> Result<RoutingSnapshot, StoreError> {
    let rows = sqlx::query_as::<_, SnapshotRow>(
        r"
        SELECT pc.pool_code,
               pc.role AS pool_role,
               pc.tags AS pool_tags,
               pc.model_filter AS pool_model_filter,
               c.id AS channel_id,
               c.name AS channel_name,
               c.provider,
               c.api_base,
               c.models,
               COALESCE(pc.priority_override, c.priority) AS priority,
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
               ep.mode AS egress_mode,
               ep.proxy_id AS egress_proxy_id,
               ep.url_ciphertext AS egress_url,
               ep.max_concurrency AS egress_max_concurrency,
               rot.members AS egress_members,
               c.settings -> 'extra_headers' AS extra_headers,
               c.capabilities,
               GREATEST(COALESCE((c.upstream_unit_cost ->> 'relative_cost_milli')::bigint, 1000), 0) AS cost_milli,
               c.retry_policy,
               ck.id AS channel_key_id,
               COALESCE(pc.weight_override, ck.weight) AS weight,
               ck.max_concurrency,
               ck.rpm_limit,
               ck.daily_spend_cap_micro,
               ck.model_subset,
               ck.cooldown_until,
               ck.credential_ciphertext
        FROM channels c
        JOIN channel_keys ck ON ck.channel_id = c.id
        JOIN pool_channels pc ON pc.channel_id = c.id AND pc.enabled = true
        CROSS JOIN LATERAL egress_pick(c.id, ck.id, true) ep
        LEFT JOIN LATERAL (
            SELECT json_agg(json_build_object(
                       'id', p.id, 'url', encode(p.url_ciphertext, 'hex'),
                       'priority', m.priority, 'weight', m.weight,
                       'max_concurrency', p.max_concurrency)
                   ORDER BY m.priority DESC, p.id) AS members
            FROM channel_egress e
            JOIN proxy_groups g ON g.code = e.group_code AND g.mode = 'rotate'
            JOIN proxy_group_members m ON m.group_code = g.code
            JOIN proxies p ON p.id = m.proxy_id
            WHERE e.channel_id = c.id AND e.mode = 'group' AND p.status = 1
              AND (p.cooldown_until IS NULL OR p.cooldown_until <= now())
        ) rot ON true
        WHERE c.status = 1
          AND c.deleted_at IS NULL
          AND ck.status = 1
          AND (ep.mode = 'direct' OR ep.proxy_id IS NOT NULL)
        ",
    )
    .fetch_all(pool)
    .await?;

    let mut items = Vec::with_capacity(rows.len());
    let mut candidate_rows = 0_usize;
    let mut first_row_error: Option<StoreError> = None;
    for r in rows {
        let models = served_models(&r.models, r.model_subset.as_ref());
        if models.is_empty() {
            continue;
        }
        candidate_rows += 1;
        // 故障隔离：单把损坏/密文不可解的密钥不得拖垮全站健康渠道快照；仅当所有活跃行全部失败
        // （例如全局 master_key 缺失或配错）时才 fail-closed 向上报错。
        let credential = match crate::credential::open(master_key, &r.credential_ciphertext) {
            Ok(cred) => cred,
            Err(error) => {
                tracing::error!(
                    channel_id = r.channel_id,
                    channel_key_id = r.channel_key_id,
                    %error,
                    "skipping unreadable channel key credential in routing snapshot"
                );
                first_row_error.get_or_insert(error);
                continue;
            }
        };
        let responses_native = responses_native_for(&r.provider, r.responses_native);
        let (same_key_retries, first_output_timeout_secs) = retry_knobs(r.retry_policy.as_ref());
        let (proxy_url, egress_proxy_id) = match crate::egress::resolved(
            master_key,
            &r.egress_mode,
            r.egress_proxy_id,
            r.egress_url.as_deref(),
        ) {
            Ok(Resolved::Proxy { id, url }) => (Some(url), Some(id)),
            Ok(Resolved::Direct | Resolved::Unavailable) => (None, None),
            Err(error) => {
                tracing::error!(
                    channel_id = r.channel_id,
                    channel_key_id = r.channel_key_id,
                    %error,
                    "skipping channel key with unreadable egress credential in routing snapshot"
                );
                first_row_error.get_or_insert(error);
                continue;
            }
        };
        let egress_rotation = match r
            .egress_members
            .map(|members| rotation_members(master_key, members))
            .transpose()
        {
            Ok(members) => members.filter(|m| !m.is_empty()).map(Arc::from),
            Err(error) => {
                tracing::error!(
                    channel_id = r.channel_id,
                    channel_key_id = r.channel_key_id,
                    %error,
                    "skipping channel key with unreadable rotation egress in routing snapshot"
                );
                first_row_error.get_or_insert(error);
                continue;
            }
        };
        let pool_tags: Vec<String> = serde_json::from_value(r.pool_tags).unwrap_or_default();
        let pool_model_filter: Option<Vec<String>> = r
            .pool_model_filter
            .and_then(|v| serde_json::from_value(v).ok());
        let allowed_clients: Vec<String> = r
            .allowed_clients
            .and_then(|v| {
                if v.is_null() {
                    return Some(Vec::new());
                }
                serde_json::from_value(v)
                    .inspect_err(|error| {
                        tracing::warn!(channel_id = r.channel_id, %error, "settings.allowed_clients is not a string list; ignored");
                    })
                    .ok()
            })
            .unwrap_or_default();
        let strip_request_fields = r
            .strip_request_fields
            .and_then(|v| {
                serde_json::from_value(v)
                    .inspect_err(|error| {
                        tracing::warn!(channel_id = r.channel_id, %error, "settings.strip_request_fields is not a string list; ignored");
                    })
                    .ok()
            })
            .unwrap_or_default();
        let candidate = ChannelCandidate {
            api_version: r.api_version,
            aws_region: r.aws_region,
            oauth_token_url: r.oauth_token_url,
            extensions: r.extensions.unwrap_or_default(),
            proxy_url,
            egress_proxy_id,
            egress_max_concurrency: egress_proxy_id.and(r.egress_max_concurrency),
            egress_rotation,
            extra_headers: extra_headers_from(r.extra_headers),
            channel_id: r.channel_id,
            channel_key_id: r.channel_key_id,
            channel_name: r.channel_name,
            provider: r.provider,
            api_base: r.api_base,
            credential,
            priority: r.priority,
            weight: r.weight,
            trust_upstream_usage: r.trust_upstream_usage,
            max_concurrency: r.max_concurrency,
            rpm_limit: r.rpm_limit,
            daily_spend_cap_micro: r.daily_spend_cap_micro,
            model_mapping: r.model_mapping,
            thinking_to_content: r.thinking_to_content,
            bill_by_response_model: r.bill_by_response_model,
            strip_request_fields,
            allowed_clients,
            inject_request_fields: r
                .inject_request_fields
                .and_then(|v| v.as_object().cloned())
                .unwrap_or_default(),
            request_overrides: r.request_overrides.unwrap_or(serde_json::Value::Null),
            status_code_mapping: r.status_code_mapping.unwrap_or(serde_json::Value::Null),
            advanced_routes: r.advanced_routes.unwrap_or(serde_json::Value::Null),
            responses_native,
            tool_loss_policy: r.tool_loss_policy,
            capabilities: r.capabilities,
            cost_milli: r.cost_milli,
            same_key_retries,
            first_output_timeout_secs,
            pool_rank: 0,
            pool_role: r.pool_role,
            pool_tags,
            pool_model_filter,
            count_in_flight: false,
            warm_affinity: false,
        };
        items.push((r.pool_code, models, r.cooldown_until, candidate));
    }
    if candidate_rows > 0
        && items.is_empty()
        && let Some(err) = first_row_error
    {
        return Err(err);
    }
    Ok(RoutingSnapshot::from_entries(items))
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
}
