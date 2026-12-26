//! Setup 初始化向导验收：空库首启创建超管（独立临时库）；
//! 已初始化库恒 409 / needs_setup=false。依赖 .env（scripts/dev-deps.sh up）。

use okapi_console as console;
use okapi_gateway as gateway;
use serde_json::{Value, json};
use std::net::SocketAddr;
use uuid::Uuid;

async fn serve(state: gateway::state::AppState) -> SocketAddr {
    let app = console::router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    addr
}

async fn verify_password_and_user_lifecycle(
    client: &reqwest::Client,
    addr: SocketAddr,
    api_key: &str,
) {
    // 首次绑定邮箱与密码（返回 Set-Cookie 会话）；二次绑定拒绝 409 password_already_set
    let bound = client
        .post(format!("http://{addr}/auth/password/bind"))
        .bearer_auth(api_key)
        .json(&json!({"email": "boss@example.com", "password": "InitialPassword1!"}))
        .send()
        .await
        .unwrap();
    assert_eq!(bound.status(), 200);
    let session_cookie = bound
        .headers()
        .get(reqwest::header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .expect("绑定密码后必须签发会话 Cookie")
        .to_owned();
    let bind_again = client
        .post(format!("http://{addr}/auth/password/bind"))
        .bearer_auth(api_key)
        .json(&json!({"email": "other@example.com", "password": "OtherPassword2!"}))
        .send()
        .await
        .unwrap();
    assert_eq!(bind_again.status(), 409);
    let bind_again_body: Value = bind_again.json().await.unwrap();
    assert_eq!(bind_again_body["error"]["code"], "password_already_set");

    // 持原始 API Key 调用自助改密拒绝 401 session_required；持网页会话 Cookie 允许改密
    let key_change = client
        .post(format!("http://{addr}/auth/password/change"))
        .bearer_auth(api_key)
        .json(
            &json!({"current_password": "InitialPassword1!", "new_password": "ChangedPassword2!"}),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(key_change.status(), 401);
    let key_change_body: Value = key_change.json().await.unwrap();
    assert_eq!(key_change_body["error"]["code"], "session_required");

    let session_change = client
        .post(format!("http://{addr}/auth/password/change"))
        .header(reqwest::header::COOKIE, &session_cookie)
        .json(
            &json!({"current_password": "InitialPassword1!", "new_password": "ChangedPassword2!"}),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(session_change.status(), 200);

    // 超管添加普通用户与管理员用户，并可重置低权限用户密码
    let created_user = client
        .post(format!("http://{addr}/admin/users"))
        .header(reqwest::header::COOKIE, &session_cookie)
        .json(&json!({
            "username": "alice",
            "email": "alice@example.com",
            "password": "AlicePassword1!",
            "role": 1
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(created_user.status(), 200);
    let alice_id = created_user.json::<Value>().await.unwrap()["id"]
        .as_i64()
        .unwrap();

    let created_admin = client
        .post(format!("http://{addr}/admin/users"))
        .header(reqwest::header::COOKIE, &session_cookie)
        .json(&json!({
            "username": "bob-admin",
            "email": "bob@example.com",
            "password": "BobPassword1!",
            "role": 10
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(created_admin.status(), 200);

    let reset_alice = client
        .post(format!("http://{addr}/admin/users/{alice_id}/password"))
        .header(reqwest::header::COOKIE, &session_cookie)
        .json(&json!({"password": "AliceNewPassword2!"}))
        .send()
        .await
        .unwrap();
    assert_eq!(reset_alice.status(), 200);
}

/// 空库全流程：status → 创建 → key 可登录 → 首次绑定账密/改密/管理员建号 → 二次 409。
#[tokio::test]
async fn setup_wizard_on_fresh_database() {
    okapi_store::test_support::assert_isolated();
    let database_url = std::env::var("DATABASE_URL").expect("需要 DATABASE_URL");
    let redis_url = std::env::var("OKAPI_REDIS_URL").expect("需要 OKAPI_REDIS_URL");

    // 独立临时库（不污染共享测试库）
    let admin_pool = okapi_store::connect_pg(&database_url).await.unwrap();
    let db_name = format!("okapi_setup_{}", &Uuid::new_v4().simple().to_string()[..12]);
    // 库名为本测试生成的随机标识符（无注入面），显式审计标注
    sqlx::query(sqlx::AssertSqlSafe(format!(
        r#"CREATE DATABASE "{db_name}""#
    )))
    .execute(&admin_pool)
    .await
    .unwrap();
    let base = database_url.rsplit_once('/').map(|(b, _)| b).unwrap();
    let fresh_url = format!("{base}/{db_name}");

    let fresh = okapi_store::connect_pg(&fresh_url).await.unwrap();
    okapi_store::run_migrations(&fresh).await.unwrap();
    drop(fresh);

    let state = gateway::build_state(&fresh_url, &redis_url, "test-node", None, None)
        .await
        .unwrap();
    let addr = serve(state).await;
    let client = reqwest::Client::new();

    let status = client
        .get(format!("http://{addr}/api/setup/status"))
        .send()
        .await
        .unwrap();
    assert_eq!(status.headers()["x-frame-options"], "DENY");
    assert_eq!(
        status.headers()["content-security-policy"],
        "frame-ancestors 'none'; script-src 'self'; object-src 'none'; base-uri 'self'"
    );
    let status: Value = status.json().await.unwrap();
    assert_eq!(status["needs_setup"], true, "空库必须提示初始化");

    // 本机反代的 socket 不能给转发来的公网客户端授予无令牌初始化资格。
    let remote = client
        .post(format!("http://{addr}/api/setup"))
        .header("x-forwarded-for", "203.0.113.91")
        .json(&json!({"username":"intruder"}))
        .send()
        .await
        .unwrap();
    assert_eq!(remote.status(), 403);
    let remote: Value = remote.json().await.unwrap();
    assert_eq!(remote["error"]["param"], "setup_token_required");

    // An attacker can supply loopback forwarding headers through a local reverse proxy.
    let forged = client
        .post(format!("http://{addr}/api/setup"))
        .header("x-forwarded-for", "127.0.0.1")
        .json(&json!({"username":"intruder"}))
        .send()
        .await
        .unwrap();
    assert_eq!(forged.status(), 403);

    let created: Value = client
        .post(format!("http://{addr}/api/setup"))
        .json(&json!({"username": "boss"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let api_key = created["api_key"].as_str().expect("必须一次性返回明文 key");
    assert!(api_key.starts_with("sk-okapi-"));

    // 新 key 立即可用（超管身份），且此时未设置密码
    let me = client
        .get(format!("http://{addr}/api/me"))
        .bearer_auth(api_key)
        .send()
        .await
        .unwrap();
    assert_eq!(me.status(), 200);
    let me_body: Value = me.json().await.unwrap();
    assert_eq!(me_body["has_password"], false);
    assert_eq!(me_body["has_web_session"], false);

    verify_password_and_user_lifecycle(&client, addr, api_key).await;

    // 二次初始化拒绝
    let again = client
        .post(format!("http://{addr}/api/setup"))
        .json(&json!({"username": "intruder"}))
        .send()
        .await
        .unwrap();
    assert_eq!(again.status(), 409);
    let body: Value = again.json().await.unwrap();
    assert_eq!(body["error"]["code"], "already_initialized");

    let status: Value = client
        .get(format!("http://{addr}/api/setup/status"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(status["needs_setup"], false);

    // 用完即删：临时库不清，跑一天测试就在开发 PG 里留下上百个库
    let _ = sqlx::query(sqlx::AssertSqlSafe(format!(
        r#"DROP DATABASE IF EXISTS "{db_name}" WITH (FORCE)"#
    )))
    .execute(&admin_pool)
    .await;
}

/// 已初始化的共享测试库：status false + POST 409（负路径守卫）。
#[tokio::test]
async fn setup_rejected_on_initialized_database() {
    okapi_store::test_support::assert_isolated();
    let database_url = std::env::var("DATABASE_URL").expect("需要 DATABASE_URL");
    let redis_url = std::env::var("OKAPI_REDIS_URL").expect("需要 OKAPI_REDIS_URL");
    let pg = okapi_store::connect_pg(&database_url).await.unwrap();
    okapi_store::run_migrations(&pg).await.unwrap();
    // 共享库必然已有用户（其他套件创建）；兜底建一个
    okapi_store::provision::create_user(&pg, &format!("seed-{}", Uuid::new_v4().simple()))
        .await
        .unwrap();

    let state = gateway::build_state(&database_url, &redis_url, "test-node", None, None)
        .await
        .unwrap();
    let addr = serve(state).await;
    let resp = reqwest::Client::new()
        .post(format!("http://{addr}/api/setup"))
        .json(&json!({"username": "x"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 409);
}
