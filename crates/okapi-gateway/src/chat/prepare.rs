//! 准入：模型解析（含变体与推理指令）、估价与预扣、兜底模型冻结。
use super::super::estimate;
use super::super::ingress::Ingress;
use super::super::state::AppState;
use super::{
    AdmittedFallback, CancelRefund, FailureReply, ForwardFailure, ProbeInfo, RequestBilling,
    SettlementHandoff, UnifiedReasoning, admitted_completion_cap, default_output_cap,
    media_tokens_async, model_candidates, price_above_max, resolve_model, settle_failure,
    try_model, upstream_passthrough_response, user_agent,
};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use bytes::Bytes;
use okapi_api::codes;
use okapi_domain::pool_policy::EffectivePoolPolicy;
use okapi_domain::{ModelCode, Money, TokenUsage};
use okapi_kernel::clients::ClientIdentity;
use okapi_kernel::error::AppError;
use okapi_kernel::policies::ConversationArchivePolicy;
use okapi_kernel::sched_redis::response_affinity::{self, ResponseParent};
use okapi_pricing::{CalcContext, PriceBook, Quote};
use okapi_providers::profiles::AdmissionHints;
use okapi_providers::reasoning::{self, ReasoningDirective};
use okapi_store::AuthedKey;
use okapi_store::channels::ResolvedModel;
use okapi_store::pool_policy::StoredPoolPolicy;
use std::sync::Arc;
use std::time::Instant;
use uuid::Uuid;

/// 模型解析 + 修饰符（§4.4 / §11.25）：全名（含别名）直命中优先，未命中才按修饰符
/// 语法剥基名重试。`@key:value` 与旧的 `-high/-thinking[-N]` 两种写法都认，且**归一到
/// 同一个规范计费名**。
///
/// 返回的第三项是**规范计费名**（如 `gpt-5@effort:high`）：它只用于定价与记账，
/// 路由仍走基座 canonical——渠道声明的是基座模型名，拿变体名去选渠道会一个候选都选不到。
pub(super) async fn resolve_with_directive(
    state: &AppState,
    requested: &str,
) -> Result<
    Option<(
        okapi_store::channels::ResolvedModel,
        Option<ReasoningDirective>,
        Option<String>,
    )>,
    AppError,
> {
    okapi_engine::bridge::resolve_with_directive(state, requested).await
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn handle_chat(
    state: &AppState,
    headers: &HeaderMap,
    body: &Bytes,
    mut parsed: Option<serde_json::Value>,
    request_id: Uuid,
    started: Instant,
    ingress: Ingress,
    info: &ProbeInfo,
) -> Result<Response, AppError> {
    if parsed.is_none() {
        parsed = serde_json::from_slice(body).ok();
    }
    let bill = prepare_chat(
        state,
        headers,
        body,
        parsed.as_ref(),
        request_id,
        started,
        ingress,
        info,
    )
    .await?;
    // 预扣已建立且两行之间没有 await：此后 handler 被丢弃也会退款
    let cancel = CancelRefund::arm(&bill);
    let outcome = match Box::pin(forward(&bill, info, body, parsed)).await {
        Ok(resp) => Ok(resp),
        Err(failure) => {
            // 若 `attempt_json` 等路径已通过 `bill.settlement.hand_off()` 移交终态结算责任（含
            // `settle_commit` 算价失败已完成退款与终态落库，或 `settle_success` 已承接提交），
            // 此处不得再次退款或覆写终态账单记录。
            if !bill.settlement.handed_off() {
                settle_failure(&bill, &failure).await;
            }
            match failure.reply {
                FailureReply::App(err) => Err(err),
                FailureReply::Upstream { status, body } => Ok(upstream_passthrough_response(
                    ingress, status, body, request_id,
                )),
            }
        }
    };
    cancel.disarm();
    outcome
}

struct PrefetchedInputs {
    response_parent: Option<ResponseParent>,
    rules_in: super::super::rule_inputs::RuleInputs,
    stored_policy: Arc<StoredPoolPolicy>,
    member_limit_result: Result<(), AppError>,
}

/// 首字前独立只读 IO 并发收敛（Responses 父绑定 / 规则输入 / 池策略 / 成员与令牌周期消费）；
/// `member_limit_result` 延迟到预扣前再 `?` 抛出，保持与 `tools` / `price_above_max` 一致的错误优先级且零副作用。
async fn prefetch_admission_inputs(
    state: &AppState,
    book: &PriceBook,
    key: &AuthedKey,
    ingress: Ingress,
    body: &Bytes,
    parsed: Option<&serde_json::Value>,
    primary_pool: &str,
) -> Result<PrefetchedInputs, AppError> {
    let (response_parent, rules_in, stored_policy, member_limit_result) = Box::pin(async {
        let parent_fut = async {
            if matches!(ingress, Ingress::Responses | Ingress::ResponsesCompact) {
                if let Some(value) = parsed {
                    response_affinity::resolve_parent_value(
                        &state.sched,
                        key.user_id,
                        key.key_id,
                        value,
                    )
                    .await
                } else {
                    response_affinity::resolve_parent(&state.sched, key.user_id, key.key_id, body)
                        .await
                }
            } else {
                Ok(None)
            }
        };
        tokio::join!(
            parent_fut,
            super::super::rule_inputs::collect(state, book, key.user_id),
            state.load_pool_policy(primary_pool),
            super::super::auth::check_member_limit(state, key),
        )
    })
    .await;
    Ok(PrefetchedInputs {
        response_parent: response_parent?,
        rules_in,
        stored_policy,
        member_limit_result,
    })
}

struct PrimaryEstimate {
    est_prompt: u32,
    density: u32,
    completion_cap: u32,
    server_tools: super::super::server_tools::ToolAdmission,
    base_usage: TokenUsage,
}

async fn estimate_primary_usage(
    ingress: Ingress,
    info: &ProbeInfo,
    meta: &ResolvedModel,
    body: &Bytes,
    parsed: Option<&serde_json::Value>,
) -> Result<PrimaryEstimate, AppError> {
    // 估价（预扣补全缺省 = models.max_output，无则 2048，§5.1）
    let est_prompt = info.prompt_tokens;
    let density = estimate::prompt_density(est_prompt, info.prompt_chars);
    // 图片与附件输入另计（密度只描述文本，先算完再加；大体积 PDF 卸载到阻塞线程池）
    let media_tokens = match info.media_tokens {
        Some(tokens) => tokens,
        None => match parsed {
            Some(v) => media_tokens_async(ingress, v).await,
            None => 0,
        },
    };
    let est_prompt = est_prompt.saturating_add(media_tokens);
    let completion_cap = admitted_completion_cap(
        ingress,
        info.completion_cap_req,
        meta.max_output.and_then(|v| u32::try_from(v).ok()),
    );
    let mut server_tools = parsed
        .ok_or("tools")
        .and_then(super::super::server_tools::ToolAdmission::from_value)
        .map_err(|param| AppError::bad_request().with_param(param))?;
    if let Some(value) = parsed {
        server_tools.remember_source(body, value);
    }
    let base_usage = TokenUsage {
        server_tool_usage: server_tools.estimated_usage(),
        prompt_tokens: est_prompt,
        cached_tokens: 0,
        cache_read_reported: false,
        cache_write_reported: false,
        cache_write_tokens: 0,
        audio_prompt_tokens: 0,
        image_prompt_tokens: 0,
        completion_tokens: completion_cap.saturating_mul(info.choices),
        audio_completion_tokens: 0,
        reasoning_tokens: 0,
        ..TokenUsage::default()
    };
    Ok(PrimaryEstimate {
        est_prompt,
        density,
        completion_cap,
        server_tools,
        base_usage,
    })
}

async fn resolve_fallbacks(
    state: &AppState,
    canonical: &str,
    eligible: &[&str],
    configured_pools: &[&str],
) -> Result<Vec<(ResolvedModel, AdmissionHints)>, AppError> {
    match eligible {
        [] => Ok(Vec::new()),
        [fb] => {
            if let Some(fallback) = resolve_model(state, fb).await?
                && fallback.canonical != canonical
            {
                let hints = admission_hints(state, &fallback.canonical, configured_pools).await;
                Ok(vec![(fallback, hints)])
            } else {
                Ok(Vec::new())
            }
        }
        many => {
            let results = Box::pin(futures::future::join_all(many.iter().map(|fb| async {
                let Some(fallback) = resolve_model(state, fb).await? else {
                    return Ok::<_, AppError>(None);
                };
                if fallback.canonical == canonical {
                    return Ok(None);
                }
                let hints = admission_hints(state, &fallback.canonical, configured_pools).await;
                Ok(Some((fallback, hints)))
            })))
            .await;
            let mut out = Vec::with_capacity(many.len());
            for item in results {
                if let Some(pair) = item? {
                    out.push(pair);
                }
            }
            Ok(out)
        }
    }
}

struct FrozenReservation {
    reserved_amount: Money,
    reserved_tokens: u64,
    fallback_models: Vec<AdmittedFallback>,
    snapshot: Arc<serde_json::Value>,
}

/// Freeze every usable one-hop fallback before reserve. Never discover a dearer
/// fallback after the hold has already been established.
async fn freeze_reservation(
    state: &AppState,
    ctx: &QuoteCtx<'_>,
    quoted: &PrimaryQuote,
    prefs: &super::super::routing_prefs::RoutingPrefs,
    configured_pools: &[&str],
) -> Result<FrozenReservation, AppError> {
    let mut reserved_amount = quoted.est_quote.amount;
    let mut reserved_tokens = reserved_token_count(&quoted.est_usage);
    let mut fallback_models = Vec::new();
    let mut reservation_candidates = vec![super::super::reservation::Candidate::new(
        "primary",
        ctx.canonical,
        ctx.calc.model.as_str(),
        quoted.est_usage,
        &quoted.est_quote,
    )?];
    let include_fallbacks =
        prefs.allow_fallbacks && ctx.response_parent.is_none() && ctx.pin.is_none();
    if include_fallbacks {
        let eligible: Vec<&str> = ctx
            .meta
            .fallback_models
            .iter()
            .filter(|fb| fb.as_str() != ctx.canonical && ctx.key.allows_model(fb))
            .map(String::as_str)
            .collect();
        for (fallback, hints) in
            resolve_fallbacks(state, ctx.canonical, &eligible, configured_pools).await?
        {
            let mut fallback_calc = ctx.calc.clone();
            fallback_calc.model = ModelCode::from(fallback.canonical.as_str());
            let fallback_cap = admitted_completion_cap(
                ctx.ingress,
                ctx.info.completion_cap_req,
                fallback.max_output.and_then(|n| u32::try_from(n).ok()),
            );
            let fallback_usage = with_admission_hints(
                TokenUsage {
                    completion_tokens: fallback_cap.saturating_mul(ctx.info.choices),
                    ..quoted.estimate.base_usage
                },
                hints,
            );
            // 兜底链里没给工具定价、报价失败、超单价上限或冻结失败的备选直接跳过，不拖垮主模型
            if !quoted
                .estimate
                .server_tools
                .allows_fallback(ctx.book, &fallback_calc.model)
            {
                continue;
            }
            let Ok(quote) =
                quoted
                    .estimate
                    .server_tools
                    .quote(ctx.book, &fallback_calc, fallback_usage)
            else {
                continue;
            };
            if price_above_max(&quote, prefs).is_some() {
                continue;
            }
            let candidate = match super::super::reservation::Candidate::new(
                "fallback",
                &fallback.canonical,
                fallback_calc.model.as_str(),
                fallback_usage,
                &quote,
            ) {
                Ok(candidate) => candidate,
                Err(error) => {
                    tracing::warn!(model = %fallback.canonical, %error, "备选模型预扣冻结失败，跳过这条备选");
                    continue;
                }
            };
            reservation_candidates.push(candidate);
            reserved_amount = reserved_amount.max(quote.amount);
            reserved_tokens = reserved_tokens.max(reserved_token_count(&fallback_usage));
            let has_tier_pricing = ctx.book.has_tiers(&fallback_calc.model);
            fallback_models.push(AdmittedFallback {
                model: fallback.canonical.clone(),
                calc: fallback_calc,
                completion_cap: fallback_cap,
                default_output_cap: default_output_cap(
                    ctx.info.completion_cap_req,
                    fallback.max_output.and_then(|n| u32::try_from(n).ok()),
                ),
                has_tier_pricing,
            });
        }
    }
    let snapshot = Arc::new(super::super::reservation::freeze(
        &ctx.info.requested_model,
        reserved_amount,
        reservation_candidates,
    )?);
    Ok(FrozenReservation {
        reserved_amount,
        reserved_tokens,
        fallback_models,
        snapshot,
    })
}

struct BillingInputs<'a> {
    state: &'a AppState,
    headers: &'a HeaderMap,
    body: &'a Bytes,
    parsed: Option<&'a serde_json::Value>,
    request_id: Uuid,
    started: Instant,
    ingress: Ingress,
    info: &'a ProbeInfo,
    key: &'a AuthedKey,
    meta: &'a ResolvedModel,
    canonical: String,
    book: Arc<PriceBook>,
    calc: CalcContext,
    quoted: PrimaryQuote,
    intent: RequestIntent,
    response_parent: Option<ResponseParent>,
    pin: Option<super::super::channel_test::ChannelPin>,
    frozen: FrozenReservation,
    archive_policy: ConversationArchivePolicy,
}

/// 预扣已建立后的**纯同步**装配：刻意不为 `async`，在编译期保证
/// `admission::reserve(...).await?` 之后到调用方装上 `CancelRefund` 之间绝无 `.await`
/// （避免客户端在此窗口断开导致预扣与并发槽悬到 TTL 过期）。
fn finalize_billing(
    input: BillingInputs<'_>,
    reserved: super::super::admission::Reserved,
) -> RequestBilling {
    let trace = super::super::diagnostics::Trace::current()
        .unwrap_or_else(|| super::super::diagnostics::Trace::new(input.headers));
    if let Some(directive) = input.intent.directive {
        trace.set(
            "reasoning_effort",
            serde_json::json!(directive.effective_effort().as_str()),
        );
    }
    if !input.quoted.effective_policy.matched_rules.is_empty() {
        trace.set(
            "pool_policy_rules",
            serde_json::json!(&input.quoted.effective_policy.matched_rules),
        );
    }
    let effective_strategy = Some(input.quoted.effective_policy.strategy.clone());
    let archive = (input.archive_policy.enabled && input.pin.is_none()).then(|| {
        Arc::new(match input.parsed {
            Some(value) => okapi_engine::conversation_archive::prepare_request_value(
                value,
                input.archive_policy.max_body_bytes(),
            ),
            None => okapi_engine::conversation_archive::prepare_request(
                input.body,
                input.archive_policy.max_body_bytes(),
            ),
        })
    });
    let claude_code_native = input.ingress == Ingress::Anthropic
        && okapi_providers::profiles::is_native_claude_code(input.body, user_agent(input.headers));
    let client_identity =
        ClientIdentity::detect(input.headers).with_claude_code_native(claude_code_native);
    let has_tier_pricing = input
        .book
        .has_tiers(&ModelCode::from(input.canonical.as_str()));
    RequestBilling {
        trace,
        state: input.state.clone(),
        ingress: input.ingress,
        book: input.book,
        calc: input.calc,
        prefs: input.intent.prefs,
        unified_reasoning: input.intent.unified_reasoning,
        user_id: input.key.user_id,
        key_id: input.key.key_id,
        member_user_id: input.key.member_user_id,
        request_id: input.request_id,
        reservation_pool: reserved.pool,
        source_window: reserved.source_window,
        est_prompt: input.quoted.estimate.est_prompt,
        density: input.quoted.estimate.density,
        completion_cap: input.quoted.estimate.completion_cap,
        choices: input.info.choices,
        default_output_cap: default_output_cap(
            input.info.completion_cap_req,
            input.meta.max_output.and_then(|v| u32::try_from(v).ok()),
        ),
        directive: input.intent.directive,
        model: input.canonical,
        requested_model: input.info.requested_model.clone(),
        group: input.key.group_code.clone(),
        is_stream: input.info.stream,
        started: input.started,
        response_parent: input.response_parent,
        session: input.info.session.clone(),
        client_type: client_identity.as_str(),
        claude_code_native,
        codex_client: okapi_providers::profiles::codex_client::detect(input.headers),
        client_ip: okapi_kernel::clients::detect_client_ip(input.headers),
        client_headers: Arc::new(super::super::oauth_cred::client_headers(input.headers)),
        user_agent: user_agent(input.headers).map(str::to_owned),
        pools: match &input.pin {
            Some(pin) => pin.pools.clone(),
            None => input
                .key
                .pool_chain()
                .into_iter()
                .map(str::to_owned)
                .collect(),
        },
        pool_chain: input.quoted.pool_chain,
        pin: input.pin.map(Arc::new),
        pool_strategy: effective_strategy,
        effective_policy: input.quoted.effective_policy,
        service_tier: input.info.service_tier.clone(),
        has_tier_pricing,
        fallback_models: Arc::new(input.frozen.fallback_models),
        server_tools: input.quoted.estimate.server_tools,
        reserved_amount: input.frozen.reserved_amount,
        reservation_snapshot: input.frozen.snapshot,
        downgraded_from: None,
        settlement: SettlementHandoff::default(),
        archive,
    }
}

struct RequestIntent {
    directive: Option<ReasoningDirective>,
    unified_reasoning: UnifiedReasoning,
    prefs: super::super::routing_prefs::RoutingPrefs,
}

fn resolve_request_intent(
    body: &Bytes,
    parsed: Option<&serde_json::Value>,
    model_directive: Option<ReasoningDirective>,
    est_quote: &Quote,
) -> Result<RequestIntent, AppError> {
    let request_reasoning = parsed.map_or_else(
        || reasoning::parse_request(body),
        reasoning::parse_request_value,
    );
    let directive = request_reasoning.merge(model_directive);
    let unified_reasoning = if parsed.is_none_or(reasoning::has_unified_object) {
        UnifiedReasoning::Present
    } else {
        UnifiedReasoning::Absent
    };
    let prefs = match parsed {
        Some(value) => super::super::routing_prefs::parse_value(value)?,
        None => super::super::routing_prefs::parse(body)?,
    };
    if let Some(over) = price_above_max(est_quote, &prefs) {
        return Err(
            AppError::new(StatusCode::PAYMENT_REQUIRED, codes::PRICE_ABOVE_MAX).with_param(over),
        );
    }
    Ok(RequestIntent {
        directive,
        unified_reasoning,
        prefs,
    })
}

async fn authenticate_and_resolve(
    state: &AppState,
    headers: &HeaderMap,
    info: &ProbeInfo,
) -> Result<
    (
        Arc<AuthedKey>,
        ResolvedModel,
        Option<ReasoningDirective>,
        Option<String>,
    ),
    AppError,
> {
    let key = match &info.authenticated {
        Some(key) => Arc::clone(key),
        None => super::super::auth::authenticate_data_plane(state, headers).await?,
    };
    let Some((meta, directive, variant)) =
        resolve_with_directive(state, &info.requested_model).await?
    else {
        return Err(AppError::new(StatusCode::NOT_FOUND, codes::MODEL_NOT_FOUND));
    };
    if !key.allows_model(&meta.canonical) {
        return Err(AppError::new(
            StatusCode::FORBIDDEN,
            codes::MODEL_NOT_ALLOWED,
        ));
    }
    Ok((key, meta, directive, variant))
}

struct QuoteCtx<'a> {
    key: &'a AuthedKey,
    meta: &'a ResolvedModel,
    canonical: &'a str,
    book: &'a PriceBook,
    calc: &'a CalcContext,
    ingress: Ingress,
    info: &'a ProbeInfo,
    body: &'a Bytes,
    parsed: Option<&'a serde_json::Value>,
    directive: Option<ReasoningDirective>,
    stored_policy: &'a StoredPoolPolicy,
    following: &'a [&'a str],
    pin: Option<&'a super::super::channel_test::ChannelPin>,
    response_parent: Option<&'a ResponseParent>,
}

struct PrimaryQuote {
    estimate: PrimaryEstimate,
    effective_policy: Arc<EffectivePoolPolicy>,
    pool_chain: Vec<String>,
    est_usage: TokenUsage,
    est_quote: Quote,
}

async fn quote_primary_request(
    state: &AppState,
    ctx: &QuoteCtx<'_>,
    mut estimate: PrimaryEstimate,
) -> Result<PrimaryQuote, AppError> {
    let req_features = okapi_domain::pool_policy::RequestFeatures {
        model: ctx.canonical,
        prompt_tokens: estimate.est_prompt,
        has_tools: ctx.info.needs_tools || estimate.server_tools.has_tools(),
        has_warm_cache: false,
        session_key: ctx.info.session.as_deref(),
    };
    let effective_policy = Arc::new(ctx.stored_policy.resolve(ctx.following, &req_features));
    let pool_chain: Vec<String> = match ctx.pin {
        Some(pin) => pin.pools.clone(),
        None => effective_policy.pool_chain.clone(),
    };
    let pool_refs: Vec<&str> = pool_chain.iter().map(String::as_str).collect();
    let est_usage = with_admission_hints(
        estimate.base_usage,
        admission_hints(state, ctx.canonical, &pool_refs).await,
    );
    estimate.server_tools.admit(ctx.book, &ctx.calc.model);
    let est_quote = estimate.server_tools.quote(ctx.book, ctx.calc, est_usage)?;
    Ok(PrimaryQuote {
        estimate,
        effective_policy,
        pool_chain,
        est_usage,
        est_quote,
    })
}

async fn enforce_request_filter(
    state: &AppState,
    ctx: okapi_engine::content_filter::FilterContext<'_>,
    parsed: Option<&serde_json::Value>,
) -> Result<(), AppError> {
    if let Some(value) = parsed {
        okapi_engine::content_filter::enforce_text(state, ctx, |max_bytes| {
            okapi_kernel::content_filter::extract_chat_text(value, max_bytes)
        })
        .await?;
    }
    Ok(())
}

async fn quote_and_freeze(
    state: &AppState,
    ctx: &QuoteCtx<'_>,
) -> Result<(PrimaryQuote, RequestIntent, FrozenReservation), AppError> {
    let estimate =
        estimate_primary_usage(ctx.ingress, ctx.info, ctx.meta, ctx.body, ctx.parsed).await?;
    let quoted = quote_primary_request(state, ctx, estimate).await?;
    let intent = resolve_request_intent(ctx.body, ctx.parsed, ctx.directive, &quoted.est_quote)?;
    let configured_pools: Vec<&str> = ctx.pin.map_or_else(
        || ctx.key.pool_chain(),
        |p| p.pools.iter().map(String::as_str).collect(),
    );
    let frozen = freeze_reservation(state, ctx, &quoted, &intent.prefs, &configured_pools).await?;
    Ok((quoted, intent, frozen))
}

// HTTP 与 Responses WS 每轮共用的鉴权、限额、报价与预扣链。
#[allow(clippy::too_many_arguments)]
pub(super) async fn prepare_chat(
    state: &AppState,
    headers: &HeaderMap,
    body: &Bytes,
    parsed: Option<&serde_json::Value>,
    request_id: Uuid,
    started: Instant,
    ingress: Ingress,
    info: &ProbeInfo,
) -> Result<RequestBilling, AppError> {
    let (key, meta, directive, variant) = authenticate_and_resolve(state, headers, info).await?;
    let canonical = meta.canonical.clone();
    // 鉴权与模型白名单通过后再按需解析请求体，避免未认证流量白耗解析开销。
    let owned_parsed = parsed
        .is_none()
        .then(|| serde_json::from_slice(body).ok())
        .flatten();
    let parsed = parsed.or(owned_parsed.as_ref());
    let filter_ctx = okapi_engine::content_filter::FilterContext {
        headers,
        key: &key,
        request_id,
        endpoint: ingress.endpoint(),
        model: &canonical,
    };
    enforce_request_filter(state, filter_ctx, parsed).await?;

    let book = state.pricebook.load();
    let pin = super::super::channel_test::current();
    let serving =
        super::super::candidates::serving_chain(state, &canonical, &key.pool_chain()).await;
    let primary_pool = serving
        .first()
        .map_or(okapi_store::channels::DEFAULT_POOL, String::as_str);
    let following: Vec<&str> = serving.iter().skip(1).map(String::as_str).collect();
    let prefetched =
        prefetch_admission_inputs(state, &book, &key, ingress, body, parsed, primary_pool).await?;
    let now = chrono::Utc::now();
    // 计价名（§11.25）：变体有价用变体，否则回退基座；路由仍用 `canonical`。
    let billing_model = variant
        .filter(|v| book.has_model(&ModelCode::from(v.as_str())))
        .unwrap_or_else(|| canonical.clone());
    let calc = super::super::admission::calc_context(
        &key,
        &billing_model,
        prefetched.rules_in,
        now,
        info.service_tier.clone(),
    );
    let response_parent = prefetched.response_parent;
    let quote_ctx = QuoteCtx {
        key: &key,
        meta: &meta,
        canonical: &canonical,
        book: &book,
        calc: &calc,
        ingress,
        info,
        body,
        parsed,
        directive,
        stored_policy: &prefetched.stored_policy,
        following: &following,
        pin: pin.as_ref(),
        response_parent: response_parent.as_ref(),
    };
    let (quoted, intent, frozen) = quote_and_freeze(state, &quote_ctx).await?;
    prefetched.member_limit_result?;
    super::super::admission::check_group_and_model_rates(state, &key, &canonical).await?;
    let archive_policy = state.conversation_archive_policy().await;
    let (amount, tokens) = (frozen.reserved_amount, frozen.reserved_tokens);
    let reserved =
        super::super::admission::reserve(state, &key, request_id, amount, tokens, now).await?;
    Ok(finalize_billing(
        BillingInputs {
            state,
            headers,
            body,
            parsed,
            request_id,
            started,
            ingress,
            info,
            key: &key,
            meta: &meta,
            canonical,
            book: Arc::clone(&book),
            calc,
            quoted,
            intent,
            response_parent,
            pin,
            frozen,
            archive_policy,
        },
        reserved,
    ))
}

/// 模型级降级（DESIGN §3.4.1）：请求模型**零可用候选**（渠道停用/冷却/全被限住）
/// 时按 `models.fallback_models` 顺序改投。三条铁律：
/// - 只有零候选（含入口协议不匹配、只剩仅限真机的渠道）触发——上游 4xx/5xx 是"打过了没打通"，
///   换模型只会藏住真实错误并让用户为两次调用付钱；
/// - 单跳：只读请求模型自己的链，不递归降级模型的链；
/// - 按实际服务模型计费（fallback_billing 重建计费上下文，快照记 requested_model）。
pub(super) async fn forward(
    bill: &RequestBilling,
    info: &ProbeInfo,
    body: &Bytes,
    mut parsed: Option<serde_json::Value>,
) -> Result<Response, ForwardFailure> {
    let first = try_model(bill, info, body, &mut parsed).await;
    let zero_candidates = matches!(
        &first,
        Err(f) if matches!(
            f.error_code.as_str(),
            codes::NO_AVAILABLE_CHANNEL
                | codes::UNSUPPORTED_ENDPOINT
                | codes::CLAUDE_CODE_CLIENT_REQUIRED
                | codes::CODEX_CLIENT_REQUIRED
                | codes::CLIENT_NOT_ALLOWED
        )
    );
    if !zero_candidates || bill.fallback_models.is_empty() || bill.response_parent.is_some() {
        return not_found_when_unconfigured(bill, first).await;
    }
    for fb in bill.fallback_models.iter() {
        let fb_bill = fallback_billing(bill, fb);
        tracing::info!(
            request_id = %bill.request_id,
            requested = %bill.model,
            fallback = %fb_bill.model,
            "请求模型零可用候选，模型级降级"
        );
        match try_model(&fb_bill, info, body, &mut parsed).await {
            // 降级模型同样零候选 → 链上下一个
            Err(f)
                if matches!(
                    f.error_code.as_str(),
                    codes::NO_AVAILABLE_CHANNEL
                        | codes::UNSUPPORTED_ENDPOINT
                        | codes::CLAUDE_CODE_CLIENT_REQUIRED
                        | codes::CODEX_CLIENT_REQUIRED
                        | codes::CLIENT_NOT_ALLOWED
                ) => {}
            // 成功或真实上游失败：终止。降级只救"无人可打"，不救"打了没打通"
            other => return other,
        }
    }
    not_found_when_unconfigured(bill, first).await
}

/// 候选全空、而池链里压根没有渠道登记过这个模型（连同它的降级模型）：回 404 `model_not_found`
/// （param `no_channel`），不回 503——SDK 把 503 当临时故障反复重试，可这个分组从来就没有渠道接这个模型。
/// 有渠道、只是此刻停用 / 冷却 / 被护栏挡下的仍是 503。只在失败路径查一次库，热路径不变；查不出来就保持 503。
async fn not_found_when_unconfigured(
    bill: &RequestBilling,
    result: Result<Response, ForwardFailure>,
) -> Result<Response, ForwardFailure> {
    let Err(failure) = &result else {
        return result;
    };
    if failure.error_code != codes::NO_AVAILABLE_CHANNEL || bill.pin.is_some() {
        return result;
    }
    let models: Vec<&str> = std::iter::once(bill.model.as_str())
        .chain(bill.fallback_models.iter().map(|fb| fb.model.as_str()))
        .collect();
    let chain: Vec<&str> = bill.pools.iter().map(String::as_str).collect();
    match okapi_store::channels::model_configured_in_pools(&bill.state.pg, &models, &chain).await {
        Ok(false) => Err(ForwardFailure::app(
            AppError::new(StatusCode::NOT_FOUND, codes::MODEL_NOT_FOUND).with_param("no_channel"),
            0,
            None,
        )),
        Ok(true) => result,
        Err(err) => {
            tracing::warn!(error = %err, "查询模型是否配置了渠道失败，保持 503");
            result
        }
    }
}

/// Consume the context priced before admission; do not reload fallback caps here.
pub(super) fn fallback_billing(bill: &RequestBilling, fb: &AdmittedFallback) -> RequestBilling {
    RequestBilling {
        calc: fb.calc.clone(),
        completion_cap: fb.completion_cap,
        default_output_cap: fb.default_output_cap,
        model: fb.model.clone(),
        has_tier_pricing: fb.has_tier_pricing,
        fallback_models: Arc::new(Vec::new()),
        downgraded_from: Some(bill.model.clone()),
        ..bill.clone()
    }
}

/// 预扣前看这个模型的候选渠道会怎样改写请求（客户端模拟会加 system 文本、1h 缓存断点，
/// 上游分词器也与本地不同），按其中最贵的一个预扣。查不到候选就按原样估算：
/// 路由阶段会照常报无可用渠道，不在这里提前失败。
pub(super) async fn admission_hints(
    state: &AppState,
    model: &str,
    pool_chain: &[&str],
) -> okapi_providers::profiles::AdmissionHints {
    model_candidates(state, model, pool_chain, false)
        .await
        .map(|candidates| {
            candidates
                .iter()
                .map(|candidate| okapi_providers::profiles::admission_hints(&candidate.extensions))
                .fold(
                    okapi_providers::profiles::AdmissionHints::default(),
                    okapi_providers::profiles::AdmissionHints::max,
                )
        })
        .unwrap_or_default()
}

/// 按 TPM 限额计的 token 数：和预扣同一口径（客户端配置放大后的 prompt + 补全上限）。
/// 用放大之前的 prompt 会让开了客户端模拟的 key 实际吃掉的 token 比计入限额的多。
pub(super) fn reserved_token_count(usage: &TokenUsage) -> u64 {
    u64::from(usage.prompt_tokens).saturating_add(u64::from(usage.completion_tokens))
}

/// 把客户端配置带来的成本放进预扣估算：放大 prompt、按 1h 缓存写入计价（首个请求的上界）。
pub(super) fn with_admission_hints(
    usage: TokenUsage,
    hints: okapi_providers::profiles::AdmissionHints,
) -> TokenUsage {
    let prompt = hints.prompt_tokens(usage.prompt_tokens);
    if hints.prompt_cache_write_1h {
        TokenUsage {
            prompt_tokens: prompt,
            cache_write_tokens: prompt,
            cache_write_reported: true,
            cache_write_5m_tokens: Some(0),
            cache_write_1h_tokens: Some(prompt),
            ..usage
        }
    } else {
        TokenUsage {
            prompt_tokens: prompt,
            ..usage
        }
    }
}
