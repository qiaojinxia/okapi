//! OpenAI 工具参数（Chat `function.parameters` / Responses `parameters`）→ Claude `tools[].input_schema`。
//!
//! Claude 只收顶层是对象的 schema：顶层写 `oneOf` / `anyOf` / `allOf` 整条请求 400
//! （`input_schema does not support oneOf, allOf, or anyOf at the top level`），缺 `type` 也 400。
//! OpenAI 侧没有这些限制，Codex 和 MCP 服务器导出的「几种参数形状选一」就写在顶层，
//! 于是 Codex 走 Claude 渠道时，带这种工具的请求一条都过不去。
//!
//! 这里把顶层的组合并成一个对象：
//! - 顶层和每个分支的 `properties` 合在一起；同名但 schema 不同的，在该属性上写成这几种的 `anyOf`；
//! - `required` = 顶层自己的，加上分支要求的：`oneOf` / `anyOf` 只取每个分支都必填的（交集），
//!   `allOf` 取全部分支的（并集）；
//! - 分支是指向本 schema `$defs` / `definitions` 的 `$ref` 时，按引用到的定义算；
//! - 其余顶层字段（`description`、`additionalProperties`、`$defs`……）原样保留，`type` 置为 `object`。
//!
//! 有损的只有分支之间「恰好一个 / 至少一个」的约束：模型看到的是全部参数的并集，各参数自己的 schema 不变。
//! 这类请求会在诊断的 `dropped_fields` 里记一笔 `tool_schema_union`（见 [`super::field_loss`]）。
//! 不是对象的参数（客户端写错了）原样交给上游，由上游报错。

use serde_json::{Map, Value, json};

/// Claude 不收的顶层组合关键字。
pub(crate) const TOP_LEVEL_UNIONS: [&str; 3] = ["oneOf", "anyOf", "allOf"];

/// 工具参数里有没有 Claude 不收的顶层组合（供 `field_loss` 判断）。
pub(crate) fn has_top_level_union(parameters: &Value) -> bool {
    parameters
        .as_object()
        .is_some_and(|schema| TOP_LEVEL_UNIONS.iter().any(|k| schema.contains_key(*k)))
}

/// 一个工具的 `input_schema`：没给参数（或给了 null）的工具是无参对象。
pub(super) fn input_schema(parameters: Option<&Value>) -> Value {
    let schema = match parameters {
        None | Some(Value::Null) => return json!({"type": "object"}),
        Some(Value::Object(schema)) => schema,
        Some(other) => return other.clone(),
    };
    let mut schema = schema.clone();
    if TOP_LEVEL_UNIONS.iter().any(|k| schema.contains_key(*k)) {
        flatten(&mut schema);
    }
    if schema.get("type").is_none_or(Value::is_null) {
        schema.insert("type".into(), json!("object"));
    }
    Value::Object(schema)
}

fn flatten(schema: &mut Map<String, Value>) {
    let mut properties: Vec<(String, Vec<Value>)> = Vec::new();
    merge_properties(&mut properties, schema);
    let mut required = names(schema.get("required"));
    for key in TOP_LEVEL_UNIONS {
        let Some(branches) = schema.remove(key) else {
            continue;
        };
        let mut from_branches: Option<Vec<String>> = None;
        for branch in branches.as_array().into_iter().flatten() {
            let Some(branch) = resolve(schema, branch) else {
                // 不是对象的分支（`true` 之类）没有属性可合；在 oneOf / anyOf 里它让「每个分支都必填」不成立，
                // 在 allOf 里它什么也不要求。
                if key != "allOf" {
                    from_branches = Some(Vec::new());
                }
                continue;
            };
            merge_properties(&mut properties, branch);
            let wanted = names(branch.get("required"));
            from_branches = Some(match from_branches {
                None => wanted,
                Some(mut acc) if key == "allOf" => {
                    push_missing(&mut acc, wanted);
                    acc
                }
                Some(acc) => acc.into_iter().filter(|n| wanted.contains(n)).collect(),
            });
        }
        push_missing(&mut required, from_branches.unwrap_or_default());
    }
    let merged: Map<String, Value> = properties
        .into_iter()
        .map(|(name, mut variants)| {
            let schema = if variants.len() == 1 {
                variants.remove(0)
            } else {
                json!({ "anyOf": variants })
            };
            (name, schema)
        })
        .collect();
    schema.insert("type".into(), json!("object"));
    schema.insert("properties".into(), Value::Object(merged));
    if required.is_empty() {
        schema.remove("required");
    } else {
        schema.insert("required".into(), json!(required));
    }
}

/// 分支本身是对象就用它；是指向本 schema `$defs` / `definitions` 的 `$ref` 就用引用到的定义。
fn resolve<'a>(root: &'a Map<String, Value>, branch: &'a Value) -> Option<&'a Map<String, Value>> {
    let branch = branch.as_object()?;
    let Some(target) = branch.get("$ref").and_then(Value::as_str) else {
        return Some(branch);
    };
    ["#/$defs/", "#/definitions/"]
        .iter()
        .find_map(|prefix| {
            let name = target.strip_prefix(prefix)?;
            root.get(&prefix[2..prefix.len() - 1])?
                .get(name)?
                .as_object()
        })
        .or(Some(branch))
}

fn merge_properties(into: &mut Vec<(String, Vec<Value>)>, schema: &Map<String, Value>) {
    let Some(props) = schema.get("properties").and_then(Value::as_object) else {
        return;
    };
    for (name, prop) in props {
        match into.iter_mut().find(|(seen, _)| seen == name) {
            Some((_, variants)) if !variants.contains(prop) => variants.push(prop.clone()),
            Some(_) => {}
            None => into.push((name.clone(), vec![prop.clone()])),
        }
    }
}

fn names(required: Option<&Value>) -> Vec<String> {
    let mut out = Vec::new();
    push_missing(
        &mut out,
        required
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned),
    );
    out
}

fn push_missing(into: &mut Vec<String>, items: impl IntoIterator<Item = String>) {
    for item in items {
        if !into.contains(&item) {
            into.push(item);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_object_schemas_pass_through_unchanged() {
        let params = json!({
            "type": "object",
            "properties": {"path": {"type": "string"}},
            "required": ["path"],
            "additionalProperties": false,
        });
        assert_eq!(input_schema(Some(&params)), params);
        assert_eq!(input_schema(None), json!({"type": "object"}));
        assert_eq!(input_schema(Some(&Value::Null)), json!({"type": "object"}));
        // 写错的（不是对象）原样交给上游报错，不替客户端编一个 schema。
        assert_eq!(input_schema(Some(&json!("x"))), json!("x"));
    }

    #[test]
    fn a_missing_top_level_type_becomes_object() {
        let params = json!({"properties": {"q": {"type": "string"}}});
        assert_eq!(
            input_schema(Some(&params)),
            json!({"type": "object", "properties": {"q": {"type": "string"}}})
        );
    }

    #[test]
    fn one_of_merges_properties_and_keeps_only_what_every_branch_requires() {
        let params = json!({
            "description": "read a file or a range",
            "additionalProperties": false,
            "properties": {"path": {"type": "string"}},
            "required": ["path"],
            "oneOf": [
                {"properties": {"line": {"type": "integer"}, "mode": {"const": "line"}}, "required": ["line", "mode"]},
                {"properties": {"start": {"type": "integer"}, "end": {"type": "integer"}, "mode": {"const": "range"}}, "required": ["start", "mode"]},
            ],
        });
        let out = input_schema(Some(&params));
        assert!(
            TOP_LEVEL_UNIONS.iter().all(|k| out.get(*k).is_none()),
            "{out}"
        );
        assert_eq!(out["type"], "object");
        assert_eq!(out["description"], "read a file or a range");
        assert_eq!(out["additionalProperties"], false);
        assert_eq!(out["properties"]["path"], json!({"type": "string"}));
        assert_eq!(out["properties"]["line"], json!({"type": "integer"}));
        assert_eq!(out["properties"]["end"], json!({"type": "integer"}));
        // 同名不同 schema → 该属性上的 anyOf（顺序按分支出现的先后）。
        assert_eq!(
            out["properties"]["mode"],
            json!({"anyOf": [{"const": "line"}, {"const": "range"}]})
        );
        // 顶层的 path 加上两个分支都必填的 mode；line / start 只在一个分支里必填。
        assert_eq!(out["required"], json!(["path", "mode"]));
    }

    #[test]
    fn all_of_requires_everything_any_branch_requires() {
        let params = json!({
            "allOf": [
                {"type": "object", "properties": {"a": {"type": "string"}}, "required": ["a"]},
                {"type": "object", "properties": {"b": {"type": "number"}, "a": {"type": "string"}}, "required": ["b"]},
            ],
        });
        let out = input_schema(Some(&params));
        assert_eq!(
            out,
            json!({
                "type": "object",
                "properties": {"a": {"type": "string"}, "b": {"type": "number"}},
                "required": ["a", "b"],
            })
        );
    }

    #[test]
    fn any_of_with_refs_and_a_bare_branch_requires_nothing_from_the_branches() {
        let params = json!({
            "$defs": {
                "ById": {"type": "object", "properties": {"id": {"type": "string"}}, "required": ["id"]},
                "ByName": {"type": "object", "properties": {"name": {"type": "string"}}, "required": ["name"]},
            },
            "anyOf": [{"$ref": "#/$defs/ById"}, {"$ref": "#/$defs/ByName"}, true],
        });
        let out = input_schema(Some(&params));
        assert_eq!(out["properties"]["id"], json!({"type": "string"}));
        assert_eq!(out["properties"]["name"], json!({"type": "string"}));
        assert!(out.get("required").is_none(), "{out}");
        // 引用的定义留着：属性里若还有别的 $ref 指向它们，仍然解得开。
        assert!(out["$defs"]["ById"].is_object());
        assert!(out.get("anyOf").is_none());
    }

    #[test]
    fn a_bare_all_of_branch_keeps_what_the_others_require() {
        let params = json!({
            "allOf": [
                {"properties": {"a": {"type": "string"}}, "required": ["a"]},
                true,
            ],
        });
        assert_eq!(input_schema(Some(&params))["required"], json!(["a"]));
    }

    #[test]
    fn has_top_level_union_only_looks_at_the_top() {
        assert!(has_top_level_union(&json!({"anyOf": []})));
        assert!(!has_top_level_union(
            &json!({"type": "object", "properties": {"x": {"anyOf": [{"type": "string"}]}}})
        ));
        assert!(!has_top_level_union(&json!("oneOf")));
    }
}
