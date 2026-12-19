//! 强类型控制面契约（`channels.settings` / `settings_patch`）与零依赖 TypeScript 契约生成。
//!
//! 让 Rust 后端作为唯一真源：渠道配置结构、权限点全集与稳定错误码清单直接编译期/单测校验
//! 并生成 `frontend/src/lib/contracts.gen.ts`，避免正则扫描或前后端定义漂移。

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::fmt::Write as _;

pub const TOOL_LOSS_POLICIES: &[&str] = &["safe", "strict", "allow"];

/// 网关识别层输出的规范客户端类型清单（前后端唯一真源）。
/// 分组顺序：编码智能体 / CLI / IDE → 桌面与 Web 聊天客户端 → 官方与编排 SDK → 通用 HTTP 客户端。
pub const KNOWN_CLIENT_TYPES: &[&str] = &[
    // Coding Agents / CLI / IDE
    "claude-code",
    "codex-cli",
    "gemini-cli",
    "deepseek-harness",
    "zcode",
    "opencode",
    "cursor",
    "cline",
    "roo-code",
    "kilo-code",
    "droid-cli",
    "aider",
    "continue",
    "windsurf",
    "zed",
    "kiro",
    "trae",
    "qoder",
    "amp",
    "goose",
    "augment",
    // Desktop / Web Chat Clients
    "claude-desktop",
    "cherry-studio",
    "lobechat",
    "chatbox",
    "nextchat",
    "sillytavern",
    "immersive-translate",
    "dify",
    // Official & Agent SDKs
    "openai-python",
    "openai-node",
    "anthropic-python",
    "anthropic-node",
    "vercel-ai-sdk",
    "langchain",
    "litellm",
    // Generic HTTP Clients
    "postman",
    "python-requests",
    "python-httpx",
    "axios",
    "node",
    "go",
    "okhttp",
    "curl",
];

pub const OVERRIDE_OPS: &[&str] = &[
    "set",
    "delete",
    "move",
    "copy",
    "replace",
    "regex_replace",
    "set_header",
    "delete_header",
    "return_error",
];

pub const OVERRIDE_MATCHERS: &[&str] = &[
    "eq", "neq", "prefix", "suffix", "contains", "regex", "exists", "missing", "gt", "gte", "lt",
    "lte",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OverrideOpDto {
    Set,
    Delete,
    Move,
    Copy,
    Replace,
    RegexReplace,
    SetHeader,
    DeleteHeader,
    ReturnError,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OverrideMatcherDto {
    Eq,
    Neq,
    Prefix,
    Suffix,
    Contains,
    Regex,
    Exists,
    Missing,
    Gt,
    Gte,
    Lt,
    Lte,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OverrideConditionDto {
    pub field: String,
    pub matcher: OverrideMatcherDto,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RequestOverrideRuleDto {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conditions: Vec<OverrideConditionDto>,
    pub op: OverrideOpDto,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pattern: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
}

/// 声明式路由 `settings.advanced_routes[].converter` 支持的转换器名称清单（与 `okapi-providers::convert::registry` 对齐）。
pub const ADVANCED_ROUTE_CONVERTERS: &[&str] = &[
    "auto",
    "passthrough",
    "openai_passthrough",
    "anthropic_passthrough",
    "gemini_passthrough",
    "responses_passthrough",
    "responses_compact_passthrough",
    "openai_to_anthropic",
    "openai_to_gemini",
    "openai_to_responses",
    "anthropic_to_openai",
    "anthropic_to_responses",
    "gemini_to_openai",
    "gemini_to_anthropic",
    "gemini_to_responses",
    "responses_to_openai",
    "responses_to_anthropic",
    "responses_to_gemini",
];

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AdvancedRouteAuthDto {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub header: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefix: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query_param: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AdvancedRouteDto {
    pub incoming_path: String,
    pub upstream_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stream_upstream_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub converter: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth: Option<AdvancedRouteAuthDto>,
    #[serde(default)]
    pub pass_through_body: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolLossPolicyDto {
    Safe,
    Strict,
    Allow,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToggleMode {
    On,
    Off,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImageStreamUsageDto {
    Cumulative,
    PerImage,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalPeriodDto {
    Total,
    Day,
    Week,
    Month,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LowBalanceActionDto {
    Notify,
    Stop,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LowBalanceDto {
    pub threshold_micro: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<LowBalanceActionDto>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct CodexClientGateDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub official_only: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_version: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "name")]
pub enum ClientProfileDto {
    #[serde(rename = "native")]
    Native,
    #[serde(rename = "claude-code")]
    ClaudeCode {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mode: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        revision: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        entrypoint: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_class: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        native_only: Option<bool>,
    },
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ChannelExtensionsDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_profile: Option<ClientProfileDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub codex_client: Option<CodexClientGateDto>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ChannelSettingsDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_control: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking_to_content: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bill_by_response_model: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub strip_request_fields: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_clients: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub responses_native: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_loss_policy: Option<ToolLossPolicyDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub aws_region: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oauth_token_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub balance_refresh: Option<ToggleMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub health_probe: Option<ToggleMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_stream_usage: Option<ImageStreamUsageDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub low_balance: Option<LowBalanceDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extra_headers: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inject_request_fields: Option<Map<String, Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_overrides: Option<Vec<RequestOverrideRuleDto>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_code_mapping: Option<BTreeMap<String, u16>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub advanced_routes: Option<Vec<AdvancedRouteDto>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extensions: Option<ChannelExtensionsDto>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// 字段级合并 `channels.settings`：
/// - 顶层 `null` 删除对应键，其余非空值覆盖同级键；
/// - 嵌套配置段 `extensions` 与 `account_control` 按二级键合并（二级 `null` 删除对应子键），
///   确保只改 `account_control` 时不会误抹掉同渠道的 `extensions.client_profile` / `oauth_token_url`；
/// - 字典类映射（`extra_headers` / `inject_request_fields`）传对象则整表替换、传 `null` 删除。
pub fn merge_channel_settings_patch(base: &Value, patch: &Value) -> Result<Value, &'static str> {
    let Some(patch_obj) = patch.as_object() else {
        return Err("settings_patch");
    };
    let mut merged = base.as_object().cloned().unwrap_or_default();
    for (key, val) in patch_obj {
        if val.is_null() {
            merged.remove(key);
            continue;
        }
        if matches!(key.as_str(), "extensions" | "account_control")
            && let Some(sub_patch) = val.as_object()
        {
            let mut sub_merged = merged
                .get(key)
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            for (sub_key, sub_val) in sub_patch {
                if sub_val.is_null() {
                    sub_merged.remove(sub_key);
                } else {
                    sub_merged.insert(sub_key.clone(), sub_val.clone());
                }
            }
            merged.insert(key.clone(), Value::Object(sub_merged));
            continue;
        }
        merged.insert(key.clone(), val.clone());
    }
    Ok(Value::Object(merged))
}

fn push_string_list(out: &mut String, items: &[&str], indent: &str) {
    for item in items {
        let _ = writeln!(out, "{indent}'{item}',");
    }
}

/// 渲染 `frontend/src/lib/contracts.gen.ts` 内容（纯 ASCII 注释，供前端静态类型检查直接消费）。
#[must_use]
pub fn render_typescript() -> String {
    let mut out = String::new();
    out.push_str(
        "// Generated by okapi-api::contracts::render_typescript; keep in sync with Rust contracts.\n\n",
    );

    out.push_str("export const ERROR_CODES = {\n");
    for (ident, wire) in crate::error::codes::NAMED {
        let _ = writeln!(out, "  {ident}: '{wire}',");
    }
    out.push_str("} as const\n\n");
    out.push_str("export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES]\n\n");

    out.push_str("export const SESSION_AUTH_CODES: ReadonlySet<string> = new Set([\n");
    push_string_list(&mut out, crate::error::codes::SESSION_AUTH, "  ");
    out.push_str("])\n\n");

    out.push_str("export const KEY_REVOKED_CODES: ReadonlySet<string> = new Set([\n");
    push_string_list(&mut out, crate::error::codes::KEY_REVOKED, "  ");
    out.push_str("])\n\n");

    out.push_str("export const PERMISSIONS = [\n");
    push_string_list(&mut out, crate::permissions::ALL, "  ");
    out.push_str("] as const\n\n");
    out.push_str("export type PermissionCode = (typeof PERMISSIONS)[number]\n\n");

    out.push_str("export const API_KEY_SCOPES = [\n");
    push_string_list(&mut out, crate::permissions::API_KEY_SCOPES, "  ");
    out.push_str("] as const\n");
    out.push_str("export type ApiKeyScope = (typeof API_KEY_SCOPES)[number]\n\n");

    out.push_str("export const TOOL_LOSS_POLICIES = [\n");
    push_string_list(&mut out, TOOL_LOSS_POLICIES, "  ");
    out.push_str("] as const\n");
    out.push_str("export type ToolLossPolicy = (typeof TOOL_LOSS_POLICIES)[number]\n\n");

    out.push_str("export const KNOWN_CLIENT_TYPES = [\n");
    push_string_list(&mut out, KNOWN_CLIENT_TYPES, "  ");
    out.push_str("] as const\n");
    out.push_str("export type KnownClientType = (typeof KNOWN_CLIENT_TYPES)[number]\n\n");

    out.push_str("export const OVERRIDE_OPS = [\n");
    push_string_list(&mut out, OVERRIDE_OPS, "  ");
    out.push_str("] as const\n");
    out.push_str("export type OverrideOp = (typeof OVERRIDE_OPS)[number]\n\n");

    out.push_str("export const OVERRIDE_MATCHERS = [\n");
    push_string_list(&mut out, OVERRIDE_MATCHERS, "  ");
    out.push_str("] as const\n");
    out.push_str("export type OverrideMatcher = (typeof OVERRIDE_MATCHERS)[number]\n\n");

    out.push_str(
        "export interface OverrideCondition {\n  field: string\n  matcher: OverrideMatcher\n  value?: unknown\n}\n\n",
    );
    out.push_str(
        "export interface RequestOverrideRule {\n  name?: string\n  enabled: boolean\n  conditions?: OverrideCondition[]\n  op: OverrideOp\n  path?: string\n  from?: string\n  value?: unknown\n  pattern?: string\n  status?: number\n}\n\n",
    );

    out.push_str("export const ADVANCED_ROUTE_CONVERTERS = [\n");
    push_string_list(&mut out, ADVANCED_ROUTE_CONVERTERS, "  ");
    out.push_str("] as const\n");
    out.push_str(
        "export type AdvancedRouteConverter = (typeof ADVANCED_ROUTE_CONVERTERS)[number]\n\n",
    );
    out.push_str(
        "export interface AdvancedRouteAuth {\n  header?: string\n  prefix?: string\n  query_param?: string\n}\n\n",
    );
    out.push_str(
        "export interface AdvancedRoute {\n  incoming_path: string\n  upstream_path: string\n  stream_upstream_path?: string\n  converter?: string\n  models?: string[]\n  auth?: AdvancedRouteAuth\n  pass_through_body?: boolean\n}\n\n",
    );

    out.push_str("export type LocalPeriod = 'total' | 'day' | 'week' | 'month'\n\n");

    out.push_str(
        "export interface CodexClientGate {\n  official_only?: boolean\n  min_version?: string\n  max_version?: string\n}\n\n",
    );
    out.push_str(
        "export interface LowBalanceRule {\n  threshold_micro: number\n  action?: 'notify' | 'stop'\n}\n\n",
    );
    out.push_str(
        "export interface AccountControl {\n  usage?: { period?: 'hour' | 'day' | 'week' | 'month'; requests?: number | null; tokens?: number | null; cost_micro?: number | null }\n  quota_aware: boolean\n  quota_threshold_pct: number\n  quota_limits?: Record<string, number>\n  quota_keep_limits?: Record<string, number>\n  quota_forecast?: 'off' | 'shadow' | 'enforce'\n  local_tokens?: { cap: number; period?: LocalPeriod } | null\n  local_cost?: { cap_micro: number; period?: LocalPeriod } | null\n  rate_limit_cooldown_secs: number\n  failure_threshold: number\n  failure_cooldown_secs: number\n  refresh_mode: 'managed' | 'external'\n  refresh_margin_secs: number\n}\n\n",
    );
    out.push_str(
        "export type ClientProfile =\n  | { name: 'native' }\n  | {\n      name: 'claude-code'\n      mode: 'auto' | 'passthrough' | 'mimic'\n      revision?: string\n      entrypoint?: 'cli' | 'sdk-cli'\n      request_class?: 'main' | 'auxiliary'\n      native_only?: boolean\n    }\n\n",
    );
    out.push_str(
        "export interface ChannelExtensions {\n  client_profile?: ClientProfile\n  codex_client?: CodexClientGate\n}\n\n",
    );
    out.push_str(
        "export interface ChannelSettings {\n  account_control?: AccountControl\n  thinking_to_content: boolean\n  bill_by_response_model: boolean\n  strip_request_fields: string[]\n  allowed_clients?: string[]\n  responses_native?: boolean\n  tool_loss_policy?: ToolLossPolicy\n  api_version?: string\n  aws_region?: string\n  oauth_token_url?: string\n  balance_refresh?: 'on' | 'off'\n  health_probe?: 'on' | 'off'\n  image_stream_usage?: 'cumulative' | 'per_image'\n  low_balance?: LowBalanceRule\n  extra_headers?: Record<string, string>\n  inject_request_fields?: Record<string, unknown>\n  request_overrides?: RequestOverrideRule[]\n  status_code_mapping?: Record<string, number>\n  advanced_routes?: AdvancedRoute[]\n  extensions?: ChannelExtensions\n}\n\n",
    );
    out.push_str(
        "export interface ChannelSettingsPatch {\n  account_control?: Partial<{ [K in keyof AccountControl]: AccountControl[K] | null }> | null\n  thinking_to_content?: boolean | null\n  bill_by_response_model?: boolean | null\n  strip_request_fields?: string[] | null\n  allowed_clients?: string[] | null\n  responses_native?: boolean | null\n  tool_loss_policy?: ToolLossPolicy | null\n  api_version?: string | null\n  aws_region?: string | null\n  oauth_token_url?: string | null\n  balance_refresh?: 'on' | 'off' | null\n  health_probe?: 'on' | 'off' | null\n  image_stream_usage?: 'cumulative' | 'per_image' | null\n  low_balance?: LowBalanceRule | null\n  extra_headers?: Record<string, string> | null\n  inject_request_fields?: Record<string, unknown> | null\n  request_overrides?: RequestOverrideRule[] | null\n  status_code_mapping?: Record<string, number> | null\n  advanced_routes?: AdvancedRoute[] | null\n  extensions?: {\n    client_profile?: ClientProfile | null\n    codex_client?: CodexClientGate | null\n  } | null\n}\n",
    );

    out
}

/// 生成的 TypeScript 里 `export interface <name> { … }` 的字段名（去掉可选标记）。给前后端契约的
/// 对照测试用：手写的 TS 接口要和 Rust 这边真正收发的字段一一对上。
#[must_use]
pub fn typescript_interface_fields(rendered: &str, name: &str) -> Option<Vec<String>> {
    let start = rendered.find(&format!("export interface {name} {{\n"))?;
    let body = &rendered[start..];
    let end = body.find("\n}")?;
    Some(
        body[..end]
            .lines()
            .skip(1)
            .filter_map(|line| {
                let field = line.strip_prefix("  ")?;
                // 多行嵌套类型的续行与收尾（`  } | null`）不是字段
                if field.starts_with([' ', '}']) {
                    return None;
                }
                let name = field.split(':').next()?.trim_end_matches('?');
                (!name.is_empty()).then(|| name.to_owned())
            })
            .collect(),
    )
}

/// serde 派生的结构体会把字段表交给 `deserialize_struct`：用一个只记录字段表的探针把它取出来
/// （改名之后的线上字段名）。`flatten` 的结构体走 map，取不到，返回空。
#[must_use]
pub fn serde_field_names<T: serde::de::DeserializeOwned>() -> Vec<&'static str> {
    use serde::de::{Error as _, Visitor, value::Error};

    struct Probe<'a>(&'a mut &'static [&'static str]);
    impl<'de> serde::Deserializer<'de> for Probe<'_> {
        type Error = Error;
        fn deserialize_any<V: Visitor<'de>>(self, _: V) -> Result<V::Value, Error> {
            Err(Error::custom("field probe"))
        }
        fn deserialize_struct<V: Visitor<'de>>(
            self,
            _: &'static str,
            fields: &'static [&'static str],
            _: V,
        ) -> Result<V::Value, Error> {
            *self.0 = fields;
            Err(Error::custom("field probe"))
        }
        serde::forward_to_deserialize_any! {
            bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string bytes
            byte_buf option unit unit_struct newtype_struct seq tuple tuple_struct map enum
            identifier ignored_any
        }
    }

    let mut fields: &'static [&'static str] = &[];
    let _ = T::deserialize(Probe(&mut fields));
    fields.to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sorted<I: IntoIterator<Item = S>, S: Into<String>>(names: I) -> Vec<String> {
        let mut names: Vec<String> = names.into_iter().map(Into::into).collect();
        names.sort();
        names
    }

    fn ts_fields(name: &str) -> Vec<String> {
        sorted(
            typescript_interface_fields(&render_typescript(), name)
                .unwrap_or_else(|| panic!("contracts.gen.ts 里没有 interface {name}")),
        )
    }

    /// 手写的 TS 接口与 Rust 真正收发的字段对得上：Rust 加字段而 TS 没跟（或反过来）就红。
    #[test]
    fn typescript_interfaces_list_exactly_the_rust_fields() {
        for (ts, rust) in [
            (
                "RequestOverrideRule",
                serde_field_names::<RequestOverrideRuleDto>(),
            ),
            (
                "OverrideCondition",
                serde_field_names::<OverrideConditionDto>(),
            ),
            ("AdvancedRoute", serde_field_names::<AdvancedRouteDto>()),
            (
                "AdvancedRouteAuth",
                serde_field_names::<AdvancedRouteAuthDto>(),
            ),
            ("LowBalanceRule", serde_field_names::<LowBalanceDto>()),
            ("CodexClientGate", serde_field_names::<CodexClientGateDto>()),
        ] {
            assert_eq!(ts_fields(ts), sorted(rust), "{ts}");
        }

        // flatten 的两个结构体取不到字段表：用不带 `..Default::default()` 的完整字面量列出全部字段，
        // Rust 这边加字段时这里先编译不过
        let extensions = ChannelExtensionsDto {
            client_profile: Some(ClientProfileDto::Native),
            codex_client: Some(CodexClientGateDto::default()),
            extra: Map::new(),
        };
        let keys = |value: Value| sorted(value.as_object().unwrap().keys().cloned());
        assert_eq!(
            ts_fields("ChannelExtensions"),
            keys(serde_json::to_value(&extensions).unwrap())
        );
        let settings = ChannelSettingsDto {
            account_control: Some(json!({})),
            thinking_to_content: Some(true),
            bill_by_response_model: Some(true),
            strip_request_fields: Some(vec![]),
            allowed_clients: Some(vec![]),
            responses_native: Some(true),
            tool_loss_policy: Some(ToolLossPolicyDto::Safe),
            api_version: Some(String::new()),
            aws_region: Some(String::new()),
            oauth_token_url: Some(String::new()),
            balance_refresh: Some(ToggleMode::On),
            health_probe: Some(ToggleMode::On),
            image_stream_usage: Some(ImageStreamUsageDto::Cumulative),
            low_balance: Some(LowBalanceDto {
                threshold_micro: 1,
                action: None,
            }),
            extra_headers: Some(BTreeMap::new()),
            inject_request_fields: Some(Map::new()),
            request_overrides: Some(vec![]),
            status_code_mapping: Some(BTreeMap::new()),
            advanced_routes: Some(vec![]),
            extensions: Some(extensions),
            extra: Map::new(),
        };
        let rust = keys(serde_json::to_value(&settings).unwrap());
        assert_eq!(ts_fields("ChannelSettings"), rust);
        assert_eq!(ts_fields("ChannelSettingsPatch"), rust);
    }

    #[test]
    fn merge_patch_updates_and_removes_fields_without_clobbering_siblings() {
        let base = json!({
            "oauth_token_url": "https://auth.example.com/token",
            "thinking_to_content": false,
            "extra_headers": {"X-One": "1", "X-Two": "2"},
            "extensions": {
                "client_profile": {"name": "claude-code", "mode": "auto"},
                "codex_client": {"official_only": true}
            },
            "account_control": {
                "failure_threshold": 3,
                "quota_aware": true
            }
        });
        let patch = json!({
            "thinking_to_content": true,
            "extra_headers": {"X-One": "updated"},
            "extensions": {
                "client_profile": {"name": "native"},
                "codex_client": null
            },
            "account_control": {
                "failure_threshold": 5
            }
        });
        let merged = merge_channel_settings_patch(&base, &patch).unwrap();
        assert_eq!(merged["oauth_token_url"], "https://auth.example.com/token");
        assert_eq!(merged["thinking_to_content"], true);
        assert_eq!(merged["extra_headers"], json!({"X-One": "updated"}));
        assert_eq!(
            merged["extensions"]["client_profile"],
            json!({"name": "native"})
        );
        assert!(merged["extensions"].get("codex_client").is_none());
        assert_eq!(merged["account_control"]["failure_threshold"], 5);
        assert_eq!(merged["account_control"]["quota_aware"], true);

        let dto: ChannelSettingsDto = serde_json::from_value(merged).unwrap();
        assert_eq!(dto.thinking_to_content, Some(true));
        assert_eq!(
            dto.oauth_token_url.as_deref(),
            Some("https://auth.example.com/token")
        );
        assert!(merge_channel_settings_patch(&base, &json!("bad")).is_err());
    }

    #[test]
    fn typescript_contracts_file_matches_rust_definitions() {
        let on_disk = include_str!("../../../frontend/src/lib/contracts.gen.ts");
        assert_eq!(on_disk, render_typescript());
    }
}
