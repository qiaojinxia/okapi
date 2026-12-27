//! ChatGPT 订阅经 Codex CLI 公开客户端的 OAuth（IMPLEMENTATION §11.38，实验性）。
//!
//! 后端只有 Responses 一种面（`https://chatgpt.com/backend-api/codex/responses`），请求头比官方
//! API 多两项：`chatgpt-account-id`（从 id_token 的 claim 取）与 `originator`。事件形状与官方
//! Responses 一致，传输直接复用 `responses::send_responses_at`。
//!
//! 该后端对请求体有一组硬要求（2026-09 对照 Sub2API 与 CLIProxyAPI 两家实现一致）：只有流式面、
//! `store` 必须 false、`instructions` 键必须存在、不接受 `role: system` 与一批官方 API 参数。
//! `prepare_body` 负责整形；客户端要非流式时由 `collect_json` 把 SSE 聚合回一个 Responses 对象。

pub mod account;
pub mod images;

use super::{Pkce, Tokens, form_encode, parse_tokens, token_outbound};
use crate::egress_meter::MeteredSend as _;
use crate::error::UpstreamError;
use crate::error::classify;
use crate::openai::{ChatResponse, StreamHandle};
use crate::responses::usage_from_responses;
use crate::types::ChatEvent;
use base64::Engine as _;
use bytes::Bytes;
use futures::StreamExt as _;
use serde_json::{Value, json};
use std::time::Duration;

/// Codex CLI 公开客户端 id（OpenAI 私有，可能变更）。
pub const CLIENT_ID: &str = "app_EMoamEEZ73f0CkXaXp7hrann";
pub const AUTHORIZE_URL: &str = "https://auth.openai.com/oauth/authorize";
pub const TOKEN_URL: &str = "https://auth.openai.com/oauth/token";
/// Codex CLI 的本地回调地址；我们不监听它，站长从浏览器地址栏把 `code` 贴回来。
pub const REDIRECT_URI: &str = "http://localhost:1455/auth/callback";
const SCOPE: &str = "openid profile email offline_access";
pub const ORIGINATOR: &str = "codex_cli_rs";
pub const DEFAULT_API_BASE: &str = "https://chatgpt.com/backend-api/codex";
/// 模型目录接口的 `client_version`（Codex CLI 版本号，随 CLI 升级可调）。目录条目带
/// `minimal_client_version`（sub2api 收录的目录快照里 GPT-6.2 为 0.166.0、GPT-6.3 为 0.177.0），
/// 版本报旧了拉不到新型号。2026-12-12 取本机 Codex 0.177.1。
pub const CLIENT_VERSION: &str = "0.177.1";
/// Codex CLI 建 WebSocket 时带的 `OpenAI-Beta`（0.160 二进制取值）。HTTP 请求它什么 beta 都不带。
pub const WEBSOCKET_BETA: &str = "responses_websockets=2026-02-06";
const TOKEN_TIMEOUT: Duration = Duration::from_secs(20);
const MODELS_TIMEOUT: Duration = Duration::from_secs(20);
/// 非流式聚合 SSE 的单块空闲超时与总超时：防止上游卡死在未发终态事件导致请求与渠道许可无限挂起。
const COLLECT_JSON_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const COLLECT_JSON_TOTAL_TIMEOUT: Duration = Duration::from_mins(5);

/// 授权 URL：`state` 独立随机值（与 Anthropic 不同，这里不复用 verifier）。
#[must_use]
pub fn authorize_url(pkce: &Pkce, state: &str) -> String {
    format!(
        "{AUTHORIZE_URL}?{}",
        form_encode(&[
            ("response_type", "code"),
            ("client_id", CLIENT_ID),
            ("redirect_uri", REDIRECT_URI),
            ("scope", SCOPE),
            ("code_challenge", &pkce.challenge),
            ("code_challenge_method", "S256"),
            ("state", state),
            ("id_token_add_organizations", "true"),
            ("codex_cli_simplified_flow", "true"),
            ("originator", ORIGINATOR),
        ])
    )
}

/// 站长可能把整个回调 URL 贴回来：从中取 `code`（与 `state`）。
#[must_use]
pub fn split_pasted_code(pasted: &str) -> (String, Option<String>) {
    let pasted = pasted.trim();
    if let Ok(url) = reqwest::Url::parse(pasted) {
        let mut code = None;
        let mut state = None;
        for (k, v) in url.query_pairs() {
            match &*k {
                "code" => code = Some(v.into_owned()),
                "state" => state = Some(v.into_owned()),
                _ => {}
            }
        }
        if let Some(code) = code {
            return (code, state);
        }
    }
    (pasted.to_owned(), None)
}

/// `id_token`（JWT）里的 ChatGPT 账号 id：`https://api.openai.com/auth`.`chatgpt_account_id`。
/// 只解码不验签——它来自我们自己刚向 token 端点换来的响应。
#[must_use]
pub fn account_id_from_id_token(id_token: &str) -> Option<String> {
    id_token_claims(id_token)?
        .get("https://api.openai.com/auth")?
        .get("chatgpt_account_id")?
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

/// `id_token` 的标准 `email` claim，仅用于控制台标出是哪个账号。
#[must_use]
pub fn email_from_id_token(id_token: &str) -> Option<String> {
    id_token_claims(id_token)?
        .get("email")?
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

/// access token（同为 JWT）里签发时的订阅档位：`https://api.openai.com/auth`.`chatgpt_plan_type`。
#[must_use]
pub fn plan_from_access_token(access_token: &str) -> Option<String> {
    account::known_plan(
        id_token_claims(access_token)?
            .get("https://api.openai.com/auth")?
            .get("chatgpt_plan_type"),
    )
}

/// 只解码载荷，不验签：值只用于展示与 header，不作为信任依据。
fn id_token_claims(id_token: &str) -> Option<Value> {
    let payload = id_token.split('.').nth(1)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(payload))
        .ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// 换码（表单体，与 Codex CLI 一致）。token 端点走不跟随重定向的探针 client：
/// 地址可被管理员覆写（`oauth_token_url`），SSRF 闸只看得到填进来的那个 URL；
/// `proxy_url` = 渠道代理，刷新与 API 请求同一出口。
pub async fn exchange(
    http: &crate::http::HttpPool,
    token_url: &str,
    code: &str,
    verifier: &str,
    proxy_url: Option<&str>,
) -> Result<Tokens, UpstreamError> {
    let form = form_encode(&[
        ("grant_type", "authorization_code"),
        ("code", code),
        ("redirect_uri", REDIRECT_URI),
        ("client_id", CLIENT_ID),
        ("code_verifier", verifier),
    ]);
    let resp = http
        .probe(&token_outbound(proxy_url), reqwest::Method::POST, token_url)?
        .timeout(TOKEN_TIMEOUT)
        .header(
            reqwest::header::CONTENT_TYPE,
            "application/x-www-form-urlencoded",
        )
        .body(form)
        .send()
        .await
        .map_err(|e| classify(&e))?;
    read_tokens(resp).await
}

/// 刷新（JSON 体，与 openai/codex 源码一致）。
pub async fn refresh(
    http: &crate::http::HttpPool,
    token_url: &str,
    refresh_token: &str,
    proxy_url: Option<&str>,
) -> Result<Tokens, UpstreamError> {
    let resp = http
        .probe(&token_outbound(proxy_url), reqwest::Method::POST, token_url)?
        .timeout(TOKEN_TIMEOUT)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(
            json!({
                "client_id": CLIENT_ID,
                "grant_type": "refresh_token",
                "refresh_token": refresh_token,
            })
            .to_string(),
        )
        .send()
        .await
        .map_err(|e| classify(&e))?;
    read_tokens(resp).await
}

async fn read_tokens(resp: reqwest::Response) -> Result<Tokens, UpstreamError> {
    let status = resp.status().as_u16();
    let bytes = crate::openai::response_bytes(resp, Some(crate::limits::MAX_BODY)).await?;
    if !(200..300).contains(&status) {
        return Err(UpstreamError::Status {
            status,
            body: bytes,
            retry_after_secs: None,
        });
    }
    parse_tokens(&bytes)
}

/// 该后端不接受的官方 Responses 参数。历史 ID 保留，不能静默丢失续聊上下文；
/// 上游不支持时让其明确拒绝，由网关保持账号绑定并返回错误。
const UNSUPPORTED_FIELDS: [&str; 14] = [
    "stream_options",
    "prompt_cache_retention",
    "safety_identifier",
    "max_output_tokens",
    "max_completion_tokens",
    "temperature",
    "top_p",
    "frequency_penalty",
    "presence_penalty",
    "user",
    "metadata",
    "truncation",
    "stop_sequences",
    "chat_template_kwargs",
];

/// 推理密文：`store=false` 时上一轮的推理只能靠客户端带回密文接上，没要就拿不到。
const ENCRYPTED_REASONING: &str = "reasoning.encrypted_content";

/// Responses 请求体改成 Codex 后端接受的形状：`store=false`、`stream=true`（只有流式面）、
/// `instructions` 键缺省补空串、字符串 `input` 包成消息列表（该后端要求 `input` 必须是列表）、
/// `input[].role=system` 改 `developer`、剥掉不支持的参数。
///
/// 推理照 Codex CLI 的写法补齐（它每次都带 `reasoning.summary` 和密文 include，真机请求原样不变）：
/// 没写摘要的补 `summary: "auto"`（不思考的 `effort: "none"` 除外），`include` 补上推理密文。
/// 经网关转换来的 Chat / Claude 请求靠这两项才看得到思考过程、多轮接得上推理。
pub fn prepare_body(body: &[u8]) -> Result<Vec<u8>, UpstreamError> {
    let mut value: Value =
        serde_json::from_slice(body).map_err(|e| UpstreamError::Build(e.to_string()))?;
    let Some(obj) = value.as_object_mut() else {
        return Err(UpstreamError::Build("body_not_object".to_owned()));
    };
    obj.insert("store".to_owned(), Value::Bool(false));
    obj.insert("stream".to_owned(), Value::Bool(true));
    if obj.get("instructions").is_none_or(|v| !v.is_string()) {
        obj.insert("instructions".to_owned(), Value::String(String::new()));
    }
    if !obj.get("reasoning").is_some_and(Value::is_object) {
        obj.insert("reasoning".to_owned(), json!({}));
    }
    if let Some(reasoning) = obj.get_mut("reasoning").and_then(Value::as_object_mut)
        && reasoning.get("effort").and_then(Value::as_str) != Some("none")
        && reasoning.get("summary").is_none_or(Value::is_null)
    {
        reasoning.insert("summary".to_owned(), json!("auto"));
    }
    match obj.get_mut("include") {
        Some(Value::Array(include)) => {
            if !include
                .iter()
                .any(|v| v.as_str() == Some(ENCRYPTED_REASONING))
            {
                include.push(json!(ENCRYPTED_REASONING));
            }
        }
        _ => {
            obj.insert("include".to_owned(), json!([ENCRYPTED_REASONING]));
        }
    }
    for field in UNSUPPORTED_FIELDS {
        obj.remove(field);
    }
    // 官方 API 允许 input 是字符串，该后端只收列表（"Input must be a list"）：
    // 按 Codex CLI 的消息项形状包一层
    if let Some(text) = obj.get("input").and_then(Value::as_str).map(str::to_owned) {
        obj.insert(
            "input".to_owned(),
            json!([{"type": "message", "role": "user",
                    "content": [{"type": "input_text", "text": text}]}]),
        );
    }
    if let Some(items) = obj.get_mut("input").and_then(Value::as_array_mut) {
        for item in items.iter_mut() {
            if item.get("role").and_then(Value::as_str) == Some("system") {
                item["role"] = Value::String("developer".to_owned());
            }
        }
    }
    serde_json::to_vec(&value).map_err(|e| UpstreamError::Build(e.to_string()))
}

/// 不是 Codex 官方客户端发来的请求（经网关转换的 Chat / Claude 请求、第三方 Responses 客户端）出站用的
/// UA：首段与 [`ORIGINATOR`] 配套（不配套上游会拒），版本跟 [`CLIENT_VERSION`] 走，形状照 codex-rs
/// （`{originator}/{version} ({os} {os_version}; {arch}) {terminal}`）。
#[must_use]
pub fn user_agent() -> String {
    format!("{ORIGINATOR}/{CLIENT_VERSION} (Ubuntu 24.4.0; x86_64) xterm-256color")
}

/// 经网关转换来的请求（Chat / Claude 客户端没有 Codex 的会话 id）用的会话 id：由下游用户与网关认出的
/// 会话指纹派生，同一会话稳定（上游前缀缓存按它分桶）、不同用户不会落进同一个桶。
/// 形状同 Codex CLI 的会话 id（UUID），请求体的 `prompt_cache_key` 与 `session-id` / `thread-id`
/// 头用同一个值，和真机一致。
#[must_use]
pub fn conversation_id(user_scope: &str, session: &str) -> String {
    use sha2::Digest as _;
    let digest = sha2::Sha256::digest(format!("okapi-codex-conversation:{user_scope}:{session}"));
    let mut bytes = [0_u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = hex::encode(bytes);
    format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    )
}

/// 会话头：真机（0.160 起）发连字符的 `session-id` / `thread-id`，旧版发下划线的。
pub const SESSION_HEADERS: [&str; 4] = ["session-id", "thread-id", "session_id", "conversation_id"];

/// 客户端头里转给 ChatGPT 的部分：
/// - 会话头、`accept-language`、Codex 自己的头（`x-codex-*` / `x-openai-subagent` / `x-client-request-id`，
///   只有 Codex 或仿它的客户端才发）照转；
/// - UA / originator / version / openai-beta 只在 UA 是官方 Codex 客户端时转（上游看到的就是它自己），
///   否则由 [`responses`] 补配套的一对 Codex 身份；
/// - Claude Code 的 `x-app` / `anthropic-beta` / `x-claude-code-*`、OpenAI SDK 的 `x-stainless-*` 一律不转——
///   那等于告诉上游「这不是 Codex」。
#[must_use]
pub fn client_identity(client: &[(String, String)]) -> Vec<(String, String)> {
    let official = client.iter().any(|(name, value)| {
        name.eq_ignore_ascii_case("user-agent")
            && crate::profiles::codex_client::is_official_user_agent(value)
    });
    client
        .iter()
        .filter(|(name, _)| {
            let name = name.to_ascii_lowercase();
            name == "accept-language"
                || SESSION_HEADERS.contains(&name.as_str())
                || name.starts_with("x-codex-")
                || matches!(name.as_str(), "x-openai-subagent" | "x-client-request-id")
                || official
                    && matches!(
                        name.as_str(),
                        "user-agent" | "originator" | "version" | "openai-beta"
                    )
        })
        .cloned()
        .collect()
}

fn has_header(outbound: &crate::http::Outbound, name: &str) -> bool {
    outbound
        .extra_headers
        .iter()
        .any(|(k, _)| k.eq_ignore_ascii_case(name))
}

/// 客户端没带的 Codex 身份头补上（官方客户端的已经在 `outbound.extra_headers` 里，见 [`client_identity`]）。
fn push_identity<'a>(
    headers: &mut Vec<(&'a str, &'a str)>,
    outbound: &crate::http::Outbound,
    agent: &'a str,
) {
    if !has_header(outbound, "user-agent") {
        headers.push(("user-agent", agent));
    }
    if !has_header(outbound, "originator") {
        headers.push(("originator", ORIGINATOR));
    }
}

/// 用订阅 access token 发一次 Responses。上游永远走流式；`stream=false` 时在此聚合回 JSON。
pub async fn responses(
    http: &crate::http::HttpPool,
    api_base: &str,
    access_token: &str,
    account_id: Option<&str>,
    body: Bytes,
    stream: bool,
    outbound: &crate::http::Outbound,
) -> Result<ChatResponse, UpstreamError> {
    let url = format!("{}/responses", api_base.trim_end_matches('/'));
    let body = Bytes::from(prepare_body(&body)?);
    let bearer = format!("Bearer {access_token}");
    let mut headers: Vec<(&str, &str)> = vec![
        ("authorization", bearer.as_str()),
        ("accept", "text/event-stream"),
    ];
    // 真实 Codex 客户端自带的 UA / originator / OpenAI-Beta 已经透传在 extra_headers 里，不覆盖。
    // 客户端没带 beta 就不带：Codex CLI 0.160 的 HTTP 请求不发 OpenAI-Beta，补一个反而不像它
    let agent = user_agent();
    push_identity(&mut headers, outbound, &agent);
    if let Some(id) = account_id {
        headers.push(("chatgpt-account-id", id));
    }
    let resp =
        crate::responses::send_responses_at(http, url, &headers, body, true, outbound).await?;
    match resp {
        ChatResponse::Stream(handle) if !stream => collect_json(handle).await,
        other => Ok(other),
    }
}

/// 独立 compact 端点返回 JSON；不经过普通 Responses 的强制流式整形，保留完整上下文。
pub async fn responses_compact(
    http: &crate::http::HttpPool,
    api_base: &str,
    access_token: &str,
    account_id: Option<&str>,
    body: Bytes,
    outbound: &crate::http::Outbound,
) -> Result<ChatResponse, UpstreamError> {
    let bearer = format!("Bearer {access_token}");
    let mut headers = vec![("authorization", bearer.as_str())];
    let agent = user_agent();
    push_identity(&mut headers, outbound, &agent);
    if let Some(id) = account_id {
        headers.push(("chatgpt-account-id", id));
    }
    crate::responses::send_compact_at(
        http,
        format!("{}/responses/compact", api_base.trim_end_matches('/')),
        &headers,
        body,
        outbound,
    )
    .await
}

/// 模型目录（拉取上游模型用）：`GET {base}/models?client_version=...`，回 `{"models":[...]}`，
/// 条目 id 在 `id` 字段。与 `responses` 同一套身份头（Bearer / originator / account id）。
pub async fn list_models(
    http: &crate::http::HttpPool,
    api_base: &str,
    access_token: &str,
    account_id: Option<&str>,
    outbound: &crate::http::Outbound,
) -> Result<Vec<String>, UpstreamError> {
    let url = format!(
        "{}/models?client_version={CLIENT_VERSION}",
        api_base.trim_end_matches('/')
    );
    let bearer = format!("Bearer {access_token}");
    let mut headers: Vec<(&str, &str)> = vec![
        ("authorization", bearer.as_str()),
        ("accept", "application/json"),
    ];
    if !has_header(outbound, "originator") {
        headers.push(("originator", ORIGINATOR));
    }
    if let Some(id) = account_id {
        headers.push(("chatgpt-account-id", id));
    }
    let mut req = http
        .probe(outbound, reqwest::Method::GET, url)?
        .timeout(MODELS_TIMEOUT);
    for (name, value) in headers {
        req = req.header(name, value);
    }
    let resp = req
        .send_via(outbound.proxy_url.as_deref())
        .await
        .map_err(|e| classify(&e))?;
    let status = resp.status().as_u16();
    let bytes = crate::openai::response_bytes(resp, Some(crate::limits::MAX_BODY)).await?;
    if !(200..300).contains(&status) {
        return Err(UpstreamError::Status {
            status,
            body: bytes,
            retry_after_secs: None,
        });
    }
    let parsed: Value =
        serde_json::from_slice(&bytes).map_err(|e| UpstreamError::Build(e.to_string()))?;
    let mut models: Vec<String> = parsed
        .get("models")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|item| {
            item.get("id")
                .or_else(|| item.get("slug"))
                .or_else(|| item.get("name"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        })
        .collect();
    models.sort();
    models.dedup();
    Ok(models)
}

/// 把 Responses SSE 聚合成一个非流式 Responses 对象：取终态事件（`response.completed` /
/// `.incomplete` / `.failed`）的 `response`；其 `output` 为空时用 `response.output_item.done`
/// 按 `output_index` 逐项拼回（该后端的终态事件有时不带完整 output）。
async fn collect_json(handle: StreamHandle) -> Result<ChatResponse, UpstreamError> {
    collect_json_with_timeouts(
        handle,
        COLLECT_JSON_IDLE_TIMEOUT,
        COLLECT_JSON_TOTAL_TIMEOUT,
    )
    .await
}

const MAX_CODEX_STREAM_ITEMS: usize = 4_096;

async fn collect_json_with_timeouts(
    mut handle: StreamHandle,
    idle_timeout: Duration,
    total_timeout: Duration,
) -> Result<ChatResponse, UpstreamError> {
    let mut items: Vec<(u64, Value)> = Vec::new();
    let mut total_bytes: usize = 0;
    let mut terminal: Option<Value> = None;
    let total_deadline = tokio::time::Instant::now() + total_timeout;
    loop {
        let now = tokio::time::Instant::now();
        if now >= total_deadline {
            return Err(UpstreamError::Timeout);
        }
        let step_deadline = (now + idle_timeout).min(total_deadline);
        let next = tokio::time::timeout_at(step_deadline, handle.events.next())
            .await
            .map_err(|_| UpstreamError::Timeout)?;
        let Some(event) = next else {
            break;
        };
        let ChatEvent::Data { event, raw, .. } = event? else {
            break;
        };
        total_bytes = total_bytes.saturating_add(raw.len());
        if total_bytes > crate::limits::MAX_BODY {
            return Err(UpstreamError::Stream("response_too_large".into()));
        }
        // 非流式收集只关心终态与输出项事件：先按 SSE event 名或字节子串快速预筛，
        // 跳过占 99.9% 的增量 delta，避免每条非流式 Codex 请求做 1,000+ 次全量 JSON DOM 解析。
        if let Some(ev) = event.as_deref()
            && !matches!(
                ev,
                "response.output_item.done"
                    | "response.completed"
                    | "response.incomplete"
                    | "response.failed"
                    | "error"
            )
        {
            continue;
        }
        if event.is_none() && !may_be_codex_collect_event(raw.as_bytes()) {
            continue;
        }
        let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        match parsed
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default()
        {
            "response.output_item.done" => {
                if let Some(item) = parsed.get("item").cloned() {
                    if items.len() >= MAX_CODEX_STREAM_ITEMS {
                        return Err(UpstreamError::Stream("response_too_large".into()));
                    }
                    let index = parsed.get("output_index").and_then(Value::as_u64);
                    items.push((index.unwrap_or(u64::MAX), item));
                }
            }
            "response.completed" | "response.incomplete" | "response.failed" => {
                terminal = parsed.get("response").cloned();
                break;
            }
            "error" => {
                // 认得出的类型按等价状态走重试矩阵 / key 冷却（过载 503、用量用完 429、上下文超长 400 …），
                // 认不出的照旧 502 带原文，与流式路径同一套分类
                return Err(crate::stream_failure::detect(&raw)
                    .and_then(|failure| failure.into_upstream_error().ok())
                    .unwrap_or_else(|| UpstreamError::Status {
                        status: 502,
                        body: Bytes::from(raw),
                        retry_after_secs: None,
                    }));
            }
            _ => {}
        }
    }
    let mut response =
        terminal.ok_or_else(|| UpstreamError::Stream("codex_no_terminal_event".to_owned()))?;
    let output_missing = response
        .get("output")
        .and_then(Value::as_array)
        .is_none_or(Vec::is_empty);
    if output_missing && !items.is_empty() {
        items.sort_by_key(|(index, _)| *index);
        response["output"] = Value::Array(items.into_iter().map(|(_, item)| item).collect());
    }
    let usage = usage_from_responses(response.get("usage"));
    let body = serde_json::to_vec(&response).map_err(|e| UpstreamError::Stream(e.to_string()))?;
    Ok(ChatResponse::Json {
        status: 200,
        upstream_request_id: handle.upstream_request_id,
        body: Bytes::from(body),
        usage,
    })
}

fn may_be_codex_collect_event(bytes: &[u8]) -> bool {
    memchr::memmem::find(bytes, b"response.output_item.done").is_some()
        || memchr::memmem::find(bytes, b"response.completed").is_some()
        || memchr::memmem::find(bytes, b"response.incomplete").is_some()
        || memchr::memmem::find(bytes, b"response.failed").is_some()
        || memchr::memmem::find(bytes, b"\"error\"").is_some()
        || memchr::memmem::find(bytes, b"\\u").is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    use super::super::base64url;

    fn jwt_with_payload(payload: &str) -> String {
        format!(
            "{}.{}.sig",
            base64url(br#"{"alg":"RS256"}"#),
            base64url(payload.as_bytes())
        )
    }

    #[test]
    fn authorize_url_has_codex_specific_params() {
        let pkce = Pkce::from_bytes(&[2u8; 32]);
        let parsed = reqwest::Url::parse(&authorize_url(&pkce, "st-1")).unwrap();
        let q: std::collections::HashMap<_, _> = parsed.query_pairs().into_owned().collect();
        assert_eq!(parsed.host_str(), Some("auth.openai.com"));
        assert_eq!(q["client_id"], CLIENT_ID);
        assert_eq!(q["code_challenge"], pkce.challenge);
        assert_eq!(q["state"], "st-1");
        assert_eq!(q["id_token_add_organizations"], "true");
        assert_eq!(q["codex_cli_simplified_flow"], "true");
        assert_eq!(q["originator"], ORIGINATOR);
        assert!(q["scope"].contains("offline_access"));
    }

    #[test]
    fn pasted_callback_url_yields_code_and_state() {
        let (code, state) = split_pasted_code(
            "http://localhost:1455/auth/callback?code=abc&state=xyz&scope=openid",
        );
        assert_eq!((code.as_str(), state.as_deref()), ("abc", Some("xyz")));
        let (code, state) = split_pasted_code("  rawcode  ");
        assert_eq!((code.as_str(), state), ("rawcode", None));
    }

    #[test]
    fn account_id_comes_from_openai_auth_claim() {
        let jwt = jwt_with_payload(
            r#"{"https://api.openai.com/auth":{"chatgpt_account_id":"acct-xyz","chatgpt_plan_type":"plus"}}"#,
        );
        assert_eq!(account_id_from_id_token(&jwt).as_deref(), Some("acct-xyz"));
        assert_eq!(plan_from_access_token(&jwt).as_deref(), Some("plus"));
        assert!(plan_from_access_token(&jwt_with_payload(r#"{"sub":"u"}"#)).is_none());
        assert!(account_id_from_id_token(&jwt_with_payload(r#"{"sub":"u"}"#)).is_none());
        assert!(account_id_from_id_token("not-a-jwt").is_none());
        // 经 parse_tokens 整体解析也能带出来
        let body = format!(
            r#"{{"access_token":"a","refresh_token":"r","expires_in":600,"id_token":"{jwt}"}}"#
        );
        assert_eq!(
            parse_tokens(body.as_bytes()).unwrap().account_id.as_deref(),
            Some("acct-xyz")
        );
    }

    #[test]
    fn prepare_body_matches_codex_backend_requirements() {
        let out = prepare_body(
            br#"{"model":"gpt-5","input":[{"role":"system","content":"be terse"},{"role":"user","content":"hi"}],
            "store":true,"stream":false,"temperature":0.2,"max_output_tokens":10,"previous_response_id":"resp_0",
            "metadata":{"a":"b"},"reasoning":{"effort":"high"},"tools":[]}"#,
        )
        .unwrap();
        let v: Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(v["store"], false);
        assert_eq!(v["stream"], true, "该后端只有流式面");
        assert_eq!(v["instructions"], "", "instructions 键必须存在");
        assert_eq!(v["input"][0]["role"], "developer", "system 角色不被接受");
        assert_eq!(v["input"][1]["role"], "user");
        assert_eq!(v["previous_response_id"], "resp_0", "不能丢失历史引用");
        for field in UNSUPPORTED_FIELDS {
            assert!(v.get(field).is_none(), "{field} 应被剥掉");
        }
        assert_eq!(v["reasoning"]["effort"], "high", "原生字段保留");
        assert_eq!(v["reasoning"]["summary"], "auto", "照 Codex CLI 补推理摘要");
        assert_eq!(
            v["include"],
            json!([ENCRYPTED_REASONING]),
            "照 Codex CLI 要推理密文"
        );
        assert_eq!(v["model"], "gpt-5");

        // 真机请求自己写了的照旧：摘要档位不动、include 不重复补
        let codex = prepare_body(
            br#"{"model":"m","input":[],"reasoning":{"effort":"low","summary":"concise"},
            "include":["reasoning.encrypted_content"]}"#,
        )
        .unwrap();
        let v: Value = serde_json::from_slice(&codex).unwrap();
        assert_eq!(
            v["reasoning"],
            json!({"effort": "low", "summary": "concise"})
        );
        assert_eq!(v["include"], json!([ENCRYPTED_REASONING]));
        // 别的 include 项保留，追加密文；不思考的档位不补摘要
        let off = prepare_body(
            br#"{"model":"m","input":[],"reasoning":{"effort":"none"},"include":["message.output_text.logprobs"]}"#,
        )
        .unwrap();
        let v: Value = serde_json::from_slice(&off).unwrap();
        assert_eq!(v["reasoning"], json!({"effort": "none"}));
        assert_eq!(
            v["include"],
            json!(["message.output_text.logprobs", ENCRYPTED_REASONING])
        );

        let kept =
            prepare_body(br#"{"model":"m","input":"hi","instructions":"you are x"}"#).unwrap();
        let v: Value = serde_json::from_slice(&kept).unwrap();
        assert_eq!(
            v["instructions"], "you are x",
            "客户端给的 instructions 不动"
        );
        assert_eq!(
            v["reasoning"],
            json!({"summary": "auto"}),
            "没写档位也带摘要（Codex CLI 缺省档位就是这样发的）"
        );
        // 字符串 input 包成 Codex CLI 形状的消息列表（后端只收列表）
        assert_eq!(v["input"][0]["type"], "message");
        assert_eq!(v["input"][0]["role"], "user");
        assert_eq!(v["input"][0]["content"][0]["type"], "input_text");
        assert_eq!(v["input"][0]["content"][0]["text"], "hi");
    }

    #[test]
    fn third_party_clients_reach_chatgpt_as_codex_without_their_own_identity() {
        let pairs = |list: &[(&str, &str)]| -> Vec<(String, String)> {
            list.iter()
                .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
                .collect()
        };
        let names = |list: Vec<(String, String)>| -> Vec<String> {
            list.into_iter().map(|(k, _)| k).collect()
        };
        // Claude Code：自己的身份头一个不转，只留会话头
        let claude = pairs(&[
            ("user-agent", "claude-cli/2.1.341 (external, cli)"),
            ("x-app", "cli"),
            ("anthropic-beta", "oauth-2025-04-20"),
            ("x-claude-code-session-id", "s1"),
            ("x-stainless-lang", "js"),
            ("accept-language", "zh-CN"),
            ("session_id", "abc"),
        ]);
        assert_eq!(
            names(client_identity(&claude)),
            ["accept-language", "session_id"]
        );
        // UA 不是 Codex 的，只带 originator 也不算：originator 不转，由网关补配套的一对；
        // 仿 Codex 的客户端带的 x-codex- 头照转
        let fake = pairs(&[
            ("user-agent", "OpenAI/Python"),
            ("originator", "codex_cli_rs"),
            ("openai-beta", "assistants=v2"),
            ("x-codex-turn-state", "ts"),
        ]);
        assert_eq!(names(client_identity(&fake)), ["x-codex-turn-state"]);
        // 没带 x-codex- 头的官方客户端（老版本）照样是它自己
        let vscode = pairs(&[
            ("user-agent", "codex_vscode/1.2.3 (Mac OS 15; arm64)"),
            ("originator", "codex_vscode"),
        ]);
        assert_eq!(client_identity(&vscode), vscode);
        // 官方 Codex：它自己的头原样转
        let codex = pairs(&[
            (
                "user-agent",
                "codex_exec/0.177.1 (Mac OS 26.5.1; arm64) unknown",
            ),
            ("originator", "codex_exec"),
            ("session-id", "t1"),
            ("thread-id", "t1"),
            ("x-client-request-id", "t1"),
            ("x-codex-window-id", "w"),
            ("x-codex-turn-metadata", "{}"),
            ("x-stainless-lang", "js"),
        ]);
        assert_eq!(
            names(client_identity(&codex)),
            [
                "user-agent",
                "originator",
                "session-id",
                "thread-id",
                "x-client-request-id",
                "x-codex-window-id",
                "x-codex-turn-metadata"
            ]
        );
        // 补上的 UA 首段与 originator 配套，版本跟拉模型用的同一个
        assert!(user_agent().starts_with(&format!("{ORIGINATOR}/{CLIENT_VERSION} (")));
    }

    #[test]
    fn conversation_ids_are_stable_per_user_and_session() {
        let id = conversation_id("1", "abcd");
        assert_eq!(id, conversation_id("1", "abcd"));
        assert_ne!(id, conversation_id("2", "abcd"), "不同用户不同桶");
        assert_ne!(id, conversation_id("1", "abce"));
        let groups: Vec<usize> = id.split('-').map(str::len).collect();
        assert_eq!(groups, [8, 4, 4, 4, 12]);
        assert_eq!(&id[14..15], "4", "UUID v4 形状");
    }

    // 测试流的元素类型就是 Result，这里统一包一层 Ok
    #[allow(clippy::unnecessary_wraps)]
    fn data(raw: &str) -> Result<ChatEvent, UpstreamError> {
        Ok(ChatEvent::Data {
            raw: raw.to_owned(),
            event: None,
            has_output: false,
            content_chars: 0,
            usage: None,
        })
    }

    #[tokio::test]
    async fn collect_json_rebuilds_output_from_items_when_terminal_lacks_it() {
        let events = vec![
            data(r#"{"type":"response.created","response":{"id":"resp_1"}}"#),
            data(
                r#"{"type":"response.output_item.done","output_index":1,"item":{"type":"message","id":"m2","content":[{"type":"output_text","text":"second"}]}}"#,
            ),
            data(
                r#"{"type":"response.output_item.done","output_index":0,"item":{"type":"reasoning","id":"r1","summary":[]}}"#,
            ),
            data(
                r#"{"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[],
                "usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}}"#,
            ),
        ];
        let handle = StreamHandle {
            upstream_request_id: Some("req-1".to_owned()),
            events: Box::pin(futures::stream::iter(events)),
        };
        let ChatResponse::Json {
            status,
            upstream_request_id,
            body,
            usage,
        } = collect_json(handle).await.unwrap()
        else {
            panic!("expected json");
        };
        assert_eq!(status, 200);
        assert_eq!(upstream_request_id.as_deref(), Some("req-1"));
        let v: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["id"], "resp_1");
        assert_eq!(v["output"][0]["id"], "r1", "按 output_index 排序");
        assert_eq!(v["output"][1]["content"][0]["text"], "second");
        assert_eq!(usage.unwrap().prompt_tokens, 10);
    }

    #[tokio::test]
    async fn collect_json_keeps_terminal_output_and_surfaces_stream_errors() {
        let handle = StreamHandle {
            upstream_request_id: None,
            events: Box::pin(futures::stream::iter(vec![
                data(
                    r#"{"type":"response.output_item.done","output_index":0,"item":{"id":"stale"}}"#,
                ),
                data(
                    r#"{"type":"response.completed","response":{"id":"r","output":[{"id":"fresh"}],"usage":{"input_tokens":1,"output_tokens":1}}}"#,
                ),
            ])),
        };
        let ChatResponse::Json { body, .. } = collect_json(handle).await.unwrap() else {
            panic!("expected json");
        };
        let v: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["output"][0]["id"], "fresh", "终态自带 output 时以它为准");

        // 认得出的流内错误按等价状态返回；认不出的仍是 502 带原文
        for (raw, expected) in [
            (
                r#"{"type":"error","code":"server_error","message":"boom"}"#,
                500,
            ),
            (
                r#"{"type":"error","error":{"type":"service_unavailable_error","code":"server_is_overloaded","message":"busy"}}"#,
                503,
            ),
            (
                r#"{"type":"error","error":{"type":"usage_limit_reached","message":"used up","resets_in_seconds":60}}"#,
                429,
            ),
            (
                r#"{"type":"error","error":{"code":"context_length_exceeded","message":"too long"}}"#,
                400,
            ),
            (
                r#"{"type":"error","error":{"code":"brand_new_code","message":"?"}}"#,
                502,
            ),
        ] {
            let failing = StreamHandle {
                upstream_request_id: None,
                events: Box::pin(futures::stream::iter(vec![data(raw)])),
            };
            assert!(
                matches!(
                    collect_json(failing).await,
                    Err(UpstreamError::Status { status, .. }) if status == expected
                ),
                "{raw}"
            );
        }

        let truncated = StreamHandle {
            upstream_request_id: None,
            events: Box::pin(futures::stream::iter(vec![data(
                r#"{"type":"response.created","response":{}}"#,
            )])),
        };
        assert!(matches!(
            collect_json(truncated).await,
            Err(UpstreamError::Stream(_))
        ));
    }

    #[tokio::test]
    async fn collect_json_enforces_idle_and_total_timeouts() {
        let stalled = StreamHandle {
            upstream_request_id: None,
            events: Box::pin(futures::stream::pending()),
        };
        assert!(matches!(
            collect_json_with_timeouts(stalled, Duration::from_millis(20), Duration::from_secs(1),)
                .await,
            Err(UpstreamError::Timeout)
        ));

        let trickle = StreamHandle {
            upstream_request_id: None,
            events: Box::pin(futures::stream::unfold((), |()| async {
                tokio::time::sleep(Duration::from_millis(15)).await;
                Some((
                    Ok(ChatEvent::Data {
                        event: None,
                        raw: r#"{"type":"response.in_progress"}"#.into(),
                        usage: None,
                        content_chars: 0,
                        has_output: false,
                    }),
                    (),
                ))
            })),
        };
        assert!(matches!(
            collect_json_with_timeouts(
                trickle,
                Duration::from_millis(100),
                Duration::from_millis(45),
            )
            .await,
            Err(UpstreamError::Timeout)
        ));
    }
}
