//! 入站内容合规 / 敏感词过滤引擎（`settings.content_filter`）。
//!
//! 设计要点：
//! - **零外部依赖、单次扫描**：词库编译为 Aho-Corasick 自动机（O(n) 多模式匹配），可选正则带
//!   64KB 编译上限防 ReDoS；编译结果随 `AppState` 10s 缓存，热路径关闭时仅一次布尔判断零分配。
//! - **只读检查、不改写请求体**：仅在转发上游前拦截或记审计，不破坏同方言原始字节透传与 Prompt Cache。
//! - **抗混淆归一化**：可选开启大小写折叠、全角转半角、去除零宽干扰符与水平空白折叠；跨消息边界以
//!   换行符隔离，避免相邻消息拼词误杀。
//! - **跳过内联 Base64 媒体**：递归提取文本时主动跳过 `data:...;base64,` 与内联图片/音频/文档载荷，
//!   既不耗尽扫描预算也不产生伪命中。

use crate::error::AppError;
use aho_corasick::{AhoCorasick, AhoCorasickBuilder, MatchKind};
use axum::http::StatusCode;
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::borrow::Cow;
use std::collections::HashSet;

/// `settings` 表里内容合规策略的键。
pub const CONTENT_FILTER_SETTING: &str = "content_filter";

/// 敏感词条上限。
pub const MAX_WORDS: usize = 5_000;
/// 单条敏感词最大字符数。
pub const MAX_WORD_CHARS: usize = 128;
/// 正则规则上限。
pub const MAX_REGEX_PATTERNS: usize = 64;
/// 单条正则最大字符数。
pub const MAX_REGEX_CHARS: usize = 256;
/// 豁免分组上限。
pub const MAX_EXEMPT_GROUPS: usize = 64;
/// 单个豁免分组码最大字符数。
pub const MAX_EXEMPT_GROUP_CHARS: usize = 64;
/// 默认单次请求扫描上限（KB）。
pub const DEFAULT_MAX_SCAN_KB: u32 = 256;
/// 允许配置的最小扫描上限（KB）。
pub const MIN_MAX_SCAN_KB: u32 = 8;
/// 允许配置的最大扫描上限（KB）。
pub const MAX_MAX_SCAN_KB: u32 = 2048;

const REGEX_SIZE_LIMIT: usize = 64 * 1024;
const BASE64_SNIFF_MIN_BYTES: usize = 256;
const MAX_MATCHED_CHARS: usize = 64;
const EXCERPT_RADIUS_CHARS: usize = 28;
const MAX_NORMALIZED_PREVIEW_CHARS: usize = 600;
const MAX_TEST_HITS: usize = 100;

/// 命中敏感词后的处置方式。
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ContentFilterAction {
    /// 拒绝请求（HTTP 400 `content_policy_violation`），不消耗上游费用。
    #[default]
    Block,
    /// 仅记录审计日志并放行，方便站长先观察误伤再切换拦截。
    Audit,
}

impl ContentFilterAction {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Block => "block",
            Self::Audit => "audit",
        }
    }
}

/// 命中的规则类型。
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ContentFilterMatchKind {
    Keyword,
    Regex,
}

impl ContentFilterMatchKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Keyword => "keyword",
            Self::Regex => "regex",
        }
    }
}

/// 存在 `settings.content_filter` 的内容合规策略。
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, deny_unknown_fields)]
pub struct ContentFilterPolicy {
    pub enabled: bool,
    pub action: ContentFilterAction,
    pub words: Vec<String>,
    pub regex_patterns: Vec<String>,
    pub normalize: bool,
    pub exempt_admins: bool,
    pub exempt_groups: Vec<String>,
    pub max_scan_kb: u32,
}

impl Default for ContentFilterPolicy {
    fn default() -> Self {
        Self {
            enabled: false,
            action: ContentFilterAction::Block,
            words: Vec::new(),
            regex_patterns: Vec::new(),
            normalize: true,
            exempt_admins: false,
            exempt_groups: Vec::new(),
            max_scan_kb: DEFAULT_MAX_SCAN_KB,
        }
    }
}

/// 策略校验与编译错误，携带可定位到具体字段的 `param` 标识。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ContentFilterError {
    InvalidShape,
    TooManyWords,
    WordTooLong,
    TooManyRegexes,
    RegexTooLong,
    InvalidRegex { index: usize },
    TooManyExemptGroups,
    ExemptGroupTooLong,
    InvalidMaxScanKb,
    AutomatonBuildFailed,
}

impl ContentFilterError {
    /// 返回写入失败时挂在 `AppError::bad_request().with_param(...)` 的参数标识。
    #[must_use]
    pub fn param(&self) -> String {
        match self {
            Self::InvalidShape | Self::AutomatonBuildFailed => CONTENT_FILTER_SETTING.to_owned(),
            Self::TooManyWords | Self::WordTooLong => "content_filter_words".to_owned(),
            Self::TooManyRegexes | Self::RegexTooLong => "content_filter_regex".to_owned(),
            Self::InvalidRegex { index } => format!("content_filter_regex:{}", index + 1),
            Self::TooManyExemptGroups | Self::ExemptGroupTooLong => {
                "content_filter_exempt_groups".to_owned()
            }
            Self::InvalidMaxScanKb => "content_filter_max_scan_kb".to_owned(),
        }
    }
}

impl ContentFilterPolicy {
    /// 从 `settings` JSON 解析、清洗（去首尾空白、去空项、去重）并校验取值边界。
    pub fn parse(value: &Value) -> Result<Self, ContentFilterError> {
        let mut policy = if value.is_null() {
            Self::default()
        } else {
            serde_json::from_value::<Self>(value.clone())
                .map_err(|_| ContentFilterError::InvalidShape)?
        };
        policy.normalize_and_validate()?;
        Ok(policy)
    }

    /// 清洗并校验结构体（供设置写入与试测端点共用）。
    pub fn normalize_and_validate(&mut self) -> Result<(), ContentFilterError> {
        if !(MIN_MAX_SCAN_KB..=MAX_MAX_SCAN_KB).contains(&self.max_scan_kb) {
            return Err(ContentFilterError::InvalidMaxScanKb);
        }

        // 敏感词清洗：去首尾空白、去空、去重（按归一化或原文去重）
        let mut clean_words = Vec::with_capacity(self.words.len());
        let mut seen_words = HashSet::with_capacity(self.words.len());
        for raw in &self.words {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            if trimmed.chars().count() > MAX_WORD_CHARS {
                return Err(ContentFilterError::WordTooLong);
            }
            let dedup_key = if self.normalize {
                let normalized = normalize_text(trimmed);
                if normalized.is_empty() {
                    continue;
                }
                normalized
            } else {
                trimmed.to_owned()
            };
            if seen_words.insert(dedup_key) {
                clean_words.push(trimmed.to_owned());
            }
        }
        if clean_words.len() > MAX_WORDS {
            return Err(ContentFilterError::TooManyWords);
        }
        self.words = clean_words;

        // 正则清洗
        let mut clean_regexes = Vec::with_capacity(self.regex_patterns.len());
        let mut seen_regexes = HashSet::with_capacity(self.regex_patterns.len());
        for raw in &self.regex_patterns {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            if trimmed.chars().count() > MAX_REGEX_CHARS {
                return Err(ContentFilterError::RegexTooLong);
            }
            if seen_regexes.insert(trimmed.to_owned()) {
                clean_regexes.push(trimmed.to_owned());
            }
        }
        if clean_regexes.len() > MAX_REGEX_PATTERNS {
            return Err(ContentFilterError::TooManyRegexes);
        }
        self.regex_patterns = clean_regexes;

        // 豁免分组清洗
        let mut clean_groups = Vec::with_capacity(self.exempt_groups.len());
        let mut seen_groups = HashSet::with_capacity(self.exempt_groups.len());
        for raw in &self.exempt_groups {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            if trimmed.chars().count() > MAX_EXEMPT_GROUP_CHARS {
                return Err(ContentFilterError::ExemptGroupTooLong);
            }
            if seen_groups.insert(trimmed.to_owned()) {
                clean_groups.push(trimmed.to_owned());
            }
        }
        if clean_groups.len() > MAX_EXEMPT_GROUPS {
            return Err(ContentFilterError::TooManyExemptGroups);
        }
        self.exempt_groups = clean_groups;

        Ok(())
    }
}

/// 单次命中明细（写审计日志与后台试测响应；不直接把敏感词回显给终端客户端）。
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct ContentFilterHit {
    pub kind: ContentFilterMatchKind,
    pub rule: String,
    pub matched: String,
    pub excerpt: String,
}

/// 后台在线试测报告。
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct ContentFilterTestReport {
    pub enabled: bool,
    pub action: ContentFilterAction,
    pub matched: bool,
    pub scanned_bytes: usize,
    pub truncated: bool,
    pub normalized_preview: String,
    pub hits: Vec<ContentFilterHit>,
}

/// 从请求体提取出的待扫描文本。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ExtractedText {
    pub text: String,
    pub scanned_bytes: usize,
    pub truncated: bool,
}

/// 编译后的只读匹配器（放进 `Arc` 缓存，跨请求并发复用无锁）。
#[derive(Debug)]
pub struct CompiledContentFilter {
    policy: ContentFilterPolicy,
    automaton: Option<AhoCorasick>,
    word_labels: Vec<String>,
    regexes: Vec<(String, Regex)>,
    exempt_groups: HashSet<String>,
}

impl CompiledContentFilter {
    /// 空关闭态（零规则、未启用）。
    #[must_use]
    pub fn disabled() -> Self {
        Self {
            policy: ContentFilterPolicy::default(),
            automaton: None,
            word_labels: Vec::new(),
            regexes: Vec::new(),
            exempt_groups: HashSet::new(),
        }
    }

    /// 校验并编译词库与正则；任何非法正则或超限立即报错。
    pub fn compile(mut policy: ContentFilterPolicy) -> Result<Self, ContentFilterError> {
        policy.normalize_and_validate()?;

        let mut patterns = Vec::with_capacity(policy.words.len());
        let mut word_labels = Vec::with_capacity(policy.words.len());
        for word in &policy.words {
            let compiled_word = if policy.normalize {
                normalize_text(word)
            } else {
                word.clone()
            };
            if compiled_word.is_empty() {
                continue;
            }
            patterns.push(compiled_word);
            word_labels.push(word.clone());
        }

        let automaton = if patterns.is_empty() {
            None
        } else {
            Some(
                AhoCorasickBuilder::new()
                    .match_kind(MatchKind::LeftmostFirst)
                    .build(&patterns)
                    .map_err(|_| ContentFilterError::AutomatonBuildFailed)?,
            )
        };

        let mut regexes = Vec::with_capacity(policy.regex_patterns.len());
        for (index, raw_pattern) in policy.regex_patterns.iter().enumerate() {
            let compiled = RegexBuilder::new(raw_pattern)
                .case_insensitive(policy.normalize)
                .size_limit(REGEX_SIZE_LIMIT)
                .dfa_size_limit(REGEX_SIZE_LIMIT)
                .build()
                .map_err(|_| ContentFilterError::InvalidRegex { index })?;
            regexes.push((raw_pattern.clone(), compiled));
        }

        let exempt_groups = policy.exempt_groups.iter().cloned().collect();

        Ok(Self {
            policy,
            automaton,
            word_labels,
            regexes,
            exempt_groups,
        })
    }

    /// 从 `settings` JSON 一步解析并编译。
    pub fn from_value(value: &Value) -> Result<Self, ContentFilterError> {
        let policy = ContentFilterPolicy::parse(value)?;
        Self::compile(policy)
    }

    #[must_use]
    pub const fn policy(&self) -> &ContentFilterPolicy {
        &self.policy
    }

    /// 是否需要在请求热路径执行扫描：关闭或无任何规则时直接跳过。
    #[must_use]
    pub fn is_active(&self) -> bool {
        self.policy.enabled && (self.automaton.is_some() || !self.regexes.is_empty())
    }

    #[must_use]
    pub const fn action(&self) -> ContentFilterAction {
        self.policy.action
    }

    #[must_use]
    pub fn max_scan_bytes(&self) -> usize {
        usize::try_from(self.policy.max_scan_kb)
            .unwrap_or(256)
            .saturating_mul(1024)
    }

    /// 当前请求身份是否命中豁免（管理员或豁免分组）。
    #[must_use]
    pub fn is_exempt(&self, is_admin: bool, group_code: &str) -> bool {
        (self.policy.exempt_admins && is_admin) || self.exempt_groups.contains(group_code)
    }

    /// 网关热路径快速检查：命中第一条即返回。
    #[must_use]
    pub fn check_text(&self, text: &str) -> Option<ContentFilterHit> {
        if !self.is_active() || text.is_empty() {
            return None;
        }
        let haystack: Cow<'_, str> = if self.policy.normalize {
            normalize_text_cow(text)
        } else {
            Cow::Borrowed(text)
        };
        if haystack.is_empty() {
            return None;
        }
        if let Some(ac) = &self.automaton
            && let Some(found) = ac.find(haystack.as_ref())
        {
            let rule = self
                .word_labels
                .get(found.pattern().as_usize())
                .cloned()
                .unwrap_or_default();
            return Some(build_hit(
                ContentFilterMatchKind::Keyword,
                rule,
                haystack.as_ref(),
                found.start(),
                found.end(),
            ));
        }
        for (pattern, re) in &self.regexes {
            if let Some(found) = re.find(haystack.as_ref()) {
                return Some(build_hit(
                    ContentFilterMatchKind::Regex,
                    pattern.clone(),
                    haystack.as_ref(),
                    found.start(),
                    found.end(),
                ));
            }
        }
        None
    }

    /// 后台试测：即使 `enabled == false` 也会完整跑一遍当前规则并汇总所有去重命中项。
    #[must_use]
    pub fn test_text(&self, raw_text: &str) -> ContentFilterTestReport {
        let max_bytes = self.max_scan_bytes();
        let (sliced, truncated) = slice_utf8(raw_text, max_bytes);
        let scanned_bytes = sliced.len();
        let haystack: Cow<'_, str> = if self.policy.normalize {
            normalize_text_cow(sliced)
        } else {
            Cow::Borrowed(sliced)
        };

        let mut hits = Vec::new();
        let mut seen_rules = HashSet::new();

        if let Some(ac) = &self.automaton {
            for found in ac.find_iter(haystack.as_ref()) {
                let idx = found.pattern().as_usize();
                let rule = self.word_labels.get(idx).cloned().unwrap_or_default();
                if seen_rules.insert((0u8, rule.clone())) {
                    hits.push(build_hit(
                        ContentFilterMatchKind::Keyword,
                        rule,
                        haystack.as_ref(),
                        found.start(),
                        found.end(),
                    ));
                    if hits.len() >= MAX_TEST_HITS {
                        break;
                    }
                }
            }
        }

        if hits.len() < MAX_TEST_HITS {
            for (pattern, re) in &self.regexes {
                if let Some(found) = re.find(haystack.as_ref())
                    && seen_rules.insert((1u8, pattern.clone()))
                {
                    hits.push(build_hit(
                        ContentFilterMatchKind::Regex,
                        pattern.clone(),
                        haystack.as_ref(),
                        found.start(),
                        found.end(),
                    ));
                    if hits.len() >= MAX_TEST_HITS {
                        break;
                    }
                }
            }
        }

        let normalized_preview = truncate_chars(haystack.as_ref(), MAX_NORMALIZED_PREVIEW_CHARS);

        ContentFilterTestReport {
            enabled: self.policy.enabled,
            action: self.policy.action,
            matched: !hits.is_empty(),
            scanned_bytes,
            truncated,
            normalized_preview,
            hits,
        }
    }
}

/// 统一构造 400 `content_policy_violation` 错误；`param` 只放规则类型（`keyword`/`regex`），
/// 不向客户端回显词库原文，避免攻击者反向探测敏感词表。
#[must_use]
pub fn content_policy_error(hit: &ContentFilterHit) -> AppError {
    AppError::new(
        StatusCode::BAD_REQUEST,
        okapi_api::codes::CONTENT_POLICY_VIOLATION,
    )
    .with_param(hit.kind.as_str())
}

/// 文本抗混淆归一化：
/// - 去除常见零宽 / 软连字符干扰字符；
/// - 全角 ASCII（`！`..`～`）转为半角，全角空格（`　`）转空格；
/// - Unicode 小写折叠；
/// - 折叠连续水平空白为单空格，保留 `\n` 作为段边界（防止跨消息拼词误判）。
#[must_use]
pub fn normalize_text(input: &str) -> String {
    normalize_text_cow(input).into_owned()
}

fn is_already_normalized_ascii(bytes: &[u8]) -> bool {
    if bytes.is_empty() {
        return true;
    }
    if matches!(bytes[0], b' ' | b'\n') || matches!(bytes[bytes.len() - 1], b' ' | b'\n') {
        return false;
    }
    let mut prev = 0u8;
    for &b in bytes {
        if b.is_ascii_uppercase() || matches!(b, b'\r' | b'\t' | 0x0B | 0x0C) {
            return false;
        }
        if (b == b' ' || b == b'\n') && (prev == b' ' || prev == b'\n') {
            return false;
        }
        prev = b;
    }
    true
}

fn normalize_text_cow(input: &str) -> Cow<'_, str> {
    if input.is_ascii() {
        let bytes = input.as_bytes();
        if is_already_normalized_ascii(bytes) {
            return Cow::Borrowed(input);
        }
        let mut out = Vec::with_capacity(bytes.len());
        let mut pending_space = false;
        let mut at_line_start = true;
        for &b in bytes {
            if b == b'\n' || b == b'\r' {
                pending_space = false;
                if !at_line_start {
                    out.push(b'\n');
                    at_line_start = true;
                }
                continue;
            }
            if matches!(b, b' ' | b'\t' | 0x0B | 0x0C) {
                if !at_line_start {
                    pending_space = true;
                }
                continue;
            }
            if pending_space {
                out.push(b' ');
                pending_space = false;
            }
            out.push(b.to_ascii_lowercase());
            at_line_start = false;
        }
        while out.last() == Some(&b'\n') {
            out.pop();
        }
        // 全部输入均为有效 ASCII 字节，转换结果必然为合法 UTF-8。
        return Cow::Owned(String::from_utf8(out).unwrap_or_default());
    }

    let mut out = String::with_capacity(input.len());
    let mut pending_space = false;
    let mut at_line_start = true;

    for raw in input.chars() {
        if is_invisible_obfuscator(raw) {
            continue;
        }
        let ch = fold_fullwidth(raw);
        if ch == '\n' || ch == '\r' {
            pending_space = false;
            if !at_line_start {
                out.push('\n');
                at_line_start = true;
            }
            continue;
        }
        if ch.is_whitespace() {
            if !at_line_start {
                pending_space = true;
            }
            continue;
        }
        if pending_space {
            out.push(' ');
            pending_space = false;
        }
        for lower in ch.to_lowercase() {
            out.push(lower);
        }
        at_line_start = false;
    }
    while out.ends_with('\n') {
        out.pop();
    }
    Cow::Owned(out)
}

const fn is_invisible_obfuscator(ch: char) -> bool {
    matches!(
        ch,
        '\u{00AD}'
            | '\u{200B}'..='\u{200F}'
            | '\u{2060}'..='\u{2064}'
            | '\u{FEFF}'
    )
}

fn fold_fullwidth(ch: char) -> char {
    match ch {
        '\u{3000}' => ' ',
        '\u{FF01}'..='\u{FF5E}' => char::from_u32(u32::from(ch) - 0xFEE0).unwrap_or(ch),
        _ => ch,
    }
}

fn build_hit(
    kind: ContentFilterMatchKind,
    rule: String,
    haystack: &str,
    start: usize,
    end: usize,
) -> ContentFilterHit {
    let matched_slice = haystack.get(start..end).unwrap_or_default();
    let matched = truncate_chars(matched_slice, MAX_MATCHED_CHARS);

    let prefix_start = haystack[..start]
        .char_indices()
        .rev()
        .nth(EXCERPT_RADIUS_CHARS.saturating_sub(1))
        .map_or(0, |(idx, _)| idx);
    let suffix_end = haystack[end..]
        .char_indices()
        .nth(EXCERPT_RADIUS_CHARS)
        .map_or(haystack.len(), |(idx, _)| end + idx);
    let mut excerpt = String::new();
    if prefix_start > 0 {
        excerpt.push('…');
    }
    if let Some(snippet) = haystack.get(prefix_start..suffix_end) {
        excerpt.push_str(&snippet.replace('\n', " "));
    }
    if suffix_end < haystack.len() {
        excerpt.push('…');
    }

    ContentFilterHit {
        kind,
        rule,
        matched,
        excerpt,
    }
}

fn slice_utf8(input: &str, max_bytes: usize) -> (&str, bool) {
    if input.len() <= max_bytes {
        return (input, false);
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    (&input[..end], true)
}

fn truncate_chars(input: &str, max_chars: usize) -> String {
    match input.char_indices().nth(max_chars) {
        Some((idx, _)) => format!("{}…", &input[..idx]),
        None => input.to_owned(),
    }
}

/// 按多协议结构提取对话/补全请求里的自然语言文本（覆盖 OpenAI Chat / Anthropic Messages /
/// OpenAI Responses / Gemini generateContent），自动跳过内联 Base64 与结构元数据键。
#[must_use]
pub fn extract_chat_text(value: &Value, max_bytes: usize) -> ExtractedText {
    let mut acc = TextAccumulator::new(max_bytes);
    for key in [
        "instructions",
        "system",
        "systemInstruction",
        "system_instruction",
        "messages",
        "input",
        "contents",
    ] {
        if let Some(root) = value.get(key) {
            acc.visit_value(root, false);
            if acc.full() {
                break;
            }
        }
    }
    acc.finish()
}

/// 提取任意 JSON 字段列表中的文本（如 `/v1/embeddings` 的 `input`、`/v1/rerank` 的 `query`/`documents`）。
#[must_use]
pub fn extract_json_values_text(values: &[&Value], max_bytes: usize) -> ExtractedText {
    let mut acc = TextAccumulator::new(max_bytes);
    for value in values {
        acc.visit_value(value, true);
        if acc.full() {
            break;
        }
    }
    acc.finish()
}

/// 拼接多个纯文本片段（如图片 `prompt`、视频 `prompt`、语音合成 `input`），以换行隔离。
#[must_use]
pub fn extract_plain_text(segments: &[&str], max_bytes: usize) -> ExtractedText {
    let mut acc = TextAccumulator::new(max_bytes);
    for seg in segments {
        acc.push_segment(seg);
        if acc.full() {
            break;
        }
    }
    acc.finish()
}

struct TextAccumulator {
    buf: String,
    max_bytes: usize,
    truncated: bool,
}

impl TextAccumulator {
    fn new(max_bytes: usize) -> Self {
        Self {
            buf: String::new(),
            max_bytes,
            truncated: false,
        }
    }

    const fn full(&self) -> bool {
        self.truncated || self.buf.len() >= self.max_bytes
    }

    fn push_segment(&mut self, raw: &str) {
        if raw.is_empty() || looks_like_base64_payload(raw) {
            return;
        }
        if self.buf.len() >= self.max_bytes {
            self.truncated = true;
            return;
        }
        if !self.buf.is_empty() {
            if self.buf.len() + 1 >= self.max_bytes {
                self.truncated = true;
                return;
            }
            self.buf.push('\n');
        }
        let remaining = self.max_bytes - self.buf.len();
        let (piece, cut) = slice_utf8(raw, remaining);
        self.buf.push_str(piece);
        if cut {
            self.truncated = true;
        }
    }

    fn visit_value(&mut self, value: &Value, loose_object: bool) {
        if self.full() {
            return;
        }
        match value {
            Value::String(s) => self.push_segment(s),
            Value::Array(items) => {
                for item in items {
                    self.visit_value(item, loose_object);
                    if self.full() {
                        break;
                    }
                }
            }
            Value::Object(map) => {
                // 内联 Base64 媒体块（Anthropic document/image、Gemini inlineData、OpenAI input_audio/file）
                let is_inline_media = map.get("mime_type").is_some()
                    || map.get("mimeType").is_some()
                    || map.get("media_type").is_some()
                    || matches!(
                        map.get("type").and_then(Value::as_str),
                        Some("base64" | "image" | "image_url" | "input_image" | "input_audio")
                    );
                for (k, v) in map {
                    if self.full() {
                        break;
                    }
                    if is_structural_key(k) {
                        continue;
                    }
                    if is_inline_media && matches!(k.as_str(), "data" | "file_data" | "url") {
                        continue;
                    }
                    if matches!(k.as_str(), "file_data" | "b64_json") {
                        continue;
                    }
                    if loose_object || is_text_container_key(k) {
                        self.visit_value(v, loose_object);
                    }
                }
            }
            Value::Null | Value::Bool(_) | Value::Number(_) => {}
        }
    }

    fn finish(self) -> ExtractedText {
        let scanned_bytes = self.buf.len();
        ExtractedText {
            text: self.buf,
            scanned_bytes,
            truncated: self.truncated,
        }
    }
}

fn is_structural_key(key: &str) -> bool {
    matches!(
        key,
        "role"
            | "type"
            | "id"
            | "call_id"
            | "tool_use_id"
            | "tool_call_id"
            | "mime_type"
            | "mimeType"
            | "media_type"
            | "encoding"
            | "format"
            | "detail"
            | "cache_control"
            | "signature"
            | "thoughtSignature"
            | "thought_signature"
            | "status"
            | "index"
    )
}

fn is_text_container_key(key: &str) -> bool {
    matches!(
        key,
        "content"
            | "parts"
            | "text"
            | "prompt"
            | "input"
            | "output"
            | "arguments"
            | "function"
            | "functionCall"
            | "functionResponse"
            | "args"
            | "response"
            | "tool_calls"
            | "thinking"
            | "reasoning"
            | "summary"
            | "query"
            | "title"
            | "caption"
            | "source"
    )
}

fn looks_like_base64_payload(s: &str) -> bool {
    if s.len() < BASE64_SNIFF_MIN_BYTES {
        return false;
    }
    if s.starts_with("data:") && s.contains(";base64,") {
        return true;
    }
    // 超过 2KB 且完全不含空白、全部由 Base64 字符组成时视为内联二进制块
    s.len() >= 2048
        && s.bytes()
            .take(512)
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=' | b'-' | b'_'))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn normalize_folds_case_fullwidth_zero_width_and_whitespace() {
        assert_eq!(normalize_text("Ｂａｄ　　Ｗｏｒｄ"), "bad word");
        assert_eq!(
            normalize_text("敏\u{200b}感\u{feff}词\u{00ad}语"),
            "敏感词语"
        );
        assert_eq!(
            normalize_text("  hello\t\tWORLD \n  next   line  "),
            "hello world\nnext line"
        );
    }

    #[test]
    fn aho_corasick_and_regex_match_with_normalization() {
        let filter = CompiledContentFilter::compile(ContentFilterPolicy {
            enabled: true,
            action: ContentFilterAction::Block,
            words: vec!["违禁词".into(), "bad word".into()],
            regex_patterns: vec![r"sk-[a-z0-9]{8,}".into()],
            normalize: true,
            ..ContentFilterPolicy::default()
        })
        .expect("compile");

        let hit1 = filter
            .check_text("这里有 违\u{200b}禁词 测试")
            .expect("should hit keyword");
        assert_eq!(hit1.kind, ContentFilterMatchKind::Keyword);
        assert_eq!(hit1.rule, "违禁词");

        let hit2 = filter
            .check_text("prefix ＢＡＤ　ＷＯＲＤ suffix")
            .expect("should hit normalized ascii");
        assert_eq!(hit2.kind, ContentFilterMatchKind::Keyword);
        assert_eq!(hit2.rule, "bad word");

        let hit3 = filter
            .check_text("leaked key SK-ABCDEF123456 here")
            .expect("should hit case-insensitive regex");
        assert_eq!(hit3.kind, ContentFilterMatchKind::Regex);
        assert_eq!(hit3.rule, r"sk-[a-z0-9]{8,}");

        assert!(filter.check_text("完全正常的技术问答").is_none());
    }

    #[test]
    fn disabled_filter_is_inactive_but_sandbox_still_tests_rules() {
        let filter = CompiledContentFilter::compile(ContentFilterPolicy {
            enabled: false,
            action: ContentFilterAction::Audit,
            words: vec!["secret".into()],
            ..ContentFilterPolicy::default()
        })
        .expect("compile");

        assert!(!filter.is_active());
        assert!(filter.check_text("this is secret").is_none());

        let report = filter.test_text("this is SECRET text");
        assert!(!report.enabled);
        assert_eq!(report.action, ContentFilterAction::Audit);
        assert!(report.matched);
        assert_eq!(report.hits.len(), 1);
        assert_eq!(report.hits[0].rule, "secret");
    }

    #[test]
    fn invalid_regex_and_bounds_are_rejected() {
        let err = CompiledContentFilter::compile(ContentFilterPolicy {
            enabled: true,
            regex_patterns: vec!["valid".into(), "[unclosed".into()],
            ..ContentFilterPolicy::default()
        })
        .expect_err("invalid regex must fail");
        assert_eq!(err, ContentFilterError::InvalidRegex { index: 1 });
        assert_eq!(err.param(), "content_filter_regex:2");

        let err = ContentFilterPolicy::parse(&json!({ "max_scan_kb": 1 }))
            .expect_err("too small max_scan_kb");
        assert_eq!(err, ContentFilterError::InvalidMaxScanKb);
    }

    #[test]
    fn extracts_multiformat_chat_text_and_skips_base64_and_cross_message_fusion() {
        let b64 = format!("data:image/png;base64,{}", "A".repeat(400));
        let openai = json!({
            "model": "gpt-5",
            "messages": [
                { "role": "user", "content": [
                    { "type": "text", "text": "hello" },
                    { "type": "image_url", "image_url": { "url": b64 } }
                ]},
                { "role": "user", "content": "world" }
            ]
        });
        let extracted = extract_chat_text(&openai, 4096);
        assert_eq!(extracted.text, "hello\nworld");
        assert!(!extracted.truncated);

        // 跨消息不应把 "hello" 和 "world" 拼成 "helloworld" 或 "hello world"
        let filter = CompiledContentFilter::compile(ContentFilterPolicy {
            enabled: true,
            words: vec!["helloworld".into(), "hello world".into()],
            normalize: true,
            ..ContentFilterPolicy::default()
        })
        .expect("compile");
        assert!(filter.check_text(&extracted.text).is_none());

        let gemini = json!({
            "systemInstruction": { "parts": [{ "text": "sys rule" }] },
            "contents": [{
                "role": "user",
                "parts": [
                    { "text": "ask gemini" },
                    { "inlineData": { "mimeType": "image/jpeg", "data": "B".repeat(500) } }
                ]
            }]
        });
        assert_eq!(
            extract_chat_text(&gemini, 4096).text,
            "sys rule\nask gemini"
        );
    }

    #[test]
    fn exemption_checks_admins_and_groups() {
        let filter = CompiledContentFilter::compile(ContentFilterPolicy {
            enabled: true,
            words: vec!["x".into()],
            exempt_admins: true,
            exempt_groups: vec!["vip".into(), "internal".into()],
            ..ContentFilterPolicy::default()
        })
        .expect("compile");

        assert!(filter.is_exempt(true, "default"));
        assert!(filter.is_exempt(false, "vip"));
        assert!(!filter.is_exempt(false, "default"));
    }
}
