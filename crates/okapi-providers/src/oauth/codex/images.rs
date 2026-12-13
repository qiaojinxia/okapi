//! 订阅号画图 / 改图：照 Codex CLI 自己的画图工具（openai/codex `codex-rs/ext/image-generation`，
//! 2026-12 起稳定版默认开启）的做法，直接 POST `{base}/images/generations` 与 `{base}/images/edits`。
//! ChatGPT 登录时 base 就是对话用的 `https://chatgpt.com/backend-api/codex`，凭证与账号头也是同一套。
//!
//! 请求体只留官方客户端会发的字段（`prompt` / `model` / `background` / `quality` / `size` / `n`，
//! 改图另有 `images`），别的官方 API 参数（`response_format`、`user`、`moderation`、`style`、
//! `output_format` …）不转：上游的画图接口只认 Codex 那一套，多带了未知字段反而可能被拒。
//! 改图只收内联图（`{"image_url": "data:…"}`）——上游文件 id 归属无从核对（与 OpenAI 渠道的规矩一致）。
//!
//! 画图有自己的额度（用量接口里 `limit_id` 为 `image_gen` / `imagegen_premium` 的那几项），
//! 用尽时回 429 `usage_limit_reached`，恢复时间在正文里（`UpstreamError::retry_after_secs` 认得）。

use crate::egress_meter::MeteredSend as _;
use crate::error::{UpstreamError, classify};
use crate::http::{HttpPool, Outbound};
use crate::openai::{EmbeddingsResponse, MAX_IMAGE_RESPONSE_BYTES, response_bytes, status_error};
use bytes::Bytes;
use serde_json::{Map, Value};
use std::time::Duration;

/// 出图比普通非流式请求慢得多（Codex 的工具说明里写「需要几分钟」），超时放宽到 5 分钟。
const IMAGE_TIMEOUT: Duration = Duration::from_mins(5);

/// Codex 给画图请求带的轮次头；网关用本次请求号充当（每次请求一个，与真机「每轮一个」同形）。
const TURN_HEADER: &str = "x-codex-image-turn-id";

const QUALITY: [&str; 4] = ["low", "medium", "high", "auto"];
const BACKGROUND: [&str; 3] = ["transparent", "opaque", "auto"];

/// 客户端请求里订阅号画图接不了的部分（有就不该把这次请求派给订阅号）：返回出问题的参数名。
/// - `mask`：上游画图接口没有遮罩参数，丢掉会变成整张重画；
/// - `stream` / `partial_images`：官方客户端不流式取图，上游是否支持无从确认；
/// - `images[].file_id`：在入口校验里已经拒了，这里不再管。
#[must_use]
pub fn unsupported_param(body: &Value) -> Option<&'static str> {
    if body.get("mask").is_some_and(|mask| !mask.is_null()) {
        return Some("mask");
    }
    if body.get("stream").and_then(Value::as_bool) == Some(true) {
        return Some("stream");
    }
    None
}

/// 把 OpenAI 形状的画图 / 改图请求体收成 Codex 画图接口认的形状。
///
/// # Errors
/// 正文不是 JSON 对象，或改图没带任何内联图。
pub fn image_body(body: &[u8], edit: bool) -> Result<Bytes, UpstreamError> {
    let value: Value =
        serde_json::from_slice(body).map_err(|e| UpstreamError::Build(e.to_string()))?;
    let source = value
        .as_object()
        .ok_or_else(|| UpstreamError::Build("image request is not a JSON object".into()))?;
    let mut out = Map::new();
    for key in ["prompt", "model", "size"] {
        if let Some(text) = source.get(key).and_then(Value::as_str) {
            out.insert(key.into(), Value::String(text.to_owned()));
        }
    }
    // 取值不在上游那几档里的（DALL·E 的 standard / hd、vivid / natural）丢掉，由上游按缺省出图
    let pick = |key: &str, allowed: &[&str], out: &mut Map<String, Value>| {
        if let Some(text) = source
            .get(key)
            .and_then(Value::as_str)
            .filter(|text| allowed.contains(text))
        {
            out.insert(key.into(), Value::String(text.to_owned()));
        }
    };
    pick("quality", &QUALITY, &mut out);
    pick("background", &BACKGROUND, &mut out);
    // 官方客户端不带 n（一次一张）；客户端要多张时照转，上游少给按实际张数计费
    if let Some(n) = source.get("n").and_then(Value::as_u64).filter(|n| *n > 1) {
        out.insert("n".into(), n.into());
    }
    if edit {
        let images: Vec<Value> = source
            .get("images")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|image| image.get("image_url").and_then(Value::as_str))
            .map(|url| serde_json::json!({ "image_url": url }))
            .collect();
        if images.is_empty() {
            return Err(UpstreamError::Build(
                "image edit carries no inline image".into(),
            ));
        }
        out.insert("images".into(), Value::Array(images));
    }
    serde_json::to_vec(&Value::Object(out))
        .map(Bytes::from)
        .map_err(|e| UpstreamError::Build(e.to_string()))
}

/// 一次画图 / 改图请求的上游参数。
pub struct ImageCall<'a> {
    pub api_base: &'a str,
    /// `/images/generations` 或 `/images/edits`。
    pub path: &'a str,
    pub access_token: &'a str,
    pub account_id: Option<&'a str>,
    /// 网关的请求号，充当 Codex 的画图轮次 id。
    pub turn_id: &'a str,
    /// 已经过 [`image_body`] 整形的请求体。
    pub body: Bytes,
}

/// 用订阅 access token 发一次画图 / 改图。成功回 Images API 形状的 JSON（`data[].b64_json`）。
///
/// # Errors
/// 连接 / 超时 / 非 2xx（429 用尽时 `retry_after_secs` 取正文里的恢复时间）。
pub async fn images(
    http: &HttpPool,
    call: ImageCall<'_>,
    outbound: &Outbound,
) -> Result<EmbeddingsResponse, UpstreamError> {
    let url = format!("{}{}", call.api_base.trim_end_matches('/'), call.path);
    let bearer = format!("Bearer {}", call.access_token);
    let agent = super::user_agent();
    let mut headers: Vec<(&str, &str)> = vec![
        ("authorization", bearer.as_str()),
        ("accept", "application/json"),
        (TURN_HEADER, call.turn_id),
    ];
    super::push_identity(&mut headers, outbound, &agent);
    if let Some(id) = call.account_id {
        headers.push(("chatgpt-account-id", id));
    }
    let mut req = http
        .probe(outbound, reqwest::Method::POST, url)?
        .timeout(IMAGE_TIMEOUT)
        .header(reqwest::header::CONTENT_TYPE, "application/json");
    for (name, value) in headers {
        req = req.header(name, value);
    }
    let resp = req
        .body(call.body)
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
        return Err(status_error(resp).await);
    }
    let body = response_bytes(resp, Some(MAX_IMAGE_RESPONSE_BYTES)).await?;
    Ok(EmbeddingsResponse {
        status,
        upstream_request_id,
        body,
        usage: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn shaped(body: &Value, edit: bool) -> Value {
        serde_json::from_slice(&image_body(body.to_string().as_bytes(), edit).unwrap()).unwrap()
    }

    /// 只留官方客户端会发的字段；取值不在上游档位里的丢掉；n=1 不带。
    #[test]
    fn generation_keeps_only_the_codex_fields() {
        let body = json!({
            "model": "gpt-image-2", "prompt": "a red fox", "n": 1, "size": "1024x1536",
            "quality": "high", "background": "transparent", "response_format": "url",
            "user": "u-1", "moderation": "low", "output_format": "webp", "style": "vivid"
        });
        assert_eq!(
            shaped(&body, false),
            json!({"model": "gpt-image-2", "prompt": "a red fox", "size": "1024x1536",
                   "quality": "high", "background": "transparent"})
        );
        let dalle = json!({"model": "gpt-image-2", "prompt": "p", "quality": "hd", "n": 3});
        assert_eq!(
            shaped(&dalle, false),
            json!({"model": "gpt-image-2", "prompt": "p", "n": 3})
        );
    }

    /// 改图只带内联图；一张都没有就不发。
    #[test]
    fn edit_carries_inline_images_only() {
        let body = json!({
            "model": "gpt-image-2", "prompt": "make it blue", "input_fidelity": "high",
            "images": [{"image_url": "data:image/png;base64,AAAA"}, {"file_id": "file-1"}]
        });
        assert_eq!(
            shaped(&body, true),
            json!({"model": "gpt-image-2", "prompt": "make it blue",
                   "images": [{"image_url": "data:image/png;base64,AAAA"}]})
        );
        let none = json!({"model": "gpt-image-2", "prompt": "p", "images": [{"file_id": "f"}]});
        assert!(image_body(none.to_string().as_bytes(), true).is_err());
    }

    #[test]
    fn masks_and_streams_stay_off_subscription_accounts() {
        assert_eq!(
            unsupported_param(&json!({"mask": {"image_url": "data:x"}})),
            Some("mask")
        );
        assert_eq!(unsupported_param(&json!({"stream": true})), Some("stream"));
        assert_eq!(
            unsupported_param(&json!({"stream": false, "mask": null})),
            None
        );
    }
}
