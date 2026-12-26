//! Team 层验收（§6.1 定案）：建团（owner 自动入团）→ 加成员（限额）→
//! 成员自助发团 key → 请求扣团钱包 → 结算累计月度消费 → 超限拒绝 →
//! 分账端点 → 非成员越权拒绝。依赖 .env（scripts/dev-deps.sh up）。

use axum::response::IntoResponse;
use axum::routing::post;
use okapi_console as console;
use okapi_domain::Money;
use okapi_gateway as gateway;
use serde_json::{Value, json};
use std::net::SocketAddr;
use uuid::Uuid;

/// 每次调用给一个独一无二的来源 IP。
///
/// login / register / totp / redeem 都过 `critical_rate_guard`（每 IP 5～10 次/分，对齐
/// new-api rc.24）。此前测试既不带转发头、服务器也没挂 connect info，识别不到来源 IP 于是
/// 限流整段跳过；现在信任闸以 socket 对端兜底（§14.2），同一条环回地址上的用例会互相把
/// 对方的配额吃掉。逐请求换 IP——真正验限流的用例自己固定同一个 IP。
fn uniq_ip() -> String {
    let h = Uuid::new_v4().simple().to_string();
    format!("2001:db8:{}:{}::1", &h[0..4], &h[4..8])
}

async fn mock_ok(_body: axum::body::Bytes) -> axum::response::Response {
    axum::Json(json!({
        "id":"cmpl","object":"chat.completion",
        "choices":[{"index":0,"message":{"role":"assistant","content":"ok"}}],
        "usage":{"prompt_tokens":100,"completion_tokens":150}
    }))
    .into_response()
}

#[path = "../../../okapi-gateway/tests/support/published_pricing.rs"]
mod published_pricing;

struct TestEnv {
    ledger: okapi_ledger::BalanceLedger,
    console: SocketAddr,
    gateway: SocketAddr,
    model: String,
}

async fn setup() -> TestEnv {
    okapi_store::test_support::assert_isolated();
    let database_url = std::env::var("DATABASE_URL").expect("需要 DATABASE_URL");
    let redis_url = std::env::var("OKAPI_REDIS_URL").expect("需要 OKAPI_REDIS_URL");
    let pg = okapi_store::connect_pg(&database_url).await.unwrap();
    okapi_store::run_migrations(&pg).await.unwrap();

    let suffix = Uuid::new_v4().simple().to_string();
    let model = format!("m-{}", &suffix[..12]);
    okapi_store::provision::create_model_ratio(&pg, &model, "1", "1", "1")
        .await
        .unwrap();

    let mock_app = axum::Router::new().route("/v1/chat/completions", post(mock_ok));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, mock_app).await.unwrap();
    });
    okapi_store::provision::create_channel(
        &pg,
        &format!("tm-{suffix}"),
        "openai",
        &format!("http://{mock}/v1"),
        "mock-credential",
        &[model.as_str()],
        false,
        None,
    )
    .await
    .unwrap();

    let publisher = okapi_store::provision::create_user(&pg, &format!("publisher-{suffix}"))
        .await
        .unwrap();
    published_pricing::publish(&pg, publisher).await;
    let state = gateway::build_state(&database_url, &redis_url, "test-node", None, None)
        .await
        .unwrap();
    let ledger = state.ledger.clone();

    let console_app = console::router(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let console_addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, console_app).await.unwrap();
    });

    let gw_app = gateway::router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, gw_app).await.unwrap();
    });

    TestEnv {
        ledger,
        console: console_addr,
        gateway: gw_addr,
        model,
    }
}

/// 注册 + 登录 → (user_id, session cookie)。
async fn register_login(env: &TestEnv, client: &reqwest::Client) -> (i64, String) {
    let suffix = Uuid::new_v4().simple().to_string();
    let email = format!("tm-{suffix}@ok.test");
    let reg: Value = client
        .post(format!("http://{}/auth/register", env.console))
        .header("x-real-ip", uniq_ip())
        .json(&json!({"email": email, "username": format!("tm-{suffix}"),
            "password": "hunter2-strong"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let user_id = reg["user_id"].as_i64().unwrap();
    let login = client
        .post(format!("http://{}/auth/login", env.console))
        .header("x-real-ip", uniq_ip())
        .json(&json!({"email": email, "password": "hunter2-strong"}))
        .send()
        .await
        .unwrap();
    let cookie = login
        .headers()
        .get(reqwest::header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .unwrap()
        .to_owned();
    (user_id, cookie)
}

/// 返回 (状态码, error_code)。光看状态码不够：限额到点是 429 `member_limit_exceeded`，
/// 而 429 还有 `rate_limited`（分组窗 / 无效 key 反扫）等好几个来源，
/// 只断言 429 的话，哪天限额判错、恰好被别的闸挡下，用例照样绿。
async fn chat(env: &TestEnv, key: &str) -> (u16, String) {
    let resp = reqwest::Client::new()
        .post(format!("http://{}/v1/chat/completions", env.gateway))
        .bearer_auth(key)
        .json(&json!({"model": env.model, "max_tokens": 16,
            "messages": [{"role":"user","content": format!("q-{}", Uuid::new_v4())}]}))
        .send()
        .await
        .unwrap();
    let status = resp.status().as_u16();
    let code = resp
        .json::<Value>()
        .await
        .ok()
        .and_then(|v| v["error"]["code"].as_str().map(str::to_owned))
        .unwrap_or_default();
    (status, code)
}

#[tokio::test]
// 团队全生命周期场景脚本
#[allow(clippy::too_many_lines)]
async fn team_wallet_member_limit_full_cycle() {
    let env = setup().await;
    let client = reqwest::Client::new();

    // owner 建团；bob 加入（月限 $0.0006 = 600 micro，恰好一次请求 500 micro 内）
    let (owner_id, owner_cookie) = register_login(&env, &client).await;
    let (bob_id, bob_cookie) = register_login(&env, &client).await;

    let team: Value = client
        .post(format!("http://{}/api/teams", env.console))
        .header(reqwest::header::COOKIE, &owner_cookie)
        .json(&json!({"name": "acme"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let team_id = team["team_id"].as_i64().unwrap();

    // 团钱包主体 = team 用户：直接 credit
    env.ledger
        .credit(team_id, Money::from_micros(1_000_000))
        .await
        .unwrap();

    // 非成员发团 key：403
    let (_, outsider_cookie) = register_login(&env, &client).await;
    let denied = client
        .post(format!("http://{}/api/teams/{team_id}/keys", env.console))
        .header(reqwest::header::COOKIE, &outsider_cookie)
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(denied.status(), 403);

    let demote = client
        .post(format!(
            "http://{}/api/teams/{team_id}/members",
            env.console
        ))
        .header(reqwest::header::COOKIE, &owner_cookie)
        .json(&json!({"user_id": owner_id, "role": "member"}))
        .send()
        .await
        .unwrap();
    assert_eq!(demote.status(), 403, "owner cannot demote the team owner");

    // 禁止通过 POST /members 强行把非成员拉入团队（必须走邀请确认流，P1-8）
    let forced = client
        .post(format!(
            "http://{}/api/teams/{team_id}/members",
            env.console
        ))
        .header(reqwest::header::COOKIE, &owner_cookie)
        .json(&json!({"user_id": bob_id, "role": "member", "monthly_spend_limit_micro": 600}))
        .send()
        .await
        .unwrap();
    assert_eq!(
        forced.status(),
        404,
        "POST /members 不得直接强拉尚未接受邀请的非成员"
    );

    // 邀请一个不存在的用户：404 + param=invitee
    let missing = client
        .post(format!(
            "http://{}/api/teams/{team_id}/invites",
            env.console
        ))
        .header(reqwest::header::COOKIE, &owner_cookie)
        .json(&json!({"user_id": i64::MAX, "role": "member"}))
        .send()
        .await
        .unwrap();
    assert_eq!(missing.status(), 404);
    let missing: Value = missing.json().await.unwrap();
    assert_eq!(missing["error"]["code"], "not_found");
    assert_eq!(missing["error"]["param"], "invitee");

    // owner 发起邀请给 bob（限额 600 micro）；未确认前 bob 仍不可发团 key，且邀请列表不泄露 username
    let invite_resp = client
        .post(format!(
            "http://{}/api/teams/{team_id}/invites",
            env.console
        ))
        .header(reqwest::header::COOKIE, &owner_cookie)
        .json(&json!({"user_id": bob_id, "role": "member", "monthly_spend_limit_micro": 600}))
        .send()
        .await
        .unwrap();
    assert_eq!(invite_resp.status(), 200);
    let invite_body: Value = invite_resp.json().await.unwrap();
    let invite_id = invite_body["invite_id"].as_i64().unwrap();
    assert_eq!(invite_body["invitee_hint"], format!("#{bob_id}"));
    assert!(invite_body.get("username").is_none());

    // 重复邀请返回 409 team_invite_pending
    let dup_invite = client
        .post(format!(
            "http://{}/api/teams/{team_id}/invites",
            env.console
        ))
        .header(reqwest::header::COOKIE, &owner_cookie)
        .json(&json!({"user_id": bob_id, "role": "member"}))
        .send()
        .await
        .unwrap();
    assert_eq!(dup_invite.status(), 409);

    // 局外人不能代为接受 bob 的邀请（404）
    let steal = client
        .post(format!(
            "http://{}/api/me/team-invites/{invite_id}/accept",
            env.console
        ))
        .header(reqwest::header::COOKIE, &outsider_cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(steal.status(), 404);

    // bob 查看并接受邀请，正式入团
    let my_invites: Value = client
        .get(format!("http://{}/api/me/team-invites", env.console))
        .header(reqwest::header::COOKIE, &bob_cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(my_invites["data"].as_array().unwrap().len(), 1);
    assert_eq!(my_invites["data"][0]["invite_id"], invite_id);

    let accepted = client
        .post(format!(
            "http://{}/api/me/team-invites/{invite_id}/accept",
            env.console
        ))
        .header(reqwest::header::COOKIE, &bob_cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(accepted.status(), 200);

    // 入团后 owner 可通过 POST /members 更新 bob 的配置
    let updated = client
        .post(format!(
            "http://{}/api/teams/{team_id}/members",
            env.console
        ))
        .header(reqwest::header::COOKIE, &owner_cookie)
        .json(&json!({"user_id": bob_id, "role": "member",
            "monthly_spend_limit_micro": 600}))
        .send()
        .await
        .unwrap();
    assert_eq!(updated.status(), 200);
    // bob（member）不能管理成员
    let bob_manage = client
        .post(format!(
            "http://{}/api/teams/{team_id}/members",
            env.console
        ))
        .header(reqwest::header::COOKIE, &bob_cookie)
        .json(&json!({"user_id": bob_id, "role": "admin"}))
        .send()
        .await
        .unwrap();
    assert_eq!(bob_manage.status(), 403);

    // bob 自助发团 key
    let key_resp: Value = client
        .post(format!("http://{}/api/teams/{team_id}/keys", env.console))
        .header(reqwest::header::COOKIE, &bob_cookie)
        .json(&json!({"name": "bob-cli"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let bob_key = key_resp["api_key"].as_str().unwrap();

    // 第一次请求：扣团钱包（(100+150)×1×$2/1M = 500 micro）
    assert_eq!(chat(&env, bob_key).await.0, 200);
    // 结算是后台任务：等团钱包扣款到位
    let mut balance = 0;
    for _ in 0..50 {
        balance = env.ledger.balance(team_id).await.unwrap().as_micros();
        if balance == 1_000_000 - 500 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert_eq!(balance, 1_000_000 - 500, "扣团钱包而非成员个人");

    // 后续请求直至限额生效（软实时：结算后计数，落账前的并发窗口可能多放行 1-2 笔，
    // §6.1 明示语义）；统计实际成功次数
    let mut ok_count: i64 = 1; // 首笔已成功
    let mut denied = (0, String::new());
    for _ in 0..50 {
        let got = chat(&env, bob_key).await;
        if got.0 == 429 {
            denied = got;
            break;
        }
        assert_eq!(
            got.0, 200,
            "非 429 的失败说明限额之外还有别的东西在拦：{got:?}"
        );
        ok_count += 1;
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert_eq!(
        denied,
        (429, "member_limit_exceeded".to_owned()),
        "月度限额必须最终生效，且拦下它的得是限额本身"
    );
    assert!(ok_count >= 2, "限额 600 至少放行 2 笔（每笔 500）");

    // 分账端点：与实际成功笔数一致
    let expected_spend = ok_count * 500;
    let mut usage = Value::Null;
    for _ in 0..50 {
        usage = client
            .get(format!("http://{}/api/teams/{team_id}/usage", env.console))
            .header(reqwest::header::COOKIE, &owner_cookie)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if usage["balance_micro"].as_i64() == Some(1_000_000 - expected_spend) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert_eq!(
        usage["balance_micro"].as_i64().unwrap(),
        1_000_000 - expected_spend,
        "团钱包扣款 = 成功笔数 × 500"
    );
    let bob_row = usage["members"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["member_user_id"].as_i64() == Some(bob_id))
        .expect("分账必须含 bob");
    assert_eq!(
        bob_row["month_spend_micro"].as_i64().unwrap(),
        expected_spend,
        "月度计数与成功笔数一致"
    );
    assert_eq!(bob_row["monthly_spend_limit_micro"], 600);
    assert_eq!(bob_row["role"], "member");

    // 非成员看分账：403
    let denied = client
        .get(format!("http://{}/api/teams/{team_id}/usage", env.console))
        .header(reqwest::header::COOKIE, &outsider_cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(denied.status(), 403);

    // ---- 我所属团队列表（UI 入口；没有它前端无从知道自己在哪些团）----
    let mine: Value = client
        .get(format!("http://{}/api/teams", env.console))
        .header(reqwest::header::COOKIE, &owner_cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let row = mine["data"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["team_id"].as_i64() == Some(team_id))
        .expect("owner 必须看到自己建的团");
    assert_eq!(row["name"], "acme", "展示名须剥掉唯一性后缀");
    assert_eq!(row["role"], "owner");
    assert_eq!(row["member_count"], 2, "owner + bob");
    assert_eq!(
        row["balance_micro"].as_i64().unwrap(),
        1_000_000 - expected_spend,
        "列表余额与分账口径一致"
    );

    // bob 也能看到该团，且角色是 member
    let bob_teams: Value = client
        .get(format!("http://{}/api/teams", env.console))
        .header(reqwest::header::COOKIE, &bob_cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let bob_view = bob_teams["data"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["team_id"].as_i64() == Some(team_id))
        .expect("成员必须看到所属团");
    assert_eq!(bob_view["role"], "member");
    assert_eq!(bob_view["monthly_spend_limit_micro"], 600);

    // 非成员的列表里不含该团（越权可见性）
    let outsider_teams: Value = client
        .get(format!("http://{}/api/teams", env.console))
        .header(reqwest::header::COOKIE, &outsider_cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        !outsider_teams["data"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["team_id"].as_i64() == Some(team_id)),
        "非成员不得在列表中看到该团"
    );

    // 无会话（仅 API key 单轨）访问：401——前端据此降级提示改用邮箱密码登录
    let no_session = client
        .get(format!("http://{}/api/teams", env.console))
        .send()
        .await
        .unwrap();
    assert_eq!(no_session.status(), 401);
}
