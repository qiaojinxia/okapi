//! Validate requested cardinality before estimating charges or forwarding.
use super::AppError;
use super::AppState;
use axum::extract::{FromRequest, Request};
use axum::http::{HeaderMap, header};
use base64::Engine as _;
use bytes::Bytes;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

pub(super) struct Input {
    pub model: String,
    pub units: u32,
    pub stream: bool,
    partial_images: u32,
    body: Payload,
}

enum Payload {
    Json(Bytes),
    Multipart(Vec<Part>),
}

#[derive(Serialize, Deserialize)]
struct Stored {
    version: u8,
    payload: StoredPayload,
}

#[derive(Serialize, Deserialize)]
enum StoredPayload {
    Json(String),
    Multipart(Vec<(String, Option<String>, Option<String>, String)>),
}

impl Input {
    /// Admission estimate only: a byte bound for text and a per-reference image allowance.
    /// Actual billing always uses upstream usage; URLs/base64 are never counted as text tokens.
    pub fn estimate(
        &self,
        output_per_image: Option<u32>,
    ) -> Result<okapi_domain::TokenUsage, AppError> {
        let (text_bytes, images, size) = match &self.body {
            Payload::Json(bytes) => {
                let probe: Probe =
                    serde_json::from_slice(bytes).map_err(|_| AppError::bad_request())?;
                (
                    probe.prompt.len(),
                    probe
                        .images
                        .as_ref()
                        .and_then(Value::as_array)
                        .map_or(0, Vec::len)
                        .saturating_add(usize::from(probe.mask.is_some())),
                    probe.size,
                )
            }
            Payload::Multipart(parts) => (
                parts
                    .iter()
                    .filter(|(name, _, _, _)| name == "prompt")
                    .map(|(_, _, _, bytes)| bytes.len())
                    .sum(),
                parts
                    .iter()
                    .filter(|(name, _, _, _)| matches!(name.as_str(), "image" | "image[]" | "mask"))
                    .count(),
                parts
                    .iter()
                    .find(|(name, _, _, _)| name == "size")
                    .map(|(_, _, _, bytes)| String::from_utf8_lossy(bytes).into_owned()),
            ),
        };
        let output_per_image =
            output_per_image.unwrap_or_else(|| output_allowance(size.as_deref()));
        let invalid = || AppError::bad_request().with_param("image_token_estimate");
        let image_tokens = u32::try_from(images)
            .ok()
            .and_then(|v| v.checked_mul(8192))
            .ok_or_else(invalid)?;
        let prompt_tokens = u32::try_from(text_bytes)
            .ok()
            .and_then(|v| v.checked_add(image_tokens))
            .ok_or_else(invalid)?;
        let completion_tokens = output_per_image
            .checked_add(self.partial_images * 100)
            .and_then(|value| value.checked_mul(self.units))
            .ok_or_else(invalid)?;
        Ok(okapi_domain::TokenUsage {
            prompt_tokens,
            image_prompt_tokens: image_tokens,
            image_completion_tokens: completion_tokens,
            completion_tokens,
            ..okapi_domain::TokenUsage::default()
        })
    }

    pub fn encode(&self) -> Result<Vec<u8>, AppError> {
        let encode = |bytes: &Bytes| base64::prelude::BASE64_STANDARD.encode(bytes);
        let payload = match &self.body {
            Payload::Json(bytes) => StoredPayload::Json(encode(bytes)),
            Payload::Multipart(parts) => StoredPayload::Multipart(
                parts
                    .iter()
                    .map(|(name, file, mime, bytes)| {
                        (name.clone(), file.clone(), mime.clone(), encode(bytes))
                    })
                    .collect(),
            ),
        };
        serde_json::to_vec(&Stored {
            version: 1,
            payload,
        })
        .map_err(|_| AppError::internal())
    }

    pub fn decode(bytes: &[u8], edit: bool) -> Result<Self, AppError> {
        let stored: Stored = serde_json::from_slice(bytes).map_err(|_| AppError::internal())?;
        if stored.version != 1 {
            return Err(AppError::internal());
        }
        let decode = |text: &str| {
            base64::prelude::BASE64_STANDARD
                .decode(text)
                .map(Bytes::from)
                .map_err(|_| AppError::internal())
        };
        match stored.payload {
            StoredPayload::Json(text) => {
                let bytes = decode(&text)?;
                if bytes.len() > 32 * 1024 * 1024 {
                    return Err(AppError::internal());
                }
                let (model, units, stream, partial_images, body) = json(&bytes, edit)?;
                Ok(Self {
                    model,
                    units,
                    stream,
                    partial_images,
                    body: Payload::Json(body),
                })
            }
            StoredPayload::Multipart(parts) if edit => {
                let parts: Vec<_> = parts
                    .into_iter()
                    .map(|(name, file, mime, text)| Ok((name, file, mime, decode(&text)?)))
                    .collect::<Result<_, AppError>>()?;
                if parts
                    .iter()
                    .map(|(_, _, _, bytes)| bytes.len())
                    .sum::<usize>()
                    > 32 * 1024 * 1024
                {
                    return Err(AppError::internal());
                }
                let (model, units, stream, partial_images, parts) = multipart(parts)?;
                Ok(Self {
                    model,
                    units,
                    stream,
                    partial_images,
                    body: Payload::Multipart(parts),
                })
            }
            StoredPayload::Multipart(_) => Err(AppError::internal()),
        }
    }

    pub async fn forward(
        &self,
        state: &AppState,
        candidate: &okapi_store::ChannelCandidate,
        model: &str,
        endpoint: &str,
        request_id: uuid::Uuid,
    ) -> Result<okapi_providers::openai::EmbeddingsResponse, okapi_providers::UpstreamError> {
        let path = endpoint.strip_prefix("/v1").unwrap_or(endpoint);
        if is_subscription(candidate) {
            let body = okapi_providers::oauth::codex::images::image_body(
                &self.subscription_json(model)?,
                path == "/images/edits",
            )?;
            return state
                .codex_images(candidate, model, path, body, request_id)
                .await;
        }
        match &self.body {
            Payload::Json(body) => {
                let body = okapi_providers::rewrite_model(body, &self.model, model)?;
                state.openai_json(candidate, model, path, body).await
            }
            Payload::Multipart(parts) => {
                let mut parts = parts.clone();
                for (name, _, _, data) in &mut parts {
                    if name == "model" {
                        *data = Bytes::copy_from_slice(model.as_bytes());
                    }
                }
                state
                    .openai_audio_multipart(candidate, model, path, parts)
                    .await
            }
        }
    }

    /// 这次请求里 ChatGPT 订阅号画不了的参数（遮罩、流式取图）：有就别把它派给订阅号。
    pub fn subscription_unsupported(&self) -> Option<&'static str> {
        if self.stream {
            return Some("stream");
        }
        match &self.body {
            Payload::Json(bytes) => serde_json::from_slice::<Value>(bytes)
                .ok()
                .and_then(|value| okapi_providers::oauth::codex::images::unsupported_param(&value)),
            Payload::Multipart(parts) => parts
                .iter()
                .any(|(name, _, _, _)| name == "mask")
                .then_some("mask"),
        }
    }

    /// 订阅号画图接口只收 JSON：multipart 改图把上传的图转成内联 data URL（与 JSON 改图的
    /// `images[].image_url` 同形），文本字段照搬；模型名换成上游名。
    fn subscription_json(&self, model: &str) -> Result<Bytes, okapi_providers::UpstreamError> {
        let build = |e: serde_json::Error| okapi_providers::UpstreamError::Build(e.to_string());
        match &self.body {
            Payload::Json(body) => okapi_providers::rewrite_model(body, &self.model, model),
            Payload::Multipart(parts) => {
                let mut out = serde_json::Map::new();
                let mut images = Vec::new();
                for (name, _, content_type, data) in parts {
                    if matches!(name.as_str(), "image" | "image[]") {
                        let mime = content_type
                            .as_deref()
                            .filter(|mime| mime.starts_with("image/"))
                            .unwrap_or("image/png");
                        let encoded = base64::prelude::BASE64_STANDARD.encode(data);
                        images.push(serde_json::json!({
                            "image_url": format!("data:{mime};base64,{encoded}")
                        }));
                    } else if let Ok(text) = std::str::from_utf8(data) {
                        let value = match name.as_str() {
                            "model" => Value::String(model.to_owned()),
                            "n" => text.parse::<u64>().map_or(Value::Null, Value::from),
                            _ => Value::String(text.to_owned()),
                        };
                        out.insert(name.clone(), value);
                    }
                }
                out.insert("images".into(), Value::Array(images));
                serde_json::to_vec(&Value::Object(out))
                    .map(Bytes::from)
                    .map_err(build)
            }
        }
    }

    pub fn require_nonstream(&self) -> Result<(), AppError> {
        if self.stream {
            return Err(AppError::bad_request().with_param("image_task_streaming_unsupported"));
        }
        Ok(())
    }

    /// 提取图片生成 / 编辑请求里的文本提示词（JSON `prompt` 或 multipart `prompt` 字段）。
    #[must_use]
    pub fn prompt_text(&self) -> String {
        match &self.body {
            Payload::Json(bytes) => serde_json::from_slice::<Probe>(bytes)
                .map(|p| p.prompt)
                .unwrap_or_default(),
            Payload::Multipart(parts) => parts
                .iter()
                .filter(|(name, _, _, _)| name == "prompt")
                .map(|(_, _, _, bytes)| String::from_utf8_lossy(bytes).into_owned())
                .collect::<Vec<_>>()
                .join("\n"),
        }
    }

    pub async fn forward_stream(
        &self,
        state: &AppState,
        candidate: &okapi_store::ChannelCandidate,
        model: &str,
        endpoint: &str,
    ) -> Result<okapi_providers::image_stream::ImageResponse, okapi_providers::UpstreamError> {
        use okapi_providers::image_stream::ImageBody;
        let body = match &self.body {
            Payload::Json(body) => {
                ImageBody::Json(okapi_providers::rewrite_model(body, &self.model, model)?)
            }
            Payload::Multipart(parts) => {
                let mut parts = parts.clone();
                for (name, _, _, data) in &mut parts {
                    if name == "model" {
                        *data = Bytes::copy_from_slice(model.as_bytes());
                    }
                }
                ImageBody::Multipart(parts)
            }
        };
        state
            .openai_image_stream(
                candidate,
                model,
                endpoint.strip_prefix("/v1").unwrap_or(endpoint),
                body,
            )
            .await
    }
}

/// 候选是不是 ChatGPT 订阅号（画图走 Codex 后端自己的 Images 接口，见 `oauth::codex::images`）。
pub(super) fn is_subscription(candidate: &okapi_store::ChannelCandidate) -> bool {
    okapi_providers::registry::lookup(&candidate.provider)
        .is_some_and(|adapter| adapter.kind == okapi_providers::registry::AdapterKind::CodexOAuth)
}

fn is_multipart(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("multipart/form-data"))
}

async fn read_multipart(req: Request, state: &AppState) -> Result<Input, AppError> {
    const MAX_MULTIPART_PARTS: usize = 64;
    let mut form = axum::extract::Multipart::from_request(req, state)
        .await
        .map_err(|error| {
            AppError::new(error.status(), okapi_api::codes::BAD_REQUEST).with_param("multipart")
        })?;
    let mut parts = Vec::new();
    while let Some(field) = form
        .next_field()
        .await
        .map_err(|error| multipart_error(&error))?
    {
        if parts.len() >= MAX_MULTIPART_PARTS {
            return Err(AppError::bad_request().with_param("multipart"));
        }
        let name = field.name().unwrap_or_default().to_owned();
        let filename = field.file_name().map(str::to_owned);
        let content_type = field.content_type().map(str::to_owned);
        let bytes = field
            .bytes()
            .await
            .map_err(|error| multipart_error(&error))?;
        parts.push((name, filename, content_type, bytes));
    }
    let (model, units, stream, partial_images, parts) = multipart(parts)?;
    Ok(Input {
        model,
        units,
        stream,
        partial_images,
        body: Payload::Multipart(parts),
    })
}

pub(super) async fn read(req: Request, state: &AppState, edit: bool) -> Result<Input, AppError> {
    if edit && is_multipart(req.headers()) {
        read_multipart(req, state).await
    } else {
        let bytes = Bytes::from_request(req, state).await.map_err(|error| {
            AppError::new(error.status(), okapi_api::codes::BAD_REQUEST).with_param("body")
        })?;
        let (model, units, stream, partial_images, body) = json(&bytes, edit)?;
        Ok(Input {
            model,
            units,
            stream,
            partial_images,
            body: Payload::Json(body),
        })
    }
}

pub(super) async fn read_bytes(
    headers: &HeaderMap,
    bytes: Bytes,
    state: &AppState,
    edit: bool,
) -> Result<Input, AppError> {
    if edit && is_multipart(headers) {
        let mut req = Request::new(axum::body::Body::from(bytes));
        *req.headers_mut() = headers.clone();
        read_multipart(req, state).await
    } else {
        let (model, units, stream, partial_images, body) = json(&bytes, edit)?;
        Ok(Input {
            model,
            units,
            stream,
            partial_images,
            body: Payload::Json(body),
        })
    }
}

fn multipart_error(error: &axum::extract::multipart::MultipartError) -> AppError {
    AppError::new(error.status(), okapi_api::codes::BAD_REQUEST).with_param("multipart")
}

pub(super) type Part = (String, Option<String>, Option<String>, Bytes);

#[derive(Deserialize)]
struct Probe {
    model: String,
    prompt: String,
    n: Option<u32>,
    stream: Option<bool>,
    partial_images: Option<u32>,
    images: Option<Value>,
    mask: Option<Value>,
    size: Option<String>,
}

/// 尺寸认不出（`auto`、缺省、非 `WxH`）时的单张输出 token 兜底。
const OUTPUT_FLOOR: u32 = 8192;

/// 模型没配 max_output 时单张输出 token 的预扣上界。OpenAI 图像输出 token 与像素面积
/// 成正比（high 档 1024×1024 = 4160、1024×1536 = 6240），大尺寸会远超固定的 8192；
/// 按面积算并以 8192 托底。配了 max_output 以管理员声明为准。
fn output_allowance(size: Option<&str>) -> u32 {
    let tokens = size
        .and_then(|size| size.split_once('x'))
        .and_then(|(w, h)| Some((w.trim().parse::<u64>().ok()?, h.trim().parse::<u64>().ok()?)))
        .map_or(0, |(w, h)| {
            w.saturating_mul(h)
                .saturating_mul(4160)
                .div_ceil(1024 * 1024)
        });
    u32::try_from(tokens).unwrap_or(u32::MAX).max(OUTPUT_FLOOR)
}

fn units(value: Option<u32>) -> Result<u32, AppError> {
    let value = value.unwrap_or(1);
    if !(1..=10).contains(&value) {
        return Err(AppError::bad_request().with_param("n"));
    }
    Ok(value)
}

fn text<'a>(value: &'a [u8], param: &str) -> Result<&'a str, AppError> {
    std::str::from_utf8(value)
        .map(str::trim)
        .map_err(|_| AppError::bad_request().with_param(param))
}

fn require_text(value: &str, param: &str) -> Result<(), AppError> {
    if value.trim().is_empty() {
        return Err(AppError::bad_request().with_param(param));
    }
    Ok(())
}

fn partials(stream: bool, value: Option<u32>) -> Result<u32, AppError> {
    let value = value.unwrap_or(0);
    if value > 3 || (!stream && value != 0) {
        return Err(AppError::bad_request().with_param("partial_images"));
    }
    Ok(value)
}

fn reference(value: &Value) -> Result<(), AppError> {
    // Shared upstream files require a tenant ownership registry; never relay an arbitrary file ID.
    if value.get("file_id").is_some() {
        return Err(AppError::bad_request().with_param("image_file_id_requires_ownership"));
    }
    let url = value
        .get("image_url")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::bad_request().with_param("image_url"))?;
    if url.starts_with("data:image/") {
        return Ok(());
    }
    if reqwest::Url::parse(url)
        .is_ok_and(|u| matches!(u.scheme(), "http" | "https") && u.host_str().is_some())
    {
        return Ok(());
    }
    Err(AppError::bad_request().with_param("image_url"))
}

pub(super) fn json(body: &Bytes, edit: bool) -> Result<(String, u32, bool, u32, Bytes), AppError> {
    // Deserialize directly first: duplicate billing/identity fields must not use last-value-wins.
    let probe: Probe = serde_json::from_slice(body).map_err(|_| AppError::bad_request())?;
    require_text(&probe.model, "model")?;
    require_text(&probe.prompt, "prompt")?;
    let n = units(probe.n)?;
    let stream = probe.stream.unwrap_or(false);
    let partial_images = partials(stream, probe.partial_images)?;
    if edit {
        let images = probe
            .images
            .as_ref()
            .and_then(Value::as_array)
            .filter(|v| !v.is_empty())
            .ok_or_else(|| AppError::bad_request().with_param("images"))?;
        for image in images {
            reference(image)?;
        }
        if let Some(mask) = &probe.mask {
            reference(mask)?;
        }
    }
    let mut body: Value = serde_json::from_slice(body).map_err(|_| AppError::bad_request())?;
    body["n"] = n.into();
    Ok((
        probe.model,
        n,
        stream,
        partial_images,
        Bytes::from(body.to_string()),
    ))
}

pub(super) fn multipart(
    mut parts: Vec<Part>,
) -> Result<(String, u32, bool, u32, Vec<Part>), AppError> {
    let mut seen = HashSet::new();
    let mut model = None;
    let mut prompt = None;
    let mut count = None;
    let mut images = 0;
    let mut stream = false;
    let mut partial_images = None;
    for (name, _, _, data) in &mut parts {
        if matches!(name.as_str(), "image" | "image[]") {
            if data.is_empty() {
                return Err(AppError::bad_request().with_param("image"));
            }
            images += 1;
            continue;
        }
        if !seen.insert(name.clone()) {
            return Err(AppError::bad_request().with_param(name.clone()));
        }
        match name.as_str() {
            "model" => {
                model = Some(text(data, "model")?.to_owned());
            }
            "prompt" => {
                prompt = Some(text(data, "prompt")?.to_owned());
            }
            "n" => {
                let raw = text(data, "n")?;
                if raw.is_empty() || !raw.bytes().all(|c| c.is_ascii_digit()) {
                    return Err(AppError::bad_request().with_param("n"));
                }
                let n = units(Some(
                    raw.parse()
                        .map_err(|_| AppError::bad_request().with_param("n"))?,
                ))?;
                count = Some(n);
                *data = Bytes::from(n.to_string());
            }
            "stream" => {
                stream = match text(data, "stream")? {
                    "false" => false,
                    "true" => true,
                    _ => return Err(AppError::bad_request().with_param("stream")),
                };
                *data = Bytes::from_static(if stream { b"true" } else { b"false" });
            }
            "partial_images" => {
                let value = text(data, "partial_images")?;
                if value.is_empty() || !value.bytes().all(|c| c.is_ascii_digit()) {
                    return Err(AppError::bad_request().with_param("partial_images"));
                }
                let count = value
                    .parse::<u32>()
                    .map_err(|_| AppError::bad_request().with_param("partial_images"))?;
                partial_images = Some(count);
                *data = Bytes::from(count.to_string());
            }
            _ => {}
        }
    }
    let model = model.ok_or_else(|| AppError::bad_request().with_param("model"))?;
    require_text(&model, "model")?;
    require_text(prompt.as_deref().unwrap_or_default(), "prompt")?;
    if images == 0 {
        return Err(AppError::bad_request().with_param("image"));
    }
    let n = units(count)?;
    if count.is_none() {
        parts.push(("n".into(), None, None, Bytes::from_static(b"1")));
    }
    Ok((model, n, stream, partials(stream, partial_images)?, parts))
}

/// 零 DOM 流式校验图像响应体：跳过 10–30 MiB `b64_json` 内存分配，直接边扫边计数并校验每条
/// 至少携带非空 `url` 或 `b64_json`。
#[allow(clippy::too_many_lines)]
pub(super) fn returned_images(body: &Bytes, requested: u32) -> Result<u32, AppError> {
    use okapi_api::json_probe::BorrowedKey;
    use serde::de::{IgnoredAny, MapAccess, SeqAccess, Visitor};
    use std::fmt;

    struct NonBlankString(bool);
    impl<'de> Deserialize<'de> for NonBlankString {
        fn deserialize<D: serde::Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
            struct V;
            impl<'de> Visitor<'de> for V {
                type Value = NonBlankString;
                fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                    f.write_str("any json value")
                }
                fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                    Ok(NonBlankString(!v.trim().is_empty()))
                }
                fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                    Ok(NonBlankString(false))
                }
                fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                    Ok(NonBlankString(false))
                }
                fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                    Ok(NonBlankString(false))
                }
                fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                    Ok(NonBlankString(false))
                }
                fn visit_unit<E>(self) -> Result<Self::Value, E> {
                    Ok(NonBlankString(false))
                }
                fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                    while seq.next_element::<IgnoredAny>()?.is_some() {}
                    Ok(NonBlankString(false))
                }
                fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                    while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                    Ok(NonBlankString(false))
                }
            }
            de.deserialize_any(V)
        }
    }

    struct ImageItemValid(bool);
    impl<'de> Deserialize<'de> for ImageItemValid {
        fn deserialize<D: serde::Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
            struct V;
            impl<'de> Visitor<'de> for V {
                type Value = ImageItemValid;
                fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                    f.write_str("image item")
                }
                fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                    let mut url_ok = false;
                    let mut b64_ok = false;
                    while let Some(key) = map.next_key::<BorrowedKey<'de>>()? {
                        match key.0.as_ref() {
                            "url" => url_ok = map.next_value::<NonBlankString>()?.0,
                            "b64_json" => b64_ok = map.next_value::<NonBlankString>()?.0,
                            _ => {
                                let _ = map.next_value::<IgnoredAny>()?;
                            }
                        }
                    }
                    Ok(ImageItemValid(url_ok || b64_ok))
                }
                fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                    Ok(ImageItemValid(false))
                }
                fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                    Ok(ImageItemValid(false))
                }
                fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                    Ok(ImageItemValid(false))
                }
                fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                    Ok(ImageItemValid(false))
                }
                fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                    Ok(ImageItemValid(false))
                }
                fn visit_unit<E>(self) -> Result<Self::Value, E> {
                    Ok(ImageItemValid(false))
                }
                fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                    while seq.next_element::<IgnoredAny>()?.is_some() {}
                    Ok(ImageItemValid(false))
                }
            }
            de.deserialize_any(V)
        }
    }

    struct DataArray(Option<(u32, bool)>);
    impl<'de> Deserialize<'de> for DataArray {
        fn deserialize<D: serde::Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
            struct V;
            impl<'de> Visitor<'de> for V {
                type Value = DataArray;
                fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                    f.write_str("data array")
                }
                fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                    let mut count = 0u32;
                    let mut all_valid = true;
                    while let Some(item) = seq.next_element::<ImageItemValid>()? {
                        let Some(next) = count.checked_add(1) else {
                            return Ok(DataArray(None));
                        };
                        count = next;
                        all_valid &= item.0;
                    }
                    Ok(DataArray(Some((count, all_valid))))
                }
                fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                    Ok(DataArray(None))
                }
                fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                    Ok(DataArray(None))
                }
                fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                    Ok(DataArray(None))
                }
                fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                    Ok(DataArray(None))
                }
                fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                    Ok(DataArray(None))
                }
                fn visit_unit<E>(self) -> Result<Self::Value, E> {
                    Ok(DataArray(None))
                }
                fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                    while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                    Ok(DataArray(None))
                }
            }
            de.deserialize_any(V)
        }
    }

    struct RootEnvelope(Option<(u32, bool)>);
    impl<'de> Deserialize<'de> for RootEnvelope {
        fn deserialize<D: serde::Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
            struct V;
            impl<'de> Visitor<'de> for V {
                type Value = RootEnvelope;
                fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                    f.write_str("image response object")
                }
                fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                    let mut data = None;
                    while let Some(key) = map.next_key::<BorrowedKey<'de>>()? {
                        if key.0.as_ref() == "data" {
                            data = map.next_value::<DataArray>()?.0;
                        } else {
                            let _ = map.next_value::<IgnoredAny>()?;
                        }
                    }
                    Ok(RootEnvelope(data))
                }
            }
            de.deserialize_map(V)
        }
    }

    let invalid = || {
        AppError::new(
            axum::http::StatusCode::BAD_GATEWAY,
            okapi_api::codes::UPSTREAM_ERROR,
        )
        .with_param("invalid_image_response")
    };
    let parsed: RootEnvelope = serde_json::from_slice(body).map_err(|_| invalid())?;
    let (actual, all_valid) = parsed.0.ok_or_else(invalid)?;
    if actual == 0 || actual > requested || !all_valid {
        return Err(invalid());
    }
    Ok(actual)
}

#[cfg(test)]
mod output_allowance_tests {
    use super::{OUTPUT_FLOOR, output_allowance};

    #[test]
    fn large_sizes_raise_the_per_image_output_bound() {
        assert_eq!(output_allowance(None), OUTPUT_FLOOR);
        assert_eq!(output_allowance(Some("auto")), OUTPUT_FLOOR);
        assert_eq!(
            output_allowance(Some("1024x1536")),
            OUTPUT_FLOOR,
            "6240 < floor"
        );
        assert_eq!(output_allowance(Some("2048x2048")), 16_640);
        assert_eq!(output_allowance(Some("4096x4096")), 66_560);
        assert_eq!(output_allowance(Some("99999999x99999999")), u32::MAX);
    }

    /// 没配 max_output 时按尺寸估上界；配了以它为准。
    #[test]
    fn estimate_uses_the_size_bound_per_image() {
        let input = super::Input {
            model: "m".into(),
            units: 2,
            stream: false,
            partial_images: 0,
            body: super::Payload::Json(bytes::Bytes::from_static(
                br#"{"model":"m","prompt":"cat","n":2,"size":"2048x2048"}"#,
            )),
        };
        assert_eq!(input.estimate(None).unwrap().completion_tokens, 2 * 16_640);
        assert_eq!(
            input.estimate(Some(1000)).unwrap().completion_tokens,
            2 * 1000
        );
    }
}
