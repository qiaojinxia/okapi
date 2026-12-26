//! 用 `claude.ai` 网页登录态 `sessionKey`（`sk-ant-sid01-…` / `sk-ant-sid02-…`）自动完成 OAuth 授权。
//!
//! 链路对齐 Sub2API `CookieAuth` / `SetupTokenCookieAuth`：
//! 1. `GET {web_base}/api/organizations`（Chrome TLS/H2 + `Cookie: sessionKey=…`）选出订阅组织 UUID；
//! 2. `POST {web_base}/v1/oauth/{org_uuid}/authorize` 静默同意并拿到回调里的 `code`（校验 `state`）；
//! 3. 复用 `anthropic_max::exchange` 换取标准 `OAuthCredential`（不再在换码体传 `expires_in`）。
//!
//! `sessionKey` 仅在内存里使用一次，绝不落库、不进日志或错误文案。

use super::{CLIENT_ID, REDIRECT_URI, REFRESH_SCOPE, TOKEN_URL, json_body};
use crate::account::{SessionAuthContext, SessionAuthError, SessionAuthMode};
use crate::error::UpstreamError;
use crate::oauth::{Pkce, Tokens};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;

pub const WEB_BASE_URL: &str = "https://claude.ai";
pub const SESSION_KEY_PREFIX: &str = "sk-ant-sid";
/// 内部 Cookie 授权不申请 Console 专属的 `org:create_api_key`（对齐 Sub2API `ScopeAPI`），
/// 否则订阅组织会在 `/v1/oauth/{org}/authorize` 直接 400 拒收。
pub const SESSION_OAUTH_SCOPE: &str = REFRESH_SCOPE;
pub const SETUP_TOKEN_SCOPE: &str = "user:inference";

const SESSION_AUTH_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_SESSION_KEY_LEN: usize = 512;
const CHROME_USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) \
    AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";
const CHROME_SEC_CH_UA: &str =
    "\"Chromium\";v=\"134\", \"Not:A-Brand\";v=\"24\", \"Google Chrome\";v=\"134\"";

/// 从裸值、`sessionKey=…`（含 RFC 6265 引号值）或整串浏览器 `Cookie:` 头中抽出并校验 `sk-ant-sid01-…` / `sk-ant-sid02-…`。
pub fn normalize_session_key(raw: &str) -> Result<&str, SessionAuthError> {
    let mut text = raw.trim();
    if let Some(rest) = strip_prefix_ignore_ascii_case(text, "cookie:") {
        text = rest.trim();
    }
    let extracted = if text.contains(';') {
        text.split(';')
            .find_map(|part| {
                let (name, value) = part.split_once('=')?;
                name.trim()
                    .eq_ignore_ascii_case("sessionkey")
                    .then(|| strip_cookie_quotes(value))
                    .filter(|v| !v.is_empty())
            })
            .ok_or(SessionAuthError::InvalidFormat)?
    } else if let Some(rest) = strip_prefix_ignore_ascii_case(text, "sessionkey=") {
        strip_cookie_quotes(rest)
    } else {
        strip_cookie_quotes(text)
    };
    if !is_valid_session_key(extracted) {
        return Err(SessionAuthError::InvalidFormat);
    }
    Ok(extracted)
}

fn strip_cookie_quotes(value: &str) -> &str {
    let trimmed = value.trim();
    trimmed
        .strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'))
        .map_or(trimmed, str::trim)
}

fn strip_prefix_ignore_ascii_case<'a>(input: &'a str, prefix: &str) -> Option<&'a str> {
    let head = input.get(..prefix.len())?;
    head.eq_ignore_ascii_case(prefix)
        .then(|| &input[prefix.len()..])
}

/// 校验形如 `sk-ant-sid01-…` / `sk-ant-sid02-…`（两位版本号 + 非空可见 ASCII、无分号防头注入）。
fn is_valid_session_key(key: &str) -> bool {
    if key.len() > MAX_SESSION_KEY_LEN {
        return false;
    }
    let Some(rest) = key.strip_prefix(SESSION_KEY_PREFIX) else {
        return false;
    };
    let bytes = rest.as_bytes();
    if bytes.len() < 4
        || !bytes[0].is_ascii_digit()
        || !bytes[1].is_ascii_digit()
        || bytes[2] != b'-'
    {
        return false;
    }
    key.bytes().all(|b| b.is_ascii_graphic() && b != b';')
}

/// 用 `sessionKey` 自动跑完组织发现 → 静默授权 → 换码。
pub async fn authorize(ctx: SessionAuthContext<'_>) -> Result<Tokens, SessionAuthError> {
    let session_key = normalize_session_key(ctx.session_key)?;
    let pkce = Pkce::generate()?;
    let web_base = ctx
        .web_base_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(WEB_BASE_URL)
        .trim_end_matches('/');
    let browser = ctx.http.browser_session(ctx.proxy_url)?;
    let org_uuid = fetch_organization_uuid(
        ctx.http,
        &browser,
        web_base,
        session_key,
        ctx.organization_uuid,
    )
    .await?;
    let scope = match ctx.mode {
        SessionAuthMode::Oauth => SESSION_OAUTH_SCOPE,
        SessionAuthMode::SetupToken => SETUP_TOKEN_SCOPE,
    };
    let code = request_authorization_code(
        ctx.http,
        &browser,
        web_base,
        session_key,
        &org_uuid,
        scope,
        &pkce,
    )
    .await?;
    #[allow(clippy::drop_non_drop)]
    drop(browser);
    let token_url = ctx
        .token_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(TOKEN_URL);
    // 对齐 Sub2API（2026-06-23 5bd9368a）：Setup Token 换码不再传 `expires_in`，
    // 由上游按授权码绑定的 `user:inference` scope 签发长效令牌。
    let mut tokens =
        super::exchange(ctx.http, token_url, &code, &pkce.verifier, ctx.proxy_url).await?;
    if ctx.mode == SessionAuthMode::SetupToken && tokens.scope.is_none() {
        tokens.scope = Some(SETUP_TOKEN_SCOPE.to_owned());
    }
    Ok(tokens)
}

#[derive(Deserialize)]
struct Organization {
    uuid: String,
    #[serde(default)]
    capabilities: Vec<String>,
}

async fn fetch_organization_uuid(
    http: &crate::http::HttpPool,
    browser: &crate::client_tls::BoringSession,
    web_base: &str,
    session_key: &str,
    requested_org: Option<&str>,
) -> Result<String, SessionAuthError> {
    let url = reqwest::Url::parse(&format!("{web_base}/api/organizations"))
        .map_err(|e| UpstreamError::Channel(e.to_string()))?;
    let resp = send_browser(
        http,
        browser,
        reqwest::Method::GET,
        url,
        web_base,
        session_key,
        None,
    )
    .await?;
    let status = resp.status().as_u16();
    let headers = resp.headers().clone();
    let bytes = crate::openai::response_bytes(resp, Some(crate::limits::MAX_BODY)).await?;
    if !(200..300).contains(&status) {
        return Err(classify_web_error(status, &headers, &bytes));
    }
    let orgs: Vec<Organization> = serde_json::from_slice(&bytes)
        .map_err(|_| SessionAuthError::AuthorizeFailed("invalid_organizations_json".into()))?;
    select_organization(&orgs, requested_org).ok_or(SessionAuthError::OrganizationNotFound)
}

/// 多组织账号优先选带 `chat` 能力的订阅组织（避开纯 API Console 组织），否则退回首个非空 UUID。
fn select_organization(orgs: &[Organization], requested: Option<&str>) -> Option<String> {
    let valid = |o: &&Organization| !o.uuid.trim().is_empty();
    if let Some(target) = requested.map(str::trim).filter(|s| !s.is_empty()) {
        return orgs
            .iter()
            .filter(valid)
            .find(|o| o.uuid.trim() == target)
            .map(|o| o.uuid.trim().to_owned());
    }
    orgs.iter()
        .filter(valid)
        .find(|o| {
            o.capabilities
                .iter()
                .any(|c| c.eq_ignore_ascii_case("chat"))
        })
        .or_else(|| orgs.iter().find(valid))
        .map(|o| o.uuid.trim().to_owned())
}

async fn request_authorization_code(
    http: &crate::http::HttpPool,
    browser: &crate::client_tls::BoringSession,
    web_base: &str,
    session_key: &str,
    org_uuid: &str,
    scope: &str,
    pkce: &Pkce,
) -> Result<String, SessionAuthError> {
    #[derive(Serialize)]
    struct AuthorizeBody<'a> {
        organization_uuid: &'a str,
        client_id: &'a str,
        response_type: &'a str,
        redirect_uri: &'a str,
        scope: &'a str,
        code_challenge: &'a str,
        code_challenge_method: &'a str,
        state: &'a str,
    }
    let encoded_org = crate::aws_sigv4::uri_encode(org_uuid);
    let url = reqwest::Url::parse(&format!("{web_base}/v1/oauth/{encoded_org}/authorize"))
        .map_err(|e| UpstreamError::Channel(e.to_string()))?;
    let body = json_body(&AuthorizeBody {
        organization_uuid: org_uuid,
        client_id: CLIENT_ID,
        response_type: "code",
        redirect_uri: REDIRECT_URI,
        scope,
        code_challenge: &pkce.challenge,
        code_challenge_method: "S256",
        state: &pkce.verifier,
    })?;
    let resp = send_browser(
        http,
        browser,
        reqwest::Method::POST,
        url,
        web_base,
        session_key,
        Some(body),
    )
    .await?;
    let status = resp.status().as_u16();
    let headers = resp.headers().clone();
    let bytes = crate::openai::response_bytes(resp, Some(crate::limits::MAX_BODY)).await?;
    let redirect_uri = if matches!(status, 302 | 303 | 307) {
        headers
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned)
            .ok_or_else(|| SessionAuthError::AuthorizeFailed("missing_redirect_location".into()))?
    } else if (200..300).contains(&status) {
        let value: Value = serde_json::from_slice(&bytes)
            .map_err(|_| SessionAuthError::AuthorizeFailed("invalid_authorize_json".into()))?;
        value
            .get("redirect_uri")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
            .ok_or_else(|| SessionAuthError::AuthorizeFailed("missing_redirect_uri".into()))?
    } else {
        return Err(classify_web_error(status, &headers, &bytes));
    };
    let (code, returned_state) = extract_code_and_state(web_base, &redirect_uri)?;
    if let Some(state) = returned_state
        && state != pkce.verifier
    {
        return Err(SessionAuthError::AuthorizeFailed("state_mismatch".into()));
    }
    Ok(code)
}

fn extract_code_and_state(
    web_base: &str,
    redirect_uri: &str,
) -> Result<(String, Option<String>), SessionAuthError> {
    let trimmed = redirect_uri.trim();
    let parsed = reqwest::Url::parse(web_base)
        .and_then(|base| base.join(trimmed))
        .or_else(|_| reqwest::Url::parse(trimmed))
        .map_err(|_| SessionAuthError::AuthorizeFailed("invalid_redirect_uri".into()))?;
    let mut code = None;
    let mut state = None;
    for (k, v) in parsed.query_pairs() {
        match k.as_ref() {
            "code" if !v.is_empty() => code = Some(v.into_owned()),
            "state" if !v.is_empty() => state = Some(v.into_owned()),
            _ => {}
        }
    }
    if code.is_none()
        && let Some(fragment) = parsed.fragment()
    {
        for (k, v) in url_form_pairs(fragment) {
            match k {
                "code" if !v.is_empty() => code = Some(v),
                "state" if !v.is_empty() => state = Some(v),
                _ => {}
            }
        }
    }
    let code = code.ok_or_else(|| SessionAuthError::AuthorizeFailed("missing_code".into()))?;
    Ok((code, state))
}

fn url_form_pairs(input: &str) -> Vec<(&str, String)> {
    input
        .split('&')
        .filter_map(|part| {
            let (k, v) = part.split_once('=')?;
            let decoded = percent_encoding::percent_decode_str(v)
                .decode_utf8_lossy()
                .into_owned();
            Some((k, decoded))
        })
        .collect()
}

fn origin_of(web_base: &str) -> String {
    reqwest::Url::parse(web_base).map_or_else(
        |_| web_base.to_owned(),
        |url| url.origin().ascii_serialization(),
    )
}

/// 走 Chrome 外形 BoringSSL/H2 单次会话发往 `claude.ai`：不写 `Connection`/`Host`（RFC 9113 HTTP/2 禁止）；
/// 请求本身经无代理 `probe_client(None)` 构造，避免在 `HttpPool.probe_proxied` 里建用不到的 reqwest 代理池。
async fn send_browser(
    http: &crate::http::HttpPool,
    browser: &crate::client_tls::BoringSession,
    method: reqwest::Method,
    url: reqwest::Url,
    web_base: &str,
    session_key: &str,
    body: Option<String>,
) -> Result<reqwest::Response, UpstreamError> {
    let origin = origin_of(web_base);
    let referer = format!("{origin}/");
    let cookie = format!("sessionKey={session_key}");
    let mut request = http
        .probe_client(None)?
        .request(method, url)
        .timeout(SESSION_AUTH_TIMEOUT)
        .header("user-agent", CHROME_USER_AGENT)
        .header("accept", "application/json, text/plain, */*")
        .header("accept-language", "en-US,en;q=0.9")
        .header("accept-encoding", "gzip, deflate, br, zstd")
        .header("sec-ch-ua", CHROME_SEC_CH_UA)
        .header("sec-ch-ua-mobile", "?0")
        .header("sec-ch-ua-platform", "\"macOS\"")
        .header("sec-fetch-site", "same-origin")
        .header("sec-fetch-mode", "cors")
        .header("sec-fetch-dest", "empty")
        .header("origin", origin)
        .header("referer", referer)
        .header("cookie", cookie);
    if let Some(body) = body {
        request = request
            .header("content-type", "application/json")
            .body(body);
    }
    let request = request
        .build()
        .map_err(|e| UpstreamError::Channel(e.to_string()))?;
    browser.send(request).await
}

/// 区分 Cloudflare 质询拦截、上游客户端校验要求、组织策略拒绝、sessionKey 失效与其他上游状态错误。
fn classify_web_error(
    status: u16,
    headers: &reqwest::header::HeaderMap,
    body: &[u8],
) -> SessionAuthError {
    if is_cloudflare_challenge(status, headers, body) {
        return SessionAuthError::CloudflareBlocked;
    }
    if matches!(status, 400 | 403) && is_client_attestation_required(body) {
        return SessionAuthError::ClientAttestationRequired;
    }
    if status == 401 {
        return SessionAuthError::InvalidSession;
    }
    if status == 403 {
        if is_org_not_allowed(body) {
            return SessionAuthError::OrgNotAllowed;
        }
        if is_session_rejected_json(body) {
            return SessionAuthError::InvalidSession;
        }
    }
    SessionAuthError::Upstream(UpstreamError::Status {
        status,
        body: bytes::Bytes::copy_from_slice(body),
        retry_after_secs: None,
    })
}

fn is_cloudflare_challenge(status: u16, headers: &reqwest::header::HeaderMap, body: &[u8]) -> bool {
    if headers
        .get("cf-mitigated")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.to_ascii_lowercase().contains("challenge"))
    {
        return true;
    }
    if !matches!(status, 403 | 503) {
        return false;
    }
    let is_html = headers
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.to_ascii_lowercase().contains("text/html"));
    let text = String::from_utf8_lossy(&body[..body.len().min(4096)]).to_ascii_lowercase();
    let has_cf_marker = [
        "just a moment",
        "cf-browser-verification",
        "challenge-platform",
        "enable javascript and cookies",
        "attention required! | cloudflare",
    ]
    .iter()
    .any(|marker| text.contains(marker));
    has_cf_marker || (is_html && text.contains("cloudflare"))
}

fn is_client_attestation_required(body: &[u8]) -> bool {
    let text = String::from_utf8_lossy(&body[..body.len().min(2048)]).to_ascii_lowercase();
    text.contains("missing_client_attestation")
        || text.contains("client_attestation_required")
        || text.contains("client_attestation_failed")
}

fn is_org_not_allowed(body: &[u8]) -> bool {
    let text = String::from_utf8_lossy(&body[..body.len().min(2048)]).to_ascii_lowercase();
    text.contains("oauth_org_not_allowed")
        || text.contains("oauth_not_allowed_for_organization")
        || (text.contains("oauth") && text.contains("not allowed"))
}

fn is_session_rejected_json(body: &[u8]) -> bool {
    let Ok(value) = serde_json::from_slice::<Value>(body) else {
        return false;
    };
    let text = value.to_string().to_ascii_lowercase();
    [
        "authentication_error",
        "account_session_invalid",
        "invalid_session",
        "invalid session",
        "invalid authorization",
        "not authenticated",
        "unauthorized",
        "session expired",
        "session_expired",
        "session_revoked",
    ]
    .iter()
    .any(|marker| text.contains(marker))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_sid01_sid02_cookie_kv_and_full_cookie_headers() {
        for (input, expected) in [
            ("sk-ant-sid01-abc123", "sk-ant-sid01-abc123"),
            ("  sk-ant-sid02-xyz_789-0  ", "sk-ant-sid02-xyz_789-0"),
            ("sessionKey=sk-ant-sid02-kv", "sk-ant-sid02-kv"),
            ("Cookie: sessionKey=sk-ant-sid02-hdr", "sk-ant-sid02-hdr"),
            (
                "lastActiveOrg=org-1; sessionKey=sk-ant-sid02-multi; __cf_bm=abc",
                "sk-ant-sid02-multi",
            ),
            (
                "Cookie: a=1; SessionKey=sk-ant-sid01-mixed; b=2",
                "sk-ant-sid01-mixed",
            ),
            ("sessionKey=\"sk-ant-sid02-quoted\"", "sk-ant-sid02-quoted"),
            (
                "Cookie: sessionKey=; sessionKey=\"sk-ant-sid02-after-empty\"; __cf_bm=1",
                "sk-ant-sid02-after-empty",
            ),
        ] {
            assert_eq!(normalize_session_key(input).unwrap(), expected, "{input}");
        }
        for bad in [
            "",
            "sk-ant-oat01-token",
            "sk-ant-ort01-refresh",
            "sk-ant-api03-key",
            "sk-ant-sid02-",
            "sk-ant-sidxx-abc",
            "sk-ant-sid02-has space",
            "sk-ant-sid02-abc\r\nX-Injected: 1",
            "foo=1; bar=2",
        ] {
            assert!(
                matches!(
                    normalize_session_key(bad),
                    Err(SessionAuthError::InvalidFormat)
                ),
                "{bad}"
            );
        }
    }

    #[test]
    fn prefers_chat_capable_organization_unless_explicitly_chosen() {
        let orgs = vec![
            Organization {
                uuid: "org-api".into(),
                capabilities: vec!["api".into()],
            },
            Organization {
                uuid: "org-chat".into(),
                capabilities: vec!["chat".into(), "claude_max".into()],
            },
        ];
        assert_eq!(
            select_organization(&orgs, None).as_deref(),
            Some("org-chat")
        );
        assert_eq!(
            select_organization(&orgs, Some("org-api")).as_deref(),
            Some("org-api")
        );
        assert_eq!(select_organization(&orgs, Some("missing")), None);
        // 无 chat 标记时退回首个有效组织
        let api_only = vec![Organization {
            uuid: "org-only".into(),
            capabilities: vec![],
        }];
        assert_eq!(
            select_organization(&api_only, None).as_deref(),
            Some("org-only")
        );
    }

    #[test]
    fn classifies_cloudflare_challenge_vs_session_invalid_vs_org_policy() {
        let mut cf_headers = reqwest::header::HeaderMap::new();
        cf_headers.insert("cf-mitigated", "challenge".parse().unwrap());
        assert!(matches!(
            classify_web_error(403, &cf_headers, b""),
            SessionAuthError::CloudflareBlocked
        ));

        let mut html_headers = reqwest::header::HeaderMap::new();
        html_headers.insert("content-type", "text/html; charset=utf-8".parse().unwrap());
        assert!(matches!(
            classify_web_error(
                403,
                &html_headers,
                b"<html><title>Just a moment...</title></html>"
            ),
            SessionAuthError::CloudflareBlocked
        ));

        let json_headers = reqwest::header::HeaderMap::new();
        assert!(matches!(
            classify_web_error(401, &json_headers, br#"{"error":"unauthorized"}"#),
            SessionAuthError::InvalidSession
        ));
        assert!(matches!(
            classify_web_error(
                403,
                &json_headers,
                br#"{"error":{"type":"authentication_error","message":"Invalid session"}}"#
            ),
            SessionAuthError::InvalidSession
        ));
        assert!(matches!(
            classify_web_error(
                403,
                &json_headers,
                br#"{"type":"error","error":{"type":"permission_error","message":"Invalid authorization","details":{"error_code":"account_session_invalid","error_visibility":"user_facing"}},"request_id":"req_test"}"#
            ),
            SessionAuthError::InvalidSession
        ));
        assert!(matches!(
            classify_web_error(
                403,
                &json_headers,
                br#"{"error":{"code":"oauth_org_not_allowed"}}"#
            ),
            SessionAuthError::OrgNotAllowed
        ));
        assert!(matches!(
            classify_web_error(
                403,
                &json_headers,
                br#"{"type":"error","error":{"type":"permission_error","message":"OAuth authentication is currently not allowed for this organization.","details":{"error_code":"oauth_not_allowed_for_organization"}}}"#
            ),
            SessionAuthError::OrgNotAllowed
        ));
        assert!(matches!(
            classify_web_error(
                400,
                &json_headers,
                br#"{"type":"error","error":{"type":"invalid_request_error","message":"This request couldn't be completed.","details":{"error_code":"missing_client_attestation"}},"request_id":"req_test"}"#
            ),
            SessionAuthError::ClientAttestationRequired
        ));
    }

    #[test]
    fn extracts_code_and_state_from_absolute_fragment_and_relative_redirects() {
        let (code, state) = extract_code_and_state(
            WEB_BASE_URL,
            "https://platform.claude.com/oauth/code/callback?code=c1&state=s1",
        )
        .unwrap();
        assert_eq!(code, "c1");
        assert_eq!(state.as_deref(), Some("s1"));

        let (code, state) = extract_code_and_state(
            WEB_BASE_URL,
            "/oauth/code/callback?code=rel-code&state=rel-state",
        )
        .unwrap();
        assert_eq!(code, "rel-code");
        assert_eq!(state.as_deref(), Some("rel-state"));

        let (code, state) = extract_code_and_state(
            WEB_BASE_URL,
            "https://platform.claude.com/oauth/code/callback#code=frag-code&state=frag-state",
        )
        .unwrap();
        assert_eq!(code, "frag-code");
        assert_eq!(state.as_deref(), Some("frag-state"));
    }

    #[cfg(feature = "mimic-tls")]
    async fn spawn_mock_oauth_server() -> (String, std::sync::Arc<std::sync::Mutex<Vec<Value>>>) {
        use axum::routing::{get, post};
        use std::sync::{Arc, Mutex};

        let seen = Arc::new(Mutex::new(Vec::<Value>::new()));
        let seen_auth = seen.clone();
        let seen_tok = seen.clone();
        let app = axum::Router::new()
            .route(
                "/api/organizations",
                get(|headers: axum::http::HeaderMap| async move {
                    assert_eq!(
                        headers.get("cookie").and_then(|v| v.to_str().ok()),
                        Some("sessionKey=sk-ant-sid02-mock-key")
                    );
                    axum::Json(serde_json::json!([
                        {"uuid": "org-api", "capabilities": ["api"]},
                        {"uuid": "org-sub", "capabilities": ["chat", "claude_max"]}
                    ]))
                }),
            )
            .route(
                "/v1/oauth/{org}/authorize",
                post(
                    move |axum::extract::Path(org): axum::extract::Path<String>,
                          axum::Json(body): axum::Json<Value>| {
                        let seen_auth = seen_auth.clone();
                        async move {
                            assert_eq!(org, "org-sub");
                            seen_auth.lock().unwrap().push(body.clone());
                            let state = body["state"].as_str().unwrap();
                            let code = if body["scope"] == SETUP_TOKEN_SCOPE {
                                "auth-code-setup"
                            } else {
                                "auth-code-full"
                            };
                            axum::Json(serde_json::json!({
                                "redirect_uri": format!("{REDIRECT_URI}?code={code}&state={state}")
                            }))
                        }
                    },
                ),
            )
            .route(
                "/v1/oauth/token",
                post(move |axum::Json(body): axum::Json<Value>| {
                    let seen_tok = seen_tok.clone();
                    async move {
                        seen_tok.lock().unwrap().push(body.clone());
                        assert!(
                            body.get("expires_in").is_none(),
                            "token exchange payload must omit expires_in"
                        );
                        if body["code"] == "auth-code-setup" {
                            axum::Json(serde_json::json!({
                                "access_token": "sk-ant-oat01-setup",
                                "expires_in": 31_536_000,
                                "account": {"uuid": "acct-1", "email_address": "u@example.com"}
                            }))
                        } else {
                            axum::Json(serde_json::json!({
                                "access_token": "sk-ant-oat01-full",
                                "refresh_token": "sk-ant-ort01-full",
                                "expires_in": 28800,
                                "scope": SESSION_OAUTH_SCOPE,
                                "account": {"uuid": "acct-1", "email_address": "u@example.com"}
                            }))
                        }
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (format!("http://{addr}"), seen)
    }

    #[cfg(feature = "mimic-tls")]
    #[tokio::test]
    async fn full_session_key_flow_handles_oauth_and_setup_token_modes() {
        let (base, seen) = spawn_mock_oauth_server().await;
        let http = crate::http::HttpPool::new().unwrap();
        let token_url = format!("{base}/v1/oauth/token");

        // 1) 标准完整 OAuth 模式
        let full = authorize(SessionAuthContext {
            http: &http,
            session_key: "Cookie: sessionKey=sk-ant-sid02-mock-key; foo=bar",
            mode: SessionAuthMode::Oauth,
            organization_uuid: None,
            web_base_url: Some(&base),
            token_url: Some(&token_url),
            proxy_url: None,
        })
        .await
        .unwrap();
        assert_eq!(full.access_token, "sk-ant-oat01-full");
        assert_eq!(full.refresh_token.as_deref(), Some("sk-ant-ort01-full"));
        assert_eq!(full.expires_in, 28800);
        assert_eq!(full.account_id.as_deref(), Some("acct-1"));
        assert_eq!(full.account_label.as_deref(), Some("u@example.com"));

        // 2) Setup Token 模式
        let setup = authorize(SessionAuthContext {
            http: &http,
            session_key: "sk-ant-sid02-mock-key",
            mode: SessionAuthMode::SetupToken,
            organization_uuid: None,
            web_base_url: Some(&base),
            token_url: Some(&token_url),
            proxy_url: None,
        })
        .await
        .unwrap();
        assert_eq!(setup.access_token, "sk-ant-oat01-setup");
        assert!(setup.refresh_token.is_none());
        assert_eq!(setup.expires_in, 31_536_000);
        assert_eq!(setup.scope.as_deref(), Some(SETUP_TOKEN_SCOPE));

        let calls = seen.lock().unwrap();
        assert_eq!(calls.len(), 4);
        assert_eq!(calls[0]["scope"], SESSION_OAUTH_SCOPE);
        assert!(
            !calls[0]["scope"]
                .as_str()
                .unwrap()
                .contains("org:create_api_key")
        );
        assert!(calls[1].get("expires_in").is_none());
        assert_eq!(calls[2]["scope"], SETUP_TOKEN_SCOPE);
        assert!(calls[3].get("expires_in").is_none());
    }

    #[cfg(feature = "mimic-tls")]
    #[tokio::test]
    async fn rejects_mismatched_state_from_authorize_redirect() {
        use axum::routing::{get, post};

        let app = axum::Router::new()
            .route(
                "/api/organizations",
                get(|| async {
                    axum::Json(serde_json::json!([{"uuid": "org-1", "capabilities": ["chat"]}]))
                }),
            )
            .route(
                "/v1/oauth/org-1/authorize",
                post(|| async {
                    axum::Json(serde_json::json!({
                        "redirect_uri": format!("{REDIRECT_URI}?code=c1&state=wrong-state")
                    }))
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let http = crate::http::HttpPool::new().unwrap();
        let base = format!("http://{addr}");

        let err = authorize(SessionAuthContext {
            http: &http,
            session_key: "sk-ant-sid02-state-test",
            mode: SessionAuthMode::Oauth,
            organization_uuid: None,
            web_base_url: Some(&base),
            token_url: Some(&format!("{base}/v1/oauth/token")),
            proxy_url: None,
        })
        .await
        .unwrap_err();
        assert!(matches!(
            err,
            SessionAuthError::AuthorizeFailed(ref reason) if reason == "state_mismatch"
        ));
    }
}
