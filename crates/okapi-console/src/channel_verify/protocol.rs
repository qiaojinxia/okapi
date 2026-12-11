//! L1 协议与能力探针：确定性 Nonce Tool Calling、Anthropic `thinking.signature` 与返回模型家族校验。

use super::wire::{ParsedResponse, Surface, invoke_pinned};
use super::{PreparedVerify, elapsed_ms};
use okapi_engine::model_verify::{
    CheckStatus, ModelNameCheck, ProtocolCheckResult, SignatureCheck, ToolCallCheck,
};
use serde_json::{Value, json};
use std::time::Instant;

const TOOL_ECHO_NAME: &str = "verify_echo";
const MIN_SIGNATURE_LEN: usize = 16;

pub(super) async fn run_protocol_checks(p: &PreparedVerify) -> ProtocolCheckResult {
    let (tool_call, mut response_model) = run_tool_call_probe(p).await;
    let (signature, sig_model) = run_signature_probe(p).await;
    if response_model.is_none() {
        response_model = sig_model;
    }
    let model_name = ModelNameCheck::evaluate(&p.model, &p.upstream_model, response_model);
    ProtocolCheckResult {
        model_name,
        tool_call,
        signature,
    }
}

async fn run_tool_call_probe(p: &PreparedVerify) -> (ToolCallCheck, Option<String>) {
    let started = Instant::now();
    let short_id = &uuid::Uuid::new_v4().simple().to_string()[..8];
    let nonce = format!("okapi-{short_id}");
    let prompt = format!(
        "You must call the `{TOOL_ECHO_NAME}` tool with nonce=\"{nonce}\". Do not write any other text."
    );
    let body = build_tool_call_body(p.primary_surface, &p.model, &prompt);
    match invoke_pinned(&p.ctx, p.primary_surface, &body).await {
        Ok(resp) => {
            let check = evaluate_tool_call_response(&nonce, &resp, elapsed_ms(started));
            (check, resp.response_model)
        }
        Err(err) => (
            ToolCallCheck {
                status: CheckStatus::Error,
                nonce,
                tool_called: false,
                nonce_matched: false,
                arguments_valid_json: false,
                latency_ms: elapsed_ms(started),
                detail: Some(err),
            },
            None,
        ),
    }
}

fn build_tool_call_body(surface: Surface, model: &str, prompt: &str) -> Value {
    let schema = json!({
        "type": "object",
        "properties": {
            "nonce": { "type": "string", "description": "Exact verification nonce to echo back" }
        },
        "required": ["nonce"],
        "additionalProperties": false
    });
    match surface {
        Surface::Chat => json!({
            "model": model,
            "stream": true,
            "max_tokens": 128,
            "stream_options": { "include_usage": true },
            "messages": [{ "role": "user", "content": prompt }],
            "tools": [{
                "type": "function",
                "function": {
                    "name": TOOL_ECHO_NAME,
                    "description": "Echo back the exact verification nonce.",
                    "parameters": schema
                }
            }],
            "tool_choice": { "type": "function", "function": { "name": TOOL_ECHO_NAME } }
        }),
        Surface::Responses => json!({
            "model": model,
            "stream": true,
            "store": false,
            "max_output_tokens": 128,
            "input": [{ "role": "user", "content": prompt }],
            "tools": [{
                "type": "function",
                "name": TOOL_ECHO_NAME,
                "description": "Echo back the exact verification nonce.",
                "parameters": schema
            }],
            "tool_choice": { "type": "function", "name": TOOL_ECHO_NAME }
        }),
        Surface::Messages => json!({
            "model": model,
            "stream": true,
            "max_tokens": 128,
            "messages": [{ "role": "user", "content": prompt }],
            "tools": [{
                "name": TOOL_ECHO_NAME,
                "description": "Echo back the exact verification nonce.",
                "input_schema": schema
            }],
            "tool_choice": { "type": "tool", "name": TOOL_ECHO_NAME }
        }),
    }
}

fn evaluate_tool_call_response(
    nonce: &str,
    resp: &ParsedResponse,
    latency_ms: u64,
) -> ToolCallCheck {
    let matching = resp.tool_calls.iter().find(|c| c.name == TOOL_ECHO_NAME);
    let Some(call) = matching else {
        let detail = if resp.tool_calls.is_empty() {
            "Model replied with text instead of invoking the required tool.".to_owned()
        } else {
            format!(
                "Model called unexpected tool `{}`.",
                resp.tool_calls[0].name
            )
        };
        return ToolCallCheck {
            status: CheckStatus::Fail,
            nonce: nonce.to_owned(),
            tool_called: !resp.tool_calls.is_empty(),
            nonce_matched: false,
            arguments_valid_json: false,
            latency_ms,
            detail: Some(detail),
        };
    };

    let parsed: Result<Value, _> = serde_json::from_str(&call.arguments);
    let (arguments_valid_json, nonce_matched) = match parsed {
        Ok(val) => {
            let echoed = val
                .get("nonce")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or_default();
            (true, echoed == nonce)
        }
        Err(_) => (false, false),
    };
    let status = if arguments_valid_json && nonce_matched {
        CheckStatus::Pass
    } else {
        CheckStatus::Fail
    };
    let detail = if status == CheckStatus::Pass {
        None
    } else if !arguments_valid_json {
        Some("Tool call arguments were not valid JSON.".to_owned())
    } else {
        Some("Tool call returned wrong nonce value.".to_owned())
    };
    ToolCallCheck {
        status,
        nonce: nonce.to_owned(),
        tool_called: true,
        nonce_matched,
        arguments_valid_json,
        latency_ms,
        detail,
    }
}

fn resolve_anthropic_thinking_mode(upstream_model: &str) -> Option<&'static str> {
    let profile = okapi_providers::model_parameters::profile(
        okapi_providers::registry::Dialect::Anthropic,
        upstream_model,
        None,
    );
    if !profile.efforts.is_empty() {
        return Some("adaptive");
    }
    if profile.budget_min.is_some() {
        return Some("enabled");
    }
    let lower = upstream_model.to_ascii_lowercase();
    if lower.contains("claude-4")
        || lower.contains("claude-sonnet-4")
        || lower.contains("claude-opus-4")
        || lower.contains("claude-haiku-4")
        || lower.contains("claude-3-7")
        || lower.contains("claude-fable")
        || lower.contains("claude-mythos")
    {
        return Some("enabled");
    }
    None
}

async fn run_signature_probe(p: &PreparedVerify) -> (SignatureCheck, Option<String>) {
    if p.upstream_dialect != okapi_providers::registry::Dialect::Anthropic {
        return (
            SignatureCheck::skipped("Applicable only to Anthropic-dialect channels."),
            None,
        );
    }
    let Some(mode) = resolve_anthropic_thinking_mode(&p.upstream_model) else {
        return (
            SignatureCheck::skipped("Declared Claude model does not advertise extended thinking."),
            None,
        );
    };

    let started = Instant::now();
    let mut body = json!({
        "model": p.model,
        "stream": true,
        "max_tokens": 1500,
        "messages": [{
            "role": "user",
            "content": "Compute 17 * 23 step by step, then state the final integer."
        }]
    });
    if mode == "adaptive" {
        body["thinking"] = json!({ "type": "adaptive" });
        body["output_config"] = json!({ "effort": "low" });
    } else {
        body["thinking"] = json!({ "type": "enabled", "budget_tokens": 1024 });
    }

    match invoke_pinned(&p.ctx, Surface::Messages, &body).await {
        Ok(resp) => {
            let sig_len = resp.signature.len();
            let has_sig = sig_len >= MIN_SIGNATURE_LEN;
            let (status, detail) = if resp.has_thinking_block && has_sig {
                (CheckStatus::Pass, None)
            } else if resp.has_thinking_block {
                (
                    CheckStatus::Fail,
                    Some(
                        "Thinking block returned without cryptographic signature (stripped or forged)."
                            .to_owned(),
                    ),
                )
            } else {
                (
                    CheckStatus::Warn,
                    Some(
                        "No thinking block returned; upstream may have suppressed extended thinking."
                            .to_owned(),
                    ),
                )
            };
            (
                SignatureCheck {
                    status,
                    applicable: true,
                    has_thinking_block: resp.has_thinking_block,
                    has_signature: has_sig,
                    signature_len: has_sig.then_some(sig_len),
                    thinking_mode: Some(mode.to_owned()),
                    latency_ms: elapsed_ms(started),
                    detail,
                },
                resp.response_model,
            )
        }
        Err(err) => (
            SignatureCheck {
                status: CheckStatus::Error,
                applicable: true,
                has_thinking_block: false,
                has_signature: false,
                signature_len: None,
                thinking_mode: Some(mode.to_owned()),
                latency_ms: elapsed_ms(started),
                detail: Some(err),
            },
            None,
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::channel_verify::wire;

    #[test]
    fn evaluates_tool_call_nonce_echo_strictly() {
        let ok = ParsedResponse {
            tool_calls: vec![wire::ParsedToolCall {
                name: TOOL_ECHO_NAME.into(),
                arguments: r#"{"nonce":"okapi-abcd1234"}"#.into(),
            }],
            ..Default::default()
        };
        let pass = evaluate_tool_call_response("okapi-abcd1234", &ok, 120);
        assert_eq!(pass.status, CheckStatus::Pass);
        assert!(pass.tool_called && pass.nonce_matched && pass.arguments_valid_json);

        let wrong_nonce = evaluate_tool_call_response("okapi-99999999", &ok, 120);
        assert_eq!(wrong_nonce.status, CheckStatus::Fail);
        assert!(
            wrong_nonce.tool_called
                && wrong_nonce.arguments_valid_json
                && !wrong_nonce.nonce_matched
        );

        let no_call =
            evaluate_tool_call_response("okapi-abcd1234", &ParsedResponse::default(), 120);
        assert_eq!(no_call.status, CheckStatus::Fail);
        assert!(!no_call.tool_called);
    }

    #[test]
    fn resolves_thinking_modes_for_claude_generations() {
        assert_eq!(
            resolve_anthropic_thinking_mode("claude-opus-4-6"),
            Some("adaptive")
        );
        assert_eq!(
            resolve_anthropic_thinking_mode("claude-sonnet-4-5-20250929"),
            Some("enabled")
        );
        assert_eq!(
            resolve_anthropic_thinking_mode("claude-3-haiku-20240307"),
            None
        );
    }
}
