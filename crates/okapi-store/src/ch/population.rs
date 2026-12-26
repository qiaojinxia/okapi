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

/// Rewrite canonical MV table identifiers following SQL `FROM` / `JOIN` keywords
/// (case-insensitive, arbitrary whitespace) to their zero-storage logical guard views,
/// while skipping string literals, quoted identifiers, and SQL comments.
pub(super) fn sql(sql: &str) -> Result<String, StoreError> {
    let specs = spec::specs()?;
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut output = String::with_capacity(len + 64);
    let mut cursor = 0usize;
    let mut i = 0usize;
    let mut expect_table = false;

    while i < len {
        match bytes[i] {
            b' ' | b'\t' | b'\r' | b'\n' => {
                i += 1;
            }
            // Single-quoted string literal (supports '' and \' escapes)
            b'\'' => {
                expect_table = false;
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
            // Double-quoted or backtick-quoted identifier
            b'"' | b'`' => {
                let quote = bytes[i];
                expect_table = false;
                i += 1;
                while i < len {
                    if bytes[i] == quote {
                        i += 1;
                        if i < len && bytes[i] == quote {
                            i += 1;
                        } else {
                            break;
                        }
                    } else {
                        i += 1;
                    }
                }
            }
            // Single-line SQL comment `-- ...`
            b'-' if i + 1 < len && bytes[i + 1] == b'-' => {
                i += 2;
                while i < len && bytes[i] != b'\n' {
                    i += 1;
                }
            }
            // Block SQL comment `/* ... */`
            b'/' if i + 1 < len && bytes[i + 1] == b'*' => {
                i += 2;
                while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                    i += 1;
                }
                i = (i + 2).min(len);
            }
            b if b.is_ascii_alphabetic() || b == b'_' => {
                let start = i;
                i += 1;
                while i < len && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                    i += 1;
                }
                let word = &sql[start..i];
                if expect_table && specs.iter().any(|s| s.name == word) {
                    output.push_str(&sql[cursor..start]);
                    output.push_str(&guard_view_name(word));
                    cursor = i;
                    expect_table = false;
                } else {
                    expect_table =
                        word.eq_ignore_ascii_case("FROM") || word.eq_ignore_ascii_case("JOIN");
                }
            }
            _ => {
                expect_table = false;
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
        assert_eq!(views.len(), 6);
        assert!(
            views
                .iter()
                .all(|v| !v.contains("CREATE MATERIALIZED VIEW"))
        );
        assert!(views.iter().all(|v| !v.contains("population_v1_")));
        // Streaming row-level guard views must NOT force an inner GROUP BY across all MV dimensions.
        assert!(views.iter().all(|v| !v.contains("GROUP BY")));
        assert!(views.iter().skip(1).all(|v| v.contains(
            "finalizeAggregation(v.population_classified)<finalizeAggregation(v.financial_records)"
        )));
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
