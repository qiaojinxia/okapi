//! 渠道 key 的探测与模型发现（控制台「测试 / 拉模型」与 worker 的后台探测共用）：
//! - 静态 key 直连渠道按协议拼最小请求、带上网关真实请求同款的协议头、校验 2xx JSON 响应；
//!   渠道配了命中的 `advanced_routes` 时，模型级探测改走真实请求同一个执行函数（自定义路径 / 鉴权头 / 查询参数）；
//! - 云厂商（Bedrock / Vertex）与订阅 OAuth（anthropic_max / codex）的模型级测活复用注册表
//!   `inference::Registry` 与共享凭证刷新路径，避免控制面直接耦合具体厂商传输。
use super::state::AppState;
use axum::http::StatusCode;
use bytes::Bytes;
use okapi_kernel::error::AppError;
use okapi_providers::UpstreamError;
use okapi_providers::anthropic::MessagesResponse;
use okapi_providers::custom_pass::{PassRequest, PassResponse};
use okapi_providers::gemini::GeminiResponse;
use okapi_providers::inference::{
    Request as InferenceRequest, Response as InferenceResponse, Surface,
};
use okapi_providers::registry::{
    self, AdapterKind, ApiFormat, CredentialKind, Dialect, NativeResponses,
};
use serde_json::{Value, json};

/// 探测响应体上限：模型列表和补全都是几百字节到几 KB 的 JSON，8 MiB 已经很宽。
const PROBE_BODY_MAX_BYTES: usize = 8 * 1024 * 1024;

/// 上游模型列表响应大小上限（Sub2API 0.1.180 吸收，防超大响应耗尽内存）。
pub const FETCH_MODELS_MAX_BYTES: usize = 8 * 1024 * 1024;

/// 后台探测能验的协议（静态 key 的直连渠道）。
pub const PROBEABLE_PROVIDERS: &[&str] =
    &["openai", "openai_compat", "azure", "anthropic", "gemini"];

/// 探测补全的输出上限。取 16 而非 1：实测有上游把 `max_tokens=1` 直接 400
/// （`max_tokens must be greater than 2`），好模型会被误报成不可用；16 仍然便宜到可忽略，
/// 兼容性却好得多（推理模型的最小输出预算也常常大于 1）。
pub const PROBE_MAX_TOKENS: u32 = 16;

/// Azure 部署列表端点用的 api-version：`deployments` 是数据面早期版本里的资源，
/// 新版本 spec 已不再列出但端点仍可用（one-api / new-api 同此用法）。
/// 站长配的 `settings.api_version` 是给补全端点的，两者不混用。
pub const AZURE_DEPLOYMENTS_API_VERSION: &str = "2023-03-15-preview";

/// Azure 部署列表 URL（凭证探测与模型发现共用）。
pub fn azure_deployments_url(base: &str) -> String {
    format!(
        "{}/openai/deployments?api-version={AZURE_DEPLOYMENTS_API_VERSION}",
        okapi_providers::azure::normalize_endpoint(base)
    )
}

/// 按协议与探测范围拼探测请求：`(method, url, body)`。
/// 无 model = GET 协议各自的模型列表端点；有 model = POST 一次最小补全。
/// `model` 已是上游名（azure 下即部署名）；`api_version` 只对 azure 有意义。
///
/// 地址的约定与真实请求一致：`api_base` 已含版本段（`anthropic` 缺省 `https://api.anthropic.com/v1`、
/// OpenAI 兼容缺省 `…/v1`），探测只在后面接各协议自己的路径——探测走的路必须和流量是同一条，
/// 否则「测试通过却发不出去」或「地址对了测试反而红」都会误导运维。
pub fn probe_request(
    provider: &str,
    base: &str,
    model: Option<&str>,
    api_version: Option<&str>,
) -> Result<(axum::http::Method, String, bytes::Bytes), AppError> {
    let kind = registry::lookup(provider).map(|adapter| adapter.kind);
    let Some(m) = model else {
        let url = match kind {
            Some(AdapterKind::CustomPass) => base.to_owned(),
            Some(AdapterKind::Azure) => azure_deployments_url(base),
            _ => format!("{base}/models"),
        };
        return Ok((axum::http::Method::GET, url, bytes::Bytes::new()));
    };
    let (url, payload) = match kind {
        Some(AdapterKind::Anthropic) => (
            format!("{base}/messages"),
            json!({"model": m, "max_tokens": PROBE_MAX_TOKENS,
                   "messages": [{"role": "user", "content": "ping"}]}),
        ),
        Some(AdapterKind::Gemini) => (
            format!(
                "{base}/models/{}:generateContent",
                okapi_providers::gemini::path_segment(m)
            ),
            json!({"contents": [{"parts": [{"text": "ping"}]}],
                   "generationConfig": {"maxOutputTokens": PROBE_MAX_TOKENS}}),
        ),
        Some(AdapterKind::Azure) => (
            okapi_providers::azure::deployment_url(
                base,
                m,
                "/chat/completions",
                api_version.unwrap_or(okapi_providers::azure::DEFAULT_API_VERSION),
            ),
            json!({"model": m, "max_tokens": PROBE_MAX_TOKENS,
                   "messages": [{"role": "user", "content": "ping"}]}),
        ),
        // custom_pass 是任意路径透传，没有「一次最小补全」的通用形状
        Some(AdapterKind::CustomPass) => {
            return Err(AppError::bad_request().with_param("model_probe_unsupported"));
        }
        _ => (
            format!("{base}/chat/completions"),
            json!({"model": m, "max_tokens": PROBE_MAX_TOKENS,
                   "messages": [{"role": "user", "content": "ping"}]}),
        ),
    };
    Ok((
        axum::http::Method::POST,
        url,
        bytes::Bytes::from(serde_json::to_vec(&payload).unwrap_or_default()),
    ))
}

/// 探测要带上网关真实请求同款的协议头：`anthropic` 直连渠道的 `anthropic-version`（官方端点缺它直接 400）；
/// 站长在设置里额外配了同名头就用站长的。
pub fn with_protocol_headers(
    provider: &str,
    mut headers: Vec<(String, String)>,
) -> Vec<(String, String)> {
    if registry::lookup(provider).is_some_and(|adapter| adapter.kind == AdapterKind::Anthropic)
        && !headers
            .iter()
            .any(|(name, _)| name.eq_ignore_ascii_case("anthropic-version"))
    {
        headers.push((
            "anthropic-version".to_owned(),
            okapi_providers::anthropic::ANTHROPIC_VERSION.to_owned(),
        ));
    }
    headers
}

/// 2xx 不等于通：很多站点的网页前端对任何未知路径都回 `200 text/html`，地址缺了版本段（`/v1`）时探测会被它接住，
/// 看上去一切正常、真实请求却打不通。模型列表与补全都该是 JSON；不是就返回原因。
/// `custom_pass` 是任意路径透传，体不一定是 JSON，不在此列。
pub async fn probe_body_problem(
    provider: &str,
    stream: impl futures::Stream<Item = Result<bytes::Bytes, okapi_providers::UpstreamError>> + Unpin,
) -> Option<(&'static str, String)> {
    if registry::lookup(provider).is_some_and(|adapter| adapter.kind == AdapterKind::CustomPass) {
        return None;
    }
    let Ok(body) = okapi_providers::limits::collect(stream, PROBE_BODY_MAX_BYTES).await else {
        return Some(("upstream_body_unreadable", String::new()));
    };
    if serde_json::from_slice::<Value>(&body).is_ok() {
        return None;
    }
    let head: String = String::from_utf8_lossy(&body)
        .chars()
        .filter(|c| !c.is_control() || *c == ' ')
        .take(160)
        .collect();
    Some(("upstream_not_json", head))
}

/// 凭证头：与网关真实请求同款（Anthropic `x-api-key`、Gemini `x-goog-api-key`、Azure `api-key`，其余 Bearer）。
#[must_use]
pub fn credential_header(provider: &str, credential: String) -> (String, String) {
    match provider {
        "anthropic" => ("x-api-key".to_owned(), credential),
        "gemini" => ("x-goog-api-key".to_owned(), credential),
        "azure" => ("api-key".to_owned(), credential),
        _ => ("authorization".to_owned(), format!("Bearer {credential}")),
    }
}

/// 渠道配了 `advanced_routes`（自定义上游路径 / 鉴权头 / 查询参数鉴权）时，模型级探测要走的那条路由。
/// 先按协议的原生入口匹配，再试其余入口：只要真实流量有一条路会走声明式路由，探测就照它发——
/// 拿内置协议的路径和凭证头去打一个只认自定义头的上游，好 key 会被 401 判成凭证失效。
fn probe_route(
    provider: &str,
    settings: &Value,
    requested_model: &str,
    upstream_model: &str,
) -> Option<okapi_providers::advanced_routes::MatchedRoute> {
    let routes = settings.get("advanced_routes")?;
    let native = match registry::lookup(provider).map(|adapter| adapter.kind) {
        Some(AdapterKind::Anthropic) => ApiFormat::Messages,
        Some(AdapterKind::Gemini) => ApiFormat::Gemini,
        _ => ApiFormat::ChatCompletions,
    };
    [
        native,
        ApiFormat::ChatCompletions,
        ApiFormat::Messages,
        ApiFormat::Responses,
        ApiFormat::Gemini,
    ]
    .into_iter()
    .find_map(|ingress| {
        okapi_providers::advanced_routes::match_route(
            routes,
            ingress,
            requested_model,
            upstream_model,
        )
    })
}

/// 发往上游的那一格协议下的最小补全体（路由的转换目标，不是入口格式）。
fn probe_body(target: ApiFormat, model: &str) -> Bytes {
    let body = match target {
        ApiFormat::Messages | ApiFormat::ChatCompletions => {
            json!({"model": model, "max_tokens": PROBE_MAX_TOKENS,
                   "messages": [{"role": "user", "content": "ping"}]})
        }
        ApiFormat::Gemini => json!({"contents": [{"parts": [{"text": "ping"}]}],
                                    "generationConfig": {"maxOutputTokens": PROBE_MAX_TOKENS}}),
        ApiFormat::Responses | ApiFormat::ResponsesCompact => {
            json!({"model": model, "input": "ping", "max_output_tokens": PROBE_MAX_TOKENS})
        }
    };
    Bytes::from(body.to_string())
}

/// 按声明式路由探测：与真实请求同一个执行函数（`advanced_routes::execute`），路径、鉴权头 / 查询参数都由它拼。
async fn probe_via_route(
    state: &AppState,
    matched: &okapi_providers::advanced_routes::MatchedRoute,
    base: &str,
    upstream_model: &str,
    credential: &str,
    outbound: &okapi_providers::Outbound,
) -> Result<u16, UpstreamError> {
    let target = matched.converter.to;
    okapi_providers::advanced_routes::execute(
        &state.upstreams.http,
        okapi_providers::advanced_routes::ExecuteRequest {
            route: &matched.route,
            target,
            base,
            upstream_model,
            credential,
            body: probe_body(target, upstream_model),
            stream: false,
            outbound,
        },
    )
    .await
    .map(|response| inference_response_status(&response))
}

/// 一次模型级探测要用到的全部输入。
pub struct ProbeTarget<'a> {
    pub provider: &'a str,
    /// 渠道地址，不带结尾的 `/`。
    pub api_base: &'a str,
    /// 客户端口径的模型名（匹配声明式路由的 `models` 用）。
    pub requested_model: &'a str,
    /// 上游名（已过 `model_mapping`；azure 下即部署名）。
    pub model: &'a str,
    pub api_version: Option<&'a str>,
    pub settings: &'a Value,
    pub credential: String,
    /// 该 key 解析出的出口代理；出口不可用的由调用方在这之前处理，探测绝不退回直连。
    pub proxy_url: Option<String>,
}

/// 一次探测的结果。`failure` 是和真实请求同形状的上游错误，可以直接交给 [`failure_kind`] 归类。
pub struct ProbeOutcome {
    pub latency_ms: i64,
    pub http_status: Option<u16>,
    pub failure: Option<UpstreamError>,
}

/// 发一次 16 token 的最小补全，验「**这个模型**调得通吗」。只探 `/models` 会对一个实际返回 403 的模型报通
/// （聚合型上游按套餐给模型授权，凭证本身全站有效），所以后台探测一律走模型级。
///
/// 2xx 的体不是 JSON（站点的网页前端对未知路径回 `200 text/html`）按失败返回，种类放在 `Stream` 的原因里。
///
/// # Errors
/// 协议不支持最小补全（`custom_pass`）。
pub async fn probe_model(
    state: &AppState,
    target: ProbeTarget<'_>,
) -> Result<ProbeOutcome, AppError> {
    if let Some(matched) = probe_route(
        target.provider,
        target.settings,
        target.requested_model,
        target.model,
    ) {
        let outbound = okapi_providers::Outbound::from_settings(target.settings, target.proxy_url);
        let started = std::time::Instant::now();
        let outcome = probe_via_route(
            state,
            &matched,
            target.api_base,
            target.model,
            &target.credential,
            &outbound,
        )
        .await;
        let latency_ms = i64::try_from(started.elapsed().as_millis()).unwrap_or(i64::MAX);
        let (http_status, failure) = match outcome {
            Ok(status) => (Some(status), None),
            Err(error) => (
                error.upstream_status().and_then(|s| u16::try_from(s).ok()),
                Some(error),
            ),
        };
        return Ok(ProbeOutcome {
            latency_ms,
            http_status,
            failure,
        });
    }
    let (method, url, body) = probe_request(
        target.provider,
        target.api_base,
        Some(target.model),
        target.api_version,
    )?;
    let (auth_header, auth_value) = credential_header(target.provider, target.credential);
    let outbound = okapi_providers::Outbound::from_settings(target.settings, target.proxy_url);
    let started = std::time::Instant::now();
    let outcome = state
        .upstreams
        .pass
        .probe(PassRequest {
            method,
            url,
            auth_header,
            auth_value,
            content_type: Some("application/json".to_owned()),
            body,
            proxy_url: outbound.proxy_url,
            extra_headers: with_protocol_headers(target.provider, outbound.extra_headers),
        })
        .await;
    let latency_ms = i64::try_from(started.elapsed().as_millis()).unwrap_or(i64::MAX);
    let (http_status, failure) = match outcome {
        Ok(PassResponse::Ok { status, stream, .. }) => {
            match probe_body_problem(target.provider, stream).await {
                None => (Some(status), None),
                Some((kind, _head)) => (Some(status), Some(UpstreamError::Stream(kind.to_owned()))),
            }
        }
        Ok(PassResponse::ErrStatus { status, body }) => (
            Some(status),
            Some(UpstreamError::Status {
                status,
                body,
                retry_after_secs: None,
            }),
        ),
        Err(error) => (None, Some(error)),
    };
    Ok(ProbeOutcome {
        latency_ms,
        http_status,
        failure,
    })
}

/// 探测失败该记到 key 状态机的哪一类——与真实请求同一张表（[`super::upstream_failure`]）。
#[must_use]
pub fn failure_kind(error: &UpstreamError) -> okapi_store::channels::KeyFailure {
    super::upstream_failure::failure_kind_of(error)
}

/// 控制台渠道测活的统一输入（覆盖静态 key、云身份与 OAuth 订阅渠道）。
pub struct ChannelProbeInput<'a> {
    pub provider: &'a str,
    pub api_base: &'a str,
    pub api_version: Option<&'a str>,
    pub settings: &'a Value,
    pub credential: &'a str,
    pub channel_key_id: i64,
    pub requested_model: Option<&'a str>,
    pub upstream_model: Option<&'a str>,
    pub proxy_url: Option<String>,
}

/// 渠道上游模型发现的统一输入。
pub struct DiscoverInput<'a> {
    pub provider: &'a str,
    pub api_base: &'a str,
    pub settings: &'a Value,
    pub credential: &'a str,
    pub channel_key_id: i64,
    pub proxy_url: Option<String>,
}

fn upstream_error(err: UpstreamError) -> AppError {
    match err {
        UpstreamError::Status { status, .. } => {
            AppError::new(StatusCode::BAD_GATEWAY, okapi_api::codes::UPSTREAM_ERROR)
                .with_param(format!("status_{status}"))
        }
        other => AppError::new(StatusCode::BAD_GATEWAY, okapi_api::codes::UPSTREAM_ERROR)
            .with_param(other.error_code()),
    }
}

fn oauth_key_for<'a>(
    channel_key_id: i64,
    provider: &'a str,
    settings: &'a Value,
    proxy_url: Option<&'a str>,
) -> super::oauth_cred::OAuthKey<'a> {
    super::oauth_cred::OAuthKey {
        channel_key_id,
        provider,
        token_url: settings
            .get("oauth_token_url")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty()),
        proxy_url,
    }
}

fn inference_probe_payload(
    adapter: &registry::ProviderDescriptor,
    model: &str,
) -> (Surface, Bytes) {
    if matches!(adapter.native_responses, NativeResponses::Required) {
        return (
            Surface::Responses { compact: false },
            Bytes::from(
                json!({"model": model, "input": "ping", "max_output_tokens": PROBE_MAX_TOKENS})
                    .to_string(),
            ),
        );
    }
    match adapter.dialect(model) {
        Dialect::Anthropic => (
            Surface::Messages,
            Bytes::from(
                json!({"model": model, "max_tokens": PROBE_MAX_TOKENS,
                       "messages": [{"role": "user", "content": "ping"}]})
                .to_string(),
            ),
        ),
        Dialect::Gemini => (
            Surface::Generate,
            Bytes::from(
                json!({"contents": [{"parts": [{"text": "ping"}]}],
                       "generationConfig": {"maxOutputTokens": PROBE_MAX_TOKENS}})
                .to_string(),
            ),
        ),
        Dialect::OpenAi | Dialect::Opaque => (
            Surface::Chat,
            Bytes::from(
                json!({"model": model, "max_tokens": PROBE_MAX_TOKENS,
                       "messages": [{"role": "user", "content": "ping"}]})
                .to_string(),
            ),
        ),
    }
}

fn inference_response_status(resp: &InferenceResponse) -> u16 {
    match resp {
        InferenceResponse::OpenAi(okapi_providers::ChatResponse::Json { status, .. })
        | InferenceResponse::Messages(MessagesResponse::Json { status, .. })
        | InferenceResponse::Gemini(GeminiResponse::Json { status, .. }) => *status,
        InferenceResponse::OpenAi(okapi_providers::ChatResponse::Stream(_))
        | InferenceResponse::Messages(MessagesResponse::Stream(_))
        | InferenceResponse::Gemini(GeminiResponse::Stream(_)) => 200,
    }
}

fn format_probe_result(
    outcome: Result<u16, UpstreamError>,
    latency_ms: i64,
    scope: &'static str,
    model: Option<&str>,
) -> Value {
    let at = chrono::Utc::now().to_rfc3339();
    match outcome {
        Ok(status) => json!({"ok": true, "http_status": status, "latency_ms": latency_ms, "at": at,
                              "scope": scope, "model": model}),
        Err(UpstreamError::Status { status, body, .. }) => {
            let detail: String = String::from_utf8_lossy(&body).chars().take(300).collect();
            json!({"ok": false, "http_status": status, "latency_ms": latency_ms, "at": at,
                   "scope": scope, "model": model, "upstream_body": detail})
        }
        Err(err) => json!({"ok": false, "error_code": err.error_code(), "latency_ms": latency_ms,
                           "at": at, "scope": scope, "model": model}),
    }
}

async fn probe_managed_credential(
    state: &AppState,
    adapter: &registry::ProviderDescriptor,
    oauth_key: &super::oauth_cred::OAuthKey<'_>,
    api_base: &str,
    region: Option<&str>,
    credential: &str,
    outbound: &okapi_providers::Outbound,
) -> Result<u16, UpstreamError> {
    match adapter.credential {
        CredentialKind::OAuth(_) => {
            super::oauth_cred::fresh_credential_for(state, oauth_key, credential)
                .await
                .map(|_| 200)
        }
        CredentialKind::CloudIdentity => match adapter.kind {
            AdapterKind::Bedrock => {
                if okapi_providers::aws_sigv4::AwsCredentials::parse(credential).is_some() {
                    state
                        .upstreams
                        .bedrock
                        .list_foundation_models(api_base, region, credential, outbound)
                        .await
                        .map(|_| 200)
                } else {
                    state
                        .upstreams
                        .bedrock
                        .list_openai_models(api_base, credential, outbound)
                        .await
                }
            }
            AdapterKind::Vertex => state
                .upstreams
                .vertex
                .access_token(credential, outbound)
                .await
                .map(|_| 200),
            _ => Err(UpstreamError::Build("provider".to_owned())),
        },
        CredentialKind::StaticKey | CredentialKind::PassThrough => {
            Err(UpstreamError::Build("provider".to_owned()))
        }
    }
}

async fn probe_managed_channel(
    state: &AppState,
    adapter: &registry::ProviderDescriptor,
    input: ChannelProbeInput<'_>,
) -> Value {
    let mut outbound = okapi_providers::Outbound::from_settings(input.settings, input.proxy_url);
    // Same identity input as the gateway (`openai_dialect::outbound`): a channel whose
    // client profile simulates a client needs a stable per-key seed to build the request.
    outbound.context.identity_seed = Some(input.channel_key_id.to_string());
    let region = input
        .settings
        .get("aws_region")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let oauth_key = oauth_key_for(
        input.channel_key_id,
        input.provider,
        input.settings,
        outbound.proxy_url.as_deref(),
    );
    let started = std::time::Instant::now();
    let outcome: Result<u16, UpstreamError> = match input.upstream_model {
        Some(model) => {
            let resolved = if adapter.is_oauth() {
                super::oauth_cred::fresh_credential_for(state, &oauth_key, input.credential)
                    .await
                    .map(|cred| (cred.access_token, cred.account_id))
            } else {
                Ok((input.credential.to_owned(), None))
            };
            match resolved {
                Ok((material, account_id)) => {
                    let (surface, body) = inference_probe_payload(adapter, model);
                    state
                        .upstreams
                        .inference
                        .infer(
                            input.provider,
                            InferenceRequest {
                                surface,
                                base: input.api_base,
                                model,
                                credential: &material,
                                account_id: account_id.as_deref(),
                                region,
                                api_version: input.api_version,
                                body,
                                stream: false,
                                outbound: &outbound,
                            },
                        )
                        .await
                        .map(|resp| inference_response_status(&resp))
                }
                Err(err) => Err(err),
            }
        }
        None => {
            probe_managed_credential(
                state,
                adapter,
                &oauth_key,
                input.api_base,
                region,
                input.credential,
                &outbound,
            )
            .await
        }
    };
    let latency_ms = i64::try_from(started.elapsed().as_millis()).unwrap_or(i64::MAX);
    let scope = if input.upstream_model.is_some() {
        "model"
    } else {
        "credential"
    };
    format_probe_result(outcome, latency_ms, scope, input.upstream_model)
}

/// 统一渠道测活入口（静态 key / 云身份 / OAuth 订阅均收口于此，返回一致的 JSON 形状）。
pub async fn probe_channel(
    state: &AppState,
    input: ChannelProbeInput<'_>,
) -> Result<Value, AppError> {
    if let Some(adapter) = registry::lookup(input.provider)
        && matches!(
            adapter.credential,
            CredentialKind::OAuth(_) | CredentialKind::CloudIdentity
        )
    {
        return Ok(probe_managed_channel(state, adapter, input).await);
    }
    if let Some(upstream_model) = input.upstream_model
        && let Some(matched) = probe_route(
            input.provider,
            input.settings,
            input.requested_model.unwrap_or(upstream_model),
            upstream_model,
        )
    {
        let outbound = okapi_providers::Outbound::from_settings(input.settings, input.proxy_url);
        let started = std::time::Instant::now();
        let outcome = probe_via_route(
            state,
            &matched,
            input.api_base,
            upstream_model,
            input.credential,
            &outbound,
        )
        .await;
        let latency_ms = i64::try_from(started.elapsed().as_millis()).unwrap_or(i64::MAX);
        return Ok(format_probe_result(
            outcome,
            latency_ms,
            "model",
            input.requested_model,
        ));
    }

    let (auth_header, auth_value) = credential_header(input.provider, input.credential.to_owned());
    let (method, url, body) = probe_request(
        input.provider,
        input.api_base,
        input.upstream_model,
        input.api_version,
    )?;
    let content_type = (!body.is_empty()).then(|| "application/json".to_owned());
    let outbound = okapi_providers::Outbound::from_settings(input.settings, input.proxy_url);

    let started = std::time::Instant::now();
    let outcome = state
        .upstreams
        .pass
        .probe(PassRequest {
            method,
            url,
            auth_header,
            auth_value,
            content_type,
            body,
            proxy_url: outbound.proxy_url,
            extra_headers: with_protocol_headers(input.provider, outbound.extra_headers),
        })
        .await;
    let latency_ms = i64::try_from(started.elapsed().as_millis()).unwrap_or(i64::MAX);
    let at = chrono::Utc::now().to_rfc3339();
    let scope = if input.requested_model.is_some() {
        "model"
    } else {
        "credential"
    };
    let result = match outcome {
        Ok(PassResponse::Ok { status, stream, .. }) => {
            match probe_body_problem(input.provider, stream).await {
                None => json!({"ok": true, "http_status": status, "latency_ms": latency_ms,
                               "at": at, "scope": scope, "model": input.requested_model}),
                Some((code, head)) => json!({"ok": false, "error_code": code,
                                             "latency_ms": latency_ms, "at": at, "scope": scope,
                                             "model": input.requested_model, "upstream_body": head}),
            }
        }
        Ok(PassResponse::ErrStatus { status, body }) => {
            let detail: String = String::from_utf8_lossy(&body).chars().take(300).collect();
            json!({"ok": false, "http_status": status, "latency_ms": latency_ms, "at": at,
                   "scope": scope, "model": input.requested_model, "upstream_body": detail})
        }
        Err(err) => json!({"ok": false, "error_code": err.error_code(), "latency_ms": latency_ms,
                           "at": at, "scope": scope, "model": input.requested_model}),
    };
    Ok(result)
}

/// 统一上游模型发现入口：按注册表能力分派到云控制面、订阅目录或标准 `/models` 端点。
pub async fn discover_models(
    state: &AppState,
    input: DiscoverInput<'_>,
) -> Result<Vec<String>, AppError> {
    let outbound = okapi_providers::Outbound::from_settings(input.settings, input.proxy_url);
    if let Some(adapter) = registry::lookup(input.provider)
        && matches!(
            adapter.credential,
            CredentialKind::OAuth(_) | CredentialKind::CloudIdentity
        )
    {
        let mut models = match adapter.kind {
            AdapterKind::Bedrock => {
                if okapi_providers::aws_sigv4::AwsCredentials::parse(input.credential).is_none() {
                    return Err(AppError::bad_request().with_param("fetch_models_requires_sigv4"));
                }
                let region = input
                    .settings
                    .get("aws_region")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty());
                state
                    .upstreams
                    .bedrock
                    .list_foundation_models(input.api_base, region, input.credential, &outbound)
                    .await
                    .map_err(upstream_error)?
            }
            AdapterKind::CodexOAuth => {
                let oauth_key = oauth_key_for(
                    input.channel_key_id,
                    input.provider,
                    input.settings,
                    outbound.proxy_url.as_deref(),
                );
                let cred =
                    super::oauth_cred::fresh_credential_for(state, &oauth_key, input.credential)
                        .await
                        .map_err(upstream_error)?;
                okapi_providers::oauth::codex::list_models(
                    &state.upstreams.http,
                    input.api_base,
                    &cred.access_token,
                    cred.account_id.as_deref(),
                    &outbound,
                )
                .await
                .map_err(upstream_error)?
            }
            // vertex / anthropic_max 没有稳定的公开列表接口
            _ => return Err(AppError::bad_request().with_param("fetch_models_unsupported")),
        };
        models.sort();
        models.dedup();
        return Ok(models);
    }

    let url = if registry::lookup(input.provider)
        .is_some_and(|adapter| adapter.kind == AdapterKind::Azure)
    {
        azure_deployments_url(input.api_base)
    } else {
        format!("{}/models", input.api_base)
    };
    let (auth_header, auth_value) = credential_header(input.provider, input.credential.to_owned());
    let outcome = state
        .upstreams
        .pass
        .probe(PassRequest {
            method: axum::http::Method::GET,
            url,
            auth_header,
            auth_value,
            content_type: None,
            body: Bytes::new(),
            proxy_url: outbound.proxy_url,
            extra_headers: with_protocol_headers(input.provider, outbound.extra_headers),
        })
        .await;
    let body = match outcome {
        Ok(PassResponse::Ok { stream, .. }) => {
            okapi_providers::limits::collect(stream, FETCH_MODELS_MAX_BYTES)
                .await
                .map_err(upstream_error)?
        }
        Ok(PassResponse::ErrStatus { status, .. }) => {
            return Err(
                AppError::new(StatusCode::BAD_GATEWAY, okapi_api::codes::UPSTREAM_ERROR)
                    .with_param(format!("status_{status}")),
            );
        }
        Err(err) => return Err(upstream_error(err)),
    };
    let parsed: Value = serde_json::from_slice(&body)
        .map_err(|_| AppError::bad_request().with_param("upstream_models_not_json"))?;
    Ok(parse_upstream_model_ids(&parsed))
}

/// 上游模型列表 → 去重排序的 id 列表。
/// openai/anthropic/azure 部署: `{data:[{id}]}`；gemini: `{models:[{name: "models/x"}]}`。
#[must_use]
pub fn parse_upstream_model_ids(parsed: &Value) -> Vec<String> {
    let mut models: Vec<String> = Vec::new();
    for item in parsed
        .get("data")
        .or_else(|| parsed.get("models"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if let Some(id) = item.get("id").and_then(Value::as_str) {
            models.push(id.to_owned());
        } else if let Some(name) = item.get("name").and_then(Value::as_str) {
            models.push(name.strip_prefix("models/").unwrap_or(name).to_owned());
        }
    }
    models.sort();
    models.dedup();
    models
}

#[cfg(test)]
mod probe_request_tests {
    use super::*;

    fn url(provider: &str, base: &str, model: Option<&str>) -> String {
        probe_request(provider, base, model, None).unwrap().1
    }

    /// 探测与真实请求同一条路：地址已含版本段，探测只在后面接各协议自己的路径。
    #[test]
    fn probes_follow_the_traffic_path_for_a_base_that_carries_the_version_segment() {
        let anthropic = "https://api.anthropic.com/v1";
        assert_eq!(
            url("anthropic", anthropic, Some("m")),
            "https://api.anthropic.com/v1/messages"
        );
        assert_eq!(
            url("anthropic", anthropic, None),
            "https://api.anthropic.com/v1/models"
        );
        let openai = "https://api.openai.com/v1";
        assert_eq!(
            url("openai", openai, Some("m")),
            "https://api.openai.com/v1/chat/completions"
        );
        assert_eq!(
            url("openai", openai, None),
            "https://api.openai.com/v1/models"
        );
    }

    #[test]
    fn anthropic_probes_carry_the_version_header_unless_the_operator_set_one() {
        let version = okapi_providers::anthropic::ANTHROPIC_VERSION;
        let added = with_protocol_headers("anthropic", vec![("x-extra".into(), "1".into())]);
        assert!(added.contains(&("anthropic-version".to_owned(), version.to_owned())));
        let own = with_protocol_headers(
            "anthropic",
            vec![("Anthropic-Version".into(), "2099-01-01".into())],
        );
        assert_eq!(own.len(), 1, "站长配的同名头不重复添加：{own:?}");
        for provider in ["openai", "gemini", "azure", "custom_pass"] {
            assert!(
                with_protocol_headers(provider, Vec::new()).is_empty(),
                "{provider}"
            );
        }
    }

    #[tokio::test]
    async fn a_probe_body_must_be_json_unless_the_channel_is_a_passthrough() {
        let stream = |text: &'static str| {
            futures::stream::iter(vec![Ok::<_, okapi_providers::UpstreamError>(
                bytes::Bytes::from_static(text.as_bytes()),
            )])
        };
        assert!(
            probe_body_problem("anthropic", stream(r#"{"data":[]}"#))
                .await
                .is_none()
        );
        let (code, head) =
            probe_body_problem("anthropic", stream("<!doctype html>\n<html lang=\"en\">"))
                .await
                .unwrap();
        assert_eq!(code, "upstream_not_json");
        assert!(head.starts_with("<!doctype html>"), "{head}");
        assert!(!head.contains('\n'), "控制字符不进结果：{head:?}");
        assert!(
            probe_body_problem("custom_pass", stream("<html>"))
                .await
                .is_none()
        );
    }
}

#[cfg(test)]
mod credential_header_tests {
    use super::credential_header;

    #[test]
    fn the_credential_goes_out_in_the_header_the_gateway_uses_for_real_requests() {
        let key = || "k-1".to_owned();
        assert_eq!(
            credential_header("anthropic", key()),
            ("x-api-key".into(), "k-1".into())
        );
        assert_eq!(
            credential_header("gemini", key()),
            ("x-goog-api-key".into(), "k-1".into())
        );
        assert_eq!(
            credential_header("azure", key()),
            ("api-key".into(), "k-1".into())
        );
        for provider in ["openai", "openai_compat"] {
            assert_eq!(
                credential_header(provider, key()),
                ("authorization".into(), "Bearer k-1".into()),
                "{provider}"
            );
        }
    }

    #[test]
    fn probeable_providers_match_static_key_registrations() {
        let static_keys: Vec<&str> = okapi_providers::registry::BUILT_INS
            .iter()
            .filter(|adapter| adapter.is_static_key())
            .map(|adapter| adapter.id)
            .collect();
        assert_eq!(static_keys, super::PROBEABLE_PROVIDERS);
    }

    #[test]
    fn inference_probe_payload_follows_registered_dialect_and_native_responses() {
        use okapi_providers::inference::Surface;
        use okapi_providers::registry::lookup;

        let (surface, body) = super::inference_probe_payload(lookup("codex").unwrap(), "gpt-5");
        assert!(matches!(surface, Surface::Responses { compact: false }));
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&body).unwrap()["model"],
            "gpt-5"
        );

        let (surface, _) =
            super::inference_probe_payload(lookup("anthropic_max").unwrap(), "claude-sonnet-4-5");
        assert!(matches!(surface, Surface::Messages));

        let (surface, _) =
            super::inference_probe_payload(lookup("bedrock").unwrap(), "us.anthropic.claude-v1");
        assert!(matches!(surface, Surface::Messages));

        let (surface, _) =
            super::inference_probe_payload(lookup("vertex").unwrap(), "claude-sonnet-4-5@20250929");
        assert!(matches!(surface, Surface::Messages));

        let (surface, _) =
            super::inference_probe_payload(lookup("vertex").unwrap(), "gemini-2.5-flash");
        assert!(matches!(surface, Surface::Generate));
    }

    #[test]
    fn parse_upstream_model_ids_normalizes_openai_and_gemini_shapes() {
        let openai =
            serde_json::json!({"data": [{"id": "gpt-4o"}, {"id": "gpt-4o"}, {"id": "a-model"}]});
        assert_eq!(
            super::parse_upstream_model_ids(&openai),
            vec!["a-model", "gpt-4o"]
        );
        let gemini = serde_json::json!({"models": [{"name": "models/gemini-2.5-pro"}, {"name": "gemini-2.5-flash"}]});
        assert_eq!(
            super::parse_upstream_model_ids(&gemini),
            vec!["gemini-2.5-flash", "gemini-2.5-pro"]
        );
    }
}
