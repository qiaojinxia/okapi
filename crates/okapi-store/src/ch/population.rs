//! Zero-shadow population guards: each canonical MV classifies `log_type IN (2,5)`
//! on insert and tracks `population_classified` alongside `financial_records`.
//! Lightweight logical guard views fail closed with `statistics_request_history_incomplete`
//! when any unclassified event (`log_type NOT IN (2,5,6)`) enters the queried scope,
//! while still permitting financial (`amount`) queries without shadow MVs or pre-probes.
mod scope;
mod spec;

use crate::error::StoreError;
use spec::Spec;

const HISTORY: &str = "statistics_request_history_incomplete";

pub(super) fn reference_scope<'a>(name: &str, suffix: &'a str) -> Option<&'a str> {
    if let Some(keys) = spec::daily_keys(name) {
        return scope::reference(suffix, keys);
    }
    let spec = spec::specs().ok()?.iter().find(|spec| spec.name == name)?;
    let keys: Vec<&str> = spec.keys.iter().map(String::as_str).collect();
    scope::reference(suffix, &keys)
}

pub(super) fn valid_scope(name: &str, predicate: &str) -> bool {
    if let Some(keys) = spec::daily_keys(name) {
        return scope::key_predicate(predicate, keys);
    }
    spec::specs().is_ok_and(|specs| {
        specs
            .iter()
            .find(|spec| spec.name == name)
            .is_some_and(|spec| {
                let keys: Vec<&str> = spec.keys.iter().map(String::as_str).collect();
                scope::key_predicate(predicate, &keys)
            })
    })
}

pub(super) fn calendar_time_key(name: &str) -> Option<&'static str> {
    if spec::daily_keys(name).is_some() {
        return Some("day");
    }
    let spec = spec::specs().ok()?.iter().find(|spec| spec.name == name)?;
    ["minute", "ts5", "hour", "day"]
        .into_iter()
        .find(|key| spec.keys.iter().any(|stored| stored == key))
}

fn guard_view_name(name: &str) -> String {
    format!("population_guard_{name}")
}

fn guard_view(spec: &Spec) -> String {
    let dims = &spec.dimensions;
    // Mathematical equivalence on AggregatingMergeTree:
    // Every inserted row increments `financial_records` by 1 and `population_classified` by 0 or 1,
    // so `0 <= finalizeAggregation(population_classified) <= finalizeAggregation(financial_records)`
    // holds on EVERY physical row (merged or unmerged). Therefore:
    //   sum(classified) < sum(financial)  <=>  exists row with classified < financial.
    // Checking per row eliminates the inner 14-dim / 6-dim `GROUP BY {dims}` + double `MergeState`
    // aggregation on every single analytics & dashboard query while preserving exact fail-closed
    // semantics (and financial-only queries still prune the guard expression completely).
    let guard = format!(
        "throwIf(finalizeAggregation(v.population_classified)<finalizeAggregation(v.financial_records),'{HISTORY}')"
    );
    let outer_cols = spec
        .columns
        .iter()
        .map(|c| {
            if c.financial {
                format!("v.{} AS {}", c.name, c.name)
            } else {
                format!("arrayElement([v.{}],1+{guard}) AS {}", c.name, c.name)
            }
        })
        .collect::<Vec<_>>()
        .join(",");
    format!(
        "CREATE OR REPLACE VIEW {} AS SELECT {dims},{outer_cols} FROM {} AS v",
        guard_view_name(&spec.name),
        spec.name,
    )
}

pub(super) fn read_views() -> Result<Vec<String>, StoreError> {
    let specs = spec::specs()?;
    let mut views = Vec::with_capacity(specs.len() + 1);
    views.push(
        "CREATE OR REPLACE VIEW request_log_calls AS SELECT * FROM request_log_raw WHERE log_type IN (2,5)"
            .to_owned(),
    );
    views.extend(specs.iter().map(guard_view));
    Ok(views)
}

/// 结束 `FROM` 逗号表列表的子句关键字（避免误把 `WHERE`/`GROUP` 后的逗号当作表分隔符）。
fn ends_from_clause(word: &str) -> bool {
    [
        "WHERE", "PREWHERE", "GROUP", "ORDER", "LIMIT", "HAVING", "SETTINGS", "UNION", "FORMAT",
        "INTO", "SELECT", "WINDOW", "QUALIFY", "ON", "USING",
    ]
    .iter()
    .any(|kw| word.eq_ignore_ascii_case(kw))
}

/// 扫描引号包裹的标识符并返回去引号后的明文切片（若含转义引号则返回 None，由安全路径跳过）。
fn scan_quoted_ident(sql: &str, start: usize) -> (usize, Option<&str>) {
    let bytes = sql.as_bytes();
    let quote = bytes[start];
    let mut i = start + 1;
    let mut has_escape = false;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            has_escape = true;
            i += 2;
        } else if bytes[i] == quote {
            let inner_end = i;
            i += 1;
            if i < bytes.len() && bytes[i] == quote {
                has_escape = true;
                i += 1;
            } else {
                let inner = (!has_escape).then_some(&sql[start + 1..inner_end]);
                return (i, inner);
            }
        } else {
            i += 1;
        }
    }
    (i, None)
}

/// Rewrite canonical MV table identifiers following SQL `FROM` / `JOIN` (including comma-joins,
/// quoted identifiers, and `<db>.<table>` qualifiers) to their zero-storage logical guard views,
/// while skipping string literals and ClickHouse SQL comments (`--`, `#`, nested `/* */`).
#[allow(clippy::too_many_lines)]
pub(super) fn sql(sql: &str) -> Result<String, StoreError> {
    let specs = spec::specs()?;
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut output = String::with_capacity(len + 64);
    let mut cursor = 0usize;
    let mut i = 0usize;
    let mut expect_table = false;
    let mut in_from_clause = false;
    let mut just_rewrote_view = false;
    let mut paren_depth: usize = 0;

    while i < len {
        match bytes[i] {
            b' ' | b'\t' | b'\r' | b'\n' => {
                i += 1;
            }
            // Single-quoted string literal (supports '' and \' escapes)
            b'\'' => {
                expect_table = false;
                just_rewrote_view = false;
                i += 1;
                while i < len {
                    if bytes[i] == b'\\' && i + 1 < len {
                        i += 2;
                    } else if bytes[i] == b'\'' {
                        i += 1;
                        if i < len && bytes[i] == b'\'' {
                            i += 1;
                        } else {
                            break;
                        }
                    } else {
                        i += 1;
                    }
                }
            }
            // Single-line SQL comment `-- ...` or ClickHouse `# ...`
            b'-' if i + 1 < len && bytes[i + 1] == b'-' => {
                i += 2;
                while i < len && bytes[i] != b'\n' {
                    i += 1;
                }
            }
            b'#' => {
                i += 1;
                while i < len && bytes[i] != b'\n' {
                    i += 1;
                }
            }
            // Nested block SQL comment `/* ... /* ... */ ... */`
            b'/' if i + 1 < len && bytes[i + 1] == b'*' => {
                i += 2;
                let mut depth = 1usize;
                while i < len && depth > 0 {
                    if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                        depth += 1;
                        i += 2;
                    } else if i + 1 < len && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                        depth -= 1;
                        i += 2;
                    } else {
                        i += 1;
                    }
                }
            }
            // Double-quoted or backtick-quoted identifier
            b'"' | b'`' => {
                let start = i;
                let (next_i, unquoted) = scan_quoted_ident(sql, start);
                i = next_i;
                just_rewrote_view = false;
                if expect_table
                    && let Some(name) = unquoted
                    && specs.iter().any(|s| s.name == name)
                {
                    output.push_str(&sql[cursor..start]);
                    output.push_str(&guard_view_name(name));
                    cursor = i;
                    expect_table = false;
                    just_rewrote_view = true;
                } else if expect_table {
                    // Check for `<db>.<table>` qualifier following this identifier
                    let mut look = i;
                    while look < len && bytes[look].is_ascii_whitespace() {
                        look += 1;
                    }
                    if look < len && bytes[look] == b'.' {
                        i = look + 1;
                    } else {
                        expect_table = false;
                    }
                }
            }
            b if b.is_ascii_alphabetic() || b == b'_' => {
                let start = i;
                i += 1;
                while i < len && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                    i += 1;
                }
                let word = &sql[start..i];
                if just_rewrote_view && word.eq_ignore_ascii_case("FINAL") {
                    // Regular ClickHouse VIEW rejects `FINAL`; drop redundant modifier on guard views.
                    output.push_str(&sql[cursor..start]);
                    cursor = i;
                    just_rewrote_view = false;
                    continue;
                }
                just_rewrote_view = false;
                if expect_table && specs.iter().any(|s| s.name == word) {
                    output.push_str(&sql[cursor..start]);
                    output.push_str(&guard_view_name(word));
                    cursor = i;
                    expect_table = false;
                    just_rewrote_view = true;
                } else if expect_table {
                    let mut look = i;
                    while look < len && bytes[look].is_ascii_whitespace() {
                        look += 1;
                    }
                    if look < len && bytes[look] == b'.' {
                        // `<db>.<table>`: keep expect_table = true across the dot
                        i = look + 1;
                    } else {
                        expect_table = false;
                    }
                } else if word.eq_ignore_ascii_case("FROM") {
                    expect_table = true;
                    in_from_clause = true;
                    paren_depth = 0;
                } else if word.eq_ignore_ascii_case("JOIN") {
                    expect_table = true;
                } else if in_from_clause && paren_depth == 0 && ends_from_clause(word) {
                    in_from_clause = false;
                }
            }
            b'(' => {
                if in_from_clause {
                    paren_depth = paren_depth.saturating_add(1);
                }
                expect_table = false;
                just_rewrote_view = false;
                i += 1;
            }
            b')' => {
                if in_from_clause {
                    paren_depth = paren_depth.saturating_sub(1);
                }
                expect_table = false;
                just_rewrote_view = false;
                i += 1;
            }
            b',' => {
                expect_table = in_from_clause && paren_depth == 0;
                just_rewrote_view = false;
                i += 1;
            }
            _ => {
                expect_table = false;
                just_rewrote_view = false;
                i += 1;
            }
        }
    }
    output.push_str(&sql[cursor..]);
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rewrites_canonical_mv_references_to_guard_views_without_shadow_mvs() {
        let views = read_views().unwrap();
        assert_eq!(views.len(), 7);
        assert!(
            views
                .iter()
                .all(|v| !v.contains("CREATE MATERIALIZED VIEW"))
        );
        assert!(views.iter().all(|v| !v.contains("population_v1_")));
        // Streaming row-level guard views must NOT force an inner GROUP BY across all MV dimensions.
        assert!(views.iter().all(|v| !v.contains("GROUP BY")));
        // 有笔数类列就必须带守卫；只有全是金额类列的 mv_margin_hour 没有可拦的
        let guarded =
            "finalizeAggregation(v.population_classified)<finalizeAggregation(v.financial_records)";
        for (spec, view) in spec::specs().unwrap().iter().zip(&views[1..]) {
            let money_only = spec.columns.iter().all(|c| c.financial);
            assert_eq!(money_only, spec.name == "mv_margin_hour", "{}", spec.name);
            assert_eq!(view.contains(guarded), !money_only, "{}", spec.name);
        }
        let rewritten =
            sql("SELECT countMerge(requests) FROM mv_analysis_5min WHERE user_id = 7").unwrap();
        assert!(rewritten.contains("FROM population_guard_mv_analysis_5min "));
        // 兼容小写关键字与换行/多空白
        let lower_ws = sql("SELECT 1\nfrom\n\tmv_analysis_5min\njoin  mv_model_hour").unwrap();
        assert!(lower_ws.contains("from\n\tpopulation_guard_mv_analysis_5min"));
        assert!(lower_ws.contains("join  population_guard_mv_model_hour"));
        // 字符串字面量与注释中的同名片段绝不误改
        let literal = sql(
            "SELECT 'FROM mv_analysis_5min' AS note /* JOIN mv_model_hour */ -- FROM mv_analysis_5min\nFROM mv_analysis_5min",
        )
        .unwrap();
        assert!(literal.starts_with(
            "SELECT 'FROM mv_analysis_5min' AS note /* JOIN mv_model_hour */ -- FROM mv_analysis_5min\nFROM population_guard_mv_analysis_5min"
        ));
        let untouched = sql("SELECT * FROM mv_analysis_5min_backup").unwrap();
        assert_eq!(untouched, "SELECT * FROM mv_analysis_5min_backup");
    }
}
