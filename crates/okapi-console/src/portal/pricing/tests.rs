use super::*;
use serde_json::json;

fn group(code: &str, pool: &str, fallback: Option<&str>) -> Group {
    Group {
        code: code.into(),
        name: None,
        ratio: "1.000000".into(),
        pools: std::iter::once(pool)
            .chain(fallback)
            .map(str::to_owned)
            .collect(),
        self_select: false,
        is_default: false,
    }
}

fn route(model: &str, pool: &str, provider: &str) -> Route {
    Route {
        model_name: model.into(),
        pool_code: pool.into(),
        provider: provider.into(),
        upstream_model: "upstream-model".into(),
        responses_native: None,
        capabilities: json!({}),
    }
}

#[test]
fn endpoint_visibility_unions_the_group_pool_list_and_keeps_provider_boundaries() {
    // `codex` 缺省按 §11.86 经 Responses 承接全部入口；显式关闭 `chat_via_responses` 以验证
    // 仅 Responses 的 provider 与同池 `openai` / 另池 `gemini` 的端点边界不会被误合并。
    let mut codex_responses_only = route("shared", "codex-pool", "codex");
    codex_responses_only.capabilities = json!({"chat_via_responses": false});
    let routes = [
        codex_responses_only,
        route("shared", "gemini-pool", "gemini"),
        route("openai-only", "codex-pool", "openai"),
        route("codex-default", "codex-pool", "codex"),
    ];
    let groups = [
        group("codex", "codex-pool", None),
        group("gemini", "gemini-pool", None),
        group("fallback", "empty-pool", Some("codex-pool")),
        group("isolated", "empty-pool", None),
        group("combined", "codex-pool", Some("gemini-pool")),
    ];
    let index = signatures(&routes);
    let signature = |model| -> Signature {
        index[model]
            .iter()
            .map(|(p, m)| ((*p).into(), *m))
            .collect()
    };
    // Equal pool membership alone must not merge different providers' endpoint capabilities.
    let shared = visibility(&signature("shared"), &groups).unwrap();
    let openai = visibility(&signature("openai-only"), &groups).unwrap();
    let endpoints: Value = serde_json::from_str(shared.endpoints.get()).unwrap();
    assert_eq!(
        endpoints["codex"],
        json!(["/v1/responses", "/v1/responses/compact"])
    );
    assert_eq!(endpoints["fallback"], endpoints["codex"]);
    assert_eq!(endpoints["isolated"], json!([]));
    assert_eq!(
        endpoints["gemini"],
        json!([
            "/v1/chat/completions",
            "/v1/responses",
            "/v1beta/models/{model}:generateContent"
        ])
    );
    assert_eq!(endpoints["combined"].as_array().unwrap().len(), 4);
    let openai_endpoints: Value = serde_json::from_str(openai.endpoints.get()).unwrap();
    assert_eq!(openai_endpoints["codex"].as_array().unwrap().len(), 5);
    assert_eq!(openai_endpoints["gemini"], json!([]));
    let codex_default_endpoints: Value = serde_json::from_str(
        visibility(&signature("codex-default"), &groups)
            .unwrap()
            .endpoints
            .get(),
    )
    .unwrap();
    assert_eq!(
        codex_default_endpoints["codex"].as_array().unwrap().len(),
        5
    );
    assert_eq!(
        serde_json::from_str::<Value>(shared.groups.get()).unwrap(),
        json!(["codex", "gemini", "fallback", "combined"])
    );
}

#[test]
fn orphan_visibility_and_public_group_serialization_keep_contract() {
    let groups = [group("public", "private-pool", Some("private-fallback"))];
    let orphan = visibility(&vec![], &groups).unwrap();
    assert_eq!(orphan.groups.get(), "[]");
    assert_eq!(
        serde_json::from_str::<Value>(orphan.endpoints.get()).unwrap(),
        json!({"public": []})
    );
    assert_eq!(
        serde_json::to_value(&groups[0]).unwrap(),
        json!({"code": "public", "name": null, "ratio": "1.000000", "self_select": false, "is_default": false})
    );
}

#[tokio::test]
async fn catalog_singleflight_coalesces_concurrent_requests_without_stale_sequential_reads() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let inflight = Arc::new(Mutex::new(HashMap::new()));
    let runs = Arc::new(AtomicUsize::new(0));
    let gate = Arc::new(tokio::sync::Notify::new());
    let started = Arc::new(tokio::sync::Notify::new());

    let mut tasks = Vec::new();
    for _ in 0..5 {
        let inflight = Arc::clone(&inflight);
        let runs = Arc::clone(&runs);
        let gate = Arc::clone(&gate);
        let started = Arc::clone(&started);
        tasks.push(tokio::spawn(async move {
            singleflight_catalog(&inflight, "pricing:default".to_owned(), async move {
                let n = runs.fetch_add(1, Ordering::SeqCst) + 1;
                started.notify_one();
                gate.notified().await;
                Ok(Arc::new(CachedCatalogResponse {
                    body: axum::body::Bytes::from(format!("{{\"run\":{n}}}")),
                    page_headers: Some((10, 20, 0)),
                }))
            })
            .await
            .expect("singleflight succeeds")
        }));
    }
    started.notified().await;
    // Wait briefly so the 4 concurrent waiters register on the in-flight watch slot.
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    gate.notify_waiters();

    for task in tasks {
        let res = task.await.expect("join");
        assert_eq!(res.body.as_ref(), br#"{"run":1}"#);
        assert_eq!(res.page_headers, Some((10, 20, 0)));
    }
    assert_eq!(
        runs.load(Ordering::SeqCst),
        1,
        "并发同键请求必须合并为 1 次回源"
    );

    // 紧随其后的顺序请求必须重新执行（零 TTL、不返回陈旧读）。
    let next = singleflight_catalog(&inflight, "pricing:default".to_owned(), async {
        let n = runs.fetch_add(1, Ordering::SeqCst) + 1;
        Ok(Arc::new(CachedCatalogResponse {
            body: axum::body::Bytes::from(format!("{{\"run\":{n}}}")),
            page_headers: Some((11, 20, 0)),
        }))
    })
    .await
    .expect("sequential singleflight succeeds");
    assert_eq!(next.body.as_ref(), br#"{"run":2}"#);
    assert_eq!(runs.load(Ordering::SeqCst), 2);
}
