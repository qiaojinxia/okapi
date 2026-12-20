//! Own schema family: generic legacy population parsing must not rewrite these states.
use super::{DIMENSIONS, TOOLS};
use crate::{ChClient, StoreError};

pub(super) fn measure_names() -> Vec<String> {
    let mut names = ["calls", "records", "covered_records", "raw_records"]
        .map(str::to_owned)
        .to_vec();
    for tool in TOOLS {
        for field in [
            "quantity",
            "observed",
            "fee_observed",
            "amount",
            "original",
            "discount",
        ] {
            names.push(format!("{tool}_{field}"));
        }
    }
    names
}

pub(super) fn sums() -> String {
    measure_names()
        .iter()
        .map(|name| format!("sum({name}) AS {name}"))
        .collect::<Vec<_>>()
        .join(",")
}

/// 与 `tuple_extract_subquery` 内 `server_tool_fs_v3` 数组字面量严格对齐的计费工具顺序。
const FEE_TOOLS: [&str; 2] = ["web_search", "web_fetch"];

const fn str_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut i = 0;
    while i < a.len() {
        if a[i] != b[i] {
            return false;
        }
        i += 1;
    }
    true
}

const _: () = {
    // 防止重排或扩展 `TOOLS` 时与 `tuple_extract_subquery` 中 ClickHouse 数组字面量静默错位。
    assert!(TOOLS.len() == 3);
    assert!(str_eq(TOOLS[0], "web_search"));
    assert!(str_eq(TOOLS[1], "web_fetch"));
    assert!(str_eq(TOOLS[2], "code_execution"));
    assert!(str_eq(FEE_TOOLS[0], "web_search"));
    assert!(str_eq(FEE_TOOLS[1], "web_fetch"));
};

fn fee_tuple_pos(tool: &str) -> Option<usize> {
    FEE_TOOLS.iter().position(|&t| t == tool).map(|i| i + 1)
}

/// 紧凑单次提取层：用 `arrayMap` lambda 绑定取代 `WITH` 别名链，消除 ClickHouse 24.8
/// MV 写入解释器（legacy `enable_analyzer=0`）的指数级 AST 宏展开（单次插入规划 CPU
/// 从 ~3.6s 降到 ~70ms），同时保留 `server_tool_usage != ''` 与 `notEmpty(fees)` 空载短路。
fn tuple_extract_subquery(where_clause: &str) -> String {
    let filter = if where_clause.is_empty() {
        String::new()
    } else {
        format!(" WHERE {where_clause}")
    };
    let qs_expr = concat!(
        "if(server_tool_usage!='' AND log_type IN (2,5) AND isValidJSON(server_tool_usage) ",
        "AND JSONType(server_tool_usage)='Object' AND JSONExtractString(server_tool_usage,'provider')='anthropic',",
        "arrayMap(k -> arrayMap(r -> arrayMap(ok -> (ok,if(ok,toInt128OrZero(r),toInt128(0))),",
        "[toUInt8(match(r,'^(0|[1-9][0-9]*)$') AND isNotNull(toInt32OrNull(r)))])[1],",
        "[JSONExtractRaw(server_tool_usage,k)])[1],",
        "['web_search_requests','web_fetch_requests','code_execution_requests']),",
        "[(toUInt8(0),toInt128(0)),(toUInt8(0),toInt128(0)),(toUInt8(0),toInt128(0))]) AS server_tool_qs_v3"
    );
    let fs_expr = concat!(
        "if(position(ratio_snapshot,'server_tool_fees')>0 AND log_type IN (2,5,6) ",
        "AND isValidJSON(ratio_snapshot) AND JSONType(ratio_snapshot,'server_tool_fees')='Array',",
        "arrayMap(fees -> if(notEmpty(fees),",
        "arrayMap(t -> arrayMap(arr -> if(length(arr)=1,",
        "arrayMap(fee -> arrayMap(p -> arrayMap(ok -> (",
        "ok,",
        "if(ok,if(log_type=6,-toInt128OrZero(p.1),toInt128OrZero(p.1)),toInt128(0)),",
        "if(ok,if(log_type=6,-toInt128OrZero(p.2),toInt128OrZero(p.2)),toInt128(0)),",
        "if(ok,if(log_type=6,-toInt128OrZero(p.3),toInt128OrZero(p.3)),toInt128(0))",
        "),[toUInt8(",
        "JSONExtractString(fee,'usage_contract')='anthropic_server_tool_use_v1' ",
        "AND JSONExtractString(fee,'unit')='request' ",
        "AND match(p.1,'^(0|[1-9][0-9]*)$') AND isNotNull(toInt64OrNull(p.1)) ",
        "AND match(p.2,'^(0|[1-9][0-9]*)$') AND isNotNull(toInt64OrNull(p.2)) ",
        "AND match(p.3,'^(0|-?[1-9][0-9]*)$') AND isNotNull(toInt64OrNull(p.3)) ",
        "AND toInt128OrZero(p.2)-toInt128OrZero(p.1)=toInt128OrZero(p.3) ",
        "AND ((p.4='false' AND toInt128OrZero(p.2)=0 AND toInt128OrZero(p.1)=0 AND toInt128OrZero(p.3)=0 ",
        "AND p.5='0' AND p.6 IN ('null','0')) ",
        "OR (p.4 IN ('true','') AND ((p.8='included' AND toInt128OrZero(p.2)=0 AND toInt128OrZero(p.1)=0 ",
        "AND toInt128OrZero(p.3)=0 AND p.5='0') ",
        "OR (p.8='additional' AND match(p.7,'^(0|[1-9][0-9]*)$') AND isNotNull(toInt64OrNull(p.7)) ",
        "AND match(p.5,'^(0|[1-9][0-9]*)$') AND isNotNull(toInt64OrNull(p.5)) ",
        "AND ((match(p.6,'^(0|[1-9][0-9]*)$') AND isNotNull(toInt32OrNull(p.6))) ",
        "OR (toInt128OrZero(p.7)=0 AND p.6='null')) ",
        "AND toInt128OrZero(p.5)=toInt128OrZero(p.7)*toInt128OrZero(p.6)))))",
        ")])[1],[(",
        "JSONExtractRaw(fee,'amount_micro'),JSONExtractRaw(fee,'original_amount_micro'),",
        "JSONExtractRaw(fee,'discount_micro'),JSONExtractRaw(fee,'requested'),",
        "JSONExtractRaw(fee,'list_price_micro'),JSONExtractRaw(fee,'quantity'),",
        "JSONExtractRaw(fee,'pricing','price_per_request_micro'),JSONExtractString(fee,'pricing','billing')",
        ")])[1],[arr[1]])[1],",
        "(toUInt8(0),toInt128(0),toInt128(0),toInt128(0))",
        "),[arrayFilter(f -> JSONExtractString(f,'tool')=t,fees)])[1],['web_search','web_fetch']),",
        "[(toUInt8(0),toInt128(0),toInt128(0),toInt128(0)),(toUInt8(0),toInt128(0),toInt128(0),toInt128(0))]",
        "),[JSONExtractArrayRaw(ratio_snapshot,'server_tool_fees')])[1],",
        "[(toUInt8(0),toInt128(0),toInt128(0),toInt128(0)),(toUInt8(0),toInt128(0),toInt128(0),toInt128(0))]) AS server_tool_fs_v3"
    );
    format!("SELECT ts,{DIMENSIONS},log_type,{qs_expr},{fs_expr} FROM request_log_raw{filter}")
}

/// One row produces independent observations. Unknown counters and prices never
/// become observed zero; refund snapshots produce only signed financial fees.
#[cfg(test)]
pub(super) fn observation_select() -> String {
    observation_select_where("")
}

/// Same projection as [`observation_select`], with an optional `WHERE ...` pushed directly
/// onto `request_log_raw` (used by read-time raw recovery so `view(...)` prunes partitions
/// and granules before evaluating JSON/regex expressions).
pub(super) fn observation_select_where(where_clause: &str) -> String {
    let mut fields = vec![
        "toUInt64(log_type IN (2,5)) AS calls".to_owned(),
        "toUInt64(1) AS financial_records".to_owned(),
    ];
    for (idx, tool) in TOOLS.iter().enumerate() {
        let pos = idx + 1;
        fields.push(format!("server_tool_qs_v3[{pos}].2 AS {tool}_quantity"));
        fields.push(format!(
            "toUInt64(server_tool_qs_v3[{pos}].1) AS {tool}_observed"
        ));
        if let Some(fee_pos) = fee_tuple_pos(tool) {
            fields.push(format!(
                "toUInt64(server_tool_fs_v3[{fee_pos}].1) AS {tool}_fee_observed"
            ));
            fields.push(format!("server_tool_fs_v3[{fee_pos}].2 AS {tool}_amount"));
            fields.push(format!("server_tool_fs_v3[{fee_pos}].3 AS {tool}_original"));
            fields.push(format!("server_tool_fs_v3[{fee_pos}].4 AS {tool}_discount"));
        } else {
            fields.push(format!("toUInt64(0) AS {tool}_fee_observed"));
            for money in ["amount", "original", "discount"] {
                fields.push(format!("toInt128(0) AS {tool}_{money}"));
            }
        }
    }
    format!(
        "SELECT toStartOfMinute(ts) AS minute,{DIMENSIONS},{} FROM ({})",
        fields.join(","),
        tuple_extract_subquery(where_clause)
    )
}

pub(super) fn projection() -> String {
    let mut fields = vec![
        "countStateIf(log_type IN (2,5)) AS calls".to_owned(),
        "countState() AS financial_records".to_owned(),
    ];
    for (idx, tool) in TOOLS.iter().enumerate() {
        let pos = idx + 1;
        fields.push(format!(
            "sumState(server_tool_qs_v3[{pos}].2) AS {tool}_quantity"
        ));
        fields.push(format!(
            "countIfState(server_tool_qs_v3[{pos}].1=1) AS {tool}_observed"
        ));
        if let Some(fee_pos) = fee_tuple_pos(tool) {
            fields.push(format!(
                "countIfState(server_tool_fs_v3[{fee_pos}].1=1) AS {tool}_fee_observed"
            ));
            fields.push(format!(
                "sumState(server_tool_fs_v3[{fee_pos}].2) AS {tool}_amount"
            ));
            fields.push(format!(
                "sumState(server_tool_fs_v3[{fee_pos}].3) AS {tool}_original"
            ));
            fields.push(format!(
                "sumState(server_tool_fs_v3[{fee_pos}].4) AS {tool}_discount"
            ));
        } else {
            fields.push(format!("countIfState(toUInt8(0)=1) AS {tool}_fee_observed"));
            for money in ["amount", "original", "discount"] {
                fields.push(format!("sumState(toInt128(0)) AS {tool}_{money}"));
            }
        }
    }
    format!(
        "SELECT toStartOfMinute(ts) AS minute,{DIMENSIONS},{} FROM ({}) GROUP BY minute,{DIMENSIONS}",
        fields.join(","),
        tuple_extract_subquery("")
    )
}

pub(in crate::ch) async fn ensure(ch: &ChClient) -> Result<(), StoreError> {
    let projection = projection();
    ch.execute(&format!(
        "CREATE MATERIALIZED VIEW IF NOT EXISTS server_tool_minute_v1 ENGINE=AggregatingMergeTree() PARTITION BY toYYYYMM(minute) ORDER BY (minute,{DIMENSIONS}) SETTINGS non_replicated_deduplication_window=1000 AS {projection}"
    )).await?;
    let rows = ch.query_json_each_row(
        "SELECT create_table_query FROM system.tables WHERE database=currentDatabase() AND name='server_tool_minute_v1'"
    ).await?;
    let [row] = rows.as_slice() else {
        return Err(StoreError::InvalidData("statistics_tool_data_invalid"));
    };
    let query = row["create_table_query"]
        .as_str()
        .ok_or(StoreError::InvalidData("statistics_tool_data_invalid"))?;
    if !query.contains("server_tool_qs_v3") || !query.contains("server_tool_fs_v3") {
        // Same columns and aggregate-state types: preserve the implicit storage UUID/history.
        ch.execute(&format!(
            "ALTER TABLE server_tool_minute_v1 MODIFY QUERY {projection}"
        ))
        .await?;
    }
    Ok(())
}

pub(super) fn retained() -> String {
    let mut fields = vec![
        "toInt128(countMerge(calls)) AS calls".to_owned(),
        "toInt128(countMerge(financial_records)) AS records".to_owned(),
    ];
    for tool in TOOLS {
        fields.push(format!("sumMerge({tool}_quantity) AS {tool}_quantity"));
        for field in ["observed", "fee_observed"] {
            fields.push(format!(
                "toInt128(countIfMerge({tool}_{field})) AS {tool}_{field}"
            ));
        }
        for field in ["amount", "original", "discount"] {
            fields.push(format!("sumMerge({tool}_{field}) AS {tool}_{field}"));
        }
    }
    fields.join(",")
}
