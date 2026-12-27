//! Direct outbox admission followed by delivery of persisted, immutable CH batches.
//! Transport retries and mode changes share the same event identity receipts.

use chrono::{DateTime, Utc};
use okapi_store::ChClient;
use serde_json::Value;
use sqlx::PgPool;

use super::delivery::{self, Event};

/// Retry existing batches first, then atomically claim a fresh batch.
pub async fn process_once(pg: &PgPool, ch: &ChClient) -> anyhow::Result<usize> {
    Ok(process_once_outcome(pg, ch).await?.rows())
}

pub(super) async fn process_once_outcome(
    pg: &PgPool,
    ch: &ChClient,
) -> anyhow::Result<delivery::DeliveryOutcome> {
    match delivery::deliver_once_outcome(pg, ch).await? {
        delivery::DeliveryOutcome::Empty => {}
        outcome => return Ok(outcome),
    }
    if okapi_store::delivery::has_backed_off_batches(pg).await? {
        return Ok(delivery::DeliveryOutcome::Failed(0));
    }
    let admitted = admit_outbox(pg, false).await?;
    if admitted == 0 {
        return Ok(delivery::DeliveryOutcome::Empty);
    }
    match delivery::deliver_once_outcome(pg, ch).await? {
        delivery::DeliveryOutcome::Delivered(n) => {
            Ok(delivery::DeliveryOutcome::Delivered(n.max(admitted)))
        }
        delivery::DeliveryOutcome::Failed(n) => {
            Ok(delivery::DeliveryOutcome::Failed(n.max(admitted)))
        }
        delivery::DeliveryOutcome::Empty => Ok(delivery::DeliveryOutcome::Delivered(admitted)),
    }
}

/// Recover confirmed modern publications whose JS handoff has stalled.
pub(super) async fn recover_published(pg: &PgPool) -> anyhow::Result<usize> {
    admit_outbox(pg, true).await
}

async fn admit_outbox(pg: &PgPool, published_only: bool) -> anyhow::Result<usize> {
    let mut tx = pg.begin().await?;
    let rows = okapi_store::delivery::claim_outbox_for_ch_in_tx(
        &mut tx,
        i64::try_from(delivery::BATCH_LIMIT)?,
        published_only,
    )
    .await?;
    if rows.is_empty() {
        tx.commit().await?;
        return Ok(0);
    }
    let mut ids = Vec::with_capacity(rows.len());
    let mut events = Vec::with_capacity(rows.len());
    let ingested_at = Utc::now().format("%Y-%m-%d %H:%M:%S%.3f").to_string();
    for r in rows {
        ids.push(r.id);
        let row = to_ch_row(r.created_at, &ingested_at, &r.payload);
        events.push(Event {
            key: delivery::outbox_key(r.event_id),
            payload: r.payload,
            row,
        });
    }
    delivery::admit(&mut tx, events).await?;
    // An existing receipt may already be complete (or in DLQ); never reset it here.
    okapi_store::delivery::link_outbox_to_ch_batches_in_tx(&mut tx, &ids).await?;
    // Crucial: this commit must precede CH I/O, so rollback cannot change the batch token.
    tx.commit().await?;
    Ok(ids.len())
}

fn get_i64(payload: &Value, key: &str) -> i64 {
    payload.get(key).and_then(Value::as_i64).unwrap_or(0)
}

fn get_str<'a>(payload: &'a Value, key: &str) -> &'a str {
    payload.get(key).and_then(Value::as_str).unwrap_or("")
}

/// outbox payload → request_log_raw 行（列集见 docs/database.md §3.1）。
fn to_ch_row(created_at: DateTime<Utc>, ingested_at: &str, payload: &Value) -> Value {
    build_ch_row(
        &created_at.format("%Y-%m-%d %H:%M:%S%.3f").to_string(),
        ingested_at,
        payload,
    )
}

/// JetStream 消息 payload → CH 行（relay 发布时已内嵌 "ts"）。
pub fn js_payload_to_ch_row(payload: &Value) -> Value {
    // relay 总会内嵌 ts；缺了说明消息不是 relay 发的，落 1970 分区查不到，要留痕
    let ts = payload
        .get("ts")
        .and_then(Value::as_str)
        .unwrap_or_else(|| {
            tracing::warn!(
                request_id = get_str(payload, "request_id"),
                "jetstream payload has no ts; row lands at the epoch"
            );
            "1970-01-01 00:00:00.000"
        });
    let ingested_at = Utc::now().format("%Y-%m-%d %H:%M:%S%.3f").to_string();
    build_ch_row(ts, &ingested_at, payload)
}

/// `request_log_raw` 的强类型序列化视图：一次构造完整 79 列，消除原双 `json!()` 临时对象、
/// `row.extend(extra)` 合并以及 15 次逐键哈希定位写入的堆分配放大。
#[derive(serde::Serialize)]
struct ChRow<'a> {
    ts: &'a str,
    ingested_at: &'a str,
    request_id: &'a str,
    upstream_request_id: &'a str,
    log_type: i64,
    user_id: i64,
    api_key_id: i64,
    team_id: i32,
    group_code: &'a str,
    model: &'a str,
    channel_id: i64,
    channel_key_id: i64,
    provider: &'static str,
    client_ip: &'a str,
    node: &'a str,
    prompt_tokens: i64,
    cached_tokens: i64,
    cache_write_tokens: Option<&'a Value>,
    cache_read_reported: Option<u8>,
    cache_write_reported: Option<u8>,
    completion_tokens: i64,
    reasoning_tokens: i64,
    media_units: &'static str,
    amount_micro: i64,
    original_amount_micro: i64,
    discount_micro: i64,
    upstream_cost_micro: i64,
    pricing_epoch: i64,
    ratio_snapshot: &'a str,
    latency_ms: u32,
    latency_reported: u8,
    ttft_ms: u32,
    ttft_reported: u8,
    stream: i32,
    retry_count: i64,
    failover_count: i64,
    sticky_layer: i64,
    client_type: &'a str,
    upstream_status: i64,
    error_code: &'a str,
    is_error: i32,
    diagnostics: String,
    billing_status: Option<&'a Value>,
    input_unit: &'static str,
    input_characters: Option<u32>,
    historical_prompt_units: Option<u32>,
    input_unit_basis: &'static str,
    server_tool_usage: String,
    cache_write_5m_tokens: Option<&'a Value>,
    cache_write_1h_tokens: Option<&'a Value>,
    audio_prompt_tokens: Option<&'a Value>,
    image_prompt_tokens: Option<&'a Value>,
    audio_completion_tokens: Option<&'a Value>,
    image_completion_tokens: Option<&'a Value>,
    cache_read_audio_tokens: Option<&'a Value>,
    cache_read_image_tokens: Option<&'a Value>,
    cache_write_audio_tokens: Option<&'a Value>,
    cache_write_image_tokens: Option<&'a Value>,
    prompt_source: &'a str,
    completion_source: &'a str,
    upstream_prompt_tokens: Option<&'a Value>,
    upstream_completion_tokens: Option<&'a Value>,
    requested_model: &'a str,
    upstream_model: &'a str,
    endpoint: &'a str,
    upstream_endpoint: &'a str,
    billing_type: &'a str,
    request_type: &'static str,
    upstream_cost_known: u8,
    pool: u8,
    audio_prompt_reported: Option<u8>,
    image_prompt_reported: Option<u8>,
    audio_completion_reported: Option<u8>,
    image_completion_reported: Option<u8>,
    cache_read_audio_reported: Option<u8>,
    cache_read_image_reported: Option<u8>,
    cache_write_audio_reported: Option<u8>,
    cache_write_image_reported: Option<u8>,
    reasoning_reported: Option<u8>,
}

fn reported_flag(payload: &Value, pointer: &str) -> Option<u8> {
    payload
        .pointer(pointer)
        .and_then(Value::as_bool)
        .map(u8::from)
}

#[allow(clippy::too_many_lines)]
fn build_ch_row(ts: &str, ingested_at: &str, payload: &Value) -> Value {
    let historical_characters = okapi_store::legacy_speech::characters(payload);
    let (input_unit, input_characters) =
        historical_characters.map_or_else(|| input_units(payload), |n| ("characters", Some(n)));
    let log_type = get_i64(payload, "log_type");
    let is_stream_opt = payload.get("is_stream").and_then(Value::as_bool);
    let is_stream = is_stream_opt.unwrap_or(false);
    let latency = duration_ms(payload, "latency_ms");
    let ttft = duration_ms(payload, "ttft_ms");
    let endpoint = get_str(payload, "endpoint");
    let row = ChRow {
        ts,
        ingested_at,
        request_id: get_str(payload, "request_id"),
        upstream_request_id: get_str(payload, "upstream_request_id"),
        log_type,
        user_id: get_i64(payload, "user_id"),
        api_key_id: get_i64(payload, "api_key_id"),
        // team_id / provider 不进 CH 维度：团队就是计费 user（团队用量按 user_id 与 PG used_micro 出），
        // provider 是 channel_id 的函数，查询时从 PG 回填（ch_schema.sql 与 console/logs.rs 同此约定）
        team_id: 0,
        group_code: get_str(payload, "group"),
        model: get_str(payload, "model"),
        channel_id: get_i64(payload, "channel_id"),
        channel_key_id: get_i64(payload, "channel_key_id"),
        provider: "",
        client_ip: get_str(payload, "client_ip"),
        node: get_str(payload, "node"),
        prompt_tokens: if historical_characters.is_some() {
            0
        } else {
            get_i64(payload, "prompt_tokens")
        },
        cached_tokens: get_i64(payload, "cached_tokens"),
        // 旧 outbox 未记录缓存写入，保留 null，不能冒充已知的 0。
        cache_write_tokens: payload.get("cache_write_tokens"),
        cache_read_reported: payload
            .get("cache_read_reported")
            .and_then(Value::as_bool)
            .map(u8::from),
        cache_write_reported: payload
            .get("cache_write_reported")
            .and_then(Value::as_bool)
            .map(u8::from),
        completion_tokens: get_i64(payload, "completion_tokens"),
        reasoning_tokens: get_i64(payload, "reasoning_tokens"),
        media_units: "",
        amount_micro: get_i64(payload, "amount_micro"),
        original_amount_micro: get_i64(payload, "original_amount_micro"),
        discount_micro: get_i64(payload, "discount_micro"),
        upstream_cost_micro: get_i64(payload, "upstream_cost_micro"),
        pricing_epoch: get_i64(payload, "pricing_epoch"),
        ratio_snapshot: get_str(payload, "ratio_snapshot"),
        latency_ms: latency.unwrap_or_default(),
        latency_reported: u8::from(latency.is_some()),
        ttft_ms: ttft.unwrap_or_default(),
        ttft_reported: u8::from(ttft.is_some()),
        stream: i32::from(is_stream),
        retry_count: get_i64(payload, "retry_count"),
        failover_count: get_i64(payload, "failover_count"),
        sticky_layer: get_i64(payload, "sticky_layer"),
        client_type: get_str(payload, "client_type"),
        upstream_status: get_i64(payload, "upstream_status"),
        error_code: get_str(payload, "error_code"),
        is_error: i32::from(
            log_type == 5
                || payload
                    .pointer("/diagnostics/request_failed")
                    .and_then(Value::as_bool)
                    == Some(true),
        ),
        diagnostics: payload
            .get("diagnostics")
            .filter(|v| !v.is_null())
            .map(std::string::ToString::to_string)
            .unwrap_or_default(),
        billing_status: payload.get("status"),
        input_unit,
        input_characters,
        historical_prompt_units: historical_characters,
        input_unit_basis: if historical_characters.is_some() {
            okapi_store::legacy_speech::BASIS
        } else {
            ""
        },
        server_tool_usage: payload
            .get("server_tool_usage")
            .filter(|v| !v.is_null())
            .map(Value::to_string)
            .unwrap_or_default(),
        cache_write_5m_tokens: payload.get("cache_write_5m_tokens"),
        cache_write_1h_tokens: payload.get("cache_write_1h_tokens"),
        audio_prompt_tokens: payload.get("audio_prompt_tokens"),
        image_prompt_tokens: payload.get("image_prompt_tokens"),
        audio_completion_tokens: payload.get("audio_completion_tokens"),
        image_completion_tokens: payload.get("image_completion_tokens"),
        cache_read_audio_tokens: payload.pointer("/cache_read_modalities/audio_tokens"),
        cache_read_image_tokens: payload.pointer("/cache_read_modalities/image_tokens"),
        cache_write_audio_tokens: payload.pointer("/cache_write_modalities/audio_tokens"),
        cache_write_image_tokens: payload.pointer("/cache_write_modalities/image_tokens"),
        prompt_source: usage_source(payload, "prompt_source"),
        completion_source: usage_source(payload, "completion_source"),
        upstream_prompt_tokens: payload.pointer("/upstream_usage/prompt_tokens"),
        upstream_completion_tokens: payload.pointer("/upstream_usage/completion_tokens"),
        requested_model: get_str(payload, "requested_model"),
        upstream_model: get_str(payload, "upstream_model"),
        endpoint,
        upstream_endpoint: get_str(payload, "upstream_endpoint"),
        billing_type: get_str(payload, "billing_type"),
        request_type: match (endpoint, is_stream_opt) {
            ("/v1/realtime", _) => "websocket",
            (_, Some(true)) => "stream",
            (_, Some(false)) => "non_stream",
            _ => "",
        },
        upstream_cost_known: u8::from(
            payload.get("upstream_cost_known").and_then(Value::as_bool) == Some(true),
        ),
        // 结算来源池（§11.28）：0 钱包 1 订阅；老载荷缺省 0
        pool: u8::from(payload.get("pool").and_then(Value::as_i64) == Some(1)),
        audio_prompt_reported: reported_flag(payload, "/reported_details/prompt/audio"),
        image_prompt_reported: reported_flag(payload, "/reported_details/prompt/image"),
        audio_completion_reported: reported_flag(payload, "/reported_details/completion/audio"),
        image_completion_reported: reported_flag(payload, "/reported_details/completion/image"),
        cache_read_audio_reported: reported_flag(payload, "/reported_details/cache_read/audio"),
        cache_read_image_reported: reported_flag(payload, "/reported_details/cache_read/image"),
        cache_write_audio_reported: reported_flag(payload, "/reported_details/cache_write/audio"),
        cache_write_image_reported: reported_flag(payload, "/reported_details/cache_write/image"),
        reasoning_reported: reported_flag(payload, "/reported_details/reasoning"),
    };
    serde_json::to_value(row).unwrap_or(Value::Null)
}

// Explicit metadata must be coherent; historical interpretation is a separate strict contract.
fn input_units(payload: &Value) -> (&'static str, Option<u32>) {
    let characters = payload.get("input_characters");
    match get_str(payload, "input_unit") {
        "tokens" if characters.is_none_or(Value::is_null) => ("tokens", None),
        "characters" => {
            let count = characters
                .and_then(Value::as_u64)
                .and_then(|n| u32::try_from(n).ok());
            let no_tokens = [
                "prompt_tokens",
                "completion_tokens",
                "cached_tokens",
                "cache_write_tokens",
                "reasoning_tokens",
                "audio_prompt_tokens",
                "audio_completion_tokens",
                "image_prompt_tokens",
                "image_completion_tokens",
            ]
            .iter()
            .all(|field| {
                payload
                    .get(field)
                    .is_none_or(|v| v.is_null() || v.as_u64() == Some(0))
            });
            if no_tokens && let Some(count) = count {
                return ("characters", Some(count));
            }
            ("", None)
        }
        _ => ("", None),
    }
}

// Invalid metadata is unknown, never a measured zero or an overflowing CH UInt32.
fn duration_ms(payload: &Value, field: &str) -> Option<u32> {
    payload
        .get(field)?
        .as_u64()
        .and_then(|value| u32::try_from(value).ok())
}

fn usage_source<'a>(payload: &'a Value, field: &str) -> &'a str {
    match get_str(payload, field) {
        value @ ("upstream" | "estimated" | "local_override") => value,
        _ => "unknown",
    }
}

#[cfg(test)]
mod unit_tests {
    use super::js_payload_to_ch_row;
    use serde_json::json;

    #[test]
    fn diagnostics_preserve_charged_stream_failures_and_timing_observation() {
        let diagnostics = json!({"request_failed":true,"error_message":"broken stream","attempts":[{"status":200}]});
        let row = js_payload_to_ch_row(&json!({
            "status":20,"log_type":2,"amount_micro":1234,"latency_ms":0,"ttft_ms":null,"diagnostics":diagnostics,
        }));
        assert_eq!(row["is_error"], 1);
        assert_eq!(row["billing_status"], 20);
        assert_eq!(row["amount_micro"], 1234);
        assert_eq!(row["latency_reported"], 1);
        assert_eq!(row["ttft_reported"], 0);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(row["diagnostics"].as_str().unwrap())
                .unwrap(),
            diagnostics
        );
        let legacy = js_payload_to_ch_row(&json!({"log_type":2,"amount_micro":1234}));
        assert_eq!(legacy["is_error"], 0);
        assert_eq!(legacy["diagnostics"], "");
        assert!(legacy["billing_status"].is_null());
    }

    #[test]
    fn input_units_preserve_explicit_zero_and_do_not_guess_old_characters() {
        for count in [0, 11, u32::MAX] {
            let row = js_payload_to_ch_row(
                &json!({"input_unit":"characters","input_characters":count,"prompt_tokens":0,"completion_tokens":0}),
            );
            assert_eq!(row["input_unit"], "characters");
            assert_eq!(row["input_characters"], count);
        }
        let row = js_payload_to_ch_row(&json!({"endpoint":"/v1/audio/speech","prompt_tokens":11}));
        assert_eq!(row["input_unit"], "");
        assert!(row["input_characters"].is_null());
        assert_eq!(row["prompt_tokens"], 11, "raw history remains auditable");
    }

    #[test]
    fn invalid_or_conflicting_input_units_stay_unknown() {
        for payload in [
            json!({"input_unit":"characters"}),
            json!({"input_unit":"characters","input_characters":11,"prompt_tokens":11}),
            json!({"input_unit":"characters","input_characters":11,"audio_completion_tokens":1}),
            json!({"input_unit":"characters","input_characters":"11"}),
            json!({"input_unit":"characters","input_characters":u64::from(u32::MAX)+1}),
            json!({"input_unit":"tokens","input_characters":11}),
            json!({"input_unit":"other","input_characters":11}),
        ] {
            let row = js_payload_to_ch_row(&payload);
            assert_eq!(row["input_unit"], "", "{payload}");
            assert!(row["input_characters"].is_null());
        }
    }
}
