//! 协议方向转换（IMPLEMENTATION §4.1）：显式转换函数，不做统一 IR。
//! 文件按「请求方向」命名：`openai_to_anthropic` = OpenAI 协议客户端 → Anthropic 上游
//! （请求出向转换 + 响应/事件流回向转换打包在同一使用场景）。

pub mod anthropic_to_openai;
pub mod chat_to_responses;
pub mod field_loss;
pub mod gemini_to_openai;
pub mod openai_to_anthropic;
pub mod openai_to_gemini;
pub mod registry;
pub mod responses_to_chat;
pub mod thinking;
pub mod tool_loss;

pub(crate) mod claude_schema;
mod gemini_schema;
mod gemini_usage;

use crate::error::UpstreamError;
use serde_json::{Value, json};

/// OpenAI `tool_calls[].function.arguments`（JSON 字符串）→ 对端要求的对象形参数。
/// 空串按无参数。解析不出对象（典型是上一轮被 max_tokens 截断的调用）时把原文放进
/// `_raw_arguments`：换成 `{}` 会让模型以为当时没传参数，原文还在上下文里它才看得出断在哪。
pub(crate) fn tool_arguments(arguments: Option<&str>) -> Value {
    let raw = arguments.unwrap_or_default().trim();
    if raw.is_empty() {
        return json!({});
    }
    match serde_json::from_str::<Value>(raw) {
        Ok(value @ Value::Object(_)) => value,
        _ => json!({ "_raw_arguments": raw }),
    }
}

/// Anthropic `tool_use.input`（对象）→ OpenAI `function.arguments`（JSON 字符串）。缺省或 null
/// 按无参数 `{}`：空串不是合法 JSON，客户端 `JSON.parse` 会炸，上游也会拒。
pub(crate) fn tool_input_arguments(input: Option<&Value>) -> String {
    input
        .filter(|input| !input.is_null())
        .map_or_else(|| "{}".to_owned(), Value::to_string)
}

/// 一次要多条候选（OpenAI `n` / Gemini `candidateCount` 大于 1）：转换器两头都只搬第一条，
/// 放过去客户端会静默只拿到一条（预扣却按条数算）。跨方言时直接报 400，param = 字段名。
pub(crate) fn single_choice(value: Option<&Value>, field: &str) -> Result<(), UpstreamError> {
    if value.and_then(Value::as_u64).is_some_and(|n| n > 1) {
        return Err(unsupported_part(field));
    }
    Ok(())
}

/// 对端表达不了的 content part。直接报错而不是丢掉：丢掉后模型在看不到附件的情况下作答，
/// 整条 user turn 被丢时还会把上一条 assistant 当成预填接着写。网关把它映射成 400，param = part 类型。
pub(crate) fn unsupported_part(kind: &str) -> UpstreamError {
    UpstreamError::Build(format!("{UNSUPPORTED_CONTENT_PREFIX}{kind}"))
}

/// Chat 流的一条 data 行 → JSON。转换器得逐字段重组，解析不了就不知道丢了什么：
/// 按断流报错（与 Gemini 透传的 `gemini_chunk_json` 同理），不再当空对象悄悄吞掉一段文本。
/// 空行不是内容，跳过（`None`）。
pub(crate) fn chat_chunk(raw: &str) -> Option<Result<Value, UpstreamError>> {
    if raw.trim().is_empty() {
        return None;
    }
    Some(serde_json::from_str(raw).map_err(|_| UpstreamError::Stream("chat_chunk_json".into())))
}

/// 流式 `tool_calls` 分片的槽位上限（每个槽对应一个工具调用）。
pub(crate) const MAX_STREAM_TOOLS: usize = 128;

/// 流式 `tool_calls` 分片 → 槽位。兼容上游常省略 `index`（单工具时尤甚）：缺省时按 id 认槽，
/// 新 id 开新槽，没有 id 的续写最近一个槽。显式但非法（非整数 / 越界）的返回 `None`。
pub(crate) fn stream_tool_slot(call: &Value, ids: &mut Vec<String>) -> Option<usize> {
    let id = call
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty());
    let slot = match call.get("index") {
        Some(index) => usize::try_from(index.as_u64()?).ok()?,
        None => match id {
            Some(id) => ids.iter().position(|seen| seen == id).unwrap_or(ids.len()),
            None => ids.len().saturating_sub(1),
        },
    };
    if slot >= MAX_STREAM_TOOLS {
        return None;
    }
    if ids.len() <= slot {
        ids.resize(slot + 1, String::new());
    }
    if let Some(id) = id
        && ids[slot].is_empty()
    {
        id.clone_into(&mut ids[slot]);
    }
    Some(slot)
}

/// 从 OpenAI chat message / delta 提取推理文本：优先 `reasoning_content`（DeepSeek / OpenAI 兼容主流），
/// 缺失或为空时回退 `reasoning`（OpenRouter / 部分 vLLM 兼容上游）。
pub(crate) fn chat_reasoning_text(value: &Value) -> Option<&str> {
    ["reasoning_content", "reasoning"]
        .into_iter()
        .filter_map(|key| value.get(key).and_then(Value::as_str))
        .find(|text| !text.is_empty())
}

/// [`unsupported_part`] 的原因前缀，网关据此把构造失败映射成带 param 的 400。
pub const UNSUPPORTED_CONTENT_PREFIX: &str = "unsupported_content:";

#[cfg(test)]
mod chat_chunk_tests {
    use super::*;

    #[test]
    fn malformed_chat_chunks_fail_instead_of_vanishing() {
        assert!(chat_chunk("  ").is_none());
        assert!(matches!(chat_chunk(r#"{"id":"x"}"#), Some(Ok(_))));
        assert!(matches!(
            chat_chunk(r#"{"choices":[{"delta":{"content":"lost"#),
            Some(Err(UpstreamError::Stream(reason))) if reason == "chat_chunk_json"
        ));
    }
}
