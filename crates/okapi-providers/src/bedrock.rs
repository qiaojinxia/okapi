//! Amazon Bedrock 上游（IMPLEMENTATION §11.35）：Anthropic 方言 + AWS 传输。
//!
//! 请求走 InvokeModel / InvokeModelWithResponseStream，请求体就是 Anthropic Messages
//! （去 `model` / `stream`、加 `anthropic_version`），所以协议转换全部复用 anthropic 方向；
//! 这里只管三件事：SigV4 或 Bearer 鉴权、模型 ID 进 URL（`:` 须编码）、把 event-stream 帧
//! 还原成 `AnthropicEvent`。非 Anthropic 模型（Converse 形状）不在此模块范围。

use crate::anthropic::{AnthropicEvent, MessagesResponse, MessagesStream};
use crate::aws_eventstream::Decoder;
use crate::aws_sigv4::{self, AwsCredentials, SignParams};
use crate::egress_meter::MeteredSend as _;
use crate::error::UpstreamError;
use crate::error::classify;
use base64::Engine as _;
use bytes::Bytes;
use futures::StreamExt;
use serde_json::Value;

use crate::http::NON_STREAM_TIMEOUT;
/// InvokeModel 的 Anthropic 请求体版本字段（Bedrock 固定值）。
pub const ANTHROPIC_VERSION: &str = "bedrock-2023-05-31";
const SIGV4_SERVICE: &str = "bedrock";

#[derive(Clone)]
pub struct BedrockUpstream {
    pub(crate) http: crate::http::HttpPool,
}

/// 从 `bedrock-runtime.{region}.amazonaws.com` 这类主机名解析区域；VPC 端点等解析不出返回 None。
#[must_use]
pub fn region_from_host(host: &str) -> Option<&str> {
    let mut labels = host.split('.');
    let first = labels.next()?;
    if !first.starts_with("bedrock") {
        return None;
    }
    let region = labels.next()?;
    let valid = region.split('-').count() >= 3
        && region
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    valid.then_some(region)
}

/// 把 Anthropic Messages 请求体改成 InvokeModel 形状：去 `model` / `stream`（都在 URL 上）、
/// 加 `anthropic_version`（调用方已给的保留）。
pub fn invoke_body(body: &[u8]) -> Result<Vec<u8>, UpstreamError> {
    let mut value: Value =
        serde_json::from_slice(body).map_err(|e| UpstreamError::Build(e.to_string()))?;
    let Some(obj) = value.as_object_mut() else {
        return Err(UpstreamError::Build("body_not_object".to_owned()));
    };
    obj.remove("model");
    obj.remove("stream");
    obj.entry("anthropic_version")
        .or_insert_with(|| Value::String(ANTHROPIC_VERSION.to_owned()));
    serde_json::to_vec(&value).map_err(|e| UpstreamError::Build(e.to_string()))
}

/// Amazon Bedrock 推理调用目标（区域运行时端点、可选显式 region、凭证与上游模型 ID）。
#[derive(Clone, Copy, Debug)]
pub struct BedrockTarget<'a> {
    pub api_base: &'a str,
    pub region: Option<&'a str>,
    pub credential: &'a str,
    pub model_id: &'a str,
}

impl BedrockUpstream {
    pub fn new() -> Result<Self, UpstreamError> {
        Ok(Self::with_http(crate::http::HttpPool::new()?))
    }

    /// 复用已有共享连接池构造客户端。
    #[must_use]
    pub fn with_http(http: crate::http::HttpPool) -> Self {
        Self { http }
    }

    /// Anthropic Messages → InvokeModel。`api_base` = `https://bedrock-runtime.{region}.amazonaws.com`；
    /// `region` 为 None 时从主机名解析。`model_id` 是上游模型 ID（映射后的值）。
    pub async fn messages(
        &self,
        target: BedrockTarget<'_>,
        body: Bytes,
        stream: bool,
        outbound: &crate::http::Outbound,
    ) -> Result<MessagesResponse, UpstreamError> {
        let action = if stream {
            "invoke-with-response-stream"
        } else {
            "invoke"
        };
        let url = format!(
            "{}/model/{}/{action}",
            target.api_base.trim_end_matches('/'),
            aws_sigv4::uri_encode(target.model_id)
        );
        let payload = invoke_body(&body)?;
        let resp = self
            .send_signed(
                &url,
                target.region,
                target.credential,
                payload,
                stream,
                outbound,
            )
            .await?;
        let status = resp.status().as_u16();
        let upstream_request_id = resp
            .headers()
            .get("x-amzn-requestid")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        if !(200..300).contains(&status) {
            return Err(crate::openai::status_error(resp).await);
        }
        if !stream {
            let body = crate::openai::response_bytes(resp, Some(crate::limits::MAX_BODY)).await?;
            return Ok(MessagesResponse::Json {
                status,
                upstream_request_id,
                body,
            });
        }
        let events = event_stream(resp.bytes_stream(), crate::limits::MAX_STREAM);
        Ok(MessagesResponse::Stream(MessagesStream {
            upstream_request_id,
            events: Box::pin(events),
        }))
    }

    /// 控制面 `ListFoundationModels`（测活 / 拉取模型用；只在 SigV4 凭证下可用——API key 只覆盖数据面）。
    /// 返回 `modelSummaries[].modelId`。
    pub async fn list_foundation_models(
        &self,
        api_base: &str,
        region: Option<&str>,
        credential: &str,
        outbound: &crate::http::Outbound,
    ) -> Result<Vec<String>, UpstreamError> {
        let runtime =
            reqwest::Url::parse(api_base).map_err(|e| UpstreamError::Channel(e.to_string()))?;
        let region = region
            .map(str::to_owned)
            .or_else(|| region_from_host(runtime.host_str().unwrap_or_default()).map(str::to_owned))
            .ok_or_else(|| UpstreamError::Channel("bedrock_region_missing".to_owned()))?;
        // 控制面主机固定形态；VPC 端点用户也走公网控制面（列模型不是热路径）
        let url = format!("https://bedrock.{region}.amazonaws.com/foundation-models");
        let creds = AwsCredentials::parse(credential)
            .ok_or_else(|| UpstreamError::Channel("bedrock_sigv4_required".to_owned()))?;
        let parsed =
            reqwest::Url::parse(&url).map_err(|e| UpstreamError::Channel(e.to_string()))?;
        let hash = aws_sigv4::payload_hash(b"");
        let signed = aws_sigv4::sign(
            &creds,
            &SignParams {
                method: "GET",
                url: &parsed,
                region: &region,
                service: SIGV4_SERVICE,
                headers: &[("x-amz-content-sha256", &hash)],
                payload_hash: &hash,
                timestamp: chrono::Utc::now(),
            },
        );
        let mut req = self
            .http
            .probe(outbound, reqwest::Method::GET, url)?
            .header("x-amz-content-sha256", hash.as_str())
            .timeout(NON_STREAM_TIMEOUT);
        for (k, v) in &signed {
            req = req.header(k.as_str(), v.as_str());
        }
        let resp = req
            .send_via(outbound.proxy_url.as_deref())
            .await
            .map_err(|e| classify(&e))?;
        let status = resp.status().as_u16();
        let body = crate::openai::response_bytes(resp, Some(crate::limits::MAX_BODY)).await?;
        if !(200..300).contains(&status) {
            return Err(UpstreamError::Status {
                status,
                body,
                retry_after_secs: None,
            });
        }
        let parsed: Value =
            serde_json::from_slice(&body).map_err(|e| UpstreamError::Stream(e.to_string()))?;
        Ok(parsed
            .get("modelSummaries")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|m| m.get("modelId").and_then(Value::as_str).map(str::to_owned))
            .collect())
    }

    /// 数据面 OpenAI 兼容模型列表（Bearer 形态凭证的测活用：只验 key 认不认）。
    /// 与其它测活一样走不跟随重定向的探针 client。
    pub async fn list_openai_models(
        &self,
        api_base: &str,
        credential: &str,
        outbound: &crate::http::Outbound,
    ) -> Result<u16, UpstreamError> {
        let url = format!("{}/openai/v1/models", api_base.trim_end_matches('/'));
        let resp = self
            .http
            .probe(outbound, reqwest::Method::GET, url)?
            .header(
                reqwest::header::AUTHORIZATION,
                format!("Bearer {credential}"),
            )
            .timeout(NON_STREAM_TIMEOUT)
            .send_via(outbound.proxy_url.as_deref())
            .await
            .map_err(|e| classify(&e))?;
        let status = resp.status().as_u16();
        if (200..300).contains(&status) {
            Ok(status)
        } else {
            Err(UpstreamError::Status {
                status,
                body: crate::openai::response_bytes(resp, Some(crate::limits::MAX_ERROR))
                    .await
                    .unwrap_or_default(),
                retry_after_secs: None,
            })
        }
    }

    /// 按凭证形态签名并发送：SigV4（access key）或 Bearer（Bedrock API key）。
    async fn send_signed(
        &self,
        url: &str,
        region: Option<&str>,
        credential: &str,
        payload: Vec<u8>,
        stream: bool,
        outbound: &crate::http::Outbound,
    ) -> Result<reqwest::Response, UpstreamError> {
        let parsed = reqwest::Url::parse(url).map_err(|e| UpstreamError::Channel(e.to_string()))?;
        let accept = if stream {
            "application/vnd.amazon.eventstream"
        } else {
            "application/json"
        };
        let mut req = self
            .http
            .post(outbound, url)?
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .header(reqwest::header::ACCEPT, accept);
        if let Some(creds) = AwsCredentials::parse(credential) {
            let region = region
                .map(str::to_owned)
                .or_else(|| {
                    region_from_host(parsed.host_str().unwrap_or_default()).map(str::to_owned)
                })
                .ok_or_else(|| UpstreamError::Channel("bedrock_region_missing".to_owned()))?;
            let hash = aws_sigv4::payload_hash(&payload);
            let signed = aws_sigv4::sign(
                &creds,
                &SignParams {
                    method: "POST",
                    url: &parsed,
                    region: &region,
                    service: SIGV4_SERVICE,
                    headers: &[
                        ("content-type", "application/json"),
                        ("accept", accept),
                        ("x-amz-content-sha256", &hash),
                    ],
                    payload_hash: &hash,
                    timestamp: chrono::Utc::now(),
                },
            );
            req = req.header("x-amz-content-sha256", hash.as_str());
            for (k, v) in &signed {
                req = req.header(k.as_str(), v.as_str());
            }
        } else {
            req = req.header(
                reqwest::header::AUTHORIZATION,
                format!("Bearer {}", credential.trim()),
            );
        }
        if !stream {
            req = req.timeout(NON_STREAM_TIMEOUT);
        }
        req.body(payload)
            .send_via(outbound.proxy_url.as_deref())
            .await
            .map_err(|e| classify(&e))
    }
}

/// 流中异常帧的类型 → 同义的 HTTP 状态（Bedrock Runtime API 文档里各异常对应的状态码）。
/// 只映射会影响 key / 渠道健康判断的几种；其余（校验失败、模型流错误……）仍按通用流错误。
fn exception_status(kind: &str) -> Option<u16> {
    match kind.to_ascii_lowercase().as_str() {
        // Bedrock 的 TPM / RPM 限流常常发生在生成中途，以异常帧而不是 HTTP 429 出现
        "throttlingexception" | "modelnotreadyexception" | "servicequotaexceededexception" => {
            Some(429)
        }
        "serviceunavailableexception" => Some(503),
        "internalserverexception" => Some(500),
        "modeltimeoutexception" => Some(408),
        _ => None,
    }
}

/// event-stream 帧 → Anthropic 事件：一帧一个 chunk，chunk.bytes 是 base64 的事件 JSON。
/// 累计字节数受 `total_limit` 约束，与 SSE 路径的 `limits::sse` 同一口径——单帧有上限，
/// 但没有总量上限时，一个源源不断吐合法帧的上游能把网关的这条流拖到天荒地老。
fn event_stream<S, E>(
    bytes: S,
    total_limit: usize,
) -> impl futures::Stream<Item = Result<AnthropicEvent, UpstreamError>> + Send
where
    S: futures::Stream<Item = Result<Bytes, E>> + Unpin + Send,
    E: std::fmt::Display,
{
    futures::stream::unfold(
        (bytes, Decoder::new(), 0usize, false),
        move |(mut bytes, mut decoder, mut total, mut failed)| async move {
            if failed {
                return None;
            }
            let Some(chunk) = bytes.next().await else {
                let error = decoder.finish().err()?;
                return Some((
                    futures::stream::iter(vec![Err(error)]),
                    (bytes, decoder, total, true),
                ));
            };
            let out: Vec<Result<AnthropicEvent, UpstreamError>> = match chunk {
                Err(e) => {
                    failed = true;
                    vec![Err(UpstreamError::Stream(e.to_string()))]
                }
                Ok(chunk) => match crate::limits::charge(&mut total, chunk.len(), total_limit)
                    .and_then(|()| decoder.push(&chunk))
                {
                    Ok(frames) => frames.iter().filter_map(frame_to_event).collect(),
                    Err(e) => {
                        failed = true;
                        vec![Err(e)]
                    }
                },
            };
            Some((futures::stream::iter(out), (bytes, decoder, total, failed)))
        },
    )
    .flatten()
}

/// 一帧 → 一个 Anthropic 事件；非 chunk 的事件帧（无载荷）跳过，异常帧转成流错误。
struct OptStrSeed;

impl<'de> serde::de::DeserializeSeed<'de> for OptStrSeed {
    type Value = Option<std::borrow::Cow<'de, str>>;

    fn deserialize<D: serde::de::Deserializer<'de>>(
        self,
        deserializer: D,
    ) -> Result<Self::Value, D::Error> {
        okapi_api::json_probe::opt_str(deserializer)
    }
}

struct TopLevelStrSeed(&'static str);

impl<'de> serde::de::DeserializeSeed<'de> for TopLevelStrSeed {
    type Value = Option<std::borrow::Cow<'de, str>>;

    fn deserialize<D: serde::de::Deserializer<'de>>(
        self,
        deserializer: D,
    ) -> Result<Self::Value, D::Error> {
        use okapi_api::json_probe::BorrowedKey;
        use serde::de::{IgnoredAny, MapAccess, SeqAccess, Visitor};
        use std::borrow::Cow;

        struct TopLevelVisitor(&'static str);
        impl<'de> Visitor<'de> for TopLevelVisitor {
            type Value = Option<Cow<'de, str>>;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("any json value")
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(None)
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(None)
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(None)
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(None)
            }
            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(None)
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(None)
            }
            fn visit_none<E>(self) -> Result<Self::Value, E> {
                Ok(None)
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(None)
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut found = None;
                while let Some(key) = map.next_key::<BorrowedKey<'de>>()? {
                    if key.0 == self.0 {
                        found = map.next_value_seed(OptStrSeed)?;
                    } else {
                        let _ = map.next_value::<IgnoredAny>()?;
                    }
                }
                Ok(found)
            }
        }

        deserializer.deserialize_any(TopLevelVisitor(self.0))
    }
}

/// 零 DOM 提取顶层 JSON 对象里的字符串字段，同时保持与 `Value::get(field).and_then(Value::as_str)`
/// 一致的非对象返回 `Ok(None)`、重复键后写覆盖、非法 JSON 报错语义。
fn extract_top_level_str<'a>(
    json: &'a [u8],
    field: &'static str,
) -> Result<Option<std::borrow::Cow<'a, str>>, serde_json::Error> {
    use serde::de::DeserializeSeed as _;
    let mut de = serde_json::Deserializer::from_slice(json);
    let out = TopLevelStrSeed(field).deserialize(&mut de)?;
    de.end()?;
    Ok(out)
}

/// 能对应到 HTTP 状态的异常帧（限流、不可用……）按 `Status` 报，这样 429 才进 key 冷却与
/// retry-after 的分类；此前一律是通用 `Stream` 错误，流中限流不会触发冷却。
fn frame_to_event(
    frame: &crate::aws_eventstream::Frame,
) -> Option<Result<AnthropicEvent, UpstreamError>> {
    let message_type = frame.header(":message-type").unwrap_or("event");
    if message_type != "event" {
        let detail = serde_json::from_slice::<Value>(&frame.payload)
            .ok()
            .and_then(|v| v.get("message").and_then(Value::as_str).map(str::to_owned))
            .unwrap_or_default();
        let kind = frame
            .header(":exception-type")
            .or_else(|| frame.header(":error-code"))
            .unwrap_or("bedrock_stream_error");
        if let Some(status) = exception_status(kind) {
            return Some(Err(UpstreamError::Status {
                status,
                body: Bytes::copy_from_slice(&frame.payload),
                retry_after_secs: None,
            }));
        }
        return Some(Err(UpstreamError::Stream(format!("{kind}: {detail}"))));
    }
    if frame.header(":event-type") != Some("chunk") {
        return None;
    }
    Some((|| {
        let b64 = extract_top_level_str(&frame.payload, "bytes")
            .map_err(|_| UpstreamError::Stream("bedrock_chunk_envelope".into()))?
            .ok_or_else(|| UpstreamError::Stream("bedrock_chunk_bytes".into()))?;
        let raw = base64::engine::general_purpose::STANDARD
            .decode(b64.as_ref())
            .map_err(|_| UpstreamError::Stream("bedrock_chunk_base64".into()))?;
        let data = String::from_utf8(raw)
            .map_err(|_| UpstreamError::Stream("bedrock_chunk_utf8".into()))?;
        let event = extract_top_level_str(data.as_bytes(), "type")
            .map_err(|_| UpstreamError::Stream("bedrock_chunk_json".into()))?
            .ok_or_else(|| UpstreamError::Stream("bedrock_chunk_type".into()))?
            .into_owned();
        Ok(AnthropicEvent { event, data })
    })())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::aws_eventstream::{Frame, encode_frame};

    #[test]
    fn corrupt_chunks_are_errors_not_dropped_frames() {
        for (payload, expected_err) in [
            (b"{".as_slice(), "bedrock_chunk_envelope"),
            (b"{}", "bedrock_chunk_bytes"),
            (b"[]", "bedrock_chunk_bytes"),
            (b"123", "bedrock_chunk_bytes"),
            (br#"{"bytes":123}"#, "bedrock_chunk_bytes"),
            (br#"{"bytes":"invalid!"}"#, "bedrock_chunk_base64"),
            (br#"{"bytes":"/w=="}"#, "bedrock_chunk_utf8"),
            (br#"{"bytes":"ew=="}"#, "bedrock_chunk_json"),
            (br#"{"bytes":"e30="}"#, "bedrock_chunk_type"),
        ] {
            let frame = Frame {
                headers: vec![(":event-type".into(), "chunk".into())],
                payload: payload.to_vec(),
            };
            assert!(
                matches!(frame_to_event(&frame), Some(Err(UpstreamError::Stream(msg))) if msg == expected_err),
                "payload={:?} expected={expected_err}",
                String::from_utf8_lossy(payload)
            );
        }
        let ok_b64 = base64::engine::general_purpose::STANDARD
            .encode(r#"{"type":"content_block_delta","delta":{"text":"hi"}}"#);
        let ok_frame = Frame {
            headers: vec![(":event-type".into(), "chunk".into())],
            payload: format!(r#"{{"bytes":"{ok_b64}"}}"#).into_bytes(),
        };
        let event = frame_to_event(&ok_frame)
            .expect("chunk yields event")
            .expect("valid chunk parses");
        assert_eq!(event.event, "content_block_delta");
        assert!(event.data.contains("\"hi\""));
    }

    #[test]
    fn exception_frames_keep_their_http_classification() {
        let exception = |kind: &str| Frame {
            headers: vec![
                (":message-type".into(), "exception".into()),
                (":exception-type".into(), kind.into()),
            ],
            payload: br#"{"message":"Too many requests"}"#.to_vec(),
        };
        for (kind, expected) in [
            ("throttlingException", 429),
            ("modelNotReadyException", 429),
            ("serviceQuotaExceededException", 429),
            ("serviceUnavailableException", 503),
            ("internalServerException", 500),
            ("modelTimeoutException", 408),
        ] {
            assert!(
                matches!(
                    frame_to_event(&exception(kind)),
                    Some(Err(UpstreamError::Status { status, ref body, .. }))
                        if status == expected && body.starts_with(b"{\"message\"")
                ),
                "{kind}"
            );
        }
        // 认不出 / 不影响健康判断的异常仍是通用流错误，原因文本保留
        for kind in [
            "validationException",
            "modelStreamErrorException",
            "somethingNew",
        ] {
            let Some(Err(UpstreamError::Stream(reason))) = frame_to_event(&exception(kind)) else {
                panic!("{kind} 应是通用流错误");
            };
            assert!(reason.starts_with(kind), "{reason}");
        }
    }

    fn chunk_frame(text: &str) -> Bytes {
        let event = serde_json::json!({"type": "content_block_delta", "text": text}).to_string();
        let envelope = serde_json::json!({
            "bytes": base64::engine::general_purpose::STANDARD.encode(event)
        });
        Bytes::from(encode_frame(
            &[(":event-type", "chunk")],
            envelope.to_string().as_bytes(),
        ))
    }

    /// 流的累计字节数超过上限就截断并报错，后面的帧不再放出来。
    #[tokio::test]
    async fn a_stream_past_the_total_cap_is_cut_with_an_error() {
        let frame = chunk_frame("x");
        let limit = frame.len() * 2 + frame.len() / 2;
        let source = futures::stream::iter(
            (0..5)
                .map(|_| Ok::<_, std::io::Error>(frame.clone()))
                .collect::<Vec<_>>(),
        );
        let events: Vec<_> = event_stream(source, limit).collect().await;
        assert_eq!(events.len(), 3, "两帧在上限内，第三块越界：{events:?}");
        assert!(events[0].is_ok() && events[1].is_ok());
        assert!(
            matches!(&events[2], Err(UpstreamError::Stream(reason)) if reason == "upstream_stream_too_large"),
            "{:?}",
            events[2]
        );

        // 上限之内的流原样放行
        let source = futures::stream::iter(
            (0..5)
                .map(|_| Ok::<_, std::io::Error>(frame.clone()))
                .collect::<Vec<_>>(),
        );
        let events: Vec<_> = event_stream(source, frame.len() * 5).collect().await;
        assert_eq!(events.len(), 5);
        assert!(events.iter().all(Result::is_ok));
    }

    #[test]
    fn region_parsing() {
        assert_eq!(
            region_from_host("bedrock-runtime.us-east-1.amazonaws.com"),
            Some("us-east-1")
        );
        assert_eq!(
            region_from_host("bedrock-runtime.ap-southeast-2.amazonaws.com"),
            Some("ap-southeast-2")
        );
        assert_eq!(region_from_host("bedrock-runtime.vpce-123.example"), None);
        assert_eq!(region_from_host("api.openai.com"), None);
    }

    #[test]
    fn invoke_body_drops_routing_fields_and_sets_version() {
        let out =
            invoke_body(br#"{"model":"x","stream":true,"max_tokens":5,"messages":[]}"#).unwrap();
        let v: Value = serde_json::from_slice(&out).unwrap();
        assert!(v.get("model").is_none());
        assert!(v.get("stream").is_none());
        assert_eq!(v["anthropic_version"], ANTHROPIC_VERSION);
        assert_eq!(v["max_tokens"], 5);
        // 已带版本字段的保留
        let out = invoke_body(br#"{"anthropic_version":"custom","messages":[]}"#).unwrap();
        let v: Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(v["anthropic_version"], "custom");
    }

    #[test]
    fn chunk_frame_decodes_to_anthropic_event() {
        let inner =
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}"#;
        let b64 = base64::engine::general_purpose::STANDARD.encode(inner);
        let payload = format!(r#"{{"bytes":"{b64}"}}"#);
        let frames = Decoder::new()
            .push(&encode_frame(
                &[(":message-type", "event"), (":event-type", "chunk")],
                payload.as_bytes(),
            ))
            .unwrap();
        let ev = frame_to_event(&frames[0]).unwrap().unwrap();
        assert_eq!(ev.event, "content_block_delta");
        assert_eq!(ev.data, inner);
    }

    #[test]
    fn exception_frame_becomes_stream_error() {
        let frame = Frame {
            headers: vec![
                (":message-type".to_owned(), "exception".to_owned()),
                (
                    ":exception-type".to_owned(),
                    "validationException".to_owned(),
                ),
            ],
            payload: br#"{"message":"Malformed input request"}"#.to_vec(),
        };
        // 没有对应 HTTP 状态的异常保持通用流错误（限流等见 exception_frames_keep_their_http_classification）
        match frame_to_event(&frame) {
            Some(Err(UpstreamError::Stream(msg))) => {
                assert_eq!(msg, "validationException: Malformed input request");
            }
            other => panic!("unexpected {other:?}"),
        }
        // 无载荷的非 chunk 事件帧（如 initial-response）跳过
        let frame = Frame {
            headers: vec![
                (":message-type".to_owned(), "event".to_owned()),
                (":event-type".to_owned(), "initial-response".to_owned()),
            ],
            payload: Vec::new(),
        };
        assert!(frame_to_event(&frame).is_none());
    }
}
