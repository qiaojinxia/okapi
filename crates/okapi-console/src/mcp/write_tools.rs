//! 写工具（需开启 mcp_write）：渠道创建 / 启停 / 测活、用户调余额 / 封禁、定价试算与发布、死信重投、兑换码、缓存清理。
use super::mcp_audit;
use axum::http::StatusCode;
use okapi_api::{codes, permissions};
use okapi_engine::state::AppState;
use okapi_kernel::error::AppError;
use okapi_kernel::sched_redis::{McpConfirmOutcome, McpIdemClaim};
use okapi_store::auth::{AuthedKey, PermScope};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// 高危写工具一次性确认令牌有效期（秒）：必须先经 dry-run 签发，再携同令牌确认提交。
const MCP_CONFIRM_TTL_SECS: i64 = 300;
/// 带 `idempotency_key` 的确认重放窗口（秒）：覆盖智能体超时原样重试。
const MCP_CONFIRM_REPLAY_TTL_SECS: i64 = 600;
/// `redemption_create` 幂等占锁与结果记录 TTL（秒）。
const MCP_REDEMPTION_IDEM_PENDING_TTL_SECS: i64 = 300;
const MCP_REDEMPTION_IDEM_DONE_TTL_SECS: i64 = 3600;

fn sha256_hex(input: &[u8]) -> String {
    hex::encode(Sha256::digest(input))
}

/// 递归规范化 JSON 键序，保证相同参数无论字段顺序如何都得到一致的绑定指纹。
fn canonical_json(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let mut entries: Vec<(&str, &Value)> =
                map.iter().map(|(k, v)| (k.as_str(), v)).collect();
            entries.sort_unstable_by_key(|(k, _)| *k);
            let mut out = String::from("{");
            for (idx, (k, v)) in entries.into_iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                let encoded_key = serde_json::to_string(k).unwrap_or_default();
                out.push_str(&encoded_key);
                out.push(':');
                out.push_str(&canonical_json(v));
            }
            out.push('}');
            out
        }
        Value::Array(items) => {
            let mut out = String::from("[");
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                out.push_str(&canonical_json(item));
            }
            out.push(']');
            out
        }
        other => other.to_string(),
    }
}

fn confirm_binding(key: &AuthedKey, tool: &str, canonical_args: &Value) -> String {
    confirm_binding_for(key.actor_user_id(), key.key_id, tool, canonical_args)
}

fn confirm_binding_for(
    actor_user_id: i64,
    key_id: i64,
    tool: &str,
    canonical_args: &Value,
) -> String {
    let payload = format!(
        "{actor_user_id}:{key_id}:{tool}:{}",
        canonical_json(canonical_args)
    );
    sha256_hex(payload.as_bytes())
}

fn parse_priority(args: &Value) -> Result<i32, AppError> {
    match args.get("priority") {
        None | Some(Value::Null) => Ok(0),
        Some(v) => v
            .as_i64()
            .and_then(|n| i32::try_from(n).ok())
            .ok_or_else(|| AppError::bad_request().with_param("priority")),
    }
}

fn parse_idempotency_key(args: &Value) -> Result<Option<&str>, AppError> {
    let Some(raw) = args.get("idempotency_key") else {
        return Ok(None);
    };
    let valid = raw
        .as_str()
        .filter(|k| !k.is_empty() && k.len() <= 128 && k.bytes().all(|b| b.is_ascii_graphic()))
        .ok_or_else(|| AppError::bad_request().with_param("idempotency_key"))?;
    Ok(Some(valid))
}

async fn mint_confirm_token(
    state: &AppState,
    key: &AuthedKey,
    tool: &str,
    canonical_args: &Value,
) -> Result<String, AppError> {
    let token = {
        use rand::RngExt;
        use rand::distr::Alphanumeric;
        let body: String = rand::rng()
            .sample_iter(&Alphanumeric)
            .take(32)
            .map(char::from)
            .collect();
        format!("mcptok_{body}")
    };
    let token_hash = sha256_hex(token.as_bytes());
    let binding = confirm_binding(key, tool, canonical_args);
    if !state
        .sched
        .mcp_confirm_set(&token_hash, &binding, MCP_CONFIRM_TTL_SECS)
        .await
    {
        return Err(AppError::internal());
    }
    Ok(token)
}

async fn consume_confirm_token(
    state: &AppState,
    key: &AuthedKey,
    tool: &str,
    canonical_args: &Value,
    args: &Value,
    idempotency_key: Option<&str>,
) -> Result<McpConfirmOutcome, AppError> {
    let token = args
        .get("confirm_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|t| !t.is_empty() && t.len() <= 128)
        .ok_or_else(|| AppError::bad_request().with_param("confirm_token"))?;
    let token_hash = sha256_hex(token.as_bytes());
    let binding = confirm_binding(key, tool, canonical_args);
    let replay_id = idempotency_key.map(|idem| sha256_hex(idem.as_bytes()));
    let outcome = state
        .sched
        .mcp_confirm_consume(
            &token_hash,
            &binding,
            replay_id.as_deref(),
            MCP_CONFIRM_REPLAY_TTL_SECS,
        )
        .await;
    if outcome == McpConfirmOutcome::Denied {
        return Err(AppError::bad_request().with_param("confirm_token"));
    }
    Ok(outcome)
}

pub(super) async fn channel_create(
    state: &AppState,
    key: &AuthedKey,
    args: &Value,
) -> Result<Value, AppError> {
    let name = args
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::bad_request().with_param("name"))?;
    let provider = args
        .get("provider")
        .and_then(Value::as_str)
        .unwrap_or("openai");
    // 与 REST 的 create_channel 同一套入参校验与归一化：两条通道建同一种东西，不能一宽一窄
    // （此前这里认任意 provider、不规整名称与地址、OAuth 凭证原样入库，建出来的渠道是坏的）
    let Some(descriptor) = okapi_providers::registry::lookup(provider) else {
        return Err(AppError::bad_request().with_param("provider"));
    };
    let api_base = super::super::channel_creation::endpoint(
        state,
        provider,
        args.get("api_base").and_then(Value::as_str),
    )
    .await?;
    super::super::admin::ensure_provider_api_base(provider, Some(api_base))?;
    let credential = args
        .get("credential")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::bad_request().with_param("credential"))?;
    okapi_engine::credentials::validate_credential(&state.pg, credential).await?;
    let credential = super::super::channel_credentials::normalize(provider, credential)?;
    let name = super::super::identifiers::ensure_display_name("name", name, 128)?;
    let requested: Vec<String> = args
        .get("models")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    // 与 REST 同一套规整：去空白、去重、空项拒绝
    let models = super::super::admin::normalize_models(&requested)?;
    if models.is_empty() {
        return Err(AppError::bad_request().with_param("models"));
    }
    let models: Vec<&str> = models.iter().map(String::as_str).collect();
    let priority = parse_priority(args)?;
    // own 范围建的渠道不入池（admin::ensure_pool_scope）：同一事务里建成孤儿，不留"先进 default 再摘"的窗口
    let orphan: &[okapi_store::admin::PoolMember] = &[];
    let pools =
        (key.permission_scope(permissions::CHANNEL_WRITE) != PermScope::All).then_some(orphan);
    let (channel_id, channel_key_id) = okapi_store::provision::create_channel_configured(
        &state.pg,
        okapi_store::provision::ChannelCreate {
            name,
            provider,
            api_base,
            credential: &credential,
            models: &models,
            trust_upstream_usage: descriptor.trusts_reported_usage(),
            // 与 REST 同一身份：团队 key 记操作的成员，不是团队钱包主人（属主校验按它判，
            // 记成钱包主人会让成员用 MCP 建完自己就管不了）
            owner_id: Some(key.actor_user_id()),
            settings: None,
            priority,
            max_concurrency: None,
            cost_milli: None,
            pools,
            egress: None,
            egress_preassigned: None,
        },
        state.master_key.as_deref(),
    )
    .await?;
    state.invalidate_cache(okapi_engine::state::CacheInvalidation::Channels);
    mcp_audit(
        state,
        key,
        "channel.create",
        &channel_id.to_string(),
        json!({"name": name, "provider": provider}),
    )
    .await;
    Ok(json!({"channel_id": channel_id, "channel_key_id": channel_key_id}))
}

pub(super) async fn channel_toggle(
    state: &AppState,
    key: &AuthedKey,
    args: &Value,
) -> Result<Value, AppError> {
    let channel_id = args
        .get("channel_id")
        .and_then(Value::as_i64)
        .ok_or_else(|| AppError::bad_request().with_param("channel_id"))?;
    let enable = args.get("enable").and_then(Value::as_bool).unwrap_or(true);
    super::super::admin::ensure_channel_owner(
        state,
        channel_id,
        key,
        key.permission_scope(permissions::CHANNEL_WRITE),
    )
    .await?;
    let status: i16 = if enable { 1 } else { 2 };
    // all 范围不查属主，不存在的渠道在这里才露馅：与 REST 一样回 404，别报成功还写一条审计
    if !okapi_store::admin::set_channel_status(&state.pg, channel_id, status).await? {
        return Err(AppError::new(
            axum::http::StatusCode::NOT_FOUND,
            okapi_api::codes::NOT_FOUND,
        ));
    }
    state.invalidate_cache(okapi_engine::state::CacheInvalidation::Channels);
    mcp_audit(
        state,
        key,
        // 与 REST 同名，按动作筛审计时两条路都能查到
        "channel.set_status",
        &channel_id.to_string(),
        json!({"status": status}),
    )
    .await;
    Ok(json!({"ok": true, "status": status}))
}

pub(super) async fn mcp_channel_test(
    state: &AppState,
    key: &AuthedKey,
    args: &Value,
) -> Result<Value, AppError> {
    let channel_id = args
        .get("channel_id")
        .and_then(Value::as_i64)
        .ok_or_else(|| AppError::bad_request().with_param("channel_id"))?;
    // 可选 model：给了就真验这个模型调不调得通，不给只验凭证与连通性
    super::super::admin::ensure_channel_owner(
        state,
        channel_id,
        key,
        key.permission_scope(permissions::CHANNEL_WRITE),
    )
    .await?;
    let model = args
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|m| !m.is_empty());
    let result = super::super::admin::probe_channel(state, channel_id, model).await?;
    mcp_audit(
        state,
        key,
        "channel.test",
        &channel_id.to_string(),
        result.clone(),
    )
    .await;
    Ok(result)
}

pub(super) async fn user_adjust_balance(
    state: &AppState,
    key: &AuthedKey,
    args: &Value,
) -> Result<Value, AppError> {
    let user_id = args
        .get("user_id")
        .and_then(Value::as_i64)
        .ok_or_else(|| AppError::bad_request().with_param("user_id"))?;
    let amount_micro = args
        .get("amount_micro")
        .and_then(Value::as_i64)
        .filter(|v| *v > 0)
        .ok_or_else(|| AppError::bad_request().with_param("amount_micro"))?;
    super::super::admin::ensure_adjust_amount(amount_micro)?;
    let reason = args.get("reason").and_then(Value::as_str).unwrap_or("");
    let idempotency_key = parse_idempotency_key(args)?;
    let canonical = json!({
        "user_id": user_id,
        "amount_micro": amount_micro,
        "reason": reason,
    });
    let current = state.ledger.balance(user_id).await?;
    // 两段式：无 confirm 只出预览并签发一次性绑定令牌
    if args.get("confirm").and_then(Value::as_bool) != Some(true) {
        let confirm_token =
            mint_confirm_token(state, key, "user_adjust_balance", &canonical).await?;
        return Ok(json!({
            "dry_run": true,
            "user_id": user_id,
            "balance_micro": current.as_micros(),
            "balance_after_micro": current.as_micros().saturating_add(amount_micro),
            "confirm_token": confirm_token,
            "confirm_expires_in_secs": MCP_CONFIRM_TTL_SECS,
        }));
    }
    let _ = consume_confirm_token(
        state,
        key,
        "user_adjust_balance",
        &canonical,
        args,
        idempotency_key,
    )
    .await?;
    let amount = okapi_domain::Money::from_micros(amount_micro);
    let actor = format!("mcp:{}", key.key_id);
    let mut payload = json!({"tags": ["mcp_credit"], "reason": reason});
    // 智能体超时后常原样重发 confirm=true 的调用：带同一个 idempotency_key + confirm_token 只入账一次
    if let Some(idempotency) = idempotency_key {
        payload["idempotency"] = json!(crate::idempotency::of(&actor, idempotency));
    }
    let balance_after = match okapi_ledger::operations::credit(
        &state.pg,
        &state.ledger,
        user_id,
        amount,
        "adjust",
        &actor,
        payload,
    )
    .await
    {
        Ok(receipt) => receipt,
        Err(okapi_ledger::LedgerError::Replayed) => {
            let balance = state.ledger.balance(user_id).await?;
            return Ok(
                json!({"dry_run": false, "replayed": true, "balance_after_micro": balance.as_micros(), "pending": false}),
            );
        }
        Err(err) => return Err(err.into()),
    };
    mcp_audit(
        state,
        key,
        "user.credit",
        &user_id.to_string(),
        json!({"amount_micro": amount_micro, "reason": reason}),
    )
    .await;
    Ok(
        json!({"dry_run": false, "balance_after_micro": balance_after.balance_after.map(okapi_domain::Money::as_micros), "operation_id": balance_after.operation_id, "pending": balance_after.balance_after.is_none()}),
    )
}

pub(super) async fn user_ban(
    state: &AppState,
    key: &AuthedKey,
    args: &Value,
) -> Result<Value, AppError> {
    let user_id = args
        .get("user_id")
        .and_then(Value::as_i64)
        .ok_or_else(|| AppError::bad_request().with_param("user_id"))?;
    super::super::user_management::validate(
        state,
        key,
        user_id,
        okapi_store::mutate::UserAction::Ban,
    )
    .await?;
    let canonical = json!({"user_id": user_id, "action": "ban"});
    if args.get("confirm").and_then(Value::as_bool) != Some(true) {
        let confirm_token = mint_confirm_token(state, key, "user_ban", &canonical).await?;
        return Ok(json!({
            "dry_run": true,
            "user_id": user_id,
            "action": "ban",
            "confirm_token": confirm_token,
            "confirm_expires_in_secs": MCP_CONFIRM_TTL_SECS,
        }));
    }
    let _ = consume_confirm_token(state, key, "user_ban", &canonical, args, None).await?;
    let prev = super::super::audit_snapshots::user_snapshot(&state.pg, user_id).await;
    super::super::user_management::apply(state, key, user_id, okapi_store::mutate::UserAction::Ban)
        .await?;
    mcp_audit(
        state,
        key,
        "user.ban",
        &user_id.to_string(),
        json!({
            "action": "ban",
            "username": prev.as_ref().and_then(|u| u.get("username")),
            "before": prev.as_ref().map(|u| json!({"role": u["role"], "status": u["status"]})),
            "after": prev.as_ref().map(|u| json!({"role": u["role"], "status": 2})),
        }),
    )
    .await;
    Ok(json!({"dry_run": false, "banned": true}))
}

pub(super) async fn simulate_pricing(state: &AppState) -> Result<Value, AppError> {
    let rows = okapi_store::pricing::load_pricing_source_rows(&state.pg).await?;
    let source = okapi_kernel::pricing_loader::build_source(&rows);
    let models = source.models.len();
    let groups = source.groups.len();
    let base = okapi_kernel::pricing_loader::draft_base_price(&state.pg).await?;
    match okapi_kernel::pricing_loader::compile_rows(&rows, base) {
        Ok(_) => Ok(json!({"ok": true, "models": models, "groups": groups})),
        Err(err) => Ok(json!({"ok": false, "compile_error": err.to_string()})),
    }
}

pub(super) async fn apply_pricing(
    state: &AppState,
    key: &AuthedKey,
    args: &Value,
) -> Result<Value, AppError> {
    let sim = simulate_pricing(state).await?;
    if sim.get("ok").and_then(Value::as_bool) != Some(true) {
        return Ok(sim);
    }
    let latest_epoch = okapi_store::pricing_epochs::latest_epoch(&state.pg).await?;
    let base_price = okapi_kernel::pricing_loader::draft_base_price(&state.pg).await?;
    let canonical = json!({
        "latest_epoch": latest_epoch,
        "base_price": base_price,
        "models": sim.get("models"),
        "groups": sim.get("groups"),
    });
    if args.get("confirm").and_then(Value::as_bool) != Some(true) {
        let confirm_token = mint_confirm_token(state, key, "apply_pricing", &canonical).await?;
        return Ok(json!({
            "dry_run": true,
            "validation": sim,
            "confirm_token": confirm_token,
            "confirm_expires_in_secs": MCP_CONFIRM_TTL_SECS,
        }));
    }
    let _ = consume_confirm_token(state, key, "apply_pricing", &canonical, args, None).await?;
    let epoch = crate::admin::publish_pricing_inner(
        state,
        &state.cache_invalidator(),
        key.actor_user_id(),
        None,
    )
    .await?;
    mcp_audit(
        state,
        key,
        "pricing.publish",
        &epoch.to_string(),
        json!({
            "epoch": epoch,
            "models": sim.get("models"),
            "groups": sim.get("groups"),
        }),
    )
    .await;
    Ok(json!({"dry_run": false, "epoch": epoch}))
}

pub(super) async fn dlq_requeue(
    state: &AppState,
    key: &AuthedKey,
    args: &Value,
) -> Result<Value, AppError> {
    let ids: Vec<i64> = args
        .get("ids")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_i64).collect())
        .unwrap_or_default();
    if ids.is_empty() {
        return Err(AppError::bad_request().with_param("ids"));
    }
    let mut normalized_ids = ids.clone();
    normalized_ids.sort_unstable();
    normalized_ids.dedup();
    let canonical = json!({"ids": normalized_ids});
    if args.get("confirm").and_then(Value::as_bool) != Some(true) {
        let members = super::super::dlq::requeue_scope(&state.pg, &ids).await?;
        let confirm_token = mint_confirm_token(state, key, "dlq_requeue", &canonical).await?;
        return Ok(json!({
            "dry_run": true,
            "ids": ids,
            "requeue_members": members,
            "confirm_token": confirm_token,
            "confirm_expires_in_secs": MCP_CONFIRM_TTL_SECS,
        }));
    }
    let _ = consume_confirm_token(state, key, "dlq_requeue", &canonical, args, None).await?;
    // 与 HTTP /admin/dlq/requeue 同一函数：AI 与人执行的必须是同一个动作
    let outcome = super::super::dlq::requeue(&state.pg, &ids).await?;
    mcp_audit(
        state,
        key,
        "billing.dlq_requeue",
        "batch",
        json!({"ids": ids, "requeued": outcome.count,
            "affected_ids":outcome.dlq_ids,"delivery_batch_ids":outcome.batch_ids}),
    )
    .await;
    Ok(json!({"dry_run": false, "requeued": outcome.count,"delivery_batch_ids":outcome.batch_ids}))
}

fn generate_redemption_codes(count: u32) -> Vec<String> {
    use rand::RngExt;
    use rand::distr::Alphanumeric;
    (0..count)
        .map(|_| {
            let body: String = rand::rng()
                .sample_iter(&Alphanumeric)
                .take(24)
                .map(char::from)
                .collect();
            format!("okapi-{body}")
        })
        .collect()
}

pub(super) async fn redemption_create(
    state: &AppState,
    key: &AuthedKey,
    args: &Value,
) -> Result<Value, AppError> {
    let count = args
        .get("count")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .filter(|v| (1..=1000).contains(v))
        .ok_or_else(|| AppError::bad_request().with_param("count"))?;
    let amount_micro = args
        .get("amount_micro")
        .and_then(Value::as_i64)
        .filter(|v| (1..=okapi_ledger::holds::MAXIMUM_MICROS).contains(v))
        .ok_or_else(|| AppError::bad_request().with_param("amount_micro"))?;
    let idempotency_key = parse_idempotency_key(args)?;
    let canonical = json!({"count": count, "amount_micro": amount_micro});
    if args.get("confirm").and_then(Value::as_bool) != Some(true) {
        let confirm_token = mint_confirm_token(state, key, "redemption_create", &canonical).await?;
        return Ok(json!({
            "dry_run": true,
            "count": count,
            "amount_micro": amount_micro,
            "confirm_token": confirm_token,
            "confirm_expires_in_secs": MCP_CONFIRM_TTL_SECS,
        }));
    }
    let _ = consume_confirm_token(
        state,
        key,
        "redemption_create",
        &canonical,
        args,
        idempotency_key,
    )
    .await?;
    let idem_hash = idempotency_key.map(|idem| {
        let actor = format!("mcp:{}", key.key_id);
        sha256_hex(format!("{actor}:redemption_create:{idem}").as_bytes())
    });
    if let Some(ref hash) = idem_hash {
        match state
            .sched
            .mcp_idem_claim(hash, MCP_REDEMPTION_IDEM_PENDING_TTL_SECS)
            .await
        {
            McpIdemClaim::Acquired => {}
            McpIdemClaim::Completed(batch_id) => {
                // 明文码只在首次生成时吐出一次，重放仅返回批次号与 replayed=true
                return Ok(json!({"dry_run": false, "replayed": true, "batch_id": batch_id}));
            }
            McpIdemClaim::InProgress => {
                return Err(AppError::new(StatusCode::CONFLICT, codes::BAD_REQUEST)
                    .with_param("idempotency_key"));
            }
            McpIdemClaim::BackendError => return Err(AppError::internal()),
        }
    }
    let codes = generate_redemption_codes(count);
    let batch_id = match okapi_store::admin::create_redemption_codes(
        &state.pg,
        key.actor_user_id(),
        amount_micro,
        &codes,
        None,
        okapi_store::admin::RedemptionOptions::default(),
    )
    .await
    {
        Ok(batch_id) => batch_id.unwrap_or_default(),
        Err(err) => {
            if let Some(ref hash) = idem_hash {
                state.sched.mcp_idem_abort(hash).await;
            }
            return Err(err.into());
        }
    };
    if let Some(ref hash) = idem_hash {
        state
            .sched
            .mcp_idem_complete(
                hash,
                &batch_id.to_string(),
                MCP_REDEMPTION_IDEM_DONE_TTL_SECS,
            )
            .await;
    }
    mcp_audit(
        state,
        key,
        "redemption.create",
        &batch_id.to_string(),
        json!({"count": count, "amount_micro": amount_micro}),
    )
    .await;
    Ok(json!({"dry_run": false, "batch_id": batch_id, "codes": codes}))
}

pub(super) async fn mcp_cache_flush(
    state: &AppState,
    key: &AuthedKey,
    args: &Value,
) -> Result<Value, AppError> {
    let scope = args
        .get("scope")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::bad_request().with_param("scope"))?;
    match scope {
        "auth" => state.sched.auth_flush().await,
        "routing" => state.invalidate_routing_caches(),
        "pricebook" => state.flush_pricebook().await?,
        _ => return Err(AppError::bad_request().with_param("scope")),
    }
    mcp_audit(state, key, "cache.flush", scope, json!({ "scope": scope })).await;
    Ok(json!({"ok": true}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_json_is_key_order_invariant() {
        let a = json!({"b": 1, "a": {"y": true, "x": [3, 2]}});
        let b = json!({"a": {"x": [3, 2], "y": true}, "b": 1});
        assert_eq!(canonical_json(&a), canonical_json(&b));
    }

    #[test]
    fn confirm_binding_changes_on_actor_key_tool_or_argument_tampering() {
        let args = json!({"user_id": 42, "amount_micro": 1_000_000, "reason": "ok"});
        let tampered = json!({"user_id": 42, "amount_micro": 2_000_000, "reason": "ok"});

        let base = confirm_binding_for(10, 100, "user_adjust_balance", &args);
        assert_ne!(
            base,
            confirm_binding_for(10, 101, "user_adjust_balance", &args)
        );
        assert_ne!(
            base,
            confirm_binding_for(11, 100, "user_adjust_balance", &args)
        );
        assert_ne!(base, confirm_binding_for(10, 100, "user_ban", &args));
        assert_ne!(
            base,
            confirm_binding_for(10, 100, "user_adjust_balance", &tampered)
        );
    }

    #[test]
    fn parse_priority_accepts_default_and_valid_i32_rejects_invalid() {
        assert_eq!(parse_priority(&json!({})).unwrap(), 0);
        assert_eq!(parse_priority(&json!({"priority": null})).unwrap(), 0);
        assert_eq!(parse_priority(&json!({"priority": 15})).unwrap(), 15);
        assert_eq!(parse_priority(&json!({"priority": -5})).unwrap(), -5);
        assert!(parse_priority(&json!({"priority": "high"})).is_err());
        assert!(parse_priority(&json!({"priority": i64::MAX})).is_err());
    }

    #[test]
    fn parse_idempotency_key_validates_ascii_graphic_bounds() {
        assert_eq!(parse_idempotency_key(&json!({})).unwrap(), None);
        assert_eq!(
            parse_idempotency_key(&json!({"idempotency_key": "retry-1"})).unwrap(),
            Some("retry-1")
        );
        assert!(parse_idempotency_key(&json!({"idempotency_key": ""})).is_err());
        assert!(parse_idempotency_key(&json!({"idempotency_key": "has space"})).is_err());
        assert!(parse_idempotency_key(&json!({"idempotency_key": "a".repeat(129)})).is_err());
    }
}
