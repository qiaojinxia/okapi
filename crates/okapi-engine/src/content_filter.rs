//! 网关数据面入站内容合规检查与审计留痕。
//!
//! 仅在转发上游、预扣配额之前执行只读扫描：
//! - 未开启或词库/正则为空时零分配直过；
//! - 管理员点名渠道测试 / 模型验真（`channel_test::current().is_some()`）自动跳过，避免探针被误杀；
//! - 命中豁免（`exempt_admins` 或 `exempt_groups`）直过；
//! - `block` 模式返回 `400 content_policy_violation`（不碰上游、不扣费），`audit` 模式放行；
//! - 命中时异步写入 `audit_logs`（`content_filter.block` / `content_filter.audit`），DB 抖动永不阻塞主链。

use crate::state::AppState;
use axum::http::{HeaderMap, header};
use okapi_kernel::content_filter::{
    ContentFilterAction, ContentFilterHit, ExtractedText, content_policy_error,
};
use okapi_kernel::error::AppError;
use okapi_store::AuthedKey;
use okapi_store::admin::{AUDIT_UA_MAX_CHARS, AuditMeta, truncate_chars};
use serde_json::json;
use uuid::Uuid;

/// 对入站请求的提取文本执行内容合规策略检查。
#[allow(clippy::too_many_arguments)]
pub async fn enforce_text<F>(
    state: &AppState,
    headers: &HeaderMap,
    key: &AuthedKey,
    request_id: Uuid,
    endpoint: &str,
    model: &str,
    extract: F,
) -> Result<(), AppError>
where
    F: FnOnce(usize) -> ExtractedText,
{
    // 管理员点名渠道测试 / 模型验真（内部探针）跳过用户侧敏感词门禁
    if crate::channel_test::current().is_some() {
        return Ok(());
    }

    let filter = state.content_filter().await;
    if !filter.is_active() {
        return Ok(());
    }
    if filter.is_exempt(key.is_admin(), &key.group_code) {
        return Ok(());
    }

    let extracted = extract(filter.max_scan_bytes());
    let Some(hit) = filter.check_text(&extracted.text) else {
        return Ok(());
    };

    let action = filter.action();
    tracing::warn!(
        request_id = %request_id,
        user_id = key.actor_user_id(),
        key_id = key.key_id,
        group = %key.group_code,
        endpoint = %endpoint,
        model = %model,
        action = action.as_str(),
        match_kind = hit.kind.as_str(),
        rule = %hit.rule,
        "content filter matched inbound request"
    );

    spawn_hit_audit(
        state,
        headers,
        key,
        request_id,
        endpoint,
        model,
        action,
        &hit,
        extracted.scanned_bytes,
        extracted.truncated,
    );

    match action {
        ContentFilterAction::Block => Err(content_policy_error(&hit)),
        ContentFilterAction::Audit => Ok(()),
    }
}

#[allow(clippy::too_many_arguments)]
fn spawn_hit_audit(
    state: &AppState,
    headers: &HeaderMap,
    key: &AuthedKey,
    request_id: Uuid,
    endpoint: &str,
    model: &str,
    action: ContentFilterAction,
    hit: &ContentFilterHit,
    scanned_bytes: usize,
    truncated: bool,
) {
    let pg = state.pg.clone();
    let actor = if key.is_admin() {
        format!("admin:{}", key.actor_user_id())
    } else {
        format!("user:{}", key.actor_user_id())
    };
    let audit_action = match action {
        ContentFilterAction::Block => "content_filter.block",
        ContentFilterAction::Audit => "content_filter.audit",
    };
    let target = if model.trim().is_empty() {
        endpoint.to_owned()
    } else {
        model.to_owned()
    };
    let ip = okapi_kernel::clients::client_ip(headers);
    let user_agent = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| truncate_chars(s, AUDIT_UA_MAX_CHARS).to_owned());
    let trace_id = headers
        .get(okapi_kernel::trace_context::TRACEPARENT_HEADER)
        .and_then(|v| v.to_str().ok())
        .and_then(okapi_kernel::trace_context::parse_traceparent)
        .map(|(tid, _, _)| tid);
    let meta = AuditMeta {
        ip,
        user_agent,
        trace_id,
        actor_key_id: Some(key.key_id),
    };
    let detail = json!({
        "request_id": request_id.to_string(),
        "endpoint": endpoint,
        "model": model,
        "group_code": key.group_code,
        "action": action.as_str(),
        "match_kind": hit.kind.as_str(),
        "rule": hit.rule,
        "matched": hit.matched,
        "excerpt": hit.excerpt,
        "scanned_bytes": scanned_bytes,
        "truncated": truncated,
    });
    tokio::spawn(async move {
        if let Err(error) = okapi_store::admin::record_audit_with_meta(
            &pg,
            &actor,
            audit_action,
            &target,
            detail,
            &meta,
        )
        .await
        {
            tracing::warn!(error = %error, action = audit_action, "content filter audit write failed");
        }
    });
}
