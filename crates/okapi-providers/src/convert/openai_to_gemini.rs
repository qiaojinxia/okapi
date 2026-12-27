//! OpenAI 协议客户端 → Gemini 上游：
//! 请求 OpenAI→Gemini（contents/systemInstruction/generationConfig/tools）；
//! 响应与 chunk 流 Gemini→OpenAI，gateway 泵送与结算无感。
//!
//! usage 映射：promptTokenCount 已含 cachedContentTokenCount → prompt 直取、
//! cached = cachedContentTokenCount；completion = candidates + thoughts、
//! reasoning = thoughtsTokenCount。

use crate::error::UpstreamError;
use crate::gemini::GeminiResponse;
use crate::openai::{ChatResponse, StreamHandle};
use crate::types::ChatEvent;
use bytes::Bytes;
use futures::StreamExt;
use okapi_api::UsageProbe;
use serde_json::{Value, json};
use std::collections::HashMap;

// ---- 请求转换 ----

/// OpenAI chat 请求 → Gemini generateContent 请求（模型名走 URL，不在 body）。
pub fn request_openai_to_gemini(body: &Bytes) -> Result<Bytes, UpstreamError> {
    let src: Value =
        serde_json::from_slice(body).map_err(|e| UpstreamError::Build(e.to_string()))?;
    let out = request_openai_to_gemini_value(&src)?;
    serde_json::to_vec(&out)
        .map(Bytes::from)
        .map_err(|e| UpstreamError::Build(e.to_string()))
}

/// 在已解析 `Value` 上完成 OpenAI → Gemini 请求转换（两跳转换直接传入内存对象）。
pub fn request_openai_to_gemini_value(src: &Value) -> Result<Value, UpstreamError> {
    let Some(src) = src.as_object() else {
        return Err(UpstreamError::Build("body_not_object".to_owned()));
    };
    super::single_choice(src.get("n"), "n")?;

    let call_names = collect_call_names(src);

    let mut system_parts: Vec<Value> = Vec::new();
    let mut contents: Vec<Value> = Vec::new();
    for msg in src
        .get("messages")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let role = msg.get("role").and_then(Value::as_str).unwrap_or("user");
        let content = msg.get("content").unwrap_or(&Value::Null);
        match role {
            "system" | "developer" => {
                let text = plain_text(content);
                if !text.is_empty() {
                    system_parts.push(json!({"text": text}));
                }
            }
            "assistant" => {
                let mut parts = content_to_parts(content)?;
                for call in msg
                    .get("tool_calls")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    let name = call
                        .pointer("/function/name")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let args = super::tool_arguments(
                        call.pointer("/function/arguments").and_then(Value::as_str),
                    );
                    parts.push(json!({"functionCall": {"name": name, "args": args}}));
                }
                if !parts.is_empty() {
                    push_content(&mut contents, "model", parts);
                }
            }
            "tool" => {
                let id = msg
                    .get("tool_call_id")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                // functionResponse 必须带 name：先按 id 对回 assistant 的调用，对不上再认消息自带的
                // name（有些客户端会带）。都没有就在这里拒绝：放过去只会换来上游整轮 400
                let name = call_names
                    .get(id)
                    .map(String::as_str)
                    .or_else(|| {
                        msg.get("name")
                            .and_then(Value::as_str)
                            .filter(|name| !name.is_empty())
                    })
                    .ok_or_else(|| super::unsupported_part("tool_call_id"))?;
                let part = json!({"functionResponse": {
                    "name": name,
                    "response": {"content": tool_text(content)?},
                }});
                push_content(&mut contents, "user", vec![part]);
            }
            _ => {
                let parts = content_to_parts(content)?;
                if !parts.is_empty() {
                    push_content(&mut contents, "user", parts);
                }
            }
        }
    }

    let mut out = serde_json::Map::new();
    if !system_parts.is_empty() {
        out.insert("systemInstruction".into(), json!({"parts": system_parts}));
    }
    out.insert("contents".into(), Value::Array(contents));

    if let Some(cfg) = generation_config(src) {
        out.insert("generationConfig".into(), cfg);
    }

    convert_tools(src, &mut out);

    Ok(Value::Object(out))
}

/// tool_call_id → 函数名（functionResponse 必须带 name）。
fn collect_call_names(src: &serde_json::Map<String, Value>) -> HashMap<String, String> {
    let mut call_names = HashMap::new();
    for msg in src
        .get("messages")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        for call in msg
            .get("tool_calls")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if let (Some(id), Some(name)) = (
                call.get("id").and_then(Value::as_str),
                call.pointer("/function/name").and_then(Value::as_str),
            ) {
                call_names.insert(id.to_owned(), name.to_owned());
            }
        }
    }
    call_names
}

fn generation_config(src: &serde_json::Map<String, Value>) -> Option<Value> {
    let mut cfg = serde_json::Map::new();
    if let Some(v) = src
        .get("max_completion_tokens")
        .or_else(|| src.get("max_tokens"))
    {
        cfg.insert("maxOutputTokens".into(), v.clone());
    }
    if let Some(v) = src.get("temperature") {
        cfg.insert("temperature".into(), v.clone());
    }
    if let Some(v) = src.get("top_p") {
        cfg.insert("topP".into(), v.clone());
    }
    if let Some(format) = src.get("response_format") {
        match format.get("type").and_then(Value::as_str) {
            Some("json_object") => {
                cfg.insert("responseMimeType".into(), json!("application/json"));
            }
            Some("json_schema") => {
                cfg.insert("responseMimeType".into(), json!("application/json"));
                if let Some(schema) = format.pointer("/json_schema/schema") {
                    cfg.insert("responseJsonSchema".into(), schema.clone());
                }
            }
            _ => {}
        }
    }
    match src.get("stop") {
        Some(Value::String(s)) => {
            cfg.insert("stopSequences".into(), json!([s]));
        }
        Some(Value::Array(a)) => {
            cfg.insert("stopSequences".into(), Value::Array(a.clone()));
        }
        _ => {}
    }
    (!cfg.is_empty()).then_some(Value::Object(cfg))
}

/// 连续同角色合并（Gemini 要求 user/model 交替）。
fn push_content(contents: &mut Vec<Value>, role: &str, parts: Vec<Value>) {
    if let Some(last) = contents.last_mut()
        && last.get("role").and_then(Value::as_str) == Some(role)
        && let Some(existing) = last.get_mut("parts").and_then(Value::as_array_mut)
    {
        existing.extend(parts);
        return;
    }
    contents.push(json!({"role": role, "parts": parts}));
}

/// OpenAI content（string | parts 数组）→ Gemini parts；表达不了的 part 报错（见
/// [`super::unsupported_part`]）。
fn content_to_parts(content: &Value) -> Result<Vec<Value>, UpstreamError> {
    match content {
        Value::String(s) if !s.is_empty() => Ok(vec![json!({"text": s})]),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|part| part_to_gemini(part).transpose())
            .collect(),
        _ => Ok(Vec::new()),
    }
}

fn part_to_gemini(part: &Value) -> Result<Option<Value>, UpstreamError> {
    let kind = part.get("type").and_then(Value::as_str).unwrap_or_default();
    let converted = match kind {
        // assistant 历史里的 refusal part 是纯文本
        "text" | "refusal" => {
            return Ok(part
                .get(kind)
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
                .map(|text| json!({"text": text})));
        }
        "image_url" => part
            .pointer("/image_url/url")
            .and_then(Value::as_str)
            .and_then(|url| {
                if url.starts_with("https://") {
                    Some(json!({"fileData": {"fileUri": url}}))
                } else {
                    inline_data(url)
                }
            }),
        // 内联文件（PDF 等）照 data URL 的类型原样内联；file_id 引用的是 OpenAI 那边的文件
        "file" => part
            .pointer("/file/file_data")
            .and_then(Value::as_str)
            .and_then(inline_data),
        "input_audio" => part
            .pointer("/input_audio/data")
            .and_then(Value::as_str)
            .zip(part.pointer("/input_audio/format").and_then(Value::as_str))
            .map(|(data, format)| {
                json!({"inlineData": {"mimeType": format!("audio/{format}"), "data": data}})
            }),
        _ => None,
    };
    converted
        .map(Some)
        .ok_or_else(|| super::unsupported_part(kind))
}

/// `data:<mime>;base64,<data>` → Gemini inlineData。
fn inline_data(url: &str) -> Option<Value> {
    let (mime, data) = url.strip_prefix("data:")?.split_once(";base64,")?;
    Some(json!({"inlineData": {"mimeType": mime, "data": data}}))
}

/// tool 消息的内容：functionResponse 只装得下文本。分段里有图片等别的 part 就报 400（与
/// anthropic→chat 方向同一原则），而不是只取文字、让模型在看不到工具返回的图时作答。
fn tool_text(content: &Value) -> Result<String, UpstreamError> {
    if let Value::Array(parts) = content
        && let Some(kind) = parts
            .iter()
            .map(|p| p.get("type").and_then(Value::as_str).unwrap_or_default())
            .find(|kind| *kind != "text")
    {
        return Err(super::unsupported_part(kind));
    }
    Ok(plain_text(content))
}

fn plain_text(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|p| p.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn convert_tools(src: &serde_json::Map<String, Value>, out: &mut serde_json::Map<String, Value>) {
    let choice = src.get("tool_choice");
    if choice.and_then(Value::as_str) == Some("none") {
        return;
    }
    let decls: Vec<Value> = src
        .get("tools")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|t| {
            let f = t.get("function")?;
            let mut declaration = json!({
                "name": f.get("name").and_then(Value::as_str)?,
                "description": f.get("description").and_then(Value::as_str).unwrap_or(""),
            });
            // Gemini 的 Schema 只认 OpenAPI 子集（多一个 additionalProperties 就 400）；没有参数的函数不写 parameters
            if let Some(parameters) = super::gemini_schema::function_parameters(
                f.get("parameters").unwrap_or(&Value::Null),
            ) {
                declaration["parameters"] = parameters;
            }
            Some(declaration)
        })
        .collect();
    if decls.is_empty() {
        return;
    }
    out.insert("tools".into(), json!([{"functionDeclarations": decls}]));
    let mode = match choice {
        Some(Value::String(s)) if s == "required" => Some(json!({"mode": "ANY"})),
        Some(Value::Object(o)) => o
            .get("function")
            .and_then(|f| f.get("name"))
            .and_then(Value::as_str)
            .map(|name| json!({"mode": "ANY", "allowedFunctionNames": [name]})),
        _ => None,
    };
    if let Some(cfg) = mode {
        out.insert("toolConfig".into(), json!({"functionCallingConfig": cfg}));
    }
}

// ---- 响应转换（非流式） ----

/// Gemini 响应 → OpenAI chat.completion（含 usage 探针）。
pub fn response_gemini_to_openai(
    body: &Bytes,
    model: &str,
) -> Result<(Bytes, Option<UsageProbe>), UpstreamError> {
    let src: Value =
        serde_json::from_slice(body).map_err(|e| UpstreamError::Build(e.to_string()))?;
    let (text, reasoning, tool_calls) = collect_parts(&src);

    let mut message = serde_json::Map::new();
    message.insert("role".into(), json!("assistant"));
    message.insert(
        "content".into(),
        if text.is_empty() && !tool_calls.is_empty() {
            Value::Null
        } else {
            json!(text)
        },
    );
    if !reasoning.is_empty() {
        message.insert("reasoning_content".into(), json!(reasoning));
    }
    if !tool_calls.is_empty() {
        message.insert("tool_calls".into(), Value::Array(tool_calls.clone()));
    }

    let finish = src
        .pointer("/candidates/0/finishReason")
        .and_then(Value::as_str);
    let usage = usage_from_gemini(src.get("usageMetadata"));
    let out = json!({
        "id": src.get("responseId").and_then(Value::as_str).unwrap_or("gemini"),
        "object": "chat.completion",
        "created": chrono::Utc::now().timestamp(),
        "model": model,
        "choices": [{
            "index": 0,
            "message": Value::Object(message),
            "finish_reason": map_finish(finish, !tool_calls.is_empty()),
        }],
        "usage": usage.map(usage_json),
    });
    let bytes = serde_json::to_vec(&out)
        .map(Bytes::from)
        .map_err(|e| UpstreamError::Build(e.to_string()))?;
    Ok((bytes, usage))
}

/// candidates[0].content.parts → (可见文本, thought 文本, tool_calls)。
fn collect_parts(src: &Value) -> (String, String, Vec<Value>) {
    let mut text = String::new();
    let mut reasoning = String::new();
    let mut tool_calls: Vec<Value> = Vec::new();
    for part in src
        .pointer("/candidates/0/content/parts")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if let Some(t) = part.get("text").and_then(Value::as_str) {
            if part.get("thought").and_then(Value::as_bool) == Some(true) {
                reasoning.push_str(t);
            } else {
                text.push_str(t);
            }
        }
        if let Some(fc) = part.get("functionCall") {
            let index = tool_calls.len();
            tool_calls.push(json!({
                "index": index,
                "id": format!("call_{index}"),
                "type": "function",
                "function": {
                    "name": fc.get("name").and_then(Value::as_str).unwrap_or(""),
                    "arguments": fc
                        .get("args")
                        .map_or_else(|| "{}".to_owned(), std::string::ToString::to_string),
                }
            }));
        }
    }
    (text, reasoning, tool_calls)
}

fn map_finish(finish: Option<&str>, has_tools: bool) -> &'static str {
    match finish {
        // 输出被截断 / 被拦截时哪怕带着 functionCall 也不能报成正常的工具调用：参数可能是残缺的
        // JSON，客户端见到 `tool_calls` 会照着执行。截断与过滤优先于 tool_calls
        Some("MAX_TOKENS") => "length",
        Some("SAFETY" | "RECITATION" | "BLOCKLIST" | "PROHIBITED_CONTENT") => "content_filter",
        _ if has_tools => "tool_calls",
        _ => "stop",
    }
}

/// Gemini `usageMetadata` → OpenAI 口径探针（gemini 入口透传扫描器复用同一口径）。
#[must_use]
pub fn usage_from_gemini(meta: Option<&Value>) -> Option<UsageProbe> {
    super::gemini_usage::parse(meta)
}

fn usage_json(u: UsageProbe) -> Value {
    u.chat_json()
}

// ---- 流式转换 ----

/// Gemini chunk 流 → OpenAI chunk 的有状态转换器。
/// Gemini 无 [DONE] 标记：finishReason 只关闭候选，EOF 才结束流，尾部 usage 仍可更新。
pub struct GeminiStreamState {
    model: String,
    created: i64,
    tool_index: i64,
    finished: bool,
}

impl GeminiStreamState {
    #[must_use]
    pub fn new(model: &str) -> Self {
        Self {
            model: model.to_owned(),
            created: chrono::Utc::now().timestamp(),
            tool_index: -1,
            finished: false,
        }
    }

    /// 处理一条原生 chunk（data 行 JSON），产出 0..n 条 OpenAI 形状事件。
    pub fn step(
        &mut self,
        item: Result<String, UpstreamError>,
    ) -> Vec<Result<ChatEvent, UpstreamError>> {
        #[derive(serde::Serialize)]
        struct ReasoningDelta<'a> {
            reasoning_content: &'a str,
        }
        #[derive(serde::Serialize)]
        struct ContentDelta<'a> {
            content: &'a str,
        }

        let data = match item {
            Ok(data) => data,
            Err(err) => return vec![Err(err)],
        };
        let src: Value = match serde_json::from_str(&data) {
            Ok(v) => v,
            Err(_) => return vec![Err(UpstreamError::Stream("gemini_chunk_json".into()))],
        };
        if let Some(err) = src.get("error") {
            return vec![Err(crate::gemini::stream_error(err, &data))];
        }

        let mut out = Vec::new();
        let (text, reasoning, tool_calls) = collect_parts(&src);
        if !reasoning.is_empty() {
            let chars = reasoning.chars().count();
            out.push(Ok(self.chunk_typed(
                &ReasoningDelta {
                    reasoning_content: &reasoning,
                },
                None,
                true,
                chars,
                None,
            )));
        }
        if !text.is_empty() {
            let chars = text.chars().count();
            out.push(Ok(self.chunk_typed(
                &ContentDelta { content: &text },
                None,
                true,
                chars,
                None,
            )));
        }
        for call in &tool_calls {
            self.tool_index += 1;
            let mut call = call.clone();
            if let Some(obj) = call.as_object_mut() {
                obj.insert("index".into(), json!(self.tool_index));
                obj.insert("id".into(), json!(format!("call_{}", self.tool_index)));
            }
            let chars = call
                .pointer("/function/arguments")
                .and_then(Value::as_str)
                .map_or(0, |s| s.chars().count());
            out.push(Ok(self.chunk(
                &json!({"tool_calls": [call]}),
                None,
                true,
                chars,
                None,
            )));
        }

        let finish = src
            .pointer("/candidates/0/finishReason")
            .and_then(Value::as_str);
        if let Some(finish) = finish
            && !self.finished
        {
            self.finished = true;

            out.push(Ok(self.chunk(
                &json!({}),
                Some(map_finish(Some(finish), self.tool_index >= 0)),
                false,
                0,
                None,
            )));
        }
        if let Some(usage) = usage_from_gemini(src.get("usageMetadata")) {
            out.push(Ok(ChatEvent::Data {
                raw: json!({"id": "gemini", "object": "chat.completion.chunk",
                    "created": self.created, "model": self.model, "choices": [],
                    "usage": usage_json(usage)})
                .to_string(),
                event: None,
                has_output: false,
                content_chars: 0,
                usage: Some(usage),
            }));
        }
        out
    }

    fn chunk(
        &self,
        delta: &Value,
        finish_reason: Option<&str>,
        has_output: bool,
        content_chars: usize,
        usage: Option<UsageProbe>,
    ) -> ChatEvent {
        self.chunk_typed(delta, finish_reason, has_output, content_chars, usage)
    }

    fn chunk_typed<D: serde::Serialize>(
        &self,
        delta: &D,
        finish_reason: Option<&str>,
        has_output: bool,
        content_chars: usize,
        usage: Option<UsageProbe>,
    ) -> ChatEvent {
        #[derive(serde::Serialize)]
        struct Choice<'a, D: serde::Serialize> {
            index: u8,
            delta: &'a D,
            finish_reason: Option<&'a str>,
        }
        #[derive(serde::Serialize)]
        struct Chunk<'a, D: serde::Serialize> {
            id: &'static str,
            object: &'static str,
            created: i64,
            model: &'a str,
            choices: [Choice<'a, D>; 1],
        }
        let chunk = Chunk {
            id: "gemini",
            object: "chat.completion.chunk",
            created: self.created,
            model: &self.model,
            choices: [Choice {
                index: 0,
                delta,
                finish_reason,
            }],
        };
        ChatEvent::Data {
            raw: serde_json::to_string(&chunk).unwrap_or_default(),
            event: None,
            has_output,
            content_chars,
            usage,
        }
    }
}

/// 已取到的 Gemini 响应 → OpenAI 形状（纯转换半跳；Vertex 取到响应后走这里，§11.35）。
pub fn wrap_generate(
    resp: GeminiResponse,
    upstream_model: &str,
) -> Result<ChatResponse, UpstreamError> {
    match resp {
        GeminiResponse::Json {
            status,
            upstream_request_id,
            body,
        } => {
            let (body, usage) = response_gemini_to_openai(&body, upstream_model)?;
            Ok(ChatResponse::Json {
                status,
                upstream_request_id,
                body,
                usage,
            })
        }
        GeminiResponse::Stream(h) => {
            let mut st = GeminiStreamState::new(upstream_model);
            let events = h
                .events
                .flat_map(move |item| futures::stream::iter(st.step(item)))
                .chain(futures::stream::once(async { Ok(ChatEvent::Done) }));
            Ok(ChatResponse::Stream(StreamHandle {
                upstream_request_id: h.upstream_request_id,
                events: Box::pin(events),
            }))
        }
    }
}
