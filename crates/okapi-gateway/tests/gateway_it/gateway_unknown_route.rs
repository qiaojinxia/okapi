//! 网关没有的路径要回带协议外壳的 404（不是空响应体），接入地址多写一层 `/v1` 时直接说出来。
//! 2026-12-11 线上新用户把 `ANTHROPIC_BASE_URL` 设成 `…/v1`，Claude Code 打 `/v1/v1/messages`
//! 拿到空 404，只能报一句笼统的 404。
//! 依赖 .env（scripts/dev-deps.sh up）。

use okapi_api::codes;
use okapi_gateway as gateway;
use serde_json::Value;
use std::net::SocketAddr;

async fn serve() -> SocketAddr {
    okapi_store::test_support::assert_isolated();
    let database_url = std::env::var("DATABASE_URL").expect("需要 DATABASE_URL");
    let redis_url = std::env::var("OKAPI_REDIS_URL").expect("需要 OKAPI_REDIS_URL");
    let state = gateway::build_state(&database_url, &redis_url, "test-node", None, None)
        .await
        .unwrap();
    let app = gateway::router(state);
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

#[tokio::test]
async fn unknown_paths_get_a_shaped_404_that_names_a_doubled_v1() {
    let addr = serve().await;
    let client = reqwest::Client::new();

    // Claude Code 的形状：带 key、带 beta 查询串、POST 一个正常的 Messages 请求体。
    let resp = client
        .post(format!("http://{addr}/v1/v1/messages?beta=true"))
        .bearer_auth("sk-okapi-whatever")
        .json(&serde_json::json!({"model":"claude-sonnet-5-5","max_tokens":8,"messages":[]}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 404);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(
        body["type"], "error",
        "Claude Code 读 Anthropic 错误壳：{body}"
    );
    assert_eq!(body["error"]["type"], codes::NOT_FOUND);
    assert_eq!(
        body["error"]["message"],
        format!(
            "{} {}",
            codes::NOT_FOUND,
            gateway::unknown_route::DUPLICATE_V1
        )
    );

    let resp = client
        .get(format!("http://{addr}/v1/does-not-exist?x=1"))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 404);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], codes::NOT_FOUND);
    assert_eq!(body["error"]["param"], "/v1/does-not-exist");

    // 已有的路由不受兜底影响：没带 key 的 Messages 请求仍是鉴权失败。
    let resp = client
        .post(format!("http://{addr}/v1/messages"))
        .json(&serde_json::json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);
}
