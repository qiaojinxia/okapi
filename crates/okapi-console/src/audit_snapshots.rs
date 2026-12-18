//! 审计快照与变更前后（before/after）差异构造器。
//!
//! SQL 查询统一收口在 [`okapi_store::audit_snapshots`]；本模块保留渠道密钥脱敏装配与
//! before/after 字段 diff 逻辑。

pub(crate) use okapi_store::audit_snapshots::{
    api_key_snapshot, channel_pools_snapshot, group_snapshot, model_snapshot, plan_snapshot,
    pool_snapshot, proxy_group_snapshot, proxy_snapshot, role_snapshot, rule_snapshot,
    user_snapshot,
};
use serde_json::{Map, Value, json};
use sqlx::PgPool;

/// 从 `before` 全量快照中按本次变更字段集抽出最小化的 `(before, after)` 对照对象。
pub(crate) fn diff_fields(before: Option<&Value>, changed: &Map<String, Value>) -> (Value, Value) {
    let mut before_map = Map::new();
    let mut after_map = Map::new();
    let prev_obj = before.and_then(Value::as_object);
    for (k, new_v) in changed {
        let old_v = prev_obj
            .and_then(|m| m.get(k))
            .cloned()
            .unwrap_or(Value::Null);
        before_map.insert(k.clone(), old_v);
        after_map.insert(k.clone(), new_v.clone());
    }
    (Value::Object(before_map), Value::Object(after_map))
}

pub(crate) async fn channel_snapshot(pg: &PgPool, id: i64) -> Option<Value> {
    okapi_store::audit_snapshots::channel_snapshot(pg, id, super::manage::redact_secret_fields)
        .await
}

/// 构造 `ApiKeyPatch` 变更字段集（供管理端与用户自助改 key 共用 diff）。
pub(crate) fn api_key_patch_changes(patch: &okapi_store::admin::ApiKeyPatch) -> Map<String, Value> {
    let mut changed = Map::new();
    if let Some(v) = &patch.name {
        changed.insert("name".into(), json!(v));
    }
    if let Some(v) = patch.status {
        changed.insert("status".into(), json!(v));
    }
    if let Some(v) = patch.quota_micro {
        changed.insert("quota_micro".into(), json!(v));
    }
    if let Some(v) = patch.daily_quota_micro {
        changed.insert("daily_quota_micro".into(), json!(v));
    }
    if let Some(v) = patch.monthly_quota_micro {
        changed.insert("monthly_quota_micro".into(), json!(v));
    }
    if let Some(v) = patch.expires_at {
        changed.insert("expires_at".into(), json!(v));
    }
    if let Some(v) = &patch.group_override {
        changed.insert("group_override".into(), json!(v));
    }
    if let Some(v) = &patch.pool_override {
        changed.insert("pool_override".into(), json!(v));
    }
    if let Some(v) = &patch.model_allowlist {
        changed.insert("model_allowlist".into(), json!(v));
    }
    if let Some(v) = &patch.ip_allowlist {
        changed.insert("ip_allowlist".into(), json!(v));
    }
    if let Some(v) = &patch.scopes {
        changed.insert("scopes".into(), json!(v));
    }
    if let Some(v) = patch.rpm_limit {
        changed.insert("rpm_limit".into(), json!(v));
    }
    if let Some(v) = patch.tpm_limit {
        changed.insert("tpm_limit".into(), json!(v));
    }
    if let Some(v) = patch.rpd_limit {
        changed.insert("rpd_limit".into(), json!(v));
    }
    if let Some(v) = patch.daily_token_limit {
        changed.insert("daily_token_limit".into(), json!(v));
    }
    if let Some(v) = patch.max_concurrency {
        changed.insert("max_concurrency".into(), json!(v));
    }
    changed
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diff_fields_extracts_only_modified_keys() {
        let before = json!({
            "name": "old-ch",
            "priority": 0,
            "provider": "openai",
            "models": ["gpt-4o"],
        });
        let mut changed = Map::new();
        changed.insert("priority".into(), json!(10));
        changed.insert("name".into(), json!("new-ch"));
        let (b, a) = diff_fields(Some(&before), &changed);
        assert_eq!(b, json!({"priority": 0, "name": "old-ch"}));
        assert_eq!(a, json!({"priority": 10, "name": "new-ch"}));
    }

    #[test]
    fn diff_fields_handles_missing_before_snapshot() {
        let mut changed = Map::new();
        changed.insert("status".into(), json!(2));
        let (b, a) = diff_fields(None, &changed);
        assert_eq!(b, json!({"status": null}));
        assert_eq!(a, json!({"status": 2}));
    }
}
