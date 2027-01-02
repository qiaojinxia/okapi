use super::*;
use crate::types::ChatEvent;

#[test]
fn chat_request_maps_system_tools_multimodal_reasoning_and_json_schema() {
    let req = json!({
        "model": "gpt-5",
        "messages": [
            {"role": "system", "content": "Be concise."},
            {"role": "user", "content": [
                {"type": "text", "text": "What is in this image?"},
                {"type": "image_url", "image_url": {"url": "https://example.com/a.png", "detail": "high"}}
            ]},
            {"role": "assistant", "content": null, "tool_calls": [{
                "id": "call_1",
                "type": "function",
                "function": {"name": "lookup", "arguments": "{\"q\":\"cat\"}"}
            }]},
            {"role": "tool", "tool_call_id": "call_1", "content": "orange tabby"}
        ],
        "max_completion_tokens": 512,
        "temperature": 0.2,
        "reasoning_effort": "high",
        "response_format": {
            "type": "json_schema",
            "json_schema": {
                "name": "answer",
                "strict": true,
                "schema": {"type": "object", "properties": {"label": {"type": "string"}}}
            }
        },
        "tools": [{
            "type": "function",
            "function": {
                "name": "lookup",
                "description": "Search catalog",
                "parameters": {"type": "object", "properties": {"q": {"type": "string"}}}
            }
        }],
        "tool_choice": {"type": "function", "function": {"name": "lookup"}},
        "parallel_tool_calls": false,
        "stream": true,
        "stream_options": {"include_usage": true}
    });

    let out = request_chat_to_responses_value(&req, "gpt-5-upstream").unwrap();
    assert_eq!(out["model"], "gpt-5-upstream");
    assert!(
        out.get("instructions").is_none(),
        "leading system prompt stays inside input as developer message for GPT-6.2+ caching"
    );
    assert_eq!(out["max_output_tokens"], 512);
    assert_eq!(out["temperature"], 0.2);
    assert_eq!(out["reasoning"]["effort"], "high");
    assert_eq!(out["stream"], true);
    assert!(out.get("stream_options").is_none());
    assert_eq!(out["text"]["format"]["type"], "json_schema");
    assert_eq!(out["text"]["format"]["name"], "answer");
    assert_eq!(out["text"]["format"]["strict"], true);
    assert_eq!(out["tools"][0]["type"], "function");
    assert_eq!(out["tools"][0]["name"], "lookup");
    assert_eq!(
        out["tool_choice"],
        json!({"type": "function", "name": "lookup"})
    );
    assert_eq!(out["parallel_tool_calls"], false);

    let input = out["input"].as_array().unwrap();
    assert_eq!(input.len(), 4);
    assert_eq!(input[0]["type"], "message");
    assert_eq!(input[0]["role"], "developer");
    assert_eq!(input[0]["content"][0]["type"], "input_text");
    assert_eq!(input[0]["content"][0]["text"], "Be concise.");
    assert_eq!(input[1]["role"], "user");
    assert_eq!(input[1]["content"][0]["type"], "input_text");
    assert_eq!(input[1]["content"][1]["type"], "input_image");
    assert_eq!(
        input[1]["content"][1]["image_url"],
        "https://example.com/a.png"
    );
    assert_eq!(input[2]["type"], "function_call");
    assert_eq!(input[2]["call_id"], "call_1");
    assert_eq!(input[3]["type"], "function_call_output");
    assert_eq!(input[3]["call_id"], "call_1");
    assert_eq!(input[3]["output"], "orange tabby");
}

/// 工具没写 `strict`：Chat 当 false，Responses 会尽量改成严格模式，所以转换时明写 false；写了的照旧。
/// Claude / Gemini 客户端两跳转来的一律 false：Claude 的严格模式允许可选字段，照搬 true 会被 OpenAI 拒。
#[test]
fn tools_without_strict_are_sent_as_explicitly_non_strict() {
    use crate::convert::registry::{ConvertContext, lookup_by_name};

    let schema = json!({"type": "object", "properties": {"q": {"type": "string"}, "limit": {"type": "integer"}},
        "required": ["q"]});
    let convert = |spec: &str, req: &Value| -> Vec<Value> {
        let ctx = ConvertContext {
            upstream_model: "gpt-6-astra",
            completion_cap: 4096,
            stream: false,
        };
        let out = lookup_by_name(spec)
            .unwrap()
            .convert_request(req, &ctx)
            .unwrap();
        let tools = out["tools"].as_array().unwrap();
        assert!(
            tools.iter().all(|tool| tool["parameters"] == schema),
            "可选字段原样保留：{tools:?}"
        );
        tools.iter().map(|tool| tool["strict"].clone()).collect()
    };

    let chat_tool = |strict: Option<Value>| {
        let mut function = json!({"name": "lookup", "parameters": schema});
        if let Some(strict) = strict {
            function["strict"] = strict;
        }
        json!({"type": "function", "function": function})
    };
    let chat = json!({"model": "m", "messages": [{"role": "user", "content": "hi"}], "tools": [
        chat_tool(None),
        chat_tool(Some(Value::Null)),
        chat_tool(Some(json!(false))),
        chat_tool(Some(json!(true))),
    ]});
    assert_eq!(
        convert("openai_to_responses", &chat),
        [json!(false), json!(false), json!(false), json!(true)]
    );

    let claude = json!({"model": "m", "max_tokens": 64, "messages": [{"role": "user", "content": "hi"}],
    "tools": [
        {"name": "lookup", "input_schema": schema},
        {"name": "strict_lookup", "input_schema": schema, "strict": true},
    ]});
    assert_eq!(
        convert("anthropic_to_responses", &claude),
        [json!(false), json!(false)]
    );

    let gemini = json!({"contents": [{"role": "user", "parts": [{"text": "hi"}]}],
        "tools": [{"functionDeclarations": [{"name": "lookup", "parameters": schema}]}]});
    assert_eq!(convert("gemini_to_responses", &gemini), [json!(false)]);
}

#[test]
fn rejects_multi_choice_and_unknown_content_parts() {
    let multi = json!({"model": "x", "n": 2, "messages": [{"role": "user", "content": "hi"}]});
    assert!(matches!(
        request_chat_to_responses_value(&multi, "x"),
        Err(UpstreamError::Build(msg)) if msg == "unsupported_content:n"
    ));

    let bad_part = json!({
        "model": "x",
        "messages": [{"role": "user", "content": [{"type": "video_frame", "url": "x"}]}]
    });
    assert!(matches!(
        request_chat_to_responses_value(&bad_part, "x"),
        Err(UpstreamError::Build(msg)) if msg == "unsupported_content:video_frame"
    ));
}

#[test]
fn non_stream_response_preserves_text_reasoning_tool_calls_and_usage() {
    let body = Bytes::from(
        json!({
            "id": "resp_123",
            "object": "response",
            "created_at": 1_700_000_000,
            "model": "gpt-5",
            "status": "completed",
            "output": [
                {
                    "type": "reasoning",
                    "id": "rs_1",
                    "summary": [{"type": "summary_text", "text": "thinking step"}]
                },
                {
                    "type": "message",
                    "id": "msg_1",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "Checking weather."}]
                },
                {
                    "type": "function_call",
                    "id": "fc_1",
                    "call_id": "call_weather",
                    "name": "get_weather",
                    "arguments": "{\"city\":\"Tokyo\"}"
                }
            ],
            "usage": {
                "input_tokens": 100,
                "output_tokens": 40,
                "total_tokens": 140,
                "input_tokens_details": {"cached_tokens": 60},
                "output_tokens_details": {"reasoning_tokens": 15}
            }
        })
        .to_string(),
    );
    let (chat_bytes, probe) = response_responses_to_chat(&body, "fallback").unwrap();
    let chat: Value = serde_json::from_slice(&chat_bytes).unwrap();
    assert_eq!(chat["id"], "resp_123");
    assert_eq!(chat["object"], "chat.completion");
    assert_eq!(chat["model"], "gpt-5");
    assert_eq!(chat["choices"][0]["finish_reason"], "tool_calls");
    assert_eq!(
        chat["choices"][0]["message"]["content"],
        "Checking weather."
    );
    assert_eq!(
        chat["choices"][0]["message"]["reasoning_content"],
        "thinking step"
    );
    assert_eq!(
        chat["choices"][0]["message"]["tool_calls"][0]["id"],
        "call_weather"
    );
    assert_eq!(
        chat["choices"][0]["message"]["tool_calls"][0]["function"]["name"],
        "get_weather"
    );
    assert_eq!(chat["usage"]["prompt_tokens"], 100);
    assert_eq!(chat["usage"]["completion_tokens"], 40);
    assert_eq!(chat["usage"]["prompt_tokens_details"]["cached_tokens"], 60);
    assert_eq!(
        chat["usage"]["completion_tokens_details"]["reasoning_tokens"],
        15
    );
    let u = probe.unwrap().to_token_usage().unwrap();
    assert_eq!(u.prompt_tokens, 100);
    assert_eq!(u.completion_tokens, 40);
    assert_eq!(u.cached_tokens, 60);
    assert_eq!(u.reasoning_tokens, 15);
}

#[test]
fn stream_conversion_emits_text_reasoning_tool_calls_usage_and_single_done() {
    let raw_events = [
        (
            "response.created",
            json!({"type": "response.created", "response": {"id": "resp_s1", "created_at": 1_700_000_001, "model": "gpt-5"}}),
        ),
        (
            "response.reasoning_summary_text.delta",
            json!({"type": "response.reasoning_summary_text.delta", "item_id": "rs_1", "delta": "plan"}),
        ),
        (
            "response.output_text.delta",
            json!({"type": "response.output_text.delta", "item_id": "msg_1", "delta": "Hello "}),
        ),
        (
            "response.output_text.delta",
            json!({"type": "response.output_text.delta", "item_id": "msg_1", "delta": "world"}),
        ),
        (
            "response.output_item.added",
            json!({"type": "response.output_item.added", "output_index": 2, "item": {"type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "ping", "arguments": ""}}),
        ),
        (
            "response.function_call_arguments.delta",
            json!({"type": "response.function_call_arguments.delta", "item_id": "fc_1", "output_index": 2, "delta": "{\"a\":1}"}),
        ),
        (
            "response.completed",
            json!({
                "type": "response.completed",
                "response": {
                    "id": "resp_s1",
                    "created_at": 1_700_000_001,
                    "model": "gpt-5",
                    "status": "completed",
                    "usage": {"input_tokens": 12, "output_tokens": 8, "total_tokens": 20}
                }
            }),
        ),
    ];

    let mut conv = ResponsesStreamToChat::new("fallback");
    let mut emitted = Vec::new();
    for (name, payload) in raw_events {
        for ev in crate::responses::parse_event(name, &payload.to_string()) {
            emitted.extend(conv.step(Ok(ev)));
        }
    }

    let done_count = emitted
        .iter()
        .filter(|e| matches!(e, Ok(ChatEvent::Done)))
        .count();
    assert_eq!(
        done_count, 1,
        "completed + trailing parse_event Done should emit exactly one Done"
    );

    let mut text = String::new();
    let mut reasoning = String::new();
    let mut tool_args = String::new();
    let mut finish_reason = None;
    let mut seen_usage = None;
    for item in emitted {
        if let Ok(ChatEvent::Data { raw, usage, .. }) = item {
            if usage.is_some() {
                seen_usage = usage;
            }
            let v: Value = serde_json::from_str(&raw).unwrap();
            if let Some(d) = v
                .pointer("/choices/0/delta/content")
                .and_then(Value::as_str)
            {
                text.push_str(d);
            }
            if let Some(r) = v
                .pointer("/choices/0/delta/reasoning_content")
                .and_then(Value::as_str)
            {
                reasoning.push_str(r);
            }
            if let Some(a) = v
                .pointer("/choices/0/delta/tool_calls/0/function/arguments")
                .and_then(Value::as_str)
            {
                tool_args.push_str(a);
            }
            if let Some(f) = v
                .pointer("/choices/0/finish_reason")
                .and_then(Value::as_str)
            {
                finish_reason = Some(f.to_owned());
            }
        }
    }
    assert_eq!(reasoning, "plan");
    assert_eq!(text, "Hello world");
    assert_eq!(tool_args, "{\"a\":1}");
    assert_eq!(finish_reason.as_deref(), Some("tool_calls"));
    let u = seen_usage.unwrap().to_token_usage().unwrap();
    assert_eq!((u.prompt_tokens, u.completion_tokens), (12, 8));
}

#[test]
fn anthropic_messages_composes_cleanly_to_responses_and_back() {
    let anthropic_req = json!({
        "model": "claude-sonnet-4-5",
        "max_tokens": 256,
        "system": "You are helpful.",
        "messages": [{"role": "user", "content": "Say hi"}],
        "stream": true
    });
    let chat_req = crate::convert::anthropic_to_openai::request_anthropic_to_openai_value(
        &anthropic_req,
        "gpt-5-codex",
    )
    .unwrap();
    let resp_req = request_chat_to_responses_value(&chat_req, "gpt-5-codex").unwrap();
    assert_eq!(resp_req["model"], "gpt-5-codex");
    assert!(resp_req.get("instructions").is_none());
    assert_eq!(resp_req["input"][0]["role"], "developer");
    assert_eq!(
        resp_req["input"][0]["content"][0]["text"],
        "You are helpful."
    );
    assert_eq!(resp_req["max_output_tokens"], 256);
    assert_eq!(resp_req["stream"], true);
    assert_eq!(resp_req["input"][1]["role"], "user");
    assert_eq!(resp_req["input"][1]["content"][0]["text"], "Say hi");

    // Stream back: Responses -> Chat -> Anthropic Messages SSE
    let mut r2c = ResponsesStreamToChat::new("gpt-5-codex");
    let mut c2a = crate::convert::anthropic_to_openai::OaiStreamToAnthropic::new("gpt-5-codex");
    let mut anthropic_events = Vec::new();
    for (name, payload) in [
        (
            "response.created",
            json!({"type": "response.created", "response": {"id": "resp_a1", "created_at": 1_700_000_002, "model": "gpt-5-codex"}}),
        ),
        (
            "response.output_text.delta",
            json!({"type": "response.output_text.delta", "item_id": "m1", "delta": "Hi there!"}),
        ),
        (
            "response.completed",
            json!({"type": "response.completed", "response": {"id": "resp_a1", "status": "completed", "usage": {"input_tokens": 5, "output_tokens": 3}}}),
        ),
    ] {
        for ev in crate::responses::parse_event(name, &payload.to_string()) {
            for chat_ev in r2c.step(Ok(ev)) {
                anthropic_events.extend(c2a.step(chat_ev));
            }
        }
    }
    let saw_text = anthropic_events.iter().any(|item| {
        matches!(item, Ok(ChatEvent::Data { raw, event: Some(ev), .. }) if ev == "content_block_delta" && raw.contains("Hi there!"))
    });
    let saw_stop = anthropic_events.iter().any(
        |item| matches!(item, Ok(ChatEvent::Data { event: Some(ev), .. }) if ev == "message_stop"),
    );
    assert!(saw_text, "expected Anthropic content_block_delta");
    assert!(saw_stop, "expected Anthropic message_stop");
}

/// Claude 客户端经 Responses 上游（ChatGPT 订阅）多轮：上一轮的推理密文进 thinking 签名，
/// 下一轮原样带回成 Responses 推理项；别家的签名不带。
#[test]
// 去程、直落 Chat、非流式回程、流式回程是同一份密文的一圈，拆开要各自重建上下文
#[allow(clippy::too_many_lines)]
fn reasoning_ciphertext_round_trips_through_anthropic_thinking_signatures() {
    const CIPHER: &str = "gAAAAABpZ_ciphertext";
    let anthropic_req = json!({
        "model": "gpt-6-astra",
        "max_tokens": 256,
        "messages": [
            {"role": "user", "content": "hi"},
            {"role": "assistant", "content": [
                {"type": "thinking", "thinking": "plan", "signature": CIPHER},
                {"type": "thinking", "thinking": "claude", "signature": "EqQBCkgIBxAB"},
                {"type": "text", "text": "hello"},
                {"type": "tool_use", "id": "call_1", "name": "ls", "input": {}}
            ]},
            {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "call_1", "content": "a.txt"}
            ]}
        ]
    });
    let chat_req = crate::convert::anthropic_to_openai::request_anthropic_to_openai_value(
        &anthropic_req,
        "gpt-6-astra",
    )
    .unwrap();
    let resp_req = request_chat_to_responses_value(&chat_req, "gpt-6-astra").unwrap();
    let kinds: Vec<_> = resp_req["input"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["type"].as_str().unwrap_or("message"))
        .collect();
    assert_eq!(
        kinds,
        [
            "message",
            "reasoning",
            "message",
            "function_call",
            "function_call_output"
        ],
        "推理项排在它产出的回答与工具调用之前"
    );
    assert_eq!(
        resp_req["input"][1],
        json!({"type": "reasoning", "summary": [], "encrypted_content": CIPHER}),
        "只带 OpenAI 密文，Claude 的签名不送"
    );

    // Anthropic → Chat 直接落 Chat 上游：密文不外带
    let to_chat = crate::convert::registry::lookup(
        crate::registry::ApiFormat::Messages,
        crate::registry::ApiFormat::ChatCompletions,
    )
    .unwrap()
    .convert_request(
        &anthropic_req,
        &crate::convert::registry::ConvertContext {
            upstream_model: "gpt-x",
            completion_cap: 256,
            stream: false,
        },
    )
    .unwrap();
    assert!(
        !to_chat
            .to_string()
            .contains(super::super::REASONING_DETAILS),
        "{to_chat}"
    );

    // 非流式回程：Responses → Chat → Anthropic，密文成了 thinking 签名
    let resp = json!({
        "id": "resp_1", "model": "gpt-6-astra", "status": "completed",
        "output": [
            {"type": "reasoning", "id": "rs_1", "summary": [{"type": "summary_text", "text": "think"}],
             "encrypted_content": CIPHER},
            {"type": "message", "id": "m1", "content": [{"type": "output_text", "text": "done"}]}
        ],
        "usage": {"input_tokens": 3, "output_tokens": 2, "total_tokens": 5}
    });
    let (chat, _) =
        response_responses_to_chat(&Bytes::from(resp.to_string()), "gpt-6-astra").unwrap();
    let chat_value: Value = serde_json::from_slice(&chat).unwrap();
    assert_eq!(
        chat_value["choices"][0]["message"]["reasoning_details"][0]["data"],
        CIPHER
    );
    let (anthropic, _) =
        crate::convert::anthropic_to_openai::response_openai_to_anthropic(&chat).unwrap();
    let anthropic: Value = serde_json::from_slice(&anthropic).unwrap();
    assert_eq!(
        anthropic["content"][0],
        json!({"type": "thinking", "thinking": "think", "signature": CIPHER})
    );
    assert_eq!(anthropic["content"][1]["text"], "done");

    // 流式回程：密文在推理项收尾时到，成为这块 thinking 的 signature_delta；只有密文的那条不算产出
    let mut r2c = ResponsesStreamToChat::new("gpt-6-astra");
    let mut c2a = crate::convert::anthropic_to_openai::OaiStreamToAnthropic::new("gpt-6-astra");
    let mut events = Vec::new();
    for (name, payload) in [
        (
            "response.created",
            json!({"type": "response.created", "response": {"id": "resp_2", "model": "gpt-6-astra"}}),
        ),
        (
            "response.reasoning_summary_text.delta",
            json!({"type": "response.reasoning_summary_text.delta", "item_id": "rs_2", "delta": "think"}),
        ),
        (
            "response.output_item.done",
            json!({"type": "response.output_item.done", "output_index": 0, "item": {
                "type": "reasoning", "id": "rs_2",
                "summary": [{"type": "summary_text", "text": "think"}],
                "encrypted_content": CIPHER}}),
        ),
        (
            "response.output_text.delta",
            json!({"type": "response.output_text.delta", "item_id": "m2", "delta": "done"}),
        ),
        (
            "response.completed",
            json!({"type": "response.completed", "response": {"id": "resp_2", "status": "completed",
                "usage": {"input_tokens": 3, "output_tokens": 2}}}),
        ),
    ] {
        for ev in crate::responses::parse_event(name, &payload.to_string()) {
            for chat_ev in r2c.step(Ok(ev)) {
                if let Ok(ChatEvent::Data {
                    raw, has_output, ..
                }) = &chat_ev
                    && raw.contains(CIPHER)
                {
                    assert!(!has_output, "只有密文的增量不算产出");
                }
                events.extend(c2a.step(chat_ev));
            }
        }
    }
    let shapes: Vec<String> = events
        .iter()
        .filter_map(|item| match item {
            Ok(ChatEvent::Data { raw, .. }) => {
                let v: Value = serde_json::from_str(raw).ok()?;
                let kind = v["type"].as_str()?.to_owned();
                let detail = v
                    .pointer("/delta/type")
                    .or_else(|| v.pointer("/content_block/type"))
                    .and_then(Value::as_str)
                    .map_or(String::new(), |d| format!(":{d}"));
                Some(format!("{kind}{detail}@{}", v["index"]))
            }
            _ => None,
        })
        .collect();
    assert_eq!(
        shapes,
        [
            "message_start@null",
            "content_block_start:thinking@0",
            "content_block_delta:thinking_delta@0",
            "content_block_delta:signature_delta@0",
            "content_block_stop@0",
            "content_block_start:text@1",
            "content_block_delta:text_delta@1",
            "content_block_stop@1",
            "message_delta@null",
            "message_stop@null",
        ]
    );
    assert!(events.iter().any(|item| matches!(
        item,
        Ok(ChatEvent::Data { raw, .. }) if raw.contains("signature_delta") && raw.contains(CIPHER)
    )));
}

#[test]
fn assistant_phase_round_trips_through_chat_stream_and_non_stream() {
    // 1. Inbound Chat → Responses replays assistant `phase` onto the Responses message item.
    let chat_req = json!({
        "model": "gpt-6.3-astra",
        "messages": [
            {"role": "system", "content": "rules"},
            {"role": "user", "content": "hi"},
            {"role": "assistant", "content": "checking", "phase": "commentary", "tool_calls": [{
                "id": "call_1",
                "type": "function",
                "function": {"name": "ls", "arguments": "{}"}
            }]},
            {"role": "tool", "tool_call_id": "call_1", "content": "ok"},
            {"role": "assistant", "content": "done", "phase": "final_answer"},
            {"role": "user", "content": "next"}
        ]
    });
    let resp_req = request_chat_to_responses_value(&chat_req, "gpt-6.3-astra").unwrap();
    let input = resp_req["input"].as_array().unwrap();
    assert_eq!(input[0]["role"], "developer");
    assert!(input[0].get("phase").is_none());
    assert_eq!(input[2]["role"], "assistant");
    assert_eq!(input[2]["phase"], "commentary");
    assert_eq!(input[5]["role"], "assistant");
    assert_eq!(input[5]["phase"], "final_answer");

    // 2. Non-streaming Responses → Chat preserves `phase`.
    let non_stream = json!({
        "id": "resp_p1",
        "model": "gpt-6.3-astra",
        "status": "completed",
        "output": [{
            "type": "message",
            "id": "m1",
            "role": "assistant",
            "phase": "final_answer",
            "content": [{"type": "output_text", "text": "done"}]
        }]
    });
    let (chat_bytes, _) =
        response_responses_to_chat(&Bytes::from(non_stream.to_string()), "gpt-6.3-astra").unwrap();
    let chat_json: Value = serde_json::from_slice(&chat_bytes).unwrap();
    assert_eq!(chat_json["choices"][0]["message"]["phase"], "final_answer");

    // 3. Streaming Responses → Chat emits a metadata-only `phase` delta (`has_output = false`).
    let mut conv = ResponsesStreamToChat::new("gpt-6.3-astra");
    let mut saw_phase = None;
    for (name, payload) in [
        (
            "response.created",
            json!({"type": "response.created", "response": {"id": "resp_p2", "model": "gpt-6.3-astra"}}),
        ),
        (
            "response.output_text.delta",
            json!({"type": "response.output_text.delta", "item_id": "m2", "delta": "checking"}),
        ),
        (
            "response.output_item.done",
            json!({"type": "response.output_item.done", "output_index": 0, "item": {
                "type": "message",
                "id": "m2",
                "role": "assistant",
                "phase": "commentary",
                "content": [{"type": "output_text", "text": "checking"}]
            }}),
        ),
        (
            "response.completed",
            json!({"type": "response.completed", "response": {"id": "resp_p2", "status": "completed"}}),
        ),
    ] {
        for ev in crate::responses::parse_event(name, &payload.to_string()) {
            for item in conv.step(Ok(ev)) {
                if let Ok(ChatEvent::Data {
                    raw, has_output, ..
                }) = item
                {
                    let v: Value = serde_json::from_str(&raw).unwrap();
                    if let Some(p) = v.pointer("/choices/0/delta/phase").and_then(Value::as_str) {
                        assert!(!has_output, "phase metadata delta must not count as output");
                        saw_phase = Some(p.to_owned());
                    }
                }
            }
        }
    }
    assert_eq!(saw_phase.as_deref(), Some("commentary"));
}
