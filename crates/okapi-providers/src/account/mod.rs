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
use serde::Serialize;
use serde_json::Value;

#[derive(Clone, Copy, Debug, Default, Serialize, PartialEq, Eq)]
pub struct Capabilities {
    pub quota: bool,
    pub refresh: bool,
    pub subscription: Option<SubscriptionControls>,
    pub authorization: Option<AuthorizationControls>,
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
    pub refresh: Option<&'static dyn TokenRefresher>,
    pub quota: Option<&'static dyn QuotaObserver>,
}

impl AccountExtensions {
    pub const NONE: Self = Self {
        authorize: None,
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
        }
    }
}
