//! Request-local observations survive detached settlement through an owned trace.
//! Only bounded error messages are retained; request bodies and credentials are not.
use axum::{extract::Request, http::HeaderMap, middleware::Next, response::Response};
use okapi_providers::UpstreamError;
use okapi_store::ChannelCandidate;
use serde_json::{Value, json};
use std::{
    future::Future,
    sync::{Arc, Mutex},
    time::Instant,
};

const MAX_ATTEMPTS: usize = 24;
const MAX_MESSAGE: usize = 1024;

/// 诊断里「这次请求已判失败」的键：写在 [`Trace::mark_request_failed`]，结算从落库前的诊断快照里读。
pub const REQUEST_FAILED: &str = "request_failed";

#[derive(Clone)]
pub struct Trace(Arc<Mutex<Data>>);

struct Data {
    fields: Value,
    secrets: Vec<String>,
    /// 延迟展开的 JSON 凭证原文：99.9% 成功请求免解析，仅出错需打码时按需提取内部密钥字段。
    pending_json_secrets: Vec<String>,
    attempt_started: Option<Instant>,
    /// 当前这次尝试的起点，收尾后仍保留：响应头一到就收过一次尾，之后才发现失败（首字前的空流 /
    /// 流内错误）时，耗时要算到失败的时刻，不然诊断里写着 0.8 秒，整条请求其实等了 8 秒。
    attempt_origin: Option<Instant>,
    attempt_recorded: bool,
}

impl Data {
    fn flush_json_secrets(&mut self) {
        if self.pending_json_secrets.is_empty() {
            return;
        }
        for raw in std::mem::take(&mut self.pending_json_secrets) {
            if let Ok(value) = serde_json::from_str::<Value>(&raw) {
                for key in [
                    "access_token",
                    "refresh_token",
                    "api_key",
                    "token",
                    "secret",
                    "private_key",
                    "client_secret",
                    "secret_access_key",
                    "session_token",
                ] {
                    if let Some(secret) = value[key].as_str().filter(|s| !s.is_empty()) {
                        self.secrets.push(secret.to_owned());
                    }
                }
            }
        }
    }
}

tokio::task_local! { static CURRENT: Trace; }

pub async fn scope(request: Request, next: Next) -> Response {
    let trace = Trace::new(request.headers());
    trace.scope(next.run(request)).await
}

impl Trace {
    pub fn new(headers: &HeaderMap) -> Self {
        let header = |names: &[&str]| {
            names
                .iter()
                .find_map(|name| headers.get(*name)?.to_str().ok())
        };
        let secrets: Vec<String> = ["authorization", "x-api-key"]
            .iter()
            .filter_map(|name| headers.get(*name)?.to_str().ok())
            .map(|s| s.strip_prefix("Bearer ").unwrap_or(s).to_owned())
            .collect();
        let mut fields = json!({"attempts": []});
        if let Some(ua) = header(&["user-agent"]) {
            fields["user_agent"] = json!(bounded(&sanitize(ua, &secrets), 512));
        }
        // Explicit client correlation only; never persist a prompt-derived sticky hash.
        if let Some(session) = header(&["session_id", "session-id", "x-session-id"]) {
            fields["session_id"] = json!(bounded(&sanitize(session, &secrets), 256));
        }
        if let Some(raw_tp) = header(&[okapi_kernel::trace_context::TRACEPARENT_HEADER])
            && let Some((trace_id, span_id, _)) =
                okapi_kernel::trace_context::parse_traceparent(raw_tp)
        {
            fields["trace_id"] = json!(trace_id);
            fields["span_id"] = json!(span_id);
        }
        Self(Arc::new(Mutex::new(Data {
            fields,
            secrets,
            pending_json_secrets: Vec::new(),
            attempt_started: None,
            attempt_origin: None,
            attempt_recorded: false,
        })))
    }

    pub fn current() -> Option<Self> {
        CURRENT.try_with(Clone::clone).ok()
    }

    /// Direct handler calls must share the same trace as upstream observations.
    pub async fn scope<T>(&self, future: impl Future<Output = T>) -> T {
        CURRENT.scope(self.clone(), future).await
    }

    pub fn snapshot(&self) -> Value {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .fields
            .clone()
    }

    /// 这次请求已判失败（首字后断流 / 流内错误）：诊断落 `request_failed: true`，结算据此决定账单的上游状态。
    pub fn mark_request_failed(&self) {
        self.set(REQUEST_FAILED, json!(true));
    }

    /// 是否已判失败。只读这一个字段，不复制整份诊断。
    pub fn request_failed(&self) -> bool {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .fields
            .get(REQUEST_FAILED)
            .and_then(Value::as_bool)
            == Some(true)
    }

    /// 诊断里有没有这个字段。只读这一个键，不复制整份诊断。
    pub fn has(&self, name: &str) -> bool {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .fields
            .get(name)
            .is_some()
    }

    pub fn set(&self, name: &str, value: Value) {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .fields[name] = value;
    }

    pub fn remove(&self, name: &str) {
        if let Some(map) = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .fields
            .as_object_mut()
        {
            map.remove(name);
        }
    }

    pub fn response_model(&self, model: Option<&str>) {
        if let Some(model) = model.filter(|s| !s.is_empty()) {
            self.set("response_model", json!(bounded(model, 256)));
        }
    }

    pub fn stream_event(&self, raw: &str) {
        // 绝大多数正常流式增量块既无 error 字段也非终态失败事件，先做字面量预检跳过 JSON 解析；
        // 保留 `\\u` 逃逸兜底以保证与 RFC 8259 字符串语义一致。
        if !raw.contains("error")
            && !raw.contains("response.failed")
            && !raw.contains("response.incomplete")
            && !raw.contains("\\u")
        {
            return;
        }
        // 即便正文增量恰巧出现 "error" 字样，也先用零 DOM 轻量探针排除，
        // 仅在真正命中顶层失败事件时才构建 Value 提取诊断详情。
        if !is_stream_failure_event(raw) {
            return;
        }
        // 到了 max_output_tokens / 被内容过滤的 `response.incomplete` 是请求造成的正常收尾（chat 流里的
        // `finish_reason: "length"`），不记上游失败；否则这类流会以 502 落日志、拉低渠道成功率。
        if raw.contains("response.incomplete")
            && okapi_providers::stream_failure::incomplete_by_request(raw)
        {
            return;
        }
        let Ok(value) = serde_json::from_str::<Value>(raw) else {
            return;
        };
        let error = value.get("response").unwrap_or(&value);
        self.failure(&UpstreamError::Status {
            status: 502,
            body: bytes::Bytes::from(error.to_string()),
            retry_after_secs: None,
        });
        self.mark_request_failed();
        self.set("stream_end_reason", json!("upstream_error"));
    }

    pub fn media(&self, body: &[u8], video: bool) {
        #[derive(serde::Deserialize)]
        struct Media {
            size: Option<String>,
            quality: Option<String>,
            n: Option<u32>,
            seconds: Option<Value>,
        }
        let Ok(media) = serde_json::from_slice::<Media>(body) else {
            return;
        };
        let mut facts = json!({});
        if let Some(size) = media.size {
            facts[if video { "video_size" } else { "image_size" }] = json!(bounded(&size, 128));
        }
        if let Some(quality) = media.quality {
            facts["image_quality"] = json!(bounded(&quality, 64));
        }
        if !video && let Some(n) = media.n {
            facts["requested_images"] = json!(n);
        }
        if video
            && let Some(seconds) = media
                .seconds
                .and_then(|v| v.as_u64().or_else(|| v.as_str()?.parse().ok()))
        {
            facts["requested_video_seconds"] = json!(seconds);
        }
        if facts.as_object().is_some_and(|o| !o.is_empty()) {
            self.set("media", facts);
        }
    }

    pub fn begin(&self, candidate: &ChannelCandidate, model: &str, endpoint: &str) {
        let mut data = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !candidate.credential.is_empty() && !data.secrets.contains(&candidate.credential) {
            data.secrets.push(candidate.credential.clone());
            // 仅对 JSON 凭证登记延迟展开：成功请求零 JSON 解析，出错打码前再按需提取云凭证子字段。
            if candidate.credential.trim_start().starts_with('{') {
                data.pending_json_secrets.push(candidate.credential.clone());
            }
        }
        // 渠道自配的额外请求头常放第二把凭证（组织 token、网关密钥）：上游回显时同样打码。
        // 太短的值（`1`、`json` 之类）不登记，免得把错误信息里的普通词也换掉
        for (_, value) in &candidate.extra_headers {
            if value.len() >= 12 && !data.secrets.contains(value) {
                data.secrets.push(value.clone());
            }
        }
        let open = data.attempt_started.is_some();
        let attempts = data.fields["attempts"]
            .as_array_mut()
            .expect("trace attempts array");
        if open
            && let Some(last) = attempts.last_mut()
            && last["channel_key_id"] == candidate.channel_key_id
        {
            last["upstream_endpoint"] = json!(endpoint);
            return;
        }
        if attempts.len() >= MAX_ATTEMPTS {
            data.fields["attempts_truncated"] = json!(true);
            data.attempt_started = None;
            data.attempt_origin = None;
            data.attempt_recorded = false;
            return;
        }
        let mut attempt = json!({
            "channel_id": candidate.channel_id, "channel_key_id": candidate.channel_key_id,
            "provider": candidate.provider, "upstream_model": bounded(model, 256),
            "upstream_endpoint": bounded(endpoint, 256),
        });
        // 这次尝试走的出口代理（§11.41）；直连不记。门户日志的 `public` 白名单不含 attempts
        if let Some(proxy) = candidate.egress_proxy_id {
            attempt["egress_proxy_id"] = json!(proxy);
        }
        attempts.push(attempt);
        let now = Instant::now();
        data.attempt_started = Some(now);
        data.attempt_origin = Some(now);
        data.attempt_recorded = true;
    }

    /// 给当前（最近一次）尝试挂一条观测（如上游返回的订阅限额头）。没有进行中的尝试则丢弃。
    pub fn attempt_note(&self, name: &str, value: Value) {
        let mut data = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if data.attempt_recorded
            && let Some(last) = data.fields["attempts"]
                .as_array_mut()
                .and_then(|attempts| attempts.last_mut())
        {
            last[name] = value;
        }
    }

    pub fn finish(&self, status: Option<i16>, error: Option<&UpstreamError>) {
        let mut data = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let elapsed_ms = |t: Instant| u64::try_from(t.elapsed().as_millis()).unwrap_or(u64::MAX);
        let ms = data
            .attempt_started
            .take()
            .map(elapsed_ms)
            // 已经收过尾的尝试又失败了：以失败的时刻为准
            .or_else(|| error.and(data.attempt_origin).map(elapsed_ms));
        let details = error.map(|err| {
            data.flush_json_secrets();
            error_details(err, &data.secrets)
        });
        let category = error.and_then(|err| match err {
            UpstreamError::Status { status, body, .. } => Some(
                okapi_providers::error_normalize::NormalizedError::parse(*status, body)
                    .category
                    .as_str(),
            ),
            _ => None,
        });
        if let Some((phase, message)) = &details {
            data.fields["error_phase"] = json!(phase);
            data.fields["error_message"] = json!(message);
        }
        if let Some(cat) = category {
            data.fields["upstream_error_category"] = json!(cat);
        }
        if data.attempt_recorded
            && let Some(last) = data.fields["attempts"]
                .as_array_mut()
                .and_then(|a| a.last_mut())
        {
            last["outcome"] = json!(if error.is_some() {
                "failure"
            } else {
                "success"
            });
            if let Some(ms) = ms {
                last["duration_ms"] = json!(ms);
            }
            if let Some(status) = status {
                last["status"] = json!(status);
            }
            if let Some(err) = error {
                last["error_code"] = json!(err.error_code());
            }
            if let Some(cat) = category {
                last["upstream_error_category"] = json!(cat);
            }
            if let Some((phase, message)) = details {
                last["error_phase"] = json!(phase);
                last["error_message"] = json!(message);
            }
        }
    }

    pub fn failure(&self, error: &UpstreamError) {
        self.finish(error.upstream_status(), Some(error));
    }
}

pub async fn upstream<T>(
    candidate: &ChannelCandidate,
    model: &str,
    endpoint: &str,
    future: impl Future<Output = Result<T, UpstreamError>>,
) -> Result<T, UpstreamError> {
    let trace = Trace::current();
    if let Some(trace) = &trace {
        trace.begin(candidate, model, endpoint);
    }
    let result = future.await;
    if let Some(trace) = trace {
        trace.finish(
            result
                .as_ref()
                .err()
                .and_then(UpstreamError::upstream_status),
            result.as_ref().err(),
        );
    }
    result
}

pub fn snapshot() -> Option<Value> {
    Trace::current().map(|t| t.snapshot())
}

pub fn phase(code: &str) -> &'static str {
    match code {
        "no_available_channel" | "margin_blocked" | "unsupported_endpoint" => "routing",
        "insufficient_quota" | "rate_limited" | "overloaded" => "admission",
        "upstream_timeout" | "client_closed_request" => "network",
        _ if code.starts_with("upstream") || code.starts_with("batch_") => "upstream",
        _ => "internal",
    }
}

fn error_details(error: &UpstreamError, secrets: &[String]) -> (&'static str, String) {
    let (phase, message) = match error {
        UpstreamError::Status { body, .. } => {
            // Persist an error summary, not a body that may contain echoed prompts.
            let parsed = serde_json::from_slice::<Value>(body).ok();
            let message = parsed
                .as_ref()
                .and_then(|v| {
                    v.pointer("/error/message")
                        .or_else(|| v.pointer("/incomplete_details/reason"))
                        .or_else(|| v.get("message"))
                        .or_else(|| v.get("error"))
                        .or_else(|| v.get("detail"))
                        .and_then(Value::as_str)
                })
                .unwrap_or_else(|| error.error_code());
            ("upstream", message.to_owned())
        }
        UpstreamError::Timeout
        | UpstreamError::Unreachable {
            timed_out: true, ..
        } => ("network", "upstream_timeout".into()),
        UpstreamError::Connect(_) | UpstreamError::Unreachable { .. } => {
            ("network", "upstream_connect".into())
        }
        UpstreamError::Stream(reason) => ("stream", reason.clone()),
        UpstreamError::Session { reason, .. } => ("stream", (*reason).into()),
        UpstreamError::Build(reason) | UpstreamError::Channel(reason) => {
            ("request", reason.clone())
        }
        UpstreamError::Blocked(reason) => ("routing", reason.clone()),
        UpstreamError::Response(reason) => ("upstream", reason.clone()),
    };
    (phase, sanitize(&message, secrets))
}

fn bounded(value: &str, max: usize) -> String {
    value.chars().take(max).collect()
}

fn sanitize(value: &str, secrets: &[String]) -> String {
    let mut clean = value.to_owned();
    for secret in secrets.iter().filter(|s| !s.is_empty()) {
        clean = clean.replace(secret, "[redacted]");
    }
    let mut redact_next = false;
    let clean = clean
        .split_whitespace()
        .map(|word| {
            let redact = redact_next;
            redact_next = word.eq_ignore_ascii_case("bearer");
            if redact || word.contains("sk-") || word.starts_with("eyJ") {
                "[redacted]"
            } else {
                word
            }
        })
        .collect::<Vec<_>>()
        .join(" ");
    bounded(&clean, MAX_MESSAGE)
}

/// Personal logs never disclose channel credentials, routing attempts or account IDs.
pub fn public(value: &Value) -> Value {
    let mut result = json!({});
    for key in [
        "error_phase",
        "error_message",
        "response_model",
        "reasoning_effort",
        "stream_end_reason",
        REQUEST_FAILED,
        "media",
    ] {
        if let Some(value) = value.get(key) {
            result[key] = value.clone();
        }
    }
    result
}

#[derive(Default)]
enum StreamErrorField {
    #[default]
    Other,
    ObjectOrString,
}

impl<'de> serde::Deserialize<'de> for StreamErrorField {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        use serde::de::{IgnoredAny, MapAccess, SeqAccess, Visitor};
        struct FieldVisitor;
        impl<'de> Visitor<'de> for FieldVisitor {
            type Value = StreamErrorField;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("any JSON value")
            }
            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(StreamErrorField::ObjectOrString)
            }
            fn visit_string<E>(self, _: String) -> Result<Self::Value, E> {
                Ok(StreamErrorField::ObjectOrString)
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(StreamErrorField::ObjectOrString)
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(StreamErrorField::Other)
            }
            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(StreamErrorField::Other)
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(StreamErrorField::Other)
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(StreamErrorField::Other)
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(StreamErrorField::Other)
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(StreamErrorField::Other)
            }
            fn visit_none<E>(self) -> Result<Self::Value, E> {
                Ok(StreamErrorField::Other)
            }
        }
        deserializer.deserialize_any(FieldVisitor)
    }
}

#[derive(serde::Deserialize)]
struct StreamErrorProbe<'a> {
    #[serde(
        default,
        borrow,
        rename = "type",
        deserialize_with = "okapi_kernel::json_probe::opt_str"
    )]
    kind: Option<std::borrow::Cow<'a, str>>,
    #[serde(default)]
    error: StreamErrorField,
}

/// 零 DOM 探测流式 chunk 是否为顶层失败事件（`type` 命中错误/失败/未完成，或顶层 `error` 为对象/字符串）。
fn is_stream_failure_event(raw: &str) -> bool {
    let Ok(probe) = serde_json::from_str::<StreamErrorProbe>(raw) else {
        return false;
    };
    matches!(
        probe.kind.as_deref(),
        Some("error" | "response.failed" | "response.incomplete")
    ) || matches!(probe.error, StreamErrorField::ObjectOrString)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn error_summary_redacts_secrets_and_excludes_echoed_request() {
        let error = UpstreamError::Status { status: 429, body: bytes::Bytes::from_static(
            br#"{"error":{"message":"Quota exhausted for Bearer unknown-token sk-secret"},"request":{"messages":["private prompt"]}}"#), retry_after_secs: None };
        let (phase, summary) = error_details(&error, &["sk-secret".into()]);
        assert_eq!(phase, "upstream");
        assert_eq!(summary, "Quota exhausted for Bearer [redacted] [redacted]");
        assert!(!summary.contains("private prompt"));
        assert_eq!(
            sanitize(&"中".repeat(2000), &[]).chars().count(),
            MAX_MESSAGE
        );
    }
    #[test]
    fn personal_projection_never_exposes_routing_or_credentials() {
        let projected = public(
            &json!({"error_message":"quota", "error_phase":"upstream", "attempts":[{"channel_key_id":12}], "session_id":"secret", "user_agent":"sdk"}),
        );
        assert_eq!(
            projected,
            json!({"error_message":"quota", "error_phase":"upstream"})
        );
    }

    #[test]
    fn headers_redact_both_credentials_and_media_excludes_prompt() {
        let mut headers = HeaderMap::new();
        headers.insert("authorization", "Bearer secret-one".parse().unwrap());
        headers.insert("x-api-key", "secret-two".parse().unwrap());
        headers.insert("user-agent", "sdk secret-one".parse().unwrap());
        headers.insert("session_id", "secret-two".parse().unwrap());
        let trace = Trace::new(&headers);
        trace.media(
            br#"{"size":"1024x1024","quality":"high","n":2,"prompt":"private prompt"}"#,
            false,
        );
        let snapshot = trace.snapshot();
        assert_eq!(snapshot["user_agent"], "sdk [redacted]");
        assert_eq!(snapshot["session_id"], "[redacted]");
        assert_eq!(
            snapshot["media"],
            json!({"image_size":"1024x1024", "image_quality":"high", "requested_images":2})
        );
        assert!(!snapshot.to_string().contains("private prompt"));
    }

    #[test]
    fn a_failure_after_the_response_headers_is_timed_to_the_failure() {
        use std::time::Duration;
        let trace = Trace::new(&HeaderMap::new());
        {
            // 响应头在 0.8 秒时到，失败在 8 秒时才发现（两个起点模拟时间的流逝）
            let mut data = trace.0.lock().unwrap();
            data.fields["attempts"] = json!([{"channel_key_id": 8}]);
            data.attempt_origin = Instant::now().checked_sub(Duration::from_secs(8));
            data.attempt_started = Instant::now().checked_sub(Duration::from_millis(800));
            data.attempt_recorded = true;
        }
        trace.finish(Some(200), None);
        let snapshot = trace.snapshot();
        let at_headers = snapshot["attempts"][0]["duration_ms"].as_u64().unwrap();
        assert!((800..2_000).contains(&at_headers), "{at_headers}");
        assert_eq!(snapshot["attempts"][0]["outcome"], "success");
        // 首字前才发现是空流：整次尝试从开始算，诊断要如实写
        trace.failure(&UpstreamError::Stream("empty_completion".into()));
        let snapshot = trace.snapshot();
        let at_failure = snapshot["attempts"][0]["duration_ms"].as_u64().unwrap();
        assert!(at_failure >= 8_000, "{at_failure}");
        assert_eq!(snapshot["attempts"][0]["outcome"], "failure");
        assert_eq!(snapshot["error_message"], "empty_completion");
    }

    /// 上游限额头挂在当前这次尝试上；没有进行中的尝试就丢弃，不写到别处。
    #[test]
    fn attempt_notes_attach_to_the_latest_attempt_only() {
        let trace = Trace::new(&HeaderMap::new());
        trace.attempt_note("rate_limit", json!({"claim": "lost"}));
        assert_eq!(trace.snapshot()["attempts"], json!([]));
        {
            let mut data = trace.0.lock().unwrap();
            data.fields["attempts"] = json!([{"channel_key_id": 8}, {"channel_key_id": 9}]);
            data.attempt_recorded = true;
        }
        trace.attempt_note("rate_limit", json!({"claim": "five_hour"}));
        let snapshot = trace.snapshot();
        assert!(snapshot["attempts"][0].get("rate_limit").is_none());
        assert_eq!(snapshot["attempts"][1]["rate_limit"]["claim"], "five_hour");
        // 个人日志的投影不暴露它
        assert!(public(&snapshot).get("attempts").is_none());
    }

    #[test]
    fn stream_failure_is_retained_without_overwriting_a_truncated_attempt() {
        let trace = Trace::new(&HeaderMap::new());
        trace.set("attempts", json!([{"outcome":"success", "status":200}]));
        // A new attempt beyond the storage limit is deliberately not recorded.
        trace.stream_event(
            r#"{"type":"response.failed","response":{"error":{"message":"quota exceeded"}}}"#,
        );
        let snapshot = trace.snapshot();
        assert_eq!(snapshot["request_failed"], true);
        assert_eq!(snapshot["error_message"], "quota exceeded");
        assert_eq!(snapshot["attempts"][0]["status"], 200);
        assert_eq!(snapshot["attempts"][0]["outcome"], "success");
    }

    #[test]
    fn incomplete_at_the_output_cap_is_not_an_upstream_failure() {
        let trace = Trace::new(&HeaderMap::new());
        trace.stream_event(
            r#"{"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}"#,
        );
        assert!(trace.snapshot()["request_failed"].is_null());
        trace.stream_event(
            r#"{"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"upstream_gone"}}}"#,
        );
        assert_eq!(trace.snapshot()["request_failed"], true);
    }

    #[test]
    fn openai_stream_error_without_type_retains_upstream_message() {
        let trace = Trace::new(&HeaderMap::new());
        trace.stream_event(r#"{"error":null,"choices":[]}"#);
        assert!(trace.snapshot()["request_failed"].is_null());
        trace.stream_event(
            r#"{"error":{"type":"invalid_request_error","message":"stream quota exceeded"},"request":{"messages":["private prompt"]}}"#,
        );
        let snapshot = trace.snapshot();
        assert_eq!(snapshot["request_failed"], true);
        assert_eq!(snapshot["error_message"], "stream quota exceeded");
        assert_eq!(snapshot["error_phase"], "upstream");
        assert_eq!(snapshot["stream_end_reason"], "upstream_error");
        assert!(!snapshot.to_string().contains("private prompt"));
    }

    #[test]
    fn stream_event_fast_path_ignores_text_mentioning_error_and_handles_unicode_escapes() {
        let trace = Trace::new(&HeaderMap::new());
        // 正常正文增量哪怕包含 "error" 字样也不得误判为上游失败。
        trace.stream_event(r#"{"choices":[{"delta":{"content":"no error happened here"}}]}"#);
        assert!(trace.snapshot()["request_failed"].is_null());
        // 顶层 type 非字符串而 error 为字符串时仍应识别。
        trace.stream_event(r#"{"type":123,"error":"upstream boom"}"#);
        assert_eq!(trace.snapshot()["request_failed"], true);

        // RFC 8259 \uXXXX 逃逸的键名仍走探针且正确识别。
        let escaped = Trace::new(&HeaderMap::new());
        escaped.stream_event(r#"{"\u0065rror":{"message":"escaped failure"}}"#);
        assert_eq!(escaped.snapshot()["request_failed"], true);
        assert_eq!(escaped.snapshot()["error_message"], "escaped failure");
    }
}
