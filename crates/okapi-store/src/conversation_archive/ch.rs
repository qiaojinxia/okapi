//! 对话存档的 ClickHouse 后端读写、DDL 幂等建表、统计与清理实现。

use super::{ArchiveFilter, ArchiveRecord, ArchiveSummary, preview_text};
use crate::ch::row::int as ch_i64;
use crate::{ChClient, StoreError};
use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use uuid::Uuid;

pub(super) const CH_CREATE_TABLE_SQL: &str = r"CREATE TABLE IF NOT EXISTS conversation_archives (
    created_at      DateTime64(3, 'UTC'),
    request_id      UUID,
    user_id         UInt64,
    api_key_id      UInt64,
    channel_id      UInt32 DEFAULT 0,
    model           LowCardinality(String),
    requested_model LowCardinality(String) DEFAULT '',
    endpoint        LowCardinality(String) DEFAULT '',
    is_stream       UInt8 DEFAULT 0,
    status_code     UInt16 DEFAULT 200,
    error_code      LowCardinality(String) DEFAULT '',
    request_body    String CODEC(ZSTD(3)),
    response_body   String CODEC(ZSTD(3)),
    response_text   String CODEC(ZSTD(3)),
    reasoning_text  String CODEC(ZSTD(3)),
    tool_calls      String CODEC(ZSTD(3)),
    truncated       UInt8 DEFAULT 0
) ENGINE = ReplacingMergeTree(created_at)
PARTITION BY toYYYYMMDD(created_at)
ORDER BY (user_id, created_at, request_id)
SETTINGS index_granularity = 8192, non_replicated_deduplication_window = 1000";

pub(super) fn fmt_ch_ts(ts: DateTime<Utc>) -> String {
    ts.format("%Y-%m-%d %H:%M:%S%.3f").to_string()
}

pub(super) fn parse_ch_ts(raw: &str) -> DateTime<Utc> {
    if let Ok(dt) = DateTime::parse_from_rfc3339(raw) {
        return dt.with_timezone(&Utc);
    }
    for fmt in ["%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%d %H:%M:%S"] {
        if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(raw.trim(), fmt) {
            return naive.and_utc();
        }
    }
    DateTime::<Utc>::UNIX_EPOCH
}

fn ch_str(v: &Value, key: &str) -> String {
    crate::ch::row::text(v, key).to_owned()
}

fn archive_row_to_ch_json(r: &ArchiveRecord) -> Value {
    json!({
        "created_at": fmt_ch_ts(r.created_at),
        "request_id": r.request_id.to_string(),
        "user_id": u64::try_from(r.user_id.max(0)).unwrap_or(0),
        "api_key_id": u64::try_from(r.api_key_id.max(0)).unwrap_or(0),
        "channel_id": u32::try_from(r.channel_id.max(0)).unwrap_or(0),
        "model": r.model,
        "requested_model": r.requested_model,
        "endpoint": r.endpoint,
        "is_stream": u8::from(r.is_stream),
        "status_code": u16::try_from(r.status_code.max(0)).unwrap_or(200),
        "error_code": r.error_code,
        "request_body": r.request_body,
        "response_body": r.response_body,
        "response_text": r.response_text,
        "reasoning_text": r.reasoning_text,
        "tool_calls": r.tool_calls,
        "truncated": u8::from(r.truncated),
    })
}

pub(super) fn batch_dedup_token(records: &[ArchiveRecord]) -> String {
    if let [single] = records {
        return format!("conv:{}", single.request_id);
    }
    // FNV-1a 64-bit over all request_ids for deterministic retry dedup per batch.
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for r in records {
        for &b in r.request_id.as_bytes() {
            hash ^= u64::from(b);
            hash = hash.wrapping_mul(0x0100_0000_01b3);
        }
    }
    format!(
        "conv-batch:{}:{}:{hash:016x}",
        records[0].request_id,
        records.len()
    )
}

pub(super) async fn insert_batch(
    ch: &ChClient,
    records: &[ArchiveRecord],
) -> Result<(), StoreError> {
    super::ensure_ch_table(ch).await?;
    let rows: Vec<Value> = records.iter().map(archive_row_to_ch_json).collect();
    let token = batch_dedup_token(records);
    ch.insert_json_each_row("conversation_archives", &rows, &token)
        .await
}

// ClickHouse 的 SELECT 别名在 WHERE / ORDER BY 里同样可见：取列的文本形式（`toString(created_at)` /
// `toString(request_id)`）时别名不能和列同名，否则 `created_at >= now64(3) - …`、`request_id = toUUID(…)`
// 比较的是字符串，整条查询报 ILLEGAL_TYPE_OF_ARGUMENT。文本列一律叫 `*_text`。
pub(super) async fn get(
    ch: &ChClient,
    request_id: Uuid,
    owner_user_id: Option<i64>,
    owner_api_key_id: Option<i64>,
) -> Result<Option<ArchiveRecord>, StoreError> {
    super::ensure_ch_table(ch).await?;
    // 不带 FINAL：24.8 在 FINAL 下既不自动 PREWHERE，也不用跳数索引，一次点查会把该用户全部存档的正文读一遍
    // （线上 6–7.6 GB、7–8.5 s）。表是 `ReplacingMergeTree(created_at)`、按 (user_id, created_at, request_id) 去重，
    // FINAL 只折叠重投的完全相同行；按 created_at 倒序取一条结果不变。PREWHERE 先只读 request_id 一列定位。
    let mut sql = String::from(
        "SELECT toString(created_at) AS created_at_text, toString(request_id) AS request_id_text, \
         user_id, api_key_id, channel_id, model, requested_model, endpoint, is_stream, \
         status_code, error_code, request_body, response_body, response_text, \
         reasoning_text, tool_calls, truncated \
         FROM conversation_archives \
         PREWHERE request_id = toUUID({req_id:String})",
    );
    let req_str = request_id.to_string();
    let uid_str;
    let kid_str;
    let mut params: Vec<(&str, &str)> = vec![("req_id", &req_str)];
    if let Some(uid) = owner_user_id {
        uid_str = uid.max(0).to_string();
        sql.push_str(" AND user_id = toUInt64({uid:String})");
        params.push(("uid", &uid_str));
    }
    if let Some(kid) = owner_api_key_id {
        kid_str = kid.max(0).to_string();
        sql.push_str(" AND api_key_id = toUInt64({kid:String})");
        params.push(("kid", &kid_str));
    }
    sql.push_str(" ORDER BY created_at DESC LIMIT 1");
    let rows = ch.query_with_params(&sql, &params).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let parsed_id = Uuid::parse_str(&ch_str(row, "request_id_text")).unwrap_or(request_id);
    Ok(Some(ArchiveRecord {
        request_id: parsed_id,
        user_id: ch_i64(row, "user_id"),
        api_key_id: ch_i64(row, "api_key_id"),
        channel_id: ch_i64(row, "channel_id"),
        model: ch_str(row, "model"),
        requested_model: ch_str(row, "requested_model"),
        endpoint: ch_str(row, "endpoint"),
        is_stream: ch_i64(row, "is_stream") != 0,
        status_code: i16::try_from(ch_i64(row, "status_code")).unwrap_or(200),
        error_code: ch_str(row, "error_code"),
        request_body: ch_str(row, "request_body"),
        response_body: ch_str(row, "response_body"),
        response_text: ch_str(row, "response_text"),
        reasoning_text: ch_str(row, "reasoning_text"),
        tool_calls: ch_str(row, "tool_calls"),
        truncated: ch_i64(row, "truncated") != 0,
        created_at: parse_ch_ts(&ch_str(row, "created_at_text")),
        storage: "clickhouse".into(),
    }))
}

pub(super) async fn list(
    ch: &ChClient,
    filter: &ArchiveFilter,
    limit: u32,
    offset: u32,
) -> Result<Vec<ArchiveSummary>, StoreError> {
    super::ensure_ch_table(ch).await?;
    let mut clauses = vec!["1 = 1".to_owned()];
    let mut owned_params: Vec<(&'static str, String)> = Vec::new();
    if let Some(uid) = filter.user_id {
        clauses.push("user_id = toUInt64({uid:String})".into());
        owned_params.push(("uid", uid.max(0).to_string()));
    }
    if let Some(kid) = filter.api_key_id {
        clauses.push("api_key_id = toUInt64({kid:String})".into());
        owned_params.push(("kid", kid.max(0).to_string()));
    }
    if let Some(model) = filter
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        clauses.push("positionCaseInsensitiveUTF8(model, {model:String}) > 0".into());
        owned_params.push(("model", model.to_owned()));
    }
    if let Some(req_id) = filter.request_id {
        clauses.push("request_id = toUUID({req_id:String})".into());
        owned_params.push(("req_id", req_id.to_string()));
    }
    if let Some(q) = filter
        .search
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        clauses.push(
            "(positionCaseInsensitiveUTF8(response_text, {q:String}) > 0 \
              OR positionCaseInsensitiveUTF8(request_body, {q:String}) > 0)"
                .into(),
        );
        owned_params.push(("q", q.to_owned()));
    }
    if let Some(hours) = filter.hours {
        let clamped = hours.clamp(1, 24 * 365);
        clauses.push(format!("created_at >= now64(3) - INTERVAL {clamped} HOUR"));
    }

    // 两步：先只用主键列（和过滤用到的列）选出这一页，再按主键取摘要。一步写的话要先给每一行截正文摘要
    // 再排序截断；看全部用户时主键顺序用不上，等于把所有正文读一遍。不带 FINAL，重投的重复行用 GROUP BY /
    // LIMIT 1 BY 折叠（与 FINAL 的去重键相同）。
    let sql = format!(
        "SELECT toString(created_at) AS created_at_text, toString(request_id) AS request_id_text, \
         user_id, api_key_id, channel_id, model, requested_model, endpoint, is_stream, \
         status_code, error_code, truncated, \
         substringUTF8(request_body, 1, 600) AS req_snip, \
         substringUTF8(response_text, 1, 400) AS resp_snip \
         FROM conversation_archives \
         WHERE (user_id, created_at, request_id) IN ( \
             SELECT user_id, created_at, request_id FROM conversation_archives \
             WHERE {} \
             GROUP BY user_id, created_at, request_id \
             ORDER BY created_at DESC, request_id DESC \
             LIMIT {limit} OFFSET {offset}) \
         ORDER BY created_at DESC, request_id DESC \
         LIMIT 1 BY user_id, created_at, request_id",
        clauses.join(" AND ")
    );
    let params: Vec<(&str, &str)> = owned_params.iter().map(|(k, v)| (*k, v.as_str())).collect();
    let rows = ch.query_with_params(&sql, &params).await?;
    Ok(rows
        .iter()
        .filter_map(|row| {
            let req_id = Uuid::parse_str(&ch_str(row, "request_id_text")).ok()?;
            Some(ArchiveSummary {
                request_id: req_id,
                user_id: ch_i64(row, "user_id"),
                api_key_id: ch_i64(row, "api_key_id"),
                channel_id: ch_i64(row, "channel_id"),
                model: ch_str(row, "model"),
                requested_model: ch_str(row, "requested_model"),
                endpoint: ch_str(row, "endpoint"),
                is_stream: ch_i64(row, "is_stream") != 0,
                status_code: i16::try_from(ch_i64(row, "status_code")).unwrap_or(200),
                error_code: ch_str(row, "error_code"),
                request_preview: preview_text(&ch_str(row, "req_snip")),
                response_preview: preview_text(&ch_str(row, "resp_snip")),
                truncated: ch_i64(row, "truncated") != 0,
                created_at: parse_ch_ts(&ch_str(row, "created_at_text")),
                storage: "clickhouse".into(),
            })
        })
        .collect())
}

pub(super) async fn delete_by_request_id(
    ch: &ChClient,
    request_id: Uuid,
) -> Result<(), StoreError> {
    super::ensure_ch_table(ch).await?;
    let sql = format!(
        "ALTER TABLE conversation_archives DELETE WHERE request_id = toUUID('{request_id}') SETTINGS mutations_sync = 1"
    );
    ch.execute(&sql).await
}

pub(super) async fn prune_before(ch: &ChClient, cutoff: DateTime<Utc>) -> Result<(), StoreError> {
    super::ensure_ch_table(ch).await?;
    // 严格早于 cutoff UTC 日期的整天分区直接 O(1) DROP PARTITION，避免重写大块 data parts。
    let cutoff_ymd = cutoff.format("%Y%m%d").to_string();
    let parts_sql = format!(
        "SELECT DISTINCT partition \
         FROM system.parts \
         WHERE database = currentDatabase() \
           AND table = 'conversation_archives' \
           AND active = 1 \
           AND length(partition) = 8 \
           AND partition < '{cutoff_ymd}' \
         ORDER BY partition"
    );
    if let Ok(rows) = ch.query_json_each_row(&parts_sql).await {
        for row in rows {
            let part = ch_str(&row, "partition");
            if part.len() == 8 && part.bytes().all(|b| b.is_ascii_digit()) {
                let drop_sql = format!("ALTER TABLE conversation_archives DROP PARTITION '{part}'");
                let _ = ch.execute(&drop_sql).await;
            }
        }
    }
    // 边界当天（cutoff 所在 UTC 日）若存在早于 cutoff 的记录，再做轻量 DELETE 收口。
    let cutoff_str = fmt_ch_ts(cutoff);
    let sql = format!(
        "ALTER TABLE conversation_archives DELETE WHERE created_at < toDateTime64('{cutoff_str}', 3, 'UTC') SETTINGS mutations_sync = 0"
    );
    ch.execute(&sql).await
}

pub(super) async fn stats(
    ch: &ChClient,
) -> Result<Option<(u64, Option<DateTime<Utc>>, Option<DateTime<Utc>>)>, StoreError> {
    super::ensure_ch_table(ch).await?;
    let rows = ch
        .query_json_each_row(
            // 不带 FINAL（要合并全部分片）：存档按请求唯一，数不同的 request_id，只读两列小列
            "SELECT uniqExact(request_id) AS cnt, \
             if(count() > 0, toString(min(created_at)), '') AS oldest, \
             if(count() > 0, toString(max(created_at)), '') AS newest \
             FROM conversation_archives",
        )
        .await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let count = u64::try_from(ch_i64(row, "cnt").max(0)).unwrap_or(0);
    if count > 0 {
        let oldest = Some(parse_ch_ts(&ch_str(row, "oldest")));
        let newest = Some(parse_ch_ts(&ch_str(row, "newest")));
        Ok(Some((count, oldest, newest)))
    } else {
        Ok(Some((0, None, None)))
    }
}
