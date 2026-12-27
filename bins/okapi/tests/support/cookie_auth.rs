//! `POST /admin/channels/oauth/cookie-auth` 端到端集成测试：
//! 用 `sk-ant-sid02-…` 经模拟 `claude.ai` 自动完成组织发现 → 授权码 → 换码建渠道（完整 OAuth 与 Setup Token）、
//! 重新授权指定 key（含账号一致性与 CAS）、Cloudflare/失效/格式错误分类，以及 `sessionKey` 绝不进库或审计。
use super::*;
use axum::routing::get;

#[derive(Clone, Default)]
struct WebAuthMock {
    cloudflare: Arc<std::sync::atomic::AtomicBool>,
    invalid_session: Arc<std::sync::atomic::AtomicBool>,
    account_uuid: Arc<std::sync::Mutex<String>>,
    last_scope: Arc<std::sync::Mutex<Option<String>>>,
}

async fn web_auth_mock() -> (SocketAddr, WebAuthMock) {
    let state = WebAuthMock {
        account_uuid: Arc::new(std::sync::Mutex::new("acct-cookie-1".into())),
        ..Default::default()
    };
    let router = Router::new()
        .route(
            "/api/organizations",
            get(
                |State(mock): State<WebAuthMock>, headers: axum::http::HeaderMap| async move {
                    if mock.cloudflare.load(Ordering::SeqCst) {
                        return (
                            axum::http::StatusCode::FORBIDDEN,
                            [("cf-mitigated", "challenge"), ("content-type", "text/html")],
                            "<html><title>Just a moment...</title></html>",
                        )
                            .into_response();
                    }
                    if mock.invalid_session.load(Ordering::SeqCst) {
                        return (
                            axum::http::StatusCode::UNAUTHORIZED,
                            axum::Json(json!({"error": "unauthorized"})),
                        )
                            .into_response();
                    }
                    let cookie = headers
                        .get("cookie")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or_default();
                    assert!(
                        cookie.starts_with("sessionKey=sk-ant-sid02-"),
                        "unexpected cookie header: {cookie}"
                    );
                    axum::Json(json!([
                        {"uuid": "org-api", "capabilities": ["api"]},
                        {"uuid": "org-chat", "capabilities": ["chat", "claude_max"]}
                    ]))
                    .into_response()
                },
            ),
        )
        .route(
            "/v1/oauth/{org}/authorize",
            post(
                |State(mock): State<WebAuthMock>,
                 axum::extract::Path(org): axum::extract::Path<String>,
                 axum::Json(body): axum::Json<Value>| async move {
                    assert_eq!(org, "org-chat");
                    *mock.last_scope.lock().unwrap() =
                        body["scope"].as_str().map(str::to_owned);
                    let state = body["state"].as_str().unwrap();
                    // 发哪种令牌由授权码绑定的 scope 决定，换码请求里不再带 `expires_in`
                    let code = if body["scope"] == "user:inference" {
                        "cookie-code-setup"
                    } else {
                        "cookie-code-full"
                    };
                    axum::Json(json!({
                        "redirect_uri": format!(
                            "https://platform.claude.com/oauth/code/callback?code={code}&state={state}"
                        )
                    }))
                    .into_response()
                },
            ),
        )
        .route(
            "/v1/oauth/token",
            post(
                |State(mock): State<WebAuthMock>, axum::Json(body): axum::Json<Value>| async move {
                    assert_eq!(body.get("expires_in"), None);
                    let acct = mock.account_uuid.lock().unwrap().clone();
                    if body["code"] == "cookie-code-setup" {
                        axum::Json(json!({
                            "access_token": "sk-ant-oat01-setup-cookie",
                            "expires_in": 31_536_000,
                            "account": {"uuid": acct, "email_address": "setup@example.com"}
                        }))
                        .into_response()
                    } else {
                        assert_eq!(body["code"], "cookie-code-full");
                        axum::Json(json!({
                            "access_token": "sk-ant-oat01-full-cookie",
                            "refresh_token": "sk-ant-ort01-full-cookie",
                            "expires_in": 28_800,
                            "scope": "user:profile user:inference",
                            "account": {"uuid": acct, "email_address": "full@example.com"}
                        }))
                        .into_response()
                    }
                },
            ),
        )
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    (addr, state)
}

#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn cookie_auth_creates_oauth_and_setup_token_channels_and_reauthorizes_safely() {
    let env = setup().await;
    let (web, mock) = web_auth_mock().await;
    let client = reqwest::Client::new();
    let endpoint = format!("http://{}/admin/channels/oauth/cookie-auth", env.console);
    let web_base = format!("http://{web}");
    let token_url = format!("{web_base}/v1/oauth/token");
    let secret = "sk-ant-sid02-super-secret-value-never-stored";

    // 1) 标准完整 OAuth 模式建渠道（带 Cookie: 前缀也自动剥离）
    let created: Value = client
        .post(&endpoint)
        .bearer_auth(&env.admin_token)
        .json(&json!({
            "provider": "anthropic_max",
            "session_key": format!("Cookie: foo=1; sessionKey={secret}; bar=2"),
            "name": format!("cookie-full-{}", env.model),
            "models": [env.model],
            "api_base": format!("http://{}/v1", env.mock),
            "web_base_url": web_base,
            "token_url": token_url,
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let channel_id = created["channel_id"].as_i64().unwrap();
    let key_id = created["channel_key_id"].as_i64().unwrap();
    assert_eq!(created["mode"], "oauth");
    assert_eq!(created["refreshable"], true);
    assert_eq!(created["account_id"], "acct-cookie-1");

    // 凭证落标准 OAuthCredential，且数据库和审计里绝不出现 sessionKey 原文
    let stored: Vec<u8> =
        sqlx::query_scalar("SELECT credential_ciphertext FROM channel_keys WHERE id = $1")
            .bind(key_id)
            .fetch_one(&env.pg)
            .await
            .unwrap();
    // 配了主密钥就必须加密落库；解开后也不带 sessionKey
    let master_key = env.state.master_key.as_deref();
    assert_eq!(
        okapi_store::credential::is_sealed(&stored),
        master_key.is_some()
    );
    assert!(!String::from_utf8_lossy(&stored).contains(secret));
    let plain = okapi_store::credential::open(master_key, &stored).unwrap();
    assert!(!plain.contains(secret));
    let cred = OAuthCredential::parse(&plain).unwrap();
    assert_eq!(cred.access_token, "sk-ant-oat01-full-cookie");
    assert_eq!(cred.refresh_token, "sk-ant-ort01-full-cookie");
    assert!(cred.can_refresh());

    let audit_detail: Value = sqlx::query_scalar(
        "SELECT detail FROM audit_logs WHERE action = 'channel.oauth_cookie_login' AND target = $1 ORDER BY id DESC LIMIT 1",
    )
    .bind(channel_id.to_string())
    .fetch_one(&env.pg)
    .await
    .unwrap();
    assert!(!audit_detail.to_string().contains(secret));

    // 2) Setup Token 模式：仅 user:inference scope、1 年有效期、无 refresh_token
    let setup_resp: Value = client
        .post(&endpoint)
        .bearer_auth(&env.admin_token)
        .json(&json!({
            "provider": "anthropic_max",
            "session_key": secret,
            "mode": "setup_token",
            "name": format!("cookie-setup-{}", env.model),
            "models": [env.model],
            "api_base": format!("http://{}/v1", env.mock),
            "web_base_url": web_base,
            "token_url": token_url,
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(setup_resp["mode"], "setup_token");
    assert_eq!(setup_resp["refreshable"], false);
    assert_eq!(
        mock.last_scope.lock().unwrap().as_deref(),
        Some("user:inference")
    );
    let setup_key_id = setup_resp["channel_key_id"].as_i64().unwrap();
    let setup_stored: Vec<u8> =
        sqlx::query_scalar("SELECT credential_ciphertext FROM channel_keys WHERE id = $1")
            .bind(setup_key_id)
            .fetch_one(&env.pg)
            .await
            .unwrap();
    let setup_plain = okapi_store::credential::open(master_key, &setup_stored).unwrap();
    let setup_cred = OAuthCredential::parse(&setup_plain).unwrap();
    assert!(!setup_cred.can_refresh());
    assert_eq!(setup_cred.scope.as_deref(), Some("user:inference"));

    // 3) 已有失效 key 重新授权：不同账号 409 拒绝，同账号恢复为 active
    sqlx::query("UPDATE channel_keys SET status = 6 WHERE id = $1")
        .bind(key_id)
        .execute(&env.pg)
        .await
        .unwrap();
    *mock.account_uuid.lock().unwrap() = "acct-other-2".into();
    let mismatch = client
        .post(&endpoint)
        .bearer_auth(&env.admin_token)
        .json(&json!({
            "session_key": secret,
            "channel_id": channel_id,
            "channel_key_id": key_id,
            "web_base_url": web_base,
            "token_url": token_url,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(mismatch.status(), 409);
    assert_eq!(
        mismatch.json::<Value>().await.unwrap()["error"]["code"],
        "oauth_account_mismatch"
    );

    *mock.account_uuid.lock().unwrap() = "acct-cookie-1".into();
    let reauth = client
        .post(&endpoint)
        .bearer_auth(&env.admin_token)
        .json(&json!({
            "session_key": secret,
            "channel_id": channel_id,
            "channel_key_id": key_id,
            "web_base_url": web_base,
            "token_url": token_url,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(reauth.status(), 200);
    let status_after: i16 = sqlx::query_scalar("SELECT status FROM channel_keys WHERE id = $1")
        .bind(key_id)
        .fetch_one(&env.pg)
        .await
        .unwrap();
    assert_eq!(status_after, 1);

    // 4) Cloudflare 拦截 / sessionKey 失效 / 格式错误 / 不支持的 provider 精准分流
    mock.cloudflare.store(true, Ordering::SeqCst);
    let cf = client
        .post(&endpoint)
        .bearer_auth(&env.admin_token)
        .json(&json!({
            "session_key": secret,
            "channel_id": channel_id,
            "channel_key_id": key_id,
            "web_base_url": web_base,
            "token_url": token_url,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(cf.status(), 502);
    assert_eq!(
        cf.json::<Value>().await.unwrap()["error"]["code"],
        "oauth_cloudflare_blocked"
    );
    mock.cloudflare.store(false, Ordering::SeqCst);

    mock.invalid_session.store(true, Ordering::SeqCst);
    let invalid = client
        .post(&endpoint)
        .bearer_auth(&env.admin_token)
        .json(&json!({
            "session_key": secret,
            "channel_id": channel_id,
            "channel_key_id": key_id,
            "web_base_url": web_base,
            "token_url": token_url,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(invalid.status(), 400);
    assert_eq!(
        invalid.json::<Value>().await.unwrap()["error"]["code"],
        "oauth_session_key_invalid"
    );

    let bad_format = client
        .post(&endpoint)
        .bearer_auth(&env.admin_token)
        .json(&json!({
            "session_key": "sk-ant-api03-wrong",
            "channel_id": channel_id,
            "channel_key_id": key_id,
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_format.status(), 400);
    assert_eq!(
        bad_format.json::<Value>().await.unwrap()["error"]["code"],
        "oauth_session_key_format"
    );

    let unsupported = client
        .post(&endpoint)
        .bearer_auth(&env.admin_token)
        .json(&json!({
            "provider": "codex",
            "session_key": secret,
            "name": "codex-no-cookie",
            "models": ["gpt-5"],
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(unsupported.status(), 400);
}
