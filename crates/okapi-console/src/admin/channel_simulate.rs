//! 渠道声明式行为 Dry-Run 模拟（`POST /admin/channels/simulate-behavior`）：
//!
//! 复用生产同源的 `advanced_routes::trace_routes`、`ExecutionPlan::compile_target`、
//! `model_mapping::resolve`、`strip/inject_request_fields` 与 `request_overrides::dry_run_rules`，
//! 零写库、零上游网络请求、零读取真实密钥；管理员在保存前即可实时查看路由命中、渲染 URL、
//! 协议转换、Header 补丁、字段 Diff 与拒单短路轨迹。

use super::channel_settings::{ensure_settings_advanced_routes, ensure_settings_outbound};
use super::guard_scoped;
use axum::Json;
use axum::extract::State;
use axum::http::HeaderMap;
use okapi_api::permissions;
use okapi_engine::execution_plan::{self, ExecutionPlan, Requirements};
use okapi_engine::ingress::Ingress;
use okapi_engine::state::AppState;
use okapi_kernel::error::AppError;
use okapi_kernel::extract::Json as ExtractJson;
use okapi_providers::advanced_routes::{self, RouteTrace};
use okapi_providers::http::Outbound;
use okapi_providers::registry::{self, AdapterKind, ApiFormat, ProviderDescriptor};
use okapi_providers::request_overrides::{self, OverrideContext, OverrideRejection, RuleTrace};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;

const MAX_BODY_BYTES: usize = 64 * 1024;
const MAX_CLIENT_HEADERS: usize = 32;
const PLACEHOLDER_KEY: &str = "API_KEY";

const STRIP_PROTECTED: [&str; 5] = [
    "model",
    "messages",
    "stream",
    "previous_response_id",
    "conversation",
];
const INJECT_PROTECTED: [&str; 6] = [
    "model",
    "messages",
    "stream",
    "provider",
    "previous_response_id",
    "conversation",
];

fn default_provider() -> String {
    "openai_compat".to_owned()
}

#[derive(Deserialize)]
pub struct SimulateChannelBehaviorReq {
    #[serde(default = "default_provider")]
    pub provider: String,
    #[serde(default)]
    pub api_base: Option<String>,
    #[serde(default)]
    pub model_mapping: Option<Value>,
    #[serde(default)]
    pub settings: Option<Value>,
    #[serde(default)]
    pub ingress: Option<String>,
    pub model: String,
    #[serde(default)]
    pub stream: bool,
    #[serde(default)]
    pub user_agent: Option<String>,
    #[serde(default)]
    pub client_headers: BTreeMap<String, String>,
    #[serde(default)]
    pub body: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct ConverterSummary {
    name: &'static str,
    from: &'static str,
    to: &'static str,
    quality: &'static str,
    is_native: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct RouteSimulation {
    /// `advanced_route` | `builtin_adapter` | `unsupported`
    mode: &'static str,
    matched_route_index: Option<usize>,
    upstream_endpoint: Option<String>,
    upstream_url: Option<String>,
    pass_through_body: bool,
    converter: Option<ConverterSummary>,
    error: Option<String>,
    traces: Vec<RouteTrace>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct HeaderEntry {
    name: String,
    value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct HeaderDiffItem {
    name: String,
    /// `added` | `updated` | `deleted`
    kind: &'static str,
    before: Option<String>,
    after: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
struct BodyDiffItem {
    path: String,
    /// `added` | `changed` | `removed`
    kind: &'static str,
    before: Option<Value>,
    after: Option<Value>,
}

#[derive(Debug, Serialize)]
struct ShapingSimulation {
    stripped_fields: Vec<String>,
    injected_fields: Vec<String>,
    body_changed: bool,
    rejected: Option<OverrideRejection>,
    rule_traces: Vec<RuleTrace>,
    body_before: Value,
    body_after: Value,
    body_diff: Vec<BodyDiffItem>,
    headers_before: Vec<HeaderEntry>,
    headers_after: Vec<HeaderEntry>,
    header_changes: Vec<HeaderDiffItem>,
}

/// POST /admin/channels/simulate-behavior：只读预览渠道行为草稿（路由映射 + 参数/Header 改写）。
pub async fn simulate_channel_behavior(
    State(state): State<AppState>,
    headers: HeaderMap,
    ExtractJson(req): ExtractJson<SimulateChannelBehaviorReq>,
) -> Result<Json<Value>, AppError> {
    guard_scoped(&state, &headers, permissions::CHANNEL_READ).await?;
    let payload = evaluate_channel_behavior(&req)?;
    Ok(Json(payload))
}

fn evaluate_channel_behavior(req: &SimulateChannelBehaviorReq) -> Result<Value, AppError> {
    let provider = req.provider.trim();
    let adapter =
        registry::lookup(provider).ok_or_else(|| AppError::bad_request().with_param("provider"))?;
    let requested_model = req.model.trim();
    if requested_model.is_empty() || requested_model.len() > 128 {
        return Err(AppError::bad_request().with_param("model"));
    }
    let ingress = parse_ingress(req.ingress.as_deref())?;
    if req.client_headers.len() > MAX_CLIENT_HEADERS {
        return Err(AppError::bad_request().with_param("client_headers"));
    }
    let settings = normalize_settings(provider, req.settings.as_ref())?;
    let mapping = normalize_mapping(req.model_mapping.as_ref())?;
    let upstream_model =
        okapi_store::model_mapping::resolve(&mapping, requested_model).into_owned();
    let base = req
        .api_base
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(adapter.default_base)
        .unwrap_or(adapter.api_base_placeholder);

    let outbound = Outbound::from_settings(&settings, None);
    let (route_sim, auth_headers) = simulate_route(
        adapter,
        base,
        &settings,
        &outbound,
        ingress,
        requested_model,
        &upstream_model,
        req.stream,
    );

    let body_before =
        normalize_sample_body(req.body.as_ref(), ingress, requested_model, req.stream)?;
    let shaping = simulate_shaping(
        &settings,
        &outbound,
        &auth_headers,
        ingress,
        requested_model,
        &upstream_model,
        req.user_agent.as_deref(),
        &req.client_headers,
        body_before,
    )?;

    Ok(json!({
        "provider": adapter.id,
        "ingress": ingress.as_str(),
        "ingress_endpoint": ingress.endpoint(),
        "requested_model": requested_model,
        "upstream_model": upstream_model,
        "model_mapped": upstream_model != requested_model,
        "stream": req.stream,
        "route": route_sim,
        "shaping": shaping,
    }))
}

fn parse_ingress(raw: Option<&str>) -> Result<Ingress, AppError> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        None | Some("openai" | "chat_completions") => Ok(Ingress::OpenAi),
        Some("anthropic" | "messages") => Ok(Ingress::Anthropic),
        Some("responses") => Ok(Ingress::Responses),
        Some("responses_compact") => Ok(Ingress::ResponsesCompact),
        Some("gemini") => Ok(Ingress::Gemini),
        Some(_) => Err(AppError::bad_request().with_param("ingress")),
    }
}

fn normalize_settings(provider: &str, raw: Option<&Value>) -> Result<Value, AppError> {
    let Some(val) = raw.filter(|v| !v.is_null()) else {
        return Ok(Value::Object(Map::new()));
    };
    if !val.is_object() {
        return Err(AppError::bad_request().with_param("settings"));
    }
    ensure_settings_outbound(Some(val))?;
    ensure_settings_advanced_routes(provider, Some(val))?;
    Ok(val.clone())
}

fn normalize_mapping(raw: Option<&Value>) -> Result<Value, AppError> {
    let Some(val) = raw.filter(|v| !v.is_null()) else {
        return Ok(Value::Object(Map::new()));
    };
    okapi_store::model_mapping::validate_and_normalize(val)
        .map_err(|param| AppError::bad_request().with_param(param))
}

fn normalize_sample_body(
    raw: Option<&Value>,
    ingress: Ingress,
    model: &str,
    stream: bool,
) -> Result<Value, AppError> {
    let Some(body) = raw.filter(|v| !v.is_null()) else {
        return Ok(default_sample_body(ingress, model, stream));
    };
    if !body.is_object() {
        return Err(AppError::bad_request().with_param("body"));
    }
    if serde_json::to_vec(body)
        .ok()
        .is_none_or(|buf| buf.len() > MAX_BODY_BYTES)
    {
        return Err(AppError::bad_request().with_param("body"));
    }
    Ok(body.clone())
}

fn default_sample_body(ingress: Ingress, model: &str, stream: bool) -> Value {
    match ingress {
        Ingress::OpenAi => json!({
            "model": model,
            "stream": stream,
            "temperature": 1.2,
            "max_tokens": 2048,
            "messages": [{"role": "user", "content": "Hello"}]
        }),
        Ingress::Anthropic => json!({
            "model": model,
            "stream": stream,
            "temperature": 1.0,
            "max_tokens": 1024,
            "messages": [{"role": "user", "content": "Hello"}]
        }),
        Ingress::Responses => json!({
            "model": model,
            "stream": stream,
            "temperature": 1.0,
            "input": "Hello"
        }),
        Ingress::ResponsesCompact => json!({
            "model": model,
            "input": "Hello"
        }),
        Ingress::Gemini => json!({
            "contents": [{"role": "user", "parts": [{"text": "Hello"}]}],
            "generationConfig": {"temperature": 1.0, "maxOutputTokens": 1024}
        }),
    }
}

fn converter_summary(
    spec: &'static okapi_providers::convert::registry::ConverterSpec,
) -> ConverterSummary {
    ConverterSummary {
        name: spec.name,
        from: spec.from.as_str(),
        to: spec.to.as_str(),
        quality: spec.quality.as_str(),
        is_native: spec.is_native(),
    }
}

#[allow(clippy::too_many_arguments)]
fn simulate_route(
    adapter: &'static ProviderDescriptor,
    base: &str,
    settings: &Value,
    outbound: &Outbound,
    ingress: Ingress,
    requested_model: &str,
    upstream_model: &str,
    stream: bool,
) -> (RouteSimulation, Vec<(String, String)>) {
    let api_format = execution_plan::format(ingress);
    let routes_val = settings.get("advanced_routes").unwrap_or(&Value::Null);
    let (matched, traces) =
        advanced_routes::trace_routes(routes_val, api_format, requested_model, upstream_model);

    if let Some(hit) = matched
        && adapter.is_static_key()
    {
        let endpoint = advanced_routes::endpoint_label(&hit.route, stream);
        let url = advanced_routes::render_upstream_url(
            base,
            &hit.route,
            upstream_model,
            stream,
            PLACEHOLDER_KEY,
        )
        .ok();
        let auth_headers = advanced_routes::resolve_auth_headers(
            &hit.route,
            hit.converter.to,
            PLACEHOLDER_KEY,
            outbound,
        );
        return (
            RouteSimulation {
                mode: "advanced_route",
                matched_route_index: Some(hit.index),
                upstream_endpoint: Some(endpoint),
                upstream_url: url,
                pass_through_body: hit.route.pass_through_body,
                converter: Some(converter_summary(hit.converter)),
                error: None,
                traces,
            },
            auth_headers,
        );
    }

    let responses_native = settings
        .get("responses_native")
        .and_then(Value::as_bool)
        .unwrap_or_else(|| adapter.native_responses.enabled(None));
    match ExecutionPlan::compile_target(
        ingress,
        adapter.id,
        upstream_model,
        responses_native,
        &Value::Null,
        Requirements::default(),
    ) {
        Ok(plan) => {
            let target_format = plan.operation.api_format();
            let endpoint = adapter.endpoint(target_format, stream);
            let url = render_builtin_url(
                adapter.kind,
                base,
                endpoint,
                target_format,
                upstream_model,
                stream,
                settings.get("api_version").and_then(Value::as_str),
            );
            let auth_headers = builtin_auth_headers(adapter.kind, target_format, outbound);
            (
                RouteSimulation {
                    mode: "builtin_adapter",
                    matched_route_index: None,
                    upstream_endpoint: Some(endpoint.to_owned()),
                    upstream_url: Some(url),
                    pass_through_body: false,
                    converter: Some(converter_summary(plan.converter)),
                    error: None,
                    traces,
                },
                auth_headers,
            )
        }
        Err(err) => (
            RouteSimulation {
                mode: "unsupported",
                matched_route_index: None,
                upstream_endpoint: None,
                upstream_url: None,
                pass_through_body: false,
                converter: None,
                error: Some(err.to_string()),
                traces,
            },
            Vec::new(),
        ),
    }
}

fn render_builtin_url(
    kind: AdapterKind,
    base: &str,
    endpoint: &str,
    target_format: ApiFormat,
    upstream_model: &str,
    stream: bool,
    api_version: Option<&str>,
) -> String {
    let base = base.trim().trim_end_matches('/');
    let encoded_model = okapi_providers::gemini::path_segment(upstream_model);
    match kind {
        AdapterKind::OpenAi | AdapterKind::OpenAiCompatible | AdapterKind::CodexOAuth => {
            let suffix = match target_format {
                ApiFormat::Responses => "/responses",
                ApiFormat::ResponsesCompact => "/responses/compact",
                _ => "/chat/completions",
            };
            format!("{base}{suffix}")
        }
        AdapterKind::Anthropic | AdapterKind::AnthropicOAuth => format!("{base}/messages"),
        AdapterKind::Gemini => {
            if stream {
                format!("{base}/models/{encoded_model}:streamGenerateContent?alt=sse")
            } else {
                format!("{base}/models/{encoded_model}:generateContent")
            }
        }
        AdapterKind::Azure => {
            let ver = api_version
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("2024-10-21");
            format!("{base}/openai/deployments/{encoded_model}/chat/completions?api-version={ver}")
        }
        AdapterKind::Bedrock | AdapterKind::Vertex | AdapterKind::CustomPass => {
            let path = endpoint.replace("{model}", &encoded_model);
            format!("{base}{path}")
        }
    }
}

fn builtin_auth_headers(
    kind: AdapterKind,
    target_format: ApiFormat,
    outbound: &Outbound,
) -> Vec<(String, String)> {
    let mut headers = Vec::new();
    match kind {
        AdapterKind::OpenAi | AdapterKind::OpenAiCompatible | AdapterKind::CodexOAuth => {
            headers.push((
                "authorization".to_owned(),
                format!("Bearer {PLACEHOLDER_KEY}"),
            ));
        }
        AdapterKind::Azure => {
            headers.push(("api-key".to_owned(), PLACEHOLDER_KEY.to_owned()));
        }
        AdapterKind::Anthropic | AdapterKind::AnthropicOAuth => {
            headers.push(("x-api-key".to_owned(), PLACEHOLDER_KEY.to_owned()));
            if !outbound
                .extra_headers
                .iter()
                .any(|(k, _)| k.eq_ignore_ascii_case("anthropic-version"))
            {
                headers.push((
                    "anthropic-version".to_owned(),
                    okapi_providers::anthropic::ANTHROPIC_VERSION.to_owned(),
                ));
            }
        }
        AdapterKind::Gemini => {
            headers.push(("x-goog-api-key".to_owned(), PLACEHOLDER_KEY.to_owned()));
        }
        AdapterKind::Bedrock | AdapterKind::Vertex | AdapterKind::CustomPass => {
            if target_format == ApiFormat::Messages
                && !outbound
                    .extra_headers
                    .iter()
                    .any(|(k, _)| k.eq_ignore_ascii_case("anthropic-version"))
            {
                headers.push((
                    "anthropic-version".to_owned(),
                    okapi_providers::anthropic::ANTHROPIC_VERSION.to_owned(),
                ));
            }
        }
    }
    headers
}

#[allow(clippy::too_many_arguments)]
fn simulate_shaping(
    settings: &Value,
    outbound: &Outbound,
    auth_headers: &[(String, String)],
    ingress: Ingress,
    requested_model: &str,
    upstream_model: &str,
    user_agent: Option<&str>,
    client_headers_map: &BTreeMap<String, String>,
    body_before: Value,
) -> Result<ShapingSimulation, AppError> {
    let mut body_after = body_before.clone();
    let (stripped_fields, injected_fields) =
        apply_static_field_adjustments(settings, &mut body_after);

    let rules = settings
        .get("request_overrides")
        .map(request_overrides::validate_rules_value)
        .transpose()
        .map_err(|param| AppError::bad_request().with_param(param))?
        .unwrap_or_default();

    let client_headers: Vec<(String, String)> = client_headers_map
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let ctx = OverrideContext {
        model: requested_model,
        requested_model,
        upstream_model,
        ingress: ingress.as_str(),
        user_agent: user_agent.map(str::trim).filter(|s| !s.is_empty()),
        client_headers: &client_headers,
    };

    let dry = request_overrides::dry_run_rules(&rules, &ctx, &mut body_after);
    let body_diff = diff_json_values("", &body_before, &body_after);
    let body_changed = !body_diff.is_empty();

    let headers_before = merge_initial_headers(&outbound.extra_headers, auth_headers);
    let mut headers_after_raw = headers_before.clone();
    dry.outcome.headers.apply_to(&mut headers_after_raw);
    let header_changes = diff_headers(&headers_before, &headers_after_raw);

    Ok(ShapingSimulation {
        stripped_fields,
        injected_fields,
        body_changed,
        rejected: dry.rejected,
        rule_traces: dry.traces,
        body_before,
        body_after,
        body_diff,
        headers_before: to_header_entries(&headers_before),
        headers_after: to_header_entries(&headers_after_raw),
        header_changes,
    })
}

fn apply_static_field_adjustments(
    settings: &Value,
    body: &mut Value,
) -> (Vec<String>, Vec<String>) {
    let Some(obj) = body.as_object_mut() else {
        return (Vec::new(), Vec::new());
    };
    let mut stripped = Vec::new();
    if let Some(arr) = settings
        .get("strip_request_fields")
        .and_then(Value::as_array)
    {
        for field in arr.iter().filter_map(Value::as_str) {
            if !STRIP_PROTECTED.contains(&field) && obj.remove(field).is_some() {
                stripped.push(field.to_owned());
            }
        }
    }
    let mut injected = Vec::new();
    if let Some(map) = settings
        .get("inject_request_fields")
        .and_then(Value::as_object)
    {
        for (key, val) in map {
            if !INJECT_PROTECTED.contains(&key.as_str()) {
                obj.insert(key.clone(), val.clone());
                injected.push(key.clone());
            }
        }
    }
    (stripped, injected)
}

fn merge_initial_headers(
    extra_headers: &[(String, String)],
    auth_headers: &[(String, String)],
) -> Vec<(String, String)> {
    // 生产语义：extra_headers 先写，鉴权/协议必需头后写覆盖，确保站长填不掉凭证头。
    let mut merged = Vec::with_capacity(extra_headers.len() + auth_headers.len());
    for (k, v) in extra_headers {
        merged.retain(|(existing, _): &(String, String)| !existing.eq_ignore_ascii_case(k));
        merged.push((k.clone(), v.clone()));
    }
    for (k, v) in auth_headers {
        merged.retain(|(existing, _)| !existing.eq_ignore_ascii_case(k));
        merged.push((k.clone(), v.clone()));
    }
    merged
}

fn to_header_entries(raw: &[(String, String)]) -> Vec<HeaderEntry> {
    raw.iter()
        .map(|(name, value)| HeaderEntry {
            name: name.clone(),
            value: value.clone(),
        })
        .collect()
}

fn diff_headers(before: &[(String, String)], after: &[(String, String)]) -> Vec<HeaderDiffItem> {
    let mut changes = Vec::new();
    for (name, old_val) in before {
        match after.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)) {
            None => changes.push(HeaderDiffItem {
                name: name.clone(),
                kind: "deleted",
                before: Some(old_val.clone()),
                after: None,
            }),
            Some((_, new_val)) if new_val != old_val => changes.push(HeaderDiffItem {
                name: name.clone(),
                kind: "updated",
                before: Some(old_val.clone()),
                after: Some(new_val.clone()),
            }),
            _ => {}
        }
    }
    for (name, new_val) in after {
        if !before.iter().any(|(k, _)| k.eq_ignore_ascii_case(name)) {
            changes.push(HeaderDiffItem {
                name: name.clone(),
                kind: "added",
                before: None,
                after: Some(new_val.clone()),
            });
        }
    }
    changes
}

fn diff_json_values(prefix: &str, before: &Value, after: &Value) -> Vec<BodyDiffItem> {
    if before == after {
        return Vec::new();
    }
    let (Some(b_obj), Some(a_obj)) = (before.as_object(), after.as_object()) else {
        return vec![BodyDiffItem {
            path: prefix.to_owned(),
            kind: "changed",
            before: Some(before.clone()),
            after: Some(after.clone()),
        }];
    };
    let mut out = Vec::new();
    let mut keys: Vec<&String> = b_obj.keys().chain(a_obj.keys()).collect();
    keys.sort();
    keys.dedup();
    for key in keys {
        let path = if prefix.is_empty() {
            key.clone()
        } else {
            format!("{prefix}.{key}")
        };
        match (b_obj.get(key), a_obj.get(key)) {
            (Some(bv), None) => out.push(BodyDiffItem {
                path,
                kind: "removed",
                before: Some(bv.clone()),
                after: None,
            }),
            (None, Some(av)) => out.push(BodyDiffItem {
                path,
                kind: "added",
                before: None,
                after: Some(av.clone()),
            }),
            (Some(bv), Some(av)) if bv != av => {
                if bv.is_object() && av.is_object() {
                    out.extend(diff_json_values(&path, bv, av));
                } else {
                    out.push(BodyDiffItem {
                        path,
                        kind: "changed",
                        before: Some(bv.clone()),
                        after: Some(av.clone()),
                    });
                }
            }
            _ => {}
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rich_simulation_settings() -> Value {
        json!({
            "strip_request_fields": ["logit_bias"],
            "extra_headers": {"X-Existing": "old", "X-Drop": "1"},
            "advanced_routes": [
                {"incoming_path": "/v1/messages", "upstream_path": "/anthropic/v1/messages"},
                {
                    "incoming_path": "/v1/chat/completions",
                    "upstream_path": "/custom/v1/messages",
                    "converter": "openai_to_anthropic",
                    "models": ["claude-*"],
                    "auth": {"header": "X-Api-Token", "prefix": "Key "}
                }
            ],
            "request_overrides": [
                {
                    "name": "cap temperature",
                    "conditions": [
                        {"field": "model", "matcher": "prefix", "value": "claude-"},
                        {"field": "body:temperature", "matcher": "gt", "value": 0.7}
                    ],
                    "op": "set",
                    "path": "temperature",
                    "value": 0.7
                },
                {"name": "move max_tokens", "op": "move", "from": "max_tokens", "path": "max_completion_tokens"},
                {
                    "name": "add tier",
                    "conditions": [{"field": "user_agent", "matcher": "contains", "value": "OkapiCLI"}],
                    "op": "set_header",
                    "path": "X-Tier",
                    "value": "pro"
                },
                {"name": "drop header", "op": "delete_header", "path": "X-Drop"}
            ]
        })
    }

    #[test]
    fn simulates_advanced_route_model_mapping_and_overrides_with_diff() {
        let req = SimulateChannelBehaviorReq {
            provider: "openai_compat".to_owned(),
            api_base: Some("https://gw.example.com/proxy".to_owned()),
            model_mapping: Some(json!({"claude-*": "anthropic/claude-*"})),
            settings: Some(rich_simulation_settings()),
            ingress: Some("openai".to_owned()),
            model: "claude-sonnet-4".to_owned(),
            stream: false,
            user_agent: Some("OkapiCLI/1.0".to_owned()),
            client_headers: BTreeMap::new(),
            body: Some(json!({
                "model": "claude-sonnet-4",
                "temperature": 1.2,
                "max_tokens": 1024,
                "logit_bias": {"1": -100},
                "messages": [{"role": "user", "content": "hi"}]
            })),
        };

        let out = evaluate_channel_behavior(&req).expect("simulation succeeds");
        assert_eq!(out["upstream_model"], json!("anthropic/claude-sonnet-4"));
        assert_eq!(out["model_mapped"], json!(true));
        assert_eq!(out["route"]["mode"], json!("advanced_route"));
        assert_eq!(out["route"]["matched_route_index"], json!(1));
        assert_eq!(
            out["route"]["upstream_url"],
            json!("https://gw.example.com/proxy/custom/v1/messages")
        );
        assert_eq!(
            out["route"]["converter"]["name"],
            json!("openai_to_anthropic")
        );
        assert_eq!(
            out["route"]["traces"][0]["miss_reason"],
            json!("incoming_path")
        );
        assert_eq!(out["route"]["traces"][1]["matched"], json!(true));
        assert_eq!(out["shaping"]["stripped_fields"], json!(["logit_bias"]));
        assert_eq!(out["shaping"]["body_changed"], json!(true));
        assert_eq!(out["shaping"]["body_after"]["temperature"], json!(0.7));
        assert_eq!(
            out["shaping"]["body_after"]["max_completion_tokens"],
            json!(1024)
        );
        assert!(out["shaping"]["body_after"].get("max_tokens").is_none());
        assert!(out["shaping"]["rejected"].is_null());

        let header_changes = out["shaping"]["header_changes"].as_array().unwrap();
        assert!(
            header_changes
                .iter()
                .any(|h| h["name"] == "X-Tier" && h["kind"] == "added")
        );
        assert!(
            header_changes
                .iter()
                .any(|h| h["name"] == "X-Drop" && h["kind"] == "deleted")
        );
    }

    #[test]
    fn rejects_invalid_protected_override_or_bad_route_before_saving() {
        let bad_override = SimulateChannelBehaviorReq {
            provider: "openai_compat".to_owned(),
            api_base: None,
            model_mapping: None,
            settings: Some(json!({
                "request_overrides": [{"op": "set", "path": "messages", "value": []}]
            })),
            ingress: Some("openai".to_owned()),
            model: "gpt-5".to_owned(),
            stream: false,
            user_agent: None,
            client_headers: BTreeMap::new(),
            body: None,
        };
        assert!(evaluate_channel_behavior(&bad_override).is_err());

        let bad_route = SimulateChannelBehaviorReq {
            provider: "openai_compat".to_owned(),
            api_base: None,
            model_mapping: None,
            settings: Some(json!({
                "advanced_routes": [{
                    "incoming_path": "/v1/chat/completions",
                    "upstream_path": "https://evil.example/v1"
                }]
            })),
            ingress: Some("openai".to_owned()),
            model: "gpt-5".to_owned(),
            stream: false,
            user_agent: None,
            client_headers: BTreeMap::new(),
            body: None,
        };
        assert!(evaluate_channel_behavior(&bad_route).is_err());
    }

    #[test]
    fn simulates_short_circuit_rejection_and_builtin_gemini_stream_url() {
        let rej_req = SimulateChannelBehaviorReq {
            provider: "openai_compat".to_owned(),
            api_base: Some("https://api.deepseek.com/v1".to_owned()),
            model_mapping: None,
            settings: Some(json!({
                "request_overrides": [
                    {
                        "name": "strip temp",
                        "conditions": [{"field": "model", "matcher": "regex", "value": "^(o1|o3|o4|gpt-5)"}],
                        "op": "delete",
                        "path": "temperature"
                    },
                    {
                        "name": "require tenant",
                        "conditions": [{"field": "header:X-Tenant-Id", "matcher": "missing"}],
                        "op": "return_error",
                        "status": 403,
                        "value": "tenant_header_required"
                    },
                    {
                        "name": "unreachable rule",
                        "op": "set",
                        "path": "reasoning.effort",
                        "value": "high"
                    }
                ]
            })),
            ingress: Some("chat_completions".to_owned()),
            model: "gpt-5".to_owned(),
            stream: false,
            user_agent: None,
            client_headers: BTreeMap::new(),
            body: None,
        };
        let out = evaluate_channel_behavior(&rej_req).expect("dry-run returns rejection trace");
        assert_eq!(out["route"]["mode"], json!("builtin_adapter"));
        assert_eq!(
            out["route"]["upstream_url"],
            json!("https://api.deepseek.com/v1/chat/completions")
        );
        assert_eq!(out["shaping"]["rejected"]["status"], json!(403));
        assert_eq!(
            out["shaping"]["rejected"]["reason"],
            json!("tenant_header_required")
        );
        assert_eq!(out["shaping"]["rule_traces"][0]["applied"], json!(true));
        assert_eq!(out["shaping"]["rule_traces"][1]["applied"], json!(true));
        assert_eq!(
            out["shaping"]["rule_traces"][2]["skip_reason"],
            json!("short_circuited")
        );

        let gemini_req = SimulateChannelBehaviorReq {
            provider: "gemini".to_owned(),
            api_base: None,
            model_mapping: None,
            settings: None,
            ingress: Some("gemini".to_owned()),
            model: "gemini-2.5-pro".to_owned(),
            stream: true,
            user_agent: None,
            client_headers: BTreeMap::new(),
            body: None,
        };
        let gem = evaluate_channel_behavior(&gemini_req).expect("gemini dry-run");
        assert_eq!(
            gem["route"]["upstream_url"],
            json!(
                "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse"
            )
        );
    }
}
