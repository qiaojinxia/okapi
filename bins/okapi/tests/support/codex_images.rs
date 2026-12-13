//! ChatGPT 订阅号画图：照 Codex CLI 的画图工具直接打 Codex 后端的 `/images/generations|edits`。
//! mock 扮演 Codex 后端的画图接口，断言身份头、整形后的请求体、按张计费，以及画图额度用尽时
//! 只暂停这个号画图、对话照常。
use super::*;
use axum::body::Bytes;
use axum::http::{HeaderMap, StatusCode};

/// Codex 后端画图接口：记下头与正文；`image_usage_limit` 时回 429 用尽（恢复时间在正文里）。
pub(super) async fn mock_codex_images(
    State(st): State<Mock>,
    headers: HeaderMap,
    body: Bytes,
) -> axum::response::Response {
    st.record(&headers);
    st.remember_body(&body);
    st.codex_images.fetch_add(1, Ordering::SeqCst);
    if st.image_usage_limit.load(Ordering::SeqCst) {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            axum::Json(json!({"error": {"type": "usage_limit_reached",
                "message": "The usage limit has been reached", "plan_type": "plus",
                "resets_in_seconds": 3600}})),
        )
            .into_response();
    }
    axum::Json(
        json!({"created": 1, "background": "opaque", "size": "1024x1024",
        "data": [{"b64_json": "aW1n", "generation_id": "gen-1"}]}),
    )
    .into_response()
}

/// 登录一个 Codex 渠道，挂上对话型号和一个按张计价（每张 `price` 微元）的画图型号。
async fn drawing_channel(env: &Env, price: i64) -> (i64, i64, String) {
    let (channel, key) = login_channel(env, "codex").await;
    let image_model = format!("img-{}", &Uuid::new_v4().simple().to_string()[..10]);
    okapi_store::provision::create_model_ratio(&env.pg, &image_model, "1", "1", "1")
        .await
        .unwrap();
    price_per_image(env, &image_model, Some(price)).await;
    let resp = reqwest::Client::new()
        .patch(format!("http://{}/admin/channels/{channel}", env.console))
        .bearer_auth(&env.admin_token)
        .json(&json!({"models": [env.model, image_model]}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200, "{}", resp.text().await.unwrap());
    env.state.invalidate_routing_caches();
    (channel, key, image_model)
}

/// 改画图型号的计价方式（`Some(微元)` 按张，`None` 回到按倍率）并发布生效。
async fn price_per_image(env: &Env, model: &str, price: Option<i64>) {
    sqlx::query(
        "UPDATE model_pricing SET pricing_mode = $2, per_call_price_micro = $3
         WHERE model_id = (SELECT id FROM models WHERE model_name = $1)",
    )
    .bind(model)
    .bind(if price.is_some() { "per_call" } else { "ratio" })
    .bind(price)
    .execute(&env.pg)
    .await
    .unwrap();
    let publisher: i64 = sqlx::query_scalar("SELECT id FROM users WHERE role = 100 LIMIT 1")
        .fetch_one(&env.pg)
        .await
        .unwrap();
    published_pricing::publish(&env.pg, publisher).await;
    gateway::refresh_pricebook_if_newer(&env.state)
        .await
        .unwrap();
}

async fn draw(env: &Env, body: &Value) -> reqwest::Response {
    reqwest::Client::new()
        .post(format!("http://{}/v1/images/generations", env.gateway))
        .bearer_auth(&env.user_token)
        .json(body)
        .send()
        .await
        .unwrap()
}

/// 已结算的账单（渠道、金额、上游状态码）。
async fn settled(env: &Env, channel: i64) -> Vec<(i64, i64)> {
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let rows: Vec<(i64, i64)> = sqlx::query_as(
                "SELECT channel_id, amount_micro FROM billing_records
                 WHERE user_id = $1 AND channel_id = $2 AND status = 20 AND log_type = 2",
            )
            .bind(env.user_id)
            .bind(channel)
            .fetch_all(&env.pg)
            .await
            .unwrap();
            if !rows.is_empty() {
                return rows;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("image bill settled")
}

/// 画图走订阅号的凭证与 Codex 身份头；请求体只留官方客户端会发的字段；按张计费；
/// multipart 改图转成 JSON（上传的图变内联 data URL）。
#[tokio::test]
async fn codex_draws_through_the_subscription_images_endpoint() {
    let env = setup().await;
    let (channel, _key, image_model) = drawing_channel(&env, 40_000).await;

    let resp = draw(
        &env,
        &json!({"model": image_model, "prompt": "a red fox", "size": "1024x1024",
                "response_format": "url", "n": 1, "user": "end-user-1"}),
    )
    .await;
    assert_eq!(resp.status(), 200);
    let request_id = resp
        .headers()
        .get("x-okapi-request-id")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned)
        .expect("request id header");
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["data"][0]["b64_json"], "aW1n");

    let mock = &env.mock_state;
    assert_eq!(mock.codex_images.load(Ordering::SeqCst), 1);
    assert_eq!(
        mock.seen("authorization").as_deref(),
        Some("Bearer access-1")
    );
    assert_eq!(
        mock.seen("chatgpt-account-id").as_deref(),
        Some("acct-okapi")
    );
    assert_eq!(mock.seen("originator").as_deref(), Some("codex_cli_rs"));
    assert!(
        mock.seen("user-agent")
            .is_some_and(|agent| agent.starts_with("codex_cli_rs/"))
    );
    assert_eq!(
        mock.seen("x-codex-image-turn-id").as_deref(),
        Some(request_id.as_str())
    );
    assert_eq!(
        mock.last_body(),
        Some(json!({"model": image_model, "prompt": "a red fox", "size": "1024x1024"}))
    );
    assert_eq!(settled(&env, channel).await, vec![(channel, 40_000)]);

    let form = reqwest::multipart::Form::new()
        .text("model", image_model.clone())
        .text("prompt", "make it blue")
        .part(
            "image[]",
            reqwest::multipart::Part::bytes(vec![1_u8, 2, 3])
                .file_name("fox.png")
                .mime_str("image/png")
                .unwrap(),
        );
    let resp = reqwest::Client::new()
        .post(format!("http://{}/v1/images/edits", env.gateway))
        .bearer_auth(&env.user_token)
        .multipart(form)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200, "{}", resp.text().await.unwrap());
    assert_eq!(
        mock.last_body(),
        Some(json!({"model": image_model, "prompt": "make it blue",
                    "images": [{"image_url": "data:image/png;base64,AQID"}]}))
    );
}

/// 画图额度用尽（429）只暂停这个号画图：key 不进冷却、对话照常，下一次画图不再打到这个号。
#[tokio::test]
async fn codex_image_usage_limit_pauses_drawing_but_not_chat() {
    let env = setup().await;
    let (_channel, key, image_model) = drawing_channel(&env, 40_000).await;
    env.mock_state
        .image_usage_limit
        .store(true, Ordering::SeqCst);

    let resp = draw(&env, &json!({"model": image_model, "prompt": "p"})).await;
    assert_ne!(resp.status(), 200);
    assert_eq!(env.mock_state.codex_images.load(Ordering::SeqCst), 1);
    assert_eq!(
        key_status(&env, key).await,
        (1, false),
        "key stays in rotation"
    );

    let resp = draw(&env, &json!({"model": image_model, "prompt": "p"})).await;
    assert_eq!(resp.status(), 503);
    assert_eq!(
        env.mock_state.codex_images.load(Ordering::SeqCst),
        1,
        "the paused account is not asked to draw again"
    );
    assert_eq!(
        chat(&env).await.status(),
        200,
        "chat keeps using the account"
    );
}

/// 订阅号画不了的请求给出点名原因的错误，且不打上游：遮罩 → 400 `mask`；
/// 型号不是按张计价（订阅号不回 token 用量，出图后才发现结不了账）→ 503 `image_per_call_pricing`。
#[tokio::test]
async fn codex_images_refuse_masks_and_token_pricing() {
    let env = setup().await;
    let (_channel, _key, image_model) = drawing_channel(&env, 40_000).await;
    let image = json!({"image_url": "data:image/png;base64,AAAA"});

    let resp = reqwest::Client::new()
        .post(format!("http://{}/v1/images/edits", env.gateway))
        .bearer_auth(&env.user_token)
        .json(&json!({"model": image_model, "prompt": "p", "images": [image], "mask": image}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 400);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["param"], "mask");

    price_per_image(&env, &image_model, None).await;
    let resp = draw(&env, &json!({"model": image_model, "prompt": "p"})).await;
    assert_eq!(resp.status(), 503);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["param"], "image_per_call_pricing");
    assert_eq!(env.mock_state.codex_images.load(Ordering::SeqCst), 0);
}
