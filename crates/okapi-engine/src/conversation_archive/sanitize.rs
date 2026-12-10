//! 请求/响应体清洗与安全截断：纯函数，零 Tokio / PG / ClickHouse 依赖。

use serde_json::Value;
use std::io;

const BASE64_SNIFF_MIN_BYTES: usize = 256;

/// 单次请求的存档上下文：仅在 `settings.conversation_archive.enabled == true` 时构造，
/// 关闭时 `RequestBilling.archive` 为 `None`，对热路径零分配。
#[derive(Debug, Clone)]
pub struct ArchiveCapture {
    pub request_body: String,
    pub request_truncated: bool,
    pub max_body_bytes: usize,
}

/// 剥离内联 Base64 媒体数据并按字节上限截断，生成可安全落盘的请求快照。
#[must_use]
pub fn prepare_request(raw_body: &[u8], max_body_bytes: usize) -> ArchiveCapture {
    let (request_body, request_truncated) = sanitize_and_truncate_json(raw_body, max_body_bytes);
    ArchiveCapture {
        request_body,
        request_truncated,
        max_body_bytes,
    }
}

/// 复用调用方已解析好的请求 `Value` 生成存档快照：
/// 不含内联 Base64 时零克隆直接限长序列化；含内联 Base64 时仅克隆一次并原地剥离。
#[must_use]
pub fn prepare_request_value(parsed: &Value, max_body_bytes: usize) -> ArchiveCapture {
    let (request_body, request_truncated) = sanitize_and_truncate_value(parsed, max_body_bytes);
    ArchiveCapture {
        request_body,
        request_truncated,
        max_body_bytes,
    }
}

/// 按 UTF-8 字符边界截断到 `max_bytes` 以内。
#[must_use]
pub fn truncate_utf8(input: &str, max_bytes: usize) -> (String, bool) {
    if input.len() <= max_bytes {
        return (input.to_owned(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    (input[..end].to_owned(), true)
}

pub(super) fn push_capped(
    target: &mut String,
    chunk: &str,
    max_bytes: usize,
    truncated: &mut bool,
) {
    if chunk.is_empty() {
        return;
    }
    if target.len() >= max_bytes {
        *truncated = true;
        return;
    }
    let remaining = max_bytes - target.len();
    if chunk.len() <= remaining {
        target.push_str(chunk);
    } else {
        let mut end = remaining;
        while end > 0 && !chunk.is_char_boundary(end) {
            end -= 1;
        }
        target.push_str(&chunk[..end]);
        *truncated = true;
    }
}

fn base64_placeholder(mime: &str, b64_len: usize) -> String {
    let approx_kb = b64_len.saturating_mul(3) / 4 / 1024;
    if approx_kb > 0 {
        format!("[base64 {mime} omitted, ~{approx_kb} KB]")
    } else {
        format!("[base64 {mime} omitted, {b64_len} B]")
    }
}

fn redact_data_uri(s: &str) -> Option<String> {
    if s.len() < BASE64_SNIFF_MIN_BYTES || !s.starts_with("data:") {
        return None;
    }
    let (header, data) = s.split_once(";base64,")?;
    let mime = header.strip_prefix("data:").unwrap_or("binary");
    Some(base64_placeholder(mime, data.len()))
}

/// 递归剥离 OpenAI / Anthropic / Gemini / Audio 等常见内联 Base64 媒体字段。
pub fn sanitize_json_value(value: &mut Value) {
    match value {
        Value::String(s) => {
            if let Some(placeholder) = redact_data_uri(s) {
                *s = placeholder;
            }
        }
        Value::Array(items) => {
            for item in items {
                sanitize_json_value(item);
            }
        }
        Value::Object(map) => {
            let has_large_data = map
                .get("data")
                .and_then(Value::as_str)
                .is_some_and(|d| d.len() >= BASE64_SNIFF_MIN_BYTES);
            if has_large_data
                && let Some(mime) = detect_inline_media_mime(map)
                && let Some(Value::String(data)) = map.get_mut("data")
            {
                *data = base64_placeholder(&mime, data.len());
            }
            for (_, v) in map.iter_mut() {
                sanitize_json_value(v);
            }
        }
        _ => {}
    }
}

fn has_inline_media_data(map: &serde_json::Map<String, Value>) -> bool {
    let Some(Value::String(data)) = map.get("data") else {
        return false;
    };
    if data.len() < BASE64_SNIFF_MIN_BYTES {
        return false;
    }
    map.get("type").and_then(Value::as_str) == Some("base64")
        || map
            .get("mimeType")
            .or_else(|| map.get("mime_type"))
            .and_then(Value::as_str)
            .is_some()
        || map.get("format").and_then(Value::as_str).is_some()
}

fn needs_sanitization(value: &Value) -> bool {
    match value {
        Value::String(s) => {
            s.len() >= BASE64_SNIFF_MIN_BYTES && s.starts_with("data:") && s.contains(";base64,")
        }
        Value::Array(items) => items.iter().any(needs_sanitization),
        Value::Object(map) => has_inline_media_data(map) || map.values().any(needs_sanitization),
        _ => false,
    }
}

fn detect_inline_media_mime(map: &serde_json::Map<String, Value>) -> Option<String> {
    if map.get("type").and_then(Value::as_str) == Some("base64") {
        let mime = map
            .get("media_type")
            .and_then(Value::as_str)
            .unwrap_or("media");
        return Some(mime.to_owned());
    }
    if let Some(mime) = map
        .get("mimeType")
        .or_else(|| map.get("mime_type"))
        .and_then(Value::as_str)
    {
        return Some(mime.to_owned());
    }
    if let Some(fmt) = map.get("format").and_then(Value::as_str)
        && map.contains_key("data")
    {
        return Some(format!("audio/{fmt}"));
    }
    None
}

/// 限长 JSON 写入器：写满 `limit` 后立即中止 `serde_json::to_writer`，避免大请求体先完整分配几 MB 字符串再切片。
struct CappedWriter {
    buf: Vec<u8>,
    limit: usize,
    truncated: bool,
}

impl CappedWriter {
    fn new(limit: usize) -> Self {
        Self {
            buf: Vec::with_capacity(limit.min(4096)),
            limit,
            truncated: false,
        }
    }

    fn into_utf8_string(mut self) -> (String, bool) {
        if let Err(err) = std::str::from_utf8(&self.buf) {
            self.buf.truncate(err.valid_up_to());
        }
        let text = String::from_utf8(self.buf).unwrap_or_default();
        (text, self.truncated)
    }
}

impl io::Write for CappedWriter {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if data.is_empty() {
            return Ok(0);
        }
        let remaining = self.limit.saturating_sub(self.buf.len());
        if remaining == 0 {
            self.truncated = true;
            return Err(io::Error::other("capped"));
        }
        if data.len() <= remaining {
            self.buf.extend_from_slice(data);
            Ok(data.len())
        } else {
            self.buf.extend_from_slice(&data[..remaining]);
            self.truncated = true;
            Err(io::Error::other("capped"))
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub(super) fn serialize_value_capped(value: &Value, max_bytes: usize) -> (String, bool) {
    let mut writer = CappedWriter::new(max_bytes);
    let _ = serde_json::to_writer(&mut writer, value);
    writer.into_utf8_string()
}

fn sanitize_and_truncate_value(parsed: &Value, max_bytes: usize) -> (String, bool) {
    if !needs_sanitization(parsed) {
        return serialize_value_capped(parsed, max_bytes);
    }
    let mut cloned = parsed.clone();
    sanitize_json_value(&mut cloned);
    serialize_value_capped(&cloned, max_bytes)
}

/// 解析 JSON 并剥离 Base64 后安全截断；非 JSON 原样按 UTF-8 截断。
#[must_use]
pub fn sanitize_and_truncate_json(raw: &[u8], max_bytes: usize) -> (String, bool) {
    if let Ok(mut parsed) = serde_json::from_slice::<Value>(raw) {
        sanitize_json_value(&mut parsed);
        return serialize_value_capped(&parsed, max_bytes);
    }
    let lossy = String::from_utf8_lossy(raw);
    truncate_utf8(&lossy, max_bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn strips_base64_media_and_truncates_utf8_safely() {
        let big_b64 = "A".repeat(4096);
        let req = json!({
            "model": "gpt-5",
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "描述这张图"},
                        {"type": "image_url", "image_url": {"url": format!("data:image/png;base64,{big_b64}")}}
                    ]
                }
            ]
        });
        let cap = prepare_request(&serde_json::to_vec(&req).unwrap(), 1024);
        assert!(!cap.request_truncated);
        assert!(cap.request_body.contains("[base64 image/png omitted"));
        assert!(!cap.request_body.contains(&big_b64));

        let (trunc, flag) = truncate_utf8("你好世界abc", 7);
        assert!(flag);
        assert_eq!(trunc, "你好");
    }

    #[test]
    fn prepare_request_value_matches_bytes_path_and_truncates_utf8_boundaries() {
        let plain = json!({
            "model": "gpt-5",
            "messages": [{"role": "user", "content": "你好世界hello"}]
        });
        let raw_plain = serde_json::to_vec(&plain).unwrap();
        for cap_bytes in [0usize, 5, 16, 40, raw_plain.len(), 1024] {
            let from_bytes = prepare_request(&raw_plain, cap_bytes);
            let from_value = prepare_request_value(&plain, cap_bytes);
            assert_eq!(from_value.request_body, from_bytes.request_body);
            assert_eq!(from_value.request_truncated, from_bytes.request_truncated);
            assert!(from_value.request_body.len() <= cap_bytes);
        }

        let big_b64 = "B".repeat(2048);
        let with_media = json!({
            "model": "claude-sonnet",
            "messages": [{
                "role": "user",
                "content": [{
                    "type": "image",
                    "source": {"type": "base64", "media_type": "image/jpeg", "data": big_b64}
                }]
            }]
        });
        let raw_media = serde_json::to_vec(&with_media).unwrap();
        let from_bytes = prepare_request(&raw_media, 1024);
        let from_value = prepare_request_value(&with_media, 1024);
        assert_eq!(from_value.request_body, from_bytes.request_body);
        assert!(
            from_value
                .request_body
                .contains("[base64 image/jpeg omitted")
        );
        assert!(!from_value.request_body.contains(&big_b64));
    }
}
