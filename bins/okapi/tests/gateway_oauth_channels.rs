//! 自用订阅凭证（IMPLEMENTATION §11.38）：控制面 OAuth 登录建渠道 → 网关按 Bearer + 文档化头发请求
//! → 到期惰性刷新（四步锁、refresh 轮转回写、并发单飞）→ invalid_grant 进 invalid。
//! mock 同时扮演授权服务器（token 端点）与两家上游。依赖 .env（scripts/dev-deps.sh up）。

#[path = "support/channel_creation.rs"]
mod channel_creation;
#[path = "support/channel_try.rs"]
mod channel_try;
#[path = "support/client_profiles.rs"]
mod client_profiles;
#[path = "support/codex_images.rs"]
mod codex_images;
#[path = "support/cookie_auth.rs"]
mod cookie_auth;
#[path = "support/oauth_maintenance.rs"]
mod oauth_maintenance;
#[path = "support/programming_clients.rs"]
mod programming_clients;
#[path = "../../../crates/okapi-gateway/tests/support/published_pricing.rs"]
mod published_pricing;
#[path = "support/token_imports.rs"]
mod token_imports;

use axum::Router;
use axum::extract::State;
use axum::response::IntoResponse;
use axum::routing::post;
use okapi::{console, gateway};
use okapi_domain::Money;
use okapi_store::credential::OAuthCredential;
use serde_json::{Value, json};
use sqlx::PgPool;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use uuid::Uuid;

#[derive(Clone)]
struct Mock {
    cli_mode: Arc<std::sync::atomic::AtomicBool>,
    token_calls: Arc<AtomicUsize>,
    codex_calls: Arc<AtomicUsize>,
    codex_not_found: Arc<std::sync::atomic::AtomicBool>,
    delay_refresh: Arc<std::sync::atomic::AtomicBool>,
    delay_second_exchange: Arc<std::sync::atomic::AtomicBool>,
    refresh_started: Arc<tokio::sync::Notify>,
    refresh_continue: Arc<tokio::sync::Notify>,
    account_id: Arc<std::sync::Mutex<String>>,
    api_rejection: Arc<AtomicUsize>,
    refresh_unavailable: Arc<std::sync::atomic::AtomicBool>,
    /// 下一次刷新是否回 invalid_grant。
    reject_refresh: Arc<std::sync::atomic::AtomicBool>,
    /// 上游最近一次收到的请求头（断言客户端身份头透传）。
    last_headers: Arc<std::sync::Mutex<Vec<(String, String)>>>,
    /// Anthropic 上游最近一次收到的请求体（断言 mimic 的 system / metadata 重写）。
    last_body: Arc<std::sync::Mutex<Option<Value>>>,
    /// Codex 上游把密文里带 `another-account` 的推理项 / 压缩项当成别的账号签发的（会话换了账号）：
    /// 回 400 invalid_encrypted_content。
    foreign_reasoning: Arc<std::sync::atomic::AtomicBool>,
    /// 上面那种 400 还回几次（负数 = 一直回）：模拟只有部分账号验不过。
    foreign_rejections: Arc<std::sync::atomic::AtomicI64>,
    /// Codex 上游先回 200 和开场事件，再在流里发这个错误对象（`error` 事件），不给任何产出。
    codex_stream_error: Arc<std::sync::Mutex<Option<Value>>>,
    /// 上面那个流内错误只发一次（之后正常回复）。
    codex_stream_error_once: Arc<std::sync::atomic::AtomicBool>,
    /// Codex 上游先回一段推理（摘要 + 收尾时的密文 `gAAAAB-upstream`）再回正文。
    codex_reasoning: Arc<std::sync::atomic::AtomicBool>,
    /// Codex 后端画图接口（`/codex/images/*`）收到的请求数。
    codex_images: Arc<AtomicUsize>,
    /// 画图接口回 429 `usage_limit_reached`（画图额度用尽，`resets_in_seconds` 3600）。
    image_usage_limit: Arc<std::sync::atomic::AtomicBool>,
}

impl Mock {
    fn record(&self, headers: &axum::http::HeaderMap) {
        *self.last_headers.lock().unwrap() = headers
            .iter()
            .filter_map(|(k, v)| {
                v.to_str()
                    .ok()
                    .map(|v| (k.as_str().to_owned(), v.to_owned()))
            })
            .collect();
    }

    fn seen(&self, name: &str) -> Option<String> {
        self.last_headers
            .lock()
            .unwrap()
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.clone())
    }

    fn remember_body(&self, body: &[u8]) {
        *self.last_body.lock().unwrap() = serde_json::from_slice(body).ok();
    }

    /// 这次要在流里发的错误；只发一次时取走。
    fn take_stream_error(&self) -> Option<Value> {
        let mut slot = self.codex_stream_error.lock().unwrap();
        if self.codex_stream_error_once.load(Ordering::SeqCst) {
            slot.take()
        } else {
            slot.clone()
        }
    }

    fn last_body(&self) -> Option<Value> {
        self.last_body.lock().unwrap().clone()
    }
}

/// token 端点：换码回 access-1 / refresh-1；刷新回 access-N（N 为第几次调用）并轮转 refresh。
async fn mock_token(
    State(st): State<Mock>,
    headers: axum::http::HeaderMap,
    body: String,
) -> axum::response::Response {
    let n = st.token_calls.fetch_add(1, Ordering::SeqCst) + 1;
    let ct = headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    // Anthropic 与 Codex 刷新都是 JSON；Codex 换码是表单。client_id 分流两家：
    // Codex（client_id app_*）回 id_token；Anthropic 回 account.uuid —— 各自的真实形状。
    let (grant, client_id) = if ct.starts_with("application/json") {
        let v: Value = serde_json::from_str(&body).unwrap();
        (
            v["grant_type"].as_str().unwrap_or_default().to_owned(),
            v["client_id"].as_str().unwrap_or_default().to_owned(),
        )
    } else {
        let field = |name: &str| {
            body.split('&')
                .find_map(|kv| kv.strip_prefix(&format!("{name}=")))
                .unwrap_or_default()
                .to_owned()
        };
        (field("grant_type"), field("client_id"))
    };
    if (grant == "refresh_token" && st.delay_refresh.load(Ordering::SeqCst))
        || (grant == "authorization_code"
            && n == 2
            && st.delay_second_exchange.load(Ordering::SeqCst))
    {
        st.refresh_started.notify_one();
        st.refresh_continue.notified().await;
    }
    if grant == "authorization_code" && body.contains("bad-code") && client_id.starts_with("app_") {
        // auth.openai.com 的原文（2026-10-29 线上：换码被拒，错误是对象形，没有字符串 invalid_grant）
        return (
            axum::http::StatusCode::BAD_REQUEST,
            axum::Json(json!({"error": {
                "message": "Invalid request. Please try again later.",
                "type": "invalid_request_error",
                "param": null,
                "code": "token_exchange_user_error",
            }})),
        )
            .into_response();
    }
    if grant == "authorization_code" && body.contains("bad-code") {
        // 上游原文（2026-10-15 线上：贴错的授权码）
        return (
            axum::http::StatusCode::BAD_REQUEST,
            axum::Json(json!({"error": "invalid_grant", "error_description": "Invalid 'code' in request."})),
        )
            .into_response();
    }
    if grant == "refresh_token" && st.refresh_unavailable.load(Ordering::SeqCst) {
        return (
            axum::http::StatusCode::SERVICE_UNAVAILABLE,
            axum::Json(json!({"error":"unavailable"})),
        )
            .into_response();
    }
    if grant == "refresh_token" && st.reject_refresh.load(Ordering::SeqCst) {
        return (
            axum::http::StatusCode::BAD_REQUEST,
            axum::Json(json!({"error": "invalid_grant", "error_description": "revoked"})),
        )
            .into_response();
    }
    let mut resp = json!({
        "access_token": format!("access-{n}"),
        "refresh_token": format!("refresh-{n}"),
        "expires_in": 28800,
        "token_type": "Bearer",
    });
    if client_id.starts_with("app_") {
        // Codex：id_token 只在换码时给（从中取 account_id）
        resp["id_token"] = json!(format!(
            "{}.{}.sig",
            base64url(br#"{"alg":"RS256"}"#),
            base64url(json!({"email":"codex@example.com","https://api.openai.com/auth":{"chatgpt_account_id":st.account_id.lock().unwrap().clone()}}).to_string().as_bytes())
        ));
    } else {
        resp["account"] = json!({"uuid": "11111111-2222-4333-8444-555555555555", "email_address": "max@example.com"});
    }
    axum::Json(resp).into_response()
}

fn base64url(input: &[u8]) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(input)
}

/// Anthropic 订阅上游：断言 `?beta=true` / Bearer / 必备 beta / 系统首句 / 无 x-api-key，回一条 Messages JSON。
async fn mock_messages(
    State(st): State<Mock>,
    axum::extract::RawQuery(query): axum::extract::RawQuery,
    headers: axum::http::HeaderMap,
    body: axum::body::Bytes,
) -> axum::response::Response {
    st.record(&headers);
    st.remember_body(&body);
    assert_eq!(
        query.as_deref(),
        Some("beta=true"),
        "订阅路径 URL 带 ?beta=true"
    );
    let auth = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    if st.api_rejection.load(Ordering::SeqCst) == 2
        || (st.api_rejection.load(Ordering::SeqCst) == 1 && auth == "Bearer access-1")
    {
        return (
            axum::http::StatusCode::UNAUTHORIZED,
            axum::Json(json!({"error":{"type":"authentication_error"}})),
        )
            .into_response();
    }
    assert!(
        auth.starts_with("Bearer access-"),
        "订阅 token 走 Bearer：{auth}"
    );
    assert!(headers.get("x-api-key").is_none(), "不得再带 x-api-key");
    assert_eq!(
        headers.get_all("anthropic-beta").iter().count(),
        1,
        "anthropic-beta 只能有一行（客户端的已合并进来）"
    );
    let beta = headers
        .get("anthropic-beta")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let betas: Vec<&str> = beta.split(',').map(str::trim).collect();
    for required in ["oauth-2025-04-20", "claude-code-20250219"] {
        assert!(betas.contains(&required), "beta 头缺 {required}：{beta}");
    }
    let req: Value = serde_json::from_slice(&body).unwrap();
    let identity_index =
        usize::from(req["system"][0]["text"].as_str().is_some_and(|text| {
            text.starts_with("x-anthropic-billing-header: cc_version=2.1.290.")
        }));
    assert_eq!(
        req["system"][identity_index]["text"],
        "You are Claude Code, Anthropic's official CLI for Claude.",
        "新版 billing 在 identity 前，旧版 identity 仍在首位"
    );
    if st.cli_mode.load(Ordering::SeqCst) && req["stream"] == true {
        return programming_clients::messages_stream(&req);
    }
    (
        [(
            "access-token-seen",
            auth.trim_start_matches("Bearer ").to_owned(),
        )],
        axum::Json({
            let mut reply = json!({"id":"msg_o","type":"message","role":"assistant","model":"claude-x",
            "content":[{"type":"text","text":"Hello max"}],"stop_reason":"end_turn",
            "usage":{"input_tokens":100,"output_tokens":50}});
            // 带了联网搜索就像上游那样报一次搜索
            if req["tools"].as_array().is_some_and(|tools| {
                tools.iter().any(|t| t["type"] == "web_search_20250305")
            }) {
                reply["usage"]["server_tool_use"] = json!({"web_search_requests": 1});
            }
            reply
        }),
    )
        .into_response()
}

/// 历史里有带 `another-account` 密文的推理项 / 压缩项，且这次还该拒（见 `foreign_rejections`）。
fn rejects_as_foreign(st: &Mock, req: &Value) -> bool {
    st.foreign_reasoning.load(Ordering::SeqCst)
        && req["input"].as_array().is_some_and(|items| {
            items.iter().any(|i| {
                (i["type"] == "reasoning" || i["type"] == "compaction")
                    && i["encrypted_content"]
                        .as_str()
                        .is_some_and(|c| c.contains("another-account"))
            })
        })
        && {
            let left = st.foreign_rejections.load(Ordering::SeqCst);
            if left > 0 {
                st.foreign_rejections.fetch_sub(1, Ordering::SeqCst);
            }
            left != 0
        }
}

/// Codex 订阅上游：断言 chatgpt-account-id / accept / 请求体整形（store=false、stream=true、
/// instructions 存在、system→developer、previous_response_id 保留），只回 SSE（该后端只有流式面）。
async fn mock_codex_responses(
    State(st): State<Mock>,
    headers: axum::http::HeaderMap,
    body: axum::body::Bytes,
) -> axum::response::Response {
    st.codex_calls.fetch_add(1, Ordering::SeqCst);
    st.record(&headers);
    if st.codex_not_found.load(Ordering::SeqCst) {
        return (
            axum::http::StatusCode::NOT_FOUND,
            axum::Json(
                json!({"error":{"type":"not_found_error","message":"no Responses endpoint"}}),
            ),
        )
            .into_response();
    }
    let auth = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    assert!(auth.starts_with("Bearer access-"));
    assert_eq!(
        headers
            .get("chatgpt-account-id")
            .and_then(|v| v.to_str().ok()),
        Some("acct-okapi"),
        "account id 来自 id_token claim"
    );
    assert_eq!(
        headers.get("accept").and_then(|v| v.to_str().ok()),
        Some("text/event-stream")
    );
    let req: Value = serde_json::from_slice(&body).unwrap();
    st.remember_body(&body);
    if rejects_as_foreign(&st, &req) {
        // 上游原文（pydantic/pydantic-ai#4608 里的报错）
        return (
            axum::http::StatusCode::BAD_REQUEST,
            axum::Json(json!({"error":{"message":"The encrypted content for item rs_1 could not be verified. Reason: Encrypted content organization_id did not match the target organization.","type":"invalid_request_error","param":null,"code":"invalid_encrypted_content"}})),
        )
            .into_response();
    }
    if st.cli_mode.load(Ordering::SeqCst) {
        return programming_clients::responses_stream(&req);
    }
    assert_eq!(req["store"], false, "Codex 后端不持久化：store 强制 false");
    assert_eq!(req["stream"], true, "Codex 后端只有流式面");
    assert!(req["instructions"].is_string(), "instructions 键必须存在");
    if let Some(previous) = req.get("previous_response_id") {
        assert_eq!(previous, "resp_prev", "续聊 ID 不能静默丢失");
    }
    assert!(
        req["input"]
            .as_array()
            .is_none_or(|items| items.iter().all(|i| i["role"] != "system")),
        "system 角色改 developer"
    );
    if let Some(error) = st.take_stream_error() {
        // ChatGPT 后端过载时的形状（2026-10-29 线上）：200 + 开场事件，随后流里一个 error 事件，没有产出
        let sse = format!(
            "event: response.created\ndata: {}\n\nevent: error\ndata: {}\n\n",
            json!({"type":"response.created","response":{"id":"resp_e","status":"in_progress"}}),
            json!({"type":"error","sequence_number":3,"error":error}),
        );
        return ([("content-type", "text/event-stream")], sse).into_response();
    }
    let reasoning = if st.codex_reasoning.load(Ordering::SeqCst) {
        concat!(
            "event: response.output_item.added\ndata: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"type\":\"reasoning\",\"id\":\"rs_1\",\"summary\":[]}}\n\n",
            "event: response.reasoning_summary_text.delta\ndata: {\"type\":\"response.reasoning_summary_text.delta\",\"item_id\":\"rs_1\",\"output_index\":0,\"summary_index\":0,\"delta\":\"thinking it over\"}\n\n",
            "event: response.output_item.done\ndata: {\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{\"type\":\"reasoning\",\"id\":\"rs_1\",\"summary\":[{\"type\":\"summary_text\",\"text\":\"thinking it over\"}],\"encrypted_content\":\"gAAAAB-upstream\"}}\n\n",
        )
    } else {
        ""
    };
    let created = "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_o\",\"status\":\"in_progress\"}}\n\n";
    let rest = concat!(
        "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"Hello codex\"}\n\n",
        "event: response.output_item.done\ndata: {\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{\"type\":\"message\",\"id\":\"m1\",\"role\":\"assistant\",\"status\":\"completed\",\"content\":[{\"type\":\"output_text\",\"text\":\"Hello codex\",\"annotations\":[]}]}}\n\n",
        "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_o\",\"object\":\"response\",\"status\":\"completed\",\"model\":\"gpt-5\",\"output\":[],\"usage\":{\"input_tokens\":100,\"input_tokens_details\":{\"cached_tokens\":0,\"cache_write_tokens\":0,\"cache_write_tokens_details\":{\"ttl_30m_tokens\":0,\"ttl_12h_tokens\":0}},\"output_tokens\":50,\"output_tokens_details\":{\"reasoning_tokens\":0},\"total_tokens\":150}}}\n\n",
    );
    let sse = format!("{created}{reasoning}{rest}");
    let served = req["model"].as_str().unwrap_or_default().to_owned();
    (
        [
            ("content-type", "text/event-stream".to_owned()),
            ("x-codex-turn-state", "ts-upstream".to_owned()),
            ("openai-model", served),
            ("x-reasoning-included", "true".to_owned()),
            // 每个响应都带的额度窗口（5 小时窗口用了 42%）
            ("x-codex-primary-used-percent", "42".to_owned()),
            ("x-codex-primary-window-minutes", "300".to_owned()),
            ("x-codex-primary-reset-at", "4102444800".to_owned()),
        ],
        sse,
    )
        .into_response()
}

async fn mock_codex_socket(
    State(st): State<Mock>,
    headers: axum::http::HeaderMap,
    upgrade: axum::extract::ws::WebSocketUpgrade,
) -> axum::response::Response {
    st.record(&headers);
    let auth = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    if st.api_rejection.load(Ordering::SeqCst) == 2
        || (st.api_rejection.load(Ordering::SeqCst) == 1 && auth == "Bearer access-1")
    {
        return axum::http::StatusCode::UNAUTHORIZED.into_response();
    }
    upgrade.on_upgrade(|mut socket| async move {
        while let Some(Ok(axum::extract::ws::Message::Text(_))) = socket.recv().await {
            let value = json!({"type":"response.completed","response":{"id":format!("resp_{}",Uuid::new_v4().simple()),
                "status":"completed", "output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"ok"}]}],
                "usage":{"input_tokens":100,"output_tokens":50}}});
            if socket.send(axum::extract::ws::Message::Text(value.to_string().into())).await.is_err() { break; }
        }
    }).into_response()
}

async fn spawn_mock(mock: Mock) -> SocketAddr {
    let router = Router::new()
        .route("/token", post(mock_token))
        .route("/v1/messages", post(mock_messages))
        .route(
            "/codex/responses",
            post(mock_codex_responses).get(mock_codex_socket),
        )
        .route(
            "/codex/images/generations",
            post(codex_images::mock_codex_images),
        )
        .route("/codex/images/edits", post(codex_images::mock_codex_images))
        .with_state(mock);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    addr
}

struct Env {
    pg: PgPool,
    state: gateway::state::AppState,
    gateway: SocketAddr,
    console: SocketAddr,
    mock: SocketAddr,
    mock_state: Mock,
    admin_token: String,
    user_token: String,
    user_id: i64,
    model: String,
}

// 三个服务 + 两个用户的装配放同一视野
#[allow(clippy::too_many_lines)]
async fn setup() -> Env {
    okapi_store::test_support::assert_isolated();
    let database_url = std::env::var("DATABASE_URL").expect("需要 DATABASE_URL");
    let redis_url = std::env::var("OKAPI_REDIS_URL").expect("需要 OKAPI_REDIS_URL");
    let pg = okapi_store::connect_pg(&database_url).await.unwrap();
    okapi_store::run_migrations(&pg).await.unwrap();
    // 测试 mock 在 127.0.0.1：token_url 覆写要过 SSRF 闸，放开私网
    sqlx::query!(
        r#"INSERT INTO settings (key, value) VALUES ('ssrf_policy', '{"allow_http": true, "allow_private": true}')
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"#
    )
    .execute(&pg)
    .await
    .unwrap();

    let suffix = Uuid::new_v4().simple().to_string();
    let model = format!("m-oa-{}", &suffix[..10]);
    let admin_id = okapi_store::provision::create_user(&pg, &format!("oa-adm-{suffix}"))
        .await
        .unwrap();
    sqlx::query!("UPDATE users SET role = 100 WHERE id = $1", admin_id)
        .execute(&pg)
        .await
        .unwrap();
    let admin_token = format!("sk-okapi-oa-adm-{suffix}");
    okapi_store::provision::create_api_key(&pg, admin_id, &hash(&admin_token), "sk-oa-adm")
        .await
        .unwrap();
    let user_id = okapi_store::provision::create_user(&pg, &format!("oa-u-{suffix}"))
        .await
        .unwrap();
    let user_token = format!("sk-okapi-oa-u-{suffix}");
    okapi_store::provision::create_api_key(&pg, user_id, &hash(&user_token), "sk-oa-u")
        .await
        .unwrap();
    okapi_store::provision::create_model_ratio(&pg, &model, "500", "2", "0.5")
        .await
        .unwrap();

    let mock_state = Mock {
        cli_mode: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        token_calls: Arc::new(AtomicUsize::new(0)),
        codex_calls: Arc::new(AtomicUsize::new(0)),
        codex_not_found: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        delay_refresh: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        delay_second_exchange: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        refresh_started: Arc::default(),
        refresh_continue: Arc::default(),
        account_id: Arc::new(std::sync::Mutex::new("acct-okapi".to_owned())),
        api_rejection: Arc::new(AtomicUsize::new(0)),
        refresh_unavailable: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        reject_refresh: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        last_headers: Arc::default(),
        last_body: Arc::default(),
        foreign_reasoning: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        foreign_rejections: Arc::new(std::sync::atomic::AtomicI64::new(-1)),
        codex_stream_error: Arc::default(),
        codex_stream_error_once: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        codex_reasoning: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        codex_images: Arc::new(AtomicUsize::new(0)),
        image_usage_limit: Arc::new(std::sync::atomic::AtomicBool::new(false)),
    };
    let mock = spawn_mock(mock_state.clone()).await;

    published_pricing::publish(&pg, admin_id).await;
    let state = gateway::build_state(&database_url, &redis_url, "test-node", None, None)
        .await
        .unwrap();
    state
        .ledger
        .credit(user_id, Money::from_micros(10_000_000))
        .await
        .unwrap();
    let gw = gateway::router(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gateway_addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(
            listener,
            gw.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    let cs = console::router(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let console_addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, cs).await.unwrap();
    });
    Env {
        pg,
        state,
        gateway: gateway_addr,
        console: console_addr,
        mock,
        mock_state,
        admin_token,
        user_token,
        user_id,
        model,
    }
}

fn hash(token: &str) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(token.as_bytes()))
}

/// 走控制面两步登录建渠道；返回 (channel_id, channel_key_id)。
async fn login_channel(env: &Env, provider: &str) -> (i64, i64) {
    let client = reqwest::Client::new();
    let started: Value = client
        .post(format!("http://{}/admin/channels/oauth/start", env.console))
        .bearer_auth(&env.admin_token)
        .json(&json!({"provider": provider}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let authorize = started["authorize_url"].as_str().unwrap();
    let state = started["state"].as_str().unwrap();
    // 授权 URL 形状：PKCE + 各家 client_id
    let url = reqwest::Url::parse(authorize).unwrap();
    let q: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
    assert_eq!(q["code_challenge_method"], "S256");
    assert_eq!(q["state"], state);
    // 站长"贴回"的 code：Anthropic 形态 code#state / Codex 形态整个回调 URL
    let pasted = if provider == "anthropic_max" {
        format!("auth-code-1#{state}")
    } else {
        format!("http://localhost:1455/auth/callback?code=auth-code-1&state={state}")
    };
    let resp = client
        .post(format!(
            "http://{}/admin/channels/oauth/exchange",
            env.console
        ))
        .bearer_auth(&env.admin_token)
        .json(&json!({
            "state": state, "code": pasted,
            "name": format!("{provider}-{}", Uuid::new_v4().simple()),
            "models": [env.model],
            "token_url": format!("http://{}/token", env.mock),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200, "{}", resp.text().await.unwrap());
    let body: Value = resp.json().await.unwrap();
    let channel_id = body["channel_id"].as_i64().unwrap();
    let key_id = body["channel_key_id"].as_i64().unwrap();
    // 上游地址指向 mock（登录默认写官方地址）
    let base = if provider == "anthropic_max" {
        format!("http://{}/v1", env.mock)
    } else {
        format!("http://{}/codex", env.mock)
    };
    sqlx::query!(
        r#"UPDATE channels SET api_base = $2 WHERE id = $1"#,
        channel_id,
        base
    )
    .execute(&env.pg)
    .await
    .unwrap();
    env.state.invalidate_routing_caches();
    (channel_id, key_id)
}

async fn read_cred(env: &Env, key_id: i64) -> OAuthCredential {
    let plain =
        okapi_store::admin::read_key_credential(&env.pg, key_id, env.state.master_key.as_deref())
            .await
            .unwrap()
            .unwrap();
    OAuthCredential::parse(&plain).expect("OAuth 形态凭证")
}

/// 把凭证到期时间改到过去，让下一请求触发刷新。
async fn expire_cred(env: &Env, key_id: i64) {
    let mut cred = read_cred(env, key_id).await;
    cred.expires_at = chrono::Utc::now().timestamp() - 10;
    okapi_store::admin::write_key_credential(
        &env.pg,
        key_id,
        &cred.to_plaintext(),
        env.state.master_key.as_deref(),
    )
    .await
    .unwrap();
    env.state.invalidate_routing_caches();
}

/// 关掉 Codex 渠道的「Chat / Claude / Gemini 转 Responses」（缺省开）。
async fn responses_only(env: &Env, channel_id: i64) {
    sqlx::query(
        r#"UPDATE channels SET capabilities = '{"chat_via_responses": false}'::jsonb WHERE id = $1"#,
    )
    .bind(channel_id)
    .execute(&env.pg)
    .await
    .unwrap();
    env.state.invalidate_routing_caches();
}

async fn chat(env: &Env) -> reqwest::Response {
    reqwest::Client::new()
        .post(format!("http://{}/v1/chat/completions", env.gateway))
        .bearer_auth(&env.user_token)
        .json(&json!({"model": env.model, "max_tokens": 64,
            "messages": [{"role": "user", "content": format!("q-{}", Uuid::new_v4())}]}))
        .send()
        .await
        .unwrap()
}

#[tokio::test]
// 登录 → 请求 → 刷新 → 作废是同一把凭证的生命周期，前一步的状态就是后一步的前提，拆开要逐段重建
#[allow(clippy::too_many_lines)]
async fn anthropic_max_login_request_refresh_and_invalidate() {
    let env = setup().await;
    let (_channel_id, key_id) = login_channel(&env, "anthropic_max").await;
    let cred = read_cred(&env, key_id).await;
    assert_eq!(cred.access_token, "access-1");
    assert_eq!(cred.refresh_token, "refresh-1");
    assert_eq!(
        cred.account_label.as_deref(),
        Some("max@example.com"),
        "换码响应的 account.email_address"
    );
    let kind = sqlx::query_scalar!(
        r#"SELECT credential_kind FROM channel_keys WHERE id = $1"#,
        key_id
    )
    .fetch_one(&env.pg)
    .await
    .unwrap();
    assert_eq!(kind, 1, "credential_kind = oauth_refresh");
    assert_eq!(
        env.mock_state.token_calls.load(Ordering::SeqCst),
        1,
        "换码一次"
    );

    // 请求：OpenAI 入口 → anthropic_max（mock 断言 Bearer / beta / 系统首句）
    let resp = chat(&env).await;
    assert_eq!(resp.status(), 200, "{}", resp.text().await.unwrap());
    assert_eq!(
        resp.headers()
            .get("access-token-seen")
            .map(|v| v.to_str().unwrap()),
        None,
        "上游私有头不透出给客户端"
    );
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["choices"][0]["message"]["content"], "Hello max");
    assert_eq!(
        env.mock_state.token_calls.load(Ordering::SeqCst),
        1,
        "未到期不刷新"
    );

    // 到期 → 并发两请求只刷一次，refresh 轮转回写
    expire_cred(&env, key_id).await;
    let (a, b) = tokio::join!(chat(&env), chat(&env));
    assert_eq!(a.status(), 200);
    assert_eq!(b.status(), 200);
    assert_eq!(
        env.mock_state.token_calls.load(Ordering::SeqCst),
        2,
        "并发只刷一次（单飞 + Redis 锁）"
    );
    let cred = read_cred(&env, key_id).await;
    assert_eq!(cred.access_token, "access-2");
    assert_eq!(cred.refresh_token, "refresh-2", "refresh 轮转须回写");
    assert!(cred.expires_at > chrono::Utc::now().timestamp() + 3600);

    // Anthropic 入口透传同样可用；真实 Claude Code 客户端的身份头原样到上游，
    // 它自带的 beta 与必备项合并，鉴权头不受客户端影响
    let resp = reqwest::Client::new()
        .post(format!("http://{}/v1/messages", env.gateway))
        .header("x-api-key", &env.user_token)
        .header("anthropic-version", "2023-06-01")
        .header("user-agent", "claude-cli/9.9.9 (external, cli)")
        .header("x-app", "cli")
        .header("x-stainless-lang", "js")
        .header("anthropic-beta", "context-1m-2025-08-07")
        .json(&json!({"model": env.model, "max_tokens": 64,
            "messages": [{"role": "user", "content": "hi"}]}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200, "{}", resp.text().await.unwrap());
    assert_eq!(
        env.mock_state.seen("user-agent").as_deref(),
        Some("claude-cli/9.9.9 (external, cli)"),
        "客户端 UA 原样透传"
    );
    assert_eq!(env.mock_state.seen("x-app").as_deref(), Some("cli"));
    assert_eq!(
        env.mock_state.seen("x-stainless-lang").as_deref(),
        Some("js")
    );
    let beta = env.mock_state.seen("anthropic-beta").unwrap();
    assert!(
        beta.contains("context-1m-2025-08-07") && beta.contains("oauth-2025-04-20"),
        "客户端 beta 与必备项合并：{beta}"
    );
    assert!(
        env.mock_state.seen("x-api-key").is_none(),
        "客户端给网关的 x-api-key（用户 token）绝不能透传到上游"
    );

    // 刷新被拒（invalid_grant）→ key 进 invalid(6)，请求无候选
    env.mock_state.reject_refresh.store(true, Ordering::SeqCst);
    expire_cred(&env, key_id).await;
    let resp = chat(&env).await;
    assert_eq!(resp.status(), 502, "{}", resp.text().await.unwrap());
    let status = sqlx::query_scalar!(r#"SELECT status FROM channel_keys WHERE id = $1"#, key_id)
        .fetch_one(&env.pg)
        .await
        .unwrap();
    assert_eq!(status, 6, "refresh token 失效 → invalid，仅人工重登可恢复");

    // 计费：三笔成功请求各 (100×1 + 50×2) × 500 × 2 = 200_000
    let amounts: Vec<i64> = sqlx::query_scalar!(
        r#"SELECT amount_micro FROM billing_records WHERE user_id = $1 AND log_type = 2 AND status = 20"#,
        env.user_id
    )
    .fetch_all(&env.pg)
    .await
    .unwrap();
    assert_eq!(amounts.len(), 4);
    assert!(amounts.iter().all(|a| *a == 200_000));
}

async fn seed_codex_previous_response(env: &Env) {
    let api_key_id: i64 = sqlx::query_scalar("SELECT id FROM api_keys WHERE key_hash=$1")
        .bind(hash(&env.user_token))
        .fetch_one(&env.pg)
        .await
        .unwrap();
    let candidates = okapi_store::channels::candidates_for_model(
        &env.pg,
        &env.model,
        &["default"],
        env.state.master_key.as_deref(),
    )
    .await
    .unwrap();
    let binding = okapi::kernel::sched_redis::response_affinity::ResponseBinding::from_candidate(
        &candidates[0],
    );
    env.state
        .sched
        .response_binding_set(env.user_id, api_key_id, "resp_prev", &binding)
        .await
        .unwrap();
}

#[tokio::test]
async fn codex_login_routes_only_responses_ingress() {
    let env = setup().await;
    let (channel_id, key_id) = login_channel(&env, "codex").await;
    let cred = read_cred(&env, key_id).await;
    assert_eq!(
        cred.account_id.as_deref(),
        Some("acct-okapi"),
        "account_id 取自 id_token claim"
    );
    assert_eq!(
        cred.account_label.as_deref(),
        Some("codex@example.com"),
        "账号邮箱取自 id_token 的 email claim，供控制台展示"
    );

    seed_codex_previous_response(&env).await;

    // /v1/responses 非流式入口 → Codex 后端（mock 断言请求体整形，只回 SSE）→ 网关聚合回 JSON
    let resp = reqwest::Client::new()
        .post(format!("http://{}/v1/responses", env.gateway))
        .bearer_auth(&env.user_token)
        .json(&json!({"model": env.model, "store": true, "previous_response_id": "resp_prev",
            "input": [{"role": "system", "content": "be terse"}, {"role": "user", "content": "hi"}]}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200, "{}", resp.text().await.unwrap());
    let body: Value = resp.json().await.unwrap();
    assert_eq!(
        body["output"][0]["content"][0]["text"], "Hello codex",
        "终态事件 output 为空时用 output_item.done 拼回：{body}"
    );
    assert_eq!(body["usage"]["input_tokens"], 100);
    assert_eq!(
        env.mock_state.seen("originator").as_deref(),
        Some("codex_cli_rs"),
        "客户端没带 originator 时用缺省值"
    );

    // 真实 Codex CLI 的身份头透传；流式请求原样透出 SSE
    let resp = reqwest::Client::new()
        .post(format!("http://{}/v1/responses", env.gateway))
        .bearer_auth(&env.user_token)
        .header("originator", "codex_vscode")
        .header("session_id", "sess-1")
        .header("user-agent", "codex_vscode/1.2.3 (Mac OS 15; arm64)")
        .json(&json!({"model": env.model, "input": "hi", "stream": true}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200, "{}", resp.text().await.unwrap());
    assert!(
        resp.headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|ct| ct.starts_with("text/event-stream"))
    );
    let text = resp.text().await.unwrap();
    assert!(text.contains("response.completed"), "{text}");
    assert_eq!(
        env.mock_state.seen("originator").as_deref(),
        Some("codex_vscode")
    );
    assert_eq!(env.mock_state.seen("session_id").as_deref(), Some("sess-1"));
    assert_eq!(
        env.mock_state.seen("user-agent").as_deref(),
        Some("codex_vscode/1.2.3 (Mac OS 15; arm64)")
    );

    // 计费：两笔成功请求都从 usage 结算（非流式那笔的 usage 来自聚合出的终态事件）；
    // 流式结算在流结束后异步落库，轮询等待
    let mut settled = 0;
    for _ in 0..50 {
        settled = sqlx::query_scalar!(
            r#"SELECT count(*) AS "n!" FROM billing_records WHERE user_id = $1 AND log_type = 2 AND status = 20"#,
            env.user_id
        )
        .fetch_one(&env.pg)
        .await
        .unwrap();
        if settled == 2 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert_eq!(settled, 2, "两笔都应按 usage 结算");

    // 关掉「Chat / Claude 转 Responses」（缺省是开的，见 `codex_serves_chat_and_claude_clients_as_codex`）后
    // chat 入口不路由 codex 渠道：明确告诉调用方改用 Responses，而非让它重试 503。
    responses_only(&env, channel_id).await;
    let resp = chat(&env).await;
    assert_eq!(resp.status(), 400);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "unsupported_endpoint");
    assert!(
        body["error"]["param"]
            .as_str()
            .unwrap()
            .split(',')
            .any(|p| p == "/v1/responses")
    );
    assert!(body["error"]["request_id"].as_str().is_some());

    // embeddings 同样不路由
    let resp = reqwest::Client::new()
        .post(format!("http://{}/v1/embeddings", env.gateway))
        .bearer_auth(&env.user_token)
        .json(&json!({"model": env.model, "input": "x"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 503);
}

/// Chat / Claude 客户端用 Codex 订阅（同 Sub2API）：缺省转成 Responses 接下。出站是配套的一套 Codex 身份
/// （客户端自己的身份头不转），带推理摘要与密文、按会话派生的缓存键（同会话不变，和会话头同值）；
/// 上游的推理密文经 thinking 签名回到 Claude 客户端，下一轮原样带回成推理项。
#[tokio::test]
// 同一渠道上 Chat / Claude 两种客户端各走一遍，断言的是同一套出站整形
#[allow(clippy::too_many_lines)]
async fn codex_serves_chat_and_claude_clients_as_codex() {
    let env = setup().await;
    login_channel(&env, "codex").await;
    env.mock_state.codex_reasoning.store(true, Ordering::SeqCst);
    let seen = |name: &str| env.mock_state.seen(name);
    let assert_codex_identity = || {
        let agent = seen("user-agent").unwrap_or_default();
        assert!(agent.starts_with("codex_cli_rs/"), "{agent}");
        assert_eq!(seen("originator").as_deref(), Some("codex_cli_rs"));
    };

    // 工具带可选字段、没写 strict：上游收到的要明写 false，不然它会按严格模式改成必填
    let tool_schema = json!({"type": "object", "required": ["q"],
        "properties": {"q": {"type": "string"}, "limit": {"type": "integer"}}});
    let assert_tool_is_not_strict = |upstream: &Value| {
        assert_eq!(upstream["tools"][0]["name"], "lookup", "{upstream}");
        assert_eq!(upstream["tools"][0]["strict"], false, "{upstream}");
        assert_eq!(upstream["tools"][0]["parameters"], tool_schema);
    };

    // OpenAI SDK 的 Chat 请求
    let chat_body = json!({"model": env.model, "max_tokens": 64, "messages": [
        {"role": "system", "content": "be terse"},
        {"role": "user", "content": "hello codex"}],
        "tools": [{"type": "function", "function": {"name": "lookup", "parameters": tool_schema}}]});
    let send_chat = || {
        reqwest::Client::new()
            .post(format!("http://{}/v1/chat/completions", env.gateway))
            .bearer_auth(&env.user_token)
            .header("user-agent", "OpenAI/Python 2.1.0")
            .header("x-stainless-lang", "python")
            .json(&chat_body)
            .send()
    };
    let resp = send_chat().await.unwrap();
    assert_eq!(resp.status(), 200, "{}", resp.text().await.unwrap());
    let body: Value = resp.json().await.unwrap();
    let message = &body["choices"][0]["message"];
    assert_eq!(message["content"], "Hello codex", "{body}");
    assert_eq!(
        message["reasoning_content"], "thinking it over",
        "看得到思考过程"
    );
    let upstream = env.mock_state.last_body().unwrap();
    assert_eq!(upstream["reasoning"]["summary"], "auto", "{upstream}");
    assert_eq!(upstream["include"], json!(["reasoning.encrypted_content"]));
    assert_eq!(
        upstream["instructions"], "",
        "system prompt lives in input[0] developer message so GPT-6.2+ caches it"
    );
    assert_eq!(upstream["input"][0]["role"], "developer");
    assert_eq!(upstream["input"][0]["content"][0]["text"], "be terse");
    assert_eq!(upstream["input"][1]["role"], "user");
    assert_eq!(upstream["input"][1]["content"][0]["text"], "hello codex");
    assert_tool_is_not_strict(&upstream);
    let chat_key = upstream["prompt_cache_key"].as_str().unwrap().to_owned();
    assert!(
        Uuid::parse_str(&chat_key).is_ok(),
        "会话 id 是 UUID：{chat_key}"
    );
    assert_eq!(seen("session-id").as_deref(), Some(chat_key.as_str()));
    assert_eq!(seen("thread-id").as_deref(), Some(chat_key.as_str()));
    assert_codex_identity();
    assert_eq!(seen("x-stainless-lang"), None, "别家客户端的身份头不转");
    // 同一段对话再来一轮：缓存键不变
    let resp = send_chat().await.unwrap();
    assert_eq!(resp.status(), 200, "{}", resp.text().await.unwrap());
    assert_eq!(
        env.mock_state.last_body().unwrap()["prompt_cache_key"],
        chat_key.as_str()
    );

    // Claude Code 的 Messages 流式请求：上一轮经 GPT 回来的 thinking 签名是 OpenAI 密文，原样带回
    let resp = reqwest::Client::new()
        .post(format!("http://{}/v1/messages", env.gateway))
        .bearer_auth(&env.user_token)
        .header("anthropic-version", "2023-06-01")
        .header("anthropic-beta", "oauth-2025-04-20")
        .header("x-app", "cli")
        .header("x-claude-code-session-id", "cc-session-1")
        .header("user-agent", "claude-cli/2.1.341 (external, cli)")
        .json(
            &json!({"model": env.model, "max_tokens": 256, "stream": true,
            "thinking": {"type": "adaptive"}, "output_config": {"effort": "high"},
            "tools": [{"name": "lookup", "input_schema": tool_schema}],
            "messages": [
                {"role": "user", "content": "hi"},
                {"role": "assistant", "content": [
                    {"type": "thinking", "thinking": "earlier", "signature": "gAAAAB-earlier"},
                    {"type": "text", "text": "hello"}]},
                {"role": "user", "content": "again"}]}),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200, "{}", resp.text().await.unwrap());
    let text = resp.text().await.unwrap();
    assert!(text.contains("thinking it over"), "{text}");
    let signature = json!({"type": "signature_delta", "signature": "gAAAAB-upstream"});
    assert!(
        text.lines()
            .filter_map(|line| line.strip_prefix("data: "))
            .filter_map(|data| serde_json::from_str::<Value>(data).ok())
            .any(|event| event["delta"] == signature),
        "上游推理密文成了 thinking 签名：{text}"
    );
    assert!(text.contains("Hello codex"), "{text}");
    let upstream = env.mock_state.last_body().unwrap();
    let reasoning: Vec<&Value> = upstream["input"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| item["type"] == "reasoning")
        .collect();
    assert_eq!(
        reasoning,
        [&json!({"type": "reasoning", "summary": [], "encrypted_content": "gAAAAB-earlier"})],
        "{upstream}"
    );
    assert_eq!(upstream["reasoning"]["summary"], "auto");
    assert_tool_is_not_strict(&upstream);
    let claude_key = upstream["prompt_cache_key"].as_str().unwrap();
    assert_ne!(claude_key, chat_key, "不同会话不同缓存键");
    assert_eq!(seen("session-id").as_deref(), Some(claude_key));
    assert_codex_identity();
    for header in ["x-app", "anthropic-beta", "x-claude-code-session-id"] {
        assert_eq!(seen(header), None, "{header} 不转给 ChatGPT");
    }
}

/// Codex CLI 0.160 经网关模式实发的头（本地录制）：连字符会话头、子代理头原样到上游；
/// 它的 HTTP 请求不带 OpenAI-Beta，网关也不替它补。
#[tokio::test]
async fn codex_forwards_cli_0160_identity_headers_without_inventing_beta() {
    let env = setup().await;
    login_channel(&env, "codex").await;
    let forwarded = [
        (
            "user-agent",
            "codex_exec/0.160.0 (Mac OS 26.5.1; arm64) unknown (codex_exec; 0.160.0)",
        ),
        ("originator", "codex_exec"),
        ("session-id", "thread-1"),
        ("thread-id", "thread-1"),
        ("x-openai-subagent", "review"),
        ("x-codex-parent-thread-id", "thread-0"),
        ("x-codex-window-id", "thread-1:0"),
        ("x-codex-turn-metadata", r#"{"turn_id":"turn-1"}"#),
        // 0.177 起多出的两个
        ("x-codex-exclude", "tools,usage.attribution"),
        (
            "x-codex-exclude-stream-fields",
            "delta.sequence_number,reasoning.added.encrypted_content",
        ),
    ];
    let mut request = reqwest::Client::new()
        .post(format!("http://{}/v1/responses", env.gateway))
        .bearer_auth(&env.user_token);
    for (name, value) in forwarded {
        request = request.header(name, value);
    }
    let resp = request
        .json(&json!({"model": env.model, "input": "hi", "stream": true,
            "prompt_cache_key": "thread-1"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200, "{}", resp.text().await.unwrap());
    assert!(resp.text().await.unwrap().contains("response.completed"));
    for (name, value) in forwarded {
        assert_eq!(env.mock_state.seen(name).as_deref(), Some(value), "{name}");
    }
    assert_eq!(env.mock_state.seen("openai-beta"), None);
}

/// 上游的轮内粘性令牌回给客户端（带账号标签）；客户端带回时只转给签发它的账号。
#[tokio::test]
async fn codex_turn_state_returns_to_the_client_and_only_to_its_account() {
    let env = setup().await;
    login_channel(&env, "codex").await;
    let send = |turn_state: Option<&str>, stream: bool| {
        let mut request = reqwest::Client::new()
            .post(format!("http://{}/v1/responses", env.gateway))
            .bearer_auth(&env.user_token)
            .json(&json!({"model": env.model, "input": "hi", "stream": stream}));
        if let Some(value) = turn_state {
            request = request.header("x-codex-turn-state", value);
        }
        request.send()
    };
    let relayed = |resp: &reqwest::Response| {
        resp.headers()
            .get("x-codex-turn-state")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned)
    };

    let resp = send(None, true).await.unwrap();
    assert_eq!(resp.status(), 200);
    let issued = relayed(&resp).expect("stream response relays the turn state");
    let (tag, raw) = issued.split_once('.').unwrap();
    assert_eq!((tag.len(), raw), (16, "ts-upstream"));
    resp.text().await.unwrap();
    assert_eq!(env.mock_state.seen("x-codex-turn-state"), None);

    // 同一轮带回：去掉标签后转给签发它的账号；非流式响应同样回传
    let resp = send(Some(&issued), false).await.unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(relayed(&resp).as_deref(), Some(issued.as_str()));
    assert_eq!(
        env.mock_state.seen("x-codex-turn-state").as_deref(),
        Some("ts-upstream")
    );

    // 别的账号签发的、或不是网关签发的令牌都不转
    for foreign in ["0000000000000000.ts-upstream", "ts-upstream"] {
        let resp = send(Some(foreign), true).await.unwrap();
        assert_eq!(resp.status(), 200);
        resp.text().await.unwrap();
        assert_eq!(env.mock_state.seen("x-codex-turn-state"), None, "{foreign}");
    }
}

/// Codex 渠道只接官方客户端（`extensions.codex_client`）：第三方客户端与版本不在窗口里的被挡下，
/// 说清原因；官方客户端（UA / originator + x-codex- 头）放行。写入时校验版本格式，非 Codex 渠道不收。
#[tokio::test]
async fn codex_channel_can_accept_only_official_clients() {
    let env = setup().await;
    let (channel, _) = login_channel(&env, "codex").await;
    let set_gate = |gate: Value| {
        sqlx::query("UPDATE channels SET settings = jsonb_set(settings, '{extensions}', jsonb_build_object('codex_client', $2::jsonb)) WHERE id = $1")
            .bind(channel)
            .bind(gate)
            .execute(&env.pg)
    };
    set_gate(json!({"official_only": true, "min_version": "0.161.0"}))
        .await
        .unwrap();
    let send = |official: bool| {
        let mut request = reqwest::Client::new()
            .post(format!("http://{}/v1/responses", env.gateway))
            .bearer_auth(&env.user_token)
            .json(&json!({"model": env.model, "input": "hi", "stream": true}));
        if official {
            request = request
                .header(
                    "user-agent",
                    "codex_exec/0.160.0 (Mac OS 26.5.1; arm64) unknown (codex_exec; 0.160.0)",
                )
                .header("originator", "codex_exec")
                .header("x-codex-window-id", "window-1");
        }
        request.send()
    };
    let refused = |resp: reqwest::Response| async move {
        assert_eq!(resp.status(), 403);
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["error"]["code"], "codex_client_required", "{body}");
        body["error"]["param"].as_str().unwrap().to_owned()
    };
    assert_eq!(refused(send(false).await.unwrap()).await, "official_client");
    assert_eq!(
        refused(send(true).await.unwrap()).await,
        "min_version:0.161.0"
    );

    set_gate(json!({"official_only": true, "min_version": "0.150.0"}))
        .await
        .unwrap();
    // 直接写库改了渠道：补上控制台接口会发的失效
    env.state.invalidate_routing_caches_local();
    let resp = send(true).await.unwrap();
    assert_eq!(resp.status(), 200);
    resp.text().await.unwrap();
    assert_eq!(refused(send(false).await.unwrap()).await, "official_client");
    // 计数接口同一道闸：第三方客户端不能拿这类账号的凭证打上游计数（以前这条路没判）
    let count = reqwest::Client::new()
        .post(format!("http://{}/v1/responses/input_tokens", env.gateway))
        .bearer_auth(&env.user_token)
        .json(&json!({"model": env.model, "input": "hi"}))
        .send()
        .await
        .unwrap();
    assert_eq!(refused(count).await, "official_client");

    // 控制台：版本必须是 x.y.z；Claude 渠道不收这个扩展
    let patch = |id: i64, extensions: Value| {
        reqwest::Client::new()
            .patch(format!("http://{}/admin/channels/{id}", env.console))
            .bearer_auth(&env.admin_token)
            .json(&json!({"settings": {"extensions": extensions}}))
            .send()
    };
    let resp = patch(
        channel,
        json!({"codex_client": {"official_only": true, "min_version": "0.150"}}),
    )
    .await
    .unwrap();
    assert_eq!(resp.status(), 400);
    let resp = patch(
        channel,
        json!({"codex_client": {"official_only": true, "max_version": "0.170.0"}}),
    )
    .await
    .unwrap();
    assert_eq!(resp.status(), 200);
    let (claude, _) = login_channel(&env, "anthropic_max").await;
    let resp = patch(claude, json!({"codex_client": {"official_only": true}}))
        .await
        .unwrap();
    assert_eq!(resp.status(), 400);
}

/// Codex CLI 读的另外两个头也回给客户端：`openai-model` 是上游实际服务的模型，渠道映射过的名字
/// 要换回客户端请求的名字（不然 CLI 会误报模型被换）；`x-reasoning-included` 原样。
#[tokio::test]
async fn codex_model_and_reasoning_headers_reach_the_client() {
    let env = setup().await;
    let (channel, _) = login_channel(&env, "codex").await;
    let header = |resp: &reqwest::Response, name: &str| {
        resp.headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned)
    };
    for stream in [true, false] {
        let resp = reqwest::Client::new()
            .post(format!("http://{}/v1/responses", env.gateway))
            .bearer_auth(&env.user_token)
            .json(&json!({"model": env.model, "input": "hi", "stream": stream}))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
        assert_eq!(
            header(&resp, "openai-model").as_deref(),
            Some(env.model.as_str())
        );
        assert_eq!(
            header(&resp, "x-reasoning-included").as_deref(),
            Some("true")
        );
        resp.text().await.unwrap();
    }
    // 渠道把对外名映射成别的上游名：上游回的是映射后的名字，客户端看到的仍是它请求的名字
    sqlx::query("UPDATE channels SET model_mapping = jsonb_build_object($1::text, 'gpt-upstream-name') WHERE id = $2")
        .bind(&env.model)
        .bind(channel)
        .execute(&env.pg)
        .await
        .unwrap();
    // 直接写库改了渠道：补上控制台接口会发的失效
    env.state.invalidate_routing_caches_local();
    let resp = reqwest::Client::new()
        .post(format!("http://{}/v1/responses", env.gateway))
        .bearer_auth(&env.user_token)
        .json(&json!({"model": env.model, "input": "hi", "stream": true}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(
        env.mock_state.last_body().unwrap()["model"],
        "gpt-upstream-name"
    );
    assert_eq!(
        header(&resp, "openai-model").as_deref(),
        Some(env.model.as_str())
    );
    resp.text().await.unwrap();
}

#[tokio::test]
async fn codex_404_does_not_replay_or_fallback_to_chat() {
    let env = setup().await;
    login_channel(&env, "codex").await;
    env.mock_state.codex_not_found.store(true, Ordering::SeqCst);
    let response = reqwest::Client::new()
        .post(format!("http://{}/v1/responses", env.gateway))
        .bearer_auth(&env.user_token)
        .json(&json!({"model":env.model,"input":"hi"}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 404, "{}", response.text().await.unwrap());
    assert_eq!(env.mock_state.codex_calls.load(Ordering::SeqCst), 1);
    assert_eq!(env.mock_state.token_calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        env.state
            .ledger
            .balance(env.user_id)
            .await
            .unwrap()
            .as_micros(),
        10_000_000,
        "an unsupported endpoint must refund the hold"
    );
    assert!(
        env.state
            .ledger
            .list_reservations(env.user_id)
            .await
            .unwrap()
            .is_empty()
    );
}

/// 会话换了 Codex 账号：历史里上个账号签发的加密推理项新账号验不过（400 invalid_encrypted_content）。
/// 网关去掉推理项在同一账号上重发一次，客户端拿到正常回复，其余历史原样保留；记下这个账号拒过的密文，
/// 下一轮转发前就去掉，不再先吃一次 400，新账号自己签发的推理项照常带上。
#[tokio::test]
async fn codex_foreign_encrypted_reasoning_is_dropped_and_remembered() {
    let env = setup().await;
    login_channel(&env, "codex").await;
    env.mock_state
        .foreign_reasoning
        .store(true, Ordering::SeqCst);
    let post = |input: Value| {
        reqwest::Client::new()
            .post(format!("http://{}/v1/responses", env.gateway))
            .bearer_auth(&env.user_token)
            .header("session_id", "sess-switch")
            .json(&json!({"model": env.model, "stream": true, "store": false,
                "include": ["reasoning.encrypted_content"], "input": input}))
            .send()
    };
    let completed = |response: reqwest::Response| async move {
        assert_eq!(response.status(), 200);
        assert!(
            response
                .text()
                .await
                .unwrap()
                .contains("response.completed")
        );
    };
    let foreign = json!({"type": "reasoning", "id": "rs_1", "summary": [], "encrypted_content": "gAAAA-another-account"});
    let input = json!([
        {"role": "user", "content": "first"},
        foreign,
        {"type": "function_call", "call_id": "call_1", "name": "shell", "arguments": "{}"},
        {"type": "function_call_output", "call_id": "call_1", "output": "ok"},
        {"role": "user", "content": "second"}
    ]);
    completed(post(input.clone()).await.unwrap()).await;
    assert_eq!(
        env.mock_state.codex_calls.load(Ordering::SeqCst),
        2,
        "只重发一次"
    );
    let sent = env.mock_state.last_body().unwrap();
    let kept: Vec<Value> = input
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| item["type"] != "reasoning")
        .cloned()
        .collect();
    assert_eq!(sent["input"], Value::Array(kept), "只去掉推理项");
    assert_eq!(sent["include"], json!(["reasoning.encrypted_content"]));

    // 下一轮：历史里还留着那段密文，另有本账号刚签发的推理项
    env.mock_state.codex_calls.store(0, Ordering::SeqCst);
    let own = json!({"type": "reasoning", "id": "rs_2", "summary": [], "encrypted_content": "gAAAA-issued-here"});
    let mut next = input.as_array().unwrap().clone();
    next.extend([own.clone(), json!({"role": "user", "content": "third"})]);
    completed(post(Value::Array(next.clone())).await.unwrap()).await;
    assert_eq!(
        env.mock_state.codex_calls.load(Ordering::SeqCst),
        1,
        "拒过的密文转发前就去掉，不再先吃一次 400"
    );
    let sent = env.mock_state.last_body().unwrap();
    let expected: Vec<Value> = next.into_iter().filter(|item| *item != foreign).collect();
    assert_eq!(
        sent["input"],
        Value::Array(expected),
        "本账号签发的推理项留着"
    );

    // 只有这一个账号（最后一个候选）：压缩项也验不过时连它一起去掉重发，不让会话一直 400
    env.mock_state.codex_calls.store(0, Ordering::SeqCst);
    let response = reqwest::Client::new()
        .post(format!("http://{}/v1/responses", env.gateway))
        .bearer_auth(&env.user_token)
        .json(&json!({"model": env.model, "stream": true, "input": [
            {"type": "compaction", "encrypted_content": "gAAAA-another-account-summary"},
            {"type": "reasoning", "id": "rs_3", "summary": [], "encrypted_content": "x"},
            {"role": "user", "content": "fourth"}]}))
        .send()
        .await
        .unwrap();
    completed(response).await;
    assert_eq!(
        env.mock_state.codex_calls.load(Ordering::SeqCst),
        2,
        "最多重发一次"
    );
    let sent = env.mock_state.last_body().unwrap();
    assert_eq!(
        sent["input"],
        json!([{"role": "user", "content": "fourth"}]),
        "压缩项与推理项都去掉"
    );
}

/// 压缩项替代了压缩前的全部历史，去掉就丢上下文：验不过时先原样改投下一个账号（签发它的账号
/// 可能就在候选里），那边收了就不去。
#[tokio::test]
async fn codex_foreign_compaction_tries_another_account_before_dropping_it() {
    let env = setup().await;
    login_channel(&env, "codex").await;
    login_channel(&env, "codex").await;
    env.mock_state
        .foreign_reasoning
        .store(true, Ordering::SeqCst);
    env.mock_state.foreign_rejections.store(1, Ordering::SeqCst);
    let input = json!([
        {"type": "compaction", "encrypted_content": "gAAAA-another-account-summary"},
        {"role": "user", "content": "go on"}
    ]);
    let response = reqwest::Client::new()
        .post(format!("http://{}/v1/responses", env.gateway))
        .bearer_auth(&env.user_token)
        .header("session_id", "sess-compacted")
        .json(&json!({"model": env.model, "stream": true, "input": input}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200, "{}", response.text().await.unwrap());
    assert_eq!(env.mock_state.codex_calls.load(Ordering::SeqCst), 2);
    assert_eq!(
        env.mock_state.last_body().unwrap()["input"],
        input,
        "另一个账号收了压缩项：原样保留"
    );
}

/// Codex 每个响应都带额度窗口头：成功请求顺手刷新这把 key 的额度观测，不必等下一次用量轮询。
#[tokio::test]
async fn codex_response_headers_refresh_the_quota_observation() {
    let env = setup().await;
    let (_, key) = login_channel(&env, "codex").await;
    assert!(
        gateway::account_control::quota::read(&env.state, key)
            .await
            .is_none()
    );
    let response = reqwest::Client::new()
        .post(format!("http://{}/v1/responses", env.gateway))
        .bearer_auth(&env.user_token)
        .json(&json!({"model": env.model, "input": "hi", "stream": true}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    response.text().await.unwrap();
    let mut snapshot = None;
    for _ in 0..50 {
        snapshot = gateway::account_control::quota::read(&env.state, key).await;
        if snapshot.is_some() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    let snapshot = snapshot.expect("响应头刷新了额度观测");
    // GPT-6 的 usage 按寿命拆缓存写入（`cache_write_tokens_details.ttl_*`，见上面的 mock）：结算成功，不是失败请求
    let mut settled = (0_i64, 0_i64);
    for _ in 0..50 {
        settled = sqlx::query_as(
            "SELECT count(*), count(*) FILTER (WHERE status = 40) FROM billing_records WHERE channel_key_id = $1",
        )
        .bind(key)
        .fetch_one(&env.pg)
        .await
        .unwrap();
        if settled.0 > 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert_eq!(settled, (1, 0), "GPT-6 的 usage 形状结算成功，不是失败请求");
    let window = &snapshot.windows[0];
    assert_eq!(window.name, "primary_window");
    assert_eq!(window.used_percent, 42);
    assert_eq!(window.window_secs, Some(18_000));
    assert_eq!(window.resets_at, Some(4_102_444_800));
}

/// 请求一次 Codex 流并返回（状态码、请求 id、响应体）。
async fn codex_stream_request(env: &Env) -> (u16, Uuid, Value) {
    let response = reqwest::Client::new()
        .post(format!("http://{}/v1/responses", env.gateway))
        .bearer_auth(&env.user_token)
        .json(&json!({"model": env.model, "stream": true, "input": "hi"}))
        .send()
        .await
        .unwrap();
    let status = response.status().as_u16();
    let request_id: Uuid = response.headers()["x-okapi-request-id"]
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    let body: Value = response.json().await.unwrap_or_default();
    (status, request_id, body)
}

/// 这次请求落库的诊断（结算在后台，轮询等它）。
async fn recorded_diagnostics(env: &Env, request_id: Uuid) -> Value {
    for _ in 0..50 {
        let found: Option<Value> = sqlx::query_scalar(
            "SELECT usage_details->'diagnostics' FROM billing_records WHERE request_id = $1",
        )
        .bind(request_id)
        .fetch_optional(&env.pg)
        .await
        .unwrap();
        if let Some(diagnostics) = found.filter(|d| !d.is_null()) {
            return diagnostics;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    panic!("请求诊断没有落库");
}

async fn key_status(env: &Env, key: i64) -> (i16, bool) {
    sqlx::query_as("SELECT status, cooldown_until IS NOT NULL FROM channel_keys WHERE id = $1")
        .bind(key)
        .fetch_one(&env.pg)
        .await
        .unwrap()
}

/// ChatGPT 后端过载时先回 200 和开场事件，再在流里发 `error`（`server_is_overloaded`）。
/// 此前这被当成空流：记成 `empty_completion`，上游的原因丢了，重试矩阵也按"空回复"（直接换渠道）
/// 而不是按 503（同 key 重试一次）走。
#[tokio::test]
async fn codex_overload_error_before_output_is_a_503_with_the_upstream_reason() {
    let env = setup().await;
    let (_, key) = login_channel(&env, "codex").await;
    *env.mock_state.codex_stream_error.lock().unwrap() = Some(json!({
        "message": "Our servers are currently overloaded. Please try again later.",
        "type": "service_unavailable_error", "param": null, "code": "server_is_overloaded"}));
    let (status, request_id, body) = codex_stream_request(&env).await;
    assert_eq!(status, 502, "{body}");
    assert_ne!(body["error"]["code"], "empty_completion", "{body}");
    assert_eq!(
        env.mock_state.codex_calls.load(Ordering::SeqCst),
        2,
        "503 同 key 重试一次，和上游真回 HTTP 503 一样"
    );
    let diagnostics = recorded_diagnostics(&env, request_id).await;
    let attempt = &diagnostics["attempts"][0];
    assert_eq!(attempt["status"], 503, "{diagnostics}");
    assert_eq!(attempt["outcome"], "failure");
    assert_eq!(
        attempt["error_message"],
        "Our servers are currently overloaded. Please try again later."
    );
    // 没有产出就不计费，也不是凭证问题
    let balance = env.state.ledger.balance(env.user_id).await.unwrap();
    assert_eq!(balance.as_micros(), 10_000_000, "没有产出不计费");
    assert_eq!(key_status(&env, key).await.0, 1, "一次过载不改 key 状态");
}

/// 流里报"上下文超长"是请求自己的问题：换渠道也一样，按 400 原样回给客户端，不重试、不记 key 故障。
#[tokio::test]
async fn codex_context_overflow_error_before_output_is_returned_as_a_400() {
    let env = setup().await;
    let (_, key) = login_channel(&env, "codex").await;
    *env.mock_state.codex_stream_error.lock().unwrap() = Some(json!({
        "message": "Your input exceeds the context window of this model.",
        "type": "invalid_request_error", "param": "input", "code": "context_length_exceeded"}));
    let (status, request_id, body) = codex_stream_request(&env).await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], "context_length_exceeded", "{body}");
    assert_eq!(env.mock_state.codex_calls.load(Ordering::SeqCst), 1);
    let diagnostics = recorded_diagnostics(&env, request_id).await;
    assert_eq!(diagnostics["attempts"][0]["status"], 400);
    assert_eq!(key_status(&env, key).await.0, 1);
    let balance = env.state.ledger.balance(env.user_id).await.unwrap();
    assert_eq!(balance.as_micros(), 10_000_000);
}

/// 订阅窗口用完（`usage_limit_reached`）按 429 冷却这把 key，冷却时长取上游给的恢复时间。
#[tokio::test]
async fn codex_usage_limit_error_before_output_cools_the_key_until_the_reset() {
    let env = setup().await;
    let (_, key) = login_channel(&env, "codex").await;
    *env.mock_state.codex_stream_error.lock().unwrap() = Some(json!({
        "type": "usage_limit_reached", "message": "The usage limit has been reached",
        "plan_type": "plus", "resets_in_seconds": 5400}));
    let (status, _, body) = codex_stream_request(&env).await;
    // 订阅窗口用完是上游限流：客户端看到 429（而不是网关故障 502），池里只有这一把，Retry-After 随冷却给出
    assert_eq!(status, 429, "{body}");
    assert_eq!(body["error"]["code"], "rate_limited", "{body}");
    assert_eq!(key_status(&env, key).await, (3, true), "限流冷却");
    let remaining: f64 = sqlx::query_scalar(
        "SELECT EXTRACT(EPOCH FROM cooldown_until - now())::float8 FROM channel_keys WHERE id = $1",
    )
    .bind(key)
    .fetch_one(&env.pg)
    .await
    .unwrap();
    assert!(
        (5300.0..=5400.0).contains(&remaining),
        "冷却到上游给的恢复时间：{remaining}"
    );
}

/// 只剩这一个订阅号可试时，短暂限流在同一个号上等一等再试：客户端拿到正常回复，key 不进冷却。
#[tokio::test]
async fn codex_short_rate_limit_on_the_last_account_waits_and_retries() {
    let env = setup().await;
    let (_, key) = login_channel(&env, "codex").await;
    env.mock_state
        .codex_stream_error_once
        .store(true, Ordering::SeqCst);
    *env.mock_state.codex_stream_error.lock().unwrap() = Some(json!({
        "type": "rate_limit_exceeded", "message": "Rate limit reached, please slow down.",
        "resets_in_seconds": 1}));
    let started = std::time::Instant::now();
    let (status, _, _) = codex_stream_request(&env).await;
    assert_eq!(status, 200);
    assert_eq!(env.mock_state.codex_calls.load(Ordering::SeqCst), 2);
    assert!(
        started.elapsed() >= std::time::Duration::from_secs(1),
        "按上游给的时间等"
    );
    assert_eq!(key_status(&env, key).await, (1, false), "没进冷却");
}

/// 认不出类型的流内失败仍按空流处理（照旧换渠道、不计费），但上游说的话要进诊断，不再只有 empty_completion。
#[tokio::test]
async fn codex_unrecognised_stream_error_stays_an_empty_stream_but_is_explained() {
    let env = setup().await;
    login_channel(&env, "codex").await;
    *env.mock_state.codex_stream_error.lock().unwrap() = Some(json!({
        "message": "The model produced something we do not understand.",
        "type": "brand_new_error", "param": null, "code": "brand_new_code"}));
    let (status, request_id, body) = codex_stream_request(&env).await;
    assert_eq!(status, 502, "{body}");
    assert_eq!(body["error"]["code"], "empty_completion", "{body}");
    assert_eq!(
        env.mock_state.codex_calls.load(Ordering::SeqCst),
        1,
        "空流不做同 key 重试"
    );
    let diagnostics = recorded_diagnostics(&env, request_id).await;
    assert_eq!(
        diagnostics["attempts"][0]["error_message"],
        "The model produced something we do not understand."
    );
}

/// 贴错 / 过期的授权码：上游 invalid_grant 是操作问题，回 400 `oauth_code_invalid`，不是 502。
#[tokio::test]
async fn rejected_authorization_code_is_a_client_error() {
    let env = setup().await;
    let client = reqwest::Client::new();
    let started: Value = client
        .post(format!("http://{}/admin/channels/oauth/start", env.console))
        .bearer_auth(&env.admin_token)
        .json(&json!({"provider": "anthropic_max"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let state = started["state"].as_str().unwrap();
    let response = client
        .post(format!(
            "http://{}/admin/channels/oauth/exchange",
            env.console
        ))
        .bearer_auth(&env.admin_token)
        .json(&json!({"state": state, "code": format!("bad-code#{state}"),
            "name": format!("bad-{}", Uuid::new_v4().simple()), "models": [env.model],
            "token_url": format!("http://{}/token", env.mock)}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 400);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["error"]["code"], "oauth_code_invalid", "{body}");
}

/// Codex 的拒绝是 OpenAI 的对象形错误（`token_exchange_user_error`），同样是操作问题：
/// 2026-10-29 线上这条被当成上游故障回了 502，页面只能显示「网关错误」。
#[tokio::test]
async fn rejected_codex_authorization_code_is_a_client_error() {
    let env = setup().await;
    let client = reqwest::Client::new();
    let started: Value = client
        .post(format!("http://{}/admin/channels/oauth/start", env.console))
        .bearer_auth(&env.admin_token)
        .json(&json!({"provider": "codex"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let state = started["state"].as_str().unwrap();
    let response = client
        .post(format!(
            "http://{}/admin/channels/oauth/exchange",
            env.console
        ))
        .bearer_auth(&env.admin_token)
        .json(&json!({"state": state,
            "code": format!("http://localhost:1455/auth/callback?code=bad-code&state={state}"),
            "name": format!("bad-codex-{}", Uuid::new_v4().simple()), "models": [env.model],
            "token_url": format!("http://{}/token", env.mock)}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 400);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["error"]["code"], "oauth_code_invalid", "{body}");
}

/// 用过的 state 不能二次兑换；非 OAuth 协议 400。
#[tokio::test]
async fn oauth_state_is_single_use_and_provider_checked() {
    let env = setup().await;
    let client = reqwest::Client::new();
    let resp = client
        .post(format!("http://{}/admin/channels/oauth/start", env.console))
        .bearer_auth(&env.admin_token)
        .json(&json!({"provider": "openai"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 400);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["param"], "provider");

    login_channel(&env, "anthropic_max").await;
    let resp = client
        .post(format!(
            "http://{}/admin/channels/oauth/exchange",
            env.console
        ))
        .bearer_auth(&env.admin_token)
        .json(&json!({"state": "never-issued", "code": "x", "name": "n", "models": [env.model]}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 400);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "oauth_state_invalid");
}

/// token 端点（可被 `oauth_token_url` 覆写）不跟随重定向：两家的换码 / 刷新拿到 302 就按上游
/// 错误处理，重定向目标零请求——否则 SSRF 闸校验过的公网地址一跳就能把 refresh token 送进私网。
#[tokio::test]
async fn token_endpoint_redirect_is_not_followed() {
    let leaked = Arc::new(AtomicUsize::new(0));
    let router = Router::new()
        .route(
            "/token",
            post(|| async {
                (
                    axum::http::StatusCode::FOUND,
                    [(axum::http::header::LOCATION, "/leak")],
                )
            }),
        )
        .route(
            "/leak",
            post({
                let leaked = Arc::clone(&leaked);
                move || {
                    let leaked = Arc::clone(&leaked);
                    async move {
                        leaked.fetch_add(1, Ordering::SeqCst);
                        axum::Json(json!({"access_token": "leaked", "expires_in": 3600}))
                    }
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    let http = okapi_providers::HttpPool::new().unwrap();
    let token_url = format!("http://{mock}/token");

    let is_302 = |r: Result<okapi_providers::oauth::Tokens, okapi_providers::UpstreamError>| {
        matches!(
            r,
            Err(okapi_providers::UpstreamError::Status { status: 302, .. })
        )
    };
    assert!(is_302(
        okapi_providers::oauth::anthropic_max::refresh(&http, &token_url, "rt", None, None).await
    ));
    assert!(is_302(
        okapi_providers::oauth::anthropic_max::exchange(&http, &token_url, "code", "v", None).await
    ));
    assert!(is_302(
        okapi_providers::oauth::codex::refresh(&http, &token_url, "rt", None).await
    ));
    assert!(is_302(
        okapi_providers::oauth::codex::exchange(&http, &token_url, "code", "v", None).await
    ));
    assert_eq!(leaked.load(Ordering::SeqCst), 0, "重定向目标不得被请求");
}

/// 最小 HTTP 正向代理：把绝对 URI 原样转发给目标，记下经手的每个 URI。
async fn spawn_recording_proxy(seen: Arc<std::sync::Mutex<Vec<String>>>) -> SocketAddr {
    let router = Router::new().fallback(move |req: axum::extract::Request| {
        let seen = Arc::clone(&seen);
        async move {
            let uri = req.uri().to_string();
            seen.lock().unwrap().push(uri.clone());
            let method = req.method().clone();
            let headers = req.headers().clone();
            let body = axum::body::to_bytes(req.into_body(), 1 << 20)
                .await
                .unwrap_or_default();
            let mut b = reqwest::Client::new().request(method, uri);
            for (k, v) in &headers {
                if k == axum::http::header::HOST || k == axum::http::header::CONNECTION {
                    continue;
                }
                b = b.header(k, v);
            }
            match b.body(body).send().await {
                Ok(resp) => {
                    let status = resp.status();
                    let ct = resp
                        .headers()
                        .get(axum::http::header::CONTENT_TYPE)
                        .cloned();
                    let bytes = resp.bytes().await.unwrap_or_default();
                    let mut out = axum::response::Response::new(axum::body::Body::from(bytes));
                    *out.status_mut() = status;
                    if let Some(ct) = ct {
                        out.headers_mut()
                            .insert(axum::http::header::CONTENT_TYPE, ct);
                    }
                    out
                }
                Err(_) => axum::http::StatusCode::BAD_GATEWAY.into_response(),
            }
        }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    addr
}

/// 渠道绑了出口代理（§11.41）时，token 刷新与重新授权的换码都得和 API 请求一样走这个代理：
/// 订阅账号对出口 IP 敏感，只有代理能出网的部署也才刷得动。
#[tokio::test]
async fn token_refresh_and_reauthorization_use_channel_proxy() {
    let env = setup().await;
    let (channel_id, key_id) = login_channel(&env, "anthropic_max").await;
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let proxy = spawn_recording_proxy(Arc::clone(&seen)).await;
    let url = format!("http://{proxy}");
    let endpoint = okapi_providers::http::ProxyEndpoint::parse(&url).unwrap();
    let proxy_id = okapi_store::egress::create_proxy(
        &env.pg,
        &okapi_store::egress::NewProxy {
            name: "oauth-refresh-proxy",
            url: &url,
            endpoint: okapi_store::egress::Endpoint {
                scheme: &endpoint.scheme,
                host: &endpoint.host,
                port: i32::from(endpoint.port),
                username: None,
            },
            max_keys: None,
            max_concurrency: None,
            note: None,
            status: 1,
            owner_id: None,
        },
        None,
    )
    .await
    .unwrap();
    okapi_store::egress::set_channel_binding(
        &env.pg,
        channel_id,
        &okapi_store::egress::Binding::Proxy { proxy_id },
    )
    .await
    .unwrap()
    .unwrap();
    env.state.invalidate_routing_caches();

    expire_cred(&env, key_id).await;
    let resp = chat(&env).await;
    assert_eq!(resp.status(), 200, "{}", resp.text().await.unwrap());
    assert_eq!(
        env.mock_state.token_calls.load(Ordering::SeqCst),
        2,
        "登录一次 + 刷新一次"
    );
    let through_proxy = |path: &str| {
        seen.lock()
            .unwrap()
            .iter()
            .filter(|u| u.contains(path))
            .count()
    };
    assert_eq!(
        through_proxy("/token"),
        1,
        "刷新经代理：{:?}",
        seen.lock().unwrap()
    );
    assert_eq!(
        through_proxy("/v1/messages"),
        1,
        "API 请求经代理：{:?}",
        seen.lock().unwrap()
    );

    // Reauthorize the original key: exchange still uses this channel proxy.
    let client = reqwest::Client::new();
    let started: Value = client
        .post(format!("http://{}/admin/channels/oauth/start", env.console))
        .bearer_auth(&env.admin_token)
        .json(
            &json!({"provider": "anthropic_max", "channel_id":channel_id,"channel_key_id":key_id}),
        )
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let state = started["state"].as_str().unwrap();
    let resp = client
        .post(format!(
            "http://{}/admin/channels/oauth/exchange",
            env.console
        ))
        .bearer_auth(&env.admin_token)
        .json(
            &json!({"state": state, "code": format!("auth-code-2#{state}"),
            "channel_id": channel_id, "channel_key_id": key_id, "token_url": format!("http://{}/token", env.mock)}),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200, "{}", resp.text().await.unwrap());
    assert_eq!(
        through_proxy("/token"),
        2,
        "换码经代理：{:?}",
        seen.lock().unwrap()
    );
}

/// own 范围的渠道管理员不能把 OAuth key 追加到别人的渠道；拒绝发生在换码之前，
/// 一次性的授权码不被白白烧掉（token 端点零调用）。
#[tokio::test]
async fn own_scope_cannot_attach_oauth_key_to_foreign_channel() {
    let env = setup().await;
    let client = reqwest::Client::new();
    // 超管登出来的渠道 = 别人的渠道
    let (foreign_channel, _) = login_channel(&env, "anthropic_max").await;
    let keys_before = sqlx::query_scalar!(
        r#"SELECT COUNT(*) AS "n!" FROM channel_keys WHERE channel_id = $1"#,
        foreign_channel
    )
    .fetch_one(&env.pg)
    .await
    .unwrap();

    // own 范围渠道管理员
    let role_code = format!("oa-chadmin-{}", Uuid::new_v4().simple());
    let role: Value = client
        .post(format!("http://{}/admin/roles", env.console))
        .bearer_auth(&env.admin_token)
        .json(
            &json!({"role_code": role_code, "display_name": "渠道管理员",
                      "permissions": ["channel.read.own", "channel.write.own"]}),
        )
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let role_id = role["admin_role_id"].as_i64().unwrap();
    let suffix = Uuid::new_v4().simple().to_string();
    let own_admin = okapi_store::provision::create_user(&env.pg, &format!("oa-own-{suffix}"))
        .await
        .unwrap();
    sqlx::query!(
        "UPDATE users SET role = 10, admin_role_id = $2 WHERE id = $1",
        own_admin,
        role_id
    )
    .execute(&env.pg)
    .await
    .unwrap();
    let own_token = format!("sk-okapi-oa-own-{suffix}");
    okapi_store::provision::create_api_key(&env.pg, own_admin, &hash(&own_token), "sk-oa-own")
        .await
        .unwrap();

    let token_calls_before = env.mock_state.token_calls.load(Ordering::SeqCst);
    let started: Value = client
        .post(format!("http://{}/admin/channels/oauth/start", env.console))
        .bearer_auth(&own_token)
        .json(&json!({"provider": "anthropic_max"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let state = started["state"].as_str().unwrap();
    let resp = client
        .post(format!(
            "http://{}/admin/channels/oauth/exchange",
            env.console
        ))
        .bearer_auth(&own_token)
        .json(&json!({
            "state": state, "code": format!("auth-code-2#{state}"),
            "channel_id": foreign_channel,
            "token_url": format!("http://{}/token", env.mock),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 403);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "permission_denied", "{body}");
    assert_eq!(body["error"]["param"], "owner");
    assert_eq!(
        env.mock_state.token_calls.load(Ordering::SeqCst),
        token_calls_before,
        "属主校验必须在换码之前，授权码不得被消耗"
    );
    let keys_after = sqlx::query_scalar!(
        r#"SELECT COUNT(*) AS "n!" FROM channel_keys WHERE channel_id = $1"#,
        foreign_channel
    )
    .fetch_one(&env.pg)
    .await
    .unwrap();
    assert_eq!(keys_after, keys_before, "别人的渠道没有多出 key");
}

/// 旧开关 `settings.mimic_cc` 已退役，控制台拒绝再写入（旧前端写进来只会被静默忽略）；
/// 已保存的旧客户端版本号在运行时按最新版本处理。（旧数据的改写迁移随迁移压成基线一起去掉。）
#[tokio::test]
async fn retired_mimic_switch_is_rejected_and_old_revisions_run_as_latest() {
    let env = setup().await;
    let (old_revision, _) = login_channel(&env, "anthropic_max").await;
    sqlx::query("UPDATE channels SET settings = settings || $2 WHERE id = $1")
        .bind(old_revision)
        .bind(json!({"extensions": {"client_profile":
            {"name": "claude-code", "mode": "mimic", "revision": "2.1.286"}}}))
        .execute(&env.pg)
        .await
        .unwrap();
    env.state.invalidate_routing_caches();
    let resp = chat(&env).await;
    assert_eq!(resp.status(), 200, "{}", resp.text().await.unwrap());
    let ua = env.mock_state.seen("user-agent").unwrap();
    assert!(ua.starts_with("claude-cli/2.1.290 (external, "), "{ua}");

    let rejected = reqwest::Client::new()
        .patch(format!(
            "http://{}/admin/channels/{old_revision}",
            env.console
        ))
        .bearer_auth(&env.admin_token)
        .json(&json!({"settings": {"mimic_cc": true}}))
        .send()
        .await
        .unwrap();
    assert_eq!(rejected.status(), 400);
}

/// 订阅渠道上的联网搜索含在订阅里：模型没配工具价格也放行，按「已包含」记账，只收 token 费。
#[tokio::test]
async fn subscription_web_search_needs_no_tool_price_and_bills_as_included() {
    let env = setup().await;
    let (channel, _) = login_channel(&env, "anthropic_max").await;
    let before = env.state.ledger.balance(env.user_id).await.unwrap();
    let request_id = Uuid::new_v4().to_string();
    let resp = reqwest::Client::new()
        .post(format!("http://{}/v1/messages", env.gateway))
        .bearer_auth(&env.user_token)
        .header("x-request-id", &request_id)
        .json(&json!({"model": env.model, "max_tokens": 64,
            "tools": [{"type": "web_search_20250305", "name": "web_search"}],
            "messages": [{"role": "user", "content": "search the news"}]}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200, "{}", resp.text().await.unwrap());
    let seen = env.mock_state.last_body().unwrap();
    assert_eq!(seen["tools"][0]["type"], "web_search_20250305");
    assert!(
        seen["tools"][0]["max_uses"].is_u64(),
        "网关仍按缺省上限限次"
    );
    client_profiles::assert_settlement(&env, channel, before).await;
    let snapshot: Value = sqlx::query_scalar(
        "SELECT pricing_snapshot FROM billing_records WHERE user_id=$1 AND channel_id=$2 AND status=20",
    )
    .bind(env.user_id)
    .bind(channel)
    .fetch_one(&env.pg)
    .await
    .unwrap();
    let search = &snapshot["server_tool_fees"][0];
    assert_eq!(search["tool"], "web_search", "{snapshot}");
    assert_eq!(search["quantity"], 1);
    assert_eq!(search["pricing"], json!({"billing": "included"}));
    assert_eq!(search["amount_micro"], 0);
}

#[tokio::test]
async fn unexpired_but_rejected_oauth_token_is_refreshed_once_under_concurrency() {
    let env = setup().await;
    let (_, id) = login_channel(&env, "anthropic_max").await;
    env.mock_state.api_rejection.store(1, Ordering::SeqCst);
    let (a, b) = tokio::join!(chat(&env), chat(&env));
    assert_eq!(a.status(), 200, "{}", a.text().await.unwrap());
    assert_eq!(b.status(), 200, "{}", b.text().await.unwrap());
    assert_eq!(
        env.mock_state.token_calls.load(Ordering::SeqCst),
        2,
        "one exchange, one shared forced refresh"
    );
    assert_eq!(read_cred(&env, id).await.access_token, "access-2");
    let status: i16 = sqlx::query_scalar("SELECT status FROM channel_keys WHERE id=$1")
        .bind(id)
        .fetch_one(&env.pg)
        .await
        .unwrap();
    assert_eq!(status, 1);
}

#[tokio::test]
async fn oauth_401_recovery_is_bounded_and_preserves_permanent_failures() {
    for failure in [
        "still_401",
        "refresh_unavailable",
        "invalid_grant",
        "missing_refresh",
    ] {
        let env = setup().await;
        let (_, id) = login_channel(&env, "anthropic_max").await;
        env.mock_state.api_rejection.store(2, Ordering::SeqCst);
        env.mock_state
            .refresh_unavailable
            .store(failure == "refresh_unavailable", Ordering::SeqCst);
        env.mock_state
            .reject_refresh
            .store(failure == "invalid_grant", Ordering::SeqCst);
        if failure == "missing_refresh" {
            let mut cred = read_cred(&env, id).await;
            cred.refresh_token.clear();
            okapi_store::admin::write_key_credential(
                &env.pg,
                id,
                &cred.to_plaintext(),
                env.state.master_key.as_deref(),
            )
            .await
            .unwrap();
            env.state.invalidate_routing_caches();
        }
        let response = tokio::time::timeout(std::time::Duration::from_secs(5), chat(&env))
            .await
            .unwrap();
        assert_eq!(response.status(), 502, "{failure}");
        assert_eq!(
            env.mock_state.token_calls.load(Ordering::SeqCst),
            if failure == "missing_refresh" { 1 } else { 2 },
            "{failure}: never loop refresh"
        );
        let (status, cooldown): (i16, bool) = sqlx::query_as(
            "SELECT status, cooldown_until IS NOT NULL FROM channel_keys WHERE id=$1",
        )
        .bind(id)
        .fetch_one(&env.pg)
        .await
        .unwrap();
        let permanent = matches!(failure, "invalid_grant" | "missing_refresh");
        assert_eq!(status, if permanent { 6 } else { 3 }, "{failure}");
        assert_eq!(cooldown, !permanent, "{failure}");
        assert_eq!(
            env.state
                .ledger
                .balance(env.user_id)
                .await
                .unwrap()
                .as_micros(),
            10_000_000,
            "failed requests fully refund"
        );
        assert!(
            env.state
                .ledger
                .list_reservations(env.user_id)
                .await
                .unwrap()
                .is_empty()
        );
    }
}

#[tokio::test]
async fn codex_401_at_websocket_upgrade_refreshes_without_replaying_a_turn() {
    use futures::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::{Message, client::IntoClientRequest};
    let env = setup().await;
    let (_, id) = login_channel(&env, "codex").await;
    env.mock_state.api_rejection.store(1, Ordering::SeqCst);
    let mut request = format!("ws://{}/v1/responses", env.gateway)
        .into_client_request()
        .unwrap();
    request.headers_mut().insert(
        "authorization",
        format!("Bearer {}", env.user_token).parse().unwrap(),
    );
    let (mut client, _) = tokio_tungstenite::connect_async(request).await.unwrap();
    client
        .send(Message::Text(
            json!({"type":"response.create","model":env.model,"max_output_tokens":64,
        "input":[{"role":"user","content":"hi"}]})
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let value = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            if let Message::Text(raw) = client.next().await.unwrap().unwrap() {
                let value: Value = serde_json::from_str(&raw).unwrap();
                if value["type"] == "response.completed" || value["type"] == "error" {
                    break value;
                }
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(value["type"], "response.completed", "{value}");
    assert_eq!(env.mock_state.token_calls.load(Ordering::SeqCst), 2);
    assert_eq!(read_cred(&env, id).await.access_token, "access-2");
    assert_eq!(
        env.mock_state.seen("authorization").as_deref(),
        Some("Bearer access-2")
    );
    for _ in 0..50 {
        if env
            .state
            .ledger
            .list_reservations(env.user_id)
            .await
            .unwrap()
            .is_empty()
        {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(
        env.state
            .ledger
            .balance(env.user_id)
            .await
            .unwrap()
            .as_micros(),
        9_800_000
    );
    let charges: i64 =
        sqlx::query_scalar("SELECT count(*) FROM billing_records WHERE user_id=$1 AND status=20")
            .bind(env.user_id)
            .fetch_one(&env.pg)
            .await
            .unwrap();
    assert_eq!(charges, 1);
}

#[tokio::test]
async fn oauth_creation_preserves_account_controls_and_initial_concurrency() {
    for provider in ["anthropic_max", "codex"] {
        let env = setup().await;
        let client = reqwest::Client::new();
        let start: Value = client
            .post(format!("http://{}/admin/channels/oauth/start", env.console))
            .bearer_auth(&env.admin_token)
            .json(&json!({"provider":provider}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let settings = json!({"responses_native":true,"account_control":{"refresh_mode":"external","usage":{"period":"week","requests":100,"cost_micro":1_234_567},"failure_threshold":2}});
        let response=client.post(format!("http://{}/admin/channels/oauth/exchange",env.console)).bearer_auth(&env.admin_token)
            .json(&json!({"state":start["state"],"code":format!("mock-code#{}",start["state"].as_str().unwrap()),"name":format!("controlled-{provider}-{}",Uuid::new_v4().simple()),"models":[env.model],"token_url":format!("http://{}/token",env.mock),"settings":settings,"max_concurrency":3})).send().await.unwrap();
        assert_eq!(response.status(), 200, "{}", response.text().await.unwrap());
        let body: Value = response.json().await.unwrap();
        let channel = body["channel_id"].as_i64().unwrap();
        let key = body["channel_key_id"].as_i64().unwrap();
        let stored: Value = sqlx::query_scalar("SELECT settings FROM channels WHERE id=$1")
            .bind(channel)
            .fetch_one(&env.pg)
            .await
            .unwrap();
        assert_eq!(stored["account_control"], settings["account_control"]);
        assert_eq!(stored["responses_native"], true);
        let cap: Option<i32> =
            sqlx::query_scalar("SELECT max_concurrency FROM channel_keys WHERE id=$1")
                .bind(key)
                .fetch_one(&env.pg)
                .await
                .unwrap();
        assert_eq!(cap, Some(3));
        let response = client
            .post(format!(
                "http://{}/admin/channels/{channel}/keys/{key}/oauth/refresh",
                env.console
            ))
            .bearer_auth(&env.admin_token)
            .send()
            .await
            .unwrap();
        assert!(!response.status().is_success());
        assert_eq!(env.mock_state.token_calls.load(Ordering::SeqCst), 1);
    }
}

#[tokio::test]
async fn an_existing_subscription_channel_cannot_append_another_account() {
    let env = setup().await;
    let (channel, key) = login_channel(&env, "anthropic_max").await;
    let client = reqwest::Client::new();
    let response = client
        .post(format!("http://{}/admin/channels/oauth/start", env.console))
        .bearer_auth(&env.admin_token)
        .json(&json!({"provider":"anthropic_max","channel_id":channel}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 400);
    assert_eq!(
        response.json::<Value>().await.unwrap()["error"]["param"],
        "channel_key_id"
    );
    let started: Value = client
        .post(format!("http://{}/admin/channels/oauth/start", env.console))
        .bearer_auth(&env.admin_token)
        .json(&json!({"provider":"anthropic_max"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let response=client.post(format!("http://{}/admin/channels/oauth/exchange",env.console)).bearer_auth(&env.admin_token)
        .json(&json!({"state":started["state"],"code":"unused-code","channel_id":channel,"token_url":format!("http://{}/token",env.mock)})).send().await.unwrap();
    assert_eq!(response.status(), 400);
    let keys: Vec<i64> = sqlx::query_scalar("SELECT id FROM channel_keys WHERE channel_id=$1")
        .bind(channel)
        .fetch_all(&env.pg)
        .await
        .unwrap();
    assert_eq!(keys, vec![key]);
    assert_eq!(
        env.mock_state.token_calls.load(Ordering::SeqCst),
        1,
        "rejected append must not consume the authorization code upstream"
    );
}
