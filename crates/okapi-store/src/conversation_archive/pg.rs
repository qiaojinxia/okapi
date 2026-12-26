//! 对话存档的 PostgreSQL 后端批量写入、检索、统计与分批清理实现。

use super::{ArchiveFilter, ArchiveRecord, ArchiveSummary, preview_text};
use crate::StoreError;
use chrono::{DateTime, Duration, Utc};
use sqlx::{PgPool, Row};
use uuid::Uuid;

const PG_PRUNE_BATCH: i64 = 5000;
const PG_PRUNE_MAX_ROUNDS: usize = 20;

pub(super) async fn insert_batch(pg: &PgPool, records: &[ArchiveRecord]) -> Result<(), StoreError> {
    if let [single] = records {
        return insert_one(pg, single).await;
    }
    let len = records.len();
    let mut request_ids = Vec::with_capacity(len);
    let mut user_ids = Vec::with_capacity(len);
    let mut api_key_ids = Vec::with_capacity(len);
    let mut channel_ids = Vec::with_capacity(len);
    let mut models = Vec::with_capacity(len);
    let mut requested_models = Vec::with_capacity(len);
    let mut endpoints = Vec::with_capacity(len);
    let mut is_streams = Vec::with_capacity(len);
    let mut status_codes = Vec::with_capacity(len);
    let mut error_codes = Vec::with_capacity(len);
    let mut request_bodies = Vec::with_capacity(len);
    let mut response_bodies = Vec::with_capacity(len);
    let mut response_texts = Vec::with_capacity(len);
    let mut reasoning_texts = Vec::with_capacity(len);
    let mut tool_calls = Vec::with_capacity(len);
    let mut truncateds = Vec::with_capacity(len);
    let mut created_ats = Vec::with_capacity(len);

    for r in records {
        request_ids.push(r.request_id);
        user_ids.push(r.user_id);
        api_key_ids.push(r.api_key_id);
        channel_ids.push(r.channel_id);
        models.push(r.model.as_str());
        requested_models.push(r.requested_model.as_str());
        endpoints.push(r.endpoint.as_str());
        is_streams.push(r.is_stream);
        status_codes.push(r.status_code);
        error_codes.push(r.error_code.as_str());
        request_bodies.push(r.request_body.as_str());
        response_bodies.push(r.response_body.as_str());
        response_texts.push(r.response_text.as_str());
        reasoning_texts.push(r.reasoning_text.as_str());
        tool_calls.push(r.tool_calls.as_str());
        truncateds.push(r.truncated);
        created_ats.push(r.created_at);
    }

    sqlx::query(
        r"INSERT INTO conversation_archives (
            request_id, user_id, api_key_id, channel_id, model, requested_model,
            endpoint, is_stream, status_code, error_code,
            request_body, response_body, response_text, reasoning_text, tool_calls,
            truncated, created_at
          )
          SELECT * FROM UNNEST(
            $1::uuid[], $2::bigint[], $3::bigint[], $4::bigint[], $5::text[], $6::text[],
            $7::text[], $8::bool[], $9::smallint[], $10::text[],
            $11::text[], $12::text[], $13::text[], $14::text[], $15::text[],
            $16::bool[], $17::timestamptz[]
          )
          ON CONFLICT (request_id) DO NOTHING",
    )
    .bind(request_ids)
    .bind(user_ids)
    .bind(api_key_ids)
    .bind(channel_ids)
    .bind(models)
    .bind(requested_models)
    .bind(endpoints)
    .bind(is_streams)
    .bind(status_codes)
    .bind(error_codes)
    .bind(request_bodies)
    .bind(response_bodies)
    .bind(response_texts)
    .bind(reasoning_texts)
    .bind(tool_calls)
    .bind(truncateds)
    .bind(created_ats)
    .execute(pg)
    .await?;
    Ok(())
}

async fn insert_one(pg: &PgPool, r: &ArchiveRecord) -> Result<(), StoreError> {
    sqlx::query(
        r"INSERT INTO conversation_archives (
            request_id, user_id, api_key_id, channel_id, model, requested_model,
            endpoint, is_stream, status_code, error_code,
            request_body, response_body, response_text, reasoning_text, tool_calls,
            truncated, created_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6,
            $7, $8, $9, $10,
            $11, $12, $13, $14, $15,
            $16, $17
          )
          ON CONFLICT (request_id) DO NOTHING",
    )
    .bind(r.request_id)
    .bind(r.user_id)
    .bind(r.api_key_id)
    .bind(r.channel_id)
    .bind(&r.model)
    .bind(&r.requested_model)
    .bind(&r.endpoint)
    .bind(r.is_stream)
    .bind(r.status_code)
    .bind(&r.error_code)
    .bind(&r.request_body)
    .bind(&r.response_body)
    .bind(&r.response_text)
    .bind(&r.reasoning_text)
    .bind(&r.tool_calls)
    .bind(r.truncated)
    .bind(r.created_at)
    .execute(pg)
    .await?;
    Ok(())
}

pub(super) async fn get(
    pg: &PgPool,
    request_id: Uuid,
    owner_user_id: Option<i64>,
    owner_api_key_id: Option<i64>,
) -> Result<Option<ArchiveRecord>, StoreError> {
    let row = sqlx::query(
        r"SELECT request_id, user_id, api_key_id, channel_id, model, requested_model,
                 endpoint, is_stream, status_code, error_code,
                 request_body, response_body, response_text, reasoning_text, tool_calls,
                 truncated, created_at
          FROM conversation_archives
          WHERE request_id = $1
            AND ($2::bigint IS NULL OR user_id = $2)
            AND ($3::bigint IS NULL OR api_key_id = $3)",
    )
    .bind(request_id)
    .bind(owner_user_id)
    .bind(owner_api_key_id)
    .fetch_optional(pg)
    .await?;

    let Some(r) = row else {
        return Ok(None);
    };
    Ok(Some(ArchiveRecord {
        request_id: r.try_get("request_id")?,
        user_id: r.try_get("user_id")?,
        api_key_id: r.try_get("api_key_id")?,
        channel_id: r.try_get("channel_id")?,
        model: r.try_get("model")?,
        requested_model: r.try_get("requested_model")?,
        endpoint: r.try_get("endpoint")?,
        is_stream: r.try_get("is_stream")?,
        status_code: r.try_get("status_code")?,
        error_code: r.try_get("error_code")?,
        request_body: r.try_get("request_body")?,
        response_body: r.try_get("response_body")?,
        response_text: r.try_get("response_text")?,
        reasoning_text: r.try_get("reasoning_text")?,
        tool_calls: r.try_get("tool_calls")?,
        truncated: r.try_get("truncated")?,
        created_at: r.try_get("created_at")?,
        storage: "postgres".into(),
    }))
}

/// PG 里有没有存档（ClickHouse 启用时只有写失败降级的那几条）。
pub(super) async fn has_rows(pg: &PgPool) -> Result<bool, StoreError> {
    Ok(
        sqlx::query_scalar::<_, bool>("SELECT EXISTS (SELECT 1 FROM conversation_archives)")
            .fetch_one(pg)
            .await?,
    )
}

pub(super) fn escape_like(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 2);
    out.push('%');
    for ch in raw.chars() {
        if matches!(ch, '%' | '_' | '\\') {
            out.push('\\');
        }
        out.push(ch);
    }
    out.push('%');
    out
}

pub(super) async fn list(
    pg: &PgPool,
    filter: &ArchiveFilter,
    limit: u32,
    offset: u32,
) -> Result<Vec<ArchiveSummary>, StoreError> {
    let model_pat = filter
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(escape_like);
    let search_pat = filter
        .search
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(escape_like);
    let since = filter
        .hours
        .map(|h| Utc::now() - Duration::hours(i64::from(h.clamp(1, 24 * 365))));
    let (limit, offset) = (i64::from(limit), i64::from(offset));

    let rows = sqlx::query(
        r"SELECT request_id, user_id, api_key_id, channel_id, model, requested_model,
                 endpoint, is_stream, status_code, error_code, truncated, created_at,
                 left(request_body, 600) AS req_snip,
                 left(response_text, 400) AS resp_snip
          FROM conversation_archives
          WHERE ($1::bigint IS NULL OR user_id = $1)
            AND ($2::bigint IS NULL OR api_key_id = $2)
            AND ($3::text IS NULL OR model ILIKE $3 ESCAPE '\')
            AND ($4::uuid IS NULL OR request_id = $4)
            AND ($5::text IS NULL OR response_text ILIKE $5 ESCAPE '\' OR request_body ILIKE $5 ESCAPE '\')
            AND ($6::timestamptz IS NULL OR created_at >= $6)
          ORDER BY created_at DESC
          LIMIT $7 OFFSET $8",
    )
    .bind(filter.user_id)
    .bind(filter.api_key_id)
    .bind(model_pat)
    .bind(filter.request_id)
    .bind(search_pat)
    .bind(since)
    .bind(limit)
    .bind(offset)
    .fetch_all(pg)
    .await?;

    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        let req_snip: String = r.try_get("req_snip")?;
        let resp_snip: String = r.try_get("resp_snip")?;
        out.push(ArchiveSummary {
            request_id: r.try_get("request_id")?,
            user_id: r.try_get("user_id")?,
            api_key_id: r.try_get("api_key_id")?,
            channel_id: r.try_get("channel_id")?,
            model: r.try_get("model")?,
            requested_model: r.try_get("requested_model")?,
            endpoint: r.try_get("endpoint")?,
            is_stream: r.try_get("is_stream")?,
            status_code: r.try_get("status_code")?,
            error_code: r.try_get("error_code")?,
            request_preview: preview_text(&req_snip),
            response_preview: preview_text(&resp_snip),
            truncated: r.try_get("truncated")?,
            created_at: r.try_get("created_at")?,
            storage: "postgres".into(),
        });
    }
    Ok(out)
}

pub(super) async fn delete_by_request_id(
    pg: &PgPool,
    request_id: Uuid,
) -> Result<bool, StoreError> {
    let pg_res = sqlx::query("DELETE FROM conversation_archives WHERE request_id = $1")
        .bind(request_id)
        .execute(pg)
        .await?;
    Ok(pg_res.rows_affected() > 0)
}

pub(super) async fn prune_before(pg: &PgPool, cutoff: DateTime<Utc>) -> Result<u64, StoreError> {
    let mut pg_deleted = 0u64;
    for _ in 0..PG_PRUNE_MAX_ROUNDS {
        let res = sqlx::query(
            r"DELETE FROM conversation_archives
              WHERE request_id IN (
                  SELECT request_id FROM conversation_archives
                  WHERE created_at < $1
                  ORDER BY created_at ASC
                  LIMIT $2
              )",
        )
        .bind(cutoff)
        .bind(PG_PRUNE_BATCH)
        .execute(pg)
        .await?;
        let n = res.rows_affected();
        pg_deleted = pg_deleted.saturating_add(n);
        if n < u64::try_from(PG_PRUNE_BATCH).unwrap_or(u64::MAX) {
            break;
        }
    }
    Ok(pg_deleted)
}

pub(super) async fn stats(
    pg: &PgPool,
) -> Result<(u64, Option<DateTime<Utc>>, Option<DateTime<Utc>>), StoreError> {
    let pg_row = sqlx::query(
        r"SELECT COUNT(*)::bigint AS cnt, MIN(created_at) AS oldest, MAX(created_at) AS newest
          FROM conversation_archives",
    )
    .fetch_one(pg)
    .await?;
    let pg_cnt_i64: i64 = pg_row.try_get("cnt")?;
    let pg_count = u64::try_from(pg_cnt_i64.max(0)).unwrap_or(0);
    let oldest: Option<DateTime<Utc>> = pg_row.try_get("oldest")?;
    let newest: Option<DateTime<Utc>> = pg_row.try_get("newest")?;
    Ok((pg_count, oldest, newest))
}
