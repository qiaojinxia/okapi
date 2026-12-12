use okapi_api::UsageProbe;
use serde_json::{Value, json};

fn parse(details: Value) -> UsageProbe {
    let mut raw = json!({"prompt_tokens":100,"completion_tokens":10,"total_tokens":110});
    raw["prompt_tokens_details"] = details;
    serde_json::from_value(raw).unwrap()
}

#[test]
fn compatible_write_fields_preserve_missing_zero_and_counts_without_double_counting() {
    for field in [
        "cache_write_tokens",
        "cache_creation_input_tokens",
        "created_cache_tokens",
    ] {
        for value in [Value::Null, json!(0), json!(20)] {
            let mut details = json!({"cached_tokens":60});
            details[field] = value.clone();
            let probe = parse(details);
            let usage = probe.to_token_usage().unwrap();
            let written = u32::try_from(value.as_u64().unwrap_or(0)).unwrap();
            assert_eq!(usage.prompt_tokens, 100);
            assert_eq!(usage.cache_write_tokens, written, "{field}: {value}");
            assert_eq!(usage.cache_write_reported, !value.is_null());
            assert_eq!(usage.prompt_uncached(), 40 - written);
            let canonical = probe.chat_json();
            assert_eq!(
                canonical["prompt_tokens_details"]["cache_write_tokens"],
                value
            );
            assert_eq!(
                serde_json::from_value::<UsageProbe>(canonical)
                    .unwrap()
                    .to_token_usage()
                    .unwrap(),
                usage
            );
        }
    }
}

#[test]
fn duplicate_write_fields_must_agree_and_null_does_not_hide_a_reported_value() {
    for details in [
        json!({"cache_write_tokens":20,"cache_creation_input_tokens":20,"created_cache_tokens":20}),
        json!({"cache_write_tokens":null,"cache_creation_input_tokens":20}),
        json!({"cache_creation_input_tokens":20,"created_cache_tokens":null}),
    ] {
        let usage = parse(details).to_token_usage().unwrap();
        assert_eq!(usage.cache_write_tokens, 20);
        assert!(usage.cache_write_reported);
    }
    for details in [
        json!({"cache_write_tokens":0,"cache_creation_input_tokens":20}),
        json!({"cache_creation_input_tokens":20,"created_cache_tokens":21}),
        json!({"cache_write_tokens":20,"created_cache_tokens":0}),
    ] {
        assert!(parse(details).with_estimates(100, 10).is_err());
    }
}

#[test]
fn qwen_cache_creation_retains_reported_lifetimes_and_does_not_invent_them() {
    for (details, expected) in [
        (
            json!({"cache_creation_input_tokens":20,"cache_creation":{"ephemeral_5m_input_tokens":20}}),
            (Some(20), Some(0)),
        ),
        (
            json!({"cache_creation_input_tokens":20,"cache_creation":{"ephemeral_5m_input_tokens":12,"ephemeral_1h_input_tokens":8}}),
            (Some(12), Some(8)),
        ),
        (
            json!({"cache_creation_input_tokens":0,"cache_creation":{"ephemeral_5m_input_tokens":0}}),
            (Some(0), Some(0)),
        ),
        (json!({"cache_creation_input_tokens":20}), (None, None)),
        (
            json!({"cache_creation_input_tokens":20,"cache_creation":{}}),
            (None, None),
        ),
    ] {
        let probe = parse(details);
        let usage = probe.to_token_usage().unwrap();
        assert_eq!(
            (usage.cache_write_5m_tokens, usage.cache_write_1h_tokens),
            expected
        );
        assert_eq!(
            parse(probe.prompt_tokens_details.cache_json())
                .to_token_usage()
                .unwrap(),
            usage
        );
    }
}

#[test]
fn malformed_write_counters_and_lifetime_conflicts_cannot_fall_back_to_estimates() {
    for field in ["cache_creation_input_tokens", "created_cache_tokens"] {
        for value in [
            json!(-1),
            json!(1.5),
            json!("20"),
            json!(4_294_967_296_u64),
            json!(101),
        ] {
            let mut details = json!({});
            details[field] = value;
            assert!(parse(details).with_estimates(100, 10).is_err(), "{field}");
        }
    }
    for details in [
        json!({"cache_creation_input_tokens":20,"cache_creation":{"ephemeral_5m_input_tokens":19}}),
        json!({"cache_creation":{"ephemeral_5m_input_tokens":0}}),
        json!({"cache_creation_input_tokens":20,"cache_creation":{"ephemeral_5m_input_tokens":-1}}),
        json!({"cache_creation_input_tokens":20,"cache_creation":[20,0]}),
        json!({"cache_creation_input_tokens":20,"cache_creation":"20"}),
        json!({"cache_write_tokens":20,"cache_write_5m_tokens":20,"cache_write_1h_tokens":0,"cache_creation":{"ephemeral_5m_input_tokens":19,"ephemeral_1h_input_tokens":1}}),
    ] {
        assert!(parse(details).with_estimates(100, 10).is_err());
    }
}

#[test]
fn streaming_writes_are_snapshots_and_updated_totals_discard_stale_lifetimes() {
    let start = parse(
        json!({"cache_creation_input_tokens":20,"cache_creation":{"ephemeral_5m_input_tokens":20}}),
    );
    let retained = parse(json!({})).with_previous(Some(start));
    let usage = retained.to_token_usage().unwrap();
    assert_eq!(
        (usage.cache_write_tokens, usage.cache_write_5m_tokens),
        (20, Some(20))
    );
    let updated = parse(json!({"created_cache_tokens":30})).with_previous(Some(retained));
    let usage = updated.to_token_usage().unwrap();
    assert_eq!(
        (
            usage.cache_write_tokens,
            usage.cache_write_5m_tokens,
            usage.cache_write_1h_tokens
        ),
        (30, None, None)
    );
    let zero = parse(json!({"cache_creation_input_tokens":0})).with_previous(Some(updated));
    assert_eq!(zero.to_token_usage().unwrap().cache_write_tokens, 0);
    assert!(zero.to_token_usage().unwrap().cache_write_reported);
    let invalid =
        parse(json!({"cache_write_tokens":0,"created_cache_tokens":20})).with_previous(Some(zero));
    assert!(
        parse(json!({"created_cache_tokens":20}))
            .with_previous(Some(invalid))
            .to_token_usage()
            .is_err()
    );
}

/// 较新的快照只重报同一写入总量、没带 TTL 拆分（末帧常见）：之前的拆分沿用，与 Anthropic 原生
/// 合并同一口径；总量变了旧拆分才作废。曾直接丢掉拆分，缓存写入只能按通用倍率计价。
#[test]
fn a_repeated_write_total_without_lifetimes_keeps_the_earlier_split() {
    let start = parse(json!({"cache_creation_input_tokens":20,
        "cache_creation":{"ephemeral_5m_input_tokens":12,"ephemeral_1h_input_tokens":8}}));
    let repeated = parse(json!({"cache_creation_input_tokens":20})).with_previous(Some(start));
    let usage = repeated.to_token_usage().unwrap();
    assert_eq!(
        (
            usage.cache_write_tokens,
            usage.cache_write_5m_tokens,
            usage.cache_write_1h_tokens
        ),
        (20, Some(12), Some(8))
    );
    let changed = parse(json!({"cache_write_tokens":25})).with_previous(Some(repeated));
    let usage = changed.to_token_usage().unwrap();
    assert_eq!(
        (
            usage.cache_write_tokens,
            usage.cache_write_5m_tokens,
            usage.cache_write_1h_tokens
        ),
        (25, None, None)
    );
}

/// OpenAI（GPT-6 起）在 `cache_write_tokens_details` 里按寿命拆写入：`ttl_30m_tokens` / `ttl_12h_tokens`
/// 不重叠、相加等于 `cache_write_tokens`，都会给出（含 0）。它不是模态子集：以前被当成模态拆分，
/// 一个 text / audio / image 都没有，整份 usage 判无效，GPT 订阅的每个请求都结算失败。
#[test]
fn openai_lifetime_breakdown_of_cache_writes_is_not_a_modal_split() {
    let documented = json!({"cached_tokens":4000,"cache_write_tokens":7000,
        "cache_write_tokens_details":{"ttl_30m_tokens":3000,"ttl_12h_tokens":4000}});
    let mut raw = json!({"input_tokens":12000,"output_tokens":5,"total_tokens":12005});
    raw["input_tokens_details"] = documented.clone();
    let probe = okapi_providers_usage(&raw);
    let usage = probe.to_token_usage().unwrap();
    assert_eq!(usage.prompt_tokens, 12000);
    assert_eq!(usage.cached_tokens, 4000);
    assert_eq!(usage.cache_write_tokens, 7000);
    assert_eq!(
        (usage.cache_write_5m_tokens, usage.cache_write_1h_tokens),
        (None, None),
        "30 分钟 / 12 小时不冒充 Anthropic 的 5m / 1h 两档"
    );
    assert_eq!(usage.prompt_uncached(), 1000, "12000 - 4000 - 7000");

    let zero = parse(json!({"cached_tokens":0,"cache_write_tokens":0,
        "cache_write_tokens_details":{"ttl_30m_tokens":0,"ttl_12h_tokens":0}}));
    let usage = zero.to_token_usage().unwrap();
    assert_eq!(usage.cache_write_tokens, 0);
    assert!(usage.cache_write_reported);

    // 拆分对不上总数：判无效，不猜
    for details in [
        json!({"cache_write_tokens":20,"cache_write_tokens_details":{"ttl_30m_tokens":5,"ttl_12h_tokens":5}}),
        json!({"cache_write_tokens_details":{"ttl_30m_tokens":5,"ttl_12h_tokens":5}}),
    ] {
        assert!(parse(details).with_estimates(100, 10).is_err());
    }
    // 真正的模态子集照旧
    let modal =
        parse(json!({"cache_write_tokens":20,"cache_write_tokens_details":{"text_tokens":20}}));
    assert_eq!(modal.to_token_usage().unwrap().cache_write_tokens, 20);
}

/// Responses 形状（`input_tokens` / `input_tokens_details`）与 Chat 形状同一套解析。
fn okapi_providers_usage(raw: &Value) -> UsageProbe {
    let mut mapped = raw.clone();
    mapped["prompt_tokens"] = raw["input_tokens"].clone();
    mapped["completion_tokens"] = raw["output_tokens"].clone();
    mapped["prompt_tokens_details"] = raw["input_tokens_details"].clone();
    serde_json::from_value(mapped).unwrap()
}
