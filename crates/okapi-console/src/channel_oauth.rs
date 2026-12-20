//! 渠道 OAuth 登录流程（IMPLEMENTATION §11.38）：站长把自己的 Claude Pro/Max / ChatGPT 订阅登录
//! 成一条 `anthropic_max` / `codex` 渠道。
//!
//! 两条授权入口共用同一套目标准备与凭证落库逻辑：
//! - 浏览器 PKCE：`start` 签发 state（Redis 10min，一次性）→ `exchange` 贴回 code 换码；
//! - 网页 sessionKey 自动授权：`cookie_auth` 在内存中用 `sessionKey` 走完组织发现与静默授权 → 换码
//!   （`sessionKey` 绝不落库、不进日志或审计）。
//!
//! 两条路径都不监听本地回调端口，且都在换凭证前完成属主与出口代理绑定。

use super::admin::{audit, ensure_channel_owner, guard_scoped};
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use okapi_api::{codes, permissions};
use okapi_engine::state::AppState;
use okapi_kernel::error::AppError;
use okapi_kernel::extract::{Json as ExtractJson, Path};
use okapi_providers::UpstreamError;
use okapi_providers::account::{
    ExchangeContext, OAuthAuthorizer, SessionAuthContext, SessionAuthError, SessionAuthMode,
    SessionAuthorizer,
};
use okapi_providers::oauth::{Pkce, Tokens};
use okapi_store::auth::{AuthedKey, PermScope};
use okapi_store::credential::OAuthCredential;
use okapi_store::oauth_credentials::KeyRow;
use rand::RngExt;
use rand::distr::Alphanumeric;
use serde::Deserialize;
use serde_json::{Value, json};

const STATE_TTL_SECS: i64 = 600;

/// Public handlers coordinate ownership/state/persistence; the account plugin owns wire behavior.
fn authorizer(provider: &str) -> Result<&'static dyn OAuthAuthorizer, AppError> {
    okapi_providers::registry::lookup(provider)
        .and_then(|adapter| adapter.account.authorize)
        .ok_or_else(|| AppError::bad_request().with_param("provider"))
}

fn session_authorizer(provider: &str) -> Result<&'static dyn SessionAuthorizer, AppError> {
    okapi_providers::registry::lookup(provider)
        .and_then(|adapter| adapter.account.session_authorize)
        .ok_or_else(|| AppError::bad_request().with_param("provider"))
}

#[derive(Deserialize)]
pub struct StartReq {
    pub provider: String,
    #[serde(default)]
    pub channel_id: Option<i64>,
    #[serde(default)]
    pub channel_key_id: Option<i64>,
}

/// POST /admin/channels/oauth/start → `{authorize_url, state, redirect_uri}`。
pub async fn start(
    State(state): State<AppState>,
    headers: HeaderMap,
    ExtractJson(req): ExtractJson<StartReq>,
) -> Result<Json<Value>, AppError> {
    let (actor, scope) = guard_scoped(&state, &headers, permissions::CHANNEL_WRITE).await?;
    let auth = authorizer(&req.provider)?;
    if req.channel_key_id.is_some() && req.channel_id.is_none() {
        return Err(AppError::bad_request().with_param("channel_id"));
    }
    if let Some(channel) = req.channel_id {
        ensure_channel_owner(&state, channel, &actor, scope).await?;
        let Some(key) = req.channel_key_id else {
            return Err(AppError::bad_request().with_param("channel_key_id"));
        };
        let target = okapi_store::oauth_credentials::target(&state.pg, channel, key)
            .await?
            .ok_or_else(|| AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND))?;
        if target.provider != req.provider {
            return Err(AppError::bad_request().with_param("channel_provider_mismatch"));
        }
    }
    let pkce = Pkce::generate()
        .map_err(|_| AppError::new(StatusCode::INTERNAL_SERVER_ERROR, codes::INTERNAL_ERROR))?;
    let nonce: String = rand::rng()
        .sample_iter(&Alphanumeric)
        .take(32)
        .map(char::from)
        .collect();
    let authorization = auth.authorize(&pkce, &nonce);
    let stored = json!({ "provider": req.provider, "verifier": pkce.verifier,
        "actor_id":actor.user_id, "channel_id":req.channel_id, "channel_key_id":req.channel_key_id });
    if !state
        .sched
        .oauth_cred_state_set(&authorization.state, &stored.to_string(), STATE_TTL_SECS)
        .await
    {
        return Err(AppError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            codes::INTERNAL_ERROR,
        ));
    }
    Ok(Json(json!({
        "provider": req.provider,
        "authorize_url": authorization.url,
        "state": authorization.state,
        "redirect_uri": authorization.redirect_uri,
    })))
}

#[derive(Deserialize)]
pub struct ExchangeReq {
    pub state: String,
    /// 回调页显示的 code（Anthropic 为 `code#state`）或整个回调 URL（Codex）。
    pub code: String,
    /// 新建渠道名（`channel_id` 为空时必填）。
    #[serde(default)]
    pub name: Option<String>,
    /// 新建渠道服务的模型名（`channel_id` 为空时必填、非空）。
    #[serde(default)]
    pub models: Vec<String>,
    /// Reauthorize an existing channel; channel_key_id is required.
    #[serde(default)]
    pub channel_id: Option<i64>,
    /// Replace this key after reauthorization; must be bound into the issued state.
    #[serde(default)]
    pub channel_key_id: Option<i64>,
    /// token 端点覆写（测试 mock / 企业代理）；落 `settings.oauth_token_url`。
    #[serde(default)]
    pub token_url: Option<String>,
    /// Empty uses the provider registration's default endpoint.
    #[serde(default)]
    pub api_base: Option<String>,
    #[serde(flatten)]
    pub options: super::channel_creation::Options,
}

/// POST /admin/channels/oauth/exchange → 换 token、建渠道 / 重新授权原 key。
pub async fn exchange(
    State(state): State<AppState>,
    headers: HeaderMap,
    ExtractJson(req): ExtractJson<ExchangeReq>,
) -> Result<Json<Value>, AppError> {
    let (actor, scope) = guard_scoped(&state, &headers, permissions::CHANNEL_WRITE).await?;
    let stored = state
        .sched
        .oauth_cred_state_take(&req.state)
        .await
        .ok_or_else(|| AppError::new(StatusCode::BAD_REQUEST, "oauth_state_invalid"))?;
    let stored: Value = serde_json::from_str(&stored)
        .map_err(|_| AppError::new(StatusCode::INTERNAL_SERVER_ERROR, codes::INTERNAL_ERROR))?;
    let provider = stored["provider"].as_str().unwrap_or_default().to_owned();
    let verifier = stored["verifier"].as_str().unwrap_or_default().to_owned();
    let auth = authorizer(&provider)?;
    if stored["actor_id"].as_i64() != Some(actor.user_id)
        || stored["channel_id"]
            .as_i64()
            .is_some_and(|id| Some(id) != req.channel_id)
        || stored["channel_key_id"].as_i64() != req.channel_key_id
        || req.channel_key_id.is_some() && req.channel_id.is_none()
    {
        return Err(AppError::new(
            StatusCode::BAD_REQUEST,
            "oauth_state_invalid",
        ));
    }

    let prepared = prepare_target(
        &state,
        &actor,
        scope,
        TargetSpec {
            provider: Some(provider),
            channel_id: req.channel_id,
            channel_key_id: req.channel_key_id,
            name: req.name,
            models: req.models,
            api_base: req.api_base,
            token_url: req.token_url,
            options: req.options,
        },
    )
    .await?;

    let tokens = auth
        .exchange(ExchangeContext {
            http: &state.upstreams.http,
            token_url: prepared.token_url.as_deref(),
            pasted_code: &req.code,
            verifier: &verifier,
            proxy_url: prepared.proxy_url.as_deref(),
        })
        .await
        .map_err(|err| map_exchange_error(&prepared.provider, err))?;

    let cred = build_credential(tokens, true, auth.controls().account_id_required)?;
    let audit_action = if prepared.is_reauthorize() {
        "channel.oauth_reauthorize"
    } else {
        "channel.oauth_login"
    };
    let (channel_id, channel_key_id) =
        commit_credential(&state, &actor, scope, &prepared, &cred, audit_action, None).await?;
    Ok(Json(json!({
        "channel_id": channel_id,
        "channel_key_id": channel_key_id,
        "provider": prepared.provider,
        "expires_at": cred.expires_at,
        "account_id": cred.account_id,
    })))
}

#[derive(Deserialize)]
pub struct CookieAuthReq {
    /// 协议（新建渠道必填；重新授权时可省，从原渠道读取并校验支持 `session_authorize`）。
    #[serde(default)]
    pub provider: Option<String>,
    /// `claude.ai` 网页登录态 `sessionKey`（`sk-ant-sid01-…` / `sk-ant-sid02-…` 或 Cookie 头）。
    /// 仅在内存中用于一次性换取 OAuth 凭证，不落库、不进日志或审计。
    pub session_key: String,
    /// 签发模式：缺省 `oauth`（完整可刷新）；可选 `setup_token`（1 年长效纯推理、无 refresh_token）。
    #[serde(default)]
    pub mode: SessionAuthMode,
    /// 多组织账号可选显式指定；缺省自动选择带 `chat` 能力的组织。
    #[serde(default)]
    pub organization_uuid: Option<String>,
    /// 新建渠道名（`channel_id` 为空时必填）。
    #[serde(default)]
    pub name: Option<String>,
    /// 新建渠道服务的模型名（`channel_id` 为空时必填、非空）。
    #[serde(default)]
    pub models: Vec<String>,
    /// 重新授权已有渠道；此时 `channel_key_id` 必填。
    #[serde(default)]
    pub channel_id: Option<i64>,
    /// 重新授权要替换的目标 key。
    #[serde(default)]
    pub channel_key_id: Option<i64>,
    /// 网页基址覆写（测试 mock / 企业代理）；过同一道 SSRF 闸，不落 settings。
    #[serde(default)]
    pub web_base_url: Option<String>,
    /// token 端点覆写（测试 mock / 企业代理）；落 `settings.oauth_token_url`。
    #[serde(default)]
    pub token_url: Option<String>,
    /// Empty uses the provider registration's default endpoint.
    #[serde(default)]
    pub api_base: Option<String>,
    #[serde(flatten)]
    pub options: super::channel_creation::Options,
}

/// POST /admin/channels/oauth/cookie-auth → 用网页 `sessionKey` 自动完成组织发现、静默授权与换码，
/// 落标准 `OAuthCredential`（建渠道或重新授权原 key）；`sessionKey` 绝不落库、不进日志/审计。
pub async fn cookie_auth(
    State(state): State<AppState>,
    headers: HeaderMap,
    ExtractJson(req): ExtractJson<CookieAuthReq>,
) -> Result<Json<Value>, AppError> {
    let (actor, scope) = guard_scoped(&state, &headers, permissions::CHANNEL_WRITE).await?;
    // 新建渠道时在准备出口与 settings 之前先校验 provider 是否支持 sessionKey 自动授权
    if req.channel_id.is_none()
        && let Some(provider) = trim_non_empty(req.provider.as_deref())
    {
        let _ = session_authorizer(&provider)?;
    }

    let prepared = prepare_target(
        &state,
        &actor,
        scope,
        TargetSpec {
            provider: req.provider,
            channel_id: req.channel_id,
            channel_key_id: req.channel_key_id,
            name: req.name,
            models: req.models,
            api_base: req.api_base,
            token_url: req.token_url,
            options: req.options,
        },
    )
    .await?;

    let session_auth = session_authorizer(&prepared.provider)?;
    let controls = session_auth.controls();
    if req.mode == SessionAuthMode::SetupToken && !controls.supports_setup_token {
        return Err(AppError::bad_request().with_param("mode"));
    }
    let web_base_url = trim_non_empty(req.web_base_url.as_deref());
    if let Some(url) = web_base_url.as_deref() {
        okapi_kernel::ssrf::validate_url(&state.pg, url).await?;
    }

    let tokens = session_auth
        .authorize_session(SessionAuthContext {
            http: &state.upstreams.http,
            session_key: &req.session_key,
            mode: req.mode,
            organization_uuid: req.organization_uuid.as_deref(),
            web_base_url: web_base_url.as_deref(),
            token_url: prepared.token_url.as_deref(),
            proxy_url: prepared.proxy_url.as_deref(),
        })
        .await
        .map_err(|err| map_session_auth_error(&prepared.provider, req.mode, err))?;

    let require_refresh = req.mode == SessionAuthMode::Oauth;
    let cred = build_credential(tokens, require_refresh, controls.account_id_required)?;
    let audit_action = if prepared.is_reauthorize() {
        "channel.oauth_cookie_reauthorize"
    } else {
        "channel.oauth_cookie_login"
    };
    let (channel_id, channel_key_id) = commit_credential(
        &state,
        &actor,
        scope,
        &prepared,
        &cred,
        audit_action,
        Some(req.mode),
    )
    .await?;
    Ok(Json(json!({
        "channel_id": channel_id,
        "channel_key_id": channel_key_id,
        "provider": prepared.provider,
        "mode": req.mode,
        "refreshable": cred.can_refresh(),
        "expires_at": cred.expires_at,
        "account_id": cred.account_id,
    })))
}

struct TargetSpec {
    provider: Option<String>,
    channel_id: Option<i64>,
    channel_key_id: Option<i64>,
    name: Option<String>,
    models: Vec<String>,
    api_base: Option<String>,
    token_url: Option<String>,
    options: super::channel_creation::Options,
}

struct PreparedAuth {
    provider: String,
    token_url: Option<String>,
    proxy_url: Option<String>,
    target: OAuthTarget,
}

impl PreparedAuth {
    const fn is_reauthorize(&self) -> bool {
        matches!(self.target, OAuthTarget::Reauthorize { .. })
    }
}

enum OAuthTarget {
    Create {
        name: String,
        api_base: String,
        models: Vec<String>,
        prepared: super::channel_creation::Prepared,
        egress_preassigned: Option<i64>,
    },
    Reauthorize {
        channel_id: i64,
        channel_key_id: i64,
        key: KeyRow,
    },
}

fn trim_non_empty(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn settings_token_url(settings: &Value) -> Option<String> {
    trim_non_empty(settings.get("oauth_token_url").and_then(Value::as_str))
}

/// 换凭证前的统一准备：校验属主、渠道设置、出口代理与 SSRF 闸。
/// 所有拒收都在这里完成，避免白白消耗一次性授权码或发无意义的网页请求。
async fn prepare_target(
    state: &AppState,
    actor: &AuthedKey,
    scope: PermScope,
    spec: TargetSpec,
) -> Result<PreparedAuth, AppError> {
    if spec.channel_key_id.is_some() && spec.channel_id.is_none() {
        return Err(AppError::bad_request().with_param("channel_id"));
    }
    let mut token_url = trim_non_empty(spec.token_url.as_deref());
    let prepared = if let Some(channel_id) = spec.channel_id {
        ensure_channel_owner(state, channel_id, actor, scope).await?;
        let Some(key_id) = spec.channel_key_id else {
            return Err(AppError::bad_request().with_param("channel_key_id"));
        };
        let existing = sqlx::query!(
            r#"SELECT provider, settings FROM channels WHERE id = $1 AND deleted_at IS NULL"#,
            channel_id
        )
        .fetch_optional(&state.pg)
        .await
        .map_err(okapi_store::StoreError::from)?
        .ok_or_else(|| AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND))?;
        if let Some(requested) = trim_non_empty(spec.provider.as_deref())
            && requested != existing.provider
        {
            return Err(AppError::bad_request().with_param("channel_provider_mismatch"));
        }
        super::admin::ensure_max_concurrency(spec.options.max_concurrency)?;
        super::admin::validate_channel_settings(
            state,
            &existing.provider,
            spec.options.settings.as_ref(),
        )
        .await?;
        if token_url.is_none() {
            token_url = settings_token_url(&existing.settings);
        }
        let key = okapi_store::oauth_credentials::target(&state.pg, channel_id, key_id)
            .await?
            .ok_or_else(|| AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND))?;
        if key.provider != existing.provider {
            return Err(AppError::bad_request().with_param("channel_provider_mismatch"));
        }
        let proxy_url = super::egress::key_proxy(state, key_id).await?;
        PreparedAuth {
            provider: existing.provider,
            token_url,
            proxy_url,
            target: OAuthTarget::Reauthorize {
                channel_id,
                channel_key_id: key_id,
                key,
            },
        }
    } else {
        let provider = trim_non_empty(spec.provider.as_deref())
            .ok_or_else(|| AppError::bad_request().with_param("provider"))?;
        let prepared =
            super::channel_creation::prepare(state, &provider, spec.options, scope).await?;
        let name = super::identifiers::ensure_display_name(
            "name",
            spec.name.as_deref().unwrap_or_default(),
            128,
        )?
        .to_owned();
        let models = super::admin::normalize_models(&spec.models)?;
        if models.is_empty() {
            return Err(AppError::bad_request().with_param("models"));
        }
        let api_base =
            super::channel_creation::endpoint(state, &provider, spec.api_base.as_deref())
                .await?
                .to_owned();
        super::egress::validate_binding(state, &prepared.egress, actor, scope).await?;
        let (resolved, egress_preassigned) = okapi_store::egress::pick_for_new_key(
            &state.pg,
            &prepared.egress,
            state.master_key.as_deref(),
        )
        .await?;
        let proxy_url = resolved.proxy_url()?;
        if token_url.is_none() {
            token_url = settings_token_url(&prepared.settings);
        }
        PreparedAuth {
            provider,
            token_url,
            proxy_url,
            target: OAuthTarget::Create {
                name,
                api_base,
                models,
                prepared,
                egress_preassigned,
            },
        }
    };
    if let Some(url) = prepared.token_url.as_deref() {
        okapi_kernel::ssrf::validate_url(&state.pg, url).await?;
    }
    Ok(prepared)
}

/// 校验上游返回的令牌并拼装落库凭证。
fn build_credential(
    tokens: Tokens,
    require_refresh: bool,
    account_id_required: bool,
) -> Result<OAuthCredential, AppError> {
    let refresh_token = if require_refresh {
        let Some(rt) = tokens.refresh_token.filter(|s| !s.trim().is_empty()) else {
            return Err(AppError::bad_request().with_param("oauth_no_refresh_token"));
        };
        rt
    } else {
        tokens.refresh_token.unwrap_or_default()
    };
    let cred = OAuthCredential {
        access_token: tokens.access_token,
        refresh_token,
        expires_at: chrono::Utc::now()
            .timestamp()
            .saturating_add(tokens.expires_in),
        account_id: tokens.account_id,
        account_label: tokens.account_label,
        scope: tokens.scope,
    };
    if account_id_required
        && cred
            .account_id
            .as_deref()
            .is_none_or(|id| id.trim().is_empty())
    {
        return Err(AppError::bad_request().with_param("oauth_account_id_missing"));
    }
    if cred.access_token.trim().is_empty() || tokens.expires_in <= 0 {
        return Err(AppError::new(
            StatusCode::BAD_GATEWAY,
            "oauth_invalid_token_response",
        ));
    }
    Ok(cred)
}

/// 持久化凭证（新建或 CAS 重新授权）、刷缓存、记健康状态并写审计。
async fn commit_credential(
    state: &AppState,
    actor: &AuthedKey,
    scope: PermScope,
    prepared: &PreparedAuth,
    cred: &OAuthCredential,
    audit_action: &str,
    cookie_mode: Option<SessionAuthMode>,
) -> Result<(i64, i64), AppError> {
    let plaintext = cred.to_plaintext();
    let (channel_id, channel_key_id) = match &prepared.target {
        OAuthTarget::Reauthorize {
            channel_id,
            channel_key_id,
            key,
        } => {
            ensure_channel_owner(state, *channel_id, actor, scope).await?;
            let old = okapi_store::credential::open(
                state.master_key.as_deref(),
                &key.credential_ciphertext,
            )?;
            if OAuthCredential::parse(&old)
                .and_then(|old| old.account_id)
                .is_some_and(|account| Some(account) != cred.account_id)
            {
                return Err(AppError::new(
                    StatusCode::CONFLICT,
                    "oauth_account_mismatch",
                ));
            }
            if !okapi_store::oauth_credentials::reauthorize(
                &state.pg,
                *channel_id,
                *channel_key_id,
                &prepared.provider,
                &key.credential_ciphertext,
                &plaintext,
                state.master_key.as_deref(),
            )
            .await?
            {
                return Err(AppError::new(
                    StatusCode::CONFLICT,
                    "oauth_credential_changed",
                ));
            }
            (*channel_id, *channel_key_id)
        }
        OAuthTarget::Create {
            name,
            api_base,
            models,
            prepared: creation,
            egress_preassigned,
        } => {
            let mut settings = creation.settings.clone();
            if let Some(url) = prepared.token_url.as_deref() {
                settings["oauth_token_url"] = json!(url);
            }
            let model_refs: Vec<&str> = models.iter().map(String::as_str).collect();
            okapi_store::provision::create_channel_configured(
                &state.pg,
                okapi_store::provision::ChannelCreate {
                    name,
                    provider: &prepared.provider,
                    api_base,
                    credential: &plaintext,
                    models: &model_refs,
                    trust_upstream_usage: okapi_providers::registry::lookup(&prepared.provider)
                        .is_some_and(
                            okapi_providers::registry::ProviderDescriptor::trusts_reported_usage,
                        ),
                    owner_id: Some(actor.user_id),
                    settings: Some(&settings),
                    priority: creation.priority,
                    max_concurrency: creation.max_concurrency,
                    cost_milli: creation.cost_milli,
                    pools: Some(&creation.pools),
                    egress: Some(&creation.egress),
                    egress_preassigned: *egress_preassigned,
                },
                state.master_key.as_deref(),
            )
            .await?
        }
    };
    state.invalidate_cache(okapi_engine::state::CacheInvalidation::Channels);
    okapi_engine::credentials::health::record(state, channel_key_id, None).await;
    let mut detail = json!({
        "provider": prepared.provider,
        "channel_key_id": channel_key_id,
        "expires_at": cred.expires_at,
        "account_id": cred.account_id,
    });
    if let Some(mode) = cookie_mode {
        detail["mode"] = json!(mode);
        detail["refreshable"] = json!(cred.can_refresh());
    }
    audit(state, actor, audit_action, &channel_id.to_string(), detail).await;
    Ok((channel_id, channel_key_id))
}

fn map_exchange_error(provider: &str, err: UpstreamError) -> AppError {
    // 授权码一次性、state 也已取走：失败只能重新授权，原因只在这里看得到
    let detail = match &err {
        UpstreamError::Status { body, .. } => {
            String::from_utf8_lossy(&body[..body.len().min(300)]).into_owned()
        }
        other => other.to_string(),
    };
    tracing::warn!(provider, error = %err, detail, "oauth code exchange failed");
    map_upstream_exchange_status(err)
}

fn map_session_auth_error(
    provider: &str,
    mode: SessionAuthMode,
    err: SessionAuthError,
) -> AppError {
    match err {
        SessionAuthError::InvalidFormat => {
            AppError::new(StatusCode::BAD_REQUEST, "oauth_session_key_format")
        }
        SessionAuthError::InvalidSession => {
            tracing::warn!(provider, ?mode, "oauth session_key rejected by upstream");
            AppError::new(StatusCode::BAD_REQUEST, "oauth_session_key_invalid")
        }
        SessionAuthError::CloudflareBlocked => {
            tracing::warn!(
                provider,
                ?mode,
                "oauth session_key blocked by Cloudflare challenge"
            );
            AppError::new(StatusCode::BAD_GATEWAY, "oauth_cloudflare_blocked")
        }
        SessionAuthError::ClientAttestationRequired => {
            tracing::warn!(
                provider,
                ?mode,
                "oauth session_key rejected by upstream client attestation"
            );
            AppError::new(
                StatusCode::BAD_GATEWAY,
                "oauth_client_attestation_required",
            )
        }
        SessionAuthError::OrganizationNotFound => {
            tracing::warn!(
                provider,
                ?mode,
                "oauth session_key has no matching organization"
            );
            AppError::new(StatusCode::BAD_REQUEST, "oauth_organization_not_found")
        }
        SessionAuthError::OrgNotAllowed => {
            tracing::warn!(
                provider,
                ?mode,
                "oauth session_key organization disallows OAuth"
            );
            AppError::new(StatusCode::FORBIDDEN, "oauth_org_not_allowed")
        }
        SessionAuthError::AuthorizeFailed(reason) => {
            tracing::warn!(provider, ?mode, %reason, "oauth session_key authorize step failed");
            AppError::new(StatusCode::BAD_GATEWAY, "oauth_authorize_failed").with_param(reason)
        }
        SessionAuthError::Upstream(upstream) => {
            let detail = match &upstream {
                UpstreamError::Status { body, .. } => {
                    String::from_utf8_lossy(&body[..body.len().min(300)]).into_owned()
                }
                other => other.to_string(),
            };
            tracing::warn!(provider, ?mode, error = %upstream, detail, "oauth session_key upstream failed");
            map_upstream_exchange_status(upstream)
        }
    }
}

fn map_upstream_exchange_status(err: UpstreamError) -> AppError {
    match err {
        // 授权码贴错、过期或已用过：是操作问题不是网关故障，回 400 让页面提示重新授权
        // （Anthropic 回字符串形 invalid_grant，OpenAI 回对象形 token_exchange_user_error）
        UpstreamError::Status {
            status, ref body, ..
        } if okapi_providers::oauth::is_rejected_code(status, body) => {
            AppError::new(StatusCode::BAD_REQUEST, "oauth_code_invalid")
        }
        UpstreamError::Status { status, .. } => {
            AppError::new(StatusCode::BAD_GATEWAY, codes::UPSTREAM_ERROR)
                .with_param(format!("oauth_exchange_status_{status}"))
        }
        other => AppError::new(StatusCode::BAD_GATEWAY, codes::UPSTREAM_ERROR)
            .with_param(other.error_code()),
    }
}

/// POST /admin/channels/{id}/keys/{key}/oauth/refresh. Does not reset scheduling status.
pub async fn refresh(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((channel, key)): Path<(i64, i64)>,
) -> Result<Json<Value>, AppError> {
    let (actor, scope) = guard_scoped(&state, &headers, permissions::CHANNEL_WRITE).await?;
    ensure_channel_owner(&state, channel, &actor, scope).await?;
    let row = okapi_store::oauth_credentials::target(&state.pg, channel, key)
        .await?
        .ok_or_else(|| AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND))?;
    let plain =
        okapi_store::credential::open(state.master_key.as_deref(), &row.credential_ciphertext)?;
    let token_url = row.settings.get("oauth_token_url").and_then(Value::as_str);
    if let Some(url) = token_url {
        okapi_kernel::ssrf::validate_url(&state.pg, url).await?;
    }
    let proxy = super::egress::key_proxy(&state, key).await?;
    let credential = okapi_engine::credentials::oauth::force_refresh_for(
        &state,
        &okapi_engine::credentials::oauth::OAuthKey {
            channel_key_id: key,
            provider: &row.provider,
            token_url,
            proxy_url: proxy.as_deref(),
        },
        &plain,
    )
    .await
    .map_err(|error| {
        AppError::new(StatusCode::BAD_GATEWAY, codes::UPSTREAM_ERROR).with_param(error.error_code())
    })?;
    audit(
        &state,
        &actor,
        "channel.oauth_refresh",
        &channel.to_string(),
        json!({"channel_key_id":key, "expires_at":credential.expires_at}),
    )
    .await;
    Ok(Json(json!({"ok":true, "expires_at":credential.expires_at})))
}
