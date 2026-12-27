//! OpenAI Responses API 原生方向（`/v1/responses` 同方言直转，IMPLEMENTATION §4.4）。
//!
//! 与 `convert/responses_to_chat.rs` 的降级链互补：上游本身就说 Responses 方言
//! （openai 原生渠道，或显式声明 `settings.responses_native` 的兼容渠道）时，
//! 请求体**原样透传**——`previous_response_id` / `store` / `include` / 内置工具
//! （web_search、file_search、computer_use、mcp）/ reasoning items 全部保住；
//! 降级链会把这些静默丢掉，Codex CLI 这类客户端表现为"续聊断链、推理项消失"。
//!
//! 本模块只负责传输、事件切分与 usage 解析：事件原文透出（保留 event 名），
//! 提取首字判定 / 字符数 / usage 供 gateway 泵送与结算。

use crate::egress_meter::MeteredSend as _;
use crate::error::UpstreamError;
use crate::openai::{ChatResponse, OpenAiUpstream, StreamHandle};
use crate::types::ChatEvent;
use bytes::Bytes;
use eventsource_stream::Eventsource;
use futures::StreamExt;
use okapi_api::UsageProbe;
use serde_json::Value;
use std::time::Duration;

use crate::http::NON_STREAM_TIMEOUT;

/// 只信任经过验证的计数；中转明确标注的估算标记也必须保留。
pub struct InputTokenCount {
    pub tokens: u32,
    pub estimated: bool,
}

/// 独立计数协议：不生成、不解析生成 usage，也不将坏响应替换成 0。
/// 禁止重定向，且限制响应体大小；调用方可在外层设置更短的渠道超时。
pub async fn count_input_tokens_at(
    http: &crate::http::HttpPool,
    api_base: &str,
    headers: &[(&str, &str)],
    body: Bytes,
    outbound: &crate::http::Outbound,
) -> Result<InputTokenCount, UpstreamError> {
    let url = format!("{}/responses/input_tokens", api_base.trim_end_matches('/'));
    let mut request = http
        .probe(outbound, reqwest::Method::POST, url)?
        .header("content-type", "application/json")
        .header("accept", "application/json")
        .timeout(Duration::from_secs(20))
        .body(body);
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let mut response = request
        .send_via(outbound.proxy_url.as_deref())
        .await
        .map_err(|e| crate::error::classify(&e))?;
    let status = response.status().as_u16();
    let retry_after_secs = crate::retry_after::seconds(response.headers());
    let source_estimated = response
        .headers()
        .get("x-okapi-token-count-source")
        .is_some_and(|v| v == "local_estimate");
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| crate::error::classify(&e))?
    {
        if bytes.len().saturating_add(chunk.len()) > 32 * 1024 {
            return Err(UpstreamError::Stream(
                "token_count_response_too_large".to_owned(),
            ));
        }
        bytes.extend_from_slice(&chunk);
    }
    if !(200..300).contains(&status) {
        return Err(UpstreamError::Status {
            status,
            body: bytes.into(),
            retry_after_secs,
        });
    }
    let value: Value = serde_json::from_slice(&bytes)
        .map_err(|_| UpstreamError::Stream("invalid_token_count_response".to_owned()))?;
    let invalid = || UpstreamError::Stream("invalid_token_count_response".to_owned());
    let tokens = value["input_tokens"]
        .as_u64()
        .and_then(|n| u32::try_from(n).ok())
        .ok_or_else(invalid)?;
    if value["object"] != "response.input_tokens" {
        return Err(invalid());
    }
    let estimated = match value.get("estimated") {
        None => false,
        Some(Value::Bool(value)) => *value,
        _ => return Err(invalid()),
    };
    Ok(InputTokenCount {
        tokens,
        estimated: source_estimated || estimated,
    })
}

/// 从 Responses `usage` 对象解析计费用量（对象缺失或形状不符 → None，交结算兜底估算）。
#[must_use]
pub fn usage_from_responses(usage: Option<&Value>) -> Option<UsageProbe> {
    let raw = usage?;
    if raw.is_null() {
        return None;
    }
    let Some(mut mapped) = raw.as_object().cloned() else {
        return Some(UsageProbe::invalid());
    };
    for (source, destination) in [
        ("input_tokens", "prompt_tokens"),
        ("output_tokens", "completion_tokens"),
        ("input_tokens_details", "prompt_tokens_details"),
        ("output_tokens_details", "completion_tokens_details"),
    ] {
        if let Some(value) = raw.get(source).filter(|v| !v.is_null()) {
            if !source.ends_with("_details")
                && mapped
                    .get(destination)
                    .is_some_and(|old| !old.is_null() && old != value)
            {
                return Some(UsageProbe::invalid());
            }
            if mapped.get(destination).is_none_or(Value::is_null) {
                mapped.insert(destination.to_owned(), value.clone());
            }
        }
    }
    Some(
        serde_json::from_value::<UsageProbe>(Value::Object(mapped))
            .unwrap_or_else(|_| UsageProbe::invalid()),
    )
}

/// 终态事件：`response.completed` / `.incomplete` / `.failed` 之后流即结束，
/// 这三种都携带（可能为部分产出的）usage。
fn is_terminal(kind: &str) -> bool {
    matches!(
        kind,
        "response.completed" | "response.incomplete" | "response.failed"
    )
}

#[derive(Default, serde::Deserialize)]
struct ResponsesEventProbe<'a> {
    #[serde(
        default,
        borrow,
        rename = "type",
        deserialize_with = "crate::json_probe::opt_str"
    )]
    kind: Option<std::borrow::Cow<'a, str>>,
    #[serde(default, borrow, deserialize_with = "crate::json_probe::opt_str")]
    delta: Option<std::borrow::Cow<'a, str>>,
}

#[derive(serde::Deserialize)]
struct TerminalUsageEnvelope {
    #[serde(default)]
    response: Option<TerminalResponseUsage>,
}

#[derive(serde::Deserialize)]
struct TerminalResponseUsage {
    #[serde(default)]
    usage: Option<Value>,
}

/// 一条 Responses SSE 事件 → 透传事件（终态后追加流终止标记）。
///
/// 首字判定：任何带 `delta` 文本的增量事件（output_text / refusal /
/// function_call_arguments / reasoning_summary_text / audio_transcript …）
/// 与完成的输出项（`response.output_item.done`）都算实际产出——工具调用与
/// 纯推理摘要也是花了钱的产出，不能因为没有正文就判成空回复退款。
#[must_use]
pub fn parse_event(event_name: &str, data: &str) -> Vec<ChatEvent> {
    if data.trim() == "[DONE]" {
        // 官方不发 [DONE]；兼容上游若发，当作流结束
        return vec![ChatEvent::Done];
    }
    // 热路径：99% 以上是增量事件，只读顶层 type/delta，完全跳过整帧 Value DOM 分配；
    // 仅终态事件（每条流 1 帧）才按需提取 response.usage（仍跳过庞大的 response.output 数组）。
    let probe = serde_json::from_str::<ResponsesEventProbe>(data).unwrap_or_default();
    let kind = probe
        .kind
        .as_deref()
        .filter(|k| !k.is_empty())
        .unwrap_or(event_name)
        .to_owned();
    let is_delta = kind.strip_suffix(".delta").is_some();
    let (has_output, content_chars) = match probe.delta.as_deref() {
        Some(delta) if is_delta => (true, delta.chars().count()),
        _ => (kind == "response.output_item.done", 0),
    };
    let usage = if is_terminal(&kind) {
        serde_json::from_str::<TerminalUsageEnvelope>(data)
            .ok()
            .and_then(|t| t.response)
            .and_then(|r| usage_from_responses(r.usage.as_ref()))
    } else {
        None
    };
    let event_name = if kind.is_empty() {
        None
    } else {
        Some(kind.clone())
    };
    let passthrough = ChatEvent::Data {
        raw: data.to_owned(),
        event: event_name,
        has_output,
        content_chars,
        usage,
    };
    if is_terminal(&kind) {
        vec![passthrough, ChatEvent::Done]
    } else {
        vec![passthrough]
    }
}

impl OpenAiUpstream {
    /// 上下文压缩必须访问原生 compact 端点；不能降级成普通文本摘要。
    pub async fn responses_compact(
        &self,
        api_base: &str,
        credential: &str,
        body: Bytes,
        outbound: &crate::http::Outbound,
    ) -> Result<ChatResponse, UpstreamError> {
        send_compact_at(
            &self.http,
            format!("{}/responses/compact", api_base.trim_end_matches('/')),
            &[("authorization", &format!("Bearer {credential}"))],
            body,
            outbound,
        )
        .await
    }

    /// 转发 /v1/responses（同方言直转）。`body` 已完成模型名映射与 reasoning 注入，
    /// 其余字段原样透传；usage 由 Responses 协议保证随 `response.completed` 返回，
    /// 无需像 chat 那样补 `stream_options`。
    pub async fn responses(
        &self,
        api_base: &str,
        credential: &str,
        body: Bytes,
        stream: bool,
        outbound: &crate::http::Outbound,
    ) -> Result<ChatResponse, UpstreamError> {
        let url = format!("{}/responses", api_base.trim_end_matches('/'));
        send_responses_at(
            &self.http,
            url,
            &[("authorization", &format!("Bearer {credential}"))],
            body,
            stream,
            outbound,
        )
        .await
    }
}

/// compact 的密文输出不能本地分词。缺失 usage / 非 compact 对象时拒绝成功响应，
/// 交现有重试与退款链处理，不能用保留的 user 文本冒充本次生成量。
pub async fn send_compact_at(
    http: &crate::http::HttpPool,
    url: String,
    headers: &[(&str, &str)],
    body: Bytes,
    outbound: &crate::http::Outbound,
) -> Result<ChatResponse, UpstreamError> {
    let mut headers = headers.to_vec();
    headers.push(("accept", "application/json"));
    let response = send_responses_at(http, url, &headers, body, false, outbound).await?;
    if let ChatResponse::Json {
        body,
        usage: Some(_),
        ..
    } = &response
        && compact_response_valid(body)
    {
        return Ok(response);
    }
    Err(UpstreamError::Stream(
        "invalid_compaction_response".to_owned(),
    ))
}

fn compact_response_valid(body: &[u8]) -> bool {
    let Ok(value) = serde_json::from_slice::<Value>(body) else {
        return false;
    };
    value["object"] == "response.compaction"
        && value["output"].as_array().is_some_and(|items| {
            items.iter().any(|item| {
                item["type"] == "compaction"
                    && item["encrypted_content"]
                        .as_str()
                        .is_some_and(|v| !v.is_empty())
            })
        })
        && value["usage"]["input_tokens"].as_u64().is_some()
        && value["usage"]["output_tokens"].as_u64().is_some()
}

/// 上游验不过历史里的加密推理项：`encrypted_content` 绑签发账号的组织，会话换了账号
/// （额度切换、并发满、粘性过期）后新账号回 400 `invalid_encrypted_content`。
#[must_use]
pub fn rejects_foreign_encrypted_content(status: u16, body: &[u8]) -> bool {
    status == 400
        && serde_json::from_slice::<Value>(body)
            .is_ok_and(|v| v["error"]["code"] == "invalid_encrypted_content")
}

/// 历史里带密文、绑签发账号的两类项。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EncryptedItem {
    /// 上一轮的思考过程：去掉后模型在新账号上重新推理，消息、工具调用与结果原样保留。
    Reasoning,
    /// 压缩项（Codex 的 `compaction` / `compaction_summary`）：替代了压缩前的全部历史，
    /// 去掉就丢了那段上下文，只在别无他法时去。
    Compaction,
}

fn encrypted_kind(item: &Value) -> Option<EncryptedItem> {
    match item.get("type")?.as_str()? {
        "reasoning" => Some(EncryptedItem::Reasoning),
        "compaction" | "compaction_summary" => Some(EncryptedItem::Compaction),
        _ => None,
    }
}

fn item_digest(item: &Value) -> Option<u64> {
    item.get("encrypted_content")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(|encrypted| xxhash_rust::xxh64::xxh64(encrypted.as_bytes(), 0))
}

/// `input` 里推理项、压缩项密文的摘要（只用来认出「这段密文某个账号拒过」，不作安全用途）。
#[must_use]
pub fn encrypted_digests(body: &[u8]) -> Vec<u64> {
    let Ok(value) = serde_json::from_slice::<Value>(body) else {
        return Vec::new();
    };
    value
        .get("input")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|item| encrypted_kind(item).is_some())
        .filter_map(item_digest)
        .collect()
}

/// 历史里有没有带密文的压缩项。
#[must_use]
pub fn has_encrypted_compaction(body: &[u8]) -> bool {
    serde_json::from_slice::<Value>(body).is_ok_and(|value| {
        value
            .get("input")
            .and_then(Value::as_array)
            .is_some_and(|items| {
                items.iter().any(|item| {
                    encrypted_kind(item) == Some(EncryptedItem::Compaction)
                        && item_digest(item).is_some()
                })
            })
    })
}

/// 去掉的项数。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Dropped {
    pub reasoning: usize,
    pub compaction: usize,
}

/// 去掉 `input` 里 `drop(类别, 密文摘要)` 为真的推理项 / 压缩项（整项去掉，连同 id：`store=false`
/// 时只留 id 新账号也找不到）。摘要为 None = 该项不带密文。一项都没去返回 None。
pub fn without_encrypted_items(
    body: &[u8],
    mut drop: impl FnMut(EncryptedItem, Option<u64>) -> bool,
) -> Option<(Bytes, Dropped)> {
    let mut value: Value = serde_json::from_slice(body).ok()?;
    let items = value.get_mut("input")?.as_array_mut()?;
    let mut dropped = Dropped::default();
    items.retain(|item| {
        let Some(kind) = encrypted_kind(item) else {
            return true;
        };
        if !drop(kind, item_digest(item)) {
            return true;
        }
        match kind {
            EncryptedItem::Reasoning => dropped.reasoning += 1,
            EncryptedItem::Compaction => dropped.compaction += 1,
        }
        false
    });
    if dropped == Dropped::default() {
        return None;
    }
    serde_json::to_vec(&value)
        .ok()
        .map(|bytes| (Bytes::from(bytes), dropped))
}

/// 向任意 URL 发一次 Responses 请求（鉴权 / 附加头由调用方给）：官方走 Bearer，Codex 订阅后端
/// 还要 `chatgpt-account-id` / `originator`（IMPLEMENTATION §11.38）。事件解析与 usage 提取同一份。
pub async fn send_responses_at(
    http: &crate::http::HttpPool,
    url: String,
    headers: &[(&str, &str)],
    body: Bytes,
    stream: bool,
    outbound: &crate::http::Outbound,
) -> Result<ChatResponse, UpstreamError> {
    let mut req = http
        .post(outbound, url)?
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body.clone());
    for (name, value) in headers {
        req = req.header(*name, *value);
    }
    if !stream {
        req = req.timeout(NON_STREAM_TIMEOUT);
    }

    let resp = req
        .send_via(outbound.proxy_url.as_deref())
        .await
        .map_err(|e| crate::error::classify(&e))?;
    let status = resp.status().as_u16();
    let upstream_request_id = resp
        .headers()
        .get("x-request-id")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);

    if !(200..300).contains(&status) {
        return Err(crate::openai::status_error(resp).await);
    }
    crate::response_relay::record(resp.headers());

    if stream {
        let events = crate::limits::sse(resp)
            .eventsource()
            .flat_map(|item| match item {
                Ok(event) => futures::stream::iter(
                    parse_event(&event.event, &event.data)
                        .into_iter()
                        .map(Ok)
                        .collect::<Vec<_>>(),
                ),
                Err(e) => futures::stream::iter(vec![Err(UpstreamError::Stream(e.to_string()))]),
            });
        Ok(ChatResponse::Stream(StreamHandle {
            upstream_request_id,
            events: Box::pin(events),
        }))
    } else {
        let body = crate::openai::response_bytes(resp, Some(crate::limits::MAX_BODY)).await?;
        let usage = serde_json::from_slice::<TerminalResponseUsage>(&body)
            .ok()
            .and_then(|v| usage_from_responses(v.usage.as_ref()));
        Ok(ChatResponse::Json {
            status,
            upstream_request_id,
            body,
            usage,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn foreign_encrypted_items_are_recognised_and_dropped_selectively() {
        let rejection =
            br#"{"error":{"code":"invalid_encrypted_content","type":"invalid_request_error"}}"#;
        assert!(rejects_foreign_encrypted_content(400, rejection));
        assert!(!rejects_foreign_encrypted_content(500, rejection));
        assert!(!rejects_foreign_encrypted_content(
            400,
            br#"{"error":{"code":"invalid_value"}}"#
        ));
        let body = serde_json::to_vec(&serde_json::json!({"input": [
            {"type": "compaction", "encrypted_content": "c"},
            {"type": "reasoning", "id": "rs_1", "encrypted_content": "r"},
            {"type": "reasoning", "id": "rs_2", "summary": []},
            {"role": "user", "content": "hi"}
        ], "include": ["reasoning.encrypted_content"]}))
        .unwrap();
        assert!(has_encrypted_compaction(&body));
        let digests = encrypted_digests(&body);
        assert_eq!(digests.len(), 2, "只收带密文的推理项、压缩项");
        // 只去推理项（不论带不带密文），压缩项留着
        let (only_reasoning, dropped) =
            without_encrypted_items(&body, |kind, _| kind == EncryptedItem::Reasoning).unwrap();
        assert_eq!(
            dropped,
            Dropped {
                reasoning: 2,
                compaction: 0
            }
        );
        assert_eq!(
            serde_json::from_slice::<Value>(&only_reasoning).unwrap(),
            serde_json::json!({"input": [
                {"type": "compaction", "encrypted_content": "c"},
                {"role": "user", "content": "hi"}
            ], "include": ["reasoning.encrypted_content"]})
        );
        // 按摘要去：只去认得的那段密文
        let compaction = xxhash_rust::xxh64::xxh64(b"c", 0);
        let (by_digest, dropped) =
            without_encrypted_items(&body, |_, digest| digest == Some(compaction)).unwrap();
        assert_eq!(dropped.compaction, 1);
        assert_eq!(dropped.reasoning, 0);
        let left: Value = serde_json::from_slice(&by_digest).unwrap();
        assert_eq!(left["input"].as_array().unwrap().len(), 3);
        assert!(!has_encrypted_compaction(&by_digest));
        assert!(without_encrypted_items(br#"{"input":"hi"}"#, |_, _| true).is_none());
        assert!(
            without_encrypted_items(br#"{"input":[{"role":"user","content":"hi"}]}"#, |_, _| {
                true
            })
            .is_none()
        );
        assert_eq!(encrypted_digests(br#"{"input":"hi"}"#), Vec::<u64>::new());
    }

    #[test]
    fn usage_maps_official_shape() {
        let v = serde_json::json!({
            "input_tokens": 120, "output_tokens": 45,
            "input_tokens_details": {"cached_tokens": 100},
            "output_tokens_details": {"reasoning_tokens": 30},
            "total_tokens": 165
        });
        let u = usage_from_responses(Some(&v)).unwrap();
        assert_eq!(u.prompt_tokens, 120);
        assert_eq!(u.completion_tokens, 45);
        assert_eq!(u.prompt_tokens_details.cached_tokens, 100);
        assert_eq!(u.completion_tokens_details.reasoning_tokens, 30);
        assert!(usage_from_responses(None).is_none());
        assert!(usage_from_responses(Some(&Value::Null)).is_none());
    }

    #[test]
    fn cache_write_usage_is_preserved_without_double_counting_input() {
        let usage = usage_from_responses(Some(&serde_json::json!({
            "input_tokens": 100, "output_tokens": 20,
            "input_tokens_details": {"cached_tokens": 40, "cache_write_tokens": 20}
        })))
        .unwrap()
        .to_token_usage()
        .unwrap();
        assert_eq!(usage.prompt_tokens, 100);
        assert_eq!(usage.cached_tokens, 40);
        assert_eq!(usage.cache_write_tokens, 20);
        assert_eq!(usage.prompt_uncached(), 40);
        let missing = usage_from_responses(Some(&serde_json::json!({
            "input_tokens": 100, "output_tokens": 20
        })))
        .unwrap();
        assert_eq!(missing.prompt_tokens_details.cache_write_tokens, 0);
        let oversized = usage_from_responses(Some(&serde_json::json!({
            "input_tokens": 100, "output_tokens": 20,
            "input_tokens_details": {"cached_tokens": 80, "cache_write_tokens": 50}
        })))
        .unwrap()
        .to_token_usage();
        assert!(
            oversized.is_err(),
            "invalid segments must not be clipped into a bill"
        );
    }

    #[test]
    fn delta_events_count_as_output() {
        let ev = parse_event(
            "response.output_text.delta",
            r#"{"type":"response.output_text.delta","delta":"你好 hi"}"#,
        );
        assert_eq!(ev.len(), 1);
        let ChatEvent::Data {
            has_output,
            content_chars,
            event,
            usage,
            ..
        } = &ev[0]
        else {
            panic!("expected data");
        };
        assert!(*has_output);
        assert_eq!(*content_chars, 5);
        assert_eq!(event.as_deref(), Some("response.output_text.delta"));
        assert!(usage.is_none());

        let ev = parse_event(
            "response.function_call_arguments.delta",
            r#"{"type":"response.function_call_arguments.delta","delta":"{\"a\":"}"#,
        );
        assert!(matches!(
            ev[0],
            ChatEvent::Data {
                has_output: true,
                ..
            }
        ));
    }

    #[test]
    fn lifecycle_events_are_not_output() {
        for (name, data) in [
            (
                "response.created",
                r#"{"type":"response.created","response":{"id":"resp_1","status":"in_progress"}}"#,
            ),
            (
                "response.output_item.added",
                r#"{"type":"response.output_item.added","output_index":0,"item":{"type":"reasoning"}}"#,
            ),
        ] {
            let ev = parse_event(name, data);
            assert_eq!(ev.len(), 1);
            assert!(matches!(
                ev[0],
                ChatEvent::Data {
                    has_output: false,
                    ..
                }
            ));
        }
        let ev = parse_event(
            "response.output_item.done",
            r#"{"type":"response.output_item.done","item":{"type":"function_call"}}"#,
        );
        assert!(matches!(
            ev[0],
            ChatEvent::Data {
                has_output: true,
                ..
            }
        ));
    }

    #[test]
    fn completed_carries_usage_and_terminates() {
        let ev = parse_event(
            "response.completed",
            r#"{"type":"response.completed","response":{"id":"resp_1","status":"completed",
                "usage":{"input_tokens":10,"output_tokens":4,
                         "input_tokens_details":{"cached_tokens":0},
                         "output_tokens_details":{"reasoning_tokens":2}}}}"#,
        );
        assert_eq!(ev.len(), 2);
        let ChatEvent::Data { usage, .. } = &ev[0] else {
            panic!("expected data");
        };
        let u = usage.unwrap();
        assert_eq!((u.prompt_tokens, u.completion_tokens), (10, 4));
        assert_eq!(u.completion_tokens_details.reasoning_tokens, 2);
        assert!(matches!(ev[1], ChatEvent::Done));
    }

    #[test]
    fn event_name_falls_back_to_sse_event_line() {
        let ev = parse_event("response.in_progress", r#"{"response":{}}"#);
        assert!(matches!(
            &ev[0],
            ChatEvent::Data { event: Some(name), .. } if name == "response.in_progress"
        ));
        assert!(matches!(parse_event("", "[DONE]")[0], ChatEvent::Done));
    }
}
