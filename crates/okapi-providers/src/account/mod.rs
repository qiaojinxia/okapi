//! Optional provider hooks for account lifecycle. The gateway owns locks, pacing and
//! persistence; a hook owns upstream wire formats and returns normalized observations.
pub mod quota;

#[cfg(test)]
mod tests;

use crate::{
    HttpPool, Outbound, UpstreamError,
    oauth::{Pkce, Tokens},
};
use futures::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Copy, Debug, Default, Serialize, PartialEq, Eq)]
pub struct Capabilities {
    pub quota: bool,
    pub refresh: bool,
    pub subscription: Option<SubscriptionControls>,
    pub authorization: Option<AuthorizationControls>,
    pub session_auth: Option<SessionAuthControls>,
}

/// sessionKey 自动授权的签发模式：默认完整 OAuth（含 refresh_token 与额度轮询权限），
/// 可选 Setup Token（等价 `claude setup-token`，1 年长效、纯推理 scope、无 refresh_token）。
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SessionAuthMode {
    #[default]
    Oauth,
    SetupToken,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
pub struct SessionAuthControls {
    pub session_key_prefix: &'static str,
    pub supports_setup_token: bool,
    pub account_id_required: bool,
}

/// sessionKey 自动授权失败的细分类（绝不携带 sessionKey 原文）。
#[derive(Debug, thiserror::Error)]
pub enum SessionAuthError {
    /// 输入格式不是合法的 sessionKey。
    #[error("oauth_session_key_format")]
    InvalidFormat,
    /// 上游拒绝该 sessionKey（401 / 已过期 / 已登出）。
    #[error("oauth_session_key_invalid")]
    InvalidSession,
    /// 命中 Cloudflare 人机质询（403 `cf-mitigated: challenge` 等），需换出口代理或改用浏览器授权。
    #[error("oauth_cloudflare_blocked")]
    CloudflareBlocked,
    /// 上游要求浏览器客户端校验（如 Anthropic 400 `missing_client_attestation`），需换干净出口代理或改用浏览器授权。
    #[error("oauth_client_attestation_required")]
    ClientAttestationRequired,
    /// 账号下没有可用组织，或指定的 `organization_uuid` 未命中。
    #[error("oauth_organization_not_found")]
    OrganizationNotFound,
    /// 该组织策略禁止 OAuth 授权。
    #[error("oauth_org_not_allowed")]
    OrgNotAllowed,
    /// 授权端点返回异常（缺 code、state 不匹配等）。
    #[error("oauth_authorize_failed: {0}")]
    AuthorizeFailed(String),
    /// 网络 / 代理 / token 端点错误。
    #[error(transparent)]
    Upstream(#[from] UpstreamError),
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CodeFormat {
    CodeState,
    CallbackUrl,
}

/// Public UI/import rules. The core validates credentials without naming a provider.
#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
pub struct AuthorizationControls {
    pub code_format: CodeFormat,
    pub access_token_prefix: Option<&'static str>,
    pub account_id_required: bool,
    pub import_profile: Option<crate::profiles::ClientProfile>,
}

/// No Debug: some upstreams use the PKCE verifier as the returned state.
pub struct Authorization {
    pub url: String,
    pub state: String,
    pub redirect_uri: &'static str,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum QuotaScope {
    Session,
    Total,
}

/// Configuration metadata belongs to the account plugin, not to the control panel.
#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
pub struct SubscriptionControls {
    pub quota_scope: QuotaScope,
    pub window_secs: Option<i64>,
    /// Independently configurable upstream windows, expressed in seconds.
    pub quota_windows: &'static [i64],
}

// Contexts deliberately have no Debug implementation: they carry secrets.
pub struct QuotaContext<'a> {
    pub http: &'a HttpPool,
    pub api_base: &'a str,
    pub access_token: &'a str,
    pub account_id: Option<&'a str>,
    pub outbound: &'a Outbound,
}

pub struct RefreshContext<'a> {
    pub http: &'a HttpPool,
    pub token_url: Option<&'a str>,
    pub refresh_token: &'a str,
    /// 凭证记录的已授 scope（旧凭证为 None）。
    pub scope: Option<&'a str>,
    pub proxy_url: Option<&'a str>,
}

pub struct ExchangeContext<'a> {
    pub http: &'a HttpPool,
    pub token_url: Option<&'a str>,
    pub pasted_code: &'a str,
    pub verifier: &'a str,
    pub proxy_url: Option<&'a str>,
}

/// Deliberately has no Debug implementation: carries `session_key` secret.
pub struct SessionAuthContext<'a> {
    pub http: &'a HttpPool,
    pub session_key: &'a str,
    pub mode: SessionAuthMode,
    /// 多组织账号可选显式指定；None = 自动选择带 `chat` 能力的组织。
    pub organization_uuid: Option<&'a str>,
    /// 网页基址覆写（默认官方地址；调用方必须先过 SSRF 闸）。
    pub web_base_url: Option<&'a str>,
    /// token 端点覆写（默认官方地址；调用方必须先过 SSRF 闸）。
    pub token_url: Option<&'a str>,
    pub proxy_url: Option<&'a str>,
}

/// Cookie / sessionKey automated OAuth authorization hook.
/// Register on [`AccountExtensions::session_authorize`]; presence alone guarantees support.
pub trait SessionAuthorizer: std::fmt::Debug + Send + Sync {
    fn controls(&self) -> SessionAuthControls;

    fn authorize_session<'a>(
        &'a self,
        context: SessionAuthContext<'a>,
    ) -> BoxFuture<'a, Result<Tokens, SessionAuthError>>;
}

/// Browser OAuth login + code exchange hooks.
/// Register on [`AccountExtensions::authorize`]; presence alone guarantees support.
pub trait OAuthAuthorizer: std::fmt::Debug + Send + Sync {
    fn controls(&self) -> AuthorizationControls;

    fn authorize(&self, pkce: &Pkce, nonce: &str) -> Authorization;

    fn exchange<'a>(
        &'a self,
        context: ExchangeContext<'a>,
    ) -> BoxFuture<'a, Result<Tokens, UpstreamError>>;
}

/// OAuth token refresh hook.
/// Register on [`AccountExtensions::refresh`]; presence alone guarantees support.
pub trait TokenRefresher: std::fmt::Debug + Send + Sync {
    fn refresh<'a>(
        &'a self,
        context: RefreshContext<'a>,
    ) -> BoxFuture<'a, Result<Tokens, UpstreamError>>;
}

/// Upstream quota & subscription plan observation hooks.
/// Register on [`AccountExtensions::quota`]; presence alone guarantees support.
pub trait QuotaObserver: std::fmt::Debug + Send + Sync {
    fn subscription_controls(&self) -> Option<SubscriptionControls> {
        None
    }

    /// Reapply provider semantics to cached observations from an older binary.
    fn scope_quota(&self, _snapshot: &mut quota::Snapshot) {}

    /// Whether the credential's granted scope can call the active quota polling endpoint.
    /// Setup-token credentials (`user:inference` only) lack `user:profile` and rely on
    /// response headers ([`Self::quota_from_headers`]) instead of active polling.
    fn can_poll(&self, _scope: Option<&str>) -> bool {
        true
    }

    fn parse_quota(&self, data: &Value, now: i64) -> Option<quota::Snapshot>;

    /// 推理响应头里顺带给出的额度（Codex 每个响应都带 `x-codex-{primary,secondary}-*`）：
    /// 每次成功请求都能刷新观测，不必只靠几分钟一次的用量接口轮询。不支持的返回 None。
    fn quota_from_headers(
        &self,
        _headers: &[(String, String)],
        _now: i64,
    ) -> Option<quota::Snapshot> {
        None
    }

    fn quota<'a>(
        &'a self,
        context: QuotaContext<'a>,
    ) -> BoxFuture<'a, Result<quota::Snapshot, UpstreamError>>;

    /// 订阅档位（如 `pro` / `max_5x` / `max_20x`），只供控制台展示；`None` = 不支持或认不出。
    /// 与额度探测共用凭证、出口与上游地址。
    fn plan<'a>(
        &'a self,
        _context: QuotaContext<'a>,
    ) -> BoxFuture<'a, Result<Option<String>, UpstreamError>> {
        Box::pin(async { Ok(None) })
    }
}

/// Segregated optional account capabilities registered on a `ProviderDescriptor`.
/// Adding a provider's account behavior requires no new branches in admission,
/// scheduling, or credential coordination, and avoids runtime `*_unsupported` stubs.
#[derive(Clone, Copy, Debug, Default)]
pub struct AccountExtensions {
    pub authorize: Option<&'static dyn OAuthAuthorizer>,
    pub session_authorize: Option<&'static dyn SessionAuthorizer>,
    pub refresh: Option<&'static dyn TokenRefresher>,
    pub quota: Option<&'static dyn QuotaObserver>,
}

impl AccountExtensions {
    pub const NONE: Self = Self {
        authorize: None,
        session_authorize: None,
        refresh: None,
        quota: None,
    };

    #[must_use]
    pub fn capabilities(&self) -> Capabilities {
        Capabilities {
            quota: self.quota.is_some(),
            refresh: self.refresh.is_some(),
            subscription: self.quota.and_then(QuotaObserver::subscription_controls),
            authorization: self.authorize.map(OAuthAuthorizer::controls),
            session_auth: self.session_authorize.map(SessionAuthorizer::controls),
        }
    }
}
