use super::*;
use axum::http::HeaderMap;
use okapi_domain::Money;
use okapi_pricing::CalcContext;
use okapi_providers::StreamHandle;
use okapi_providers::convert::registry::surface_stream_failures;
use okapi_providers::convert::tool_loss::ForeignTools;
use okapi_providers::convert::{anthropic_to_openai as conv_a2o, gemini_to_openai as conv_g2o};
use okapi_providers::reasoning::{Effort, ReasoningDirective};
use std::sync::Arc;
use std::time::Instant;
use uuid::Uuid;

fn empty_book() -> okapi_pricing::PriceBook {
    okapi_pricing::book::compile(okapi_pricing::PriceBookSource {
        epoch: 0,
        models: Vec::new(),
        groups: Vec::new(),
        overrides: Vec::new(),
        rules: Vec::new(),
    })
    .expect("empty pricebook compiles")
}

fn test_state() -> crate::state::AppState {
    let pg = sqlx::PgPool::connect_lazy("postgres://127.0.0.1:5432/okapi_test").expect("lazy pool");
    let redis = fred::prelude::Builder::from_config(fred::prelude::Config::default())
        .build()
        .expect("redis client");
    let sched = okapi_kernel::sched_redis::SchedulerRedis::new(redis.clone());
    let ledger = okapi_ledger::BalanceLedger::new(redis);
    let in_flight = okapi_kernel::inflight::InFlightGauge::new(sched.clone(), "test");
    let resources = okapi_providers::inference::Resources::new().expect("resources");
    let inference = okapi_providers::inference::Registry::builtin(&resources).expect("inference");
    let openai = resources.openai.clone();
    crate::state::AppState {
        core: okapi_kernel::state::CoreState {
            pg,
            ledger,
            sched,
            pricebook: Arc::new(okapi_pricing::PriceBookHandle::new(empty_book())),
            node: Arc::from("test"),
            ch: None,
            stats_query_cache: okapi_kernel::state::build_query_cache(),
            console_caches: Arc::default(),
            nats: None,
            master_key: None,
            settings_cache: moka::future::Cache::builder().max_capacity(4).build(),
            in_flight,
            settlements: okapi_kernel::shutdown::Pending::default(),
        },
        upstreams: crate::state::Upstreams {
            pass: okapi_providers::PassUpstream::with_http(resources.http.clone()),
            http: resources.http,
            azure: okapi_providers::AzureUpstream::new(openai.clone()),
            openai,
            inference,
            anthropic: resources.anthropic,
            bedrock: resources.bedrock,
            vertex: resources.vertex,
            refresh_gate: Arc::default(),
        },
        routing: crate::state::RoutingCaches {
            model_catalog: Arc::default(),
            routing_snapshot: Arc::default(),
            channel_cost_cache: moka::future::Cache::builder().max_capacity(4).build(),
            channel_control_cache: moka::future::Cache::builder().max_capacity(4).build(),
            channel_local_usage_cache: moka::future::Cache::builder().max_capacity(4).build(),
            margin_cache: Arc::new(okapi_kernel::state::TtlCell::new(
                std::time::Duration::from_secs(600),
            )),
            request_policy: Arc::new(okapi_kernel::state::TtlCell::new(
                std::time::Duration::from_secs(600),
            )),
            content_filter: Arc::new(okapi_kernel::state::TtlCell::new(
                std::time::Duration::from_secs(600),
            )),
            pool_policies: moka::future::Cache::builder().max_capacity(4).build(),
            active_models_cache: Arc::new(okapi_kernel::state::TtlCell::new(
                std::time::Duration::from_secs(600),
            )),
            sync_cursor: Arc::default(),
            instance_id: Arc::from("test-instance"),
        },
        health: crate::state::HealthMarks {
            key_failures: moka::future::Cache::builder().max_capacity(4).build(),
            egress_failures: moka::future::Cache::builder().max_capacity(4).build(),
            egress_verifying: moka::future::Cache::builder().max_capacity(4).build(),
            dirty_keys_cache: Arc::new(okapi_kernel::state::TtlCell::new(
                std::time::Duration::from_secs(600),
            )),
            dirty_egress_cache: Arc::new(okapi_kernel::state::TtlCell::new(
                std::time::Duration::from_secs(600),
            )),
        },
        flow: crate::flow_control_for_pool(16),
        media: crate::state::Media {
            image_download_gate: Arc::new(tokio::sync::Semaphore::new(1)),
            batch_submit_gate: Arc::new(tokio::sync::Semaphore::new(1)),
            image_storage: Arc::new(
                crate::images::tasks::objects::Storage::from_env().expect("storage"),
            ),
        },
        data_plane: None,
    }
}

fn test_billing(ingress: Ingress, model: &str) -> (RequestBilling, ProbeInfo) {
    let book = Arc::new(empty_book());
    let state = test_state();
    let bill = RequestBilling {
        trace: super::super::super::diagnostics::Trace::new(&HeaderMap::new()),
        state,
        ingress,
        book,
        calc: CalcContext {
            user: okapi_domain::UserId::new(1),
            model: okapi_domain::ModelCode::from(model),
            group: okapi_domain::GroupCode::from("default"),
            user_multiplier: okapi_pricing::ratio::RatioFp::ONE,
            monthly_tokens: 0,
            monthly_spend_micro: 0,
            local_minute_of_day: 0,
            now_unix: 0,
            utc_offset_seconds: 0,
            surge_active: false,
            service_tier: None,
        },
        user_id: 1,
        key_id: 1,
        member_user_id: None,
        request_id: Uuid::new_v4(),
        reservation_pool: okapi_ledger::Pool::Wallet,
        source_window: None,
        est_prompt: 10,
        density: 1000,
        completion_cap: 1024,
        choices: 1,
        default_output_cap: None,
        directive: None,
        prefs: super::super::super::routing_prefs::RoutingPrefs::default(),
        unified_reasoning: UnifiedReasoning::Absent,
        model: model.to_owned(),
        requested_model: model.to_owned(),
        group: "default".to_owned(),
        is_stream: false,
        started: Instant::now(),
        response_parent: None,
        session: None,
        client_type: "unknown",
        pin: None,
        claude_code_native: false,
        codex_client: None,
        client_ip: None,
        client_headers: Arc::new(Vec::new()),
        user_agent: None,
        pools: vec!["default".to_owned()],
        pool_chain: vec!["default".to_owned()],
        pool_strategy: None,
        effective_policy: Arc::new(
            okapi_store::pool_policy::StoredPoolPolicy::fallback_default("default").resolve(
                &[],
                &okapi_domain::pool_policy::RequestFeatures {
                    model,
                    ..Default::default()
                },
            ),
        ),
        service_tier: None,
        has_tier_pricing: false,
        fallback_models: Arc::new(Vec::new()),
        server_tools: super::super::super::server_tools::ToolAdmission::default(),
        reserved_amount: Money::ZERO,
        reservation_snapshot: Arc::new(serde_json::json!({})),
        downgraded_from: None,
        settlement: super::super::SettlementHandoff::default(),
        archive: None,
    };
    let info = ProbeInfo {
        authenticated: None,
        requested_model: model.to_owned(),
        stream: false,
        completion_cap_req: Some(1024),
        choices: 1,
        prompt_tokens: 10,
        prompt_chars: 10,
        media_tokens: None,
        session: None,
        needs_tools: false,
        needs_vision: false,
        foreign_tools: ForeignTools::default(),
        service_tier: None,
    };
    (bill, info)
}

fn candidate(provider: &str, upstream_model: Option<&str>) -> ChannelCandidate {
    let model_mapping = upstream_model.map_or_else(
        || serde_json::json!({}),
        |m| serde_json::json!({"claude-sonnet-5-5": m, "gpt-5": m}),
    );
    ChannelCandidate {
        channel_id: 1,
        channel_key_id: 1,
        config: Arc::new(okapi_store::ChannelStaticConfig {
            channel_name: "c".into(),
            provider: provider.into(),
            api_base: None,
            model_mapping,
            strip_request_fields: Vec::new(),
            allowed_clients: Vec::new(),
            inject_request_fields: serde_json::Map::new(),
            request_overrides: serde_json::Value::Null,
            status_code_mapping: serde_json::Value::Null,
            advanced_routes: serde_json::Value::Null,
            tool_loss_policy: None,
            api_version: None,
            aws_region: None,
            oauth_token_url: None,
            extensions: serde_json::json!({}),
            extra_headers: Vec::new(),
            capabilities: serde_json::json!({}),
            pool_role: "primary".to_owned(),
            pool_tags: Vec::new(),
            pool_model_filter: None,
        }),
        credential: "sk-test".into(),
        priority: 1,
        weight: 1,
        trust_upstream_usage: false,
        max_concurrency: None,
        rpm_limit: None,
        daily_spend_cap_micro: None,
        thinking_to_content: false,
        bill_by_response_model: false,
        responses_native: false,
        proxy_url: None,
        egress_proxy_id: None,
        egress_max_concurrency: None,
        egress_rotation: None,
        cost_milli: 1000,
        same_key_retries: 1,
        first_output_timeout_secs: 30,
        pool_rank: 0,
        count_in_flight: false,
        warm_affinity: false,
    }
}

#[tokio::test]
async fn same_dialect_native_request_preserves_exact_caller_bytes() {
    let (mut bill, info) = test_billing(Ingress::Anthropic, "claude-sonnet-5-5");
    bill.directive = Some(ReasoningDirective {
        effort: None,
        budget_tokens: None,
    });
    let raw = Bytes::from_static(
        br#"{"messages":[{"role":"user","content":"hi"}],"output_config":{"effort":"high"},"thinking":{"type":"adaptive","display":"updates"},"max_tokens":1024,"model":"claude-sonnet-5-5"}"#,
    );
    let parsed: serde_json::Value = serde_json::from_slice(&raw).expect("valid json");
    let cand = candidate("anthropic", None);
    let built = build_upstream_body(
        &bill,
        &info,
        &cand,
        &raw,
        "claude-sonnet-5-5",
        Some(&parsed),
    )
    .expect("build succeeds");
    assert_eq!(built.as_ref(), raw.as_ref());
    let (outbound, _) = shape_and_verify_outbound(&bill, &cand, built).expect("shape succeeds");
    assert_eq!(outbound.as_ref(), raw.as_ref());
}

#[tokio::test]
async fn two_hop_conversion_and_shaping_produce_expected_body_in_single_pass() {
    let (mut bill, info) = test_billing(Ingress::Responses, "claude-sonnet-5-5");
    bill.prefs.directive_present = true;
    bill.unified_reasoning = UnifiedReasoning::Present;
    bill.directive = Some(ReasoningDirective {
        effort: Some(Effort::High),
        budget_tokens: None,
    });
    let raw = Bytes::from_static(
        br#"{"model":"claude-sonnet-5-5","input":"hello","provider":{"allow_fallbacks":false},"reasoning":{"effort":"high","exclude":true}}"#,
    );
    let parsed: serde_json::Value = serde_json::from_slice(&raw).expect("valid json");
    let mut cand = candidate("anthropic", None);
    cand.config_mut().strip_request_fields = vec!["temperature".into()];
    cand.config_mut()
        .inject_request_fields
        .insert("metadata".into(), serde_json::json!({"env": "prod"}));

    let built = build_upstream_body(
        &bill,
        &info,
        &cand,
        &raw,
        "claude-sonnet-5-5",
        Some(&parsed),
    )
    .expect("two-hop build succeeds");
    let (outbound, _) = shape_and_verify_outbound(&bill, &cand, built).expect("shape succeeds");
    let v: serde_json::Value = serde_json::from_slice(&outbound).expect("valid json");
    assert_eq!(v["model"], "claude-sonnet-5-5");
    assert_eq!(v["max_tokens"], 1024);
    assert_eq!(v["output_config"]["effort"], "high");
    assert_eq!(v["thinking"]["type"], "adaptive");
    assert!(v.get("provider").is_none());
    assert!(v.get("reasoning").is_none());
    assert_eq!(v["metadata"], serde_json::json!({"env": "prod"}));

    let (mut openai_bill, _) = test_billing(Ingress::OpenAi, "gpt-5");
    openai_bill.prefs.directive_present = true;
    openai_bill.unified_reasoning = UnifiedReasoning::Present;
    let (shaped, _) = shape_and_verify_outbound(
        &openai_bill,
        &cand,
        Bytes::from_static(
            br#"{"model":"gpt-5","messages":[],"temperature":0.7,"provider":{"allow_fallbacks":false},"reasoning":{"effort":"high"}}"#,
        ),
    )
    .expect("shape succeeds");
    let sv: serde_json::Value = serde_json::from_slice(&shaped).expect("valid json");
    assert!(sv.get("temperature").is_none());
    assert!(sv.get("provider").is_none());
    assert!(sv.get("reasoning").is_none());
    assert_eq!(sv["metadata"], serde_json::json!({"env": "prod"}));
}

fn chat_data(raw: &str) -> okapi_providers::ChatEvent {
    okapi_providers::ChatEvent::Data {
        event: None,
        has_output: false,
        content_chars: 0,
        usage: None,
        raw: raw.to_owned(),
    }
}

fn chat_stream(items: Vec<okapi_providers::ChatEvent>) -> ChatResponse {
    ChatResponse::Stream(StreamHandle {
        upstream_request_id: None,
        events: Box::pin(futures::stream::iter(items.into_iter().map(Ok))),
    })
}

async fn drain(resp: ChatResponse) -> Vec<Result<okapi_providers::ChatEvent, UpstreamError>> {
    use futures::StreamExt as _;
    let ChatResponse::Stream(h) = resp else {
        panic!("expected a stream");
    };
    h.events.collect().await
}

/// chat 上游在流里报错（`{"error":…}`）而客户端说别的方言：转换之前就得认成上游错误。
/// 否则转换器把它当普通块，网关转换后再找已经找不到，客户端只拿到空回复（看不到 529 / 429）。
#[tokio::test]
async fn chat_stream_errors_survive_conversion_to_other_dialects() {
    use futures::StreamExt as _;
    let overloaded = r#"{"error":{"code":"server_is_overloaded","message":"busy"}}"#;
    let is_overloaded = |item: &Result<okapi_providers::ChatEvent, UpstreamError>| matches!(item, Err(UpstreamError::Status { status, .. }) if *status >= 500);
    // Responses 客户端：出口转换自带识别
    let out = drain(
        wrap_responses_egress(
            chat_stream(vec![
                chat_data(overloaded),
                okapi_providers::ChatEvent::Done,
            ]),
            "m",
        )
        .expect("egress wraps"),
    )
    .await;
    assert!(
        out.iter().any(is_overloaded),
        "Responses 出口丢了流内错误：{out:?}"
    );
    // Anthropic 客户端：与 dispatch 分支同一组合（先认错误，再转 Anthropic 事件）
    let ChatResponse::Stream(h) = surface_stream_failures(chat_stream(vec![chat_data(overloaded)]))
    else {
        panic!("expected a stream");
    };
    let mut st = conv_a2o::OaiStreamToAnthropic::new("m");
    let out: Vec<_> = h
        .events
        .flat_map(move |item| futures::stream::iter(st.step(item)))
        .collect()
        .await;
    assert!(
        out.first().is_some_and(is_overloaded),
        "Anthropic 出口丢了流内错误：{out:?}"
    );
    // Gemini 客户端
    let out = drain(
        conv_g2o::wrap_chat_as_gemini(
            surface_stream_failures(chat_stream(vec![chat_data(overloaded)])),
            "m",
        )
        .expect("gemini wraps"),
    )
    .await;
    assert!(
        out.iter().any(is_overloaded),
        "Gemini 出口丢了流内错误：{out:?}"
    );
    // 普通增量与认不出类型的错误照常通过（后者留给空回复诊断）
    for raw in [
        r#"{"id":"c1","choices":[{"index":0,"delta":{"content":"hi"}}]}"#,
        r#"{"error":{"code":"something_new","message":"?"}}"#,
    ] {
        let out = drain(surface_stream_failures(chat_stream(vec![chat_data(raw)]))).await;
        assert!(
            matches!(&out[..], [Ok(okapi_providers::ChatEvent::Data { raw: got, .. })] if got == raw),
            "{raw}: {out:?}"
        );
    }
}

#[tokio::test]
async fn cross_dialect_fixes_preserve_effort_cache_and_record_field_loss() {
    // 1. Responses (带 prompt_cache_key) 两跳 → Anthropic：折算 ephemeral 缓存断点，且不误报 prompt_cache_key 丢失
    let (bill, info) = test_billing(Ingress::Responses, "claude-sonnet-5-5");
    let raw = Bytes::from_static(
        br#"{"model":"claude-sonnet-5-5","instructions":"Be terse","input":"hello","prompt_cache_key":"codex-s1","service_tier":"priority"}"#,
    );
    let parsed: serde_json::Value = serde_json::from_slice(&raw).expect("valid json");
    let anthropic = candidate("anthropic", None);
    let built = build_upstream_body(
        &bill,
        &info,
        &anthropic,
        &raw,
        "claude-sonnet-5-5",
        Some(&parsed),
    )
    .expect("two-hop responses -> anthropic");
    let v: serde_json::Value = serde_json::from_slice(&built).expect("valid json");
    assert_eq!(
        v["system"],
        serde_json::json!([{"type": "text", "text": "Be terse", "cache_control": {"type": "ephemeral"}}])
    );
    assert_eq!(
        v["messages"][0]["content"][0]["cache_control"],
        serde_json::json!({"type": "ephemeral"})
    );
    assert_eq!(
        bill.trace.snapshot()["dropped_fields"],
        serde_json::json!(["service_tier"])
    );

    // 2. Gemini (thinkingLevel: high) 两跳 → Anthropic：推理档位不再丢失
    let (mut gem_bill, gem_info) = test_billing(Ingress::Gemini, "claude-sonnet-5-5");
    let gem_raw = Bytes::from_static(
        br#"{"contents":[{"role":"user","parts":[{"text":"hi"}]}],"generationConfig":{"thinkingConfig":{"thinkingLevel":"high"}}}"#,
    );
    let gem_parsed: serde_json::Value = serde_json::from_slice(&gem_raw).expect("valid json");
    gem_bill.directive = okapi_providers::reasoning::parse_request_value(&gem_parsed).merge(None);
    let built = build_upstream_body(
        &gem_bill,
        &gem_info,
        &anthropic,
        &gem_raw,
        "claude-sonnet-5-5",
        Some(&gem_parsed),
    )
    .expect("two-hop gemini -> anthropic");
    let gv: serde_json::Value = serde_json::from_slice(&built).expect("valid json");
    assert_eq!(gv["output_config"]["effort"], "high");
    assert_eq!(gv["thinking"]["type"], "adaptive");

    // 3. Claude Code (adaptive + output_config.effort=high + cache_control + thinking 历史) → OpenAI：
    //    effort 保持 high（不退化成 medium），并记 dropped_fields；切回同方言 Anthropic 时清掉残留
    let (mut cc_bill, cc_info) = test_billing(Ingress::Anthropic, "gpt-5");
    let cc_raw = Bytes::from_static(
        br#"{"model":"gpt-5","max_tokens":1024,"thinking":{"type":"adaptive"},"output_config":{"effort":"high"},"system":[{"type":"text","text":"sys","cache_control":{"type":"ephemeral"}}],"messages":[{"role":"assistant","content":[{"type":"thinking","thinking":"old","signature":"s"},{"type":"text","text":"ok"}]},{"role":"user","content":"next"}]}"#,
    );
    let cc_parsed: serde_json::Value = serde_json::from_slice(&cc_raw).expect("valid json");
    cc_bill.directive = okapi_providers::reasoning::parse_request_value(&cc_parsed).merge(None);
    let openai = candidate("openai", None);
    let built = build_upstream_body(
        &cc_bill,
        &cc_info,
        &openai,
        &cc_raw,
        "gpt-5",
        Some(&cc_parsed),
    )
    .expect("anthropic -> openai");
    let ov: serde_json::Value = serde_json::from_slice(&built).expect("valid json");
    assert_eq!(ov["reasoning_effort"], "high");
    assert_eq!(
        cc_bill.trace.snapshot()["dropped_fields"],
        serde_json::json!(["cache_control", "thinking_history"])
    );
    // 故障转移切回原生同方言 Anthropic 渠道后，旧尝试的 dropped_fields 被清除
    build_upstream_body(
        &cc_bill,
        &cc_info,
        &anthropic,
        &cc_raw,
        "claude-sonnet-5-5",
        Some(&cc_parsed),
    )
    .expect("failover to native anthropic");
    assert!(cc_bill.trace.snapshot().get("dropped_fields").is_none());
}

#[tokio::test]
async fn request_overrides_shape_body_headers_and_return_error() {
    let (mut bill, _) = test_billing(Ingress::OpenAi, "gpt-5");
    bill.user_agent = Some("CustomAgent/3.0".to_owned());

    let mut cand = candidate("openai", None);
    cand.config_mut().request_overrides = serde_json::json!([
        {
            "name": "cap temp & add nested",
            "enabled": true,
            "conditions": [
                {"field": "model", "matcher": "eq", "value": "gpt-5"},
                {"field": "body:temperature", "matcher": "gt", "value": 0.5}
            ],
            "op": "set",
            "path": "temperature",
            "value": 0.5
        },
        {
            "op": "set_header",
            "path": "X-Custom-Route",
            "value": "fast",
            "conditions": [{"field": "user_agent", "matcher": "prefix", "value": "CustomAgent"}]
        }
    ]);
    let raw = Bytes::from_static(br#"{"model":"gpt-5","messages":[],"temperature":1.2}"#);
    let (shaped, headers) =
        shape_and_verify_outbound(&bill, &cand, raw).expect("overrides should apply");
    let v: serde_json::Value = serde_json::from_slice(&shaped).expect("valid json");
    assert_eq!(v["temperature"], serde_json::json!(0.5));
    assert_eq!(
        headers.set,
        vec![("X-Custom-Route".to_owned(), "fast".to_owned())]
    );

    // return_error 短路拒绝，经 build_rejection 映射为指定 HTTP 状态码与 param
    cand.config_mut().request_overrides = serde_json::json!([
        {
            "conditions": [{"field": "user_agent", "matcher": "contains", "value": "CustomAgent"}],
            "op": "return_error",
            "status": 403,
            "value": "agent_blocked"
        }
    ]);
    let err = shape_and_verify_outbound(
        &bill,
        &cand,
        Bytes::from_static(br#"{"model":"gpt-5","messages":[]}"#),
    )
    .unwrap_err();
    let UpstreamError::Build(reason) = err else {
        panic!("expected UpstreamError::Build");
    };
    let app_err = super::super::attempt::build_rejection(&reason);
    assert_eq!(app_err.status, axum::http::StatusCode::FORBIDDEN);
    assert_eq!(app_err.param.as_deref(), Some("agent_blocked"));
}

#[test]
fn candidate_pattern_model_mapping_and_status_code_mapping() {
    let mut cand = candidate("anthropic", None);
    cand.config_mut().model_mapping = serde_json::json!({
        "claude-*": "us.anthropic.claude-*-v1:0",
        "re:^gpt-(\\d+)$": "azure-gpt-$1"
    });
    assert_eq!(
        cand.upstream_model("claude-sonnet-4"),
        "us.anthropic.claude-sonnet-4-v1:0"
    );
    assert_eq!(cand.upstream_model("gpt-5"), "azure-gpt-5");
    assert_eq!(cand.upstream_model("gemini-2.5"), "gemini-2.5");

    cand.config_mut().status_code_mapping = serde_json::json!({
        "400": 429,
        "503": 502,
        "500": 200
    });
    assert_eq!(cand.mapped_error_status(400), 429);
    assert_eq!(cand.mapped_error_status(503), 502);
    assert_eq!(
        cand.mapped_error_status(500),
        500,
        "2xx target must be ignored"
    );
    assert_eq!(cand.mapped_error_status(404), 404);
}

#[tokio::test]
async fn advanced_routes_compile_convert_and_record_registry_diagnostics() {
    let (bill, info) = test_billing(Ingress::OpenAi, "claude-sonnet-4-5");
    let mut cand = candidate("openai_compat", None);
    cand.config_mut().advanced_routes = serde_json::json!([
        {
            "incoming_path": "/v1/chat/completions",
            "upstream_path": "/gateway/v2/messages",
            "converter": "openai_to_anthropic",
            "models": ["claude-*"],
            "auth": {"header": "X-Custom-Auth", "prefix": "Token "}
        }
    ]);

    let plan = ExecutionPlan::compile(
        Ingress::OpenAi,
        &cand,
        "claude-sonnet-4-5",
        Requirements::default(),
    )
    .expect("advanced route should compile");
    assert_eq!(plan.advanced_route_index, Some(0));
    assert_eq!(plan.operation, Operation::Messages);
    assert_eq!(plan.converter.name, "openai_to_anthropic");
    assert_eq!(
        plan.converter.quality,
        okapi_providers::convert::registry::ConversionQuality::Good
    );
    assert_eq!(plan.endpoint_for(&cand, false), "/gateway/v2/messages");

    let raw = Bytes::from_static(
        br#"{"model":"claude-sonnet-4-5","messages":[{"role":"user","content":"hi"}],"service_tier":"flex"}"#,
    );
    let parsed: serde_json::Value = serde_json::from_slice(&raw).expect("valid json");
    let out = build_upstream_body(
        &bill,
        &info,
        &cand,
        &raw,
        "claude-sonnet-4-5",
        Some(&parsed),
    )
    .expect("advanced route request converts via registry");
    let v: serde_json::Value = serde_json::from_slice(&out).expect("valid json");
    assert_eq!(v["model"], "claude-sonnet-4-5");
    assert_eq!(v["messages"][0]["role"], "user");
    assert!(v.get("max_tokens").is_some());

    let snap = bill.trace.snapshot();
    assert_eq!(snap["conversion_converter"], "openai_to_anthropic");
    assert_eq!(snap["conversion_quality"], "good");
    assert_eq!(snap["dropped_fields"], serde_json::json!(["service_tier"]));
    assert!(
        snap["conversion_diagnostics"]
            .as_array()
            .is_some_and(|a| !a.is_empty())
    );

    // 切回同方言原生 OpenAI 渠道后，旧尝试的 conversion_* 诊断全部清理
    let native = candidate("openai", None);
    build_upstream_body(
        &bill,
        &info,
        &native,
        &raw,
        "claude-sonnet-4-5",
        Some(&parsed),
    )
    .expect("failover to native openai");
    let cleared = bill.trace.snapshot();
    assert!(cleared.get("conversion_converter").is_none());
    assert!(cleared.get("conversion_quality").is_none());
    assert!(cleared.get("conversion_diagnostics").is_none());
    assert!(cleared.get("dropped_fields").is_none());
}

#[tokio::test]
async fn advanced_routes_pass_through_body_skips_auto_mutations_and_responses_writer_tracks_plan() {
    // 1. pass_through_body=true: 流式 OpenAI 请求不注入 stream_options，不补 default_output_cap，不改推理参数
    let (mut bill, mut info) = test_billing(Ingress::OpenAi, "gpt-5");
    bill.default_output_cap = Some(2048);
    bill.directive = Some(ReasoningDirective {
        effort: Some(Effort::High),
        budget_tokens: None,
    });
    info.stream = true;

    let mut cand = candidate("openai_compat", None);
    cand.config_mut().advanced_routes = serde_json::json!([
        {
            "incoming_path": "/v1/chat/completions",
            "upstream_path": "/strict/chat",
            "converter": "passthrough",
            "pass_through_body": true
        }
    ]);
    let raw = Bytes::from_static(br#"{"model":"gpt-5","stream":true,"messages":[]}"#);
    let parsed: serde_json::Value = serde_json::from_slice(&raw).expect("json");
    let out = build_upstream_body(&bill, &info, &cand, &raw, "gpt-5", Some(&parsed))
        .expect("pass_through_body succeeds");
    assert_eq!(
        out, raw,
        "pass_through_body=true 未改模型名时必须字节级保真透传"
    );

    // 有模型映射时仅重写 model，仍不注入 stream_options / max_tokens
    let mapped = build_upstream_body(&bill, &info, &cand, &raw, "upstream-gpt-5", Some(&parsed))
        .expect("mapped pass_through_body succeeds");
    let mapped_val: serde_json::Value = serde_json::from_slice(&mapped).expect("json");
    assert_eq!(mapped_val["model"], "upstream-gpt-5");
    assert!(mapped_val.get("stream_options").is_none());
    assert!(mapped_val.get("max_tokens").is_none());
    assert!(mapped_val.get("reasoning_effort").is_none());

    // 2. response_writer 跟随 ExecutionPlan::native_responses（含 advanced_routes）
    let (resp_bill, _) = test_billing(Ingress::Responses, "gpt-5");
    let mut compat_native_via_route = candidate("openai_compat", None);
    compat_native_via_route.responses_native = false;
    compat_native_via_route.config_mut().advanced_routes = serde_json::json!([
        {
            "incoming_path": "/v1/responses",
            "upstream_path": "/custom/responses",
            "converter": "passthrough"
        }
    ]);
    assert!(
        response_writer(&resp_bill, &compat_native_via_route).is_some(),
        "advanced_routes 原生转发 /v1/responses 必须保留 L1 粘性绑定"
    );

    let mut compat_downgraded_via_route = candidate("openai_compat", None);
    compat_downgraded_via_route.responses_native = true;
    compat_downgraded_via_route.config_mut().advanced_routes = serde_json::json!([
        {
            "incoming_path": "/v1/responses",
            "upstream_path": "/custom/chat",
            "converter": "responses_to_openai"
        }
    ]);
    assert!(
        response_writer(&resp_bill, &compat_downgraded_via_route).is_none(),
        "advanced_routes 把 /v1/responses 转成 Chat 时不应写 L1 原生 Responses 绑定"
    );
}

#[tokio::test]
async fn build_upstream_body_owned_matches_borrowed_and_preserves_effort_hints() {
    // 1. 网关补上的 default_output_cap 不应被 plan_effort 当作客户端显式 max_tokens，
    //    即使 owned 模式先原地写入了 max_tokens（effort_hints 必须记录改写前原文）。
    let (mut bill, info) = test_billing(Ingress::Anthropic, "claude-sonnet-4-5-thinking-4096");
    bill.default_output_cap = Some(2048);
    bill.completion_cap = 8192;
    bill.directive = Some(ReasoningDirective {
        effort: None,
        budget_tokens: Some(4096),
    });
    let cand = candidate("anthropic", None);
    let raw = Bytes::from_static(
        br#"{"model":"claude-sonnet-4-5-thinking-4096","messages":[{"role":"user","content":"hi"}]}"#,
    );
    let parsed: serde_json::Value = serde_json::from_slice(&raw).expect("json");
    let borrowed = build_upstream_body(
        &bill,
        &info,
        &cand,
        &raw,
        "claude-sonnet-4-5",
        Some(&parsed),
    )
    .expect("borrowed build succeeds");
    let owned =
        build_upstream_body_owned(&bill, &info, &cand, &raw, "claude-sonnet-4-5", Some(parsed))
            .expect("owned build succeeds");
    assert_eq!(
        owned, borrowed,
        "owned 原地改写必须与 borrowed 结果完全一致且保留原始 effort_hints"
    );

    // 2. 无需改写时直接透传原始 raw Bytes（保持字节级原样）。
    let (plain_bill, plain_info) = test_billing(Ingress::OpenAi, "gpt-4o");
    let openai_cand = candidate("openai_compat", None);
    let raw_plain = Bytes::from_static(
        br#"{"messages": [{"role": "user", "content": "hi"}], "model": "gpt-4o", "max_tokens": 128}"#,
    );
    let parsed_plain: serde_json::Value = serde_json::from_slice(&raw_plain).expect("json");
    let passthrough = build_upstream_body_owned(
        &plain_bill,
        &plain_info,
        &openai_cand,
        &raw_plain,
        "gpt-4o",
        Some(parsed_plain),
    )
    .expect("unmodified owned build succeeds");
    assert_eq!(passthrough, raw_plain);
}

#[tokio::test]
async fn converted_codex_request_normalizes_non_uuid_prompt_cache_key_to_match_session_header() {
    let (mut bill, info) = test_billing(Ingress::OpenAi, "gpt-6.3-astra");
    bill.session = Some("a1b2c3d4e5f60718".to_owned());
    let cand = candidate("codex", None);
    let raw = Bytes::from_static(
        br#"{"model":"gpt-6.3-astra","prompt_cache_key":"20261212T171126-bbc5298ebe534f99b86d512c7bf28cb0","messages":[{"role":"system","content":"be terse"},{"role":"user","content":"hi"}]}"#,
    );
    let parsed: serde_json::Value = serde_json::from_slice(&raw).expect("json");
    let built = build_upstream_body(&bill, &info, &cand, &raw, "gpt-6.3-astra", Some(&parsed))
        .expect("converted codex build succeeds");
    let v: serde_json::Value = serde_json::from_slice(&built).expect("valid json");
    let expected = okapi_providers::oauth::codex::conversation_id(
        &bill.user_id.to_string(),
        "a1b2c3d4e5f60718",
    );
    assert_eq!(
        v["prompt_cache_key"], expected,
        "converted Codex requests without a session header must align body prompt_cache_key with the canonical UUID header"
    );
    assert!(
        v.get("instructions").is_none(),
        "leading system message must remain in input[0] as developer"
    );
    assert_eq!(v["input"][0]["role"], "developer");
    assert_eq!(v["input"][0]["content"][0]["text"], "be terse");
}

#[tokio::test]
async fn post_admission_overrides_cannot_raise_or_strip_output_cap_or_inject_background() {
    let (mut bill, _info) = test_billing(Ingress::OpenAi, "gpt-5");
    bill.completion_cap = 2048;

    // 1. Attempting to raise max_tokens via request_overrides is clamped to admitted cap.
    let mut cand = candidate("openai_compat", None);
    cand.config_mut().request_overrides = serde_json::json!([
        {"op": "set", "path": "max_tokens", "value": 999_999}
    ]);
    let raw = Bytes::from_static(
        br#"{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"max_tokens":1024}"#,
    );
    let shaped = shape_upstream_body(&bill, &cand, raw).expect("clamped");
    let v: serde_json::Value = serde_json::from_slice(&shaped).unwrap();
    assert_eq!(v["max_tokens"], serde_json::json!(1024));

    // 2. Stripping max_tokens restores the admitted cap instead of leaving it uncapped.
    let mut cand_strip = candidate("openai_compat", None);
    cand_strip.config_mut().strip_request_fields = vec!["max_tokens".into(), "background".into()];
    cand_strip
        .config_mut()
        .inject_request_fields
        .insert("background".into(), serde_json::json!(true));
    cand_strip
        .config_mut()
        .inject_request_fields
        .insert("n".into(), serde_json::json!(4));
    let raw2 = Bytes::from_static(
        br#"{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"max_tokens":512}"#,
    );
    let shaped2 = shape_upstream_body(&bill, &cand_strip, raw2).expect("restored");
    let v2: serde_json::Value = serde_json::from_slice(&shaped2).unwrap();
    assert_eq!(v2["max_tokens"], serde_json::json!(512));
    assert!(v2.get("background").is_none());
    assert!(v2.get("n").is_none());

    // 3. Legitimate move max_tokens -> max_completion_tokens within cap stays intact.
    let mut cand_move = candidate("openai_compat", None);
    cand_move.config_mut().request_overrides = serde_json::json!([
        {"op": "move", "from": "max_tokens", "path": "max_completion_tokens"}
    ]);
    let raw3 = Bytes::from_static(
        br#"{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"max_tokens":768}"#,
    );
    let shaped3 = shape_upstream_body(&bill, &cand_move, raw3).expect("moved");
    let v3: serde_json::Value = serde_json::from_slice(&shaped3).unwrap();
    assert!(v3.get("max_tokens").is_none());
    assert_eq!(v3["max_completion_tokens"], serde_json::json!(768));

    // 4. Gemini generationConfig.maxOutputTokens raised via inject is clamped and candidateCount stripped.
    let mut cand_gemini = candidate("gemini", None);
    cand_gemini.config_mut().inject_request_fields.insert(
        "generationConfig".into(),
        serde_json::json!({"maxOutputTokens": 65536, "candidateCount": 5}),
    );
    let raw4 = Bytes::from_static(br#"{"contents":[{"parts":[{"text":"hi"}]}]}"#);
    let shaped4 = shape_upstream_body(&bill, &cand_gemini, raw4).expect("gemini clamped");
    let v4: serde_json::Value = serde_json::from_slice(&shaped4).unwrap();
    assert_eq!(
        v4["generationConfig"]["maxOutputTokens"],
        serde_json::json!(2048)
    );
    assert!(v4["generationConfig"].get("candidateCount").is_none());
}
