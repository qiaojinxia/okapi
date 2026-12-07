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

/// 入站内容合规扫描的请求上下文，收敛多端点重复位置参数。
#[derive(Clone, Copy)]
pub struct FilterContext<'a> {
    pub headers: &'a HeaderMap,
    pub key: &'a AuthedKey,
    pub request_id: Uuid,
    pub endpoint: &'a str,
    pub model: &'a str,
}

/// 对入站请求的提取文本执行内容合规策略检查。
pub async fn enforce_text<F>(
    state: &AppState,
    ctx: FilterContext<'_>,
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
    if filter.is_exempt(ctx.key.is_admin(), &ctx.key.group_code) {
        return Ok(());
    }

    let extracted = extract(filter.max_scan_bytes());
    let Some(hit) = filter.check_text(&extracted.text) else {
        return Ok(());
    };

    let action = filter.action();
    tracing::warn!(
        request_id = %ctx.request_id,
        user_id = ctx.key.actor_user_id(),
        key_id = ctx.key.key_id,
        group = %ctx.key.group_code,
        endpoint = %ctx.endpoint,
        model = %ctx.model,
        action = action.as_str(),
        match_kind = hit.kind.as_str(),
        rule = %hit.rule,
        "content filter matched inbound request"
    );

    spawn_hit_audit(state, &ctx, action, &hit, &extracted);

    match action {
        ContentFilterAction::Block => Err(content_policy_error(&hit)),
        ContentFilterAction::Audit => Ok(()),
    }
}

fn spawn_hit_audit(
    state: &AppState,
    ctx: &FilterContext<'_>,
    action: ContentFilterAction,
    hit: &ContentFilterHit,
    extracted: &ExtractedText,
) {
    let pg = state.pg.clone();
    let actor = if ctx.key.is_admin() {
        format!("admin:{}", ctx.key.actor_user_id())
    } else {
        format!("user:{}", ctx.key.actor_user_id())
    };
    let audit_action = match action {
        ContentFilterAction::Block => "content_filter.block",
        ContentFilterAction::Audit => "content_filter.audit",
    };
    let target = if ctx.model.trim().is_empty() {
        ctx.endpoint.to_owned()
    } else {
        ctx.model.to_owned()
    };
    let ip = okapi_kernel::clients::client_ip(ctx.headers);
    let user_agent = ctx
        .headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| truncate_chars(s, AUDIT_UA_MAX_CHARS).to_owned());
    let trace_id = ctx
        .headers
        .get(okapi_kernel::trace_context::TRACEPARENT_HEADER)
        .and_then(|v| v.to_str().ok())
        .and_then(okapi_kernel::trace_context::parse_traceparent)
        .map(|(tid, _, _)| tid);
    let meta = AuditMeta {
        ip,
        user_agent,
        trace_id,
        actor_key_id: Some(ctx.key.key_id),
    };
    let detail = json!({
        "request_id": ctx.request_id.to_string(),
        "endpoint": ctx.endpoint,
        "model": ctx.model,
        "group_code": ctx.key.group_code,
        "action": action.as_str(),
        "match_kind": hit.kind.as_str(),
        "rule": hit.rule,
        "matched": hit.matched,
        "excerpt": hit.excerpt,
        "scanned_bytes": extracted.scanned_bytes,
        "truncated": extracted.truncated,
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
