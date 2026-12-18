//! 审计只读快照查询：从 PostgreSQL 读取实体当前状态供控制台构造变更前/后（before/after）审计差异。
//!
//! 所有读取均为只读辅助快照（容错返回 `Option<Value>`）：不阻塞主写流程；
//! 含敏感配置的表（如 `channels.settings`）由调用方注入脱敏器，避免未脱敏密文进入审计日志。

use serde_json::{Value, json};
use sqlx::{PgPool, Row};

/// 渠道审计快照；`redact_settings` 负责对 `channels.settings` JSON 内的敏感字段脱敏。
pub async fn channel_snapshot(
    pg: &PgPool,
    id: i64,
    redact_settings: impl FnOnce(&Value) -> Value,
) -> Option<Value> {
    let row = sqlx::query(
        "SELECT name, provider, api_base, status, models, model_mapping, settings,
                capabilities, priority, trust_upstream_usage, cost_milli
         FROM channels WHERE id = $1 AND deleted_at IS NULL",
    )
    .bind(id)
    .fetch_optional(pg)
    .await
    .ok()??;
    let settings: Value = row.try_get("settings").unwrap_or(Value::Null);
    let models: Value = row.try_get("models").unwrap_or(Value::Null);
    let models_count = models.as_array().map_or(0, Vec::len);
    Some(json!({
        "name": row.try_get::<String, _>("name").ok(),
        "provider": row.try_get::<String, _>("provider").ok(),
        "api_base": row.try_get::<Option<String>, _>("api_base").ok().flatten(),
        "status": row.try_get::<i16, _>("status").ok(),
        "models": models,
        "models_count": models_count,
        "model_mapping": row.try_get::<Value, _>("model_mapping").unwrap_or(Value::Null),
        "settings": redact_settings(&settings),
        "capabilities": row.try_get::<Value, _>("capabilities").unwrap_or(Value::Null),
        "priority": row.try_get::<i32, _>("priority").ok(),
        "trust_upstream_usage": row.try_get::<bool, _>("trust_upstream_usage").ok(),
        "cost_milli": row.try_get::<Option<i64>, _>("cost_milli").ok().flatten(),
    }))
}

pub async fn channel_pools_snapshot(pg: &PgPool, channel_id: i64) -> Value {
    let rows = sqlx::query(
        "SELECT pool_code, priority_override, weight_override, role, enabled
         FROM pool_channels WHERE channel_id = $1 ORDER BY pool_code",
    )
    .bind(channel_id)
    .fetch_all(pg)
    .await
    .unwrap_or_default();
    let list: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            json!({
                "pool_code": r.try_get::<String, _>("pool_code").ok(),
                "priority_override": r.try_get::<Option<i32>, _>("priority_override").ok().flatten(),
                "weight_override": r.try_get::<Option<i32>, _>("weight_override").ok().flatten(),
                "role": r.try_get::<String, _>("role").ok(),
                "enabled": r.try_get::<bool, _>("enabled").ok(),
            })
        })
        .collect();
    Value::Array(list)
}

pub async fn api_key_snapshot(pg: &PgPool, id: i64, owner_id: Option<i64>) -> Option<Value> {
    let row = sqlx::query(
        "SELECT user_id, name, key_prefix, status, quota_micro, daily_quota_micro,
                monthly_quota_micro, expires_at, group_override, pool_override,
                model_allowlist, ip_allowlist, scopes, rpm_limit, tpm_limit, rpd_limit,
                daily_token_limit, max_concurrency
         FROM api_keys
         WHERE id = $1 AND ($2::bigint IS NULL OR user_id = $2) AND deleted_at IS NULL",
    )
    .bind(id)
    .bind(owner_id)
    .fetch_optional(pg)
    .await
    .ok()??;
    Some(json!({
        "user_id": row.try_get::<i64, _>("user_id").ok(),
        "name": row.try_get::<Option<String>, _>("name").ok().flatten(),
        "key_prefix": row.try_get::<String, _>("key_prefix").ok(),
        "status": row.try_get::<i16, _>("status").ok(),
        "quota_micro": row.try_get::<Option<i64>, _>("quota_micro").ok().flatten(),
        "daily_quota_micro": row.try_get::<Option<i64>, _>("daily_quota_micro").ok().flatten(),
        "monthly_quota_micro": row.try_get::<Option<i64>, _>("monthly_quota_micro").ok().flatten(),
        "expires_at": row.try_get::<Option<chrono::DateTime<chrono::Utc>>, _>("expires_at").ok().flatten(),
        "group_override": row.try_get::<Option<String>, _>("group_override").ok().flatten(),
        "pool_override": row.try_get::<Option<String>, _>("pool_override").ok().flatten(),
        "model_allowlist": row.try_get::<Option<Value>, _>("model_allowlist").ok().flatten(),
        "ip_allowlist": row.try_get::<Option<Value>, _>("ip_allowlist").ok().flatten(),
        "scopes": row.try_get::<Option<Value>, _>("scopes").ok().flatten(),
        "rpm_limit": row.try_get::<Option<i32>, _>("rpm_limit").ok().flatten(),
        "tpm_limit": row.try_get::<Option<i32>, _>("tpm_limit").ok().flatten(),
        "rpd_limit": row.try_get::<Option<i32>, _>("rpd_limit").ok().flatten(),
        "daily_token_limit": row.try_get::<Option<i64>, _>("daily_token_limit").ok().flatten(),
        "max_concurrency": row.try_get::<Option<i32>, _>("max_concurrency").ok().flatten(),
    }))
}

pub async fn user_snapshot(pg: &PgPool, id: i64) -> Option<Value> {
    let row = sqlx::query(
        "SELECT username, email, role, status, admin_role_id,
                ARRAY(
                    SELECT role_id FROM (
                        SELECT uar.admin_role_id AS role_id FROM user_admin_roles uar WHERE uar.user_id = users.id
                        UNION
                        SELECT users.admin_role_id AS role_id WHERE users.admin_role_id IS NOT NULL
                    ) s ORDER BY role_id
                ) AS admin_role_ids,
                price_multiplier::text AS price_multiplier, balance_expires_at
         FROM users WHERE id = $1 AND deleted_at IS NULL",
    )
    .bind(id)
    .fetch_optional(pg)
    .await
    .ok()??;
    Some(json!({
        "username": row.try_get::<String, _>("username").ok(),
        "email": row.try_get::<Option<String>, _>("email").ok().flatten(),
        "role": row.try_get::<i16, _>("role").ok(),
        "status": row.try_get::<i16, _>("status").ok(),
        "admin_role_id": row.try_get::<Option<i64>, _>("admin_role_id").ok().flatten(),
        "admin_role_ids": row.try_get::<Vec<i64>, _>("admin_role_ids").unwrap_or_default(),
        "price_multiplier": row.try_get::<String, _>("price_multiplier").ok(),
        "balance_expires_at": row.try_get::<Option<chrono::DateTime<chrono::Utc>>, _>("balance_expires_at").ok().flatten(),
    }))
}

pub async fn role_snapshot(pg: &PgPool, role_code: &str) -> Option<Value> {
    let row = sqlx::query(
        "SELECT role_code, display_name, permissions FROM admin_roles WHERE role_code = $1",
    )
    .bind(role_code)
    .fetch_optional(pg)
    .await
    .ok()??;
    Some(json!({
        "role_code": row.try_get::<String, _>("role_code").ok(),
        "display_name": row.try_get::<String, _>("display_name").ok(),
        "permissions": row.try_get::<Value, _>("permissions").unwrap_or(Value::Null),
    }))
}

pub async fn pool_snapshot(pg: &PgPool, pool_code: &str) -> Option<Value> {
    let row = sqlx::query(
        "SELECT pool_code, description, routing_strategy
         FROM channel_pools WHERE pool_code = $1",
    )
    .bind(pool_code)
    .fetch_optional(pg)
    .await
    .ok()??;
    Some(json!({
        "pool_code": row.try_get::<String, _>("pool_code").ok(),
        "description": row.try_get::<Option<String>, _>("description").ok().flatten(),
        "routing_strategy": row.try_get::<String, _>("routing_strategy").ok(),
    }))
}

pub async fn group_snapshot(pg: &PgPool, group_code: &str) -> Option<Value> {
    let row = sqlx::query(
        "SELECT g.group_code, g.group_ratio::text AS group_ratio, g.description,
                COALESCE((SELECT array_agg(gp.pool_code::text ORDER BY gp.position)
                            FROM price_group_pools gp WHERE gp.group_code = g.group_code),
                         ARRAY['default']::text[]) AS pools,
                g.self_select, g.rpm_limit, g.rph_limit
         FROM price_groups g WHERE g.group_code = $1",
    )
    .bind(group_code)
    .fetch_optional(pg)
    .await
    .ok()??;
    Some(json!({
        "group_code": row.try_get::<String, _>("group_code").ok(),
        "group_ratio": row.try_get::<String, _>("group_ratio").ok(),
        "description": row.try_get::<Option<String>, _>("description").ok().flatten(),
        "pools": row.try_get::<Vec<String>, _>("pools").ok(),
        "self_select": row.try_get::<bool, _>("self_select").ok(),
        "rpm_limit": row.try_get::<Option<i32>, _>("rpm_limit").ok().flatten(),
        "rph_limit": row.try_get::<Option<i32>, _>("rph_limit").ok().flatten(),
    }))
}

pub async fn model_snapshot(pg: &PgPool, model_name: &str) -> Option<Value> {
    let row = sqlx::query(
        "SELECT m.model_name, m.display_name, m.vendor,
                mp.pricing_mode, mp.model_ratio::text AS model_ratio,
                mp.completion_ratio::text AS completion_ratio,
                mp.per_call_price_micro
         FROM models m
         LEFT JOIN model_pricing mp ON mp.model_id = m.id
         WHERE m.model_name = $1",
    )
    .bind(model_name)
    .fetch_optional(pg)
    .await
    .ok()??;
    Some(json!({
        "model_name": row.try_get::<String, _>("model_name").ok(),
        "display_name": row.try_get::<Option<String>, _>("display_name").ok().flatten(),
        "vendor": row.try_get::<Option<String>, _>("vendor").ok().flatten(),
        "pricing_mode": row.try_get::<Option<String>, _>("pricing_mode").ok().flatten(),
        "model_ratio": row.try_get::<Option<String>, _>("model_ratio").ok().flatten(),
        "completion_ratio": row.try_get::<Option<String>, _>("completion_ratio").ok().flatten(),
        "per_call_price_micro": row.try_get::<Option<i64>, _>("per_call_price_micro").ok().flatten(),
    }))
}

pub async fn rule_snapshot(pg: &PgPool, rule_code: &str) -> Option<Value> {
    let row = sqlx::query(
        "SELECT rule_code, rule_type, scope, params, priority, enabled, valid_from, valid_to
         FROM pricing_rules WHERE rule_code = $1",
    )
    .bind(rule_code)
    .fetch_optional(pg)
    .await
    .ok()??;
    Some(json!({
        "rule_code": row.try_get::<String, _>("rule_code").ok(),
        "rule_type": row.try_get::<String, _>("rule_type").ok(),
        "scope": row.try_get::<Value, _>("scope").unwrap_or(Value::Null),
        "params": row.try_get::<Value, _>("params").unwrap_or(Value::Null),
        "priority": row.try_get::<i32, _>("priority").ok(),
        "enabled": row.try_get::<bool, _>("enabled").ok(),
        "valid_from": row.try_get::<Option<chrono::DateTime<chrono::Utc>>, _>("valid_from").ok().flatten(),
        "valid_to": row.try_get::<Option<chrono::DateTime<chrono::Utc>>, _>("valid_to").ok().flatten(),
    }))
}

pub async fn plan_snapshot(pg: &PgPool, plan_code: &str) -> Option<Value> {
    let row = sqlx::query(
        "SELECT plan_code, display_name, kind, grant_micro, price_micro, group_code,
                balance_valid_days, period, duration_days
         FROM plans WHERE plan_code = $1",
    )
    .bind(plan_code)
    .fetch_optional(pg)
    .await
    .ok()??;
    Some(json!({
        "plan_code": row.try_get::<String, _>("plan_code").ok(),
        "display_name": row.try_get::<String, _>("display_name").ok(),
        "kind": row.try_get::<i16, _>("kind").ok(),
        "grant_micro": row.try_get::<i64, _>("grant_micro").ok(),
        "price_micro": row.try_get::<i64, _>("price_micro").ok(),
        "group_code": row.try_get::<Option<String>, _>("group_code").ok().flatten(),
        "balance_valid_days": row.try_get::<Option<i32>, _>("balance_valid_days").ok().flatten(),
        "period": row.try_get::<Option<i16>, _>("period").ok().flatten(),
        "duration_days": row.try_get::<Option<i32>, _>("duration_days").ok().flatten(),
    }))
}

pub async fn proxy_snapshot(pg: &PgPool, id: i64) -> Option<Value> {
    let row = sqlx::query(
        "SELECT name, scheme, host, port, status, max_keys, note
         FROM proxies WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(pg)
    .await
    .ok()??;
    Some(json!({
        "name": row.try_get::<String, _>("name").ok(),
        "scheme": row.try_get::<String, _>("scheme").ok(),
        "host": row.try_get::<String, _>("host").ok(),
        "port": row.try_get::<i32, _>("port").ok(),
        "status": row.try_get::<i16, _>("status").ok(),
        "max_keys": row.try_get::<Option<i32>, _>("max_keys").ok().flatten(),
        "note": row.try_get::<Option<String>, _>("note").ok().flatten(),
    }))
}

pub async fn proxy_group_snapshot(pg: &PgPool, code: &str) -> Option<Value> {
    let row = sqlx::query(
        "SELECT g.code, g.name, g.mode, g.description,
                (SELECT COUNT(*)::bigint FROM proxy_group_members m WHERE m.group_code = g.code) AS member_count
         FROM proxy_groups g WHERE g.code = $1",
    )
    .bind(code)
    .fetch_optional(pg)
    .await
    .ok()??;
    Some(json!({
        "code": row.try_get::<String, _>("code").ok(),
        "name": row.try_get::<String, _>("name").ok(),
        "mode": row.try_get::<String, _>("mode").ok(),
        "description": row.try_get::<Option<String>, _>("description").ok().flatten(),
        "member_count": row.try_get::<i64, _>("member_count").ok(),
    }))
}
