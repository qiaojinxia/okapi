//! 控制面鉴权与同源 CSRF 防护：
//! - 携带 API key 头（`Authorization: Bearer` / `x-api-key` / `x-goog-api-key`）时沿用内核鉴权；
//! - 仅携带 `HttpOnly` `okapi_session` Cookie 时直接从 Redis 会话与 PG 加载用户身份，不再要求
//!   前端把持久化 API key 存入 `localStorage`；
//! - 对纯 Cookie 鉴权的状态变更请求（`POST`/`PUT`/`PATCH`/`DELETE`）校验 `Sec-Fetch-Site` 与
//!   `Origin` 同源性，阻断跨站请求伪造（CSRF）。

use axum::body::Body;
use axum::http::{HeaderMap, Method, Request, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use okapi_api::codes;
use okapi_kernel::auth::session_id;
use okapi_kernel::error::AppError;
use okapi_kernel::state::CoreState;
use okapi_store::AuthedKey;
use sha2::{Digest, Sha256};
use std::future::Future;
use std::sync::Arc;

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct ConsoleCred {
    is_key: bool,
    secret: String,
}

tokio::task_local! {
    /// 单次控制台 HTTP 请求生命周期内的鉴权复用槽：由 `admin::authenticate_first` 写入，
    /// 同一任务内下游处理器调用 `authenticate()` / `guard()` 命中同凭证时直接复用
    /// （0 SHA-256 / 0 Redis / 0 PG）。
    static CONSOLE_AUTH: (ConsoleCred, Arc<AuthedKey>);
}

/// 提取当前请求的控制台凭证（与 `authenticate` 同口径：显式 API key 优先，否则 `okapi_session` Cookie）。
pub(crate) fn auth_fingerprint(headers: &HeaderMap) -> Option<ConsoleCred> {
    if let Some(token) = okapi_kernel::auth::extract_token(headers) {
        return Some(ConsoleCred {
            is_key: true,
            secret: token.to_owned(),
        });
    }
    session_id(headers).map(|secret| ConsoleCred {
        is_key: false,
        secret,
    })
}

/// 在当前请求作用域内绑定已完成的控制面鉴权结果，供同请求内的 `guard()` / `authenticate()` 复用。
pub(crate) fn scope_console_auth<F: Future>(
    cred: ConsoleCred,
    key: Arc<AuthedKey>,
    fut: F,
) -> tokio::task::futures::TaskLocalFuture<(ConsoleCred, Arc<AuthedKey>), F> {
    CONSOLE_AUTH.scope((cred, key), fut)
}

pub(crate) fn has_api_key_header(headers: &HeaderMap) -> bool {
    let bearer = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(str::trim)
        .is_some_and(|v| !v.is_empty());
    bearer
        || headers
            .get("x-api-key")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| !v.trim().is_empty())
        || headers
            .get("x-goog-api-key")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| !v.trim().is_empty())
}

/// 控制面统一鉴权：优先走显式 API key；未带 key 时接受有效的 `HttpOnly` `okapi_session` Cookie。
pub(crate) async fn authenticate(
    state: &CoreState,
    headers: &HeaderMap,
) -> Result<Arc<AuthedKey>, AppError> {
    if let Some(cached) = CONSOLE_AUTH
        .try_with(|(cached_cred, key)| {
            let matched = if let Some(token) = okapi_kernel::auth::extract_token(headers) {
                cached_cred.is_key && cached_cred.secret == token
            } else if let Some(sid) = session_id(headers) {
                !cached_cred.is_key && cached_cred.secret == sid
            } else {
                false
            };
            matched.then(|| Arc::clone(key))
        })
        .ok()
        .flatten()
    {
        return Ok(cached);
    }
    if has_api_key_header(headers) {
        return okapi_kernel::auth::authenticate(state, headers).await;
    }
    let Some(sid) = session_id(headers) else {
        return okapi_kernel::auth::authenticate(state, headers).await;
    };
    authenticate_session(state, &sid).await
}

/// 验证浏览器会话并加载活跃用户身份（缓存走 `sess:{sha256(sid)}` + `auth:ver`）。
/// 封禁或软删除用户统一拒绝，避免仅凭残留 Redis 会话继续访问控制面接口。
pub(crate) async fn authenticate_session(
    state: &CoreState,
    sid: &str,
) -> Result<Arc<AuthedKey>, AppError> {
    let hash = hex::encode(Sha256::digest(sid.as_bytes()));
    let cache_key = format!("sess:{hash}");
    // 并发执行会话校验与鉴权缓存读取（2 趟串行 Redis RTT → 1 趟），会话无效/过期仍优先 fail-closed 拒绝。
    let (session_res, (hit, initial_version)) = tokio::join!(
        super::auth_web::session_user(state, sid),
        state.sched.auth_get_with_version(&cache_key),
    );
    let user_id = session_res?;
    let authed = if let Some(hit) = hit.filter(|k| k.user_id == user_id) {
        okapi_kernel::metrics::global().record_auth_cache(true);
        Arc::new(hit)
    } else {
        okapi_kernel::metrics::global().record_auth_cache(false);
        let mut resolved = None;
        let mut prefetched_version = initial_version;
        for _ in 0..3 {
            let version = match prefetched_version.take() {
                Some(v) => Some(v),
                None => state.sched.auth_version(&cache_key).await,
            };
            let found =
                okapi_store::auth::find_user_session_actor(&state.pg, user_id, hash.clone())
                    .await?;
            let Some(found) = found else {
                return Err(AppError::unauthorized(codes::SESSION_EXPIRED));
            };
            if let Some(version) = version {
                if state.sched.auth_version(&cache_key).await != Some(version) {
                    continue;
                }
                state.sched.auth_set(&cache_key, &found, version).await;
            }
            resolved = Some(Arc::new(found));
            break;
        }
        resolved.ok_or_else(|| AppError::new(StatusCode::SERVICE_UNAVAILABLE, codes::OVERLOADED))?
    };
    if authed.user_status != 1 {
        return Err(AppError::unauthorized(codes::KEY_DISABLED));
    }
    Ok(authed)
}

/// 仅失效指定用户的 API key 与 Web 会话鉴权缓存，避免普通用户的订阅/兑换/团队操作冲掉全站缓存。
/// 若 PG 查询键列表失败，则安全回退至全局 `auth_flush`（fail-safe）。
pub(crate) async fn invalidate_user_auth(state: &CoreState, user_id: i64) {
    let mut cache_keys = match okapi_store::auth::user_key_hashes(&state.pg, user_id).await {
        Ok(hashes) => hashes,
        Err(err) => {
            tracing::warn!(user_id, error = %err, "加载用户密钥哈希失败，退回全局 auth_flush");
            state.sched.auth_flush().await;
            return;
        }
    };
    for sid in state.sched.web_session_sids(user_id).await {
        let hash = hex::encode(Sha256::digest(sid.as_bytes()));
        cache_keys.push(format!("sess:{hash}"));
    }
    state.sched.auth_del_many(&cache_keys).await;
}

/// 仅失效某团队下指定成员的团密钥鉴权缓存，禁止普通团队管理触发全局 `auth_flush`。
pub(crate) async fn invalidate_team_member_auth(
    state: &CoreState,
    team_id: i64,
    member_user_id: i64,
) {
    match okapi_store::auth::team_member_key_hashes(&state.pg, team_id, member_user_id).await {
        Ok(hashes) => state.sched.auth_del_many(&hashes).await,
        Err(err) => {
            tracing::warn!(
                team_id,
                member_user_id,
                error = %err,
                "加载团成员密钥哈希失败（依赖 60s TTL 兜底）"
            );
        }
    }
}

/// 委派团密钥或受限个人子密钥只能访问自身对应的单把密钥视图，不得放宽至 `scope=user` 或切换查询他钥。
#[must_use]
pub(crate) fn pinned_portal_key_id(key: &AuthedKey) -> Option<i64> {
    (key.key_id > 0 && (key.member_user_id.is_some() || key.is_restricted())).then_some(key.key_id)
}

/// 计算门户数据接口的有效视图口径：`true` = 钱包主体级（`user`），`false` = 单密钥级（`key`）。
/// - 委派团密钥与受限子密钥恒锁定为单密钥视角（`false`）；
/// - 浏览器主会话（`key_id == 0`）不对应单把密钥，恒为钱包主体视角（`true`）；
/// - 未受限主账户 API key 按请求参数切换。
#[must_use]
pub(crate) fn portal_user_scope(key: &AuthedKey, requested_user_scope: bool) -> bool {
    if pinned_portal_key_id(key).is_some() {
        false
    } else if key.key_id == 0 {
        true
    } else {
        requested_user_scope
    }
}

/// 浏览器 Cookie 写操作同源检查（CSRF 防护）。
///
/// 仅在状态变更方法（`POST`/`PUT`/`PATCH`/`DELETE`）且请求以 `okapi_session` Cookie 鉴权
/// （未携带 API key 头）时生效：
/// - 拒绝 `Sec-Fetch-Site: cross-site` 与 `same-site`（阻断跨站及同主域兄弟子域 CSRF）；
/// - 若存在 `Origin` 头，拒绝与当前 `Host` 不一致的跨源请求。
pub(crate) async fn csrf_guard(request: Request<Body>, next: Next) -> Response {
    if is_csrf_violation(request.method(), request.uri().path(), request.headers()) {
        return AppError::new(StatusCode::FORBIDDEN, codes::PERMISSION_DENIED)
            .with_param("csrf_origin")
            .into_response();
    }
    next.run(request).await
}

fn is_csrf_violation(method: &Method, path: &str, headers: &HeaderMap) -> bool {
    if matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS) {
        return false;
    }
    // 公开第三方支付回调不走浏览器会话鉴权
    if path.starts_with("/pay/callback/") {
        return false;
    }
    if has_api_key_header(headers) || session_id(headers).is_none() {
        return false;
    }
    if headers
        .get("sec-fetch-site")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|site| {
            site.eq_ignore_ascii_case("cross-site") || site.eq_ignore_ascii_case("same-site")
        })
    {
        return true;
    }
    if let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) else {
            return true;
        };
        if !origin_matches_host(origin, host) {
            return true;
        }
    }
    false
}

fn origin_matches_host(origin: &str, host: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(origin) else {
        return false;
    };
    let Some(origin_host) = parsed.host_str() else {
        return false;
    };
    let origin_authority = match parsed.port() {
        Some(port) => format!("{origin_host}:{port}"),
        None => origin_host.to_owned(),
    };
    let normalized_host = host.trim();
    if origin_authority.eq_ignore_ascii_case(normalized_host) {
        return true;
    }
    // 处理 Host 显式带默认端口（:80 / :443）而 Url::port() 省略默认端口的情况
    match (parsed.scheme(), parsed.port()) {
        ("http", None) => format!("{origin_host}:80").eq_ignore_ascii_case(normalized_host),
        ("https", None) => format!("{origin_host}:443").eq_ignore_ascii_case(normalized_host),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn headers_with(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (k, v) in pairs {
            map.insert(
                header::HeaderName::from_bytes(k.as_bytes()).unwrap(),
                HeaderValue::from_str(v).unwrap(),
            );
        }
        map
    }

    #[test]
    fn csrf_guard_blocks_cross_site_cookie_mutations_and_allows_same_origin() {
        let cross_fetch = headers_with(&[
            ("cookie", "okapi_session=abc"),
            ("sec-fetch-site", "cross-site"),
            ("host", "api.example.com"),
        ]);
        assert!(is_csrf_violation(
            &Method::POST,
            "/api/me/keys",
            &cross_fetch
        ));
        assert!(!is_csrf_violation(
            &Method::GET,
            "/api/me/keys",
            &cross_fetch
        ));

        let same_site_subdomain = headers_with(&[
            ("cookie", "okapi_session=abc"),
            ("sec-fetch-site", "same-site"),
            ("host", "api.example.com"),
        ]);
        assert!(is_csrf_violation(
            &Method::POST,
            "/api/me/keys",
            &same_site_subdomain
        ));

        let cross_origin = headers_with(&[
            ("cookie", "okapi_session=abc"),
            ("origin", "https://evil.example"),
            ("host", "api.example.com"),
        ]);
        assert!(is_csrf_violation(
            &Method::DELETE,
            "/api/me/keys/1",
            &cross_origin
        ));

        let same_origin = headers_with(&[
            ("cookie", "okapi_session=abc"),
            ("sec-fetch-site", "same-origin"),
            ("origin", "https://api.example.com"),
            ("host", "api.example.com"),
        ]);
        assert!(!is_csrf_violation(
            &Method::POST,
            "/api/me/keys",
            &same_origin
        ));

        let same_default_port = headers_with(&[
            ("cookie", "okapi_session=abc"),
            ("origin", "https://api.example.com"),
            ("host", "api.example.com:443"),
        ]);
        assert!(!is_csrf_violation(
            &Method::PATCH,
            "/api/me/keys/1",
            &same_default_port
        ));

        let with_bearer = headers_with(&[
            ("cookie", "okapi_session=abc"),
            ("authorization", "Bearer sk-okapi-test"),
            ("origin", "https://evil.example"),
            ("host", "api.example.com"),
        ]);
        assert!(!is_csrf_violation(
            &Method::POST,
            "/api/me/keys",
            &with_bearer
        ));

        let webhook = headers_with(&[
            ("cookie", "okapi_session=abc"),
            ("origin", "https://stripe.com"),
            ("host", "api.example.com"),
        ]);
        for callback in [
            "/pay/callback/stripe",
            "/pay/callback/alipay",
            "/pay/callback/wechat",
        ] {
            assert!(!is_csrf_violation(&Method::POST, callback, &webhook));
        }
    }

    #[test]
    fn portal_scope_pins_restricted_and_delegated_keys_and_widens_cookie_sessions() {
        let base = AuthedKey {
            key_id: 5,
            user_id: 10,
            key_status: 1,
            quota_limited: false,
            user_status: 1,
            role: 1,
            permissions: None,
            pools: vec!["default".into()],
            group_code: "default".into(),
            group_rpm_limit: None,
            group_rph_limit: None,
            multiplier_scaled: 1_000_000,
            rpm_limit: None,
            tpm_limit: None,
            rpd_limit: None,
            daily_token_limit: None,
            daily_quota_micro: None,
            monthly_quota_micro: None,
            max_concurrency: None,
            model_allowlist: None,
            ip_allowlist: None,
            scopes: None,
            expires_at: None,
            member_user_id: None,
            member_monthly_limit_micro: None,
            session_hash: None,
            has_group_override: false,
            has_pool_override: false,
        };
        assert_eq!(pinned_portal_key_id(&base), None);
        assert!(!portal_user_scope(&base, false));
        assert!(portal_user_scope(&base, true));

        let mut cookie = base.clone();
        cookie.key_id = 0;
        assert_eq!(pinned_portal_key_id(&cookie), None);
        assert!(portal_user_scope(&cookie, false));
        assert!(portal_user_scope(&cookie, true));

        let mut restricted = base.clone();
        restricted.rpm_limit = Some(5);
        assert_eq!(pinned_portal_key_id(&restricted), Some(5));
        assert!(!portal_user_scope(&restricted, true));
        assert!(!portal_user_scope(&restricted, false));

        let mut delegated = base;
        delegated.member_user_id = Some(99);
        assert_eq!(pinned_portal_key_id(&delegated), Some(5));
        assert!(!portal_user_scope(&delegated, true));
    }
}
