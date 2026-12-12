//! 渠道池调度策略仓储：读写 `channel_pools.policy` / `policy_version`，以及池图无环检查。

use crate::error::StoreError;
use okapi_domain::pool_policy::{EffectivePoolPolicy, PoolPolicy, RequestFeatures};
use sqlx::PgPool;

/// 渠道池生效配置快照（进入 `RoutingCaches` 的 5s TTL 缓存，独立于全站 `auth_flush`）。
#[derive(Debug, Clone)]
pub struct StoredPoolPolicy {
    pub pool_code: String,
    pub routing_strategy: String,
    pub policy: PoolPolicy,
    pub policy_version: i64,
}

impl StoredPoolPolicy {
    /// 找不到池行时的安全回退（与既有 `default` / `priority_weighted` 一致）。
    #[must_use]
    pub fn fallback_default(pool_code: &str) -> Self {
        Self {
            pool_code: pool_code.to_owned(),
            routing_strategy: "priority_weighted".to_owned(),
            policy: PoolPolicy::default(),
            policy_version: 0,
        }
    }

    /// 以本池为主池解析本次请求的生效策略；`following` 是分组池列表里排在它后面、依次兜底的池。
    #[must_use]
    pub fn resolve(
        &self,
        following: &[&str],
        features: &RequestFeatures<'_>,
    ) -> EffectivePoolPolicy {
        let mut chain = Vec::with_capacity(following.len() + 1);
        chain.push(self.pool_code.as_str());
        chain.extend_from_slice(following);
        self.policy
            .resolve(&chain, &self.routing_strategy, features)
    }
}

/// 池拓扑图节点（用于写入期存在性校验与删除占用检查）。
#[derive(Debug, Clone)]
pub struct PoolGraphNode {
    pub pool_code: String,
    pub policy: PoolPolicy,
}

impl PoolGraphNode {
    /// 该池经规则 `override_pools` 引用的全部外部池。
    #[must_use]
    pub fn referenced_pools(&self) -> Vec<String> {
        self.policy
            .referenced_pools()
            .into_iter()
            .map(str::to_owned)
            .collect()
    }
}

fn strip_retired_policy_fields(raw: &mut serde_json::Value) {
    let Some(obj) = raw.as_object_mut() else {
        return;
    };
    obj.remove("compaction");
    // 池上的降级链已退役（分组挂有序池列表，迁移 0021）
    obj.remove("fallback_pools");
    if let Some(rules) = obj
        .get_mut("rules")
        .and_then(serde_json::Value::as_array_mut)
    {
        for rule in rules {
            if let Some(apply) = rule
                .get_mut("apply")
                .and_then(serde_json::Value::as_object_mut)
            {
                apply.remove("compaction");
            }
        }
    }
}

fn parse_policy(pool_code: &str, mut raw: serde_json::Value) -> PoolPolicy {
    strip_retired_policy_fields(&mut raw);
    serde_json::from_value(raw).unwrap_or_else(|error| {
        tracing::warn!(
            pool_code,
            %error,
            "channel_pools.policy failed to deserialize; falling back to default policy"
        );
        PoolPolicy::default()
    })
}

/// 读取单个池的策略快照；不存在回 `Ok(None)`。
pub async fn load_pool_policy(
    pool: &PgPool,
    pool_code: &str,
) -> Result<Option<StoredPoolPolicy>, StoreError> {
    let row: Option<(String, String, serde_json::Value, i64)> = sqlx::query_as(
        r"SELECT pool_code, routing_strategy, policy, policy_version
          FROM channel_pools
          WHERE pool_code = $1",
    )
    .bind(pool_code)
    .fetch_optional(pool)
    .await?;
    Ok(
        row.map(|(code, routing_strategy, raw_policy, policy_version)| {
            let policy = parse_policy(&code, raw_policy);
            StoredPoolPolicy {
                pool_code: code,
                routing_strategy,
                policy,
                policy_version,
            }
        }),
    )
}

/// 读取全站渠道池拓扑（用于写入校验与删除引用检查；池数量通常个位到几十个）。
pub async fn list_pool_graph(pool: &PgPool) -> Result<Vec<PoolGraphNode>, StoreError> {
    let rows: Vec<(String, serde_json::Value)> = sqlx::query_as(
        r"SELECT pool_code, policy
          FROM channel_pools
          ORDER BY pool_code",
    )
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(pool_code, raw)| {
            let policy = parse_policy(&pool_code, raw);
            PoolGraphNode { pool_code, policy }
        })
        .collect())
}

/// 写入或更新渠道池（带可选 `policy`）。
///
/// - `policy == Some(p)`：写入新策略并将 `policy_version` 递增 1；
/// - `policy == None`：新建时落 `{}`（版本 1），更新已有池时**保留原 `policy` 与版本号**，
///   确保旧管理端表单只改描述/策略列时不会静默清空已配好的策略文档。
///
/// 返回写入后的最新 `policy_version`。
pub async fn upsert_pool_with_policy(
    pool: &PgPool,
    pool_code: &str,
    description: &str,
    routing_strategy: &str,
    policy: Option<&PoolPolicy>,
) -> Result<i64, StoreError> {
    let policy_json = policy
        .map(serde_json::to_value)
        .transpose()
        .map_err(|_| StoreError::InvalidData("pool_policy"))?;
    let version: i64 = sqlx::query_scalar(
        r"INSERT INTO channel_pools (pool_code, description, routing_strategy, policy, policy_version)
          VALUES ($1, $2, $3, COALESCE($4, '{}'::jsonb), 1)
          ON CONFLICT (pool_code) DO UPDATE SET
              description        = EXCLUDED.description,
              routing_strategy   = EXCLUDED.routing_strategy,
              policy             = COALESCE($4, channel_pools.policy),
              policy_version     = CASE
                                       WHEN $4 IS NULL THEN channel_pools.policy_version
                                       ELSE channel_pools.policy_version + 1
                                   END,
              updated_at         = now()
          RETURNING policy_version",
    )
    .bind(pool_code)
    .bind(description)
    .bind(routing_strategy)
    .bind(policy_json)
    .fetch_one(pool)
    .await?;
    Ok(version)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_policy_ignores_retired_compaction_and_fallback_fields_in_stored_rows() {
        let legacy = serde_json::json!({
            "fallback_pools": ["backup"],
            "quality": { "enabled": true, "min_samples": 12 },
            "compaction": { "mode": "on_channel_switch", "min_prompt_tokens": 16000 },
            "rules": [{
                "name": "r1",
                "when": { "models": ["claude-*"] },
                "apply": { "canary_percent": 10, "compaction": { "mode": "off" } }
            }]
        });
        let parsed = parse_policy("default", legacy);
        // 退役字段不会让整份策略作废（PoolPolicy 拒未知字段）
        assert_eq!(parsed.quality.enabled, Some(true));
        assert_eq!(parsed.quality.min_samples, Some(12));
        assert_eq!(parsed.rules.len(), 1);
        assert_eq!(parsed.rules[0].apply.canary_percent, Some(10));
    }
}
