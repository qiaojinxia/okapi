//! 渠道级声明式请求改写规则（`channels.settings.request_overrides`，借鉴 new-api `param_override` / `header_override`）。
//!
//! 补齐简单顶层 `strip_request_fields` / `inject_request_fields` / 静态 `extra_headers` 的表达边界：
//! 支持嵌套 JSON 路径、条件过滤（模型 / 入口协议 / UA / 请求头 / 请求体字段）、高频 9 种动作
//! （`set` / `delete` / `move` / `copy` / `replace` / `regex_replace` / `set_header` / `delete_header` / `return_error`）。
//!
//! 安全护栏：
//! - 受保护体根键（`model` / `messages` / `input` / `contents` / `system` / `stream` / `provider` /
//!   `previous_response_id` / `conversation`）禁止改写；敏感对话内容路径也禁止作为 `copy` 源或条件读取，
//!   防止管理员借规则篡改计费模型、破坏会话串联或旁路窥探用户消息内容。
//! - 受保护 HTTP 头（鉴权、逐跳、Host、Content-*、x-okapi-request-id）复用 [`crate::http::is_forbidden_header`] 拦截。
//! - 规则数 / 条件数 / 总字节数 / 嵌套深度 / 正则编译尺寸均有界，写入时即校验；空配置热路径零开销。

use crate::http::is_forbidden_header;
use okapi_api::contracts::{
    OverrideConditionDto, OverrideMatcherDto, OverrideOpDto, RequestOverrideRuleDto,
};
use regex::{Regex, RegexBuilder};
use reqwest::header::{HeaderName, HeaderValue};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::collections::hash_map::DefaultHasher;
use std::hash::Hasher as _;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, RwLock};

pub const MAX_RULES: usize = 32;
pub const MAX_CONDITIONS_PER_RULE: usize = 8;
pub const MAX_PAYLOAD_BYTES: usize = 16 * 1024;
pub const MAX_PATH_DEPTH: usize = 8;
pub const MAX_REGEX_LEN: usize = 256;
pub const REGEX_SIZE_LIMIT: usize = 64 * 1024;
pub const MAX_ERROR_REASON_LEN: usize = 128;
const RUNTIME_CACHE_CAP: usize = 256;

struct LruEntry<V> {
    value: V,
    last_used: AtomicU64,
}

type RulesCacheMap = HashMap<u64, LruEntry<(Value, Arc<[RequestOverrideRuleDto]>)>>;

static CACHE_TICK: AtomicU64 = AtomicU64::new(1);
static RULES_CACHE: LazyLock<RwLock<RulesCacheMap>> = LazyLock::new(|| RwLock::new(HashMap::new()));
static REGEX_CACHE: LazyLock<RwLock<HashMap<String, LruEntry<Arc<Regex>>>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

fn next_cache_tick() -> u64 {
    CACHE_TICK.fetch_add(1, Ordering::Relaxed)
}

/// 命中快路径仅读取当前 tick 并按需更新，避免每次请求执行跨核 `LOCK XADD` 缓存行乒乓。
fn touch_cache_tick(last_used: &AtomicU64) {
    let tick = CACHE_TICK.load(Ordering::Relaxed);
    if last_used.load(Ordering::Relaxed) != tick {
        last_used.store(tick, Ordering::Relaxed);
    }
}

fn evict_lru_one<K: Eq + std::hash::Hash + Clone, V>(
    map: &mut HashMap<K, LruEntry<V>>,
    cap: usize,
) {
    while map.len() >= cap {
        let Some(oldest) = map
            .iter()
            .min_by_key(|(_, entry)| entry.last_used.load(Ordering::Relaxed))
            .map(|(k, _)| k.clone())
        else {
            break;
        };
        map.remove(&oldest);
    }
}

/// 零分配结构化 JSON 哈希：供 `request_overrides` 与 `advanced_routes` 热路径缓存键复用。
pub(crate) fn structural_json_hash(value: &Value) -> u64 {
    fn feed(value: &Value, hasher: &mut DefaultHasher) {
        match value {
            Value::Null => hasher.write_u8(0),
            Value::Bool(b) => {
                hasher.write_u8(1);
                hasher.write_u8(u8::from(*b));
            }
            Value::Number(n) => {
                hasher.write_u8(2);
                if let Some(i) = n.as_i64() {
                    hasher.write_u8(0);
                    hasher.write_i64(i);
                } else if let Some(u) = n.as_u64() {
                    hasher.write_u8(1);
                    hasher.write_u64(u);
                } else if let Some(f) = n.as_f64() {
                    hasher.write_u8(2);
                    hasher.write_u64(f.to_bits());
                }
            }
            Value::String(s) => {
                hasher.write_u8(3);
                hasher.write_usize(s.len());
                hasher.write(s.as_bytes());
            }
            Value::Array(items) => {
                hasher.write_u8(4);
                hasher.write_usize(items.len());
                for item in items {
                    feed(item, hasher);
                }
            }
            Value::Object(map) => {
                hasher.write_u8(5);
                hasher.write_usize(map.len());
                for (k, v) in map {
                    hasher.write_usize(k.len());
                    hasher.write(k.as_bytes());
                    feed(v, hasher);
                }
            }
        }
    }
    let mut hasher = DefaultHasher::new();
    feed(value, &mut hasher);
    hasher.finish()
}

/// `UpstreamError::Build` 承载 `return_error` 拒绝的前缀（`override_reject:<status>:<reason>`）。
pub const OVERRIDE_REJECT_PREFIX: &str = "override_reject:";

/// 禁止渠道 `strip_request_fields` 剥离的顶层字段：保护计费、会话串联、提示词原文与多候选/异步开关。
pub const PROTECTED_STRIP_FIELDS: &[&str] = &[
    "model",
    "messages",
    "input",
    "contents",
    "system",
    "instructions",
    "systemInstruction",
    "system_instruction",
    "stream",
    "previous_response_id",
    "conversation",
    "background",
    "n",
    "candidateCount",
    "candidate_count",
];

/// 禁止渠道 `inject_request_fields` 与 `request_overrides` 写入 / 删除 / 移动的顶层字段。
pub const PROTECTED_INJECT_FIELDS: &[&str] = &[
    "model",
    "messages",
    "input",
    "contents",
    "system",
    "instructions",
    "systemInstruction",
    "system_instruction",
    "stream",
    "provider",
    "previous_response_id",
    "conversation",
    "background",
    "n",
    "candidateCount",
    "candidate_count",
    "service_tier",
];

/// 禁止作为写入 / 删除 / 移动目标的顶层体字段：保护计费、会话串联、提示词原文、服务档位与多候选/异步开关。
const PROTECTED_WRITE_ROOTS: &[&str] = PROTECTED_INJECT_FIELDS;

/// 禁止写入的嵌套体路径（保护 Gemini 多候选计费开关，覆盖驼峰与蛇形全部组合）。
const PROTECTED_WRITE_PATHS: &[&[&str]] = &[
    &["generationConfig", "candidateCount"],
    &["generationConfig", "candidate_count"],
    &["generation_config", "candidateCount"],
    &["generation_config", "candidate_count"],
];

/// 禁止作为 `copy` 源或 `body:` 条件读取的敏感对话正文路径。
const SENSITIVE_READ_ROOTS: &[&str] = &[
    "messages",
    "input",
    "contents",
    "system",
    "instructions",
    "systemInstruction",
    "system_instruction",
];

/// 单字段字符串替换产出的硬上限（1 MiB），防止短串换长串放大导致单请求 OOM。
const MAX_REPLACE_OUTPUT_CAP: usize = 1024 * 1024;
const REPLACE_GROWTH_SLACK: usize = 64 * 1024;

fn is_protected_write_path(parts: &[&str]) -> bool {
    parts
        .first()
        .is_some_and(|root| PROTECTED_WRITE_ROOTS.contains(root))
        || PROTECTED_WRITE_PATHS
            .iter()
            .any(|protected| parts.starts_with(protected))
}

fn replace_output_limit(input_len: usize) -> usize {
    let cap = input_len.max(MAX_REPLACE_OUTPUT_CAP);
    input_len
        .saturating_mul(2)
        .saturating_add(REPLACE_GROWTH_SLACK)
        .min(cap)
}

/// 规则求值上下文（全部借用，热路径零克隆）。
pub struct OverrideContext<'a> {
    pub model: &'a str,
    pub requested_model: &'a str,
    pub upstream_model: &'a str,
    pub ingress: &'a str,
    pub user_agent: Option<&'a str>,
    pub client_headers: &'a [(String, String)],
}

/// 规则执行产出的出站 Header 增量补丁。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OverrideHeaderPatch {
    pub set: Vec<(String, String)>,
    pub delete: Vec<String>,
}

impl OverrideHeaderPatch {
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.set.is_empty() && self.delete.is_empty()
    }

    /// 将补丁应用到出站 `extra_headers`（先按大小写不敏感移除，再覆盖写入；受保护头永远跳过）。
    pub fn apply_to(&self, headers: &mut Vec<(String, String)>) {
        if self.is_empty() {
            return;
        }
        for name in &self.delete {
            if is_forbidden_header(name) {
                continue;
            }
            headers.retain(|(existing, _)| !existing.eq_ignore_ascii_case(name));
        }
        for (name, val) in &self.set {
            if is_forbidden_header(name)
                || HeaderName::from_bytes(name.as_bytes()).is_err()
                || HeaderValue::from_str(val).is_err()
            {
                continue;
            }
            headers.retain(|(existing, _)| !existing.eq_ignore_ascii_case(name));
            headers.push((name.clone(), val.clone()));
        }
    }
}

/// 规则执行结果。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OverrideOutcome {
    pub body_changed: bool,
    pub headers: OverrideHeaderPatch,
}

/// `return_error` 命中后的短路拒绝。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct OverrideRejection {
    pub status: u16,
    pub reason: String,
}

/// 单条条件求值轨迹（供管理端 Dry-Run 展示）。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct ConditionTrace {
    pub field: String,
    pub matcher: OverrideMatcherDto,
    pub matched: bool,
}

/// 单条规则 Dry-Run 轨迹。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct RuleTrace {
    pub index: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub op: OverrideOpDto,
    pub enabled: bool,
    pub matched: bool,
    pub applied: bool,
    /// `disabled` | `condition_unmatched` | `no_effect` | `short_circuited`
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skip_reason: Option<&'static str>,
    pub conditions: Vec<ConditionTrace>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rejected: Option<OverrideRejection>,
}

/// `dry_run_rules` 返回值：含实际改写结果、可选短路拒绝与每条规则明细轨迹。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DryRunOutcome {
    pub outcome: OverrideOutcome,
    pub rejected: Option<OverrideRejection>,
    pub traces: Vec<RuleTrace>,
}

impl OverrideRejection {
    /// 编码为 `UpstreamError::Build` 载荷。
    #[must_use]
    pub fn encode_build_reason(&self) -> String {
        format!("{OVERRIDE_REJECT_PREFIX}{}:{}", self.status, self.reason)
    }

    /// 从 `UpstreamError::Build` 载荷解码。
    #[must_use]
    pub fn decode_build_reason(raw: &str) -> Option<Self> {
        let rest = raw.strip_prefix(OVERRIDE_REJECT_PREFIX)?;
        let (status_str, reason) = rest.split_once(':')?;
        let status: u16 = status_str.parse().ok()?;
        if !(400..=599).contains(&status) {
            return None;
        }
        let reason = if reason.is_empty() {
            "override_rejected".to_owned()
        } else {
            reason.to_owned()
        };
        Some(Self { status, reason })
    }
}

/// 写入端完整校验 `settings.request_overrides`。
/// `null` 返回空表；任何非法字段、越界数量、受保护路径或坏正则立即拒掉。
pub fn validate_rules_value(value: &Value) -> Result<Vec<RequestOverrideRuleDto>, &'static str> {
    if value.is_null() {
        return Ok(Vec::new());
    }
    if !value.is_array() {
        return Err("request_overrides");
    }
    if serde_json::to_vec(value)
        .ok()
        .is_none_or(|buf| buf.len() > MAX_PAYLOAD_BYTES)
    {
        return Err("request_overrides");
    }
    let rules: Vec<RequestOverrideRuleDto> =
        serde_json::from_value(value.clone()).map_err(|_| "request_overrides")?;
    if rules.len() > MAX_RULES {
        return Err("request_overrides");
    }
    for rule in &rules {
        validate_rule(rule)?;
    }
    Ok(rules)
}

/// 热路径解析：若 `value` 为 `Null` 或空数组返回 `None`（零开销跳过）；非空时命中进程内有界缓存免反序列化。
#[must_use]
pub fn parse_rules_runtime(value: &Value) -> Option<Arc<[RequestOverrideRuleDto]>> {
    let arr = value.as_array()?;
    if arr.is_empty() {
        return None;
    }
    let key = structural_json_hash(value);
    if let Ok(guard) = RULES_CACHE.read()
        && let Some(entry) = guard.get(&key)
        && &entry.value.0 == value
    {
        touch_cache_tick(&entry.last_used);
        return Some(Arc::clone(&entry.value.1));
    }
    let parsed: Vec<RequestOverrideRuleDto> = serde_json::from_value(value.clone()).ok()?;
    if parsed.is_empty() {
        return None;
    }
    let arc: Arc<[RequestOverrideRuleDto]> = Arc::from(parsed);
    if let Ok(mut guard) = RULES_CACHE.write() {
        evict_lru_one(&mut guard, RUNTIME_CACHE_CAP);
        guard.insert(
            key,
            LruEntry {
                value: (value.clone(), Arc::clone(&arc)),
                last_used: AtomicU64::new(next_cache_tick()),
            },
        );
    }
    Some(arc)
}

fn validate_rule(rule: &RequestOverrideRuleDto) -> Result<(), &'static str> {
    if let Some(name) = &rule.name
        && (name.len() > 128 || name.chars().any(char::is_control))
    {
        return Err("request_overrides");
    }
    if rule.conditions.len() > MAX_CONDITIONS_PER_RULE {
        return Err("request_overrides");
    }
    for cond in &rule.conditions {
        validate_condition(cond)?;
    }
    match rule.op {
        OverrideOpDto::Set => {
            validate_body_path(&rule.path, true)?;
            if rule.value.is_none() {
                return Err("request_overrides");
            }
        }
        OverrideOpDto::Delete => {
            validate_body_path(&rule.path, true)?;
        }
        OverrideOpDto::Move => {
            let from = rule.from.as_deref().ok_or("request_overrides")?;
            validate_body_path(from, true)?;
            validate_body_path(&rule.path, true)?;
        }
        OverrideOpDto::Copy => {
            let from = rule.from.as_deref().ok_or("request_overrides")?;
            validate_read_body_path(from)?;
            validate_body_path(&rule.path, true)?;
        }
        OverrideOpDto::Replace => {
            validate_body_path(&rule.path, true)?;
            let pat = rule.pattern.as_deref().ok_or("request_overrides")?;
            if pat.is_empty() || pat.len() > MAX_REGEX_LEN {
                return Err("request_overrides");
            }
            if rule.value.as_ref().is_some_and(|v| !v.is_string()) {
                return Err("request_overrides");
            }
        }
        OverrideOpDto::RegexReplace => {
            validate_body_path(&rule.path, true)?;
            let pat = rule.pattern.as_deref().ok_or("request_overrides")?;
            compile_bounded_regex(pat)?;
            if rule.value.as_ref().is_some_and(|v| !v.is_string()) {
                return Err("request_overrides");
            }
        }
        OverrideOpDto::SetHeader => {
            validate_header_name(&rule.path)?;
            let val = rule
                .value
                .as_ref()
                .and_then(Value::as_str)
                .ok_or("request_overrides")?;
            if HeaderValue::from_str(val).is_err() {
                return Err("request_overrides");
            }
        }
        OverrideOpDto::DeleteHeader => {
            validate_header_name(&rule.path)?;
        }
        OverrideOpDto::ReturnError => {
            let status = rule.status.unwrap_or(400);
            if !(400..=599).contains(&status) {
                return Err("request_overrides");
            }
            if let Some(val) = &rule.value {
                let Some(reason) = val.as_str() else {
                    return Err("request_overrides");
                };
                if reason.len() > MAX_ERROR_REASON_LEN || reason.chars().any(char::is_control) {
                    return Err("request_overrides");
                }
            }
        }
    }
    Ok(())
}

fn validate_condition(cond: &OverrideConditionDto) -> Result<(), &'static str> {
    let field = cond.field.trim();
    if field.is_empty() || field.len() > 160 || field.chars().any(char::is_control) {
        return Err("request_overrides");
    }
    if matches!(
        field,
        "model" | "requested_model" | "upstream_model" | "ingress" | "user_agent"
    ) {
        // valid built-in context field
    } else if let Some(header_name) = field.strip_prefix("header:") {
        let name = header_name.trim();
        if name.is_empty()
            || is_forbidden_header(name)
            || HeaderName::from_bytes(name.as_bytes()).is_err()
        {
            return Err("request_overrides");
        }
    } else if let Some(body_path) = field.strip_prefix("body:") {
        validate_read_body_path(body_path)?;
    } else {
        return Err("request_overrides");
    }

    match cond.matcher {
        OverrideMatcherDto::Exists | OverrideMatcherDto::Missing => Ok(()),
        OverrideMatcherDto::Regex => {
            let pat = cond
                .value
                .as_ref()
                .and_then(Value::as_str)
                .ok_or("request_overrides")?;
            compile_bounded_regex(pat)?;
            Ok(())
        }
        OverrideMatcherDto::Gt
        | OverrideMatcherDto::Gte
        | OverrideMatcherDto::Lt
        | OverrideMatcherDto::Lte => {
            if cond.value.as_ref().and_then(value_as_f64).is_none() {
                return Err("request_overrides");
            }
            Ok(())
        }
        OverrideMatcherDto::Eq
        | OverrideMatcherDto::Neq
        | OverrideMatcherDto::Prefix
        | OverrideMatcherDto::Suffix
        | OverrideMatcherDto::Contains => {
            if cond.value.is_none() {
                return Err("request_overrides");
            }
            Ok(())
        }
    }
}

fn validate_header_name(raw: &str) -> Result<(), &'static str> {
    let name = raw.trim();
    if name.is_empty()
        || is_forbidden_header(name)
        || HeaderName::from_bytes(name.as_bytes()).is_err()
    {
        return Err("request_overrides");
    }
    Ok(())
}

fn split_path(path: &str) -> Result<Vec<&str>, &'static str> {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed.len() > 160 {
        return Err("request_overrides");
    }
    let parts: Vec<&str> = trimmed.split('.').collect();
    if parts.is_empty() || parts.len() > MAX_PATH_DEPTH {
        return Err("request_overrides");
    }
    for seg in &parts {
        if seg.is_empty() || seg.chars().any(char::is_control) {
            return Err("request_overrides");
        }
    }
    Ok(parts)
}

fn validate_body_path(path: &str, check_protected_write: bool) -> Result<(), &'static str> {
    let parts = split_path(path)?;
    if check_protected_write && is_protected_write_path(&parts) {
        return Err("request_overrides");
    }
    Ok(())
}

fn validate_read_body_path(path: &str) -> Result<(), &'static str> {
    let parts = split_path(path)?;
    if SENSITIVE_READ_ROOTS.contains(&parts[0]) {
        return Err("request_overrides");
    }
    Ok(())
}

fn compile_bounded_regex(pattern: &str) -> Result<Regex, &'static str> {
    if pattern.is_empty() || pattern.len() > MAX_REGEX_LEN {
        return Err("request_overrides");
    }
    RegexBuilder::new(pattern)
        .size_limit(REGEX_SIZE_LIMIT)
        .build()
        .map_err(|_| "request_overrides")
}

fn cached_regex(pattern: &str) -> Result<Arc<Regex>, &'static str> {
    if let Ok(guard) = REGEX_CACHE.read()
        && let Some(entry) = guard.get(pattern)
    {
        touch_cache_tick(&entry.last_used);
        return Ok(Arc::clone(&entry.value));
    }
    let compiled = Arc::new(compile_bounded_regex(pattern)?);
    if let Ok(mut guard) = REGEX_CACHE.write() {
        evict_lru_one(&mut guard, RUNTIME_CACHE_CAP);
        guard.insert(
            pattern.to_owned(),
            LruEntry {
                value: Arc::clone(&compiled),
                last_used: AtomicU64::new(next_cache_tick()),
            },
        );
    }
    Ok(compiled)
}

/// 按序执行规则集：每条启用且全部条件命中的规则立即作用于 `body` / `headers`；
/// 命中 `return_error` 立刻短路返回 `Err(OverrideRejection)`。
pub fn apply_rules(
    rules: &[RequestOverrideRuleDto],
    ctx: &OverrideContext<'_>,
    body: &mut Value,
) -> Result<OverrideOutcome, OverrideRejection> {
    let mut outcome = OverrideOutcome::default();
    for rule in rules {
        if !rule.enabled || !rule.conditions.iter().all(|c| eval_condition(c, ctx, body)) {
            continue;
        }
        match rule.op {
            OverrideOpDto::Set
            | OverrideOpDto::Delete
            | OverrideOpDto::Move
            | OverrideOpDto::Copy
            | OverrideOpDto::Replace
            | OverrideOpDto::RegexReplace => {
                if apply_body_op(rule, body) {
                    outcome.body_changed = true;
                }
            }
            OverrideOpDto::SetHeader | OverrideOpDto::DeleteHeader => {
                apply_header_op(rule, &mut outcome.headers);
            }
            OverrideOpDto::ReturnError => {
                return Err(build_rejection(rule));
            }
        }
    }
    Ok(outcome)
}

/// 按序执行规则集（Dry-Run 模式）：复用与 [`apply_rules`] 同一套求值与改写实现，
/// 同时返回每条规则及每个条件的命中/跳过原因，便于控制台在保存前预览生效轨迹。
pub fn dry_run_rules(
    rules: &[RequestOverrideRuleDto],
    ctx: &OverrideContext<'_>,
    body: &mut Value,
) -> DryRunOutcome {
    let mut result = DryRunOutcome {
        outcome: OverrideOutcome::default(),
        rejected: None,
        traces: Vec::with_capacity(rules.len()),
    };
    for (index, rule) in rules.iter().enumerate() {
        let trace = eval_rule_dry_run(index, rule, ctx, body, &mut result);
        result.traces.push(trace);
    }
    result
}

fn eval_rule_dry_run(
    index: usize,
    rule: &RequestOverrideRuleDto,
    ctx: &OverrideContext<'_>,
    body: &mut Value,
    result: &mut DryRunOutcome,
) -> RuleTrace {
    let mut trace = RuleTrace {
        index,
        name: rule.name.clone(),
        op: rule.op,
        enabled: rule.enabled,
        matched: false,
        applied: false,
        skip_reason: None,
        conditions: Vec::new(),
        rejected: None,
    };
    if result.rejected.is_some() {
        trace.skip_reason = Some("short_circuited");
        return trace;
    }
    if !rule.enabled {
        trace.skip_reason = Some("disabled");
        return trace;
    }
    trace.conditions = rule
        .conditions
        .iter()
        .map(|c| ConditionTrace {
            field: c.field.clone(),
            matcher: c.matcher,
            matched: eval_condition(c, ctx, body),
        })
        .collect();
    if !trace.conditions.iter().all(|c| c.matched) {
        trace.skip_reason = Some("condition_unmatched");
        return trace;
    }
    trace.matched = true;
    match rule.op {
        OverrideOpDto::Set
        | OverrideOpDto::Delete
        | OverrideOpDto::Move
        | OverrideOpDto::Copy
        | OverrideOpDto::Replace
        | OverrideOpDto::RegexReplace => {
            if apply_body_op(rule, body) {
                result.outcome.body_changed = true;
                trace.applied = true;
            } else {
                trace.skip_reason = Some("no_effect");
            }
        }
        OverrideOpDto::SetHeader | OverrideOpDto::DeleteHeader => {
            let before = result.outcome.headers.clone();
            apply_header_op(rule, &mut result.outcome.headers);
            if result.outcome.headers == before {
                trace.skip_reason = Some("no_effect");
            } else {
                trace.applied = true;
            }
        }
        OverrideOpDto::ReturnError => {
            let rej = build_rejection(rule);
            trace.applied = true;
            trace.rejected = Some(rej.clone());
            result.rejected = Some(rej);
        }
    }
    trace
}

/// 写入 `generationConfig` / `generation_config` 父对象时剥离多候选计费字段，防止覆盖父节点绕过子路径保护。
fn sanitize_parent_write(parts: &[&str], mut val: Value) -> Value {
    if let [parent] = parts
        && matches!(*parent, "generationConfig" | "generation_config")
        && let Some(obj) = val.as_object_mut()
    {
        obj.remove("candidateCount");
        obj.remove("candidate_count");
    }
    val
}

fn apply_body_op(rule: &RequestOverrideRuleDto, body: &mut Value) -> bool {
    match rule.op {
        OverrideOpDto::Set => {
            if let (Ok(parts), Some(val)) = (split_path(&rule.path), rule.value.as_ref())
                && !is_protected_write_path(&parts)
            {
                let sanitized = sanitize_parent_write(&parts, val.clone());
                return set_path(body, &parts, sanitized);
            }
            false
        }
        OverrideOpDto::Delete => split_path(&rule.path)
            .ok()
            .filter(|parts| !is_protected_write_path(parts))
            .and_then(|parts| delete_path(body, &parts))
            .is_some(),
        OverrideOpDto::Move => {
            if let (Some(from_raw), Ok(to_parts)) = (rule.from.as_deref(), split_path(&rule.path))
                && let Ok(from_parts) = split_path(from_raw)
                && !is_protected_write_path(&from_parts)
                && !is_protected_write_path(&to_parts)
                && let Some(moved) = delete_path(body, &from_parts)
            {
                let sanitized = sanitize_parent_write(&to_parts, moved);
                let _ = set_path(body, &to_parts, sanitized);
                return true;
            }
            false
        }
        OverrideOpDto::Copy => {
            if let (Some(from_raw), Ok(to_parts)) = (rule.from.as_deref(), split_path(&rule.path))
                && let Ok(from_parts) = split_path(from_raw)
                && !SENSITIVE_READ_ROOTS.contains(&from_parts[0])
                && !is_protected_write_path(&to_parts)
                && let Some(cloned) = get_path(body, &from_parts).cloned()
            {
                let sanitized = sanitize_parent_write(&to_parts, cloned);
                return set_path(body, &to_parts, sanitized);
            }
            false
        }
        OverrideOpDto::Replace => apply_string_replace(rule, body, false),
        OverrideOpDto::RegexReplace => apply_string_replace(rule, body, true),
        OverrideOpDto::SetHeader | OverrideOpDto::DeleteHeader | OverrideOpDto::ReturnError => {
            false
        }
    }
}

fn bounded_literal_replace(
    text: &str,
    pat: &str,
    replacement: &str,
    limit: usize,
) -> Option<String> {
    let mut out = String::new();
    let mut last = 0;
    let mut matched = false;
    for (idx, _) in text.match_indices(pat) {
        matched = true;
        let prefix = &text[last..idx];
        let next_len = out
            .len()
            .checked_add(prefix.len())?
            .checked_add(replacement.len())?;
        if next_len > limit {
            return None;
        }
        out.push_str(prefix);
        out.push_str(replacement);
        last = idx + pat.len();
    }
    if !matched {
        return None;
    }
    let tail = &text[last..];
    if out.len().checked_add(tail.len())? > limit {
        return None;
    }
    out.push_str(tail);
    Some(out)
}

fn push_bounded(out: &mut String, slice: &str, limit: usize) -> Option<()> {
    if out.len().checked_add(slice.len())? > limit {
        return None;
    }
    out.push_str(slice);
    Some(())
}

/// 与 `regex::Captures::expand` 语义对齐的有界展开器：逐段写入并在每次追加前校验 `limit`，
/// 避免替换模板含大量 `$0` 反向引用时在判长前先分配数 GiB 内存导致 OOM。
fn expand_bounded(
    caps: &regex::Captures<'_>,
    replacement: &str,
    out: &mut String,
    limit: usize,
) -> Option<()> {
    let bytes = replacement.as_bytes();
    let mut i = 0;
    let mut lit_start = 0;
    while i < bytes.len() {
        if bytes[i] != b'$' {
            i += 1;
            continue;
        }
        if i + 1 >= bytes.len() {
            break;
        }
        let next = bytes[i + 1];
        if next == b'$' {
            push_bounded(out, &replacement[lit_start..=i], limit)?;
            i += 2;
            lit_start = i;
            continue;
        }
        if next == b'{' {
            if let Some(rel_end) = bytes[i + 2..].iter().position(|&b| b == b'}') {
                let name = &replacement[i + 2..i + 2 + rel_end];
                if !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                {
                    push_bounded(out, &replacement[lit_start..i], limit)?;
                    let matched = if let Ok(idx) = name.parse::<usize>() {
                        caps.get(idx)
                    } else {
                        caps.name(name)
                    };
                    if let Some(m) = matched {
                        push_bounded(out, m.as_str(), limit)?;
                    }
                    i = i + 2 + rel_end + 1;
                    lit_start = i;
                    continue;
                }
            }
            i += 1;
            continue;
        }
        if next.is_ascii_alphanumeric() || next == b'_' {
            let mut end = i + 2;
            while end < bytes.len() && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_') {
                end += 1;
            }
            let name = &replacement[i + 1..end];
            push_bounded(out, &replacement[lit_start..i], limit)?;
            let matched = if let Ok(idx) = name.parse::<usize>() {
                caps.get(idx)
            } else {
                caps.name(name)
            };
            if let Some(m) = matched {
                push_bounded(out, m.as_str(), limit)?;
            }
            i = end;
            lit_start = i;
            continue;
        }
        i += 1;
    }
    push_bounded(out, &replacement[lit_start..], limit)
}

fn bounded_regex_replace(
    re: &Regex,
    text: &str,
    replacement: &str,
    limit: usize,
) -> Option<String> {
    let mut out = String::new();
    let mut last = 0;
    let mut matched = false;
    for caps in re.captures_iter(text) {
        let Some(m) = caps.get(0) else {
            continue;
        };
        matched = true;
        push_bounded(&mut out, &text[last..m.start()], limit)?;
        expand_bounded(&caps, replacement, &mut out, limit)?;
        last = m.end();
    }
    if !matched {
        return None;
    }
    push_bounded(&mut out, &text[last..], limit)?;
    Some(out)
}

fn apply_string_replace(rule: &RequestOverrideRuleDto, body: &mut Value, is_regex: bool) -> bool {
    let Ok(parts) = split_path(&rule.path) else {
        return false;
    };
    let Some(pat) = rule.pattern.as_deref() else {
        return false;
    };
    if is_protected_write_path(&parts) || pat.is_empty() {
        return false;
    }
    let replacement = rule.value.as_ref().and_then(Value::as_str).unwrap_or("");
    let Some(target) = get_path_mut(body, &parts) else {
        return false;
    };
    let Some(text) = target.as_str() else {
        return false;
    };
    let limit = replace_output_limit(text.len());
    let next = if is_regex {
        let Ok(re) = cached_regex(pat) else {
            return false;
        };
        bounded_regex_replace(&re, text, replacement, limit)
    } else {
        bounded_literal_replace(text, pat, replacement, limit)
    };
    if let Some(next) = next
        && next != text
    {
        *target = Value::String(next);
        return true;
    }
    false
}

fn apply_header_op(rule: &RequestOverrideRuleDto, patch: &mut OverrideHeaderPatch) {
    let name = rule.path.trim();
    if is_forbidden_header(name) || HeaderName::from_bytes(name.as_bytes()).is_err() {
        return;
    }
    match rule.op {
        OverrideOpDto::SetHeader => {
            if let Some(val) = rule.value.as_ref().and_then(Value::as_str)
                && HeaderValue::from_str(val).is_ok()
            {
                patch
                    .set
                    .retain(|(existing, _)| !existing.eq_ignore_ascii_case(name));
                patch.set.push((name.to_owned(), val.to_owned()));
            }
        }
        OverrideOpDto::DeleteHeader => {
            patch
                .set
                .retain(|(existing, _)| !existing.eq_ignore_ascii_case(name));
            if !patch
                .delete
                .iter()
                .any(|existing| existing.eq_ignore_ascii_case(name))
            {
                patch.delete.push(name.to_owned());
            }
        }
        _ => {}
    }
}

fn build_rejection(rule: &RequestOverrideRuleDto) -> OverrideRejection {
    let status = rule
        .status
        .filter(|s| (400..=599).contains(s))
        .unwrap_or(400);
    let reason = rule
        .value
        .as_ref()
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= MAX_ERROR_REASON_LEN)
        .unwrap_or("override_rejected")
        .to_owned();
    OverrideRejection { status, reason }
}

fn eval_condition(cond: &OverrideConditionDto, ctx: &OverrideContext<'_>, body: &Value) -> bool {
    let actual: Option<Value> = match cond.field.trim() {
        "model" => Some(Value::String(ctx.model.to_owned())),
        "requested_model" => Some(Value::String(ctx.requested_model.to_owned())),
        "upstream_model" => Some(Value::String(ctx.upstream_model.to_owned())),
        "ingress" => Some(Value::String(ctx.ingress.to_owned())),
        "user_agent" => ctx.user_agent.map(|ua| Value::String(ua.to_owned())),
        other => {
            if let Some(header_name) = other.strip_prefix("header:") {
                let target = header_name.trim();
                if is_forbidden_header(target) {
                    return false;
                }
                ctx.client_headers
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case(target))
                    .map(|(_, v)| Value::String(v.clone()))
                    .or_else(|| {
                        target
                            .eq_ignore_ascii_case("user-agent")
                            .then_some(ctx.user_agent)
                            .flatten()
                            .map(|ua| Value::String(ua.to_owned()))
                    })
            } else if let Some(body_path) = other.strip_prefix("body:") {
                split_path(body_path)
                    .ok()
                    .filter(|parts| !SENSITIVE_READ_ROOTS.contains(&parts[0]))
                    .and_then(|parts| get_path(body, &parts).cloned())
            } else {
                None
            }
        }
    };

    match cond.matcher {
        OverrideMatcherDto::Exists => actual.is_some_and(|v| !v.is_null()),
        OverrideMatcherDto::Missing => actual.is_none_or(|v| v.is_null()),
        OverrideMatcherDto::Eq => match (&actual, &cond.value) {
            (Some(a), Some(b)) => values_equal(a, b),
            _ => false,
        },
        OverrideMatcherDto::Neq => match (&actual, &cond.value) {
            (Some(a), Some(b)) => !values_equal(a, b),
            (None, Some(_)) => true,
            _ => false,
        },
        OverrideMatcherDto::Prefix => match (
            actual.as_ref().and_then(value_as_string),
            cond.value.as_ref().and_then(value_as_string),
        ) {
            (Some(a), Some(b)) => a.starts_with(b.as_str()),
            _ => false,
        },
        OverrideMatcherDto::Suffix => match (
            actual.as_ref().and_then(value_as_string),
            cond.value.as_ref().and_then(value_as_string),
        ) {
            (Some(a), Some(b)) => a.ends_with(b.as_str()),
            _ => false,
        },
        OverrideMatcherDto::Contains => match (
            actual.as_ref().and_then(value_as_string),
            cond.value.as_ref().and_then(value_as_string),
        ) {
            (Some(a), Some(b)) => a.contains(b.as_str()),
            _ => false,
        },
        OverrideMatcherDto::Regex => {
            let Some(a) = actual.as_ref().and_then(value_as_string) else {
                return false;
            };
            let Some(pat) = cond.value.as_ref().and_then(Value::as_str) else {
                return false;
            };
            cached_regex(pat).is_ok_and(|re| re.is_match(&a))
        }
        OverrideMatcherDto::Gt
        | OverrideMatcherDto::Gte
        | OverrideMatcherDto::Lt
        | OverrideMatcherDto::Lte => {
            let (Some(a), Some(b)) = (
                actual.as_ref().and_then(value_as_f64),
                cond.value.as_ref().and_then(value_as_f64),
            ) else {
                return false;
            };
            match cond.matcher {
                OverrideMatcherDto::Gt => a > b,
                OverrideMatcherDto::Gte => a >= b,
                OverrideMatcherDto::Lt => a < b,
                OverrideMatcherDto::Lte => a <= b,
                _ => false,
            }
        }
    }
}

fn values_equal(a: &Value, b: &Value) -> bool {
    if a == b {
        return true;
    }
    match (value_as_f64(a), value_as_f64(b)) {
        (Some(fa), Some(fb)) if a.is_number() || b.is_number() => (fa - fb).abs() < f64::EPSILON,
        _ => false,
    }
}

fn value_as_string(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

fn value_as_f64(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64().filter(|x| x.is_finite()),
        Value::String(s) => s.trim().parse::<f64>().ok().filter(|x| x.is_finite()),
        _ => None,
    }
}

fn get_path<'a>(root: &'a Value, parts: &[&str]) -> Option<&'a Value> {
    let mut cur = root;
    for seg in parts {
        cur = cur.as_object()?.get(*seg)?;
    }
    Some(cur)
}

fn get_path_mut<'a>(root: &'a mut Value, parts: &[&str]) -> Option<&'a mut Value> {
    let mut cur = root;
    for seg in parts {
        cur = cur.as_object_mut()?.get_mut(*seg)?;
    }
    Some(cur)
}

fn set_path(root: &mut Value, parts: &[&str], value: Value) -> bool {
    let Some((last, parents)) = parts.split_last() else {
        return false;
    };
    let mut cur = root;
    for seg in parents {
        let Some(obj) = cur.as_object_mut() else {
            return false;
        };
        let entry = obj
            .entry((*seg).to_owned())
            .or_insert_with(|| Value::Object(Map::new()));
        if !entry.is_object() {
            *entry = Value::Object(Map::new());
        }
        cur = entry;
    }
    let Some(obj) = cur.as_object_mut() else {
        return false;
    };
    obj.insert((*last).to_owned(), value);
    true
}

fn delete_path(root: &mut Value, parts: &[&str]) -> Option<Value> {
    let (last, parents) = parts.split_last()?;
    let mut cur = root;
    for seg in parents {
        cur = cur.as_object_mut()?.get_mut(*seg)?;
    }
    cur.as_object_mut()?.remove(*last)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ctx<'a>() -> OverrideContext<'a> {
        OverrideContext {
            model: "gpt-5",
            requested_model: "gpt-5",
            upstream_model: "gpt-5-2026",
            ingress: "openai",
            user_agent: Some("MyAgent/2.1"),
            client_headers: &[],
        }
    }

    #[test]
    fn validates_and_rejects_protected_paths_and_forbidden_headers() {
        assert_eq!(validate_rules_value(&Value::Null).unwrap(), Vec::new());
        assert_eq!(validate_rules_value(&json!([])).unwrap(), Vec::new());

        for bad in [
            json!([{"op":"set","path":"model","value":"other"}]),
            json!([{"op":"delete","path":"messages"}]),
            json!([{"op":"set","path":"system.prompt","value":"hack"}]),
            json!([{"op":"copy","from":"messages","path":"extra"}]),
            json!([{"op":"move","from":"stream","path":"flag"}]),
            json!([{"op":"set_header","path":"Authorization","value":"Bearer x"}]),
            json!([{"op":"delete_header","path":"x-api-key"}]),
            json!([{"op":"regex_replace","path":"user","pattern":"[invalid","value":"x"}]),
            json!([{"op":"return_error","status":200,"value":"nope"}]),
            json!([{"op":"set","path":"temperature","value":0.5,"conditions":[{"field":"body:messages","matcher":"exists"}]}]),
            json!([{"op":"set","path":"background","value":true}]),
            json!([{"op":"set","path":"n","value":4}]),
            json!([{"op":"set","path":"candidateCount","value":3}]),
            json!([{"op":"set","path":"generationConfig.candidateCount","value":3}]),
            json!([{"op":"set","path":"instructions","value":"override"}]),
            json!([{"op":"set","path":"systemInstruction.parts","value":[]}]),
            json!([{"op":"copy","from":"instructions","path":"metadata.leaked"}]),
            json!([{"op":"copy","from":"systemInstruction","path":"metadata.leaked"}]),
        ] {
            assert!(validate_rules_value(&bad).is_err(), "must reject: {bad}");
        }
    }

    #[test]
    fn string_replace_aborts_amplification_past_output_limit() {
        let expansion = "X".repeat(3000);
        let rules = validate_rules_value(&json!([
            {
                "op": "replace",
                "path": "metadata.tag",
                "pattern": "a",
                "value": expansion
            },
            {
                "op": "regex_replace",
                "path": "metadata.regex_tag",
                "pattern": "a",
                "value": expansion
            }
        ]))
        .expect("valid rules");
        let original = "a".repeat(500);
        let mut body = json!({
            "model": "gpt-5",
            "metadata": {
                "tag": original,
                "regex_tag": original
            }
        });
        let outcome = apply_rules(&rules, &ctx(), &mut body).expect("bounded");
        assert!(!outcome.body_changed);
        assert_eq!(body["metadata"]["tag"].as_str(), Some(original.as_str()));
        assert_eq!(
            body["metadata"]["regex_tag"].as_str(),
            Some(original.as_str())
        );
    }

    #[test]
    fn applies_nested_body_ops_conditions_and_headers() {
        let rules = validate_rules_value(&json!([
            {
                "name": "cap temperature for gpt-5",
                "enabled": true,
                "conditions": [
                    {"field": "model", "matcher": "prefix", "value": "gpt-5"},
                    {"field": "body:temperature", "matcher": "gt", "value": 0.7}
                ],
                "op": "set",
                "path": "temperature",
                "value": 0.7
            },
            {
                "op": "set",
                "path": "reasoning.effort",
                "value": "medium"
            },
            {
                "op": "move",
                "from": "max_tokens",
                "path": "max_completion_tokens"
            },
            {
                "op": "copy",
                "from": "user",
                "path": "metadata.caller"
            },
            {
                "op": "regex_replace",
                "path": "metadata.caller",
                "pattern": "^usr_(\\d+)$",
                "value": "id-$1"
            },
            {
                "op": "set_header",
                "path": "X-Tenant-Tier",
                "value": "gold",
                "conditions": [{"field": "user_agent", "matcher": "contains", "value": "MyAgent"}]
            },
            {
                "op": "delete_header",
                "path": "X-Remove-Me"
            }
        ]))
        .expect("valid rules");

        let mut body = json!({
            "model": "gpt-5",
            "temperature": 1.2,
            "max_tokens": 2048,
            "user": "usr_42"
        });
        let outcome = apply_rules(&rules, &ctx(), &mut body).expect("succeeds");
        assert!(outcome.body_changed);
        assert_eq!(body["temperature"], json!(0.7));
        assert_eq!(body["reasoning"]["effort"], json!("medium"));
        assert!(body.get("max_tokens").is_none());
        assert_eq!(body["max_completion_tokens"], json!(2048));
        assert_eq!(body["metadata"]["caller"], json!("id-42"));

        let mut headers = vec![("X-Remove-Me".to_owned(), "1".to_owned())];
        outcome.headers.apply_to(&mut headers);
        assert_eq!(
            headers,
            vec![("X-Tenant-Tier".to_owned(), "gold".to_owned())]
        );
    }

    #[test]
    fn return_error_short_circuits_and_roundtrips_reason() {
        let rules = validate_rules_value(&json!([
            {
                "conditions": [{"field": "user_agent", "matcher": "contains", "value": "MyAgent"}],
                "op": "return_error",
                "status": 403,
                "value": "client_blocked"
            },
            {
                "op": "set",
                "path": "temperature",
                "value": 0
            }
        ]))
        .unwrap();
        let mut body = json!({"model": "gpt-5", "temperature": 1});
        let err = apply_rules(&rules, &ctx(), &mut body).unwrap_err();
        assert_eq!(err.status, 403);
        assert_eq!(err.reason, "client_blocked");
        assert_eq!(body["temperature"], json!(1), "later rules must not run");
        let encoded = err.encode_build_reason();
        assert_eq!(OverrideRejection::decode_build_reason(&encoded), Some(err));
    }

    #[test]
    fn dry_run_traces_disabled_unmatched_applied_no_effect_and_short_circuit() {
        let rules = validate_rules_value(&json!([
            {
                "name": "disabled rule",
                "enabled": false,
                "op": "set",
                "path": "temperature",
                "value": 0.2
            },
            {
                "name": "model mismatch",
                "conditions": [{"field": "model", "matcher": "prefix", "value": "claude"}],
                "op": "set",
                "path": "temperature",
                "value": 0.3
            },
            {
                "name": "delete missing field",
                "op": "delete",
                "path": "non_existent"
            },
            {
                "name": "cap temp",
                "conditions": [
                    {"field": "model", "matcher": "prefix", "value": "gpt-5"},
                    {"field": "body:temperature", "matcher": "gt", "value": 0.7}
                ],
                "op": "set",
                "path": "temperature",
                "value": 0.7
            },
            {
                "name": "block ua",
                "conditions": [{"field": "user_agent", "matcher": "contains", "value": "MyAgent"}],
                "op": "return_error",
                "status": 403,
                "value": "blocked_ua"
            },
            {
                "name": "never runs",
                "op": "set_header",
                "path": "X-After",
                "value": "1"
            }
        ]))
        .expect("valid rules");

        let mut body = json!({"model": "gpt-5", "temperature": 1.1});
        let dry = dry_run_rules(&rules, &ctx(), &mut body);
        assert!(dry.outcome.body_changed);
        assert_eq!(body["temperature"], json!(0.7));
        assert_eq!(
            dry.rejected,
            Some(OverrideRejection {
                status: 403,
                reason: "blocked_ua".to_owned(),
            })
        );
        assert_eq!(dry.traces.len(), 6);
        assert_eq!(dry.traces[0].skip_reason, Some("disabled"));
        assert_eq!(dry.traces[1].skip_reason, Some("condition_unmatched"));
        assert!(!dry.traces[1].conditions[0].matched);
        assert_eq!(dry.traces[2].skip_reason, Some("no_effect"));
        assert!(dry.traces[2].matched && !dry.traces[2].applied);
        assert!(dry.traces[3].matched && dry.traces[3].applied);
        assert_eq!(dry.traces[3].conditions.len(), 2);
        assert!(dry.traces[3].conditions.iter().all(|c| c.matched));
        assert!(dry.traces[4].matched && dry.traces[4].applied);
        assert!(dry.traces[4].rejected.is_some());
        assert_eq!(dry.traces[5].skip_reason, Some("short_circuited"));
    }
}
