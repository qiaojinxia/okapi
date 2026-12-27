//! Anthropic 协议客户端 → OpenAI(兼容) 上游：
//! 请求 Anthropic→OpenAI；响应与事件流 OpenAI→Anthropic（原生事件形状）。
//! usage 口径（与 openai_to_anthropic 互逆）：Anthropic 的 input_tokens 不含缓存读写，
//! 故 input = prompt - cached - cache_write，cache_read = cached，cache_creation = cache_write；
//! 计费探针仍用 OpenAI 口径。

use crate::error::UpstreamError;
use crate::types::ChatEvent;
use bytes::Bytes;
use okapi_api::UsageProbe;
use serde_json::{Value, json};

// ---- 请求转换 ----

/// Anthropic messages 请求 → OpenAI chat 请求。
/// 流式时强制 `stream_options.include_usage`（Anthropic 协议出口需要终局 usage）。
pub fn request_anthropic_to_openai(
    body: &Bytes,
    upstream_model: &str,
) -> Result<Bytes, UpstreamError> {
    let src: Value =
        serde_json::from_slice(body).map_err(|e| UpstreamError::Build(e.to_string()))?;
    let out = request_anthropic_to_openai_value(&src, upstream_model)?;
    serde_json::to_vec(&out)
        .map(Bytes::from)
        .map_err(|e| UpstreamError::Build(e.to_string()))
}

/// 在已解析 `Value` 上完成 Anthropic → OpenAI 请求转换（供单次解析管道直接复用）。
pub fn request_anthropic_to_openai_value(
    src: &Value,
    upstream_model: &str,
) -> Result<Value, UpstreamError> {
    let Some(src) = src.as_object() else {
        return Err(UpstreamError::Build("body_not_object".to_owned()));
    };

    let mut out = serde_json::Map::new();
    out.insert("model".into(), json!(upstream_model));

    let mut messages: Vec<Value> = Vec::new();
    if let Some(system) = src.get("system") {
        let text = system_to_text(system);
        if !text.is_empty() {
            messages.push(json!({"role": "system", "content": text}));
        }
    }
    for msg in src
        .get("messages")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let role = msg.get("role").and_then(Value::as_str).unwrap_or("user");
        convert_message(
            role,
            msg.get("content").unwrap_or(&Value::Null),
            &mut messages,
        )?;
    }
    // Anthropic 允许最后一条 assistant 消息为空（等于没有预填）；chat 里它会变成一轮空回复
    if messages.last().is_some_and(|last| {
        last["role"] == "assistant" && last["content"] == "" && last.get("tool_calls").is_none()
    }) {
        messages.pop();
    }
    out.insert("messages".into(), Value::Array(messages));

    if let Some(v) = src.get("max_tokens") {
        out.insert("max_tokens".into(), v.clone());
    }
    for key in ["temperature", "top_p"] {
        if let Some(v) = src.get(key) {
            out.insert(key.into(), v.clone());
        }
    }
    if let Some(stops) = src.get("stop_sequences") {
        out.insert("stop".into(), stops.clone());
    }
    let stream = src.get("stream").and_then(Value::as_bool).unwrap_or(false);
    if stream {
        out.insert("stream".into(), json!(true));
        out.insert("stream_options".into(), json!({"include_usage": true}));
    }

    convert_tools(src, &mut out);

    Ok(Value::Object(out))
}

fn system_to_text(system: &Value) -> String {
    match system {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n\n"),
        _ => String::new(),
    }
}

/// 单条 Anthropic 消息 → 0..n 条 OpenAI 消息
/// （tool_result 块拆为独立 role=tool 消息；其余块聚合为一条）。
/// chat 表达不了的块报错（见 [`super::unsupported_part`]）；thinking 历史除外——那是上一轮
/// 的推理过程，OpenAI 上游没有回放推理的字段，去掉不影响模型看到的对话内容。
/// 空串也是一条消息（与 `[{"type":"text","text":""}]` 等价）：丢掉会改变上游看到的轮次。
fn convert_message(role: &str, content: &Value, out: &mut Vec<Value>) -> Result<(), UpstreamError> {
    match content {
        Value::String(s) => {
            out.push(json!({"role": role, "content": s}));
        }
        Value::Array(blocks) => {
            let mut parts: Vec<Value> = Vec::new();
            let mut tool_calls: Vec<Value> = Vec::new();
            let mut reasoning: Vec<Value> = Vec::new();
            for block in blocks {
                match block.get("type").and_then(Value::as_str) {
                    Some("text") => parts.push(json!({
                        "type": "text",
                        "text": block.get("text").and_then(Value::as_str).unwrap_or(""),
                    })),
                    Some("image") => parts.push(
                        image_to_part(block.get("source"))
                            .ok_or_else(|| super::unsupported_part("image"))?,
                    ),
                    Some("document") => parts.push(
                        document_to_part(block)
                            .ok_or_else(|| super::unsupported_part("document"))?,
                    ),
                    Some("tool_use") => tool_calls.push(json!({
                        "id": block.get("id").and_then(Value::as_str).unwrap_or(""),
                        "type": "function",
                        "function": {
                            "name": block.get("name").and_then(Value::as_str).unwrap_or(""),
                            "arguments": super::tool_input_arguments(block.get("input")),
                        }
                    })),
                    Some("tool_result") => out.push(json!({
                        "role": "tool",
                        "tool_call_id": block
                            .get("tool_use_id")
                            .and_then(Value::as_str)
                            .unwrap_or(""),
                        "content": tool_result_text(block.get("content"))?,
                    })),
                    // 签名是 OpenAI 推理密文的 thinking（上一轮经 Responses 上游回来的）原样带回去，
                    // 上游据此接上自己的推理；别家签名和明文推理照旧不带
                    Some("thinking") if role == "assistant" => {
                        if let Some(signature) = block
                            .get("signature")
                            .and_then(Value::as_str)
                            .filter(|s| super::is_openai_reasoning_ciphertext(s))
                        {
                            reasoning.push(super::encrypted_reasoning_detail(signature));
                        }
                    }
                    Some("thinking" | "redacted_thinking") => {}
                    other => return Err(super::unsupported_part(other.unwrap_or_default())),
                }
            }
            if !parts.is_empty() || !tool_calls.is_empty() || !reasoning.is_empty() {
                let mut msg = serde_json::Map::new();
                msg.insert("role".into(), json!(role));
                // 纯单段文本降级为 string content（兼容面最大）
                let only_text = parts.len() == 1
                    && parts[0].get("type").and_then(Value::as_str) == Some("text");
                msg.insert(
                    "content".into(),
                    if parts.is_empty() {
                        Value::Null
                    } else if only_text {
                        parts[0].get("text").cloned().unwrap_or(Value::Null)
                    } else {
                        Value::Array(parts)
                    },
                );
                if !tool_calls.is_empty() {
                    msg.insert("tool_calls".into(), Value::Array(tool_calls));
                }
                if !reasoning.is_empty() {
                    msg.insert(super::REASONING_DETAILS.into(), Value::Array(reasoning));
                }
                out.push(Value::Object(msg));
            }
        }
        _ => {}
    }
    Ok(())
}

fn image_to_part(source: Option<&Value>) -> Option<Value> {
    let source = source?;
    match source.get("type").and_then(Value::as_str) {
        Some("base64") => {
            let media = source.get("media_type").and_then(Value::as_str)?;
            let data = source.get("data").and_then(Value::as_str)?;
            Some(json!({"type": "image_url",
                "image_url": {"url": format!("data:{media};base64,{data}")}}))
        }
        Some("url") => {
            let url = source.get("url").and_then(Value::as_str)?;
            Some(json!({"type": "image_url", "image_url": {"url": url}}))
        }
        _ => None,
    }
}

/// document 块 → chat part：内联 PDF → file part；纯文本 / 内容块来源 → text part。
/// URL / file_id 引用的文档 chat 取不到，返回 `None` 由调用方报错。
fn document_to_part(block: &Value) -> Option<Value> {
    let source = block.get("source")?;
    match source.get("type").and_then(Value::as_str) {
        Some("base64")
            if source.get("media_type").and_then(Value::as_str) == Some("application/pdf") =>
        {
            let data = source.get("data").and_then(Value::as_str)?;
            let mut file = json!({"file_data": format!("data:application/pdf;base64,{data}")});
            if let Some(title) = block.get("title").filter(|title| title.is_string()) {
                file["filename"] = title.clone();
            }
            Some(json!({"type": "file", "file": file}))
        }
        Some("text") => {
            let text = source.get("data").and_then(Value::as_str)?;
            Some(json!({"type": "text", "text": text}))
        }
        Some("content") => {
            let text = match source.get("content")? {
                Value::String(text) => text.clone(),
                // 内容块里有文本以外的块 → None，由调用方按"document 不支持"报错
                blocks => tool_result_text(Some(blocks)).ok()?,
            };
            Some(json!({"type": "text", "text": text}))
        }
        _ => None,
    }
}

/// tool_result 的内容 → chat `tool` 消息的文本。chat 的 tool 消息只装得下文本：图片 / 文档这类块
/// 报错（`tool_result.<type>`，网关映射成 400），不再静默丢掉——丢掉后模型在看不到截图的情况下
/// 照常作答，与顶层 image 块报错的原则（见 [`super::unsupported_part`]）自相矛盾。
fn tool_result_text(content: Option<&Value>) -> Result<String, UpstreamError> {
    match content {
        Some(Value::String(s)) => Ok(s.clone()),
        Some(Value::Array(blocks)) => {
            let mut texts = Vec::with_capacity(blocks.len());
            for block in blocks {
                let Some(text) = block.get("text").and_then(Value::as_str) else {
                    let kind = block.get("type").and_then(Value::as_str).unwrap_or("block");
                    return Err(super::unsupported_part(&format!("tool_result.{kind}")));
                };
                texts.push(text);
            }
            Ok(texts.join("\n"))
        }
        _ => Ok(String::new()),
    }
}

fn convert_tools(src: &serde_json::Map<String, Value>, out: &mut serde_json::Map<String, Value>) {
    let tools: Vec<Value> = src
        .get("tools")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|t| {
            Some(json!({"type": "function", "function": {
                "name": t.get("name").and_then(Value::as_str)?,
                "description": t.get("description").and_then(Value::as_str).unwrap_or(""),
                "parameters": t.get("input_schema").cloned().unwrap_or_else(|| json!({"type":"object"})),
            }}))
        })
        .collect();
    if tools.is_empty() {
        return;
    }
    out.insert("tools".into(), Value::Array(tools));
    // disable_parallel_tool_use 是 chat `parallel_tool_calls: false` 的同义开关
    if src
        .get("tool_choice")
        .and_then(|choice| choice.get("disable_parallel_tool_use"))
        .and_then(Value::as_bool)
        == Some(true)
    {
        out.insert("parallel_tool_calls".into(), json!(false));
    }
    match src
        .get("tool_choice")
        .and_then(|c| c.get("type"))
        .and_then(Value::as_str)
    {
        Some("any") => {
            out.insert("tool_choice".into(), json!("required"));
        }
        Some("tool") => {
            if let Some(name) = src
                .get("tool_choice")
                .and_then(|c| c.get("name"))
                .and_then(Value::as_str)
            {
                out.insert(
                    "tool_choice".into(),
                    json!({"type": "function", "function": {"name": name}}),
                );
            }
        }
        // none = 不许调工具（Anthropic 四个取值之一）。此前落进兜底被当成 auto，
        // 上游拿到工具列表 + 缺省 auto，模型照样可能去调。
        Some("none") => {
            out.insert("tool_choice".into(), json!("none"));
        }
        _ => {} // auto 缺省
    }
}

// ---- 响应转换（非流式） ----

/// OpenAI chat.completion → Anthropic message（含计费探针，OpenAI 口径）。
pub fn response_openai_to_anthropic(
    body: &Bytes,
) -> Result<(Bytes, Option<UsageProbe>), UpstreamError> {
    let src: Value =
        serde_json::from_slice(body).map_err(|e| UpstreamError::Build(e.to_string()))?;
    let message = src
        .pointer("/choices/0/message")
        .cloned()
        .unwrap_or(Value::Null);

    let mut content: Vec<Value> = Vec::new();
    // Responses 上游的推理密文放进 thinking 签名，客户端下一轮原样带回（见 `convert_message`）
    let mut signatures = super::encrypted_reasoning(&message);
    if let Some(thinking) = super::chat_reasoning_text(&message) {
        let signature = signatures.next().unwrap_or("");
        content.push(json!({"type": "thinking", "thinking": thinking, "signature": signature}));
    }
    for signature in signatures {
        content.push(json!({"type": "thinking", "thinking": "", "signature": signature}));
    }
    // 上游拒答在 message.refusal（content 为 null）；Anthropic 没有单独的拒答块，按正文给出，
    // stop_reason 由 content_filter 映射成 refusal
    for field in ["content", "refusal"] {
        if let Some(text) = message.get(field).and_then(Value::as_str)
            && !text.is_empty()
        {
            content.push(json!({"type": "text", "text": text}));
        }
    }
    for call in message
        .get("tool_calls")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let f = call.get("function").cloned().unwrap_or(Value::Null);
        let input = f
            .get("arguments")
            .and_then(Value::as_str)
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .unwrap_or_else(|| json!({}));
        content.push(json!({
            "type": "tool_use",
            "id": call.get("id").and_then(Value::as_str).unwrap_or(""),
            "name": f.get("name").and_then(Value::as_str).unwrap_or(""),
            "input": input,
        }));
    }

    let finish = src
        .pointer("/choices/0/finish_reason")
        .and_then(Value::as_str);
    let usage = okapi_api::usage_from_chat(&src);
    let probe = usage;
    let out = json!({
        "id": src.get("id").and_then(Value::as_str).unwrap_or("msg"),
        "type": "message",
        "role": "assistant",
        "model": src.get("model").and_then(Value::as_str).unwrap_or(""),
        "content": content,
        "stop_reason": if refused(&message) { "refusal" } else { map_finish_reason(finish) },
        "stop_sequence": Value::Null,
        "usage": anthropic_usage_json(probe),
    });
    let bytes = serde_json::to_vec(&out)
        .map(Bytes::from)
        .map_err(|e| UpstreamError::Build(e.to_string()))?;
    Ok((bytes, probe))
}

/// 上游给了拒答文本：结构化输出拒答时 finish_reason 仍是 stop，stop_reason 要按拒答报。
fn refused(message: &Value) -> bool {
    message
        .get("refusal")
        .and_then(Value::as_str)
        .is_some_and(|text| !text.is_empty())
}

fn map_finish_reason(finish: Option<&str>) -> &'static str {
    match finish {
        Some("length") => "max_tokens",
        Some("tool_calls") => "tool_use",
        Some("content_filter") => "refusal",
        _ => "end_turn",
    }
}

/// OpenAI 口径探针 → Anthropic usage JSON（input 不含缓存）。Anthropic 的 usage 是必有对象、
/// input/output_tokens 必有字段：上游没报或报得不合法时给 0，不写 null（严格客户端会直接崩）。
fn anthropic_usage_json(probe: Option<UsageProbe>) -> Value {
    let mut usage = json!({"input_tokens": 0, "output_tokens": 0});
    let Some(u) = probe.filter(|u| u.with_estimates(0, 0).is_ok()) else {
        return usage;
    };
    let d = u.prompt_tokens_details;
    if let Some(okapi_domain::ServerToolUsage::Anthropic(tools)) = u.server_tool_usage {
        usage["server_tool_use"] = json!(tools);
    }
    if !u.missing_prompt {
        usage["input_tokens"] = json!(u.prompt_tokens - d.cached_tokens - d.cache_write_tokens);
    }
    if !u.missing_completion {
        usage["output_tokens"] = json!(u.completion_tokens);
    }
    if d.cache_read_reported || d.cached_tokens > 0 {
        usage["cache_read_input_tokens"] = json!(d.cached_tokens);
    }
    if d.cache_write_reported || d.cache_write_tokens > 0 {
        usage["cache_creation_input_tokens"] = json!(d.cache_write_tokens);
    }
    if let (Some(short), Some(long)) = (d.cache_write_5m_tokens, d.cache_write_1h_tokens) {
        usage["cache_creation"] = json!({
            "ephemeral_5m_input_tokens": short,
            "ephemeral_1h_input_tokens": long,
        });
    }
    if u.completion_tokens_details.reasoning_reported
        || u.completion_tokens_details.reasoning_tokens > 0
    {
        usage["output_tokens_details"] =
            json!({"thinking_tokens":u.completion_tokens_details.reasoning_tokens});
    }
    usage
}

// ---- 事件流转换 ----

#[derive(PartialEq, Clone, Copy)]
enum Block {
    None,
    Text,
    Thinking,
    /// 开着的 thinking 块已收到签名：再来的思考 / 签名另起一块（Responses 一轮里有几段推理）。
    SignedThinking,
}

/// OpenAI chunk 流 → Anthropic 原生事件流的有状态转换器。
/// 事件骨架：message_start → content_block_*（text/thinking/tool_use 换块自动开合）
/// → message_delta（stop_reason + usage）→ message_stop。
pub struct OaiStreamToAnthropic {
    model: String,
    id: String,
    started: bool,
    block: Block,
    block_index: i64,
    tool_blocks: std::collections::BTreeMap<usize, i64>,
    /// 当前开着的 tool_use 块。Anthropic 的块一次只开一个、按序关：换到正文 / 思考 / 下一个工具前
    /// 先把它关掉，不能让几个块交叠着开（严格的 SDK 会丢内容）。
    open_tool: Option<i64>,
    tool_ids: Vec<String>,
    finish_reason: Option<String>,
    refused: bool,
    usage: Option<UsageProbe>,
    finished: bool,
}

impl OaiStreamToAnthropic {
    #[must_use]
    pub fn new(fallback_model: &str) -> Self {
        Self {
            model: fallback_model.to_owned(),
            id: "msg".to_owned(),
            started: false,
            block: Block::None,
            block_index: -1,
            tool_blocks: std::collections::BTreeMap::new(),
            open_tool: None,
            tool_ids: Vec::new(),
            finish_reason: None,
            refused: false,
            usage: None,
            finished: false,
        }
    }

    /// 处理一条上游（OpenAI 形状）事件，产出 0..n 条 Anthropic 事件。
    pub fn step(
        &mut self,
        item: Result<ChatEvent, UpstreamError>,
    ) -> Vec<Result<ChatEvent, UpstreamError>> {
        match item {
            Err(err) => vec![Err(err)],
            Ok(ChatEvent::Done) => self.finish(),
            Ok(ChatEvent::Data { raw, usage, .. }) => {
                if let Some(u) = usage {
                    self.usage = Some(u.with_previous(self.usage));
                }
                match super::chat_chunk(&raw) {
                    Some(Ok(chunk)) => self.on_chunk(&chunk),
                    Some(Err(err)) => vec![Err(err)],
                    None => Vec::new(),
                }
            }
        }
    }

    #[allow(clippy::too_many_lines)] // 事件骨架的线性映射，拆分反而破坏协议时序可读性
    fn on_chunk(&mut self, chunk: &Value) -> Vec<Result<ChatEvent, UpstreamError>> {
        #[derive(serde::Serialize)]
        struct BlockDeltaEnvelope<D: serde::Serialize> {
            #[serde(rename = "type")]
            kind: &'static str,
            index: i64,
            delta: D,
        }
        #[derive(serde::Serialize)]
        struct ThinkingDelta<'a> {
            #[serde(rename = "type")]
            kind: &'static str,
            thinking: &'a str,
        }
        #[derive(serde::Serialize)]
        struct SignatureDelta<'a> {
            #[serde(rename = "type")]
            kind: &'static str,
            signature: &'a str,
        }
        #[derive(serde::Serialize)]
        struct TextDelta<'a> {
            #[serde(rename = "type")]
            kind: &'static str,
            text: &'a str,
        }
        #[derive(serde::Serialize)]
        struct InputJsonDelta<'a> {
            #[serde(rename = "type")]
            kind: &'static str,
            partial_json: &'a str,
        }

        let mut out = Vec::new();
        if !self.started {
            self.started = true;
            if let Some(id) = chunk.get("id").and_then(Value::as_str)
                && !id.is_empty()
            {
                id.clone_into(&mut self.id);
            }
            if let Some(model) = chunk.get("model").and_then(Value::as_str)
                && !model.is_empty()
            {
                model.clone_into(&mut self.model);
            }
            let start = json!({"type": "message_start", "message": {
                "id": self.id, "type": "message", "role": "assistant",
                "model": self.model, "content": [],
                "stop_reason": Value::Null, "stop_sequence": Value::Null,
                "usage": {"input_tokens": 0, "output_tokens": 0},
            }});
            out.push(Ok(named("message_start", &start, false, 0, None)));
        }

        let empty = Value::Null;
        let delta = chunk.pointer("/choices/0/delta").unwrap_or(&empty);

        if let Some(text) = super::chat_reasoning_text(delta) {
            // 上一段思考已经签过名（`SignedThinking`）时 ensure_block 另起一块，签名各归各的
            self.ensure_block(Block::Thinking, &mut out);
            let ev = BlockDeltaEnvelope {
                kind: "content_block_delta",
                index: self.block_index,
                delta: ThinkingDelta {
                    kind: "thinking_delta",
                    thinking: text,
                },
            };
            out.push(Ok(named_typed(
                "content_block_delta",
                &ev,
                true,
                text.chars().count(),
                None,
            )));
        }
        // Responses 上游的推理密文 → 这段思考的签名（见非流式 `response_openai_to_anthropic`）
        for signature in super::encrypted_reasoning(delta) {
            self.ensure_block(Block::Thinking, &mut out);
            let ev = BlockDeltaEnvelope {
                kind: "content_block_delta",
                index: self.block_index,
                delta: SignatureDelta {
                    kind: "signature_delta",
                    signature,
                },
            };
            out.push(Ok(named_typed("content_block_delta", &ev, false, 0, None)));
            self.block = Block::SignedThinking;
        }

        self.refused |= refused(delta);
        for text in ["content", "refusal"]
            .into_iter()
            .filter_map(|field| delta.get(field).and_then(Value::as_str))
            .filter(|text| !text.is_empty())
        {
            self.ensure_block(Block::Text, &mut out);
            let ev = BlockDeltaEnvelope {
                kind: "content_block_delta",
                index: self.block_index,
                delta: TextDelta {
                    kind: "text_delta",
                    text,
                },
            };
            out.push(Ok(named_typed(
                "content_block_delta",
                &ev,
                true,
                text.chars().count(),
                None,
            )));
        }

        for call in delta
            .get("tool_calls")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let Some(index) = super::stream_tool_slot(call, &mut self.tool_ids) else {
                return vec![Err(UpstreamError::Stream("tool_index_invalid".into()))];
            };
            let block_index = if let Some(&existing) = self.tool_blocks.get(&index) {
                if self.open_tool != Some(existing) {
                    // 上游在别的块之后又给这个工具补参数（非常规）：块已关，无处可放，挂回原索引
                    tracing::warn!(
                        index,
                        "tool arguments resumed after another block; appended to its closed block"
                    );
                }
                existing
            } else {
                self.close_block(&mut out);
                self.block_index += 1;
                self.open_tool = Some(self.block_index);
                self.tool_blocks.insert(index, self.block_index);
                let ev = json!({"type":"content_block_start", "index":self.block_index,
                    "content_block":{"type":"tool_use","id":call.get("id").and_then(Value::as_str).unwrap_or(""),
                        "name":call.pointer("/function/name").and_then(Value::as_str).unwrap_or(""),"input":{}}});
                out.push(Ok(named("content_block_start", &ev, true, 0, None)));
                self.block_index
            };
            if let Some(args) = call
                .pointer("/function/arguments")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                let ev = BlockDeltaEnvelope {
                    kind: "content_block_delta",
                    index: block_index,
                    delta: InputJsonDelta {
                        kind: "input_json_delta",
                        partial_json: args,
                    },
                };
                out.push(Ok(named_typed(
                    "content_block_delta",
                    &ev,
                    true,
                    args.chars().count(),
                    None,
                )));
            }
        }

        if let Some(finish) = chunk
            .pointer("/choices/0/finish_reason")
            .and_then(Value::as_str)
        {
            self.finish_reason = Some(finish.to_owned());
        }
        out
    }

    fn ensure_block(&mut self, kind: Block, out: &mut Vec<Result<ChatEvent, UpstreamError>>) {
        if self.block == kind {
            return;
        }
        self.close_block(out);
        self.block = kind;
        self.block_index += 1;
        let block = match kind {
            Block::Thinking => json!({"type": "thinking", "thinking": "", "signature": ""}),
            _ => json!({"type": "text", "text": ""}),
        };
        let ev = json!({"type": "content_block_start", "index": self.block_index,
            "content_block": block});
        out.push(Ok(named("content_block_start", &ev, false, 0, None)));
    }

    fn close_block(&mut self, out: &mut Vec<Result<ChatEvent, UpstreamError>>) {
        if let Some(index) = self.open_tool.take() {
            let ev = json!({"type": "content_block_stop", "index": index});
            out.push(Ok(named("content_block_stop", &ev, false, 0, None)));
        }
        if self.block == Block::None {
            return;
        }
        let ev = json!({"type": "content_block_stop", "index": self.block_index});
        out.push(Ok(named("content_block_stop", &ev, false, 0, None)));
        self.block = Block::None;
    }

    /// 终局：补齐块关闭 + message_delta（usage）+ message_stop。
    fn finish(&mut self) -> Vec<Result<ChatEvent, UpstreamError>> {
        if self.finished {
            return vec![Ok(ChatEvent::Done)];
        }
        self.finished = true;
        let mut out = Vec::new();
        if !self.started {
            // 上游一个 chunk 都没给就 DONE：仍给出完整骨架（空产出由 gateway 判空退款）
            let start = json!({"type": "message_start", "message": {
                "id": self.id, "type": "message", "role": "assistant",
                "model": self.model, "content": [],
                "stop_reason": Value::Null, "stop_sequence": Value::Null,
                "usage": {"input_tokens": 0, "output_tokens": 0},
            }});
            out.push(Ok(named("message_start", &start, false, 0, None)));
            self.started = true;
        }
        // 开着的块（正文 / 思考 / 最后一个工具）在这里关；更早的工具块换块时已经关过
        self.close_block(&mut out);
        self.tool_blocks.clear();
        let probe = self.usage;
        let stop = if self.refused {
            "refusal"
        } else {
            map_finish_reason(self.finish_reason.as_deref())
        };
        let ev = json!({"type": "message_delta",
            "delta": {"stop_reason": stop, "stop_sequence": Value::Null},
            "usage": anthropic_usage_json(probe)});
        out.push(Ok(named("message_delta", &ev, false, 0, probe)));
        out.push(Ok(named(
            "message_stop",
            &json!({"type": "message_stop"}),
            false,
            0,
            None,
        )));
        out.push(Ok(ChatEvent::Done));
        out
    }
}

fn named(
    event: &str,
    data: &Value,
    has_output: bool,
    content_chars: usize,
    usage: Option<UsageProbe>,
) -> ChatEvent {
    named_typed(event, data, has_output, content_chars, usage)
}

fn named_typed<T: serde::Serialize>(
    event: &str,
    data: &T,
    has_output: bool,
    content_chars: usize,
    usage: Option<UsageProbe>,
) -> ChatEvent {
    ChatEvent::Data {
        raw: serde_json::to_string(data).unwrap_or_default(),
        event: Some(event.to_owned()),
        has_output,
        content_chars,
        usage,
    }
}
