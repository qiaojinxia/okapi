//! 选路：可用候选的筛选与排序、恢复时间估计、playground 参数。
use super::super::execution_plan::{ExecutionPlan, Requirements};
use super::super::ingress::Ingress;
use super::super::scheduler::{CandidateQueue, CandidateSet, Strategy};
use super::super::state::AppState;
use super::{ForwardFailure, ProbeInfo, RequestBilling, lost_tools, model_candidates};
use axum::http::{HeaderMap, StatusCode};
use okapi_api::codes;
use okapi_domain::TokenUsage;
use okapi_kernel::error::AppError;
use okapi_kernel::sched_redis::{StickyHit, response_affinity};
use okapi_providers::convert::tool_loss::ToolLossPolicy;
use okapi_store::ChannelCandidate;
use std::sync::Arc;

struct Affinity {
    sticky_key: Option<i64>,
    warm_key: Option<i64>,
}

/// 仅当本次过滤把原本非空的候选集筛空时返回指定错误；原本已空则留给后续阶段报 `503`。
fn retain_or_reject(
    candidates: &mut CandidateQueue,
    keep: impl FnMut(&ChannelCandidate) -> bool,
    on_empty: impl FnOnce() -> AppError,
) -> Result<(), ForwardFailure> {
    let before = candidates.len();
    candidates.retain(keep);
    if before > 0 && candidates.is_empty() {
        return Err(ForwardFailure::app(on_empty(), 0, None));
    }
    Ok(())
}

fn require_non_empty(
    candidates: &CandidateQueue,
    on_empty: impl FnOnce() -> AppError,
) -> Result<(), ForwardFailure> {
    if candidates.is_empty() {
        return Err(ForwardFailure::app(on_empty(), 0, None));
    }
    Ok(())
}

fn warm_key_of(hit: Option<StickyHit>) -> Option<i64> {
    hit.filter(|h| {
        h.is_warm(
            chrono::Utc::now().timestamp(),
            super::super::account_control::forecast::WARM_WINDOW_SECS,
        )
    })
    .map(|h| h.key)
}

async fn load_candidate_queue(
    bill: &RequestBilling,
    strategy: Strategy,
    fresh: bool,
) -> Result<(Arc<Vec<ChannelCandidate>>, CandidateQueue), ForwardFailure> {
    // 候选直接查选路快照（热路径零 PG 读；写入方失效后各副本重载，TTL 兜底）。按池链合并：
    // 不同池的候选集合不同，混用会把别的池的渠道发给用户。续聊（response_parent）要最新拓扑。
    // 模型级降级换了型号：按配置的池列表给这个型号重新挑主池（它可能只登记在排在前面的池里）。
    let downgraded_chain = if bill.downgraded_from.is_some() && bill.pin.is_none() {
        let pools: Vec<&str> = bill.pools.iter().map(String::as_str).collect();
        Some(super::super::candidates::serving_chain(&bill.state, &bill.model, &pools).await)
    } else {
        None
    };
    let chain: Vec<&str> = downgraded_chain
        .as_ref()
        .unwrap_or(&bill.pool_chain)
        .iter()
        .map(String::as_str)
        .collect();
    let raw = model_candidates(
        &bill.state,
        &bill.model,
        &chain,
        fresh || bill.response_parent.is_some(),
    )
    .await
    .map_err(|e| ForwardFailure::app(e, 0, None))?;
    let candidates = if bill.pin.is_some() {
        super::super::candidates::queue(&bill.state, Arc::clone(&raw), strategy).await
    } else {
        let (queue, _) = okapi_engine::policy_pipeline::build_queue(
            &bill.state,
            Arc::clone(&raw),
            &bill.model,
            &bill.effective_policy,
            bill.session.as_deref(),
        )
        .await;
        queue
    };
    Ok((raw, candidates))
}

fn apply_client_and_pin_gates(
    bill: &RequestBilling,
    raw: &[ChannelCandidate],
    candidates: &mut CandidateQueue,
) -> Result<(), ForwardFailure> {
    // 与诊断和接入示例共用入口规则；仅当过滤后还有候选却全被入口协议挡下时才报 UNSUPPORTED_ENDPOINT。
    retain_or_reject(
        candidates,
        |c| bill.ingress.accepts(c, &bill.model),
        || {
            AppError::new(StatusCode::BAD_REQUEST, codes::UNSUPPORTED_ENDPOINT)
                .with_param(Ingress::available_endpoints(raw, &bill.model).join(","))
        },
    )?;
    if let Some(pin) = &bill.pin {
        candidates.retain(|c| pin.matches(c));
        return require_non_empty(candidates, || {
            AppError::new(StatusCode::SERVICE_UNAVAILABLE, codes::NO_AVAILABLE_CHANNEL)
                .with_param("channel_test")
        });
    }
    // 以下客户端白名单与真机门禁均不对管理员点名测试（pin）生效。
    retain_or_reject(
        candidates,
        |c| c.allows_client(bill.client_type),
        || okapi_kernel::clients::client_not_allowed_error(bill.client_type),
    )?;
    if !bill.claude_code_native {
        retain_or_reject(
            candidates,
            |c| !okapi_providers::profiles::native_only(&c.extensions),
            || AppError::new(StatusCode::FORBIDDEN, codes::CLAUDE_CODE_CLIENT_REQUIRED),
        )?;
    }
    let before = candidates.len();
    let mut refusal = None;
    candidates.retain(|c| {
        okapi_providers::profiles::codex_client_gate(&c.extensions).is_none_or(|gate| {
            gate.admits(bill.codex_client.as_ref())
                .map_err(|reason| refusal.get_or_insert(reason).clone())
                .is_ok()
        })
    });
    if before > 0
        && candidates.is_empty()
        && let Some(refusal) = refusal
    {
        return Err(ForwardFailure::app(
            AppError::new(StatusCode::FORBIDDEN, codes::CODEX_CLIENT_REQUIRED)
                .with_param(refusal.param()),
            0,
            None,
        ));
    }
    Ok(())
}

fn apply_protocol_gates(
    bill: &RequestBilling,
    info: &ProbeInfo,
    candidates: &mut CandidateQueue,
) -> Result<(), ForwardFailure> {
    let requirements = Requirements {
        tools: info.needs_tools,
        vision: info.needs_vision,
        server_tools: bill.server_tools.has_tools(),
    };
    // 转成别家方言会丢工具：渠道按 tool_loss_policy 决定还能不能走。全被挡下时说清是哪些工具过不去。
    let lost = lost_tools(info, bill);
    if lost.is_empty() {
        candidates
            .retain(|c| ExecutionPlan::compile(bill.ingress, c, &bill.model, requirements).is_ok());
    } else {
        let mut had_supported = false;
        candidates.retain(|c| {
            let Ok(plan) = ExecutionPlan::compile(bill.ingress, c, &bill.model, requirements)
            else {
                return false;
            };
            had_supported = true;
            !plan.converts(bill.ingress)
                || ToolLossPolicy::parse(c.tool_loss_policy.as_deref()).admits(&lost)
        });
        if had_supported && candidates.is_empty() {
            let blocking = if lost.client.is_empty() {
                lost.all()
            } else {
                lost.client.clone()
            };
            return Err(ForwardFailure::app(
                AppError::new(StatusCode::BAD_REQUEST, codes::TOOL_CONVERSION_UNSUPPORTED)
                    .with_param(blocking.join(",")),
                0,
                None,
            ));
        }
    }
    // 模型没配工具价格的搜索/抓取只走订阅：API key 渠道上游按次收费，不能白送。
    if bill.server_tools.subscription_only() {
        candidates.retain(|c| super::super::oauth_cred::is_oauth_provider(&c.provider));
        require_non_empty(candidates, || {
            AppError::new(StatusCode::BAD_REQUEST, codes::SERVER_TOOL_UNPRICED).with_param("tools")
        })?;
    }
    Ok(())
}

async fn apply_runtime_gates(
    bill: &RequestBilling,
    strategy: Strategy,
    candidates: &mut CandidateQueue,
) -> Result<Affinity, ForwardFailure> {
    // 负毛利熔断（§11.34）、L2 会话粘性与 `(channel_key, model)` Redis 冷却并发收敛以压平首字前 RTT；
    // 有额度观测的订阅渠道需要先读热会话再估价。
    let quota_order = super::super::account_control::QuotaOrder::for_policy(
        strategy,
        &bill.effective_policy,
        bill.est_prompt,
    );
    let affinity_enabled = bill.pin.is_none() && bill.effective_policy.affinity_mode != "off";
    let sticky_session = bill.session.as_deref().filter(|_| affinity_enabled);
    let cooldown_key_ids: Vec<i64> = if bill.pin.is_none() && !candidates.is_empty() {
        candidates.iter().map(|c| c.channel_key_id).collect()
    } else {
        Vec::new()
    };
    let has_quota_hook = candidates
        .iter()
        .any(|c| super::super::account_control::has_quota_hook(&c.provider));
    let sticky_fut = async {
        match sticky_session {
            Some(session) => {
                bill.state
                    .sched
                    .sticky_get_for_model(bill.user_id, &bill.model, session)
                    .await
            }
            None => None,
        }
    };
    let cooldown_fut = async {
        if cooldown_key_ids.is_empty() {
            std::collections::HashMap::new()
        } else {
            bill.state
                .sched
                .model_cooldown_active(&bill.model, &cooldown_key_ids)
                .await
        }
    };
    let (sticky_hit, active_cooldowns, warm_key, retained) = if has_quota_hook {
        let (sticky_hit, active_cooldowns) =
            Box::pin(async { tokio::join!(sticky_fut, cooldown_fut) }).await;
        let warm_key = warm_key_of(sticky_hit);
        let shape = forecast_shape(bill, warm_key);
        let retained = bill
            .state
            .retain_margin_ok_ordered(&bill.group, candidates, quota_order, shape.as_ref())
            .await;
        (sticky_hit, active_cooldowns, warm_key, retained)
    } else {
        let (sticky_hit, active_cooldowns, retained) = Box::pin(async {
            let retain_fut =
                bill.state
                    .retain_margin_ok_ordered(&bill.group, candidates, quota_order, None);
            tokio::join!(sticky_fut, cooldown_fut, retain_fut)
        })
        .await;
        (
            sticky_hit,
            active_cooldowns,
            warm_key_of(sticky_hit),
            retained,
        )
    };
    // 跳过处于 `(channel_key, model)` Redis 冷却中的候选；管理员点名测试（pin）不受冷却过滤。
    let mut next_model_cooldown: Option<i64> = None;
    if !active_cooldowns.is_empty() && !candidates.is_empty() {
        next_model_cooldown = candidates
            .iter()
            .filter_map(|c| active_cooldowns.get(&c.channel_key_id).copied())
            .min();
        candidates.retain(|c| !active_cooldowns.contains_key(&c.channel_key_id));
    }
    if candidates.is_empty() {
        let earliest = [retained.next_quota_reset, next_model_cooldown]
            .into_iter()
            .flatten()
            .min();
        return Err(no_candidates_error(bill, retained.margin_removed, earliest).await);
    }
    Ok(Affinity {
        sticky_key: sticky_hit.map(|hit| hit.key),
        warm_key,
    })
}

async fn no_candidates_error(
    bill: &RequestBilling,
    margin_removed: usize,
    earliest: Option<i64>,
) -> ForwardFailure {
    let mut err = AppError::new(
        StatusCode::SERVICE_UNAVAILABLE,
        super::super::state::no_candidates_code(margin_removed),
    );
    if margin_removed == 0
        && let Some(secs) = recovery_secs(bill, earliest).await
    {
        err = err.with_retry_after(secs);
    }
    ForwardFailure::app(err, 0, None)
}

// Responses WS 逐轮从数据库读取候选，复用 HTTP 的权限/能力/历史绑定过滤。
pub(super) async fn eligible_candidates(
    bill: &RequestBilling,
    info: &ProbeInfo,
    fresh: bool,
) -> Result<(CandidateQueue, Option<i64>), ForwardFailure> {
    let strategy = Strategy::parse(bill.pool_strategy.as_deref());
    let (raw, mut candidates) = load_candidate_queue(bill, strategy, fresh).await?;
    apply_client_and_pin_gates(bill, raw.as_ref(), &mut candidates)?;
    apply_protocol_gates(bill, info, &mut candidates)?;
    let affinity = apply_runtime_gates(bill, strategy, &mut candidates).await?;

    // 续聊只允许当前仍有权限、能力和可用性的原账号；不可借 L2 或 failover 改投。
    if let Some(parent) = &bill.response_parent {
        candidates.retain(|c| parent.binding.matches(c));
        require_non_empty(&candidates, response_affinity::unavailable)?;
    }

    // L2 会话粘性命中：把映射的 channel_key 提到候选首位（§3.2）。
    if let Some(position) = affinity
        .sticky_key
        .and_then(|kid| candidates.iter().position(|c| c.channel_key_id == kid))
    {
        let hit = candidates.remove(position);
        candidates.insert(0, hit);
    }

    Ok((
        candidates.with_warm_key(affinity.warm_key),
        affinity.sticky_key,
    ))
}

/// 额度预判用的请求形状：冷启动与热请求各按价簿折一次 API 等价美元，与结算同一个计价器。
/// 价簿算不出来（模型没配价）就不预判。
#[allow(clippy::cast_precision_loss)] // micro-USD 远小于 2^53
pub(super) fn forecast_shape(
    bill: &RequestBilling,
    warm_key: Option<i64>,
) -> Option<super::super::account_control::forecast::RequestShape> {
    /// 一次调用的输出 token 均值（线上两周实测约 0.7k）。
    const EXPECTED_COMPLETION: u32 = 700;
    /// 热请求每轮新增、需要写进缓存的内容（工具结果、新问题）。
    const WARM_NEW_TOKENS: u32 = 3_000;
    /// 预扣用的是 tiktoken 口径，Claude 的真实计数偏高；冷启动是额度消耗的大头，宁可高估。
    const PROMPT_MARGIN_PERCENT: u32 = 110;
    let prompt = bill
        .est_prompt
        .saturating_mul(PROMPT_MARGIN_PERCENT)
        .saturating_div(100);
    let usage = |read: u32, written: u32| TokenUsage {
        prompt_tokens: prompt,
        cached_tokens: read,
        cache_read_reported: true,
        cache_write_reported: true,
        cache_write_tokens: written,
        cache_write_5m_tokens: Some(written),
        cache_write_1h_tokens: Some(0),
        completion_tokens: EXPECTED_COMPLETION,
        ..TokenUsage::default()
    };
    let price = |usage: TokenUsage| {
        okapi_pricing::calculate(&bill.book, &bill.calc, usage)
            .ok()
            .map(|quote| quote.list_price.as_micros() as f64 / 1_000_000.0)
    };
    let fresh = WARM_NEW_TOKENS.min(prompt);
    Some(super::super::account_control::forecast::RequestShape {
        prompt_tokens: bill.est_prompt,
        cold_usd: price(usage(0, prompt))?,
        warm_usd: price(usage(prompt - fresh, fresh))?,
        warm_key,
    })
}

/// 候选全空时最早多少秒后可能有账号回来：被上游额度挡下的账号窗口重置、池里冷却中的 key 到期，
/// 取最早的那个。两样都不知道时为 None——不编一个数给客户端。
pub(super) async fn recovery_secs(
    bill: &RequestBilling,
    next_quota_reset: Option<i64>,
) -> Option<u64> {
    let chain: Vec<&str> = bill.pool_chain.iter().map(String::as_str).collect();
    let cooldown = okapi_store::channels::next_key_recovery(&bill.state.pg, &bill.model, &chain)
        .await
        .inspect_err(|err| tracing::warn!(error = %err, "查询 key 冷却到期时刻失败"))
        .ok()
        .flatten()
        .map(|at| at.timestamp());
    let at = next_quota_reset.into_iter().chain(cooldown).min()?;
    let secs = at.saturating_sub(chrono::Utc::now().timestamp());
    Some(u64::try_from(secs).unwrap_or(0))
}

/// Read-only playground contract: same identity, canonical model, group and
/// routing pool as a real request; no reservation, rate counter or upstream call.
pub async fn playground_parameters(
    state: &AppState,
    headers: &HeaderMap,
    model: &str,
) -> Result<okapi_providers::model_parameters::ParameterProfile, AppError> {
    okapi_engine::bridge::playground_parameters(state, headers, model).await
}
