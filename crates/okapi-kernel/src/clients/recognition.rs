//! 客户端识别层：将入站 HTTP 请求的多维信号统一解析为规范客户端身份（[`ClientIdentity`]），
//! 供渠道级客户端白名单（`channels.settings.allowed_clients`）、路由诊断与账单维度共用。
//!
//! 识别管线按特异性降序分四层执行，取首次命中：
//! 1. **L1 协议专属头（`ProtocolHeader`）**：第一方客户端自带的专用头（`originator` / `x-codex-*` /
//!    `x-factory-client` / `x-claude-code-*` / `x-app: cli` + Anthropic 版本头），即便反代改写 UA 仍稳定；
//! 2. **L2 具体客户端 UA（`AgentUserAgent`）**：编码智能体、IDE 插件与桌面/Web 聊天客户端；
//!    短词（`zcode` / `zed` / `kiro` / `trae` / `amp` / `goose` / `augment` / `droid`）强制按词边界匹配防误报；
//! 3. **L3 归因声明头（`AttributionHeader`）**：`X-Title` / `X-OpenRouter-Title` 与 `HTTP-Referer` / `Referer`，
//!    排在 SDK 与通用 HTTP 客户端之前——许多 Agent 底层直接用 `OpenAI/JS`、`ai-sdk` 或 `litellm` 发请求；
//! 4. **L4 SDK 与通用 HTTP 兜底（`SdkOrHttpUserAgent`）**：官方 SDK、编排框架与通用 HTTP 库。
//!
//! 可选 **L5 请求体指纹（`BodyFingerprint`）**：当入口额外完成 Anthropic 请求体真机指纹检查时，
//! 可通过 [`ClientIdentity::with_claude_code_native`] 补齐被反代剥掉 UA 的真机 Claude Code 请求。

use crate::error::AppError;
use axum::http::{HeaderMap, StatusCode, header};
use std::collections::HashMap;
use std::sync::{OnceLock, RwLock};

type UaClass = (Option<&'static str>, Option<&'static str>);

const UA_CACHE_CAP: usize = 512;
const UA_CACHE_MAX_LEN: usize = 256;

fn classify_user_agent(raw: &str) -> UaClass {
    static CACHE: OnceLock<RwLock<HashMap<String, UaClass>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| RwLock::new(HashMap::with_capacity(64)));
    if raw.len() <= UA_CACHE_MAX_LEN
        && let Ok(guard) = cache.read()
        && let Some(&hit) = guard.get(raw)
    {
        return hit;
    }
    let lower = raw.to_ascii_lowercase();
    let result = (match_agent_ua(&lower), match_sdk_or_http_ua(&lower));
    if raw.len() <= UA_CACHE_MAX_LEN
        && let Ok(mut guard) = cache.write()
    {
        if guard.len() >= UA_CACHE_CAP {
            guard.clear();
        }
        guard.insert(raw.to_owned(), result);
    }
    result
}

/// 客户端识别命中的信号层级（按可信度与特异性排序）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClientSignal {
    /// L1：第一方协议专属头（`originator` / `x-codex-*` / `x-factory-client` / `x-claude-code-*` 等）。
    ProtocolHeader,
    /// L2：具体编码 Agent / IDE / 聊天客户端的 User-Agent。
    AgentUserAgent,
    /// L3：OpenRouter / 中转归因头（`X-Title` / `X-OpenRouter-Title` / `HTTP-Referer` / `Referer`）。
    AttributionHeader,
    /// L4：官方 SDK 或通用 HTTP 客户端的 User-Agent 兜底。
    SdkOrHttpUserAgent,
    /// L5：请求体结构指纹补充（如 Anthropic 真机 Claude Code 请求体特征）。
    BodyFingerprint,
    /// 未命中任何已知客户端规则。
    Unknown,
}

/// 客户端识别层的统一输出：规范客户端标识 + 命中信号层级。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ClientIdentity {
    /// 规范客户端标识（空串 `""` 表示未识别；非空值均登记在 [`okapi_api::contracts::KNOWN_CLIENT_TYPES`]）。
    pub id: &'static str,
    pub signal: ClientSignal,
}

impl ClientIdentity {
    pub const UNKNOWN: Self = Self {
        id: "",
        signal: ClientSignal::Unknown,
    };

    /// 从请求头识别客户端身份（复用默认 [`ClientRecognizer`]）。
    #[must_use]
    pub fn detect(headers: &HeaderMap) -> Self {
        ClientRecognizer.recognize(headers)
    }

    /// 请求体级真机 Claude Code 指纹补齐：若请求头未识别出具体客户端（未知或仅命中底层 SDK/HTTP），
    /// 且 Anthropic 请求体指纹确认为真机 Claude Code，则提升为 `claude-code`。
    #[must_use]
    pub const fn with_claude_code_native(self, claude_code_native: bool) -> Self {
        if claude_code_native
            && matches!(
                self.signal,
                ClientSignal::Unknown | ClientSignal::SdkOrHttpUserAgent
            )
        {
            Self {
                id: "claude-code",
                signal: ClientSignal::BodyFingerprint,
            }
        } else {
            self
        }
    }

    /// 是否识别出具体客户端。
    #[must_use]
    pub const fn is_known(self) -> bool {
        !self.id.is_empty()
    }

    /// 规范客户端标识（未知返回 `""`，与历史日志 / CH 维度列口径兼容）。
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        self.id
    }

    /// 错误响应 `param` 展示标签（未知返回 `"unknown"`）。
    #[must_use]
    pub const fn param_label(self) -> &'static str {
        client_param_label(self.id)
    }

    /// 校验当前客户端是否被白名单允许：空白名单表示不限制；非空时未知客户端一律拒绝。
    #[must_use]
    pub fn is_allowed_by(self, allowed_clients: &[String]) -> bool {
        client_is_allowed(self.id, allowed_clients)
    }
}

/// 可组合的客户端识别器入口（当前为无状态零开销管线，便于后续按站点扩展规则）。
#[derive(Clone, Copy, Debug, Default)]
pub struct ClientRecognizer;

impl ClientRecognizer {
    #[must_use]
    pub fn recognize(&self, headers: &HeaderMap) -> ClientIdentity {
        if let Some(id) = match_protocol_headers(headers) {
            return ClientIdentity {
                id,
                signal: ClientSignal::ProtocolHeader,
            };
        }

        let ua_class = header_str(headers, header::USER_AGENT.as_str()).map(classify_user_agent);
        if let Some((Some(id), _)) = ua_class {
            return ClientIdentity {
                id,
                signal: ClientSignal::AgentUserAgent,
            };
        }

        if let Some(id) = match_attribution_headers(headers) {
            return ClientIdentity {
                id,
                signal: ClientSignal::AttributionHeader,
            };
        }

        if let Some((_, Some(id))) = ua_class {
            return ClientIdentity {
                id,
                signal: ClientSignal::SdkOrHttpUserAgent,
            };
        }

        ClientIdentity::UNKNOWN
    }
}

/// 便捷入口：返回完整 [`ClientIdentity`]（含信号层级）。
#[must_use]
pub fn detect_client_identity(headers: &HeaderMap) -> ClientIdentity {
    ClientIdentity::detect(headers)
}

/// 便捷入口：只返回规范客户端标识字符串（未知为 `""`），进 `billing_records` 与 CH 维度列。
#[must_use]
pub fn detect_client_type(headers: &HeaderMap) -> &'static str {
    ClientIdentity::detect(headers).id
}

/// 客户端标识格式校验：1..=32 位小写 ASCII 字母/数字开头，后续仅允许 `[a-z0-9_-]`。
/// 用于 `channels.settings.allowed_clients` 写入校验，拦住大小写/空格拼错导致白名单静默失效。
#[must_use]
pub fn is_valid_client_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 32
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-' || *b == b'_')
}

/// 校验某个客户端标识是否满足渠道白名单（空白名单 = 不限制；非空时未识别客户端 `""` 拒绝）。
#[must_use]
pub fn client_is_allowed(client_type: &str, allowed_clients: &[String]) -> bool {
    allowed_clients.is_empty()
        || (!client_type.is_empty() && allowed_clients.iter().any(|c| c == client_type))
}

/// 错误 `param` 用的客户端显示值（空串转为 `"unknown"`）。
#[must_use]
pub const fn client_param_label(client_type: &str) -> &str {
    if client_type.is_empty() {
        "unknown"
    } else {
        client_type
    }
}

/// 统一构造 403 `client_not_allowed` 错误，确保全网关各数据面入口口径一致。
#[must_use]
pub fn client_not_allowed_error(client_type: &str) -> AppError {
    AppError::new(StatusCode::FORBIDDEN, okapi_api::codes::CLIENT_NOT_ALLOWED)
        .with_param(client_param_label(client_type))
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// L1：第一方客户端专属协议头。
fn match_protocol_headers(headers: &HeaderMap) -> Option<&'static str> {
    // Codex 官方家族：`originator`（codex_cli_rs / codex-tui / codex_exec / codex_vscode /
    // codex_chatgpt_desktop / codex_app / codex_sdk_ts ...）或任意 `x-codex-*` 专有头。
    if let Some(originator) = header_str(headers, "originator") {
        let bytes = originator.as_bytes();
        if bytes.len() >= 5
            && bytes[..5].eq_ignore_ascii_case(b"codex")
            && matches!(bytes.get(5), None | Some(b'_' | b'-' | b' '))
        {
            return Some("codex-cli");
        }
    }
    if headers.iter().any(|(name, value)| {
        name.as_str().starts_with("x-codex-") && value.to_str().is_ok_and(|s| !s.trim().is_empty())
    }) {
        return Some("codex-cli");
    }

    // Factory Droid CLI / Web App 专属头
    if header_str(headers, "x-factory-client").is_some() {
        return Some("droid-cli");
    }

    // Claude Code 专属会话/提示头，或 `x-app: cli` 且伴随 Anthropic 协议头
    if header_str(headers, "x-claude-code-prompt-id").is_some()
        || header_str(headers, "x-claude-code-session-id").is_some()
    {
        return Some("claude-code");
    }
    if header_str(headers, "x-app").is_some_and(|v| v.eq_ignore_ascii_case("cli"))
        && (header_str(headers, "anthropic-version").is_some()
            || header_str(headers, "anthropic-beta").is_some())
    {
        return Some("claude-code");
    }

    None
}

/// L2（子串规则）：足够特异、不会误伤常见单词的 Agent / 聊天客户端标识。
const AGENT_UA_SUBSTRING_RULES: &[(&str, &str)] = &[
    // 编码智能体 / CLI / IDE（派生工具排在父项目之前，如 roo-code / kilo-code 排在 cline 之前）
    ("claude-cli", "claude-code"),
    ("claude-code", "claude-code"),
    ("claude_cli", "claude-code"),
    ("codex", "codex-cli"),
    ("geminicli", "gemini-cli"),
    ("gemini-cli", "gemini-cli"),
    ("gemini_cli", "gemini-cli"),
    ("deepseek-harness", "deepseek-harness"),
    ("deepseek_harness", "deepseek-harness"),
    ("deepseek harness", "deepseek-harness"),
    ("opencode", "opencode"),
    ("roo-code", "roo-code"),
    ("roocode", "roo-code"),
    ("roo code", "roo-code"),
    ("kilo-code", "kilo-code"),
    ("kilocode", "kilo-code"),
    ("kilo code", "kilo-code"),
    ("factory-cli", "droid-cli"),
    ("droid-cli", "droid-cli"),
    ("cursor", "cursor"),
    ("cline", "cline"),
    ("aider", "aider"),
    ("continue", "continue"),
    ("windsurf", "windsurf"),
    ("codeium", "windsurf"),
    ("qoder", "qoder"),
    ("sourcegraph-amp", "amp"),
    ("amp-cli", "amp"),
    ("goose-cli", "goose"),
    ("augmentcode", "augment"),
    ("augment-code", "augment"),
    ("augment code", "augment"),
];

/// L2（词边界规则）：较短的产品名强制前后非字母数字，避免 `lamp` / `normalized` / `buzzcode` 误报。
const AGENT_UA_TOKEN_RULES: &[(&str, &str)] = &[
    ("zcode", "zcode"),
    ("z-code", "zcode"),
    ("z code", "zcode"),
    ("zed", "zed"),
    ("kiro", "kiro"),
    ("trae", "trae"),
    ("amp", "amp"),
    ("goose", "goose"),
    ("augment", "augment"),
    ("droid", "droid-cli"),
];

/// L2（桌面 / Web 聊天客户端）：排在编码 Agent 之后（避免 `claude-desktop-3p` 抢掉 `claude-cli`）。
const CHAT_UA_SUBSTRING_RULES: &[(&str, &str)] = &[
    ("claude/", "claude-desktop"),
    ("lobechat", "lobechat"),
    ("lobe-chat", "lobechat"),
    ("cherry", "cherry-studio"),
    ("chatbox", "chatbox"),
    ("nextchat", "nextchat"),
    ("chatgpt-next-web", "nextchat"),
    ("sillytavern", "sillytavern"),
    ("immersive", "immersive-translate"),
    ("dify", "dify"),
];

/// L3（标题头 `X-Title` / `X-OpenRouter-Title`）：使用词边界匹配应用名。
const TITLE_TOKEN_RULES: &[(&str, &str)] = &[
    ("claude code", "claude-code"),
    ("claude-code", "claude-code"),
    ("claude-cli", "claude-code"),
    ("codex", "codex-cli"),
    ("gemini cli", "gemini-cli"),
    ("gemini-cli", "gemini-cli"),
    ("geminicli", "gemini-cli"),
    ("deepseek harness", "deepseek-harness"),
    ("deepseek-harness", "deepseek-harness"),
    ("z code", "zcode"),
    ("zcode", "zcode"),
    ("z-code", "zcode"),
    ("opencode", "opencode"),
    ("open code", "opencode"),
    ("roo code", "roo-code"),
    ("roo-code", "roo-code"),
    ("roocode", "roo-code"),
    ("kilo code", "kilo-code"),
    ("kilo-code", "kilo-code"),
    ("kilocode", "kilo-code"),
    ("droid", "droid-cli"),
    ("factory", "droid-cli"),
    ("cursor", "cursor"),
    ("cline", "cline"),
    ("aider", "aider"),
    ("continue", "continue"),
    ("windsurf", "windsurf"),
    ("codeium", "windsurf"),
    ("zed", "zed"),
    ("kiro", "kiro"),
    ("trae", "trae"),
    ("qoder", "qoder"),
    ("amp", "amp"),
    ("goose", "goose"),
    ("augment", "augment"),
    ("cherry", "cherry-studio"),
    ("lobechat", "lobechat"),
    ("lobe chat", "lobechat"),
    ("lobe-chat", "lobechat"),
    ("chatbox", "chatbox"),
    ("nextchat", "nextchat"),
    ("chatgpt-next-web", "nextchat"),
    ("sillytavern", "sillytavern"),
    ("immersive", "immersive-translate"),
    ("dify", "dify"),
];

/// L3（来源头 `HTTP-Referer` / `Referer`）：只认官方域名 / 仓库路径，防普通网页路径误报。
const REFERER_DOMAIN_RULES: &[(&str, &str)] = &[
    ("deepseek-ai/deepseek-harness", "deepseek-harness"),
    ("deepseek-harness", "deepseek-harness"),
    ("zcode.z.ai", "zcode"),
    ("zcode.ai", "zcode"),
    ("opencode.ai", "opencode"),
    ("roocode.com", "roo-code"),
    ("roovetgit/roo-code", "roo-code"),
    ("roocodeinc", "roo-code"),
    ("roo-code", "roo-code"),
    ("kilocode.ai", "kilo-code"),
    ("kilo-org", "kilo-code"),
    ("kilo-code", "kilo-code"),
    ("cline.bot", "cline"),
    ("cline/cline", "cline"),
    ("cursor.com", "cursor"),
    ("cursor.sh", "cursor"),
    ("aider.chat", "aider"),
    ("continue.dev", "continue"),
    ("windsurf.com", "windsurf"),
    ("codeium.com", "windsurf"),
    ("zed.dev", "zed"),
    ("kiro.dev", "kiro"),
    ("trae.ai", "trae"),
    ("qoder.com", "qoder"),
    ("qoder.ai", "qoder"),
    ("ampcode.com", "amp"),
    ("factory.ai", "droid-cli"),
    ("augmentcode.com", "augment"),
    ("cherry-ai.com", "cherry-studio"),
    ("cherryhq", "cherry-studio"),
    ("lobehub.com", "lobechat"),
    ("lobechat", "lobechat"),
    ("chatboxai.app", "chatbox"),
    ("nextchat.dev", "nextchat"),
    ("chatgpt-next-web", "nextchat"),
    ("sillytavern", "sillytavern"),
    ("immersivetranslate.com", "immersive-translate"),
    ("dify.ai", "dify"),
];

/// L4：官方 SDK、编排框架与通用 HTTP 客户端兜底。
const SDK_AND_HTTP_UA_RULES: &[(&str, &str)] = &[
    // 官方 SDK（Stainless 生成，UA 形如 `OpenAI/Python 1.x` / `Anthropic/JS 0.x`）
    ("openai/python", "openai-python"),
    ("openai-python", "openai-python"),
    ("openai/js", "openai-node"),
    ("openai-node", "openai-node"),
    ("anthropic/python", "anthropic-python"),
    ("anthropic-python", "anthropic-python"),
    ("anthropic/js", "anthropic-node"),
    ("anthropic-node", "anthropic-node"),
    ("ai-sdk", "vercel-ai-sdk"),
    ("langchain", "langchain"),
    ("litellm", "litellm"),
    // 通用 HTTP 客户端（最后兜底）
    ("postmanruntime", "postman"),
    ("python-requests", "python-requests"),
    ("python-httpx", "python-httpx"),
    ("axios", "axios"),
    ("node-fetch", "node"),
    ("undici", "node"),
    ("go-http-client", "go"),
    ("okhttp", "okhttp"),
    ("curl", "curl"),
];

fn match_agent_ua(ua_lower: &str) -> Option<&'static str> {
    for (needle, label) in AGENT_UA_SUBSTRING_RULES {
        if ua_lower.contains(needle) {
            return Some(label);
        }
    }
    for (token, label) in AGENT_UA_TOKEN_RULES {
        if has_product_token(ua_lower, token) {
            return Some(label);
        }
    }
    for (needle, label) in CHAT_UA_SUBSTRING_RULES {
        if ua_lower.contains(needle) {
            return Some(label);
        }
    }
    None
}

fn match_attribution_headers(headers: &HeaderMap) -> Option<&'static str> {
    for name in ["x-title", "x-openrouter-title"] {
        if let Some(raw) = header_str(headers, name) {
            let lower = raw.to_ascii_lowercase();
            for (token, label) in TITLE_TOKEN_RULES {
                if has_product_token(&lower, token) {
                    return Some(label);
                }
            }
        }
    }
    for name in ["http-referer", "referer"] {
        if let Some(raw) = header_str(headers, name) {
            let lower = raw.to_ascii_lowercase();
            for (needle, label) in REFERER_DOMAIN_RULES {
                if lower.contains(needle) {
                    return Some(label);
                }
            }
        }
    }
    None
}

fn match_sdk_or_http_ua(ua_lower: &str) -> Option<&'static str> {
    for (needle, label) in SDK_AND_HTTP_UA_RULES {
        if ua_lower.contains(needle) {
            return Some(label);
        }
    }
    None
}

/// ASCII 词边界匹配：命中片段前后均不得紧贴 ASCII 字母或数字，防止短词误匹配。
fn has_product_token(haystack: &str, token: &str) -> bool {
    if token.is_empty() || haystack.len() < token.len() {
        return false;
    }
    let bytes = haystack.as_bytes();
    let mut offset = 0;
    while let Some(pos) = haystack[offset..].find(token) {
        let start = offset + pos;
        let end = start + token.len();
        let before_ok = start == 0 || !bytes[start - 1].is_ascii_alphanumeric();
        let after_ok = end == bytes.len() || !bytes[end].is_ascii_alphanumeric();
        if before_ok && after_ok {
            return true;
        }
        offset = start + 1;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::{HeaderName, HeaderValue};

    fn hm(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.insert(
                HeaderName::from_bytes(k.as_bytes()).unwrap(),
                HeaderValue::from_str(v).unwrap(),
            );
        }
        h
    }

    #[test]
    fn every_emitted_label_is_registered_in_known_client_types() {
        let known: std::collections::HashSet<&str> = okapi_api::contracts::KNOWN_CLIENT_TYPES
            .iter()
            .copied()
            .collect();
        for (_, label) in AGENT_UA_SUBSTRING_RULES
            .iter()
            .chain(AGENT_UA_TOKEN_RULES)
            .chain(CHAT_UA_SUBSTRING_RULES)
            .chain(TITLE_TOKEN_RULES)
            .chain(REFERER_DOMAIN_RULES)
            .chain(SDK_AND_HTTP_UA_RULES)
        {
            assert!(
                known.contains(label),
                "recognition rule emits unregistered client_type `{label}`"
            );
            assert!(
                is_valid_client_id(label),
                "client_type `{label}` fails slug validation"
            );
        }
    }

    #[test]
    fn protocol_headers_beat_generic_or_rewritten_user_agents() {
        let codex = detect_client_identity(&hm(&[
            ("user-agent", "Go-http-client/2.0"),
            ("originator", "codex_cli_rs"),
        ]));
        assert_eq!(codex.id, "codex-cli");
        assert_eq!(codex.signal, ClientSignal::ProtocolHeader);

        let codex_x = detect_client_identity(&hm(&[
            ("user-agent", "curl/8.6.0"),
            ("x-codex-turn-state", "opaque-state"),
        ]));
        assert_eq!(codex_x.id, "codex-cli");
        assert_eq!(codex_x.signal, ClientSignal::ProtocolHeader);

        let droid = detect_client_identity(&hm(&[
            ("user-agent", "OpenAI/JS 4.80.0"),
            ("x-factory-client", "cli"),
        ]));
        assert_eq!(droid.id, "droid-cli");
        assert_eq!(droid.signal, ClientSignal::ProtocolHeader);

        let claude = detect_client_identity(&hm(&[
            ("user-agent", "undici"),
            ("x-app", "cli"),
            ("anthropic-version", "2023-06-01"),
        ]));
        assert_eq!(claude.id, "claude-code");
        assert_eq!(claude.signal, ClientSignal::ProtocolHeader);

        // x-app: cli without Anthropic headers must NOT false-positive as claude-code
        let generic_cli =
            detect_client_identity(&hm(&[("user-agent", "curl/8.6.0"), ("x-app", "cli")]));
        assert_eq!(generic_cli.id, "curl");
        assert_eq!(generic_cli.signal, ClientSignal::SdkOrHttpUserAgent);
    }

    #[test]
    fn coding_agents_and_zcode_are_detected_from_ua_and_attribution_headers() {
        assert_eq!(
            detect_client_type(&hm(&[("user-agent", "GeminiCLI-tui/0.66.0")])),
            "gemini-cli"
        );
        assert_eq!(
            detect_client_type(&hm(&[("user-agent", "ZCode/0.8.2 ai-sdk/4.1.0")])),
            "zcode"
        );
        assert_eq!(
            detect_client_type(&hm(&[("user-agent", "opencode/latest/1.19.5/cli")])),
            "opencode"
        );
        assert_eq!(
            detect_client_type(&hm(&[("user-agent", "Roo-Code/3.14.0 Cline/3.0")])),
            "roo-code"
        );
        assert_eq!(
            detect_client_type(&hm(&[("user-agent", "Kilo-Code/4.0.0 OpenAI/JS 4.70")])),
            "kilo-code"
        );

        // Attribution headers win over underlying SDK / HTTP UAs
        let zcode_via_title = detect_client_identity(&hm(&[
            ("user-agent", "OpenAI/JS 4.73.0"),
            ("x-title", "Z Code@cli"),
        ]));
        assert_eq!(zcode_via_title.id, "zcode");
        assert_eq!(zcode_via_title.signal, ClientSignal::AttributionHeader);

        let aider_via_referer = detect_client_identity(&hm(&[
            ("user-agent", "litellm/1.60.0"),
            ("http-referer", "https://aider.chat"),
        ]));
        assert_eq!(aider_via_referer.id, "aider");
        assert_eq!(aider_via_referer.signal, ClientSignal::AttributionHeader);

        let opencode_via_referer = detect_client_identity(&hm(&[
            ("user-agent", "ai-sdk/4.2.0"),
            ("http-referer", "https://opencode.ai/"),
        ]));
        assert_eq!(opencode_via_referer.id, "opencode");
        assert_eq!(opencode_via_referer.signal, ClientSignal::AttributionHeader);

        let dsh_desktop = detect_client_identity(&hm(&[(
            "user-agent",
            "deepseek-harness/0.3.0-rc.3 (+https://github.com/deepseek-ai/deepseek-harness) dsh-profile/desktop",
        )]));
        assert_eq!(dsh_desktop.id, "deepseek-harness");
        assert_eq!(dsh_desktop.signal, ClientSignal::AgentUserAgent);
        assert_eq!(
            detect_client_type(&hm(&[("user-agent", "deepseek-harness/0.2.2-rc.5")])),
            "deepseek-harness"
        );
        let dsh_via_title = detect_client_identity(&hm(&[
            ("user-agent", "OpenAI/JS 4.73.0"),
            ("x-title", "DeepSeek Harness"),
        ]));
        assert_eq!(dsh_via_title.id, "deepseek-harness");
        assert_eq!(dsh_via_title.signal, ClientSignal::AttributionHeader);
        let dsh_via_referer = detect_client_identity(&hm(&[
            ("user-agent", "OpenAI/JS 4.73.0"),
            (
                "http-referer",
                "https://github.com/deepseek-ai/deepseek-harness",
            ),
        ]));
        assert_eq!(dsh_via_referer.id, "deepseek-harness");
        assert_eq!(dsh_via_referer.signal, ClientSignal::AttributionHeader);

        let plain_ai_sdk = detect_client_identity(&hm(&[("user-agent", "ai-sdk/4.2.0")]));
        assert_eq!(plain_ai_sdk.id, "vercel-ai-sdk");
        assert_eq!(plain_ai_sdk.signal, ClientSignal::SdkOrHttpUserAgent);
    }

    #[test]
    fn short_product_tokens_do_not_false_positive_on_substrings() {
        for ua in [
            "buzzcode/1.0",
            "normalized/2.0",
            "lamp/1.2.3",
            "extrae/0.1",
            "akiro/0.1",
            "mongoose/1.0",
            "android/14.0",
            "dsh/0.25.9",
            "deepseek/1.0",
        ] {
            assert_eq!(
                detect_client_type(&hm(&[("user-agent", ua)])),
                "",
                "UA `{ua}` should not false-positive"
            );
        }
        assert_eq!(
            detect_client_type(&hm(&[("user-agent", "Zed/0.180.0")])),
            "zed"
        );
        assert_eq!(
            detect_client_type(&hm(&[("user-agent", "Amp/0.4.0")])),
            "amp"
        );
        assert_eq!(
            detect_client_type(&hm(&[("user-agent", "Trae/1.2.0")])),
            "trae"
        );
        assert_eq!(
            detect_client_type(&hm(&[("user-agent", "Kiro/0.5.0")])),
            "kiro"
        );
    }

    #[test]
    fn body_fingerprint_only_promotes_unknown_or_generic_clients() {
        let promoted = ClientIdentity::UNKNOWN.with_claude_code_native(true);
        assert_eq!(promoted.id, "claude-code");
        assert_eq!(promoted.signal, ClientSignal::BodyFingerprint);

        let from_sdk = detect_client_identity(&hm(&[("user-agent", "Anthropic/JS 0.39.0")]))
            .with_claude_code_native(true);
        assert_eq!(from_sdk.id, "claude-code");
        assert_eq!(from_sdk.signal, ClientSignal::BodyFingerprint);

        // Explicit another agent is never silently rewritten
        let from_agent = detect_client_identity(&hm(&[("user-agent", "opencode/1.0.0")]))
            .with_claude_code_native(true);
        assert_eq!(from_agent.id, "opencode");
        assert_eq!(from_agent.signal, ClientSignal::AgentUserAgent);
    }

    #[test]
    fn allowlist_and_slug_validation_behave_strictly() {
        assert!(is_valid_client_id("claude-code"));
        assert!(is_valid_client_id("zcode"));
        assert!(is_valid_client_id("custom_cli_2"));
        assert!(!is_valid_client_id(""));
        assert!(!is_valid_client_id("Claude-Code"));
        assert!(!is_valid_client_id("z code"));
        assert!(!is_valid_client_id("-leading-dash"));
        assert!(!is_valid_client_id(&"a".repeat(33)));

        let empty: Vec<String> = vec![];
        assert!(ClientIdentity::UNKNOWN.is_allowed_by(&empty));

        let only_zcode = vec!["zcode".to_owned(), "claude-code".to_owned()];
        assert!(!ClientIdentity::UNKNOWN.is_allowed_by(&only_zcode));
        assert!(client_is_allowed("zcode", &only_zcode));
        assert!(client_is_allowed("claude-code", &only_zcode));
        assert!(!client_is_allowed("curl", &only_zcode));
    }
}
