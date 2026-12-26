//! 通用 OAuth2/OIDC 登录（IMPLEMENTATION §6.4）：配置驱动 authorization-code 流。
//! settings.oauth_providers = [{code, client_id, client_secret, authorize_url?, token_url?,
//! userinfo_url?, scopes?, subject_field?, display_field?}]；
//! github/discord/linuxdo 有内置预设（只需 client_id/secret）。
//! state 走 Redis 一次性键（10min）；首登自动注册 + 绑定 (provider, subject)，
//! 成功后发 web session（前端经 /auth/keys 兑 key，保持 key 单轨）。

use super::query::Query;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use okapi_kernel::error::AppError;
use okapi_kernel::extract::Path;
use okapi_kernel::state::CoreState;
use okapi_providers::PassUpstream;
use okapi_providers::custom_pass::{PassRequest, PassResponse};
use rand::RngExt;
use rand::distr::Alphanumeric;
use serde::Deserialize;
use serde_json::{Value, json};

const STATE_TTL_SECS: i64 = 600;

#[derive(Clone, Deserialize)]
struct ProviderCfg {
    code: String,
    client_id: String,
    client_secret: String,
    #[serde(default)]
    authorize_url: Option<String>,
    #[serde(default)]
    token_url: Option<String>,
    #[serde(default)]
    userinfo_url: Option<String>,
    #[serde(default)]
    scopes: Option<String>,
    #[serde(default)]
    subject_field: Option<String>,
    #[serde(default)]
    display_field: Option<String>,
}

/// 内置预设（authorize/token/userinfo/scopes/字段名）。
fn preset(
    code: &str,
) -> Option<(
    &'static str,
    &'static str,
    &'static str,
    &'static str,
    &'static str,
    &'static str,
)> {
    match code {
        "github" => Some((
            "https://github.com/login/oauth/authorize",
            "https://github.com/login/oauth/access_token",
            "https://api.github.com/user",
            "read:user",
            "id",
            "login",
        )),
        "discord" => Some((
            "https://discord.com/oauth2/authorize",
            "https://discord.com/api/oauth2/token",
            "https://discord.com/api/users/@me",
            "identify",
            "id",
            "username",
        )),
        "linuxdo" => Some((
            "https://connect.linux.do/oauth2/authorize",
            "https://connect.linux.do/oauth2/token",
            "https://connect.linux.do/api/user",
            "read",
            "id",
            "username",
        )),
        _ => None,
    }
}

struct ResolvedProvider {
    code: String,
    client_id: String,
    client_secret: String,
    authorize_url: String,
    token_url: String,
    userinfo_url: String,
    scopes: String,
    subject_field: String,
    display_field: String,
}

async fn load_provider(state: &CoreState, code: &str) -> Result<ResolvedProvider, AppError> {
    let raw = state
        .setting_fresh("oauth_providers")
        .await?
        .ok_or_else(|| AppError::new(StatusCode::NOT_FOUND, "oauth_provider_not_configured"))?;
    let list: Vec<ProviderCfg> = serde_json::from_value(raw).map_err(|_| AppError::internal())?;
    let cfg = list
        .into_iter()
        .find(|p| p.code == code)
        .ok_or_else(|| AppError::new(StatusCode::NOT_FOUND, "oauth_provider_not_configured"))?;
    let fallback = preset(code);
    let pick = |explicit: Option<String>, idx: usize| -> Result<String, AppError> {
        explicit
            .or_else(|| fallback.map(|f| [f.0, f.1, f.2, f.3, f.4, f.5][idx].to_owned()))
            .ok_or_else(|| AppError::bad_request().with_param("oauth_provider_urls"))
    };
    Ok(ResolvedProvider {
        code: cfg.code.clone(),
        client_id: cfg.client_id,
        client_secret: cfg.client_secret,
        authorize_url: pick(cfg.authorize_url, 0)?,
        token_url: pick(cfg.token_url, 1)?,
        userinfo_url: pick(cfg.userinfo_url, 2)?,
        scopes: pick(cfg.scopes, 3)?,
        subject_field: pick(cfg.subject_field, 4)?,
        display_field: pick(cfg.display_field, 5)?,
    })
}

async fn redirect_uri(state: &CoreState, code: &str) -> Result<String, AppError> {
    let base = super::auth_web::site_base_url(state).await?;
    Ok(format!("{base}/auth/oauth/{code}/callback"))
}

/// 授权跳转查询串 / token 交换表单里的值。RFC 3986 允许留在 query 里、表单里也没有特殊含义的字符
/// （`:` `/` `@` 等）原样保留；`% & = + #`、空白和非 ASCII 一律百分号编码。只转 `% & =` 不够：
/// 字面 `+` 会被对端解码成空格（授权码、client_secret 里都可能有）。
fn form_escape(s: &str) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(s.len());
    for byte in s.bytes() {
        if byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'.'
                    | b'_'
                    | b'~'
                    | b':'
                    | b'/'
                    | b'@'
                    | b'!'
                    | b'$'
                    | b'\''
                    | b'('
                    | b')'
                    | b'*'
                    | b','
                    | b';'
                    | b'?'
            )
        {
            out.push(char::from(byte));
        } else {
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

/// GET /auth/oauth/{provider}：302 到 IdP 授权页。
pub async fn start(
    State(state): State<CoreState>,
    Path(code): Path<String>,
    conn: super::auth_web::MaybeConnectInfo,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    super::auth_web::critical_rate_guard(&state, &headers, conn.0.as_ref(), "oauth", 30).await?;
    let provider = load_provider(&state, &code).await?;
    let redirect = redirect_uri(&state, &provider.code).await?;
    let token: String = rand::rng()
        .sample_iter(&Alphanumeric)
        .take(32)
        .map(char::from)
        .collect();
    state.sched.oauth_state_set(&token, STATE_TTL_SECS).await;
    let location = format!(
        "{}?response_type=code&client_id={}&redirect_uri={}&scope={}&state={token}",
        provider.authorize_url,
        form_escape(&provider.client_id),
        form_escape(&redirect),
        form_escape(&provider.scopes),
    );
    let mut response = (StatusCode::FOUND, [(header::LOCATION, location)]).into_response();
    let cookie = state_cookie(&code, &token, super::auth_web::secure_cookie());
    response.headers_mut().insert(
        header::SET_COOKIE,
        cookie.parse().map_err(|_| AppError::bad_request())?,
    );
    Ok(response)
}

fn state_cookie(code: &str, token: &str, secure: bool) -> String {
    let flag = if secure { "; Secure" } else { "" };
    format!(
        "okapi_oauth_{code}={token}{flag}; HttpOnly; SameSite=Lax; Path=/auth/oauth/{code}; Max-Age={STATE_TTL_SECS}"
    )
}

#[derive(Deserialize)]
pub struct CallbackQuery {
    pub code: String,
    pub state: String,
}

/// GET /auth/oauth/{provider}/callback：state 校验 → 换 token → userinfo →
/// 绑定/注册 → session cookie → 302 前端。
// rustfmt 展开后过了 100 行（原先靠写得紧凑压在上限内）；拆分留到改这里的时候做
#[allow(clippy::too_many_lines)]
pub async fn callback(
    State(state): State<CoreState>,
    State(pass): State<PassUpstream>,
    Path(code): Path<String>,
    conn: super::auth_web::MaybeConnectInfo,
    headers: HeaderMap,
    Query(q): Query<CallbackQuery>,
) -> Result<Response, AppError> {
    super::auth_web::critical_rate_guard(&state, &headers, conn.0.as_ref(), "oauth", 30).await?;
    let cookie_name = format!("okapi_oauth_{code}=");
    let bound = headers
        .get(header::COOKIE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| {
            v.split(';')
                .map(str::trim)
                .find_map(|v| v.strip_prefix(&cookie_name))
        });
    if bound != Some(q.state.as_str()) || !state.sched.oauth_state_take(&q.state).await {
        super::audit::record_event(
            &state,
            "anon",
            "user.login_failed",
            &format!("oauth:{code}"),
            json!({
                "method": "oauth",
                "provider": code,
                "reason": "oauth_state_invalid",
            }),
            None,
        )
        .await;
        return Err(AppError::unauthorized("oauth_state_invalid"));
    }
    let provider = load_provider(&state, &code).await?;
    let redirect = redirect_uri(&state, &provider.code).await?;

    // authorization code → access_token
    let body = format!(
        "grant_type=authorization_code&code={}&client_id={}&client_secret={}&redirect_uri={}",
        form_escape(&q.code),
        form_escape(&provider.client_id),
        form_escape(&provider.client_secret),
        form_escape(&redirect),
    );
    let token_resp = fetch_json(
        &state,
        &pass,
        PassRequest {
            method: axum::http::Method::POST,
            url: provider.token_url.clone(),
            auth_header: "accept".to_owned(),
            auth_value: "application/json".to_owned(),
            content_type: Some("application/x-www-form-urlencoded".to_owned()),
            body: bytes::Bytes::from(body),
            proxy_url: None,
            extra_headers: Vec::new(),
        },
    )
    .await?;
    let access_token = token_resp
        .get("access_token")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::unauthorized("oauth_token_exchange_failed"))?
        .to_owned();

    // userinfo
    let userinfo = fetch_json(
        &state,
        &pass,
        PassRequest {
            method: axum::http::Method::GET,
            url: provider.userinfo_url.clone(),
            auth_header: "authorization".to_owned(),
            auth_value: format!("Bearer {access_token}"),
            content_type: None,
            body: bytes::Bytes::new(),
            proxy_url: None,
            extra_headers: Vec::new(),
        },
    )
    .await?;
    let subject = userinfo
        .get(&provider.subject_field)
        .map(|v| match v {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        })
        .filter(|s| !s.is_empty() && s != "null")
        .ok_or_else(|| AppError::unauthorized("oauth_userinfo_missing_subject"))?;
    let display = userinfo
        .get(&provider.display_field)
        .and_then(Value::as_str)
        .unwrap_or(&subject)
        .to_owned();

    let reg_policy = super::registration::RegistrationPolicy::load(&state).await?;
    let email = userinfo.get("email").and_then(Value::as_str);
    let allow_registration = oauth_registration_error(&reg_policy, email).is_none();
    let user_id = match okapi_store::identity::link_oauth_user_checked(
        &state.pg,
        &provider.code,
        &subject,
        &display,
        allow_registration,
    )
    .await?
    {
        okapi_store::identity::OAuthLinkOutcome::Existing(id)
        | okapi_store::identity::OAuthLinkOutcome::Created(id) => id,
        okapi_store::identity::OAuthLinkOutcome::UserDisabled => {
            let target: String = format!("oauth:{}:{subject}", provider.code)
                .chars()
                .take(128)
                .collect();
            super::audit::record_event(
                &state,
                "anon",
                "user.login_failed",
                &target,
                json!({
                    "method": "oauth",
                    "provider": provider.code,
                    "subject": subject,
                    "reason": "user_disabled",
                }),
                None,
            )
            .await;
            return Err(AppError::unauthorized(okapi_api::codes::KEY_DISABLED));
        }
        okapi_store::identity::OAuthLinkOutcome::RegistrationClosed => {
            let err = oauth_registration_error(&reg_policy, email)
                .unwrap_or_else(|| AppError::new(StatusCode::FORBIDDEN, "registration_closed"));
            return Err(err);
        }
    };

    // web session（含会话数上限裁剪，§11.37）+ 回前端（?oauth=done 触发兑 key）
    let ip = okapi_kernel::clients::detect_client_ip(&headers);
    audit_oauth_login(
        &state,
        user_id,
        &provider.code,
        &subject,
        &display,
        ip.as_deref(),
        &headers,
    )
    .await;
    let sid = super::auth_web::open_web_session(&state, user_id, ip.as_deref(), &headers).await;
    let mut resp = (
        StatusCode::FOUND,
        [(header::LOCATION, "/?oauth=done".to_owned())],
    )
        .into_response();
    if let Ok(value) = axum::http::HeaderValue::from_str(&super::auth_web::session_cookie(&sid)) {
        resp.headers_mut().insert(header::SET_COOKIE, value);
    }
    Ok(resp)
}

fn oauth_registration_error(
    policy: &super::registration::RegistrationPolicy,
    email: Option<&str>,
) -> Option<AppError> {
    match policy.mode {
        super::registration::RegisterMode::Closed => {
            return Some(AppError::new(StatusCode::FORBIDDEN, "registration_closed"));
        }
        super::registration::RegisterMode::InviteOnly => {
            return Some(AppError::new(StatusCode::FORBIDDEN, "invite_required"));
        }
        super::registration::RegisterMode::Open => {}
    }
    if policy.email_domain_mode != super::registration::DomainMode::Any
        && !email.is_some_and(|addr| policy.domain_allowed(addr))
    {
        return Some(AppError::new(
            StatusCode::FORBIDDEN,
            "email_domain_rejected",
        ));
    }
    None
}

async fn audit_oauth_login(
    state: &CoreState,
    user_id: i64,
    provider: &str,
    subject: &str,
    display: &str,
    ip: Option<&str>,
    headers: &HeaderMap,
) {
    let ua = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.chars().take(200).collect::<String>());
    let target: String = format!("oauth:{provider}:{subject}")
        .chars()
        .take(128)
        .collect();
    super::audit::record_event(
        state,
        &format!("user:{user_id}"),
        "user.login",
        &target,
        json!({
            "method": "oauth",
            "provider": provider,
            "subject": subject,
            "display": display,
            "ip": ip,
            "ua": ua,
            "reason": Value::Null,
        }),
        None,
    )
    .await;
}

/// 经 PassUpstream 请求并解析 JSON（token/userinfo 共用）。
async fn fetch_json(
    state: &CoreState,
    pass: &PassUpstream,
    req: PassRequest,
) -> Result<Value, AppError> {
    okapi_kernel::ssrf::validate_url(&state.pg, &req.url).await?;
    match pass.probe(req).await {
        Ok(PassResponse::Ok { stream, .. }) => {
            let buf = super::outbound_body::collect(stream, 1024 * 1024).await?;
            serde_json::from_slice(&buf)
                .map_err(|_| AppError::unauthorized("oauth_upstream_not_json"))
        }
        Ok(PassResponse::ErrStatus { status, .. }) => {
            Err(AppError::unauthorized("oauth_upstream_error")
                .with_param(format!("status_{status}")))
        }
        Err(_) => Err(AppError::unauthorized("oauth_upstream_unreachable")),
    }
}

/// GET /auth/oauth-providers：可用登录方式（仅 code 列表，公开）。
pub async fn list_providers(State(state): State<CoreState>) -> Result<axum::Json<Value>, AppError> {
    let raw = state.setting_fresh("oauth_providers").await?;
    let codes: Vec<String> = raw
        .and_then(|v| serde_json::from_value::<Vec<ProviderCfg>>(v).ok())
        .map(|list| list.into_iter().map(|p| p.code).collect())
        .unwrap_or_default();
    Ok(axum::Json(serde_json::json!({ "providers": codes })))
}

#[cfg(test)]
mod cookie_tests {
    use super::*;
    #[test]
    fn oauth_state_uses_the_same_http_escape_hatch() {
        for secure in [true, false] {
            let cookie = state_cookie("provider", "state", secure);
            assert_eq!(cookie.contains("; Secure"), secure);
            assert!(cookie.contains("HttpOnly; SameSite=Lax; Path=/auth/oauth/provider"));
        }
    }
}

#[cfg(test)]
mod form_tests {
    #[test]
    fn form_values_survive_plus_spaces_and_reserved_characters() {
        assert_eq!(
            super::form_escape("a+b c&d=e%f#g"),
            "a%2Bb%20c%26d%3De%25f%23g"
        );
        assert_eq!(super::form_escape("https://x/cb"), "https://x/cb");
        assert_eq!(super::form_escape("AZaz09-._~"), "AZaz09-._~");
        assert_eq!(super::form_escape("码"), "%E7%A0%81");
    }

    #[test]
    fn oauth_registration_policy_blocks_closed_invite_only_and_disallowed_domains() {
        use crate::registration::{DomainMode, RegisterMode, RegistrationPolicy};

        let open = RegistrationPolicy::default();
        assert!(super::oauth_registration_error(&open, None).is_none());

        let closed = RegistrationPolicy {
            mode: RegisterMode::Closed,
            ..RegistrationPolicy::default()
        };
        assert_eq!(
            super::oauth_registration_error(&closed, Some("a@example.com"))
                .unwrap()
                .code,
            "registration_closed"
        );

        let invite_only = RegistrationPolicy {
            mode: RegisterMode::InviteOnly,
            ..RegistrationPolicy::default()
        };
        assert_eq!(
            super::oauth_registration_error(&invite_only, Some("a@example.com"))
                .unwrap()
                .code,
            "invite_required"
        );

        let allowlist = RegistrationPolicy {
            email_domain_mode: DomainMode::Allowlist,
            email_domains: vec!["corp.example".into()],
            ..RegistrationPolicy::default()
        };
        assert_eq!(
            super::oauth_registration_error(&allowlist, None)
                .unwrap()
                .code,
            "email_domain_rejected"
        );
        assert_eq!(
            super::oauth_registration_error(&allowlist, Some("u@other.example"))
                .unwrap()
                .code,
            "email_domain_rejected"
        );
        assert!(super::oauth_registration_error(&allowlist, Some("u@corp.example")).is_none());
    }
}
