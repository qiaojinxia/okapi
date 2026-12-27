//! /auth/* 自助面验收（§6.4）：注册→登录（cookie 会话）→兑换 key→
//! TOTP 两段式注册→带码登录→登出失效。依赖 .env（scripts/dev-deps.sh up）。

#[path = "../../../okapi-gateway/tests/support/published_pricing.rs"]
mod published_pricing;

use okapi_console as console;
use okapi_gateway as gateway;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::net::SocketAddr;
use uuid::Uuid;

struct TestEnv {
    addr: SocketAddr,
    pg: sqlx::PgPool,
    state: okapi_engine::state::AppState,
}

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

async fn setup() -> TestEnv {
    setup_with_policy(None).await
}

async fn setup_with_policy(policy: Option<Value>) -> TestEnv {
    setup_with(policy, None).await
}

/// 注册策略 / 会话上限经进程内 settings 缓存注入而不写库：其它用例并行注册时不受影响
/// （写共享库里的 registration_policy = closed 会让同时在跑的注册用例莫名 403）。
async fn setup_with(policy: Option<Value>, session_limit: Option<i64>) -> TestEnv {
    okapi_store::test_support::assert_isolated();
    let database_url = std::env::var("DATABASE_URL").expect("需要 DATABASE_URL");
    let redis_url = std::env::var("OKAPI_REDIS_URL").expect("需要 OKAPI_REDIS_URL");
    let pg = okapi_store::connect_pg(&database_url).await.unwrap();
    okapi_store::run_migrations(&pg).await.unwrap();
    let mut state = gateway::build_state(&database_url, &redis_url, "test-node", None, None)
        .await
        .unwrap();
    // TOTP 信封主密钥（测试固定值，直接注入 state）
    state.master_key = Some(std::sync::Arc::from(hex::encode([9u8; 32]).as_str()));
    state
        .settings_cache
        .insert(
            "registration_policy".to_owned(),
            std::sync::Arc::new(policy),
        )
        .await;
    state
        .settings_cache
        .insert(
            "web_session_limit".to_owned(),
            std::sync::Arc::new(session_limit.map(Value::from)),
        )
        .await;
    let app = console::router(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        // 按生产形态挂 connect info：转发头信任闸要拿 socket 对端做锚点（§14.2）
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .await
        .unwrap();
    });
    TestEnv { addr, pg, state }
}

fn cookie_of(resp: &reqwest::Response) -> String {
    resp.headers()
        .get(reqwest::header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .expect("登录必须发会话 cookie")
        .to_owned()
}

/// RFC 6238 本地生成当前码（与服务端同算法，测试专用）。
fn totp_now(secret: &[u8]) -> String {
    totp_at(secret, chrono::Utc::now().timestamp())
}

/// 指定时刻的码：用来造"过期窗口"的错码，验容忍窗没被开得过宽。
fn totp_at(secret: &[u8], unix: i64) -> String {
    use hmac::{Hmac, KeyInit as _, Mac};
    let counter = u64::try_from(unix / 30).unwrap();
    let mut mac = <Hmac<sha1::Sha1>>::new_from_slice(secret).unwrap();
    mac.update(&counter.to_be_bytes());
    let digest = mac.finalize().into_bytes();
    let offset = usize::from(digest[19] & 0x0f);
    let bin = (u32::from(digest[offset]) & 0x7f) << 24
        | u32::from(digest[offset + 1]) << 16
        | u32::from(digest[offset + 2]) << 8
        | u32::from(digest[offset + 3]);
    format!("{:06}", bin % 1_000_000)
}

#[tokio::test]
// 端到端场景脚本：分阶段拆函数割裂 auth 全流程语义
#[allow(clippy::too_many_lines)]
async fn register_login_key_totp_full_flow() {
    let env = setup().await;
    let client = reqwest::Client::new();
    let suffix = Uuid::new_v4().simple().to_string();
    let email = format!("u-{suffix}@ok.test");

    // 注册
    let resp = client
        .post(format!("http://{}/auth/register", env.addr))
        .header("x-real-ip", uniq_ip())
        .json(&json!({"email": email, "username": format!("web-{suffix}"), "password": "hunter2-strong"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200, "{:?}", resp.text().await);

    // 重复邮箱 409
    let dup = client
        .post(format!("http://{}/auth/register", env.addr))
        .header("x-real-ip", uniq_ip())
        .json(&json!({"email": email, "username": format!("web2-{suffix}"), "password": "hunter2-strong"}))
        .send()
        .await
        .unwrap();
    assert_eq!(dup.status(), 409);

    // 错密码 401
    let bad = client
        .post(format!("http://{}/auth/login", env.addr))
        .header("x-real-ip", uniq_ip())
        .json(&json!({"email": email, "password": "wrong-password"}))
        .send()
        .await
        .unwrap();
    assert_eq!(bad.status(), 401);

    // 登录 → cookie
    let login = client
        .post(format!("http://{}/auth/login", env.addr))
        .header("x-real-ip", uniq_ip())
        .json(&json!({"email": email, "password": "hunter2-strong"}))
        .send()
        .await
        .unwrap();
    assert_eq!(login.status(), 200);
    let cookie = cookie_of(&login);

    // 兑换 key → 门户可用（key 单轨打通）
    let key_resp: Value = client
        .post(format!("http://{}/auth/keys", env.addr))
        .header(reqwest::header::COOKIE, &cookie)
        .json(&json!({"name": "cli"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let api_key = key_resp["api_key"].as_str().expect("明文一次返回");
    let me = client
        .get(format!("http://{}/api/me", env.addr))
        .bearer_auth(api_key)
        .send()
        .await
        .unwrap();
    assert_eq!(me.status(), 200, "兑换的 key 必须直接可用");

    let denied = client
        .post(format!("http://{}/auth/totp/enroll", env.addr))
        .header("x-real-ip", uniq_ip())
        .header(reqwest::header::COOKIE, &cookie)
        .json(&json!({"password":"wrong-password"}))
        .send()
        .await
        .unwrap();
    assert_eq!(
        denied.status(),
        401,
        "a stolen session alone cannot bind an authenticator"
    );
    // TOTP 两段式
    let enroll: Value = client
        .post(format!("http://{}/auth/totp/enroll", env.addr))
        .header("x-real-ip", uniq_ip())
        .header(reqwest::header::COOKIE, &cookie)
        .json(&json!({"password":"hunter2-strong"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let otpauth = enroll["otpauth_url"].as_str().unwrap();
    assert!(otpauth.starts_with("otpauth://totp/Okapi:"));
    let secret_b32 = otpauth
        .split("secret=")
        .nth(1)
        .unwrap()
        .split('&')
        .next()
        .unwrap();
    let secret = base32::decode(base32::Alphabet::Rfc4648 { padding: false }, secret_b32).unwrap();
    let pending = enroll["pending"].as_str().unwrap();

    let other_login = client
        .post(format!("http://{}/auth/login", env.addr))
        .header("x-real-ip", uniq_ip())
        .json(&json!({"email":email,"password":"hunter2-strong"}))
        .send()
        .await
        .unwrap();
    assert_eq!(other_login.status(), 200);
    let other_session = cookie_of(&other_login);
    let cross_session = client
        .post(format!("http://{}/auth/totp/confirm", env.addr))
        .header("x-real-ip", uniq_ip())
        .header(reqwest::header::COOKIE, &other_session)
        .json(&json!({"pending":pending,"code":totp_now(&secret)}))
        .send()
        .await
        .unwrap();
    assert_eq!(
        cross_session.status(),
        400,
        "绑定票据仅供发起绑定的会话使用"
    );

    // 错码拒绝
    let bad_code = client
        .post(format!("http://{}/auth/totp/confirm", env.addr))
        .header("x-real-ip", uniq_ip())
        .header(reqwest::header::COOKIE, &cookie)
        .json(&json!({"pending": pending, "code": "000000"}))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_code.status(), 400);

    let confirm = client
        .post(format!("http://{}/auth/totp/confirm", env.addr))
        .header("x-real-ip", uniq_ip())
        .header(reqwest::header::COOKIE, &cookie)
        .json(&json!({"pending": pending, "code": totp_at(&secret,chrono::Utc::now().timestamp()-30)}))
        .send()
        .await
        .unwrap();
    assert_eq!(confirm.status(), 200);
    // 回执明确告诉前端二步验证已开启。此前没有任何用例核对。
    let confirmed: Value = confirm.json().await.unwrap();
    assert_eq!(confirmed, json!({"enabled": true}));

    // 启用后：无码登录 401 totp_required；带码成功
    let no_code = client
        .post(format!("http://{}/auth/login", env.addr))
        .header("x-real-ip", uniq_ip())
        .json(&json!({"email": email, "password": "hunter2-strong"}))
        .send()
        .await
        .unwrap();
    assert_eq!(no_code.status(), 401);
    let body: Value = no_code.json().await.unwrap();
    assert_eq!(body["error"]["code"], "totp_required");

    // 错码 401 totp_invalid（09-08 第十九轮补）：此前只喂过正确的码，
    // 于是"校验恒真"这种把 2FA 变成摆设的实现也能让本用例全绿。
    // 三种错法都试：纯错的、位数不对的、以及**上一个时间窗**的码——
    // 后者最要紧，容忍窗口开得太宽等于把有效期从 30 秒拉长到几分钟。
    let now = chrono::Utc::now().timestamp();
    for (label, code) in [
        ("纯错码", "000000".to_owned()),
        ("位数不对", "1234".to_owned()),
        ("早已过期的窗口", totp_at(&secret, now - 3600)),
    ] {
        let bad = client
            .post(format!("http://{}/auth/login", env.addr))
            .header("x-real-ip", uniq_ip())
            .json(&json!({"email": email, "password": "hunter2-strong",
                "totp_code": code}))
            .send()
            .await
            .unwrap();
        assert_eq!(bad.status(), 401, "{label}不得放行");
        let body: Value = bad.json().await.unwrap();
        assert_eq!(body["error"]["code"], "totp_invalid", "{label}：{body}");
    }
    // 密码错 + 码对：报的仍是 invalid_credentials，不能因为码对了就漏出"密码错了"之外的信息
    let wrong_pw = client
        .post(format!("http://{}/auth/login", env.addr))
        .header("x-real-ip", uniq_ip())
        .json(&json!({"email": email, "password": "not-the-password",
            "totp_code": totp_now(&secret)}))
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_pw.status(), 401);
    let body: Value = wrong_pw.json().await.unwrap();
    assert_eq!(body["error"]["code"], "invalid_credentials", "{body}");

    let login_code = totp_now(&secret);
    let with_code = client
        .post(format!("http://{}/auth/login", env.addr))
        .header("x-real-ip", uniq_ip())
        .json(&json!({"email": email, "password": "hunter2-strong",
            "totp_code": login_code}))
        .send()
        .await
        .unwrap();
    assert_eq!(with_code.status(), 200, "{:?}", with_code.text().await);
    let cookie2 = cookie_of(&with_code);
    let replay = client
        .post(format!("http://{}/auth/login", env.addr))
        .header("x-real-ip", uniq_ip())
        .json(&json!({"email":email,"password":"hunter2-strong","totp_code":totp_now(&secret)}))
        .send()
        .await
        .unwrap();
    assert_eq!(
        replay.status(),
        401,
        "successful TOTP time slices cannot be replayed"
    );
    let overwrite = client
        .post(format!("http://{}/auth/totp/enroll", env.addr))
        .header("x-real-ip", uniq_ip())
        .header(reqwest::header::COOKIE, &cookie2)
        .json(&json!({"password":"hunter2-strong"}))
        .send()
        .await
        .unwrap();
    assert_eq!(
        overwrite.status(),
        409,
        "bound authenticators cannot be overwritten"
    );
    let disable=client.post(format!("http://{}/auth/totp/disable",env.addr)).header("x-real-ip",uniq_ip()).header(reqwest::header::COOKIE,&cookie2).json(&json!({"password":"hunter2-strong","code":totp_at(&secret,chrono::Utc::now().timestamp()+30)})).send().await.unwrap();
    assert_eq!(disable.status(), 200);
    let login_no_totp = client
        .post(format!("http://{}/auth/login", env.addr))
        .header("x-real-ip", uniq_ip())
        .json(&json!({"email":email,"password":"hunter2-strong"}))
        .send()
        .await
        .unwrap();
    assert_eq!(
        login_no_totp.status(),
        200,
        "password and fresh code allow authenticator removal"
    );

    // 登出后会话失效
    client
        .post(format!("http://{}/auth/logout", env.addr))
        .header(reqwest::header::COOKIE, &cookie2)
        .send()
        .await
        .unwrap();
    let after = client
        .post(format!("http://{}/auth/keys", env.addr))
        .header(reqwest::header::COOKIE, &cookie2)
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(after.status(), 401, "登出后会话必须失效");
}

/// 关键接口每 IP 限流（对齐 new-api rc.24）：同 IP 超限 429、换 IP 复位、
/// 无法识别 IP（测试裸 serve 且无 CDN 头）放行不阻断。
#[tokio::test]
async fn critical_rate_limit_guards_login() {
    let env = setup().await;
    let client = reqwest::Client::new();

    // 收紧 login 配额便于断言（其余测试不带 IP 头，天然放行不受影响）
    let database_url = std::env::var("DATABASE_URL").unwrap();
    let pg = okapi_store::connect_pg(&database_url).await.unwrap();
    sqlx::query!(
        r#"INSERT INTO settings (key, value) VALUES ('critical_rate_limits', '{"login": 3}'::jsonb)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"#
    )
    .execute(&pg)
    .await
    .unwrap();

    // 每次跑用唯一 IP，避免 60s 窗口内的历史计数残留
    let suffix = Uuid::new_v4().simple().to_string();
    let ip = format!(
        "198.51.100.{}",
        1 + (u32::from_str_radix(&suffix[..2], 16).unwrap() % 250)
    );
    let bad_login =
        json!({"email": format!("nobody-{suffix}@test.local"), "password": "wrong-password"});

    // 前 3 次：账号不存在 → 401（未触发限流）
    for i in 0..3 {
        let resp = client
            .post(format!("http://{}/auth/login", env.addr))
            .header("x-real-ip", &ip)
            .json(&bad_login)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 401, "第 {} 次应为凭证错误", i + 1);
    }
    // 第 4 次：同 IP 超限 → 429
    let limited = client
        .post(format!("http://{}/auth/login", env.addr))
        .header("x-real-ip", &ip)
        .json(&bad_login)
        .send()
        .await
        .unwrap();
    assert_eq!(limited.status(), 429, "同 IP 第 4 次必须限流");
    let body: Value = limited.json().await.unwrap();
    assert_eq!(body["error"]["code"], "rate_limited");
    assert_eq!(body["error"]["param"], "login");

    // 换 IP：独立计数，仍是 401
    let other = client
        .post(format!("http://{}/auth/login", env.addr))
        .header("x-real-ip", "198.51.100.251")
        .json(&bad_login)
        .send()
        .await
        .unwrap();
    assert_eq!(other.status(), 401, "不同 IP 独立计数");

    // 无 IP（测试裸 serve 无 ConnectInfo、无 CDN 头）：放行
    let no_ip = client
        .post(format!("http://{}/auth/login", env.addr))
        .header("x-real-ip", uniq_ip())
        .json(&bad_login)
        .send()
        .await
        .unwrap();
    assert_eq!(no_ip.status(), 401, "无法识别 IP 时不阻断");

    sqlx::query!(r#"DELETE FROM settings WHERE key = 'critical_rate_limits'"#)
        .execute(&pg)
        .await
        .unwrap();
}

/// 管理员给用户分配了分组，就是把他限定在这些组（外加公开档位）里：可选清单不再带默认组，
/// 名下绑在可选范围之外的 key 当场改回跟随用户分组。还没发布进价簿的组不列出来——选了它的 key
/// 每笔请求都会在计价处失败。
#[tokio::test]
// 一条时序：建组 → 发布 → 建 key → 分配 → 校验清单与 key → 再试改回默认组
#[allow(clippy::too_many_lines)]
async fn assigned_groups_lock_the_user_in() {
    let env = setup().await;
    let addr = env.addr;
    let client = reqwest::Client::new();
    let suffix = Uuid::new_v4().simple().to_string();
    let pg = okapi_store::connect_pg(&std::env::var("DATABASE_URL").unwrap())
        .await
        .unwrap();
    let private = format!("priv-{}", &suffix[..8]);
    let public = format!("pub-{}", &suffix[..8]);
    let draft = format!("draft-{}", &suffix[..8]);
    let group = |code: &str, self_select: bool| {
        let (pg, code) = (pg.clone(), code.to_owned());
        async move {
            okapi_store::admin::upsert_price_group(
                &pg,
                okapi_store::admin::PriceGroupInput {
                    group_code: &code,
                    group_ratio: "1",
                    description: "tier",
                    pools: &[],
                    self_select,
                    rpm_limit: None,
                    rph_limit: None,
                },
            )
            .await
            .unwrap();
        }
    };
    group(&private, false).await;
    group(&public, true).await;

    let email = format!("lock-{suffix}@ok.test");
    client
        .post(format!("http://{addr}/auth/register"))
        .header("x-real-ip", uniq_ip())
        .json(&json!({"email": email, "username": format!("lock-{suffix}"), "password": "hunter2-strong"}))
        .send()
        .await
        .unwrap();
    let login = client
        .post(format!("http://{addr}/auth/login"))
        .header("x-real-ip", uniq_ip())
        .json(&json!({"email": email, "password": "hunter2-strong"}))
        .send()
        .await
        .unwrap();
    let cookie = cookie_of(&login);
    let uid: i64 = sqlx::query_scalar("SELECT id FROM users WHERE email = $1")
        .bind(&email)
        .fetch_one(&pg)
        .await
        .unwrap();
    published_pricing::publish(&pg, uid).await;
    // 发布之后才建的公开档位：还没进价簿
    group(&draft, true).await;

    let create = |group: Option<&str>| {
        let (client, cookie) = (client.clone(), cookie.clone());
        let body = json!({"name": "k", "group_code": group});
        async move {
            let created: Value = client
                .post(format!("http://{addr}/auth/keys"))
                .header(reqwest::header::COOKIE, &cookie)
                .json(&body)
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            (
                created["key_id"].as_i64().unwrap(),
                created["api_key"].as_str().unwrap().to_owned(),
            )
        }
    };
    let (on_default, _) = create(Some("default")).await;
    let (on_public, _) = create(Some(&public)).await;
    let (_, follows) = create(None).await;
    let selectable = || {
        let (client, follows) = (client.clone(), follows.clone());
        async move {
            let groups: Value = client
                .get(format!("http://{addr}/api/me/groups"))
                .bearer_auth(follows)
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            let mut codes: Vec<String> = groups["data"]
                .as_array()
                .unwrap()
                .iter()
                .map(|g| g["code"].as_str().unwrap().to_owned())
                .collect();
            codes.sort();
            codes
        }
    };
    let mut expected = vec!["default".to_owned(), public.clone()];
    expected.sort();
    assert_eq!(
        selectable().await,
        expected,
        "未分配：默认组 + 公开档位，没发布的不列"
    );

    let reset = okapi_store::admin::set_user_groups(&pg, uid, &[(private.clone(), 10)])
        .await
        .unwrap();
    assert_eq!(reset, 1, "只有绑在默认组的那把被改回跟随");
    let mut expected = vec![private.clone(), public.clone()];
    expected.sort();
    assert_eq!(selectable().await, expected, "分配后不再带默认组");
    let pinned = |id: i64| {
        let pg = pg.clone();
        async move {
            sqlx::query_scalar::<_, Option<String>>(
                "SELECT group_override FROM api_keys WHERE id = $1",
            )
            .bind(id)
            .fetch_one(&pg)
            .await
            .unwrap()
        }
    };
    assert_eq!(pinned(on_default).await, None);
    assert_eq!(
        pinned(on_public).await,
        Some(public.clone()),
        "公开档位照常可用"
    );

    let repin = |id: i64, group: &str| {
        let (client, follows) = (client.clone(), follows.clone());
        let body = json!({"group_code": group});
        async move {
            client
                .patch(format!("http://{addr}/api/me/keys/{id}"))
                .bearer_auth(follows)
                .json(&body)
                .send()
                .await
                .unwrap()
        }
    };
    let back = repin(on_public, "default").await;
    assert_eq!(back.status(), 403);
    assert_eq!(
        back.json::<Value>().await.unwrap()["error"]["code"],
        "group_not_selectable"
    );

    // 绑到私有组，再把人移出：绑定一并收回
    assert_eq!(repin(on_default, &private).await.status(), 200);
    let reset = okapi_store::admin::set_user_groups(&pg, uid, &[])
        .await
        .unwrap();
    assert_eq!(reset, 1);
    assert_eq!(pinned(on_default).await, None);
    let mut expected = vec!["default".to_owned(), public.clone()];
    expected.sort();
    assert_eq!(selectable().await, expected);
}

/// 自选档位（IMPLEMENTATION §11.14 R4）：用户只能在 已分配 ∪ self_select ∪ 默认组 里
/// 给自己的 key 选分组；不可选的组 403 `group_not_selectable`（不是 404——组存在，
/// 只是他没资格）；选定后 /api/me 的生效分组随之变化，改回 null 则跟随用户分组。
#[tokio::test]
// 端到端场景脚本：建组 → 注册登录 → 建 key 选组 → 校验生效 → 改组 → 改回，拆分会割裂叙事
#[allow(clippy::too_many_lines)]
async fn self_select_group_on_own_keys() {
    let env = setup().await;
    let client = reqwest::Client::new();
    let suffix = Uuid::new_v4().simple().to_string();
    let pg = okapi_store::connect_pg(&std::env::var("DATABASE_URL").unwrap())
        .await
        .unwrap();
    let open = format!("open-{}", &suffix[..8]);
    let closed = format!("closed-{}", &suffix[..8]);
    for (code, self_select) in [(&open, true), (&closed, false)] {
        okapi_store::admin::upsert_price_group(
            &pg,
            okapi_store::admin::PriceGroupInput {
                group_code: code,
                group_ratio: "2",
                description: "tier",
                pools: &[],
                self_select,
                rpm_limit: None,
                rph_limit: None,
            },
        )
        .await
        .unwrap();
    }

    let email = format!("g-{suffix}@ok.test");
    client
        .post(format!("http://{}/auth/register", env.addr))
        .header("x-real-ip", uniq_ip())
        .json(&json!({"email": email, "username": format!("g-{suffix}"), "password": "hunter2-strong"}))
        .send()
        .await
        .unwrap();
    let login = client
        .post(format!("http://{}/auth/login", env.addr))
        .header("x-real-ip", uniq_ip())
        .json(&json!({"email": email, "password": "hunter2-strong"}))
        .send()
        .await
        .unwrap();
    let cookie = cookie_of(&login);
    // 新分组要发布进价簿才可选（没发布的组不在可选清单里）
    let uid: i64 = sqlx::query_scalar("SELECT id FROM users WHERE email = $1")
        .bind(&email)
        .fetch_one(&pg)
        .await
        .unwrap();
    published_pricing::publish(&pg, uid).await;

    // 不可选的组 → 403 带码
    let denied = client
        .post(format!("http://{}/auth/keys", env.addr))
        .header(reqwest::header::COOKIE, &cookie)
        .json(&json!({"name": "k", "group_code": closed}))
        .send()
        .await
        .unwrap();
    assert_eq!(denied.status(), 403);
    assert_eq!(
        denied.json::<Value>().await.unwrap()["error"]["code"],
        "group_not_selectable"
    );

    // 可自选的组 → 建成，且生效分组即该组
    let created: Value = client
        .post(format!("http://{}/auth/keys", env.addr))
        .header(reqwest::header::COOKIE, &cookie)
        .json(&json!({"name": "k", "group_code": open}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let api_key = created["api_key"].as_str().unwrap();
    let key_id = created["key_id"].as_i64().unwrap();
    let me: Value = client
        .get(format!("http://{}/api/me", env.addr))
        .bearer_auth(api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(me["group"], open, "选定档位后生效分组即该组：{me}");

    // 可选清单：含 open（self_select）与 default（默认组），不含 closed
    let groups: Value = client
        .get(format!("http://{}/api/me/groups", env.addr))
        .bearer_auth(api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(groups["current"], open);
    let codes: Vec<&str> = groups["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|g| g["code"].as_str().unwrap())
        .collect();
    assert!(codes.contains(&open.as_str()), "{codes:?}");
    assert!(codes.contains(&"default"), "{codes:?}");
    assert!(!codes.contains(&closed.as_str()), "{codes:?}");
    let open_entry = groups["data"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["code"] == open)
        .unwrap();
    assert_eq!(open_entry["source"], "self_select");

    // 指定了分组的 key 不能给自己换档：分组是建 key 时定下的限制，要登录态才能改
    let by_key = client
        .patch(format!("http://{}/api/me/keys/{key_id}", env.addr))
        .bearer_auth(api_key)
        .json(&json!({"group_code": null}))
        .send()
        .await
        .unwrap();
    assert_eq!(by_key.status(), 403);
    assert_eq!(
        by_key.json::<Value>().await.unwrap()["error"]["code"],
        "key_limits_session_required"
    );
    // 登录态：改到不可选的组 → 403；改回 null → 跟随用户分组（default）
    let patch = client
        .patch(format!("http://{}/api/me/keys/{key_id}", env.addr))
        .header(reqwest::header::COOKIE, &cookie)
        .json(&json!({"group_code": closed}))
        .send()
        .await
        .unwrap();
    assert_eq!(patch.status(), 403);
    assert_eq!(
        patch.json::<Value>().await.unwrap()["error"]["code"],
        "group_not_selectable"
    );
    let patch = client
        .patch(format!("http://{}/api/me/keys/{key_id}", env.addr))
        .header(reqwest::header::COOKIE, &cookie)
        .json(&json!({"group_code": null}))
        .send()
        .await
        .unwrap();
    assert_eq!(patch.status(), 200);
    // 回执指明改的是哪把 key。此前没有任何用例核对。
    let receipt: Value = patch.json().await.unwrap();
    assert_eq!(receipt, json!({"ok": true, "key_id": key_id}));
    let me: Value = client
        .get(format!("http://{}/api/me", env.addr))
        .bearer_auth(api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(me["group"], "default", "置 null 后回到用户分组：{me}");
}

/// 注册策略（§11.16）：关闭 → 403；邀请制 → 无码 403、有码放行并给新用户 / 邀请人入账；
/// 邮箱域名黑白名单；公开端点只透出登录页需要的字段。策略经缓存注入，不碰共享库。
#[tokio::test]
// 场景脚本：三种策略各起一个实例，拆成三个用例要重复三遍注册样板
#[allow(clippy::too_many_lines)]
async fn registration_policy_gates_signup() {
    let client = reqwest::Client::new();
    let suffix = Uuid::new_v4().simple().to_string();
    // 注册限流 5/分钟/IP：本用例要发八次注册，每次换一个来源 IP
    let register = |addr: std::net::SocketAddr, email: String, aff: Option<String>| {
        let client = client.clone();
        let ip = format!(
            "198.51.{}.{}",
            1 + (rand::random::<u8>() % 250),
            1 + (rand::random::<u8>() % 250)
        );
        async move {
            client
                .post(format!("http://{addr}/auth/register"))
                .header("x-real-ip", ip)
                .json(
                    &json!({"email": email, "username": email.split('@').next().unwrap(),
                               "password": "hunter2-strong", "aff_code": aff}),
                )
                .send()
                .await
                .unwrap()
        }
    };

    // 1) 关闭注册
    let closed = setup_with_policy(Some(json!({"mode": "closed"}))).await;
    let resp = register(closed.addr, format!("c-{suffix}@ok.test"), None).await;
    assert_eq!(resp.status(), 403);
    assert_eq!(
        resp.json::<Value>().await.unwrap()["error"]["code"],
        "registration_closed"
    );
    let pub_policy: Value = client
        .get(format!("http://{}/api/registration", closed.addr))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pub_policy["mode"], "closed");

    // 2) 邀请制 + 赠送：无码拒绝；有码放行，新用户 1.0 + 0.5，邀请人 0.25
    let pg = okapi_store::connect_pg(&std::env::var("DATABASE_URL").unwrap())
        .await
        .unwrap();
    let inviter_id = okapi_store::provision::create_user(&pg, &format!("inv-{suffix}"))
        .await
        .unwrap();
    let aff = format!("aff{}", &suffix[..6]);
    sqlx::query!(
        "UPDATE users SET aff_code = $2 WHERE id = $1",
        inviter_id,
        aff
    )
    .execute(&pg)
    .await
    .unwrap();
    let invite = setup_with_policy(Some(json!({
        "mode": "invite_only",
        "new_user_credit_micro": 1_000_000,
        "invitee_credit_micro": 500_000,
        "inviter_credit_micro": 250_000
    })))
    .await;
    let resp = register(invite.addr, format!("i0-{suffix}@ok.test"), None).await;
    assert_eq!(resp.status(), 403);
    assert_eq!(
        resp.json::<Value>().await.unwrap()["error"]["code"],
        "invite_required"
    );
    let resp = register(
        invite.addr,
        format!("i1-{suffix}@ok.test"),
        Some("no-such-code".into()),
    )
    .await;
    assert_eq!(resp.status(), 403, "无效邀请码在邀请制下同样拒绝");
    let resp = register(
        invite.addr,
        format!("i2-{suffix}@ok.test"),
        Some(aff.clone()),
    )
    .await;
    assert_eq!(resp.status(), 200, "{:?}", resp.text().await);
    let new_user = sqlx::query!(
        r#"SELECT id, inviter_id FROM users WHERE email = $1"#,
        format!("i2-{suffix}@ok.test")
    )
    .fetch_one(&pg)
    .await
    .unwrap();
    assert_eq!(new_user.inviter_id, Some(inviter_id), "邀请关系绑定");
    let gift = sqlx::query!(
        r#"SELECT delta_micro, actor, payload FROM billing_events WHERE user_id = $1"#,
        new_user.id
    )
    .fetch_all(&pg)
    .await
    .unwrap();
    assert_eq!(gift.len(), 1, "新用户赠送 + 被邀请奖励合成一笔");
    assert_eq!(gift[0].delta_micro, 1_500_000);
    assert_eq!(gift[0].actor, "system:register");
    assert_eq!(
        gift[0].payload.as_ref().unwrap()["tags"][0],
        "new_user_gift"
    );
    let reward = sqlx::query!(
        r#"SELECT delta_micro, payload FROM billing_events
           WHERE user_id = $1 AND actor = 'system:register'"#,
        inviter_id
    )
    .fetch_all(&pg)
    .await
    .unwrap();
    assert_eq!(reward.len(), 1);
    assert_eq!(reward[0].delta_micro, 250_000);
    assert_eq!(
        reward[0].payload.as_ref().unwrap()["tags"][0],
        "invite_reward"
    );
    let pub_policy: Value = client
        .get(format!("http://{}/api/registration", invite.addr))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pub_policy["mode"], "invite_only");
    assert_eq!(pub_policy["new_user_credit_micro"], 1_000_000);

    // 3) 邮箱域名：黑名单拒 tempmail、放 ok.test；白名单只放 ok.test 且透出清单
    let block = setup_with_policy(Some(json!({
        "email_domain_mode": "blocklist", "email_domains": ["tempmail.io"]
    })))
    .await;
    let resp = register(block.addr, format!("b1-{suffix}@tempmail.io"), None).await;
    assert_eq!(resp.status(), 403);
    assert_eq!(
        resp.json::<Value>().await.unwrap()["error"]["code"],
        "email_domain_rejected"
    );
    let resp = register(block.addr, format!("b2-{suffix}@ok.test"), None).await;
    assert_eq!(resp.status(), 200);
    let allow = setup_with_policy(Some(json!({
        "email_domain_mode": "allowlist", "email_domains": ["ok.test", "*.edu.cn"]
    })))
    .await;
    let resp = register(allow.addr, format!("a1-{suffix}@gmail.com"), None).await;
    assert_eq!(resp.status(), 403);
    let resp = register(
        allow.addr,
        format!("a2-{suffix}@mail.tsinghua.edu.cn"),
        None,
    )
    .await;
    assert_eq!(resp.status(), 200, "通配后缀放行");
    let pub_policy: Value = client
        .get(format!("http://{}/api/registration", allow.addr))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        pub_policy["allowed_domains"],
        json!(["ok.test", "*.edu.cn"])
    );
}

/// 两次登录各一条会话；门户列举后吊销一条，被吊销的 cookie 不能再兑 key。
#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn sessions_list_and_revoke() {
    let env = setup().await;
    let client = reqwest::Client::new();
    let suffix = Uuid::new_v4().simple().to_string();
    let email = format!("sess-{suffix}@ok.test");
    let register = client
        .post(format!("http://{}/auth/register", env.addr))
        .header("x-real-ip", uniq_ip())
        .json(&json!({"email": email, "username": format!("sess-{suffix}"), "password": "hunter2-strong"}))
        .send()
        .await
        .unwrap();
    assert_eq!(register.status(), 200);

    let login_a = client
        .post(format!("http://{}/auth/login", env.addr))
        .header("x-real-ip", uniq_ip())
        .json(&json!({"email": email, "password": "hunter2-strong"}))
        .send()
        .await
        .unwrap();
    assert_eq!(login_a.status(), 200);
    let cookie_a = cookie_of(&login_a);

    let login_b = client
        .post(format!("http://{}/auth/login", env.addr))
        .header("x-real-ip", uniq_ip())
        .json(&json!({"email": email, "password": "hunter2-strong"}))
        .send()
        .await
        .unwrap();
    assert_eq!(login_b.status(), 200);
    let cookie_b = cookie_of(&login_b);

    let key_resp: Value = client
        .post(format!("http://{}/auth/keys", env.addr))
        .header(reqwest::header::COOKIE, &cookie_a)
        .json(&json!({"name": "sess"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let api_key = key_resp["api_key"].as_str().unwrap();

    let listed: Value = client
        .get(format!("http://{}/api/me/sessions", env.addr))
        .bearer_auth(api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let rows = listed["data"].as_array().expect("data");
    assert_eq!(rows.len(), 2, "{listed}");

    let raw_sid_a = cookie_a.split('=').nth(1).unwrap();
    assert!(
        rows.iter()
            .all(|row| row["sid"].as_str().unwrap().len() == 32 && row["sid"] != raw_sid_a)
    );
    let stolen = client
        .post(format!("http://{}/auth/keys", env.addr))
        .header(
            reqwest::header::COOKIE,
            format!("okapi_session={}", rows[0]["sid"].as_str().unwrap()),
        )
        .json(&json!({"name":"stolen"}))
        .send()
        .await
        .unwrap();
    assert_eq!(stolen.status(), 401, "public handles must not authenticate");
    let fingerprint = hex::encode(Sha256::digest(raw_sid_a.as_bytes()));
    let sid_a = &fingerprint[..32];
    let rev = client
        .delete(format!("http://{}/api/me/sessions/{sid_a}", env.addr))
        .bearer_auth(api_key)
        .send()
        .await
        .unwrap();
    assert_eq!(rev.status(), 200);

    let dead = client
        .post(format!("http://{}/auth/keys", env.addr))
        .header(reqwest::header::COOKIE, &cookie_a)
        .json(&json!({"name": "after-revoke"}))
        .send()
        .await
        .unwrap();
    assert_eq!(dead.status(), 401);

    let alive = client
        .post(format!("http://{}/auth/keys", env.addr))
        .header(reqwest::header::COOKIE, &cookie_b)
        .json(&json!({"name": "still"}))
        .send()
        .await
        .unwrap();
    assert_eq!(alive.status(), 200);

    let all = client
        .delete(format!("http://{}/api/me/sessions", env.addr))
        .bearer_auth(api_key)
        .send()
        .await
        .unwrap();
    assert_eq!(all.status(), 200);
    let dead_b = client
        .post(format!("http://{}/auth/keys", env.addr))
        .header(reqwest::header::COOKIE, &cookie_b)
        .json(&json!({"name": "gone"}))
        .send()
        .await
        .unwrap();
    assert_eq!(dead_b.status(), 401);

    // 吊销是安全相关的写操作：每次都留审计，记下是哪把 key 做的（持 key 的一方就能吊销）
    let pg = okapi_store::connect_pg(&std::env::var("DATABASE_URL").unwrap())
        .await
        .unwrap();
    let audited: Vec<(String, String)> = sqlx::query_as(
        "SELECT action, target FROM audit_logs
          WHERE action IN ('user.session_revoke', 'user.session_revoke_all')
            AND detail->>'key_id' = $1 ORDER BY id",
    )
    .bind(key_resp["key_id"].as_i64().unwrap().to_string())
    .fetch_all(&pg)
    .await
    .unwrap();
    assert_eq!(audited.len(), 2, "{audited:?}");
    assert_eq!(
        audited[0],
        ("user.session_revoke".to_owned(), sid_a.to_owned())
    );
    assert_eq!(audited[1].0, "user.session_revoke_all");
}

/// 不配 web_session_limit 时也必须有上限：缺省值要真的到达用户（列表回 limit）。
/// 此前缺省 0 = 不限，会话卡会无限长。
#[tokio::test]
async fn session_limit_has_a_sane_default_when_unset() {
    let env = setup_with(None, None).await;
    let client = reqwest::Client::new();
    let suffix = Uuid::new_v4().simple().to_string();
    let email = format!("dfl-{suffix}@ok.test");
    let register = client
        .post(format!("http://{}/auth/register", env.addr))
        .header("x-real-ip", uniq_ip())
        .json(&json!({"email": email, "username": format!("dfl-{suffix}"), "password": "hunter2-strong"}))
        .send()
        .await
        .unwrap();
    assert_eq!(register.status(), 200);
    let login = client
        .post(format!("http://{}/auth/login", env.addr))
        .header("x-real-ip", uniq_ip())
        .json(&json!({"email": email, "password": "hunter2-strong"}))
        .send()
        .await
        .unwrap();
    assert_eq!(login.status(), 200);
    let cookie = cookie_of(&login);

    let key: Value = client
        .post(format!("http://{}/auth/keys", env.addr))
        .header(reqwest::header::COOKIE, &cookie)
        .json(&json!({"name": "dfl"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let api_key = key["api_key"].as_str().unwrap();

    let listed: Value = client
        .get(format!("http://{}/api/me/sessions", env.addr))
        .bearer_auth(api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        listed["limit"], 10,
        "未配置时应回缺省上限而非 null（null = 不限）：{listed}"
    );
}

/// 会话数上限（§11.37）：上限 2、连登三次 → 最早的 cookie 失效，后两条有效，列表恰两条并回 limit。
#[tokio::test]
async fn session_limit_evicts_oldest() {
    let env = setup_with(None, Some(2)).await;
    let client = reqwest::Client::new();
    let suffix = Uuid::new_v4().simple().to_string();
    let email = format!("lim-{suffix}@ok.test");
    let register = client
        .post(format!("http://{}/auth/register", env.addr))
        .header("x-real-ip", uniq_ip())
        .json(&json!({"email": email, "username": format!("lim-{suffix}"), "password": "hunter2-strong"}))
        .send()
        .await
        .unwrap();
    assert_eq!(register.status(), 200);

    let mut cookies = Vec::new();
    for _ in 0..3 {
        let login = client
            .post(format!("http://{}/auth/login", env.addr))
            .header("x-real-ip", uniq_ip())
            .json(&json!({"email": email, "password": "hunter2-strong"}))
            .send()
            .await
            .unwrap();
        assert_eq!(login.status(), 200);
        cookies.push(cookie_of(&login));
    }

    let exchange = |cookie: &str| {
        client
            .post(format!("http://{}/auth/keys", env.addr))
            .header(reqwest::header::COOKIE, cookie)
            .json(&json!({"name": "lim"}))
            .send()
    };
    let first = exchange(&cookies[0]).await.unwrap();
    assert_eq!(first.status(), 401, "最早的会话应被踢下线");
    let second = exchange(&cookies[1]).await.unwrap();
    assert_eq!(second.status(), 200);
    let third: Value = exchange(&cookies[2]).await.unwrap().json().await.unwrap();
    let api_key = third["api_key"].as_str().expect("最新会话必须仍有效");

    let listed: Value = client
        .get(format!("http://{}/api/me/sessions", env.addr))
        .bearer_auth(api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(listed["data"].as_array().unwrap().len(), 2, "{listed}");
    assert_eq!(listed["limit"], 2);
}

// ---- 登录 key 跟着登录会话走（§6.4）----

async fn register_user(client: &reqwest::Client, env: &TestEnv) -> (String, String) {
    let suffix = Uuid::new_v4().simple().to_string();
    let email = format!("sk-{suffix}@ok.test");
    let password = "hunter2-strong".to_owned();
    let resp = client
        .post(format!("http://{}/auth/register", env.addr))
        .header("x-real-ip", uniq_ip())
        .json(&json!({"email": email, "username": format!("sk-{suffix}"), "password": password}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200, "{:?}", resp.text().await);
    (email, password)
}

async fn login_cookie(
    client: &reqwest::Client,
    env: &TestEnv,
    email: &str,
    password: &str,
) -> String {
    let login = client
        .post(format!("http://{}/auth/login", env.addr))
        .header("x-real-ip", uniq_ip())
        .json(&json!({"email": email, "password": password}))
        .send()
        .await
        .unwrap();
    assert_eq!(login.status(), 200);
    cookie_of(&login)
}

async fn mint_session_key(client: &reqwest::Client, env: &TestEnv, cookie: &str) -> String {
    let resp = client
        .post(format!("http://{}/auth/session-key", env.addr))
        .header(reqwest::header::COOKIE, cookie)
        .json(&json!({"name": "web"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let body: Value = resp.json().await.unwrap();
    body["api_key"].as_str().unwrap().to_owned()
}

/// 用 key（可选带会话 cookie）请求门户；返回 (状态码, 响应体)。
async fn portal(
    client: &reqwest::Client,
    env: &TestEnv,
    method: reqwest::Method,
    path: &str,
    key: &str,
    cookie: Option<&str>,
) -> (u16, Value) {
    let mut req = client
        .request(method, format!("http://{}{path}", env.addr))
        .bearer_auth(key);
    if let Some(cookie) = cookie {
        req = req.header(reqwest::header::COOKIE, cookie);
    }
    let resp = req.send().await.unwrap();
    let status = resp.status().as_u16();
    (status, resp.json().await.unwrap_or(Value::Null))
}

async fn me_status(
    client: &reqwest::Client,
    env: &TestEnv,
    key: &str,
    cookie: Option<&str>,
) -> u16 {
    portal(client, env, reqwest::Method::GET, "/api/me", key, cookie)
        .await
        .0
}

async fn own_key(client: &reqwest::Client, env: &TestEnv, cookie: &str) -> String {
    let created: Value = client
        .post(format!("http://{}/auth/keys", env.addr))
        .header(reqwest::header::COOKIE, cookie)
        .json(&json!({"name": "cli"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    created["api_key"].as_str().unwrap().to_owned()
}

/// 登录 key 只认带着所属会话 cookie 的请求（不带、带别的会话都 401）；同一会话重复兑换作废上一把；
/// 门户密钥列表只有自己建的 key，不显示登录 key。
#[tokio::test]
async fn session_key_needs_its_own_session_and_rotates() {
    let env = setup().await;
    let client = reqwest::Client::new();
    let (email, password) = register_user(&client, &env).await;
    let a = login_cookie(&client, &env, &email, &password).await;
    let b = login_cookie(&client, &env, &email, &password).await;
    let k1 = mint_session_key(&client, &env, &a).await;
    assert_eq!(me_status(&client, &env, &k1, Some(&a)).await, 200);
    for cookie in [None, Some(b.as_str())] {
        let (status, body) =
            portal(&client, &env, reqwest::Method::GET, "/api/me", &k1, cookie).await;
        assert_eq!(
            (status, body["error"]["code"].as_str()),
            (401, Some("invalid_api_key"))
        );
    }
    let k2 = mint_session_key(&client, &env, &a).await;
    assert_eq!(
        me_status(&client, &env, &k1, Some(&a)).await,
        401,
        "重复兑换作废上一把"
    );
    assert_eq!(me_status(&client, &env, &k2, Some(&a)).await, 200);
    own_key(&client, &env, &a).await;
    let (_, keys) = portal(
        &client,
        &env,
        reqwest::Method::GET,
        "/api/me/keys",
        &k2,
        Some(&a),
    )
    .await;
    let names: Vec<&str> = keys["data"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|k| k["name"].as_str())
        .collect();
    assert_eq!(names, ["cli"], "{keys}");
}

/// 在别的会话上吊销它、或它自己退出：它换的登录 key 立即失效；用户自己建的 key 不受影响。
#[tokio::test]
async fn session_key_dies_when_its_session_is_revoked_or_logged_out() {
    let env = setup().await;
    let client = reqwest::Client::new();
    let (email, password) = register_user(&client, &env).await;
    let a = login_cookie(&client, &env, &email, &password).await;
    let b = login_cookie(&client, &env, &email, &password).await;
    let ka = mint_session_key(&client, &env, &a).await;
    let kb = mint_session_key(&client, &env, &b).await;
    let own = own_key(&client, &env, &a).await;
    let (_, sessions) = portal(
        &client,
        &env,
        reqwest::Method::GET,
        "/api/me/sessions",
        &ka,
        Some(&a),
    )
    .await;
    let other = sessions["data"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["current"] == false)
        .and_then(|s| s["sid"].as_str())
        .unwrap()
        .to_owned();
    let path = format!("/api/me/sessions/{other}");
    let (status, _) = portal(&client, &env, reqwest::Method::DELETE, &path, &ka, Some(&a)).await;
    assert_eq!(status, 200);
    assert_eq!(
        me_status(&client, &env, &kb, Some(&b)).await,
        401,
        "被踢的会话"
    );
    let logout = client
        .post(format!("http://{}/auth/logout", env.addr))
        .header(reqwest::header::COOKIE, &a)
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(logout.status(), 200);
    assert_eq!(me_status(&client, &env, &ka, Some(&a)).await, 401, "已退出");
    assert_eq!(
        me_status(&client, &env, &own, None).await,
        200,
        "自建 key 不受影响"
    );
}

/// 兑换新登录 key 时顺手作废该用户死会话留下的；「全部吊销」后当前这把也失效。
#[tokio::test]
async fn session_key_minting_sweeps_dead_sessions_and_revoke_all_kills_it() {
    let env = setup().await;
    let client = reqwest::Client::new();
    let (email, password) = register_user(&client, &env).await;
    let a = login_cookie(&client, &env, &email, &password).await;
    let b = login_cookie(&client, &env, &email, &password).await;
    let ka = mint_session_key(&client, &env, &a).await;
    mint_session_key(&client, &env, &b).await;
    let own = own_key(&client, &env, &a).await;
    let (status, _) = portal(
        &client,
        &env,
        reqwest::Method::DELETE,
        "/api/me/sessions",
        &ka,
        Some(&a),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(
        me_status(&client, &env, &ka, Some(&a)).await,
        401,
        "全部吊销含当前"
    );
    let c = login_cookie(&client, &env, &email, &password).await;
    let kc = mint_session_key(&client, &env, &c).await;
    let pg = okapi_store::connect_pg(&std::env::var("DATABASE_URL").unwrap())
        .await
        .unwrap();
    let live: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM api_keys k JOIN users u ON u.id = k.user_id \
         WHERE u.email = $1 AND k.session_hash IS NOT NULL AND k.deleted_at IS NULL",
    )
    .bind(&email)
    .fetch_one(&pg)
    .await
    .unwrap();
    assert_eq!(live, 1, "死会话的登录 key 已被清理，只剩新的这把");
    assert_eq!(me_status(&client, &env, &kc, Some(&c)).await, 200);
    assert_eq!(me_status(&client, &env, &own, None).await, 200);
}

/// 第十一轮：注册入口的标识符校验与验证码键隔离。
#[tokio::test]
async fn registration_validates_identifiers_and_verification_keys_stay_apart() {
    let env = setup().await;
    let client = reqwest::Client::new();
    let suffix = Uuid::new_v4().simple().to_string();
    let register = |email: String, username: String| {
        client
            .post(format!("http://{}/auth/register", env.addr))
            .header("x-real-ip", uniq_ip())
            .json(&json!({"email": email, "username": username, "password": "hunter2-strong"}))
            .send()
    };
    // 超长 / 带零宽字符的用户名：400（此前超长名在 PG 那里变成 500）
    for name in ["n".repeat(65), format!("ad\u{200b}min{}", &suffix[..8])] {
        let email = format!("id-{}@ok.test", Uuid::new_v4().simple());
        let resp = register(email, name).await.unwrap();
        assert_eq!(resp.status(), 400);
        assert_eq!(
            resp.json::<Value>().await.unwrap()["error"]["param"],
            "username"
        );
    }
    // 邮箱不再只看有没有 `@`
    let resp = register(format!("cd:victim-{suffix}@ok.test"), format!("v-{suffix}"))
        .await
        .unwrap();
    assert_eq!(resp.status(), 400);
    // NFC：组合写法注册后，预组合写法撞同一个用户名 → 409（此前唯一键报错是 500）
    let resp = register(
        format!("nfc-a-{suffix}@ok.test"),
        format!("Re\u{301}my-{}", &suffix[..8]),
    )
    .await
    .unwrap();
    assert_eq!(resp.status(), 200, "{:?}", resp.text().await);
    let resp = register(
        format!("nfc-b-{suffix}@ok.test"),
        format!("R\u{e9}my-{}", &suffix[..8]),
    )
    .await
    .unwrap();
    assert_eq!(resp.status(), 409);
    assert_eq!(
        resp.json::<Value>().await.unwrap()["error"]["code"],
        "profile_username_taken"
    );
    // 取码入口同样先校验邮箱，不碰策略与 SMTP
    let resp = client
        .post(format!("http://{}/auth/email-code", env.addr))
        .header("x-real-ip", uniq_ip())
        .json(&json!({"email": format!("cd:victim-{suffix}@ok.test")}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 400);
    // 码与冷却分属 `code:` / `cd:` 前缀：`cd:` 开头的「邮箱」的码键不再是 victim 的冷却键
    let state = gateway::build_state(
        &std::env::var("DATABASE_URL").unwrap(),
        &std::env::var("OKAPI_REDIS_URL").unwrap(),
        "test-node",
        None,
        None,
    )
    .await
    .unwrap();
    let victim = format!("victim-{suffix}@ok.test");
    assert!(
        state
            .sched
            .email_code_set(&format!("cd:{victim}"), "123456", 60)
            .await
    );
    assert!(
        state.sched.email_code_cooldown_acquire(&victim, 60).await,
        "别人的码挡不住 victim 取码"
    );
}

#[tokio::test]
async fn session_gated_endpoints_distinguish_missing_and_expired_sessions() {
    let env = setup().await;
    let client = reqwest::Client::new();
    let (email, password) = register_user(&client, &env).await;
    let cookie = login_cookie(&client, &env, &email, &password).await;
    let api_key = own_key(&client, &env, &cookie).await;

    // Without a session cookie: session_required (never invalid_api_key).
    let teams_no_cookie = client
        .get(format!("http://{}/api/teams", env.addr))
        .send()
        .await
        .unwrap();
    assert_eq!(teams_no_cookie.status(), 401);
    let body: Value = teams_no_cookie.json().await.unwrap();
    assert_eq!(body["error"]["code"], "session_required");

    let (status, body) = portal(
        &client,
        &env,
        reqwest::Method::GET,
        "/api/me/profile",
        &api_key,
        None,
    )
    .await;
    assert_eq!(
        (status, body["error"]["code"].as_str()),
        (401, Some("session_required"))
    );

    // Logged out / expired session cookie: session_expired.
    let out = client
        .post(format!("http://{}/auth/logout", env.addr))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(out.status(), 200);

    let teams_dead = client
        .get(format!("http://{}/api/teams", env.addr))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(teams_dead.status(), 401);
    let body: Value = teams_dead.json().await.unwrap();
    assert_eq!(body["error"]["code"], "session_expired");

    let (status, body) = portal(
        &client,
        &env,
        reqwest::Method::GET,
        "/api/me/profile",
        &api_key,
        Some(&cookie),
    )
    .await;
    assert_eq!(
        (status, body["error"]["code"].as_str()),
        (401, Some("session_expired"))
    );
}

/// 纯 HttpOnly Cookie 鉴权收敛：控制台端点无需 Bearer key 即可直接以 okapi_session 鉴权，
/// 且跨站 CSRF 写操作（Sec-Fetch-Site: cross-site 或跨源 Origin）被拒绝，登出后返回 session_expired。
#[tokio::test]
async fn httponly_cookie_authenticates_console_and_enforces_csrf_origin() {
    let env = setup().await;
    let client = reqwest::Client::new();
    let (email, password) = register_user(&client, &env).await;
    let cookie = login_cookie(&client, &env, &email, &password).await;

    // 1. 纯 Cookie 访问 /api/me 与 /api/me/keys（不带 Authorization 头）
    let me = client
        .get(format!("http://{}/api/me", env.addr))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(me.status(), 200);
    let me_body: Value = me.json().await.unwrap();
    assert_eq!(me_body["has_web_session"], true);
    assert_eq!(me_body["key_id"], 0);
    assert!(me_body["username"].as_str().is_some_and(|s| !s.is_empty()));

    // 2. 纯 Cookie 跨站写操作必须被 CSRF 防护拒绝（403 permission_denied / csrf_origin）
    let cross_site = client
        .post(format!("http://{}/auth/keys", env.addr))
        .header(reqwest::header::COOKIE, &cookie)
        .header("sec-fetch-site", "cross-site")
        .json(&json!({"name": "csrf-blocked"}))
        .send()
        .await
        .unwrap();
    assert_eq!(cross_site.status(), 403);
    let cs_body: Value = cross_site.json().await.unwrap();
    assert_eq!(cs_body["error"]["code"], "permission_denied");
    assert_eq!(cs_body["error"]["param"], "csrf_origin");

    let bad_origin = client
        .post(format!("http://{}/auth/keys", env.addr))
        .header(reqwest::header::COOKIE, &cookie)
        .header(reqwest::header::ORIGIN, "https://evil.example")
        .json(&json!({"name": "csrf-origin-blocked"}))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_origin.status(), 403);
    let bo_body: Value = bad_origin.json().await.unwrap();
    assert_eq!(bo_body["error"]["param"], "csrf_origin");

    // 3. 同源 Cookie 写操作正常放行
    let same_origin = client
        .post(format!("http://{}/auth/keys", env.addr))
        .header(reqwest::header::COOKIE, &cookie)
        .header("sec-fetch-site", "same-origin")
        .header(reqwest::header::ORIGIN, format!("http://{}", env.addr))
        .json(&json!({"name": "cookie-created"}))
        .send()
        .await
        .unwrap();
    assert_eq!(same_origin.status(), 200);

    // 4. 管理员纯 Cookie 访问 /admin/* 端点
    let user_id = me_body["user_id"].as_i64().unwrap();
    sqlx::query("UPDATE users SET role = 100 WHERE id = $1")
        .bind(user_id)
        .execute(&env.pg)
        .await
        .unwrap();
    env.state.sched.auth_flush().await;
    let admin_resp = client
        .get(format!("http://{}/admin/users", env.addr))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(admin_resp.status(), 200);

    // 5. 登出后纯 Cookie 访问 /api/me 返回 401 session_expired
    let logout = client
        .post(format!("http://{}/auth/logout", env.addr))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(logout.status(), 200);
    let after = client
        .get(format!("http://{}/api/me", env.addr))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(after.status(), 401);
    let after_body: Value = after.json().await.unwrap();
    assert_eq!(after_body["error"]["code"], "session_expired");
}
