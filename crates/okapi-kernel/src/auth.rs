//! 鉴权（IMPLEMENTATION §11.58）：API key（Bearer / x-api-key / x-goog-api-key）→ 鉴权缓存 → PG 回源；
//! 会话绑定的登录 key 要带着所属会话的 cookie；缺 key / 未命中按来源 IP 计数，超限 429。
//!
//! 只用到各角色共用的状态，三个角色都从这里鉴权。数据面另加的准入（结算积压泄压、key 级 IP 白名单）
//! 在 `gateway::auth::authenticate_data_plane`。
use super::error::AppError;
use super::state::CoreState;
use axum::http::HeaderMap;
use okapi_api::codes;
use okapi_store::AuthedKey;
use sha2::{Digest, Sha256};
use std::future::Future;
use std::sync::Arc;

#[derive(Clone)]
struct CachedRequestAuth {
    token: String,
    outcome: Result<Arc<AuthedKey>, AppError>,
    data_plane_verified: bool,
}

tokio::task_local! {
    /// 单次 HTTP 请求生命周期内的鉴权复用槽：由网关作用域中间件写入，同一任务内下游处理器调用
    /// `authenticate()` / `authenticate_data_plane()` 命中同 `token` 时直接复用结果
    /// （0 SHA-256 / 0 Redis / 0 PG / 不重复做 scope 与 IP 白名单复核）。
    /// 长连接 WebSocket 升级后的帧循环运行在独立 spawn 任务中，不受本槽影响。
    static REQUEST_AUTH: CachedRequestAuth;
    /// 当前请求路径要求的数据面能力作用域（如 `"chat"` / `"embeddings"`），由网关作用域中间件写入，
    /// 供 `authenticate_data_plane` 在未命中已验证复用槽时兜底复核，杜绝中间件与下游处理器提取不同凭证头绕过 scope 检查。
    static REQUIRED_SCOPE: &'static str;
}

/// 从请求头提取 API key 明文（Bearer / `x-api-key` / `x-goog-api-key`）。
#[must_use]
pub fn extract_token(headers: &HeaderMap) -> Option<&str> {
    let bearer = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "));
    // Anthropic 协议客户端（Claude Code 等）用 x-api-key 头；Gemini SDK 用 x-goog-api-key
    // （`?key=` 查询串由 gemini 入口搬进该头）
    bearer
        .or_else(|| headers.get("x-api-key").and_then(|v| v.to_str().ok()))
        .or_else(|| headers.get("x-goog-api-key").and_then(|v| v.to_str().ok()))
        .map(str::trim)
        .filter(|v| !v.is_empty())
}

/// 在当前请求作用域内绑定已完成的鉴权结果，供同一请求链上的 `authenticate()` 直接复用。
pub fn scope_request_auth<F: Future>(
    token: String,
    outcome: Result<Arc<AuthedKey>, AppError>,
    fut: F,
) -> impl Future<Output = F::Output> {
    REQUEST_AUTH.scope(
        CachedRequestAuth {
            token,
            outcome,
            data_plane_verified: false,
        },
        fut,
    )
}

/// 在当前请求作用域内绑定已通过数据面 scope 与 IP 白名单校验的鉴权结果。
pub fn scope_data_plane_auth<F: Future>(
    token: String,
    required: &'static str,
    key: Arc<AuthedKey>,
    fut: F,
) -> impl Future<Output = F::Output> {
    REQUIRED_SCOPE.scope(
        required,
        REQUEST_AUTH.scope(
            CachedRequestAuth {
                token,
                outcome: Ok(key),
                data_plane_verified: true,
            },
            fut,
        ),
    )
}

/// 命中由网关中间件预校验通过的数据面鉴权槽（同明文 token）时直接返回，免重复 SHA-256 / scope / IP 校验。
#[must_use]
pub fn cached_data_plane_auth(headers: &HeaderMap) -> Option<Arc<AuthedKey>> {
    let token = extract_token(headers)?;
    REQUEST_AUTH
        .try_with(|cached| {
            if cached.data_plane_verified && cached.token == token {
                cached.outcome.as_ref().ok().cloned()
            } else {
                None
            }
        })
        .ok()
        .flatten()
}

/// 读取当前请求作用域内绑定的必需能力作用域（无绑定时返回 `None`）。
#[must_use]
pub fn current_required_scope() -> Option<&'static str> {
    REQUIRED_SCOPE.try_with(|s| *s).ok()
}

/// 对已提取出的明文 token 执行完整鉴权。
pub async fn authenticate_token(
    state: &CoreState,
    headers: &HeaderMap,
    token: &str,
) -> Result<Arc<AuthedKey>, AppError> {
    let key_hash = hex::encode(Sha256::digest(token.as_bytes()));
    authenticate_hash(state, headers, &key_hash).await
}

/// Bearer 鉴权：SHA-256(key) → Redis 缓存（auth:key:*，60s + 版本失效）→ PG 回源。
/// 缓存在 Redis 而非进程内：console 的角色/分组变更经 auth:ver 跨进程立即失效
/// （docs/database.md §2.3/§2.4）。
pub async fn authenticate(
    state: &CoreState,
    headers: &HeaderMap,
) -> Result<Arc<AuthedKey>, AppError> {
    let Some(token) = extract_token(headers) else {
        return Err(reject_invalid_key(state, headers).await);
    };

    if let Some(cached) = REQUEST_AUTH
        .try_with(|cached| (cached.token == token).then(|| cached.outcome.clone()))
        .ok()
        .flatten()
    {
        return cached;
    }

    let key_hash = hex::encode(Sha256::digest(token.as_bytes()));
    authenticate_hash(state, headers, &key_hash).await
}

async fn authenticate_hash(
    state: &CoreState,
    headers: &HeaderMap,
    key_hash: &str,
) -> Result<Arc<AuthedKey>, AppError> {
    let (hit, initial_version) = state.sched.auth_get_with_version(key_hash).await;
    let authed = if let Some(hit) = hit {
        crate::metrics::global().record_auth_cache(true);
        Arc::new(hit)
    } else {
        crate::metrics::global().record_auth_cache(false);
        let mut resolved = None;
        let mut prefetched_version = initial_version;
        for _ in 0..3 {
            let version = match prefetched_version.take() {
                Some(v) => Some(v),
                None => state.sched.auth_version(key_hash).await,
            };
            let found = okapi_store::auth::find_key_by_hash(&state.pg, key_hash).await?;
            let Some(found) = found else {
                return Err(reject_invalid_key(state, headers).await);
            };
            if let Some(version) = version {
                if state.sched.auth_version(key_hash).await != Some(version) {
                    continue;
                }
                state.sched.auth_set(key_hash, &found, version).await;
            }
            resolved = Some(Arc::new(found));
            break;
        }
        resolved.ok_or_else(|| {
            AppError::new(
                axum::http::StatusCode::SERVICE_UNAVAILABLE,
                codes::OVERLOADED,
            )
        })?
    };

    if !authed.is_usable(chrono::Utc::now()) {
        return Err(AppError::unauthorized(codes::KEY_DISABLED));
    }
    // 登录 key 跟着登录会话走（§6.4）：请求必须带着它所属会话的 cookie，且会话仍有效（顺带续期）。
    // 会话结束——退出、被踢、全部吊销、改密码、超出在线上限、过期——它随之失效；被偷到别处也用不了。
    if let Some(bound) = authed.session_hash.as_deref() {
        match session_alive(state, headers, bound, authed.user_id).await {
            Ok(true) => {}
            Ok(false) => return Err(AppError::unauthorized(codes::INVALID_API_KEY)),
            // 会话存储不可达是服务端故障：报 503，不伪装成凭证无效把排障引向安全事件
            Err(error) => {
                tracing::error!(%error, "web session store unreachable while authorizing a session-bound key");
                return Err(AppError::new(
                    axum::http::StatusCode::SERVICE_UNAVAILABLE,
                    codes::AUTH_BACKEND_UNAVAILABLE,
                ));
            }
        }
    }
    Ok(authed)
}

/// web 会话 cookie 名（门户 / 管理后台登录后由 `console::auth_web` 下发）。
pub const SESSION_COOKIE: &str = "okapi_session";

/// Cookie 头解析会话 id：控制台按它找会话，网关校验会话绑定的登录 key 时也用。
pub fn session_id(headers: &HeaderMap) -> Option<String> {
    let cookies = headers.get(axum::http::header::COOKIE)?.to_str().ok()?;
    cookies.split(';').find_map(|pair| {
        let (name, value) = pair.trim().split_once('=')?;
        (name == SESSION_COOKIE).then(|| value.to_owned())
    })
}

async fn session_alive(
    state: &CoreState,
    headers: &HeaderMap,
    bound: &str,
    user_id: i64,
) -> Result<bool, fred::error::Error> {
    let Some(sid) = session_id(headers) else {
        return Ok(false);
    };
    if hex::encode(Sha256::digest(sid.as_bytes())) != bound {
        return Ok(false);
    }
    Ok(state.sched.web_session_check(&sid).await? == Some(user_id))
}

/// 无效凭证计数（缺 token / 哈希未命中）。超限改回 429，避免扫 key 打满 401。
/// 鉴权成功后的模型 / IP 白名单失败不计——那是授权，不是猜密钥。
pub async fn reject_invalid_key(state: &CoreState, headers: &HeaderMap) -> AppError {
    let limit = state
        .setting_cached("critical_rate_limits")
        .await
        .as_ref()
        .as_ref()
        .and_then(|v| v.get("invalid_api_key"))
        .and_then(serde_json::Value::as_i64)
        .unwrap_or(60);
    if limit > 0
        && let Some(ip) = super::clients::detect_client_ip(headers)
    {
        let count = state.sched.crit_rate_incr("invalid_api_key", &ip).await;
        if count > limit {
            return AppError::new(
                axum::http::StatusCode::TOO_MANY_REQUESTS,
                codes::RATE_LIMITED,
            )
            .with_param("invalid_api_key");
        }
    }
    AppError::unauthorized(codes::INVALID_API_KEY)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn extract_token_reads_bearer_x_api_key_and_x_goog_api_key_in_order() {
        let mut h = HeaderMap::new();
        assert_eq!(extract_token(&h), None);
        h.insert("x-goog-api-key", HeaderValue::from_static("gk-1"));
        assert_eq!(extract_token(&h), Some("gk-1"));
        h.insert("x-api-key", HeaderValue::from_static("ak-2"));
        assert_eq!(extract_token(&h), Some("ak-2"));
        h.insert("authorization", HeaderValue::from_static("Bearer sk-3"));
        assert_eq!(extract_token(&h), Some("sk-3"));
    }

    #[tokio::test]
    async fn scope_request_auth_reuses_cached_outcome_only_for_matching_token() {
        let err = AppError::unauthorized(codes::KEY_DISABLED);
        let outcome: Result<Arc<AuthedKey>, AppError> = Err(err);
        scope_request_auth("tok-a".to_owned(), outcome, async {
            let hit = REQUEST_AUTH
                .try_with(|c| (c.token == "tok-a").then(|| c.outcome.clone()))
                .ok()
                .flatten();
            assert!(matches!(hit, Some(Err(e)) if e.code == codes::KEY_DISABLED));
            let miss = REQUEST_AUTH
                .try_with(|c| (c.token == "tok-b").then(|| c.outcome.clone()))
                .ok()
                .flatten();
            assert!(miss.is_none());
            let mut h = HeaderMap::new();
            h.insert("authorization", HeaderValue::from_static("Bearer tok-a"));
            assert!(cached_data_plane_auth(&h).is_none());
        })
        .await;
    }
}
