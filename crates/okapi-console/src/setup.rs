//! Setup 初始化向导（IMPLEMENTATION §13 M3 前端配套）：
//! 空库首启创建超管 + 首个 API key（明文仅返回一次）。
//! 排他性：事务级表锁保证并发首启只成功一次；已初始化恒 409。
//! 单用户模式（OKAPI_SINGLE_USER_MODE，§6.5）是另一条免注册路径，两者互不依赖。

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use okapi_kernel::error::AppError;
use okapi_kernel::extract::Json as ExtractJson;
use okapi_kernel::state::CoreState;
use rand::RngExt;
use rand::distr::Alphanumeric;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// GET /api/setup/status：users 表空 = 待初始化。
pub async fn status(State(state): State<CoreState>) -> Result<Json<Value>, AppError> {
    if state
        .console_caches
        .has_users
        .load(std::sync::atomic::Ordering::Acquire)
    {
        return Ok(Json(json!({ "needs_setup": false })));
    }
    let has_users = okapi_store::lookups::exists_any_user(&state.pg)
        .await
        .map_err(okapi_store::StoreError::from)?;
    if has_users {
        state
            .console_caches
            .has_users
            .store(true, std::sync::atomic::Ordering::Release);
    }
    Ok(Json(json!({ "needs_setup": !has_users })))
}

#[derive(Deserialize)]
pub struct SetupReq {
    pub username: String,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub setup_token: Option<String>,
}

async fn parse_setup_credentials(
    email: Option<&str>,
    password: Option<&str>,
) -> Result<(Option<String>, Option<String>), AppError> {
    let email = email
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());
    let password = password.filter(|s| !s.is_empty());
    match (email, password) {
        (Some(addr), Some(pass)) => {
            if !super::identifiers::valid_email(&addr) {
                return Err(AppError::bad_request().with_param("email"));
            }
            if pass.len() < 8 {
                return Err(AppError::bad_request().with_param("password"));
            }
            let hash = okapi_store::identity::hash_password_async(pass).await?;
            Ok((Some(addr), Some(hash)))
        }
        (Some(_), None) => Err(AppError::bad_request().with_param("password")),
        (None, Some(_)) => Err(AppError::bad_request().with_param("email")),
        (None, None) => Ok((None, None)),
    }
}

fn setup_authorized(
    setup_token: Option<&str>,
    peer: Option<std::net::SocketAddr>,
    headers: &HeaderMap,
) -> bool {
    let configured = std::env::var("OKAPI_SETUP_TOKEN")
        .ok()
        .filter(|s| !s.trim().is_empty());
    if let Some(expected) = configured {
        setup_token.is_some_and(|provided| {
            provided.len() == expected.len()
                && provided
                    .bytes()
                    .zip(expected.bytes())
                    .fold(0u8, |acc, (a, b)| acc | (a ^ b))
                    == 0
        })
    } else {
        direct_loopback(peer, headers)
    }
}

/// POST /api/setup：创建超管（role=100）与首个 key；若同时传入 email 与 password，
/// 直接写入账号密码并签发 HttpOnly 会话 Cookie，兼顾首启账密登录与 CLI 密钥引导。
pub async fn run(
    State(state): State<CoreState>,
    conn: super::auth_web::MaybeConnectInfo,
    headers: HeaderMap,
    ExtractJson(req): ExtractJson<SetupReq>,
) -> Result<Response, AppError> {
    super::auth_web::critical_rate_guard(&state, &headers, conn.0.as_ref(), "setup", 5).await?;
    if !setup_authorized(req.setup_token.as_deref(), conn.0, &headers) {
        super::audit::record_event(
            &state,
            "anon",
            "system.setup_denied",
            "setup",
            json!({ "reason": "setup_token_required" }),
            None,
        )
        .await;
        return Err(
            AppError::new(StatusCode::FORBIDDEN, okapi_api::codes::PERMISSION_DENIED)
                .with_param("setup_token_required"),
        );
    }
    let username = super::identifiers::normalize_username(&req.username)?;

    let (email, password_hash) =
        parse_setup_credentials(req.email.as_deref(), req.password.as_deref()).await?;

    let secret: String = rand::rng()
        .sample_iter(&Alphanumeric)
        .take(43)
        .map(char::from)
        .collect();
    let token = format!("sk-okapi-{secret}");
    let key_hash = hex::encode(Sha256::digest(token.as_bytes()));
    let key_prefix: String = token.chars().take(16).collect();

    let created = okapi_store::provision::setup_first_admin_with_credentials(
        &state.pg,
        &username,
        email.as_deref(),
        password_hash.as_deref(),
        &key_hash,
        &key_prefix,
    )
    .await?;
    let Some((user_id, key_id)) = created else {
        state
            .console_caches
            .has_users
            .store(true, std::sync::atomic::Ordering::Release);
        return Err(AppError::new(StatusCode::CONFLICT, "already_initialized"));
    };
    state
        .console_caches
        .has_users
        .store(true, std::sync::atomic::Ordering::Release);
    let has_password = password_hash.is_some();
    tracing::warn!(
        user_id,
        has_password,
        "Setup 向导：超管已创建（key 明文仅本次返回）"
    );
    super::audit::record_event(
        &state,
        &format!("admin:{user_id}"),
        "system.setup",
        &user_id.to_string(),
        json!({
            "username": username,
            "email": email,
            "has_password": has_password,
            "key_id": key_id,
            "key_prefix": key_prefix,
        }),
        Some(key_id),
    )
    .await;

    let mut resp = Json(json!({
        "user_id": user_id,
        "key_id": key_id,
        // 唯一一次明文返回（前端提示立即保存）
        "api_key": token,
        "has_web_session": has_password,
    }))
    .into_response();
    if has_password {
        let ip = okapi_kernel::clients::detect_client_ip(&headers)
            .or_else(|| conn.0.as_ref().map(|a| a.ip().to_string()));
        let sid = super::auth_web::open_web_session(&state, user_id, ip.as_deref(), &headers).await;
        if let Ok(value) = axum::http::HeaderValue::from_str(&super::auth_web::session_cookie(&sid))
        {
            resp.headers_mut().insert(header::SET_COOKIE, value);
        }
    }
    Ok(resp)
}

fn direct_loopback(peer: Option<std::net::SocketAddr>, headers: &HeaderMap) -> bool {
    peer.is_some_and(|peer| peer.ip().is_loopback())
        && !headers.keys().any(|name| {
            name.as_str().starts_with("x-forwarded-")
                || matches!(
                    name.as_str(),
                    "forwarded" | "x-real-ip" | "true-client-ip" | "cf-connecting-ip"
                )
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forwarded_loopback_never_grants_bootstrap_access() {
        let local = Some("127.0.0.1:1234".parse().unwrap());
        assert!(direct_loopback(local, &HeaderMap::new()));
        assert!(!direct_loopback(None, &HeaderMap::new()));
        assert!(!direct_loopback(
            Some("203.0.113.1:1234".parse().unwrap()),
            &HeaderMap::new()
        ));
        for name in [
            "forwarded",
            "x-forwarded-for",
            "x-forwarded-host",
            "x-real-ip",
            "cf-connecting-ip",
            "true-client-ip",
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(name, "127.0.0.1".parse().unwrap());
            assert!(!direct_loopback(local, &headers), "{name}");
        }
    }
}
