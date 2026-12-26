//! 渠道级模型名映射（精确 + 通配符 `*` + 正则 `re:...`，借鉴 new-api 模型映射能力）。
//!
//! 匹配优先级（确定性、无歧义）：
//! 1. **精确命中**：`mapping[model]` 直接借用返回，热路径零分配零正则；
//! 2. **通配符规则**（键含 `*` 且不以 `re:` 开头）：按固定字面量字符数降序（越具体越先命中），
//!    再按字典序排；目标中的 `*` 按顺序展开为各通配捕获段（也支持 `$1`/`$2` 引用）；
//! 3. **正则规则**（键以 `re:` 开头）：按正则模式长度降序、再按字典序排；使用有界编译正则
//!    （`size_limit = 64 KiB`）执行标准 `$1`/`$2`/`${name}` 模板替换；
//! 4. **未命中**：原样借用返回输入模型名。

use regex::{Regex, RegexBuilder};
use serde_json::{Map, Value};
use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, RwLock};

pub const MAX_ENTRIES: usize = 512;
pub const MAX_KEY_LEN: usize = 128;
pub const MAX_TARGET_LEN: usize = 128;
pub const REGEX_PREFIX: &str = "re:";
pub const REGEX_SIZE_LIMIT: usize = 64 * 1024;
const REGEX_CACHE_CAP: usize = 256;

struct RegexEntry {
    regex: Arc<Regex>,
    last_used: AtomicU64,
}

static REGEX_TICK: AtomicU64 = AtomicU64::new(1);
static REGEX_CACHE: LazyLock<RwLock<HashMap<String, RegexEntry>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

/// 写入端校验并规整 `model_mapping`：
/// - 必须是 JSON 对象，最多 512 条；
/// - 键值均须为非空、无控制字符、<= 128 字节的字符串（去首尾空白）；
/// - 以 `re:` 开头的键必须能通过有界正则编译（防 ReDoS / 无效语法入库）。
pub fn validate_and_normalize(value: &Value) -> Result<Value, &'static str> {
    let Some(map) = value.as_object() else {
        return Err("model_mapping");
    };
    if map.len() > MAX_ENTRIES {
        return Err("model_mapping");
    }
    let mut out = Map::with_capacity(map.len());
    for (k, v) in map {
        let key = k.trim();
        let Some(target) = v.as_str().map(str::trim) else {
            return Err("model_mapping");
        };
        if key.is_empty()
            || target.is_empty()
            || key.len() > MAX_KEY_LEN
            || target.len() > MAX_TARGET_LEN
            || key.chars().any(char::is_control)
            || target.chars().any(char::is_control)
        {
            return Err("model_mapping");
        }
        if let Some(pat) = key.strip_prefix(REGEX_PREFIX) {
            compile_bounded_regex(pat)?;
        }
        out.insert(key.to_owned(), Value::String(target.to_owned()));
    }
    Ok(Value::Object(out))
}

/// 解析请求模型名对应的上游实际模型名。
/// 精确命中或空表时零分配直接借用返回；通配/正则命中时返回展开后的新字符串。
#[must_use]
pub fn resolve<'a>(mapping: &'a Value, model: &'a str) -> Cow<'a, str> {
    let Some(map) = mapping.as_object() else {
        return Cow::Borrowed(model);
    };
    if map.is_empty() {
        return Cow::Borrowed(model);
    }

    // 1. 精确命中（O(1)，零分配）
    if let Some(exact) = map
        .get(model)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Cow::Borrowed(exact);
    }

    // 2. 通配符规则（含 `*` 且非 `re:`），按固定字面字符数降序（更具体优先）+ 键字典序
    let mut wildcards: Vec<(&str, &str)> = map
        .iter()
        .filter_map(|(k, v)| {
            if k.starts_with(REGEX_PREFIX) || !k.contains('*') {
                return None;
            }
            let target = v.as_str()?.trim();
            (!target.is_empty()).then_some((k.as_str(), target))
        })
        .collect();
    if !wildcards.is_empty() {
        wildcards.sort_by(|a, b| {
            let lit_a = a.0.bytes().filter(|&c| c != b'*').count();
            let lit_b = b.0.bytes().filter(|&c| c != b'*').count();
            lit_b.cmp(&lit_a).then_with(|| a.0.cmp(b.0))
        });
        for (pattern, target) in wildcards {
            if let Some(mapped) = apply_wildcard(pattern, target, model) {
                return Cow::Owned(mapped);
            }
        }
    }

    // 3. 正则规则（`re:` 前缀），按模式长度降序 + 键字典序；编译结果进有界缓存，热路径免反复编译
    let mut regexes: Vec<(&str, &str)> = map
        .iter()
        .filter_map(|(k, v)| {
            let pat = k.strip_prefix(REGEX_PREFIX)?;
            if pat.is_empty() {
                return None;
            }
            let target = v.as_str()?.trim();
            (!target.is_empty()).then_some((pat, target))
        })
        .collect();
    if !regexes.is_empty() {
        regexes.sort_by(|a, b| b.0.len().cmp(&a.0.len()).then_with(|| a.0.cmp(b.0)));
        for (pat, target) in regexes {
            if let Ok(re) = cached_regex(pat)
                && re.is_match(model)
            {
                let replaced = re.replace(model, target);
                let trimmed = replaced.trim();
                if !trimmed.is_empty() {
                    return Cow::Owned(trimmed.to_owned());
                }
            }
        }
    }

    Cow::Borrowed(model)
}

fn compile_bounded_regex(pattern: &str) -> Result<Regex, &'static str> {
    if pattern.is_empty() || pattern.len() > MAX_KEY_LEN {
        return Err("model_mapping");
    }
    RegexBuilder::new(pattern)
        .size_limit(REGEX_SIZE_LIMIT)
        .build()
        .map_err(|_| "model_mapping")
}

fn cached_regex(pattern: &str) -> Result<Arc<Regex>, &'static str> {
    if let Ok(guard) = REGEX_CACHE.read()
        && let Some(entry) = guard.get(pattern)
    {
        entry.last_used.store(
            REGEX_TICK.fetch_add(1, Ordering::Relaxed),
            Ordering::Relaxed,
        );
        return Ok(Arc::clone(&entry.regex));
    }
    let compiled = Arc::new(compile_bounded_regex(pattern)?);
    if let Ok(mut guard) = REGEX_CACHE.write() {
        while guard.len() >= REGEX_CACHE_CAP {
            let Some(oldest) = guard
                .iter()
                .min_by_key(|(_, e)| e.last_used.load(Ordering::Relaxed))
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            guard.remove(&oldest);
        }
        guard.insert(
            pattern.to_owned(),
            RegexEntry {
                regex: Arc::clone(&compiled),
                last_used: AtomicU64::new(REGEX_TICK.fetch_add(1, Ordering::Relaxed)),
            },
        );
    }
    Ok(compiled)
}

/// 通配符匹配与展开（无正则编译）：支持单 `*` 零分配快路径与多 `*` 贪婪捕获，
/// 目标里的 `*` 按序替换为对应捕获段（也支持 `$1`/`$2` 反向引用）。
fn apply_wildcard(pattern: &str, target: &str, input: &str) -> Option<String> {
    let captures = capture_wildcard_segments(pattern, input)?;
    if target.contains('*') {
        let mut out = String::with_capacity(target.len() + input.len());
        let mut idx = 0usize;
        for ch in target.chars() {
            if ch == '*' && idx < captures.len() {
                out.push_str(captures[idx]);
                idx += 1;
            } else {
                out.push(ch);
            }
        }
        let trimmed = out.trim();
        return (!trimmed.is_empty()).then(|| trimmed.to_owned());
    }
    if target.contains('$') {
        let expanded = expand_dollar_refs(target, input, &captures);
        let trimmed = expanded.trim();
        return (!trimmed.is_empty()).then(|| trimmed.to_owned());
    }
    Some(target.to_owned())
}

/// 贪婪匹配通配符分段（语义与正则 `^(.*)...$` 一致，纯切片操作无正则编译）。
fn capture_wildcard_segments<'a>(pattern: &str, input: &'a str) -> Option<Vec<&'a str>> {
    // 99% 场景为单个 `*`（如 `claude-*`、`*`、`anthropic/*`）：直接 strip_prefix + strip_suffix
    if let Some((prefix, rest)) = pattern.split_once('*')
        && !rest.contains('*')
    {
        let body = input.strip_prefix(prefix)?.strip_suffix(rest)?;
        return Some(vec![body]);
    }
    let literals: Vec<&str> = pattern.split('*').collect();
    let star_count = literals.len().saturating_sub(1);
    let mut caps = vec![""; star_count];
    if match_literals_greedy(&literals, input, 0, &mut caps) {
        Some(caps)
    } else {
        None
    }
}

fn match_literals_greedy<'a>(
    literals: &[&str],
    rem: &'a str,
    idx: usize,
    caps: &mut [&'a str],
) -> bool {
    let lit = literals[idx];
    let Some(after_lit) = rem.strip_prefix(lit) else {
        return false;
    };
    if idx + 1 == literals.len() {
        return after_lit.is_empty();
    }
    let next_lit = literals[idx + 1];
    if idx + 2 == literals.len() {
        let Some(captured) = after_lit.strip_suffix(next_lit) else {
            return false;
        };
        caps[idx] = captured;
        return true;
    }
    if next_lit.is_empty() {
        for (pos, _) in after_lit.char_indices().rev() {
            caps[idx] = &after_lit[..pos];
            if match_literals_greedy(literals, &after_lit[pos..], idx + 1, caps) {
                return true;
            }
        }
        caps[idx] = after_lit;
        return match_literals_greedy(literals, "", idx + 1, caps);
    }
    // 从最右侧匹配点向前尝试，保持与正则 `(.*)` 相同的贪婪语义
    let mut search_end = after_lit.len();
    loop {
        let Some(pos) = after_lit[..search_end].rfind(next_lit) else {
            return false;
        };
        caps[idx] = &after_lit[..pos];
        if match_literals_greedy(literals, &after_lit[pos..], idx + 1, caps) {
            return true;
        }
        if pos == 0 {
            return false;
        }
        let prev_char_len = after_lit[..pos]
            .chars()
            .next_back()
            .map_or(1, char::len_utf8);
        search_end = pos - prev_char_len + next_lit.len().saturating_sub(1);
        search_end = search_end.min(pos + next_lit.len() - 1);
    }
}

fn expand_dollar_refs(target: &str, full_match: &str, captures: &[&str]) -> String {
    let bytes = target.as_bytes();
    let mut out = String::with_capacity(target.len() + full_match.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'$' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'$' {
                out.push('$');
                i += 2;
                continue;
            }
            if i + 1 < bytes.len()
                && bytes[i + 1] == b'{'
                && let Some(close) = target[i + 2..].find('}')
            {
                let name = &target[i + 2..i + 2 + close];
                if let Ok(num) = name.parse::<usize>() {
                    push_capture(&mut out, num, full_match, captures);
                    i += 3 + close;
                    continue;
                }
            }
            let start = i + 1;
            let mut end = start;
            while end < bytes.len() && bytes[end].is_ascii_digit() {
                end += 1;
            }
            if end > start
                && let Ok(num) = target[start..end].parse::<usize>()
            {
                push_capture(&mut out, num, full_match, captures);
                i = end;
                continue;
            }
        }
        let ch = target[i..].chars().next().expect("valid utf8 boundary");
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn push_capture(out: &mut String, num: usize, full_match: &str, captures: &[&str]) {
    if num == 0 {
        out.push_str(full_match);
    } else if let Some(seg) = captures.get(num - 1) {
        out.push_str(seg);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn exact_match_precedes_wildcard_and_regex() {
        let map = json!({
            "claude-sonnet-4": "exact-override",
            "claude-*": "us.anthropic.claude-*-v1:0",
            "re:^claude-(.+)$": "regex-$1"
        });
        assert_eq!(resolve(&map, "claude-sonnet-4"), "exact-override");
        assert_eq!(
            resolve(&map, "claude-haiku-4"),
            "us.anthropic.claude-haiku-4-v1:0"
        );
    }

    #[test]
    fn wildcards_prefer_more_specific_patterns_and_support_strip_or_prefix() {
        let map = json!({
            "*": "openai/*",
            "anthropic/*": "*",
            "claude-3-*": "bedrock.claude-3-$1"
        });
        assert_eq!(resolve(&map, "gpt-5"), "openai/gpt-5");
        assert_eq!(resolve(&map, "anthropic/claude-opus-4"), "claude-opus-4");
        assert_eq!(resolve(&map, "claude-3-haiku"), "bedrock.claude-3-haiku");
    }

    #[test]
    fn multi_wildcard_patterns_expand_star_and_dollar_refs_without_regex() {
        let map = json!({
            "org-*-model-*": "v2/*/*",
            "vendor-*-v*": "$1/release-$2"
        });
        assert_eq!(resolve(&map, "org-acme-model-pro"), "v2/acme/pro");
        assert_eq!(resolve(&map, "vendor-foo-v3"), "foo/release-3");
        assert_eq!(resolve(&map, "unrelated"), "unrelated");
    }

    #[test]
    fn regex_patterns_expand_capture_groups_and_reject_invalid_regex() {
        let map = json!({
            "re:^gpt-(\\d+)(?:-mini)?$": "azure-gpt-$1"
        });
        assert!(validate_and_normalize(&map).is_ok());
        assert_eq!(resolve(&map, "gpt-5-mini"), "azure-gpt-5");
        assert_eq!(resolve(&map, "other-model"), "other-model");

        assert!(validate_and_normalize(&json!({"re:[unclosed": "x"})).is_err());
        assert!(validate_and_normalize(&json!({"re:": "x"})).is_err());
        assert!(validate_and_normalize(&json!({"a": 123})).is_err());
    }
}
