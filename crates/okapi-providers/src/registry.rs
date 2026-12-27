//! Compiled adapter registrations. Protocol, credential and transport are separate axes.
//! The registry contains no storage handles, secrets or normalized request bodies.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AdapterKind {
    OpenAi,
    OpenAiCompatible,
    Azure,
    Anthropic,
    Gemini,
    Bedrock,
    Vertex,
    AnthropicOAuth,
    CodexOAuth,
    CustomPass,
}

/// 订阅渠道怎么把客户端的身份头（[`crate::profiles::is_client_header`] 白名单）转给上游。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClientIdentity {
    /// 不转。
    None,
    /// 白名单里的都转：真机经网关出去时上游看到的就是它自己（Claude 订阅；模拟时由 profile 重写）。
    Forward,
    /// 只转 Codex 自己的头（见 [`crate::oauth::codex::client_identity`]）：Claude Code / OpenAI SDK
    /// 这些客户端的身份头送到 ChatGPT 就是在说「这不是 Codex」。
    Codex,
}

impl ClientIdentity {
    /// 这次出站要带上的客户端头。
    #[must_use]
    pub fn select(self, client: &[(String, String)]) -> Vec<(String, String)> {
        match self {
            Self::None => Vec::new(),
            Self::Forward => client.to_vec(),
            Self::Codex => crate::oauth::codex::client_identity(client),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OAuthKind {
    Anthropic,
    Codex,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CredentialKind {
    StaticKey,
    OAuth(OAuthKind),
    CloudIdentity,
    PassThrough,
}

impl CredentialKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::StaticKey => "static_key",
            Self::OAuth(_) => "oauth",
            Self::CloudIdentity => "cloud_identity",
            Self::PassThrough => "pass_through",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dialect {
    OpenAi,
    Anthropic,
    Gemini,
    Opaque,
}

impl Dialect {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::OpenAi => "openai",
            Self::Anthropic => "anthropic",
            Self::Gemini => "gemini",
            Self::Opaque => "opaque",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApiFormat {
    ChatCompletions,
    Messages,
    Responses,
    ResponsesCompact,
    Gemini,
}

impl ApiFormat {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ChatCompletions => "chat_completions",
            Self::Messages => "messages",
            Self::Responses => "responses",
            Self::ResponsesCompact => "responses_compact",
            Self::Gemini => "gemini",
        }
    }

    #[must_use]
    pub const fn dialect(self) -> Dialect {
        match self {
            Self::ChatCompletions | Self::Responses | Self::ResponsesCompact => Dialect::OpenAi,
            Self::Messages => Dialect::Anthropic,
            Self::Gemini => Dialect::Gemini,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WireTransport {
    Http,
    ResponsesWebSocket,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RequestExtensionKind {
    ClaudeCode,
    /// Codex 渠道只接官方客户端（`extensions.codex_client`）。
    CodexClient,
}

impl RequestExtensionKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ClaudeCode => "claude_code",
            Self::CodexClient => "codex_client",
        }
    }
}

/// Non-chat gateway surfaces. A registration lists the ones the gateway has wired for the
/// adapter; whether a given model works there is still up to the channel's model list.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MediaSurface {
    /// `/v1/embeddings` and `/v1/rerank` (one OpenAI-shaped JSON relay).
    Embeddings,
    /// `/v1/audio/speech`, `/v1/audio/transcriptions`, `/v1/audio/translations`.
    Audio,
    /// `/v1/images/generations` and `/v1/images/edits`, streamed and as async tasks too.
    Images,
    /// `/v1/videos`.
    Videos,
    /// `/v1/realtime` (WebSocket).
    Realtime,
    /// Native image batches (Gemini Batch API, Vertex batch prediction).
    ImageBatches,
}

pub use okapi_domain::provider_contract::NativeResponses;

#[derive(Clone, Copy, Debug, serde::Serialize, PartialEq, Eq)]
pub struct NativeResponsesDescriptor {
    pub mode: &'static str,
    pub default: bool,
}

impl From<NativeResponses> for NativeResponsesDescriptor {
    fn from(value: NativeResponses) -> Self {
        match value {
            NativeResponses::Unsupported => Self {
                mode: "unsupported",
                default: false,
            },
            NativeResponses::Optional { default } => Self {
                mode: "optional",
                default,
            },
            NativeResponses::Required => Self {
                mode: "required",
                default: true,
            },
        }
    }
}

/// Public provider catalog row returned by `/admin/channels/providers`.
/// Carries no credentials or channel runtime data.
#[derive(Clone, Debug, serde::Serialize, PartialEq, Eq)]
pub struct ProviderPublicMetadata {
    pub id: &'static str,
    pub default_base: Option<&'static str>,
    pub account: crate::account::Capabilities,
    pub auth_mode: &'static str,
    pub native_responses: NativeResponsesDescriptor,
    pub extensions: Vec<&'static str>,
    pub needs_version_segment: bool,
    pub supports_balance: bool,
    pub api_base_placeholder: &'static str,
}

#[derive(Clone, Copy, Debug)]
pub struct ProviderDescriptor {
    pub id: &'static str,
    pub kind: AdapterKind,
    pub inference: Option<crate::inference::Factory>,
    pub dialect_for_model: fn(&str) -> Dialect,
    pub endpoint_for: fn(ApiFormat, bool) -> &'static str,
    pub validate_api_base: fn(Option<&str>) -> bool,
    pub credential: CredentialKind,
    pub default_base: Option<&'static str>,
    pub api_base_placeholder: &'static str,
    pub needs_version_segment: bool,
    /// Whether this adapter exposes a queryable upstream account balance endpoint.
    pub supports_balance: bool,
    pub native_responses: NativeResponses,
    pub ingress: &'static [ApiFormat],
    pub transports: &'static [WireTransport],
    /// Media surfaces the gateway may route to this adapter; anything unlisted is never a
    /// candidate there, so a new adapter starts with none rather than inheriting OpenAI's.
    pub media: &'static [MediaSurface],
    /// Compiled extension support, independent of credential kind and transport.
    pub extensions: &'static [RequestExtensionKind],
    pub forward_client_identity: ClientIdentity,
    /// Optional segregated account behaviors, independent of ingress protocol.
    pub account: crate::account::AccountExtensions,
}

impl ProviderDescriptor {
    #[must_use]
    pub fn account_capabilities(&self) -> crate::account::Capabilities {
        self.account.capabilities()
    }

    #[must_use]
    pub fn dialect(&self, model: &str) -> Dialect {
        (self.dialect_for_model)(model)
    }

    #[must_use]
    pub fn endpoint(&self, format: ApiFormat, stream: bool) -> &'static str {
        (self.endpoint_for)(format, stream)
    }

    #[must_use]
    pub fn api_base_valid(&self, raw: Option<&str>) -> bool {
        let trimmed = raw.map(str::trim).filter(|b| !b.is_empty());
        (self.validate_api_base)(trimmed)
    }

    /// 该适配器是否强制要求显式 `api_base`（无缺省官方端点）。
    #[must_use]
    pub fn requires_api_base(&self) -> bool {
        !self.api_base_valid(None)
    }

    #[must_use]
    pub const fn is_oauth(&self) -> bool {
        matches!(self.credential, CredentialKind::OAuth(_))
    }

    /// Default for a new channel's `trust_upstream_usage`. The local recount exists to catch a
    /// resold relay under-reporting; a subscription account only works against the vendor's own
    /// backend, whose usage is the authority, and a recount there only adds the local estimate's
    /// error (and counts cache reads against a larger, made-up prompt).
    #[must_use]
    pub const fn trusts_reported_usage(&self) -> bool {
        self.is_oauth()
    }

    #[must_use]
    pub const fn is_static_key(&self) -> bool {
        matches!(self.credential, CredentialKind::StaticKey)
    }

    #[must_use]
    pub const fn is_cloud_managed(&self) -> bool {
        matches!(self.credential, CredentialKind::CloudIdentity)
    }

    #[must_use]
    pub fn supports_extension(&self, ext: RequestExtensionKind) -> bool {
        self.extensions.contains(&ext)
    }

    #[must_use]
    pub fn public_metadata(&self) -> ProviderPublicMetadata {
        ProviderPublicMetadata {
            id: self.id,
            default_base: self.default_base,
            account: self.account_capabilities(),
            auth_mode: self.credential.as_str(),
            native_responses: self.native_responses.into(),
            extensions: self.extensions.iter().map(|ext| ext.as_str()).collect(),
            needs_version_segment: self.needs_version_segment,
            supports_balance: self.supports_balance,
            api_base_placeholder: self.api_base_placeholder,
        }
    }

    #[must_use]
    pub fn accepts(&self, format: ApiFormat, model: &str, native: bool) -> bool {
        self.ingress.contains(&format)
            && !(format == ApiFormat::Messages && self.dialect(model) == Dialect::Gemini)
            && (format != ApiFormat::ResponsesCompact
                || self.native_responses.enabled(Some(native)))
    }

    #[must_use]
    pub fn supports_transport(&self, transport: WireTransport) -> bool {
        self.transports.contains(&transport)
    }

    #[must_use]
    pub fn serves(&self, surface: MediaSurface) -> bool {
        self.media.contains(&surface)
    }

    /// 内置适配器默认的单凭证鉴权头（与真实出站客户端保持一致）。
    /// Bedrock / Vertex 需动态签名或换取云令牌，`custom_pass` 透传调用方或路由鉴权，均返回 `None`。
    #[must_use]
    pub fn auth_header(&self, credential: &str) -> Option<(&'static str, String)> {
        match self.kind {
            AdapterKind::OpenAi
            | AdapterKind::OpenAiCompatible
            | AdapterKind::CodexOAuth
            | AdapterKind::AnthropicOAuth => {
                Some(("authorization", format!("Bearer {credential}")))
            }
            AdapterKind::Azure => Some(("api-key", credential.to_owned())),
            AdapterKind::Anthropic => Some(("x-api-key", credential.to_owned())),
            AdapterKind::Gemini => Some(("x-goog-api-key", credential.to_owned())),
            AdapterKind::Bedrock | AdapterKind::Vertex | AdapterKind::CustomPass => None,
        }
    }

    /// 内置适配器在指定目标格式下必须附带的固定协议头（未由渠道显式覆写时）。
    #[must_use]
    pub const fn protocol_headers(
        &self,
        target_format: ApiFormat,
    ) -> &'static [(&'static str, &'static str)] {
        match (self.kind, target_format) {
            (AdapterKind::Anthropic | AdapterKind::AnthropicOAuth, _)
            | (
                AdapterKind::Bedrock | AdapterKind::Vertex | AdapterKind::CustomPass,
                ApiFormat::Messages,
            ) => &[("anthropic-version", crate::anthropic::ANTHROPIC_VERSION)],
            _ => &[],
        }
    }

    /// 探测补全时本适配器对应的原生上游格式；`None` 表示任意路径透传（无通用补全探测形状）。
    #[must_use]
    pub const fn probe_format(&self) -> Option<ApiFormat> {
        match self.kind {
            AdapterKind::CustomPass => None,
            AdapterKind::Anthropic | AdapterKind::AnthropicOAuth => Some(ApiFormat::Messages),
            AdapterKind::Gemini => Some(ApiFormat::Gemini),
            _ => Some(ApiFormat::ChatCompletions),
        }
    }

    /// 探测响应体是否必须为 JSON（`custom_pass` 允许透传任意内容类型）。
    #[must_use]
    pub const fn expects_json_probe(&self) -> bool {
        !matches!(self.kind, AdapterKind::CustomPass)
    }

    /// 凭证探测 / 模型发现用的列表端点 URL。
    #[must_use]
    pub fn models_list_url(&self, base: &str, azure_deployments_api_version: &str) -> String {
        match self.kind {
            AdapterKind::CustomPass => base.to_owned(),
            AdapterKind::Azure => format!(
                "{}/openai/deployments?api-version={azure_deployments_api_version}",
                crate::azure::normalize_endpoint(base)
            ),
            _ => format!("{base}/models"),
        }
    }

    /// 按内置适配器规则拼装上游请求 URL（渠道探测与 Dry-Run 预览共用，避免与真实客户端漂移）。
    #[must_use]
    pub fn builtin_url(
        &self,
        base: &str,
        target_format: ApiFormat,
        upstream_model: &str,
        stream: bool,
        api_version: Option<&str>,
    ) -> String {
        let base = base.trim().trim_end_matches('/');
        match self.kind {
            AdapterKind::OpenAi | AdapterKind::OpenAiCompatible | AdapterKind::CodexOAuth => {
                let suffix = match target_format {
                    ApiFormat::Responses => "/responses",
                    ApiFormat::ResponsesCompact => "/responses/compact",
                    _ => "/chat/completions",
                };
                format!("{base}{suffix}")
            }
            AdapterKind::Anthropic | AdapterKind::AnthropicOAuth => format!("{base}/messages"),
            AdapterKind::Gemini => crate::gemini::generate_url(base, upstream_model, stream),
            AdapterKind::Azure => {
                let ver = api_version
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(crate::azure::DEFAULT_API_VERSION);
                crate::azure::deployment_url(base, upstream_model, "/chat/completions", ver)
            }
            AdapterKind::Bedrock | AdapterKind::Vertex | AdapterKind::CustomPass => {
                let encoded_model = crate::gemini::path_segment(upstream_model);
                let path = self
                    .endpoint(target_format, stream)
                    .replace("{model}", &encoded_model);
                format!("{base}{path}")
            }
        }
    }
}

/// 官方 OpenAI 缺省 API 基址（唯一事实源，避免跨 crate 硬编码漂移）。
pub const DEFAULT_OPENAI_BASE: &str = "https://api.openai.com/v1";
/// 官方 Anthropic 缺省 API 基址（唯一事实源）。
pub const DEFAULT_ANTHROPIC_BASE: &str = "https://api.anthropic.com/v1";
/// 官方 Gemini 缺省 API 基址（唯一事实源）。
pub const DEFAULT_GEMINI_BASE: &str = "https://generativelanguage.googleapis.com/v1beta";

fn default_endpoint(format: ApiFormat, stream: bool) -> &'static str {
    match format {
        ApiFormat::ResponsesCompact => "/v1/responses/compact",
        ApiFormat::Responses => "/v1/responses",
        ApiFormat::Messages => "/v1/messages",
        ApiFormat::Gemini if stream => "/v1beta/models/{model}:streamGenerateContent",
        ApiFormat::Gemini => "/v1beta/models/{model}:generateContent",
        ApiFormat::ChatCompletions => "/v1/chat/completions",
    }
}

fn azure_endpoint(format: ApiFormat, stream: bool) -> &'static str {
    match format {
        ApiFormat::ChatCompletions => "/openai/deployments/{model}/chat/completions",
        other => default_endpoint(other, stream),
    }
}

fn bedrock_endpoint(format: ApiFormat, stream: bool) -> &'static str {
    match format {
        ApiFormat::Messages if stream => "/model/{model}/invoke-with-response-stream",
        ApiFormat::Messages => "/model/{model}/invoke",
        other => default_endpoint(other, stream),
    }
}

fn vertex_endpoint(format: ApiFormat, stream: bool) -> &'static str {
    match format {
        ApiFormat::Messages if stream => "/publishers/anthropic/models/{model}:streamRawPredict",
        ApiFormat::Messages => "/publishers/anthropic/models/{model}:rawPredict",
        ApiFormat::Gemini if stream => "/publishers/google/models/{model}:streamGenerateContent",
        ApiFormat::Gemini => "/publishers/google/models/{model}:generateContent",
        other => default_endpoint(other, stream),
    }
}

fn optional_api_base(_: Option<&str>) -> bool {
    true
}

fn required_api_base(base: Option<&str>) -> bool {
    base.is_some()
}

fn vertex_api_base(base: Option<&str>) -> bool {
    base.is_some_and(crate::vertex::api_base_ok)
}

fn openai_dialect(_: &str) -> Dialect {
    Dialect::OpenAi
}
fn anthropic_dialect(_: &str) -> Dialect {
    Dialect::Anthropic
}
fn gemini_dialect(_: &str) -> Dialect {
    Dialect::Gemini
}
fn vertex_dialect(model: &str) -> Dialect {
    if crate::vertex::is_anthropic_model(model) {
        Dialect::Anthropic
    } else {
        Dialect::Gemini
    }
}
fn opaque_dialect(_: &str) -> Dialect {
    Dialect::Opaque
}

const CHAT_FORMATS: &[ApiFormat] = &[
    ApiFormat::ChatCompletions,
    ApiFormat::Messages,
    ApiFormat::Responses,
    ApiFormat::ResponsesCompact,
    ApiFormat::Gemini,
];
const RESPONSES_FORMATS: &[ApiFormat] = &[ApiFormat::Responses, ApiFormat::ResponsesCompact];
const HTTP: &[WireTransport] = &[WireTransport::Http];
const HTTP_AND_WS: &[WireTransport] = &[WireTransport::Http, WireTransport::ResponsesWebSocket];
const OPENAI_MEDIA: &[MediaSurface] = &[
    MediaSurface::Embeddings,
    MediaSurface::Audio,
    MediaSurface::Images,
    MediaSurface::Videos,
    MediaSurface::Realtime,
];
// Azure's deployment URLs cover the JSON relay, audio and images. Sora's job API and the
// Realtime handshake URL are separate shapes that are not wired.
const AZURE_MEDIA: &[MediaSurface] = &[
    MediaSurface::Embeddings,
    MediaSurface::Audio,
    MediaSurface::Images,
];
const IMAGE_BATCHES: &[MediaSurface] = &[MediaSurface::ImageBatches];
// ChatGPT subscriptions draw through the Codex backend's own Images endpoint, the way the Codex
// CLI's image tool does (`oauth::codex::images`); no other media surface exists there.
const CODEX_MEDIA: &[MediaSurface] = &[MediaSurface::Images];

/// Adding an adapter starts with an explicit registration, rather than a fallback to OpenAI.
pub const BUILT_INS: &[ProviderDescriptor] = &[
    ProviderDescriptor {
        id: okapi_domain::provider_contract::OPENAI.id,
        kind: AdapterKind::OpenAi,
        inference: Some(crate::inference::openai),
        dialect_for_model: openai_dialect,
        endpoint_for: default_endpoint,
        validate_api_base: optional_api_base,
        credential: CredentialKind::StaticKey,
        default_base: Some(DEFAULT_OPENAI_BASE),
        api_base_placeholder: DEFAULT_OPENAI_BASE,
        needs_version_segment: false,
        supports_balance: true,
        native_responses: okapi_domain::provider_contract::OPENAI.native_responses,
        ingress: CHAT_FORMATS,
        transports: HTTP_AND_WS,
        media: OPENAI_MEDIA,
        extensions: &[],
        forward_client_identity: ClientIdentity::None,
        account: crate::account::AccountExtensions::NONE,
    },
    ProviderDescriptor {
        id: okapi_domain::provider_contract::OPENAI_COMPAT.id,
        kind: AdapterKind::OpenAiCompatible,
        inference: Some(crate::inference::openai),
        dialect_for_model: openai_dialect,
        endpoint_for: default_endpoint,
        validate_api_base: optional_api_base,
        credential: CredentialKind::StaticKey,
        default_base: Some(DEFAULT_OPENAI_BASE),
        api_base_placeholder: DEFAULT_OPENAI_BASE,
        needs_version_segment: false,
        supports_balance: true,
        native_responses: okapi_domain::provider_contract::OPENAI_COMPAT.native_responses,
        ingress: CHAT_FORMATS,
        // Preserve the existing WS ingress boundary; compatibility requires separate verification.
        transports: HTTP,
        media: OPENAI_MEDIA,
        extensions: &[],
        forward_client_identity: ClientIdentity::None,
        account: crate::account::AccountExtensions::NONE,
    },
    ProviderDescriptor {
        id: "azure",
        kind: AdapterKind::Azure,
        inference: Some(crate::inference::azure),
        dialect_for_model: openai_dialect,
        endpoint_for: azure_endpoint,
        validate_api_base: required_api_base,
        credential: CredentialKind::StaticKey,
        default_base: None,
        api_base_placeholder: "https://{resource}.openai.azure.com",
        needs_version_segment: false,
        supports_balance: false,
        native_responses: NativeResponses::Unsupported,
        ingress: CHAT_FORMATS,
        transports: HTTP,
        media: AZURE_MEDIA,
        extensions: &[],
        forward_client_identity: ClientIdentity::None,
        account: crate::account::AccountExtensions::NONE,
    },
    ProviderDescriptor {
        id: "anthropic",
        kind: AdapterKind::Anthropic,
        inference: Some(crate::inference::anthropic),
        dialect_for_model: anthropic_dialect,
        endpoint_for: default_endpoint,
        validate_api_base: optional_api_base,
        credential: CredentialKind::StaticKey,
        default_base: Some(DEFAULT_ANTHROPIC_BASE),
        api_base_placeholder: DEFAULT_ANTHROPIC_BASE,
        needs_version_segment: true,
        supports_balance: false,
        native_responses: NativeResponses::Unsupported,
        ingress: CHAT_FORMATS,
        transports: HTTP,
        media: &[],
        extensions: &[RequestExtensionKind::ClaudeCode],
        forward_client_identity: ClientIdentity::None,
        account: crate::account::AccountExtensions::NONE,
    },
    ProviderDescriptor {
        id: "gemini",
        kind: AdapterKind::Gemini,
        inference: Some(crate::inference::gemini),
        dialect_for_model: gemini_dialect,
        endpoint_for: default_endpoint,
        validate_api_base: optional_api_base,
        credential: CredentialKind::StaticKey,
        default_base: Some(DEFAULT_GEMINI_BASE),
        api_base_placeholder: DEFAULT_GEMINI_BASE,
        needs_version_segment: true,
        supports_balance: false,
        native_responses: NativeResponses::Unsupported,
        ingress: CHAT_FORMATS,
        transports: HTTP,
        media: IMAGE_BATCHES,
        extensions: &[],
        forward_client_identity: ClientIdentity::None,
        account: crate::account::AccountExtensions::NONE,
    },
    ProviderDescriptor {
        id: "bedrock",
        kind: AdapterKind::Bedrock,
        inference: Some(crate::inference::bedrock),
        dialect_for_model: anthropic_dialect,
        endpoint_for: bedrock_endpoint,
        validate_api_base: required_api_base,
        credential: CredentialKind::CloudIdentity,
        default_base: None,
        api_base_placeholder: "https://bedrock-runtime.us-east-1.amazonaws.com",
        needs_version_segment: false,
        supports_balance: false,
        native_responses: NativeResponses::Unsupported,
        ingress: CHAT_FORMATS,
        transports: HTTP,
        media: &[],
        extensions: &[],
        forward_client_identity: ClientIdentity::None,
        account: crate::account::AccountExtensions::NONE,
    },
    ProviderDescriptor {
        id: "vertex",
        kind: AdapterKind::Vertex,
        inference: Some(crate::inference::vertex),
        dialect_for_model: vertex_dialect,
        endpoint_for: vertex_endpoint,
        validate_api_base: vertex_api_base,
        credential: CredentialKind::CloudIdentity,
        default_base: None,
        api_base_placeholder: "https://us-central1-aiplatform.googleapis.com/v1/projects/{project}/locations/us-central1",
        needs_version_segment: false,
        supports_balance: false,
        native_responses: NativeResponses::Unsupported,
        ingress: CHAT_FORMATS,
        transports: HTTP,
        media: IMAGE_BATCHES,
        extensions: &[],
        forward_client_identity: ClientIdentity::None,
        account: crate::account::AccountExtensions::NONE,
    },
    ProviderDescriptor {
        id: "anthropic_max",
        kind: AdapterKind::AnthropicOAuth,
        inference: Some(crate::inference::claude),
        dialect_for_model: anthropic_dialect,
        endpoint_for: default_endpoint,
        validate_api_base: optional_api_base,
        credential: CredentialKind::OAuth(OAuthKind::Anthropic),
        default_base: Some(crate::oauth::anthropic_max::DEFAULT_API_BASE),
        api_base_placeholder: crate::oauth::anthropic_max::DEFAULT_API_BASE,
        needs_version_segment: false,
        supports_balance: false,
        native_responses: NativeResponses::Unsupported,
        ingress: CHAT_FORMATS,
        transports: HTTP,
        media: &[],
        extensions: &[RequestExtensionKind::ClaudeCode],
        forward_client_identity: ClientIdentity::Forward,
        account: crate::oauth::anthropic_max::account::EXTENSIONS,
    },
    ProviderDescriptor {
        id: okapi_domain::provider_contract::CODEX.id,
        kind: AdapterKind::CodexOAuth,
        inference: Some(crate::inference::codex),
        dialect_for_model: openai_dialect,
        endpoint_for: default_endpoint,
        validate_api_base: optional_api_base,
        credential: CredentialKind::OAuth(OAuthKind::Codex),
        default_base: Some(crate::oauth::codex::DEFAULT_API_BASE),
        api_base_placeholder: crate::oauth::codex::DEFAULT_API_BASE,
        needs_version_segment: false,
        supports_balance: false,
        native_responses: okapi_domain::provider_contract::CODEX.native_responses,
        ingress: RESPONSES_FORMATS,
        transports: HTTP_AND_WS,
        media: CODEX_MEDIA,
        extensions: &[RequestExtensionKind::CodexClient],
        forward_client_identity: ClientIdentity::Codex,
        account: crate::oauth::codex::account::EXTENSIONS,
    },
    ProviderDescriptor {
        id: "custom_pass",
        kind: AdapterKind::CustomPass,
        inference: None,
        dialect_for_model: opaque_dialect,
        endpoint_for: default_endpoint,
        validate_api_base: optional_api_base,
        credential: CredentialKind::PassThrough,
        default_base: None,
        api_base_placeholder: "https://upstream.example.com",
        needs_version_segment: false,
        supports_balance: false,
        native_responses: NativeResponses::Unsupported,
        ingress: &[],
        transports: HTTP,
        // Reached only through its own /pass route (path allow-list, per-call billing).
        media: &[],
        extensions: &[],
        forward_client_identity: ClientIdentity::None,
        account: crate::account::AccountExtensions::NONE,
    },
];

#[must_use]
pub fn lookup(id: &str) -> Option<&'static ProviderDescriptor> {
    let idx = match id {
        "openai" => 0,
        "openai_compat" => 1,
        "azure" => 2,
        "anthropic" => 3,
        "gemini" => 4,
        "bedrock" => 5,
        "vertex" => 6,
        "anthropic_max" => 7,
        "codex" => 8,
        "custom_pass" => 9,
        _ => return None,
    };
    let descriptor = &BUILT_INS[idx];
    debug_assert_eq!(descriptor.id, id);
    Some(descriptor)
}

/// 按谓词从 [`BUILT_INS`] 派生适配器 id 列表，避免各角色重复硬编码协议白名单。
#[must_use]
pub fn ids_where(predicate: impl Fn(&ProviderDescriptor) -> bool) -> Vec<&'static str> {
    BUILT_INS
        .iter()
        .filter(|registration| predicate(registration))
        .map(|registration| registration.id)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registrations_are_unique_and_unknown_ids_have_no_default() {
        let ids: std::collections::HashSet<_> = BUILT_INS.iter().map(|d| d.id).collect();
        assert_eq!(ids.len(), BUILT_INS.len());
        for registration in BUILT_INS {
            assert_eq!(lookup(registration.id).map(|d| d.id), Some(registration.id));
        }
        assert!(lookup("new-unimplemented-adapter").is_none());
    }

    #[test]
    fn storage_and_executable_protocol_defaults_share_one_contract() {
        for registration in BUILT_INS {
            assert_eq!(
                registration.native_responses,
                okapi_domain::provider_contract::native_responses_for(registration.id)
            );
            assert_eq!(
                registration.inference.is_some(),
                registration.id != "custom_pass"
            );
        }
    }

    #[test]
    fn account_capabilities_are_derived_from_optional_hooks() {
        #[derive(Debug)]
        struct QuotaOnly;
        impl crate::account::QuotaObserver for QuotaOnly {
            fn parse_quota(
                &self,
                _data: &serde_json::Value,
                _now: i64,
            ) -> Option<crate::account::quota::Snapshot> {
                None
            }

            fn quota<'a>(
                &'a self,
                _context: crate::account::QuotaContext<'a>,
            ) -> futures::future::BoxFuture<
                'a,
                Result<crate::account::quota::Snapshot, crate::UpstreamError>,
            > {
                Box::pin(async { Err(crate::UpstreamError::Channel("quota_unknown".into())) })
            }
        }
        let ordinary = lookup("openai").unwrap();
        assert_eq!(
            ordinary.account_capabilities(),
            crate::account::Capabilities::default()
        );
        let extended = ProviderDescriptor {
            account: crate::account::AccountExtensions {
                quota: Some(&QuotaOnly),
                ..crate::account::AccountExtensions::NONE
            },
            ..*ordinary
        };
        assert_eq!(extended.credential, CredentialKind::StaticKey);
        assert!(extended.account_capabilities().quota);
        assert!(!extended.account_capabilities().refresh);
        assert!(extended.account_capabilities().authorization.is_none());
    }

    #[test]
    fn subscription_credentials_do_not_expand_protocol_entitlements() {
        let codex = lookup("codex").unwrap();
        assert_eq!(codex.credential, CredentialKind::OAuth(OAuthKind::Codex));
        assert!(codex.accepts(ApiFormat::Responses, "x", false));
        assert!(codex.accepts(ApiFormat::ResponsesCompact, "x", false));
        assert!(!codex.accepts(ApiFormat::ChatCompletions, "x", true));
        assert!(!codex.accepts(ApiFormat::Messages, "x", true));
        assert!(!codex.accepts(ApiFormat::Gemini, "x", true));
    }

    #[test]
    fn only_subscription_accounts_trust_reported_usage_by_default() {
        let trusting: Vec<_> = BUILT_INS
            .iter()
            .filter(|d| d.trusts_reported_usage())
            .map(|d| d.id)
            .collect();
        assert_eq!(trusting, ["anthropic_max", "codex"]);
    }

    #[test]
    fn media_surfaces_are_declared_per_adapter() {
        let serving = |surface| {
            BUILT_INS
                .iter()
                .filter(|d| d.serves(surface))
                .map(|d| d.id)
                .collect::<Vec<_>>()
        };
        let openai_shaped = ["openai", "openai_compat", "azure"];
        assert_eq!(serving(MediaSurface::Embeddings), openai_shaped);
        assert_eq!(serving(MediaSurface::Audio), openai_shaped);
        assert_eq!(
            serving(MediaSurface::Images),
            ["openai", "openai_compat", "azure", "codex"]
        );
        assert_eq!(serving(MediaSurface::Videos), ["openai", "openai_compat"]);
        assert_eq!(serving(MediaSurface::Realtime), ["openai", "openai_compat"]);
        assert_eq!(serving(MediaSurface::ImageBatches), ["gemini", "vertex"]);
        // Subscription accounts and the pass-through adapter only ever take their own routes;
        // a ChatGPT subscription also draws (the Codex backend has its own Images endpoint).
        for id in ["anthropic_max", "custom_pass"] {
            assert!(lookup(id).unwrap().media.is_empty(), "{id}");
        }
        assert_eq!(lookup("codex").unwrap().media, [MediaSurface::Images]);
    }

    #[test]
    fn cloud_dialect_is_resolved_per_model_and_has_no_guessed_base() {
        let vertex = lookup("vertex").unwrap();
        assert_eq!(
            vertex.dialect("claude-sonnet-4-5@20250929"),
            Dialect::Anthropic
        );
        assert_eq!(vertex.dialect("gemini-2.5-pro"), Dialect::Gemini);
        assert!(!vertex.accepts(ApiFormat::Messages, "gemini-2.5-pro", false));
        for id in ["vertex", "bedrock", "azure"] {
            assert!(lookup(id).unwrap().default_base.is_none());
        }
    }

    #[test]
    fn native_responses_and_transport_defaults_preserve_legacy_channels() {
        assert!(lookup("openai").unwrap().native_responses.enabled(None));
        assert!(
            !lookup("openai_compat")
                .unwrap()
                .native_responses
                .enabled(None)
        );
        assert!(
            lookup("codex")
                .unwrap()
                .native_responses
                .enabled(Some(false))
        );
        for d in BUILT_INS {
            assert!(d.supports_transport(WireTransport::Http));
            assert_eq!(
                d.supports_transport(WireTransport::ResponsesWebSocket),
                matches!(d.kind, AdapterKind::OpenAi | AdapterKind::CodexOAuth)
            );
        }
    }

    #[test]
    fn public_metadata_and_api_base_rules_stay_in_sync_with_descriptors() {
        for d in BUILT_INS {
            let meta = serde_json::to_value(d.public_metadata()).unwrap();
            assert_eq!(meta["id"], d.id);
            assert!(
                meta.get("credential").is_none(),
                "never expose credential key"
            );
            assert_eq!(meta["auth_mode"], d.credential.as_str());
            assert_eq!(meta["needs_version_segment"], d.needs_version_segment);
            assert_eq!(meta["supports_balance"], d.supports_balance);
            assert_eq!(d.requires_api_base(), !d.api_base_valid(None));
            assert_ne!(
                meta["api_base_placeholder"].as_str().unwrap_or_default(),
                ""
            );
        }
        let image_batch_ids: Vec<&str> = BUILT_INS
            .iter()
            .filter(|d| d.serves(MediaSurface::ImageBatches))
            .map(|d| d.id)
            .collect();
        assert_eq!(
            image_batch_ids,
            okapi_domain::provider_contract::IMAGE_BATCH_PROVIDERS
        );
        assert!(!lookup("azure").unwrap().api_base_valid(None));
        assert!(
            lookup("azure")
                .unwrap()
                .api_base_valid(Some("https://r.openai.azure.com"))
        );
        assert!(!lookup("bedrock").unwrap().api_base_valid(Some("   ")));
        assert!(
            !lookup("vertex")
                .unwrap()
                .api_base_valid(Some("https://example.com"))
        );
        assert!(lookup("vertex").unwrap().api_base_valid(Some(
            "https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1"
        )));
        assert!(lookup("openai").unwrap().api_base_valid(None));
        assert_eq!(
            lookup("azure")
                .unwrap()
                .endpoint(ApiFormat::ChatCompletions, false),
            "/openai/deployments/{model}/chat/completions"
        );
        assert_eq!(
            lookup("bedrock")
                .unwrap()
                .endpoint(ApiFormat::Messages, true),
            "/model/{model}/invoke-with-response-stream"
        );
        assert_eq!(
            lookup("vertex").unwrap().endpoint(ApiFormat::Gemini, false),
            "/publishers/google/models/{model}:generateContent"
        );
    }

    #[test]
    fn auth_headers_and_builtin_urls_match_real_transport_contracts() {
        assert_eq!(
            lookup("anthropic").unwrap().auth_header("k"),
            Some(("x-api-key", "k".to_owned()))
        );
        assert_eq!(
            lookup("anthropic_max").unwrap().auth_header("k"),
            Some(("authorization", "Bearer k".to_owned()))
        );
        assert_eq!(
            lookup("codex").unwrap().auth_header("k"),
            Some(("authorization", "Bearer k".to_owned()))
        );
        assert_eq!(
            lookup("azure").unwrap().auth_header("k"),
            Some(("api-key", "k".to_owned()))
        );
        assert_eq!(
            lookup("gemini").unwrap().auth_header("k"),
            Some(("x-goog-api-key", "k".to_owned()))
        );
        for id in ["bedrock", "vertex", "custom_pass"] {
            assert_eq!(lookup(id).unwrap().auth_header("k"), None, "{id}");
        }
        assert_eq!(
            lookup("azure").unwrap().builtin_url(
                "https://res.openai.azure.com/openai/v1/",
                ApiFormat::ChatCompletions,
                "gpt-4o",
                false,
                Some("  "),
            ),
            format!(
                "https://res.openai.azure.com/openai/deployments/gpt-4o/chat/completions?api-version={}",
                crate::azure::DEFAULT_API_VERSION
            )
        );
        assert_eq!(
            lookup("gemini").unwrap().builtin_url(
                DEFAULT_GEMINI_BASE,
                ApiFormat::Gemini,
                "gemini-2.5-pro",
                true,
                None,
            ),
            format!("{DEFAULT_GEMINI_BASE}/models/gemini-2.5-pro:streamGenerateContent?alt=sse")
        );
        assert_eq!(
            ids_where(|adapter| adapter.supports_balance),
            vec!["openai", "openai_compat"]
        );
        assert_eq!(
            ids_where(ProviderDescriptor::is_static_key),
            vec!["openai", "openai_compat", "azure", "anthropic", "gemini"]
        );
    }
}
