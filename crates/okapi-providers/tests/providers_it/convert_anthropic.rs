//! openai_to_anthropic 转换 parity 用例（skill add-provider §6）：
//! 请求出向 / 非流式回向 / 事件流回向 / usage 与 cache 字段映射。

use bytes::Bytes;
use okapi_providers::ChatEvent;
use okapi_providers::anthropic::{AnthropicEvent, MetaScanner};
use okapi_providers::convert::openai_to_anthropic::{
    StreamState, request_openai_to_anthropic, response_anthropic_to_openai,
};
use serde_json::{Value, json};

fn convert_req(body: &Value) -> Value {
    let out = request_openai_to_anthropic(
        &Bytes::from(serde_json::to_vec(body).unwrap()),
        "claude-x",
        4096,
    )
    .unwrap();
    serde_json::from_slice(&out).unwrap()
}

#[test]
fn request_extracts_system_and_maps_messages() {
    let out = convert_req(&json!({
        "model": "gpt-alias",
        "stream": true,
        "temperature": 0.5,
        "stop": "END",
        "messages": [
            {"role": "system", "content": "be nice"},
            {"role": "developer", "content": "be brief"},
            {"role": "user", "content": "hi"},
            {"role": "assistant", "content": "hello"},
            {"role": "user", "content": [
                {"type": "text", "text": "look"},
                {"type": "image_url", "image_url": {"url": "data:image/png;base64,QUJD"}}
            ]}
        ]
    }));
    assert_eq!(out["model"], "claude-x");
    assert_eq!(out["max_tokens"], 4096, "缺省 max_tokens 必须补上（必填）");
    assert_eq!(out["system"], "be nice\n\nbe brief");
    assert_eq!(out["stream"], true);
    assert_eq!(out["temperature"], 0.5);
    assert_eq!(out["stop_sequences"], json!(["END"]));
    let msgs = out["messages"].as_array().unwrap();
    assert_eq!(msgs.len(), 3);
    assert_eq!(msgs[0]["role"], "user");
    assert_eq!(msgs[0]["content"][0], json!({"type":"text","text":"hi"}));
    assert_eq!(msgs[1]["role"], "assistant");
    let img = &msgs[2]["content"][1];
    assert_eq!(img["type"], "image");
    assert_eq!(img["source"]["type"], "base64");
    assert_eq!(img["source"]["media_type"], "image/png");
    assert_eq!(img["source"]["data"], "QUJD");
}

/// OpenAI 合法的 temperature>1.0 到 Anthropic 必 400：出向按方言契约钳到 1.0。
#[test]
fn request_clamps_temperature_to_anthropic_range() {
    let out = convert_req(&json!({
        "model": "gpt-alias",
        "temperature": 1.2,
        "messages": [{"role": "user", "content": "hi"}]
    }));
    assert_eq!(out["temperature"], 1.0);
    // 区间内原样保留
    let out = convert_req(&json!({
        "model": "gpt-alias",
        "temperature": 0.5,
        "messages": [{"role": "user", "content": "hi"}]
    }));
    assert_eq!(out["temperature"], 0.5);
    // 非数值不钳（保持既有透传语义，交由上游校验）
    let out = convert_req(&json!({
        "model": "gpt-alias",
        "temperature": null,
        "messages": [{"role": "user", "content": "hi"}]
    }));
    assert_eq!(out["temperature"], Value::Null);
}

/// Claude 不收顶层 oneOf / anyOf / allOf 的 `input_schema`（整条 400）：Codex / MCP 工具常这样写，
/// 转过去时要合并成一个对象，其余工具原样。
#[test]
fn request_flattens_top_level_unions_in_tool_parameters() {
    let out = convert_req(&json!({
        "model": "m",
        "max_tokens": 64,
        "tools": [
            {"type": "function", "function": {"name": "lookup", "parameters": {
                "type": "object",
                "anyOf": [
                    {"properties": {"id": {"type": "string"}}, "required": ["id"]},
                    {"properties": {"name": {"type": "string"}}, "required": ["name"]}
                ]
            }}},
            {"type": "function", "function": {"name": "noop", "parameters": null}},
            {"type": "function", "function": {"name": "plain", "parameters":
                {"type": "object", "properties": {"q": {"type": "string"}}, "required": ["q"]}}}
        ],
        "messages": [{"role": "user", "content": "hi"}]
    }));
    let lookup = &out["tools"][0]["input_schema"];
    assert!(lookup.get("anyOf").is_none(), "{lookup}");
    assert_eq!(lookup["type"], "object");
    assert_eq!(lookup["properties"]["id"], json!({"type": "string"}));
    assert_eq!(lookup["properties"]["name"], json!({"type": "string"}));
    assert!(lookup.get("required").is_none(), "{lookup}");
    assert_eq!(out["tools"][1]["input_schema"], json!({"type": "object"}));
    assert_eq!(
        out["tools"][2]["input_schema"],
        json!({"type": "object", "properties": {"q": {"type": "string"}}, "required": ["q"]})
    );
}

#[test]
fn request_maps_tools_and_tool_results() {
    let out = convert_req(&json!({
        "model": "m",
        "max_tokens": 128,
        "tools": [{"type": "function", "function": {
            "name": "get_weather", "description": "d",
            "parameters": {"type": "object", "properties": {"city": {"type": "string"}}}
        }}],
        "tool_choice": {"type": "function", "function": {"name": "get_weather"}},
        "messages": [
            {"role": "user", "content": "weather?"},
            {"role": "assistant", "content": null, "tool_calls": [{
                "id": "call_1", "type": "function",
                "function": {"name": "get_weather", "arguments": "{\"city\":\"SF\"}"}
            }]},
            {"role": "tool", "tool_call_id": "call_1", "content": "sunny"},
            {"role": "tool", "tool_call_id": "call_2", "content": "warm"}
        ]
    }));
    assert_eq!(out["max_tokens"], 128);
    assert_eq!(out["tools"][0]["name"], "get_weather");
    assert!(out["tools"][0]["input_schema"]["properties"]["city"].is_object());
    assert_eq!(
        out["tool_choice"],
        json!({"type": "tool", "name": "get_weather"})
    );

    let msgs = out["messages"].as_array().unwrap();
    // user / assistant(tool_use) / user(两条 tool_result 合并)
    assert_eq!(msgs.len(), 3);
    let tu = &msgs[1]["content"][0];
    assert_eq!(tu["type"], "tool_use");
    assert_eq!(tu["id"], "call_1");
    assert_eq!(tu["input"], json!({"city": "SF"}));
    let results = msgs[2]["content"].as_array().unwrap();
    assert_eq!(results.len(), 2, "连续 tool 消息必须合并为单 user turn");
    assert_eq!(results[0]["type"], "tool_result");
    assert_eq!(results[0]["tool_use_id"], "call_1");
    assert_eq!(results[0]["content"], "sunny");
}

#[test]
fn request_drops_tools_when_choice_none() {
    let out = convert_req(&json!({
        "model": "m",
        "tools": [{"type": "function", "function": {"name": "f", "parameters": {}}}],
        "tool_choice": "none",
        "messages": [{"role": "user", "content": "hi"}]
    }));
    assert!(out.get("tools").is_none());
}

/// `parallel_tool_calls: false` 是「一次只调一个工具」的约束，Anthropic 上对应
/// `tool_choice.disable_parallel_tool_use`；缺省的 auto 也要显式写出来，否则约束在转换里悄悄失效。
#[test]
fn request_maps_disabled_parallel_tool_calls() {
    let tools = json!([{"type": "function", "function": {"name": "f", "parameters": {}}}]);
    let convert = |choice: Value, parallel: Value| {
        let mut body = json!({
            "model": "m", "tools": tools, "parallel_tool_calls": parallel,
            "messages": [{"role": "user", "content": "hi"}]
        });
        if !choice.is_null() {
            body["tool_choice"] = choice;
        }
        convert_req(&body)["tool_choice"].clone()
    };
    assert_eq!(
        convert(Value::Null, json!(false)),
        json!({"type": "auto", "disable_parallel_tool_use": true})
    );
    assert_eq!(
        convert(json!("required"), json!(false)),
        json!({"type": "any", "disable_parallel_tool_use": true})
    );
    assert_eq!(
        convert(
            json!({"type": "function", "function": {"name": "f"}}),
            json!(false)
        ),
        json!({"type": "tool", "name": "f", "disable_parallel_tool_use": true})
    );
    // 默认（并行）与显式 true 都不写：Anthropic 缺省就是可并行
    assert_eq!(convert(Value::Null, json!(true)), Value::Null);
    assert_eq!(
        convert(json!("required"), json!(true)),
        json!({"type": "any"})
    );
}

#[test]
fn response_maps_text_tools_and_cache_usage() {
    let body = json!({
        "id": "msg_1", "type": "message", "role": "assistant", "model": "claude-x",
        "content": [
            {"type": "thinking", "thinking": "let me think"},
            {"type": "text", "text": "It is sunny."},
            {"type": "tool_use", "id": "tu_1", "name": "get_weather", "input": {"city": "SF"}}
        ],
        "stop_reason": "tool_use",
        "usage": {"input_tokens": 100, "output_tokens": 20,
                  "cache_read_input_tokens": 800, "cache_creation_input_tokens": 50}
    });
    let (out, usage) =
        response_anthropic_to_openai(&Bytes::from(serde_json::to_vec(&body).unwrap())).unwrap();
    let out: Value = serde_json::from_slice(&out).unwrap();
    assert_eq!(out["object"], "chat.completion");
    assert_eq!(out["id"], "msg_1");
    let msg = &out["choices"][0]["message"];
    assert_eq!(msg["content"], "It is sunny.");
    assert_eq!(msg["reasoning_content"], "let me think");
    assert_eq!(msg["tool_calls"][0]["function"]["name"], "get_weather");
    assert_eq!(
        msg["tool_calls"][0]["function"]["arguments"],
        "{\"city\":\"SF\"}"
    );
    assert_eq!(out["choices"][0]["finish_reason"], "tool_calls");
    // prompt = input + cache_read + cache_creation；cached = cache_read
    assert_eq!(out["usage"]["prompt_tokens"], 950);
    assert_eq!(out["usage"]["completion_tokens"], 20);
    assert_eq!(out["usage"]["prompt_tokens_details"]["cached_tokens"], 800);
    let probe = usage.unwrap();
    assert_eq!(probe.prompt_tokens, 950);
    assert_eq!(probe.prompt_tokens_details.cached_tokens, 800);
    // 缓存写入单独计价（cache_write 轴）：探针里这一项若丢成 0，
    // Claude 的缓存写入就按普通 prompt 计。此前只断言了 cached_tokens。
    assert_eq!(probe.prompt_tokens_details.cache_write_tokens, 50);
}

fn ev(event: &str, data: &Value) -> Result<AnthropicEvent, okapi_providers::UpstreamError> {
    // Result 包装：与 StreamState::step 的入参形状一致（模拟上游流 item）
    #[allow(clippy::unnecessary_wraps)]
    fn wrap(ev: AnthropicEvent) -> Result<AnthropicEvent, okapi_providers::UpstreamError> {
        Ok(ev)
    }
    wrap(AnthropicEvent {
        event: event.to_owned(),
        data: data.to_string(),
    })
}

#[test]
// 完整事件序列 fixture 的线性断言，拆分破坏时序可读性
#[allow(clippy::too_many_lines)]
fn stream_sequence_maps_to_openai_chunks() {
    let mut st = StreamState::new("claude-x");
    let mut all: Vec<ChatEvent> = Vec::new();
    let seq = vec![
        ev(
            "message_start",
            &json!({"message": {"id": "msg_9", "model": "claude-real",
            "usage": {"input_tokens": 10, "cache_read_input_tokens": 90}}}),
        ),
        ev(
            "content_block_start",
            &json!({"index": 0, "content_block": {"type": "text"}}),
        ),
        ev(
            "content_block_delta",
            &json!({"index": 0, "delta": {"type": "text_delta", "text": "Hel"}}),
        ),
        ev(
            "content_block_delta",
            &json!({"index": 0, "delta": {"type": "text_delta", "text": "lo"}}),
        ),
        ev("content_block_stop", &json!({"index": 0})),
        ev(
            "content_block_start",
            &json!({"index": 1, "content_block":
            {"type": "tool_use", "id": "tu_1", "name": "get_weather"}}),
        ),
        ev(
            "content_block_delta",
            &json!({"index": 1, "delta":
            {"type": "input_json_delta", "partial_json": "{\"city\":"}}),
        ),
        ev(
            "content_block_delta",
            &json!({"index": 1, "delta":
            {"type": "input_json_delta", "partial_json": "\"SF\"}"}}),
        ),
        ev(
            "message_delta",
            &json!({"delta": {"stop_reason": "tool_use"},
            "usage": {"output_tokens": 7}}),
        ),
        ev("message_stop", &json!({})),
    ];
    for item in seq {
        for out in st.step(item) {
            all.push(out.unwrap());
        }
    }

    let datas: Vec<Value> = all
        .iter()
        .filter_map(|e| match e {
            ChatEvent::Data { raw, .. } => serde_json::from_str(raw).ok(),
            ChatEvent::Done => None,
        })
        .collect();
    assert!(
        matches!(all.last(), Some(ChatEvent::Done)),
        "必须以 DONE 收尾"
    );

    // 角色 chunk：空 content，不触发首字
    assert_eq!(datas[0]["choices"][0]["delta"]["role"], "assistant");
    assert!(matches!(
        &all[0],
        ChatEvent::Data {
            has_output: false,
            ..
        }
    ));
    assert_eq!(datas[0]["model"], "claude-real", "model 取 message_start");

    // 文本增量
    assert_eq!(datas[1]["choices"][0]["delta"]["content"], "Hel");
    assert!(matches!(
        &all[1],
        ChatEvent::Data {
            has_output: true,
            content_chars: 3,
            ..
        }
    ));

    // 工具流：start 带 id/name，delta 带 arguments 分片
    assert_eq!(
        datas[3]["choices"][0]["delta"]["tool_calls"][0]["id"],
        "tu_1"
    );
    assert_eq!(
        datas[3]["choices"][0]["delta"]["tool_calls"][0]["function"]["name"],
        "get_weather"
    );
    assert_eq!(
        datas[4]["choices"][0]["delta"]["tool_calls"][0]["function"]["arguments"],
        "{\"city\":"
    );

    // finish chunk + usage chunk
    assert_eq!(datas[6]["choices"][0]["finish_reason"], "tool_calls");
    assert_eq!(
        datas[7]["usage"]["prompt_tokens"], 100,
        "10 input + 90 cache_read"
    );
    assert_eq!(datas[7]["usage"]["completion_tokens"], 7);
    assert_eq!(
        datas[7]["usage"]["prompt_tokens_details"]["cached_tokens"],
        90
    );
    let initial_usage = all
        .iter()
        .find_map(|e| match e {
            ChatEvent::Data { usage: Some(u), .. } => Some(*u),
            _ => None,
        })
        .unwrap();
    assert!(initial_usage.missing_completion);
    assert_eq!(initial_usage.prompt_tokens, 100);
    let usage_event = all
        .iter()
        .rev()
        .find_map(|e| match e {
            ChatEvent::Data { usage: Some(u), .. } => Some(*u),
            _ => None,
        })
        .expect("必须有携带 usage 的事件");
    assert_eq!(usage_event.prompt_tokens, 100);
    assert_eq!(usage_event.completion_tokens, 7);
}

#[test]
fn stream_thinking_delta_maps_to_reasoning_content() {
    let mut st = StreamState::new("m");
    let outs = st.step(ev(
        "content_block_delta",
        &json!({"index": 0, "delta": {"type": "thinking_delta", "thinking": "hmm"}}),
    ));
    assert_eq!(outs.len(), 1);
    let ChatEvent::Data {
        raw,
        has_output,
        content_chars,
        ..
    } = outs[0].as_ref().unwrap()
    else {
        panic!("应为 Data 事件");
    };
    assert!(has_output, "thinking 是产出，参与首字判定");
    assert_eq!(*content_chars, 3);
    let v: Value = serde_json::from_str(raw).unwrap();
    assert_eq!(v["choices"][0]["delta"]["reasoning_content"], "hmm");
}

#[test]
fn stream_error_event_maps_to_stream_error() {
    let mut st = StreamState::new("m");
    let outs = st.step(ev(
        "error",
        &json!({"type": "error", "error": {"type": "overloaded_error", "message": "overloaded"}}),
    ));
    assert_eq!(outs.len(), 1);
    // 类型要留住：overloaded 映射成 529，网关才走过载退避而不是当普通断流
    assert!(matches!(
        outs[0],
        Err(okapi_providers::UpstreamError::Status { status: 529, .. })
    ));
}

/// 客户端同时带 `max_completion_tokens` 与 `max_tokens` 时以前者为准。
///
/// OpenAI 新版 SDK 用 `max_completion_tokens`（`max_tokens` 已标弃用），有的客户端两个都带、
/// 取值还不同。变异测试把两者的优先级对调，全量无一变红。
#[test]
fn request_prefers_max_completion_tokens_over_max_tokens() {
    let msgs = json!([{"role": "user", "content": "hi"}]);
    let both = convert_req(&json!({
        "max_completion_tokens": 300, "max_tokens": 50, "messages": msgs
    }));
    assert_eq!(
        both["max_tokens"], 300,
        "两个都带时应取 max_completion_tokens"
    );
    let legacy = convert_req(&json!({"max_tokens": 50, "messages": msgs}));
    assert_eq!(legacy["max_tokens"], 50);
    let neither = convert_req(&json!({"messages": msgs}));
    assert_eq!(neither["max_tokens"], 4096, "都没带时用渠道配置的缺省值");
}

/// Anthropic `stop_reason` → OpenAI `finish_reason` 全表。
///
/// 此前只有 `tool_use` 一项被直接断言。`refusal → content_filter` 改坏后全量无一变红——
/// 客户端靠 `content_filter` 判断"模型拒答"，映射成 `stop` 就把拒答伪装成了正常结束。
#[test]
fn response_stop_reason_table() {
    let finish = |stop: Value| {
        let body = json!({
            "id": "m", "type": "message", "role": "assistant", "model": "claude-x",
            "content": [{"type": "text", "text": "x"}],
            "stop_reason": stop,
            "usage": {"input_tokens": 1, "output_tokens": 1}
        });
        let (out, _) =
            response_anthropic_to_openai(&Bytes::from(serde_json::to_vec(&body).unwrap())).unwrap();
        serde_json::from_slice::<Value>(&out).unwrap()["choices"][0]["finish_reason"].clone()
    };
    assert_eq!(finish(json!("max_tokens")), "length");
    assert_eq!(finish(json!("tool_use")), "tool_calls");
    assert_eq!(finish(json!("refusal")), "content_filter");
    assert_eq!(finish(json!("end_turn")), "stop");
    assert_eq!(finish(json!("stop_sequence")), "stop");
    assert_eq!(finish(Value::Null), "stop");
}

/// 内联 PDF 转成 document 块。转不了的 part（音频、file_id 引用、未知类型）报错，不能丢掉：
/// 丢掉后整条 user turn 可能消失，上一条 assistant 会被当成预填接着写。
#[test]
fn request_maps_inline_pdfs_and_rejects_parts_it_cannot_express() {
    let out = convert_req(&json!({
        "model": "m",
        "messages": [{"role": "user", "content": [
            {"type": "text", "text": ""},
            {"type": "file", "file": {"filename": "a.pdf", "file_data": "data:application/pdf;base64,JVBERi0="}}
        ]}]
    }));
    assert_eq!(
        out["messages"][0]["content"],
        json!([{"type": "document",
            "source": {"type": "base64", "media_type": "application/pdf", "data": "JVBERi0="}}])
    );
    for part in [
        json!({"type": "input_audio", "input_audio": {"data": "AAAA", "format": "wav"}}),
        json!({"type": "file", "file": {"file_id": "file-1"}}),
        json!({"type": "video_url", "video_url": {"url": "https://x/v.mp4"}}),
    ] {
        let kind = part["type"].as_str().unwrap().to_owned();
        let body = json!({"model": "m", "messages": [
            {"role": "assistant", "content": "earlier"},
            {"role": "user", "content": [part]}
        ]});
        let err = request_openai_to_anthropic(
            &Bytes::from(serde_json::to_vec(&body).unwrap()),
            "claude-x",
            4096,
        )
        .unwrap_err();
        assert!(
            matches!(&err, okapi_providers::UpstreamError::Build(reason)
                if *reason == format!("unsupported_content:{kind}")),
            "{err:?}"
        );
    }
}

/// 截断的 tool_call 参数保留原文，不能静默换成空对象；空串仍按无参数。
#[test]
fn request_keeps_unparseable_tool_arguments() {
    let out = convert_req(&json!({
        "model": "m",
        "messages": [
            {"role": "user", "content": "go"},
            {"role": "assistant", "content": null, "tool_calls": [
                {"id": "c1", "type": "function", "function": {"name": "f", "arguments": "{\"path\": \"/tmp/a"}},
                {"id": "c2", "type": "function", "function": {"name": "g", "arguments": ""}}
            ]}
        ]
    }));
    let calls = &out["messages"][1]["content"];
    assert_eq!(
        calls[0]["input"],
        json!({"_raw_arguments": "{\"path\": \"/tmp/a"})
    );
    assert_eq!(calls[1]["input"], json!({}));
}

/// `tool_use` 缺 input（或 null）：arguments 是 `{}`，不是空串——空串不是合法 JSON，
/// 客户端 `JSON.parse` 会炸。
#[test]
fn response_tool_use_without_input_has_empty_object_arguments() {
    for block in [
        json!({"type": "tool_use", "id": "t", "name": "f"}),
        json!({"type": "tool_use", "id": "t", "name": "f", "input": null}),
    ] {
        let body = json!({"id": "m", "model": "x", "content": [block], "stop_reason": "tool_use",
            "usage": {"input_tokens": 1, "output_tokens": 1}});
        let (out, _) =
            response_anthropic_to_openai(&Bytes::from(serde_json::to_vec(&body).unwrap())).unwrap();
        let out: Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(
            out["choices"][0]["message"]["tool_calls"][0]["function"]["arguments"],
            "{}"
        );
    }
}

/// 没有打开的 tool_use 块就没有可挂的槽位：开头的、server_tool_use / text 块里的 input_json_delta
/// 一律忽略，不能被硬挂到 index 0（那会把参数拼进前一个真实工具调用里）。
#[test]
fn stream_input_json_delta_outside_a_tool_block_is_ignored() {
    let delta = |partial: &str| {
        ev(
            "content_block_delta",
            &json!({"index": 0, "delta": {"type": "input_json_delta", "partial_json": partial}}),
        )
    };
    let mut st = StreamState::new("m");
    assert!(st.step(delta("{\"early\":1}")).is_empty(), "还没有任何块");

    let mut args = String::new();
    let mut indexes = Vec::new();
    for item in [
        ev(
            "content_block_start",
            &json!({"index": 0, "content_block": {"type": "tool_use", "id": "t1", "name": "f", "input": {}}}),
        ),
        delta("{\"x\":"),
        ev(
            "content_block_start",
            &json!({"index": 1, "content_block": {"type": "server_tool_use", "id": "s1", "name": "web_search", "input": {}}}),
        ),
        delta("{\"query\":\"q\"}"),
        ev(
            "content_block_start",
            &json!({"index": 2, "content_block": {"type": "text", "text": ""}}),
        ),
        delta("{\"stray\":true}"),
    ] {
        for out in st.step(item) {
            let ChatEvent::Data { raw, .. } = out.unwrap() else {
                continue;
            };
            let v: Value = serde_json::from_str(&raw).unwrap();
            if let Some(call) = v.pointer("/choices/0/delta/tool_calls/0") {
                indexes.push(call["index"].as_i64().unwrap());
                args.push_str(
                    call.pointer("/function/arguments")
                        .and_then(Value::as_str)
                        .unwrap_or(""),
                );
            }
        }
    }
    assert_eq!(args, "{\"x\":", "只有真实工具调用的参数");
    assert_eq!(indexes, [0, 0]);
}

/// 透传扫描：只有正文 / 思考 / 工具参数的增量才算产出；signature_delta 之类的元数据不算，
/// 否则一条只发签名的畸形流就能绕过空回复判定。
#[test]
fn passthrough_scanner_counts_only_real_content_as_output() {
    let mut scanner = MetaScanner::new();
    let mut has_output = |delta: Value| {
        let out = scanner.scan(ev(
            "content_block_delta",
            &json!({"index": 0, "delta": delta}),
        ));
        let Some(Ok(ChatEvent::Data { has_output, .. })) = out.into_iter().next() else {
            panic!("应透传一条 Data 事件");
        };
        has_output
    };
    assert!(!has_output(
        json!({"type": "signature_delta", "signature": "abc"})
    ));
    assert!(!has_output(
        json!({"type": "citations_delta", "citation": {"cited_text": "x"}})
    ));
    assert!(!has_output(json!({"type": "text_delta", "text": ""})));
    assert!(has_output(json!({"type": "text_delta", "text": "hi"})));
    assert!(has_output(
        json!({"type": "thinking_delta", "thinking": "hmm"})
    ));
    assert!(has_output(
        json!({"type": "input_json_delta", "partial_json": "{"})
    ));
}

/// tool 消息的分段内容按块搬进 tool_result：工具返回的截图要到得了模型。
#[test]
fn tool_message_parts_keep_their_images() {
    let out = convert_req(&json!({"model": "m", "messages": [
        {"role": "user", "content": "look"},
        {"role": "assistant", "tool_calls": [{"id": "c1", "type": "function",
            "function": {"name": "shot", "arguments": "{}"}}]},
        {"role": "tool", "tool_call_id": "c1", "content": [
            {"type": "text", "text": "here"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}},
        ]},
        {"role": "tool", "tool_call_id": "c2", "content": "plain"},
    ]}));
    let results = &out["messages"][2]["content"];
    assert_eq!(
        results[0]["content"],
        json!([
            {"type": "text", "text": "here"},
            {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "AAAA"}},
        ])
    );
    assert_eq!(results[1]["content"], "plain");
}

#[test]
fn request_preserves_explicit_cache_control_across_system_messages_and_tools() {
    let ep = json!({"type": "ephemeral", "ttl": "1h"});
    let out = convert_req(&json!({
        "model": "gpt-alias",
        "cache_control": {"type": "ephemeral"},
        "prompt_cache_key": "sess-ignored-when-explicit",
        "tools": [
            {"type": "function", "cache_control": ep, "function": {
                "name": "read", "description": "d", "parameters": {"type": "object"}
            }},
            {"type": "function", "function": {
                "name": "write", "description": "d", "parameters": {"type": "object"},
                "cache_control": {"type": "ephemeral"}
            }}
        ],
        "messages": [
            {"role": "system", "content": [
                {"type": "text", "text": "base"},
                {"type": "text", "text": "rules", "cache_control": ep}
            ]},
            {"role": "developer", "content": "extra", "cache_control": {"type": "ephemeral"}},
            {"role": "user", "content": [
                {"type": "text", "text": "look", "cache_control": {"type": "ephemeral"}},
                {"type": "image_url", "image_url": {"url": "data:image/png;base64,QUJD"}, "cache_control": {"type": "ephemeral"}}
            ]},
            {"role": "assistant", "content": "ok", "tool_calls": [{
                "id": "call_1", "type": "function", "cache_control": {"type": "ephemeral"},
                "function": {"name": "read", "arguments": "{}"}
            }]},
            {"role": "tool", "tool_call_id": "call_1", "content": "done", "cache_control": {"type": "ephemeral"}},
            {"role": "user", "content": "next", "cache_control": {"type": "ephemeral"}}
        ]
    }));
    assert_eq!(out["cache_control"], json!({"type": "ephemeral"}));
    assert_eq!(out["tools"][0]["cache_control"], ep);
    assert_eq!(
        out["tools"][1]["cache_control"],
        json!({"type": "ephemeral"})
    );
    assert_eq!(
        out["system"],
        json!([
            {"type": "text", "text": "base"},
            {"type": "text", "text": "rules", "cache_control": ep},
            {"type": "text", "text": "extra", "cache_control": {"type": "ephemeral"}},
        ])
    );
    assert_eq!(
        out["messages"][0]["content"][0]["cache_control"],
        json!({"type": "ephemeral"})
    );
    assert_eq!(
        out["messages"][0]["content"][1]["cache_control"],
        json!({"type": "ephemeral"})
    );
    assert_eq!(
        out["messages"][1]["content"][1]["cache_control"],
        json!({"type": "ephemeral"})
    );
    // tool_result 和随后同为 user 角色的文本块各自保留自己的 cache_control
    assert_eq!(
        out["messages"][2]["content"][0]["cache_control"],
        json!({"type": "ephemeral"})
    );
    assert_eq!(
        out["messages"][2]["content"][1]["cache_control"],
        json!({"type": "ephemeral"})
    );
}

#[test]
fn request_synthesizes_ephemeral_breakpoints_from_prompt_cache_key() {
    let out = convert_req(&json!({
        "model": "gpt-alias",
        "prompt_cache_key": "codex-session-42",
        "tools": [
            {"type": "function", "function": {"name": "a", "parameters": {"type": "object"}}},
            {"type": "function", "function": {"name": "b", "parameters": {"type": "object"}}}
        ],
        "messages": [
            {"role": "system", "content": "sys prompt"},
            {"role": "user", "content": "first"},
            {"role": "assistant", "content": "reply"},
            {"role": "user", "content": "second"}
        ]
    }));
    let ep = json!({"type": "ephemeral"});
    assert!(out["tools"][0].get("cache_control").is_none());
    assert_eq!(out["tools"][1]["cache_control"], ep);
    assert_eq!(
        out["system"],
        json!([{"type": "text", "text": "sys prompt", "cache_control": ep}])
    );
    assert!(
        out["messages"][0]["content"][0]
            .get("cache_control")
            .is_none()
    );
    assert_eq!(out["messages"][2]["content"][0]["cache_control"], ep);
    // 不得泄漏 OpenAI 字段到 Anthropic 请求体
    assert!(out.get("prompt_cache_key").is_none());
}
