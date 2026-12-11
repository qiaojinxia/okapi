//! 核心物化视图的定义漂移检查。`ch_schema.sql` 只 `CREATE MATERIALIZED VIEW IF NOT EXISTS`：代码里改了视图的
//! 查询，老库里的视图照旧按旧查询聚合，没有任何提示。每次 `ensure_schema` 把线上定义与代码里的 SELECT 对一遍：
//!
//! - 规范化后一致（`formatQuerySingleLine`，去掉 CH 给源表补上的库名前缀）：什么都不做；
//! - 不一致、但查询产出的列名与类型（含聚合状态类型）逐列相同：`ALTER TABLE … MODIFY QUERY`，与
//!   `server_tool_minute_v1` 同一做法——存储与历史保留，之后写入的行按新定义聚合；
//! - 列变了：只告警。改列要重建视图并回填历史，自动做会丢数据，留给人工。
//!
//! 走不改写的原始查询：常规查询路径会把 `ts` / `hour` / `ts5` 改写成报表时区的桶表达式，
//! 拿它去 `DESCRIBE` 视图的 SELECT 得到的就不是视图真实的列了。

use super::{ChClient, escape_parameter, parse_rows, urlencode};
use crate::error::StoreError;
use serde_json::Value;

/// 一张物化视图的核对结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MvDrift {
    /// 线上定义与代码一致。
    Same,
    /// 查询变了、列没变：已改成代码里的查询。
    Modified,
    /// 列变了：需要重建并回填，未自动处理。
    Incompatible,
}

/// 从 `CREATE MATERIALIZED VIEW IF NOT EXISTS <name> … AS SELECT …` 取出视图名与 SELECT。
fn expected(statement: &str) -> Option<(&str, &str)> {
    let create = statement
        .lines()
        .map(str::trim_start)
        .find(|line| !line.is_empty() && !line.starts_with("--"))?;
    let name = create
        .strip_prefix("CREATE MATERIALIZED VIEW IF NOT EXISTS ")?
        .split_whitespace()
        .next()?;
    let at = statement.find("\nAS SELECT")?;
    Some((name, statement[at + "\nAS ".len()..].trim()))
}

impl ChClient {
    async fn raw_rows(&self, sql: &str, params: &[(&str, &str)]) -> Result<Vec<Value>, StoreError> {
        use std::fmt::Write as _;
        let mut url = format!(
            "{}/?database={}&session_timezone=UTC",
            self.base, self.database
        );
        for (name, value) in params {
            let _ = write!(
                url,
                "&param_{}={}",
                urlencode(name),
                urlencode(&escape_parameter(value))
            );
        }
        let text = self
            .post_raw(
                url,
                format!("{sql} FORMAT JSONEachRow").into_bytes(),
                false,
                false,
            )
            .await?;
        parse_rows(&text)
    }

    async fn columns_of_select(&self, select: &str) -> Result<Vec<(String, String)>, StoreError> {
        let rows = self.raw_rows(&format!("DESCRIBE ({select})"), &[]).await?;
        Ok(name_types(&rows))
    }

    async fn columns_of_table(&self, name: &str) -> Result<Vec<(String, String)>, StoreError> {
        let rows = self
            .raw_rows(
                "SELECT name, type FROM system.columns \
                 WHERE database = currentDatabase() AND table = {name:String} ORDER BY position",
                &[("name", name)],
            )
            .await?;
        Ok(name_types(&rows))
    }

    /// 核对一张视图；漂移但列没变时就地改成代码里的查询。
    async fn reconcile_view(&self, name: &str, select: &str) -> Result<MvDrift, StoreError> {
        let rows = self
            .raw_rows(
                "SELECT replaceAll(formatQuerySingleLine(as_select), concat(' ', currentDatabase(), '.'), ' ') \
                        = formatQuerySingleLine({select:String}) AS same \
                 FROM system.tables WHERE database = currentDatabase() AND name = {name:String}",
                &[("name", name), ("select", select)],
            )
            .await?;
        let same = rows
            .first()
            .and_then(|row| row.get("same"))
            .is_some_and(|v| v.as_u64() == Some(1) || v.as_str() == Some("1"));
        if same {
            return Ok(MvDrift::Same);
        }
        if self.columns_of_table(name).await? != self.columns_of_select(select).await? {
            return Ok(MvDrift::Incompatible);
        }
        self.execute(&format!("ALTER TABLE {name} MODIFY QUERY {select}"))
            .await?;
        Ok(MvDrift::Modified)
    }

    /// 把 `ch_schema.sql` 里每张核心物化视图的线上定义与代码对一遍（见模块说明），返回每张视图的结果。
    /// 单张视图核对出错只记日志、不影响其余视图，也不让建表失败。
    pub async fn reconcile_materialized_views(&self) -> Vec<(String, Result<MvDrift, StoreError>)> {
        let (_, statements, _) = super::split_schema_statements(include_str!("../ch_schema.sql"));
        let mut report = Vec::with_capacity(statements.len());
        for statement in &statements {
            let Some((name, select)) = expected(statement) else {
                continue;
            };
            let outcome = self.reconcile_view(name, select).await;
            match &outcome {
                Ok(MvDrift::Same) => {}
                Ok(MvDrift::Modified) => tracing::warn!(
                    view = name,
                    "ClickHouse 物化视图的查询与代码不一致，已改成代码里的查询（列不变，存储与历史保留）"
                ),
                Ok(MvDrift::Incompatible) => tracing::error!(
                    view = name,
                    "ClickHouse 物化视图的列与代码不一致：需要重建视图并回填历史，未自动处理"
                ),
                Err(error) => {
                    tracing::warn!(view = name, %error, "ClickHouse 物化视图定义核对失败");
                }
            }
            report.push((name.to_owned(), outcome));
        }
        report
    }
}

fn name_types(rows: &[Value]) -> Vec<(String, String)> {
    rows.iter()
        .map(|row| {
            let field = |key: &str| {
                row.get(key)
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned()
            };
            (field("name"), field("type"))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_core_view_in_the_schema_yields_a_name_and_its_select() {
        let (_, statements, _) =
            super::super::split_schema_statements(include_str!("../ch_schema.sql"));
        let views: Vec<_> = statements.iter().filter_map(|s| expected(s)).collect();
        assert_eq!(views.len(), statements.len(), "每条 MV 语句都要能解析");
        for (name, select) in views {
            assert!(name.starts_with("mv_"), "{name}");
            assert!(select.starts_with("SELECT"), "{name}: {select}");
            assert!(!select.ends_with(';'), "{name}");
        }
    }
}
