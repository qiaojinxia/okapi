//! OpenAI 方向上游客户端（原生 OpenAI 与一切 OpenAI 兼容上游共用）。

use crate::egress_meter::MeteredSend as _;
use crate::error::{UpstreamError, classify};
use crate::http::{HttpPool, Outbound};
use crate::types::ChatEvent;
use bytes::Bytes;
use eventsource_stream::Eventsource;
use futures::{Stream, StreamExt};
use okapi_api::{ChunkStatsProbe, UsageProbe};
use std::pin::Pin;

use crate::http::NON_STREAM_TIMEOUT;

/// Bounded buffered image output, shared by JSON/multipart and OpenAI/Azure.
pub(crate) const MAX_IMAGE_RESPONSE_BYTES: usize = 64 * 1024 * 1024;

pub(crate) fn image_response_limit(path: &str) -> Option<usize> {
    matches!(path, "/images/generations" | "/images/edits").then_some(MAX_IMAGE_RESPONSE_BYTES)
}

pub(crate) async fn response_bytes(
    mut response: reqwest::Response,
    limit: Option<usize>,
) -> Result<Bytes, UpstreamError> {
    let limit = limit.unwrap_or(crate::limits::MAX_BODY);
    let oversized = || UpstreamError::Response("upstream_response_too_large".into());
    if response
        .content_length()
        .is_some_and(|length| length > limit as u64)
    {
        return Err(oversized());
    }
    let cap = response
        .content_length()
        .and_then(|n| usize::try_from(n).ok())
        .map_or(0, |n| n.min(limit));
    let Some(first) = response.chunk().await.map_err(|error| classify(&error))? else {
        return Ok(Bytes::new());
    };
    if first.len() > limit {
        return Err(oversized());
    }
    let Some(second) = response.chunk().await.map_err(|error| classify(&error))? else {
        return Ok(first);
    };
    if second.len() > limit.saturating_sub(first.len()) {
        return Err(oversized());
    }
    let mut bytes = bytes::BytesMut::with_capacity(cap.max(first.len() + second.len()));
    bytes.extend_from_slice(&first);
    bytes.extend_from_slice(&second);
    while let Some(chunk) = response.chunk().await.map_err(|error| classify(&error))? {
        if chunk.len() > limit.saturating_sub(bytes.len()) {
            return Err(oversized());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes.freeze())
}

/// 非 2xx 响应 → `UpstreamError::Status`：带上 Retry-After，错误体按 `MAX_ERROR` 截读（读失败按空体）。
pub(crate) async fn status_error(response: reqwest::Response) -> UpstreamError {
    let status = response.status().as_u16();
    let retry_after_secs = crate::retry_after::seconds(response.headers());
    let body = response_bytes(response, Some(crate::limits::MAX_ERROR))
        .await
        .unwrap_or_default();
    UpstreamError::Status {
        status,
        body,
        retry_after_secs,
    }
}

pub struct StreamHandle {
    pub upstream_request_id: Option<String>,
    pub events: Pin<Box<dyn Stream<Item = Result<ChatEvent, UpstreamError>> + Send>>,
}

pub enum ChatResponse {
    Stream(StreamHandle),
    Json {
        status: u16,
        upstream_request_id: Option<String>,
        body: Bytes,
        usage: Option<UsageProbe>,
    },
}

/// 模型名映射重写：映射名一致时原样返回（透传零改动）。
pub fn rewrite_model(
    body: &Bytes,
    requested: &str,
    upstream_model: &str,
) -> Result<Bytes, UpstreamError> {
    if requested == upstream_model {
        return Ok(body.clone());
    }
    let mut value: serde_json::Value =
        serde_json::from_slice(body).map_err(|e| UpstreamError::Build(e.to_string()))?;
    if !rewrite_model_value(&mut value, requested, upstream_model)? {
        return Ok(body.clone());
    }
    let bytes = serde_json::to_vec(&value).map_err(|e| UpstreamError::Build(e.to_string()))?;
    Ok(Bytes::from(bytes))
}

/// 在已解析请求体上原地重写 `model`；无需修改时返回 `Ok(false)`。
pub fn rewrite_model_value(
    value: &mut serde_json::Value,
    requested: &str,
    upstream_model: &str,
) -> Result<bool, UpstreamError> {
    if requested == upstream_model {
        return Ok(false);
    }
    let Some(obj) = value.as_object_mut() else {
        return Err(UpstreamError::Build("body_not_object".to_owned()));
    };
    obj.insert(
        "model".to_owned(),
        serde_json::Value::String(upstream_model.to_owned()),
    );
    Ok(true)
}

/// 流式补 `stream_options.include_usage`（对齐 new-api `ForceStreamOption`
/// 与 ok-api 各 provider stream adapter）：OpenAI 方言上游只有被显式要求时才在
/// 流末尾发 usage 帧，缺了它结算就只能落到 `estimate_completion_tokens` 的字符
/// 估算——实测 405 汉字的 prompt 落账 108 tokens，少算三到四倍。
///
/// 客户端自带 `stream_options` 也强制 `include_usage: true`（保留其余字段）：否则传
/// `{"include_usage": false}` 就能让上游不返 usage、结算落到字符估算，是可以刻意构造的少收
/// （英文 prompt + 中文补全时补全轴少三四倍）。跨方言三条路的转换器同样无条件注入。
/// **调用方须自行保证 `body` 是流式请求**：非流式带此字段会被 OpenAI 判 400，故不在此处再
/// 解析一次 body 复核。挑食的兼容上游可用渠道
/// `settings.strip_request_fields = ["stream_options"]` 逐个摘掉。
pub fn ensure_stream_usage(body: &Bytes) -> Result<Bytes, UpstreamError> {
    let mut value: serde_json::Value =
        serde_json::from_slice(body).map_err(|e| UpstreamError::Build(e.to_string()))?;
    if !ensure_stream_usage_value(&mut value)? {
        return Ok(body.clone());
    }
    serde_json::to_vec(&value)
        .map(Bytes::from)
        .map_err(|e| UpstreamError::Build(e.to_string()))
}

/// 在已解析请求体上原地确保 `stream_options.include_usage == true`；已满足时返回 `Ok(false)`。
pub fn ensure_stream_usage_value(value: &mut serde_json::Value) -> Result<bool, UpstreamError> {
    let Some(obj) = value.as_object_mut() else {
        return Err(UpstreamError::Build("body_not_object".to_owned()));
    };
    match obj.get_mut("stream_options") {
        Some(serde_json::Value::Object(options)) => {
            if options.get("include_usage") == Some(&serde_json::Value::Bool(true)) {
                return Ok(false);
            }
            options.insert("include_usage".to_owned(), serde_json::Value::Bool(true));
        }
        _ => {
            obj.insert(
                "stream_options".to_owned(),
                serde_json::json!({"include_usage": true}),
            );
        }
    }
    Ok(true)
}

#[derive(Clone)]
pub struct OpenAiUpstream {
    /// 缺省 + 按代理缓存的连接池；`responses` / Azure 共用，不另建。
    pub(crate) http: HttpPool,
}

impl OpenAiUpstream {
    /// 连接超时 client 级；读超时按流式/非流式分层（IMPLEMENTATION §1.1）。
    pub fn new() -> Result<Self, UpstreamError> {
        Ok(Self::with_http(HttpPool::new()?))
    }

    /// 复用已有共享连接池构造客户端。
    #[must_use]
    pub fn with_http(http: HttpPool) -> Self {
        Self { http }
    }

    /// 共享连接池（订阅 OAuth 的 token 端点与 Codex 后端复用，§11.38）。
    #[must_use]
    pub fn http(&self) -> &HttpPool {
        &self.http
    }

    /// 转发 chat completions。`body` 已完成模型名映射。
    pub async fn chat(
        &self,
        api_base: &str,
        credential: &str,
        body: Bytes,
        stream: bool,
        outbound: &Outbound,
    ) -> Result<ChatResponse, UpstreamError> {
        let url = format!("{}/chat/completions", api_base.trim_end_matches('/'));
        let auth = format!("Bearer {credential}");
        send_chat_at(
            &self.http,
            url,
            &[("authorization", &auth)],
            body,
            stream,
            outbound,
        )
        .await
    }

    /// chat completions 的发送与响应解析（URL 与鉴权头由调用方装好）：
    /// OpenAI 方言各变体（Bearer / Azure `api-key`）共用这一段，响应形态相同。
    pub(crate) async fn send_chat(
        &self,
        req: reqwest::RequestBuilder,
        proxy_url: Option<&str>,
        body: Bytes,
        stream: bool,
    ) -> Result<ChatResponse, UpstreamError> {
        send_chat_request(req, proxy_url, body, stream).await
    }
}

/// 向任意 URL 发一次 OpenAI Chat Completions 形状的请求（供官方、兼容渠道及声明式 `advanced_routes` 共用）。
pub async fn send_chat_at(
    http: &HttpPool,
    url: String,
    auth_headers: &[(&str, &str)],
    body: Bytes,
    stream: bool,
    outbound: &Outbound,
) -> Result<ChatResponse, UpstreamError> {
    let mut req = http.post(outbound, url)?;
    for (name, value) in auth_headers {
        req = req.header(*name, *value);
    }
    send_chat_request(req, outbound.proxy_url.as_deref(), body, stream).await
}

async fn send_chat_request(
    req: reqwest::RequestBuilder,
    proxy_url: Option<&str>,
    body: Bytes,
    stream: bool,
) -> Result<ChatResponse, UpstreamError> {
    let mut req = req
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body.clone());
    if !stream {
        req = req.timeout(NON_STREAM_TIMEOUT);
    }

    let resp = req.send_via(proxy_url).await.map_err(|e| classify(&e))?;
    let status = resp.status().as_u16();
    let upstream_request_id = resp
        .headers()
        .get("x-request-id")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);

    if !(200..300).contains(&status) {
        return Err(status_error(resp).await);
    }

    if stream {
        let events = crate::limits::sse(resp)
            .eventsource()
            .map(|item| match item {
                Ok(event) => Ok(parse_event(&event.data)),
                Err(e) => Err(UpstreamError::Stream(e.to_string())),
            });
        Ok(ChatResponse::Stream(StreamHandle {
            upstream_request_id,
            events: Box::pin(events),
        }))
    } else {
        let body = crate::openai::response_bytes(resp, Some(crate::limits::MAX_BODY)).await?;
        let usage = okapi_api::usage_from_chat_bytes(&body);
        Ok(ChatResponse::Json {
            status,
            upstream_request_id,
            body,
            usage,
        })
    }
}

/// embeddings 上游响应（恒为 JSON）。
pub struct EmbeddingsResponse {
    pub status: u16,
    pub upstream_request_id: Option<String>,
    pub body: Bytes,
    pub usage: Option<UsageProbe>,
}

impl OpenAiUpstream {
    /// 转发 /v1/images/generations（`body` 已完成模型名映射；响应无 usage，媒体计费按张）。
    pub async fn images(
        &self,
        api_base: &str,
        credential: &str,
        body: Bytes,
        outbound: &Outbound,
    ) -> Result<EmbeddingsResponse, UpstreamError> {
        self.post_json(api_base, "/images/generations", credential, body, outbound)
            .await
    }

    async fn post_json(
        &self,
        api_base: &str,
        path: &str,
        credential: &str,
        body: Bytes,
        outbound: &Outbound,
    ) -> Result<EmbeddingsResponse, UpstreamError> {
        let url = format!("{}{path}", api_base.trim_end_matches('/'));
        let limit = image_response_limit(path);
        let req = if limit.is_some() {
            self.http.probe(outbound, reqwest::Method::POST, url)?
        } else {
            self.http.post(outbound, url)?
        }
        .header(
            reqwest::header::AUTHORIZATION,
            format!("Bearer {credential}"),
        );
        self.send_json(req, outbound.proxy_url.as_deref(), body, limit)
            .await
    }

    /// 非流式 JSON 请求的发送与响应解析（URL 与鉴权头由调用方装好）。
    pub(crate) async fn send_json(
        &self,
        req: reqwest::RequestBuilder,
        proxy_url: Option<&str>,
        body: Bytes,
        limit: Option<usize>,
    ) -> Result<EmbeddingsResponse, UpstreamError> {
        let resp = req
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(body.clone())
            .timeout(NON_STREAM_TIMEOUT)
            .send_via(proxy_url)
            .await
            .map_err(|e| classify(&e))?;
        let status = resp.status().as_u16();
        let upstream_request_id = resp
            .headers()
            .get("x-request-id")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        if !(200..300).contains(&status) {
            return Err(status_error(resp).await);
        }
        let body = response_bytes(resp, limit).await?;
        let usage = okapi_api::usage_from_chat_bytes(&body);
        Ok(EmbeddingsResponse {
            status,
            upstream_request_id,
            body,
            usage,
        })
    }

    /// 转发 /v1/embeddings（`body` 已完成模型名映射）。
    pub async fn embeddings(
        &self,
        api_base: &str,
        credential: &str,
        body: Bytes,
        outbound: &Outbound,
    ) -> Result<EmbeddingsResponse, UpstreamError> {
        self.post_json(api_base, "/embeddings", credential, body, outbound)
            .await
    }

    /// /v1/audio/speech：JSON 入、二进制音频出（bytes 整体返回）。
    pub async fn speech(
        &self,
        api_base: &str,
        credential: &str,
        body: Bytes,
        outbound: &Outbound,
    ) -> Result<(u16, String, Bytes), UpstreamError> {
        let url = format!("{}/audio/speech", api_base.trim_end_matches('/'));
        let req = self.http.post(outbound, url)?.header(
            reqwest::header::AUTHORIZATION,
            format!("Bearer {credential}"),
        );
        self.send_speech(req, outbound.proxy_url.as_deref(), body)
            .await
    }

    /// speech 的发送与二进制响应读取（URL 与鉴权头由调用方装好）。
    pub(crate) async fn send_speech(
        &self,
        req: reqwest::RequestBuilder,
        proxy_url: Option<&str>,
        body: Bytes,
    ) -> Result<(u16, String, Bytes), UpstreamError> {
        let resp = req
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(body.clone())
            .timeout(NON_STREAM_TIMEOUT)
            .send_via(proxy_url)
            .await
            .map_err(|e| classify(&e))?;
        let status = resp.status().as_u16();
        if !(200..300).contains(&status) {
            return Err(status_error(resp).await);
        }
        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("audio/mpeg")
            .to_owned();
        let body = crate::openai::response_bytes(resp, Some(crate::limits::MAX_BODY)).await?;
        Ok((status, content_type, body))
    }

    /// /v1/audio/transcriptions：multipart 入、JSON 出。
    /// parts = (name, filename?, content_type?, data)；boundary 由 reqwest 重生成。
    pub async fn transcriptions(
        &self,
        api_base: &str,
        credential: &str,
        parts: Vec<(String, Option<String>, Option<String>, Bytes)>,
        outbound: &Outbound,
    ) -> Result<EmbeddingsResponse, UpstreamError> {
        self.audio_multipart(
            api_base,
            "/audio/transcriptions",
            credential,
            parts,
            outbound,
        )
        .await
    }

    /// 音频 multipart 通用转发（transcriptions / translations 同构，老 ok-api 面核对补）。
    pub async fn audio_multipart(
        &self,
        api_base: &str,
        path: &str,
        credential: &str,
        parts: Vec<(String, Option<String>, Option<String>, Bytes)>,
        outbound: &Outbound,
    ) -> Result<EmbeddingsResponse, UpstreamError> {
        let url = format!("{}{path}", api_base.trim_end_matches('/'));
        let limit = image_response_limit(path);
        let req = if limit.is_some() {
            self.http.probe(outbound, reqwest::Method::POST, url)?
        } else {
            self.http.post(outbound, url)?
        }
        .header(
            reqwest::header::AUTHORIZATION,
            format!("Bearer {credential}"),
        );
        self.send_multipart(req, outbound.proxy_url.as_deref(), parts, limit)
            .await
    }

    /// multipart 的组装、发送与 JSON 响应读取（URL 与鉴权头由调用方装好）。
    pub(crate) async fn send_multipart(
        &self,
        req: reqwest::RequestBuilder,
        proxy_url: Option<&str>,
        parts: Vec<(String, Option<String>, Option<String>, Bytes)>,
        limit: Option<usize>,
    ) -> Result<EmbeddingsResponse, UpstreamError> {
        let mut form = reqwest::multipart::Form::new();
        for (name, filename, content_type, data) in parts {
            let base = |data: &Bytes, filename: &Option<String>| {
                let mut part = reqwest::multipart::Part::stream_with_length(
                    reqwest::Body::from(data.clone()),
                    data.len() as u64,
                );
                if let Some(f) = filename {
                    part = part.file_name(f.clone());
                }
                part
            };
            let mut part = base(&data, &filename);
            if let Some(ct) = &content_type
                && let Ok(p) = base(&data, &filename).mime_str(ct)
            {
                // mime 非法时静默忽略 content-type（保数据与文件名）
                part = p;
            }
            form = form.part(name, part);
        }
        let resp = req
            .multipart(form)
            .timeout(NON_STREAM_TIMEOUT)
            .send_via(proxy_url)
            .await
            .map_err(|e| classify(&e))?;
        let status = resp.status().as_u16();
        let upstream_request_id = resp
            .headers()
            .get("x-request-id")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        if !(200..300).contains(&status) {
            return Err(status_error(resp).await);
        }
        let body = response_bytes(resp, limit).await?;
        Ok(EmbeddingsResponse {
            status,
            upstream_request_id,
            body,
            usage: None,
        })
    }

    /// 通用非流式 JSON 中继（rerank 等 OpenAI 兼容衍生端点）。
    pub async fn json_relay(
        &self,
        api_base: &str,
        path: &str,
        credential: &str,
        body: Bytes,
        outbound: &Outbound,
    ) -> Result<EmbeddingsResponse, UpstreamError> {
        self.post_json(api_base, path, credential, body, outbound)
            .await
    }

    /// 转发 POST /v1/videos（异步任务创建；`body` 已完成模型名映射）。
    pub async fn videos_create(
        &self,
        api_base: &str,
        credential: &str,
        body: Bytes,
        outbound: &Outbound,
    ) -> Result<EmbeddingsResponse, UpstreamError> {
        self.post_json(api_base, "/videos", credential, body, outbound)
            .await
    }

    /// GET JSON 中继（videos 任务轮询等只读小体积端点）。
    pub async fn get_json(
        &self,
        api_base: &str,
        path: &str,
        credential: &str,
        outbound: &Outbound,
    ) -> Result<EmbeddingsResponse, UpstreamError> {
        let url = format!("{}{path}", api_base.trim_end_matches('/'));
        let resp = self
            .http
            .get(outbound, url)?
            .header(
                reqwest::header::AUTHORIZATION,
                format!("Bearer {credential}"),
            )
            .timeout(NON_STREAM_TIMEOUT)
            .send_via(outbound.proxy_url.as_deref())
            .await
            .map_err(|e| classify(&e))?;
        let status = resp.status().as_u16();
        let upstream_request_id = resp
            .headers()
            .get("x-request-id")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let body = crate::openai::response_bytes(resp, Some(crate::limits::MAX_BODY)).await?;
        Ok(EmbeddingsResponse {
            status,
            upstream_request_id,
            body,
            usage: None,
        })
    }

    /// GET 流式中继（videos content 下载等大体积端点）：
    /// 返回原始响应由调用方消费字节流，避免整段缓冲。
    pub async fn get_stream(
        &self,
        api_base: &str,
        path: &str,
        credential: &str,
        outbound: &Outbound,
    ) -> Result<reqwest::Response, UpstreamError> {
        let url = format!("{}{path}", api_base.trim_end_matches('/'));
        self.get_stream_url(&url, Some(credential), outbound).await
    }

    /// A validated download hop; the caller decides whether this origin receives credentials.
    pub async fn get_stream_url(
        &self,
        url: &str,
        credential: Option<&str>,
        outbound: &Outbound,
    ) -> Result<reqwest::Response, UpstreamError> {
        let mut request = self.http.get(outbound, url)?;
        if let Some(credential) = credential {
            request = request.header(
                reqwest::header::AUTHORIZATION,
                format!("Bearer {credential}"),
            );
        }
        request
            .send_via(outbound.proxy_url.as_deref())
            .await
            .map_err(|error| classify(&error))
    }
}

fn parse_event(data: &str) -> ChatEvent {
    if data.trim() == "[DONE]" {
        return ChatEvent::Done;
    }
    if let Ok(probe) = serde_json::from_str::<ChunkStatsProbe>(data) {
        return ChatEvent::Data {
            event: None,
            has_output: probe.has_output,
            content_chars: probe.content_chars,
            usage: probe.usage,
            raw: data.to_owned(),
        };
    }
    // Unknown output shape remains pass-through; reported usage must still
    // be validated rather than silently replaced by local estimates, and the
    // output it carries still counts for first-token, empty-reply and estimates.
    let value = serde_json::from_str::<serde_json::Value>(data).ok();
    let (has_output, content_chars) = value
        .as_ref()
        .map_or((false, 0), okapi_api::chunk_output_lenient);
    ChatEvent::Data {
        event: None,
        has_output,
        content_chars,
        usage: value.as_ref().and_then(okapi_api::usage_from_chat),
        raw: data.to_owned(),
    }
}

#[cfg(test)]
mod stream_usage_tests {
    use super::{ChatEvent, ensure_stream_usage, parse_event};
    use bytes::Bytes;
    use serde_json::{Value, json};

    fn ensured(body: &Value) -> Value {
        let out = ensure_stream_usage(&Bytes::from(body.to_string())).unwrap();
        serde_json::from_slice(&out).unwrap()
    }

    #[test]
    fn client_cannot_switch_off_stream_usage() {
        let out = ensured(
            &json!({"model": "m", "stream": true, "stream_options": {"include_usage": false}}),
        );
        assert_eq!(out["stream_options"]["include_usage"], json!(true));
    }

    #[test]
    fn other_stream_options_survive_and_missing_options_are_added() {
        let out =
            ensured(&json!({"stream": true, "stream_options": {"continuous_usage_stats": true}}));
        assert_eq!(
            out["stream_options"],
            json!({"continuous_usage_stats": true, "include_usage": true})
        );
        let out = ensured(&json!({"stream": true}));
        assert_eq!(out["stream_options"], json!({"include_usage": true}));
        let out = ensured(&json!({"stream": true, "stream_options": null}));
        assert_eq!(out["stream_options"], json!({"include_usage": true}));
    }

    #[test]
    fn unparseable_chunk_still_counts_its_output() {
        // content 是分段数组：标准探针解析失败，产出仍要计入首字、空回复与字符估算
        let raw = r#"{"choices":[{"delta":{"content":[{"type":"text","text":"你好"}],"tool_calls":[{"function":{"arguments":"{}"}}]}}]}"#;
        let ChatEvent::Data {
            has_output,
            content_chars,
            ..
        } = parse_event(raw)
        else {
            panic!("expected a data event");
        };
        assert!(has_output);
        assert_eq!(content_chars, 4);
    }
}
