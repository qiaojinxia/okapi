//! 四协议（OpenAI Chat / Responses / Anthropic Messages / Gemini）响应内容提取与流式拼装。
//! 纯内存状态机，零异步 / 存储依赖。

use super::sanitize::{push_capped, sanitize_json_value, serialize_value_capped, truncate_utf8};
use crate::ingress::Ingress;
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// 已采集的响应侧内容。
#[derive(Debug, Clone, Default)]
pub struct CapturedResponse {
    pub response_body: String,
    pub response_text: String,
    pub reasoning_text: String,
    pub tool_calls: String,
    pub truncated: bool,
}

#[derive(Default)]
struct ToolSlot {
    id: String,
    name: String,
    arguments: String,
}

fn serialize_tool_slots(
    slots: &BTreeMap<usize, ToolSlot>,
    max_bytes: usize,
    truncated: &mut bool,
) -> String {
    if slots.is_empty() {
        return String::new();
    }
    let arr: Vec<Value> = slots
        .values()
        .map(|s| {
            json!({
                "id": s.id,
                "name": s.name,
                "arguments": s.arguments,
            })
        })
        .collect();
    let raw = Value::Array(arr).to_string();
    let (out, was_trunc) = truncate_utf8(&raw, max_bytes);
    *truncated |= was_trunc;
    out
}

/// 非流式响应体提取与清洗（覆盖 Chat / Responses / Messages / Gemini），单次 JSON 解析完成提取与脱敏。
#[must_use]
pub fn extract_non_stream(
    ingress: Ingress,
    raw_body: &[u8],
    max_body_bytes: usize,
) -> CapturedResponse {
    let Ok(mut val) = serde_json::from_slice::<Value>(raw_body) else {
        let lossy = String::from_utf8_lossy(raw_body);
        let (response_body, truncated) = truncate_utf8(&lossy, max_body_bytes);
        return CapturedResponse {
            response_body,
            truncated,
            ..Default::default()
        };
    };

    let mut text = String::new();
    let mut reasoning = String::new();
    let mut slots: BTreeMap<usize, ToolSlot> = BTreeMap::new();
    let mut truncated = false;

    match ingress {
        Ingress::OpenAi => {
            if let Some(msg) = val.pointer("/choices/0/message") {
                extract_chat_message(
                    msg,
                    max_body_bytes,
                    &mut text,
                    &mut reasoning,
                    &mut slots,
                    &mut truncated,
                );
            }
        }
        Ingress::Responses | Ingress::ResponsesCompact => {
            if let Some(items) = val.get("output").and_then(Value::as_array) {
                extract_responses_items(
                    items,
                    max_body_bytes,
                    &mut text,
                    &mut reasoning,
                    &mut slots,
                    &mut truncated,
                );
            }
        }
        Ingress::Anthropic => {
            if let Some(blocks) = val.get("content").and_then(Value::as_array) {
                extract_anthropic_blocks(
                    blocks,
                    max_body_bytes,
                    &mut text,
                    &mut reasoning,
                    &mut slots,
                    &mut truncated,
                );
            }
        }
        Ingress::Gemini => {
            if let Some(parts) = val
                .pointer("/candidates/0/content/parts")
                .and_then(Value::as_array)
            {
                extract_gemini_parts(
                    parts,
                    max_body_bytes,
                    &mut text,
                    &mut reasoning,
                    &mut slots,
                    &mut truncated,
                );
            }
        }
    }

    let tool_calls = serialize_tool_slots(&slots, max_body_bytes, &mut truncated);
    sanitize_json_value(&mut val);
    let (response_body, body_truncated) = serialize_value_capped(&val, max_body_bytes);
    truncated |= body_truncated;
    CapturedResponse {
        response_body,
        response_text: text,
        reasoning_text: reasoning,
        tool_calls,
        truncated,
    }
}

fn extract_chat_message(
    msg: &Value,
    max_bytes: usize,
    text: &mut String,
    reasoning: &mut String,
    slots: &mut BTreeMap<usize, ToolSlot>,
    truncated: &mut bool,
) {
    if let Some(c) = msg.get("content").and_then(Value::as_str) {
        push_capped(text, c, max_bytes, truncated);
    }
    if let Some(r) = msg
        .get("reasoning_content")
        .or_else(|| msg.get("reasoning"))
        .and_then(Value::as_str)
    {
        push_capped(reasoning, r, max_bytes, truncated);
    }
    if let Some(calls) = msg.get("tool_calls").and_then(Value::as_array) {
        for (idx, call) in calls.iter().enumerate() {
            slots.insert(
                idx,
                ToolSlot {
                    id: call
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                    name: call
                        .pointer("/function/name")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                    arguments: call
                        .pointer("/function/arguments")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                },
            );
        }
    }
}

fn extract_anthropic_blocks(
    blocks: &[Value],
    max_bytes: usize,
    text: &mut String,
    reasoning: &mut String,
    slots: &mut BTreeMap<usize, ToolSlot>,
    truncated: &mut bool,
) {
    for (idx, block) in blocks.iter().enumerate() {
        match block.get("type").and_then(Value::as_str) {
            Some("text") => {
                if let Some(t) = block.get("text").and_then(Value::as_str) {
                    push_capped(text, t, max_bytes, truncated);
                }
            }
            Some("thinking") => {
                if let Some(t) = block.get("thinking").and_then(Value::as_str) {
                    push_capped(reasoning, t, max_bytes, truncated);
                }
            }
            Some("tool_use") => {
                slots.insert(
                    idx,
                    ToolSlot {
                        id: block
                            .get("id")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned(),
                        name: block
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned(),
                        arguments: block
                            .get("input")
                            .map_or_else(String::new, Value::to_string),
                    },
                );
            }
            _ => {}
        }
    }
}

fn extract_responses_items(
    items: &[Value],
    max_bytes: usize,
    text: &mut String,
    reasoning: &mut String,
    slots: &mut BTreeMap<usize, ToolSlot>,
    truncated: &mut bool,
) {
    for (idx, item) in items.iter().enumerate() {
        match item.get("type").and_then(Value::as_str) {
            Some("message") => {
                if let Some(parts) = item.get("content").and_then(Value::as_array) {
                    for part in parts {
                        if let Some(t) = part.get("text").and_then(Value::as_str) {
                            push_capped(text, t, max_bytes, truncated);
                        }
                    }
                }
            }
            Some("reasoning") => {
                if let Some(summary) = item.get("summary").and_then(Value::as_array) {
                    for s in summary {
                        if let Some(t) = s.get("text").and_then(Value::as_str) {
                            push_capped(reasoning, t, max_bytes, truncated);
                        }
                    }
                }
            }
            Some("function_call") => {
                slots.insert(
                    idx,
                    ToolSlot {
                        id: item
                            .get("call_id")
                            .or_else(|| item.get("id"))
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned(),
                        name: item
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned(),
                        arguments: item
                            .get("arguments")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned(),
                    },
                );
            }
            _ => {}
        }
    }
}

fn extract_gemini_parts(
    parts: &[Value],
    max_bytes: usize,
    text: &mut String,
    reasoning: &mut String,
    slots: &mut BTreeMap<usize, ToolSlot>,
    truncated: &mut bool,
) {
    for (idx, part) in parts.iter().enumerate() {
        if let Some(t) = part.get("text").and_then(Value::as_str) {
            if part.get("thought").and_then(Value::as_bool) == Some(true) {
                push_capped(reasoning, t, max_bytes, truncated);
            } else {
                push_capped(text, t, max_bytes, truncated);
            }
        }
        if let Some(fc) = part.get("functionCall") {
            slots.insert(
                idx,
                ToolSlot {
                    id: String::new(),
                    name: fc
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                    arguments: fc.get("args").map_or_else(String::new, Value::to_string),
                },
            );
        }
    }
}

/// 流式响应增量拼装器：单流严格受限于 `max_body_bytes`，绝不无限增长内存。
pub struct StreamCollector {
    ingress: Ingress,
    max_bytes: usize,
    text: String,
    reasoning: String,
    slots: BTreeMap<usize, ToolSlot>,
    truncated: bool,
}

impl StreamCollector {
    #[must_use]
    pub fn new(ingress: Ingress, max_bytes: usize) -> Self {
        Self {
            ingress,
            max_bytes,
            text: String::new(),
            reasoning: String::new(),
            slots: BTreeMap::new(),
            truncated: false,
        }
    }

    pub fn push(&mut self, raw: &str) {
        let Ok(v) = serde_json::from_str::<Value>(raw) else {
            return;
        };
        match self.ingress {
            Ingress::OpenAi => self.push_chat(&v),
            Ingress::Responses | Ingress::ResponsesCompact => self.push_responses(&v),
            Ingress::Anthropic => self.push_messages(&v),
            Ingress::Gemini => self.push_gemini(&v),
        }
    }

    fn push_chat(&mut self, v: &Value) {
        let Some(delta) = v.pointer("/choices/0/delta") else {
            return;
        };
        if let Some(c) = delta.get("content").and_then(Value::as_str) {
            push_capped(&mut self.text, c, self.max_bytes, &mut self.truncated);
        }
        if let Some(r) = delta
            .get("reasoning_content")
            .or_else(|| delta.get("reasoning"))
            .and_then(Value::as_str)
        {
            push_capped(&mut self.reasoning, r, self.max_bytes, &mut self.truncated);
        }
        if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
            for (pos, call) in calls.iter().enumerate() {
                let idx = call
                    .get("index")
                    .and_then(Value::as_u64)
                    .and_then(|n| usize::try_from(n).ok())
                    .unwrap_or(pos);
                let slot = self.slots.entry(idx).or_default();
                if let Some(id) = call.get("id").and_then(Value::as_str)
                    && !id.is_empty()
                {
                    id.clone_into(&mut slot.id);
                }
                if let Some(name) = call.pointer("/function/name").and_then(Value::as_str) {
                    slot.name.push_str(name);
                }
                if let Some(args) = call.pointer("/function/arguments").and_then(Value::as_str) {
                    push_capped(
                        &mut slot.arguments,
                        args,
                        self.max_bytes,
                        &mut self.truncated,
                    );
                }
            }
        }
    }

    fn push_responses(&mut self, v: &Value) {
        match v.get("type").and_then(Value::as_str).unwrap_or_default() {
            "response.output_text.delta" => {
                if let Some(d) = v.get("delta").and_then(Value::as_str) {
                    push_capped(&mut self.text, d, self.max_bytes, &mut self.truncated);
                }
            }
            "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => {
                if let Some(d) = v.get("delta").and_then(Value::as_str) {
                    push_capped(&mut self.reasoning, d, self.max_bytes, &mut self.truncated);
                }
            }
            "response.output_item.added" | "response.output_item.done" => {
                if v.pointer("/item/type").and_then(Value::as_str) == Some("function_call") {
                    let idx = v
                        .get("output_index")
                        .and_then(Value::as_u64)
                        .and_then(|n| usize::try_from(n).ok())
                        .unwrap_or(0);
                    let slot = self.slots.entry(idx).or_default();
                    if let Some(id) = v
                        .pointer("/item/call_id")
                        .or_else(|| v.pointer("/item/id"))
                        .and_then(Value::as_str)
                    {
                        id.clone_into(&mut slot.id);
                    }
                    if let Some(name) = v.pointer("/item/name").and_then(Value::as_str) {
                        name.clone_into(&mut slot.name);
                    }
                }
            }
            "response.function_call_arguments.delta" => {
                let idx = v
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .and_then(|n| usize::try_from(n).ok())
                    .unwrap_or(0);
                if let Some(d) = v.get("delta").and_then(Value::as_str) {
                    let slot = self.slots.entry(idx).or_default();
                    push_capped(&mut slot.arguments, d, self.max_bytes, &mut self.truncated);
                }
            }
            _ => {}
        }
    }

    fn push_messages(&mut self, v: &Value) {
        match v.get("type").and_then(Value::as_str).unwrap_or_default() {
            "content_block_start" => {
                let idx = v
                    .get("index")
                    .and_then(Value::as_u64)
                    .and_then(|n| usize::try_from(n).ok())
                    .unwrap_or(0);
                if v.pointer("/content_block/type").and_then(Value::as_str) == Some("tool_use") {
                    let slot = self.slots.entry(idx).or_default();
                    if let Some(id) = v.pointer("/content_block/id").and_then(Value::as_str) {
                        id.clone_into(&mut slot.id);
                    }
                    if let Some(name) = v.pointer("/content_block/name").and_then(Value::as_str) {
                        name.clone_into(&mut slot.name);
                    }
                }
            }
            "content_block_delta" => {
                let idx = v
                    .get("index")
                    .and_then(Value::as_u64)
                    .and_then(|n| usize::try_from(n).ok())
                    .unwrap_or(0);
                match v.pointer("/delta/type").and_then(Value::as_str) {
                    Some("text_delta") => {
                        if let Some(t) = v.pointer("/delta/text").and_then(Value::as_str) {
                            push_capped(&mut self.text, t, self.max_bytes, &mut self.truncated);
                        }
                    }
                    Some("thinking_delta") => {
                        if let Some(t) = v.pointer("/delta/thinking").and_then(Value::as_str) {
                            push_capped(
                                &mut self.reasoning,
                                t,
                                self.max_bytes,
                                &mut self.truncated,
                            );
                        }
                    }
                    Some("input_json_delta") => {
                        if let Some(p) = v.pointer("/delta/partial_json").and_then(Value::as_str) {
                            let slot = self.slots.entry(idx).or_default();
                            push_capped(
                                &mut slot.arguments,
                                p,
                                self.max_bytes,
                                &mut self.truncated,
                            );
                        }
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }

    fn push_gemini(&mut self, v: &Value) {
        if let Some(parts) = v
            .pointer("/candidates/0/content/parts")
            .and_then(Value::as_array)
        {
            extract_gemini_parts(
                parts,
                self.max_bytes,
                &mut self.text,
                &mut self.reasoning,
                &mut self.slots,
                &mut self.truncated,
            );
        }
    }

    #[must_use]
    pub fn finish(mut self) -> CapturedResponse {
        let tool_calls = serialize_tool_slots(&self.slots, self.max_bytes, &mut self.truncated);
        let summary = json!({
            "stream": true,
            "text": self.text,
            "reasoning": self.reasoning,
            "tool_calls": if tool_calls.is_empty() {
                Value::Array(vec![])
            } else {
                serde_json::from_str(&tool_calls).unwrap_or_else(|_| Value::Array(vec![]))
            }
        })
        .to_string();
        let (response_body, body_trunc) = truncate_utf8(&summary, self.max_bytes);
        CapturedResponse {
            response_body,
            response_text: self.text,
            reasoning_text: self.reasoning,
            tool_calls,
            truncated: self.truncated || body_trunc,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stream_collector_assembles_chat_and_anthropic_events() {
        let mut chat = StreamCollector::new(Ingress::OpenAi, 4096);
        chat.push(r#"{"choices":[{"delta":{"reasoning_content":"先算","content":"你好"}}]}"#);
        chat.push(r#"{"choices":[{"delta":{"content":"世界","tool_calls":[{"index":0,"id":"call_1","function":{"name":"calc","arguments":"{\"x\":1}"}}]}}]}"#);
        let out = chat.finish();
        assert_eq!(out.reasoning_text, "先算");
        assert_eq!(out.response_text, "你好世界");
        assert!(out.tool_calls.contains("\"name\":\"calc\""));

        let mut msg = StreamCollector::new(Ingress::Anthropic, 4096);
        msg.push(r#"{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"step 1"}}"#);
        msg.push(
            r#"{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"42"}}"#,
        );
        let out2 = msg.finish();
        assert_eq!(out2.reasoning_text, "step 1");
        assert_eq!(out2.response_text, "42");
    }

    #[test]
    fn extract_non_stream_parses_once_and_redacts_response_media() {
        let big_b64 = "C".repeat(1024);
        let payload = json!({
            "choices": [{
                "message": {
                    "content": "完成",
                    "reasoning_content": "先想一步",
                    "tool_calls": [{
                        "id": "call_9",
                        "function": {"name": "lookup", "arguments": "{\"q\":\"x\"}"}
                    }]
                }
            }],
            "attachment": format!("data:image/png;base64,{big_b64}")
        });
        let out = extract_non_stream(
            Ingress::OpenAi,
            &serde_json::to_vec(&payload).unwrap(),
            4096,
        );
        assert_eq!(out.response_text, "完成");
        assert_eq!(out.reasoning_text, "先想一步");
        assert!(out.tool_calls.contains("\"name\":\"lookup\""));
        assert!(out.response_body.contains("[base64 image/png omitted"));
        assert!(!out.response_body.contains(&big_b64));
    }
}
