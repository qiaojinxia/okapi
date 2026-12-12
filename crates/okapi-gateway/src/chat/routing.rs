//! 选路：可用候选的筛选与排序、恢复时间估计、playground 参数。
use super::super::execution_plan::{ExecutionPlan, Requirements};
use super::super::ingress::Ingress;
use super::super::scheduler::Strategy;
use super::super::state::AppState;
use super::{ForwardFailure, ProbeInfo, RequestBilling, lost_tools, model_candidates};
use axum::http::{HeaderMap, StatusCode};
use okapi_api::codes;
use okapi_domain::TokenUsage;
use okapi_kernel::error::AppError;
use okapi_kernel::sched_redis::response_affinity;
use okapi_providers::convert::tool_loss::ToolLossPolicy;
use std::sync::Arc;

// Responses WS 逐轮从数据库读取候选，复用 HTTP 的权限/能力/历史绑定过滤。
#[allow(clippy::too_many_lines)]
pub(super) async fn eligible_candidates(
    bill: &RequestBilling,
    info: &ProbeInfo,
    fresh: bool,
) -> Result<(super::super::scheduler::CandidateQueue, Option<i64>), ForwardFailure> {
    // 候选直接查选路快照（热路径零 PG 读；写入方失效后各副本重载，TTL 兜底）。按池链合并：
    // 不同池的候选集合不同，混用会把别的池的渠道发给用户。续聊（response_parent）要最新拓扑
    use super::super::scheduler::CandidateSet;
    // 模型级降级换了型号：按配置的池列表给这个型号重新挑主池（它可能只登记在排在前面的池里）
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
    let strategy = Strategy::parse(bill.pool_strategy.as_deref());
    let mut candidates = if bill.pin.is_some() {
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
    // 与诊断和接入示例共用入口规则；配置正常但入口错误时不要报服务不可用。
    // 仅当过滤后还有候选却全被入口协议挡下时才报 UNSUPPORTED_ENDPOINT；
    // 若已被池护栏 / 成员过滤筛空，应走后面的 503 NO_AVAILABLE_CHANNEL。
    let before_ingress = candidates.len();
    candidates.retain(|c| bill.ingress.accepts(c, &bill.model));
    if before_ingress > 0 && candidates.is_empty() {
        return Err(ForwardFailure::app(
            AppError::new(StatusCode::BAD_REQUEST, codes::UNSUPPORTED_ENDPOINT)
                .with_param(Ingress::available_endpoints(raw.as_ref(), &bill.model).join(",")),
            0,
            None,
        ));
    }
    // 仅限真机的渠道（client_profile.native_only）：其它客户端跳过它们，
    // 由同池其它渠道与降级池承接；被这一条筛空单独给错误码，不冒充渠道全挂。
    if let Some(pin) = &bill.pin {
        candidates.retain(|c| pin.matches(c));
        if candidates.is_empty() {
            return Err(ForwardFailure::app(
                AppError::new(StatusCode::SERVICE_UNAVAILABLE, codes::NO_AVAILABLE_CHANNEL)
                    .with_param("channel_test"),
                0,
                None,
            ));
        }
    }
    // 渠道级客户端白名单（settings.allowed_clients）：不满足的渠道跳过让其它渠道承接；
    // 全被挡下时返回 403 client_not_allowed（管理员点名测试不受此限）。
    if bill.pin.is_none() {
        let before = candidates.len();
        candidates.retain(|c| c.allows_client(bill.client_type));
        if before > 0 && candidates.is_empty() {
            return Err(ForwardFailure::app(
                okapi_kernel::clients::client_not_allowed_error(bill.client_type),
                0,
                None,
            ));
        }
    }
    // 账号测试是管理员点名测这条渠道，不受「仅限真机」约束
    if !bill.claude_code_native && bill.pin.is_none() {
        let before = candidates.len();
        candidates.retain(|c| !okapi_providers::profiles::native_only(&c.extensions));
        if before > 0 && candidates.is_empty() {
            return Err(ForwardFailure::app(
                AppError::new(StatusCode::FORBIDDEN, codes::CLAUDE_CODE_CLIENT_REQUIRED),
                0,
                None,
            ));
        }
    }
    // 只接官方 Codex 客户端的渠道（extensions.codex_client）：同上，第三方客户端与版本不在窗口里的
    // 跳过它们；被这一条筛空时说清是不是官方客户端、版本差在哪。
    if bill.pin.is_none() {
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
    }
    let requirements = Requirements {
        tools: info.needs_tools,
        vision: info.needs_vision,
        server_tools: bill.server_tools.has_tools(),
    };
    candidates
        .retain(|c| ExecutionPlan::compile(bill.ingress, c, &bill.model, requirements).is_ok());
    // 转成别家方言会丢工具：渠道按 tool_loss_policy 决定还能不能走。全被挡下时说清是哪些工具
    // 过不去，而不是笼统的「没有可用渠道」——静默丢掉客户端工具，agent 就在看不见工具的情况下作答。
    let lost = lost_tools(info, bill);
    if !lost.is_empty() {
        let before = candidates.len();
        candidates.retain(|c| {
            ExecutionPlan::compile(bill.ingress, c, &bill.model, requirements)
                .is_ok_and(|plan| !plan.converts(bill.ingress))
                || ToolLossPolicy::parse(c.tool_loss_policy.as_deref()).admits(&lost)
        });
        if before > 0 && candidates.is_empty() {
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
    // 模型没配工具价格的搜索/抓取只走订阅：API key 渠道上游按次收费，不能白送
    if bill.server_tools.subscription_only() {
        candidates.retain(|c| super::super::oauth_cred::is_oauth_provider(&c.provider));
        if candidates.is_empty() {
            return Err(ForwardFailure::app(
                AppError::new(StatusCode::BAD_REQUEST, codes::SERVER_TOOL_UNPRICED)
                    .with_param("tools"),
                0,
                None,
            ));
        }
    }
    // 负毛利熔断（§11.34）：该分组打这条渠道在亏钱，摘掉让同池其它渠道承接
    let quota_order = super::super::account_control::QuotaOrder::for_policy(
        strategy,
        &bill.effective_policy,
        bill.est_prompt,
    );
    // L2 会话粘性映射、`(channel_key, model)` Redis 冷却与额度准入（无额度钩子时）相互独立，
    // 并发收敛以压平首字前 Redis RTT；有额度观测的订阅渠道需要先读热会话再估价。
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
        let warm_key = sticky_hit
            .filter(|hit| {
                hit.is_warm(
                    chrono::Utc::now().timestamp(),
                    super::super::account_control::forecast::WARM_WINDOW_SECS,
                )
            })
            .map(|hit| hit.key);
        let shape = forecast_shape(bill, warm_key);
        let retained = bill
            .state
            .retain_margin_ok_ordered(&bill.group, &mut candidates, quota_order, shape.as_ref())
            .await;
        (sticky_hit, active_cooldowns, warm_key, retained)
    } else {
        let (sticky_hit, active_cooldowns, retained) = Box::pin(async {
            let retain_fut = bill.state.retain_margin_ok_ordered(
                &bill.group,
                &mut candidates,
                quota_order,
                None,
            );
            tokio::join!(sticky_fut, cooldown_fut, retain_fut)
        })
        .await;
        let warm_key = sticky_hit
            .filter(|hit| {
                hit.is_warm(
                    chrono::Utc::now().timestamp(),
                    super::super::account_control::forecast::WARM_WINDOW_SECS,
                )
            })
            .map(|hit| hit.key);
        (sticky_hit, active_cooldowns, warm_key, retained)
    };
    // 跳过处于 `(channel_key, model)` Redis 冷却中的候选（如 model_not_found / 地区限制），
    // 不影响同一把 key 上的其它模型；管理员点名测试（pin）不受冷却过滤。
    let mut next_model_cooldown: Option<i64> = None;
    if !active_cooldowns.is_empty() && !candidates.is_empty() {
        next_model_cooldown = candidates
            .iter()
            .filter_map(|c| active_cooldowns.get(&c.channel_key_id).copied())
            .min();
        candidates.retain(|c| !active_cooldowns.contains_key(&c.channel_key_id));
    }
    if candidates.is_empty() {
        let mut err = AppError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            super::super::state::no_candidates_code(retained.margin_removed),
        );
        let earliest = [retained.next_quota_reset, next_model_cooldown]
            .into_iter()
            .flatten()
            .min();
        if retained.margin_removed == 0
            && let Some(secs) = recovery_secs(bill, earliest).await
        {
            err = err.with_retry_after(secs);
        }
        return Err(ForwardFailure::app(err, 0, None));
    }

    // 续聊只允许当前仍有权限、能力和可用性的原账号；不可借 L2 或 failover 改投。
    if let Some(parent) = &bill.response_parent {
        candidates.retain(|c| parent.binding.matches(c));
        if candidates.is_empty() {
            return Err(ForwardFailure::app(
                response_affinity::unavailable(),
                0,
                None,
            ));
        }
    }

    // L2 会话粘性命中：把映射的 channel_key 提到候选首位（§3.2）
    let sticky_key = sticky_hit.map(|hit| hit.key);
    let position =
        sticky_key.and_then(|kid| candidates.iter().position(|c| c.channel_key_id == kid));
    if let Some(position) = position {
        let hit = candidates.remove(position);
        candidates.insert(0, hit);
    }

    Ok((candidates.with_warm_key(warm_key), sticky_key))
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
