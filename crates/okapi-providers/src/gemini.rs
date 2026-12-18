//! Gemini 原生上游客户端（generateContent / streamGenerateContent?alt=sse）。
//!
//! 只负责传输与事件切分：流式返回原生 GenerateContentResponse chunk 原文，
//! 协议转换在 convert::openai_to_gemini 进行（禁统一 IR）。

use crate::egress_meter::MeteredSend as _;
use crate::error::{UpstreamError, classify};
use bytes::Bytes;
use eventsource_stream::Eventsource;
use futures::{Stream, StreamExt};
use std::pin::Pin;

use crate::http::NON_STREAM_TIMEOUT;

/// 模型名作为 URL 路径段：unreserved 字符和 `@`（Vertex 的 Claude 版本号 `…@20250929`）原样，
/// 其余字节逐个 `%XX`。直接拼进 URL 的话，`?` `#` `/` `%` 空格之类会改写路径或查询串，
/// 整个渠道的请求都跑偏，而报错出在离配置很远的地方。
#[must_use]
pub fn path_segment(model: &str) -> String {
    crate::aws_sigv4::uri_encode(model).replace("%40", "@")
}

/// generateContent / streamGenerateContent?alt=sse 的 URL。
pub(crate) fn generate_url(base: &str, model: &str, stream: bool) -> String {
    let base = base.trim_end_matches('/');
    let model = path_segment(model);
    if stream {
        format!("{base}/models/{model}:streamGenerateContent?alt=sse")
    } else {
        format!("{base}/models/{model}:generateContent")
    }
}

pub struct GeminiStream {
    pub upstream_request_id: Option<String>,
    /// 原生 chunk（data 行 JSON 原文）。
    pub events: Pin<Box<dyn Stream<Item = Result<String, UpstreamError>> + Send>>,
}

pub enum GeminiResponse {
    Stream(GeminiStream),
    Json {
        status: u16,
        upstream_request_id: Option<String>,
        body: Bytes,
    },
}

#[derive(Clone)]
pub struct GeminiUpstream {
    pub(crate) http: crate::http::HttpPool,
}

impl GeminiUpstream {
    pub fn new() -> Result<Self, UpstreamError> {
        Ok(Self::with_http(crate::http::HttpPool::new()?))
    }

    /// 复用已有共享连接池构造客户端。
    #[must_use]
    pub fn with_http(http: crate::http::HttpPool) -> Self {
        Self { http }
    }

    /// 转发 generateContent。`body` 已是 Gemini 协议 JSON；模型名走 URL 路径。
    pub async fn generate(
        &self,
        api_base: &str,
        credential: &str,
        model: &str,
        body: Bytes,
        stream: bool,
        outbound: &crate::http::Outbound,
    ) -> Result<GeminiResponse, UpstreamError> {
        let url = generate_url(api_base, model, stream);
        send_generate_at(
            &self.http,
            url,
            ("x-goog-api-key", credential),
            body,
            stream,
            outbound,
        )
        .await
    }
}

/// 向任意 URL 发一次 Gemini generateContent 形状的请求（鉴权头由调用方给）：直连官方走
/// `x-goog-api-key`，Vertex 走 Bearer（IMPLEMENTATION §11.35）。流式要求调用方 URL 已带
/// `alt=sse`（Vertex 与 AI Studio 同此约定）。
pub async fn send_generate_at(
    http: &crate::http::HttpPool,
    url: String,
    auth_header: (&str, &str),
    body: Bytes,
    stream: bool,
    outbound: &crate::http::Outbound,
) -> Result<GeminiResponse, UpstreamError> {
    send_generate_at_headers(http, url, &[auth_header], body, stream, outbound).await
}

/// 同 [`send_generate_at`]，接收任意数量的鉴权头（支持空切片以配合查询参数鉴权）。
pub async fn send_generate_at_headers(
    http: &crate::http::HttpPool,
    url: String,
    auth_headers: &[(&str, &str)],
    body: Bytes,
    stream: bool,
    outbound: &crate::http::Outbound,
) -> Result<GeminiResponse, UpstreamError> {
    let mut req = http
        .post(outbound, url)?
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body.clone());
    for (name, value) in auth_headers {
        req = req.header(*name, *value);
    }
    if !stream {
        req = req.timeout(NON_STREAM_TIMEOUT);
    }

    let resp = req
        .send_via(outbound.proxy_url.as_deref())
        .await
        .map_err(|e| classify(&e))?;
    let status = resp.status().as_u16();
    let upstream_request_id = resp
        .headers()
        .get("x-request-id")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);

    if !(200..300).contains(&status) {
        return Err(crate::openai::status_error(resp).await);
    }

    if stream {
        let events = crate::limits::sse(resp)
            .eventsource()
            .map(|item| match item {
                Ok(event) => Ok(event.data),
                Err(e) => Err(UpstreamError::Stream(e.to_string())),
            });
        Ok(GeminiResponse::Stream(GeminiStream {
            upstream_request_id,
            events: Box::pin(events),
        }))
    } else {
        let body = crate::openai::response_bytes(resp, Some(crate::limits::MAX_BODY)).await?;
        Ok(GeminiResponse::Json {
            status,
            upstream_request_id,
            body,
        })
    }
}

/// 流中的 `error` 帧 → 上游错误。Gemini 的错误帧带 HTTP 同义的 `code`（缺省时看 `status`），
/// 映射回 `Status` 才能让 429 / 503 走限速冷却与退避，与 Anthropic 的 `error.type` 映射同理；
/// 体保留原帧。两样都认不出的仍按断流处理。
pub(crate) fn stream_error(err: &serde_json::Value, raw: &str) -> UpstreamError {
    let code = err
        .get("code")
        .and_then(serde_json::Value::as_u64)
        .and_then(|code| u16::try_from(code).ok())
        .filter(|code| (400..=599).contains(code))
        .or_else(
            || match err.get("status").and_then(serde_json::Value::as_str)? {
                "RESOURCE_EXHAUSTED" => Some(429),
                "UNAVAILABLE" => Some(503),
                "INTERNAL" => Some(500),
                "DEADLINE_EXCEEDED" => Some(504),
                "INVALID_ARGUMENT" | "FAILED_PRECONDITION" => Some(400),
                "UNAUTHENTICATED" => Some(401),
                "PERMISSION_DENIED" => Some(403),
                "NOT_FOUND" => Some(404),
                _ => None,
            },
        );
    match code {
        Some(status) => UpstreamError::Status {
            status,
            body: bytes::Bytes::copy_from_slice(raw.as_bytes()),
            retry_after_secs: None,
        },
        None => UpstreamError::Stream(
            err.get("message")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("upstream_error")
                .to_owned(),
        ),
    }
}

/// 透传形态（Gemini 入口 + Gemini 上游）的计费元数据扫描器：
/// chunk 原样透出（Gemini SSE 无 event 名），仅提取首字判定 / 字符数 / usage。
/// usage 口径与 `convert::openai_to_gemini::usage_from_gemini` 一致（promptTokenCount 含缓存，
/// completion = candidates + thoughts）；读取到 EOF，允许独立的尾部 usage 帧。
#[derive(Default)]
pub struct MetaScanner;

#[derive(serde::Deserialize)]
struct GeminiChunk<'a> {
    #[serde(default)]
    error: crate::json_probe::Present,
    #[serde(default, borrow)]
    candidates: Option<Vec<GeminiCandidate<'a>>>,
    #[serde(default, rename = "usageMetadata")]
    usage_metadata: Option<serde_json::Value>,
}

#[derive(serde::Deserialize)]
struct GeminiCandidate<'a> {
    #[serde(default, borrow)]
    content: Option<GeminiContent<'a>>,
}

#[derive(serde::Deserialize)]
struct GeminiContent<'a> {
    #[serde(default, borrow)]
    parts: Option<Vec<GeminiPart<'a>>>,
}

#[derive(serde::Deserialize)]
struct GeminiPart<'a> {
    #[serde(default, borrow, deserialize_with = "crate::json_probe::opt_str")]
    text: Option<std::borrow::Cow<'a, str>>,
    #[serde(default, rename = "functionCall")]
    function_call: crate::json_probe::Present,
}

/// 快速路径：纯文本增量块单遍零 DOM 解析（serde 仍完整校验整帧 JSON 合法性）；
/// 命中 error / functionCall 或非常规字段形态时返回 None 交由 Value DOM 回退处理。
fn scan_gemini_fast(raw: &str) -> Option<(bool, usize, Option<okapi_api::UsageProbe>)> {
    let chunk = serde_json::from_str::<GeminiChunk>(raw).ok()?;
    if chunk.error.0 {
        return None;
    }
    let parts = chunk
        .candidates
        .as_deref()
        .and_then(|c| c.first())
        .and_then(|c| c.content.as_ref())
        .and_then(|c| c.parts.as_deref());
    if parts.into_iter().flatten().any(|part| part.function_call.0) {
        return None;
    }
    let mut has_output = false;
    let mut content_chars = 0usize;
    for part in parts.into_iter().flatten() {
        if let Some(t) = part.text.as_deref() {
            if !t.is_empty() {
                has_output = true;
            }
            content_chars = content_chars.saturating_add(t.chars().count());
        }
    }
    let usage = crate::convert::openai_to_gemini::usage_from_gemini(chunk.usage_metadata.as_ref());
    Some((has_output, content_chars, usage))
}

impl MetaScanner {
    #[must_use]
    pub fn new() -> Self {
        Self
    }

    /// 处理一条原生 chunk（data 行 JSON 原文）。
    pub fn scan(
        &mut self,
        item: Result<String, UpstreamError>,
    ) -> Vec<Result<crate::types::ChatEvent, UpstreamError>> {
        let raw = match item {
            Ok(raw) => raw,
            Err(err) => return vec![Err(err)],
        };
        if let Some((has_output, content_chars, usage)) = scan_gemini_fast(&raw) {
            return vec![Ok(crate::types::ChatEvent::Data {
                raw,
                event: None,
                has_output,
                content_chars,
                usage,
            })];
        }
        let src: serde_json::Value = match serde_json::from_str(&raw) {
            Ok(value) => value,
            Err(_) => return vec![Err(UpstreamError::Stream("gemini_chunk_json".into()))],
        };
        if let Some(err) = src.get("error") {
            return vec![Err(stream_error(err, &raw))];
        }
        let mut has_output = false;
        let mut content_chars = 0usize;
        for part in src
            .pointer("/candidates/0/content/parts")
            .and_then(serde_json::Value::as_array)
            .into_iter()
            .flatten()
        {
            if let Some(t) = part.get("text").and_then(serde_json::Value::as_str) {
                if !t.is_empty() {
                    has_output = true;
                }
                content_chars = content_chars.saturating_add(t.chars().count());
            }
            if let Some(call) = part.get("functionCall") {
                has_output = true;
                // 工具参数也是产出：缺 usage 时按它估补全，与其它方言的流一致
                let args = call.get("args").map_or(0, |args| match args {
                    serde_json::Value::String(s) => s.chars().count(),
                    other => other.to_string().chars().count(),
                });
                content_chars = content_chars.saturating_add(args);
            }
        }
        let usage = crate::convert::openai_to_gemini::usage_from_gemini(src.get("usageMetadata"));
        let passthrough = crate::types::ChatEvent::Data {
            raw,
            event: None,
            has_output,
            content_chars,
            usage,
        };
        vec![Ok(passthrough)]
    }
}

#[cfg(test)]
mod url_tests {
    use super::*;

    #[test]
    fn model_names_are_escaped_as_one_path_segment() {
        assert_eq!(path_segment("gemini-2.5-pro"), "gemini-2.5-pro");
        assert_eq!(
            path_segment("claude-sonnet-4-5@20250929"),
            "claude-sonnet-4-5@20250929",
            "Vertex 的版本号里的 @ 保持原样"
        );
        assert_eq!(path_segment("a?b#c%d e/f"), "a%3Fb%23c%25d%20e%2Ff");
        assert_eq!(path_segment("%40"), "%2540", "字面的 %40 不能被当成 @");
        assert_eq!(path_segment("模"), "%E6%A8%A1");
    }

    #[test]
    fn a_hostile_model_name_cannot_rewrite_path_or_query() {
        let url = generate_url("https://g.example/v1beta/", "x?alt=json#/../../y", true);
        assert_eq!(
            url,
            "https://g.example/v1beta/models/x%3Falt%3Djson%23%2F..%2F..%2Fy:streamGenerateContent?alt=sse"
        );
        let parsed = reqwest::Url::parse(&url).unwrap();
        assert_eq!(parsed.query(), Some("alt=sse"));
        assert_eq!(parsed.fragment(), None);
        assert!(parsed.path().starts_with("/v1beta/models/x%3F"));
        assert_eq!(
            generate_url("https://g.example/v1beta", "m", false),
            "https://g.example/v1beta/models/m:generateContent"
        );
    }
}

#[cfg(test)]
mod meta_scanner_tests {
    use super::*;

    #[test]
    fn stream_error_frames_keep_their_status() {
        let status =
            |frame: serde_json::Value| match MetaScanner::new().scan(Ok(frame.to_string())).pop() {
                Some(Err(UpstreamError::Status { status, body, .. })) => {
                    assert!(
                        String::from_utf8_lossy(&body).contains("\"error\""),
                        "保留原帧"
                    );
                    Some(status)
                }
                _ => None,
            };
        let frame = |error: serde_json::Value| serde_json::json!({ "error": error });
        assert_eq!(
            status(frame(serde_json::json!({"code": 429, "message": "m"}))),
            Some(429)
        );
        assert_eq!(
            status(frame(
                serde_json::json!({"status": "UNAVAILABLE", "message": "m"})
            )),
            Some(503)
        );
        assert_eq!(status(frame(serde_json::json!({"message": "m"}))), None);
    }

    #[test]
    fn function_call_arguments_count_as_generated_output() {
        let chunk = serde_json::json!({"candidates": [{"content": {"parts": [
            {"text": "ab"},
            {"functionCall": {"name": "read", "args": {"x": 1}}}
        ]}}]});
        let events = MetaScanner::new().scan(Ok(chunk.to_string()));
        let Some(Ok(crate::types::ChatEvent::Data {
            has_output,
            content_chars,
            ..
        })) = events.first()
        else {
            panic!("one passthrough event");
        };
        assert!(*has_output);
        assert_eq!(*content_chars, 2 + 7);
    }
}
