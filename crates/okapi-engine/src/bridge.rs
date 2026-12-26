//! Control-plane to data-plane bridge trait and optional remote HTTP implementation.
//!
//! - 单机 / `okapi all` 与缺省部署：由 `okapi-gateway` 注册进程内 `GatewayDataPlane`；
//! - 独立 `okapi console`（配置 `OKAPI_GATEWAY_INTERNAL_URL`）：使用 [`HttpDataPlaneBridge`]
//!   经内网流式 HTTP 中继 `/v1/chat/completions` 与 `/v1/responses`，跳过本地 tokenizer 预热，
//!   使控制面与数据面可独立扩缩容与滚动升级。

use crate::channel_test;
use crate::ingress::Ingress;
use crate::state::AppState;
use axum::body::{Body, Bytes};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use okapi_api::codes;
use okapi_domain::{GroupCode, ModelCode};
use okapi_kernel::error::AppError;
use okapi_providers::model_parameters::{self, ParameterProfile};
use okapi_providers::reasoning::ReasoningDirective;
use std::sync::Arc;
use std::time::Duration;

/// Data-plane entrypoints invoked by control-plane relay endpoints.
///
/// 实现方在构造期自行捕获所需上下文（例如进程内 `GatewayDataPlane` 持有不含 `data_plane` 的 `AppState`
/// 避免 `Arc` 循环引用；远程 [`HttpDataPlaneBridge`] 持有 `base_url`、`client` 与可选签名密钥），
/// 不再要求调用方在每次调用时反向回传全量 `AppState`。
///
/// # 替换契约（LSP）
/// - 当任务局部 [`crate::channel_test::current`] 激活时，进程内实现直接读取该 pin；
///   远程实现必须将其 HMAC 签名后写入内部头，未配置签名密钥时 fail-closed 返回 `503`（`channel_pin_secret_required`）。
/// - 远程实现仅转发白名单请求头（见 `FORWARD_REQ_HEADERS`）。
#[async_trait::async_trait]
pub trait DataPlaneBridge: Send + Sync {
    async fn chat_completions(&self, headers: HeaderMap, body: Bytes) -> Response;

    async fn responses(&self, headers: HeaderMap, body: Bytes) -> Response;

    async fn messages(&self, headers: HeaderMap, body: Bytes) -> Response;

    async fn images_generations(&self, headers: HeaderMap, body: Bytes) -> Response;

    async fn images_edits(&self, headers: HeaderMap, body: Bytes) -> Response;

    async fn playground_parameters(
        &self,
        headers: &HeaderMap,
        model: &str,
    ) -> Result<ParameterProfile, AppError>;
}

/// 模型解析（查模型目录快照；`gateway` 与 `console` 的 `playground_parameters` 共用）。
pub async fn resolve_model(
    state: &AppState,
    name: &str,
) -> Result<Option<okapi_store::channels::ResolvedModel>, AppError> {
    crate::candidates::resolve_model(state, name).await
}

/// 模型解析 + 修饰符（§4.4 / §11.25）：全名（含别名）直命中优先，未命中再按修饰符语法剥基名重试。
pub async fn resolve_with_directive(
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
    let has_modifier_sep = requested.contains('@');
    if !has_modifier_sep && let Some(meta) = resolve_model(state, requested).await? {
        return Ok(Some((meta.clone(), None, None)));
    }
    if let Some(m) = okapi_providers::modifiers::split_model_modifiers(requested)
        && let Some(meta) = resolve_model(state, m.base()).await?
    {
        let variant = m.canonical_name();
        let variant = variant
            .split_once('@')
            .map_or(variant.clone(), |(_, rest)| {
                format!("{}@{rest}", meta.canonical)
            });
        return Ok(Some((meta.clone(), m.reasoning(), Some(variant))));
    }
    Ok(None)
}

/// 只读 Playground 参数契约计算：与真实请求同口径（身份 / 规范模型 / 分组 / 池链 / 负毛利熔断），
/// 无预扣、无限流计数、无上游调用；进程内与远程 HTTP 桥接共用。
pub async fn playground_parameters(
    state: &AppState,
    headers: &HeaderMap,
    model: &str,
) -> Result<ParameterProfile, AppError> {
    let key = okapi_kernel::auth::authenticate(state, headers).await?;
    let Some((meta, _, _)) = resolve_with_directive(state, model).await? else {
        return Err(AppError::new(StatusCode::NOT_FOUND, codes::MODEL_NOT_FOUND));
    };
    if !key.allows_model(&meta.canonical) {
        return Err(AppError::new(
            StatusCode::FORBIDDEN,
            codes::MODEL_NOT_ALLOWED,
        ));
    }
    let book = state.pricebook.load();
    if !book.has_model(&ModelCode::from(meta.canonical.as_str()))
        || !book.has_group(&GroupCode::from(key.group_code.as_str()))
    {
        return Err(AppError::new(StatusCode::NOT_FOUND, codes::MODEL_NOT_FOUND));
    }
    // 与正式请求同源：路由拓扑快照（冷却按此刻过滤）
    let mut candidates = std::sync::Arc::unwrap_or_clone(
        crate::candidates::model_candidates(state, &meta.canonical, &key.pool_chain(), false)
            .await?,
    );
    candidates.retain(|c| Ingress::OpenAi.accepts(c, &meta.canonical));
    state
        .retain_margin_ok(&key.group_code, &mut candidates)
        .await;
    let mut common: Option<ParameterProfile> = None;
    for c in &candidates {
        let upstream = c.upstream_model(&meta.canonical);
        let dialect = crate::dialect::upstream_dialect(&c.provider, upstream.as_ref());
        let mut p = model_parameters::profile(dialect, upstream.as_ref(), c.api_base.as_deref());
        let controlled = |field: &str| {
            c.strip_request_fields.iter().any(|f| f == field)
                || c.inject_request_fields.contains_key(field)
        };
        if controlled("temperature")
            || c.capabilities
                .get("temperature")
                .and_then(serde_json::Value::as_bool)
                == Some(false)
        {
            p.temperature_max = None;
        }
        if controlled("top_p") {
            p.top_p = false;
        }
        if controlled("reasoning_effort")
            || controlled("reasoning")
            || controlled("thinking")
            || controlled("output_config")
            || controlled("generationConfig")
            || c.capabilities
                .get("reasoning")
                .and_then(serde_json::Value::as_bool)
                == Some(false)
        {
            p.efforts.clear();
            p.budget_min = None;
            p.budget_max = None;
        }
        match &mut common {
            Some(profile) => profile.intersect(&p),
            None => common = Some(p),
        }
    }
    common
        .ok_or_else(|| AppError::new(StatusCode::SERVICE_UNAVAILABLE, codes::NO_AVAILABLE_CHANNEL))
}

/// 独立 `console` 角色使用的流式 HTTP 数据面桥接器：将中继请求转发至内网 `gateway` 服务。
#[derive(Clone)]
pub struct HttpDataPlaneBridge {
    base_url: Arc<str>,
    client: reqwest::Client,
    signing_secret: Option<Arc<str>>,
    /// 供只读 `playground_parameters` 复用的去桥接态快照（`data_plane = None`，避免 `Arc` 循环引用）。
    parameters_state: Option<AppState>,
}

const FORWARD_REQ_HEADERS: &[&str] = &[
    "authorization",
    "x-api-key",
    "x-goog-api-key",
    "cookie",
    "content-type",
    "accept",
    "user-agent",
    "anthropic-version",
    "anthropic-beta",
    "openai-beta",
    "traceparent",
    "session-id",
    "session_id",
    "x-session-id",
    "x-forwarded-for",
    "x-real-ip",
    "cf-connecting-ip",
    "true-client-ip",
    "x-okapi-edge-key",
];

const FORWARD_RESP_HEADERS: &[&str] = &[
    "content-type",
    "cache-control",
    "x-accel-buffering",
    "x-okapi-request-id",
    "traceparent",
    "retry-after",
];

impl HttpDataPlaneBridge {
    pub fn new(base_url: &str) -> anyhow::Result<Self> {
        let trimmed = base_url.trim().trim_end_matches('/');
        let parsed = reqwest::Url::parse(trimmed)
            .map_err(|err| anyhow::anyhow!("invalid gateway_internal_url: {err}"))?;
        anyhow::ensure!(
            matches!(parsed.scheme(), "http" | "https") && parsed.host_str().is_some(),
            "gateway_internal_url must be an http/https URL with a host"
        );
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(300))
            .pool_max_idle_per_host(32)
            .build()
            .map_err(|err| anyhow::anyhow!("http data-plane bridge client: {err}"))?;
        Ok(Self {
            base_url: Arc::from(trimmed),
            client,
            signing_secret: None,
            parameters_state: None,
        })
    }

    /// 显式注入跨进程 `ChannelPin` 签名密钥（不绑定 `AppState`）。
    #[must_use]
    pub fn with_signing_secret(mut self, secret: impl Into<Arc<str>>) -> Self {
        let secret = secret.into();
        if !secret.trim().is_empty() {
            self.signing_secret = Some(secret);
        }
        self
    }

    /// 绑定独立 `console` 的运行时快照（提取签名密钥并供 `playground_parameters` 复用，清除 `data_plane` 防环）。
    #[must_use]
    pub fn with_runtime(mut self, state: &AppState) -> Self {
        self.signing_secret = channel_test::signing_secret(state).map(Arc::from);
        let mut detached = state.clone();
        detached.data_plane = None;
        self.parameters_state = Some(detached);
        self
    }

    async fn relay_post(&self, path: &str, headers: &HeaderMap, body: Bytes) -> Response {
        let url = format!("{}{path}", self.base_url);
        let mut req = self.client.post(&url);
        let mut has_content_type = false;
        for &name in FORWARD_REQ_HEADERS {
            for val in headers.get_all(name) {
                if name == "content-type" {
                    has_content_type = true;
                }
                req = req.header(name, val.clone());
            }
        }
        if !has_content_type {
            req = req.header(header::CONTENT_TYPE, "application/json");
        }
        if let Some(pin) = channel_test::current() {
            let Some(secret) = self.signing_secret.as_deref() else {
                return AppError::new(StatusCode::SERVICE_UNAVAILABLE, codes::OVERLOADED)
                    .with_param("channel_pin_secret_required")
                    .into_response_with(None);
            };
            let signed = channel_test::encode_signed_header(&pin, secret);
            req = req.header(channel_test::INTERNAL_PIN_HEADER, signed);
        }
        let upstream = match req.body(body).send().await {
            Ok(resp) => resp,
            Err(error) => {
                tracing::warn!(%error, url, "remote data-plane bridge request failed");
                return AppError::new(StatusCode::SERVICE_UNAVAILABLE, codes::OVERLOADED)
                    .with_param("data_plane_unreachable")
                    .into_response_with(None);
            }
        };
        let status = upstream.status();
        let mut out_headers = HeaderMap::new();
        for &name in FORWARD_RESP_HEADERS {
            if let Some(val) = upstream.headers().get(name)
                && let Ok(hname) = HeaderName::from_bytes(name.as_bytes())
                && let Ok(hval) = HeaderValue::from_bytes(val.as_bytes())
            {
                out_headers.insert(hname, hval);
            }
        }
        let body = Body::from_stream(upstream.bytes_stream());
        let mut resp = (status, body).into_response();
        resp.headers_mut().extend(out_headers);
        resp
    }
}

#[async_trait::async_trait]
impl DataPlaneBridge for HttpDataPlaneBridge {
    async fn chat_completions(&self, headers: HeaderMap, body: Bytes) -> Response {
        self.relay_post("/v1/chat/completions", &headers, body)
            .await
    }

    async fn responses(&self, headers: HeaderMap, body: Bytes) -> Response {
        self.relay_post("/v1/responses", &headers, body).await
    }

    async fn messages(&self, headers: HeaderMap, body: Bytes) -> Response {
        self.relay_post("/v1/messages", &headers, body).await
    }

    async fn images_generations(&self, headers: HeaderMap, body: Bytes) -> Response {
        self.relay_post("/v1/images/generations", &headers, body)
            .await
    }

    async fn images_edits(&self, headers: HeaderMap, body: Bytes) -> Response {
        self.relay_post("/v1/images/edits", &headers, body).await
    }

    async fn playground_parameters(
        &self,
        headers: &HeaderMap,
        model: &str,
    ) -> Result<ParameterProfile, AppError> {
        let state = self.parameters_state.as_ref().ok_or_else(|| {
            AppError::new(StatusCode::SERVICE_UNAVAILABLE, codes::OVERLOADED)
                .with_param("data_plane_unavailable")
        })?;
        playground_parameters(state, headers, model).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn with_runtime_detaches_data_plane_to_avoid_arc_cycles() {
        let state = crate::state::tests::test_app_state();
        let bridge = HttpDataPlaneBridge::new("http://127.0.0.1:18080")
            .expect("valid bridge url")
            .with_runtime(&state);
        assert!(
            bridge
                .parameters_state
                .as_ref()
                .is_some_and(|s| s.data_plane.is_none())
        );
        let bridge_arc: Arc<dyn DataPlaneBridge> = Arc::new(bridge);
        let weak = Arc::downgrade(&bridge_arc);
        let attached = state.with_data_plane(bridge_arc);
        drop(attached);
        assert!(weak.upgrade().is_none(), "bridge must not leak via cycle");
    }

    #[tokio::test]
    async fn http_bridge_fails_closed_without_pin_secret_or_runtime_state() {
        let bridge = HttpDataPlaneBridge::new("http://127.0.0.1:1").expect("valid bridge url");
        let err = bridge
            .playground_parameters(&HeaderMap::new(), "gpt-5")
            .await
            .expect_err("missing runtime state must return 503");
        assert_eq!(err.status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(err.param.as_deref(), Some("data_plane_unavailable"));

        let pin = channel_test::ChannelPin {
            channel_id: 1,
            key_id: None,
            pools: vec!["default".to_owned()],
        };
        let resp =
            channel_test::scope(pin, bridge.chat_completions(HeaderMap::new(), Bytes::new())).await;
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    }
}
