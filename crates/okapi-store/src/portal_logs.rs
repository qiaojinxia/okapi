//! 门户个人用量日志（`billing_records`）共享过滤谓词、分页、全量汇总与按日序列查询。

use crate::error::StoreError;
use chrono::{DateTime, NaiveDate, Utc};
use serde_json::Value;
use sqlx::{PgPool, Postgres, QueryBuilder};

pub struct PortalLogWindow<'a> {
    pub start: NaiveDate,
    pub end: NaiveDate,
    pub timezone: &'a str,
}

pub struct PortalLogFilter<'a> {
    pub user_id: i64,
    pub key_id: i64,
    pub user_scope: bool,
    pub api_key_id: Option<i64>,
    pub request_id: Option<uuid::Uuid>,
    pub model: Option<&'a str>,
    pub errors_only: bool,
    pub window: Option<PortalLogWindow<'a>>,
}

fn filtered(sql: &str, filter: &PortalLogFilter<'_>) -> QueryBuilder<Postgres> {
    let mut query = QueryBuilder::new(sql);
    query
        .push(" FROM billing_records b LEFT JOIN api_keys k ON k.id = b.api_key_id AND k.user_id = b.user_id WHERE b.user_id = ")
        .push_bind(filter.user_id);
    if !filter.user_scope && filter.key_id > 0 {
        query.push(" AND b.api_key_id = ").push_bind(filter.key_id);
    }
    if let Some(id) = filter.api_key_id {
        query.push(" AND b.api_key_id = ").push_bind(id);
    }
    if let Some(id) = filter.request_id {
        query.push(" AND b.request_id = ").push_bind(id);
    }
    if let Some(model) = filter.model.map(str::trim).filter(|m| !m.is_empty()) {
        query.push(" AND b.model_name = ").push_bind(model);
    }
    if filter.errors_only {
        // Request failure and financial disposition are independent: an all-failed
        // batch releases its hold (status=30), while log_type=5 retains its outcome.
        query.push(" AND (b.log_type = 5 OR b.status = 40 OR b.request_failed)");
    }
    if let Some(window) = &filter.window {
        query
            .push(" AND b.created_at >= (")
            .push_bind(window.start)
            .push("::date::timestamp AT TIME ZONE ")
            .push_bind(window.timezone)
            .push(")");
        query
            .push(" AND b.created_at < ((")
            .push_bind(window.end)
            .push("::date + 1)::timestamp AT TIME ZONE ")
            .push_bind(window.timezone)
            .push(")");
    }
    query
}

fn push_keyset_cursor(
    query: &mut QueryBuilder<Postgres>,
    before: Option<i64>,
    before_ts: Option<DateTime<Utc>>,
    user_id: i64,
) -> Result<(), StoreError> {
    match (before, before_ts) {
        (Some(before), Some(before_ts)) => {
            // 显式 (created_at, id) 复合游标：直接触发月分区剪枝 + idx_br_user_time 倒序范围扫描。
            query
                .push(" AND (b.created_at, b.id) < (")
                .push_bind(before_ts)
                .push(", ")
                .push_bind(before)
                .push(")");
        }
        (Some(before), None) => {
            // 兼容旧客户端仅传 `before`：通过同用户子查询还原 (created_at, id)。
            query
                .push(" AND (b.created_at, b.id) < (SELECT c.created_at, c.id FROM billing_records c WHERE c.id = ")
                .push_bind(before)
                .push(" AND c.user_id = ")
                .push_bind(user_id)
                .push(")");
        }
        (None, Some(_)) => {
            return Err(StoreError::InvalidData("before"));
        }
        (None, None) => {}
    }
    Ok(())
}

/// 分页查询用户消费日志（多取 1 行以精确判定 `has_more`）。
pub async fn list_usage_logs(
    pg: &PgPool,
    filter: &PortalLogFilter<'_>,
    before: Option<i64>,
    before_ts: Option<DateTime<Utc>>,
    limit: i64,
) -> Result<Vec<Value>, StoreError> {
    let select = r"SELECT jsonb_build_object(
            'id', b.id, 'request_id', b.request_id, 'model', b.model_name,
            'log_type', b.log_type, 'status', b.status,
            'is_error', (b.log_type = 5 OR b.status = 40 OR COALESCE(b.request_failed, false)),
            'upstream_request_id', b.upstream_request_id,
            'api_key_id', b.api_key_id, 'key_name', COALESCE(k.name, ''),
            'usage', jsonb_build_object(
                'prompt_tokens', b.prompt_tokens, 'cached_tokens', b.cached_tokens,
                'input_unit', b.usage_details->'input_unit', 'input_characters', b.usage_details->'input_characters',
                'completion_tokens', b.completion_tokens, 'reasoning_tokens', b.reasoning_tokens,
                'upstream_usage', b.usage_details->'tokens'->'upstream_usage',
                'reported_details', b.usage_details->'tokens'->'reported_details',
                'server_tool_usage', b.usage_details->'tokens'->'server_tool_usage',
                'prompt_source', COALESCE(b.usage_details->>'prompt_source', 'unknown'),
                'completion_source', COALESCE(b.usage_details->>'completion_source', 'unknown'),
                'cache_read_reported', COALESCE(b.cache_read_reported, NULLIF(b.cached_tokens > 0, false)),
                'cache_write_reported', b.cache_write_reported,
                'cache_write_tokens', b.usage_details->'tokens'->'cache_write_tokens',
                'cache_write_5m_tokens', b.usage_details->'tokens'->'cache_write_5m_tokens',
                'cache_write_1h_tokens', b.usage_details->'tokens'->'cache_write_1h_tokens',
                'audio_prompt_tokens', b.usage_details->'tokens'->'audio_prompt_tokens',
                'image_prompt_tokens', b.usage_details->'tokens'->'image_prompt_tokens',
                'audio_completion_tokens', b.usage_details->'tokens'->'audio_completion_tokens',
                'image_completion_tokens', b.usage_details->'tokens'->'image_completion_tokens',
                'cache_read_modalities', b.usage_details->'tokens'->'cache_read_modalities',
                'cache_write_modalities', b.usage_details->'tokens'->'cache_write_modalities'
            ),
            'usage_details_recorded', b.usage_details IS NOT NULL,
            'requested_model', NULLIF(b.usage_details->>'requested_model', ''),
            'endpoint', NULLIF(b.usage_details->>'endpoint', ''),
            'pool', b.pool, 'amount_micro', b.amount_micro,
            'net_amount_micro', CASE WHEN b.status = 20 THEN b.amount_micro ELSE 0 END,
            'original_amount_micro', b.original_amount_micro, 'discount_micro', b.discount_micro,
            'pricing_snapshot', b.pricing_snapshot, 'error_code', b.error_code,
            'diagnostics', b.usage_details->'diagnostics',
            'latency_ms', b.latency_ms, 'ttft_ms', b.ttft_ms,
            'is_stream', b.is_stream, 'created_at', b.created_at
        )";
    let mut query = filtered(select, filter);
    push_keyset_cursor(&mut query, before, before_ts, filter.user_id)?;
    let clamped = limit.clamp(1, 200);
    query
        .push(" ORDER BY b.created_at DESC, b.id DESC LIMIT ")
        .push_bind(clamped.saturating_add(1));
    Ok(query.build_query_scalar().fetch_all(pg).await?)
}

/// 聚合匹配条件的全部账单明细（忽略分页游标，口径严格来自 PG 账本）。
pub async fn stat_usage_logs(
    pg: &PgPool,
    select_prefix: &str,
    filter: &PortalLogFilter<'_>,
) -> Result<Value, StoreError> {
    let mut query = filtered(select_prefix, filter);
    Ok(query.build_query_scalar().fetch_one(pg).await?)
}

/// 按已校验的 IANA 时区自然日聚合消费序列（仅返回有调用的日子，零值由调用方按窗口补齐）。
/// 时区全程通过绑定参数传入（不拼 SQL 字面量），杜绝内部接口误用导致的注入风险。
pub async fn series_usage_logs(
    pg: &PgPool,
    filter: &PortalLogFilter<'_>,
    timezone: &str,
) -> Result<Vec<Value>, StoreError> {
    let mut query =
        QueryBuilder::<Postgres>::new("WITH scoped AS (SELECT (b.created_at AT TIME ZONE ");
    query.push_bind(timezone);
    query.push(
        ")::date AS day, b.log_type, b.status, b.request_failed, b.prompt_tokens, b.completion_tokens, b.amount_micro",
    );
    query
        .push(" FROM billing_records b LEFT JOIN api_keys k ON k.id = b.api_key_id AND k.user_id = b.user_id WHERE b.user_id = ")
        .push_bind(filter.user_id);
    if !filter.user_scope && filter.key_id > 0 {
        query.push(" AND b.api_key_id = ").push_bind(filter.key_id);
    }
    if let Some(id) = filter.api_key_id {
        query.push(" AND b.api_key_id = ").push_bind(id);
    }
    if let Some(id) = filter.request_id {
        query.push(" AND b.request_id = ").push_bind(id);
    }
    if let Some(model) = filter.model.map(str::trim).filter(|m| !m.is_empty()) {
        query.push(" AND b.model_name = ").push_bind(model);
    }
    if filter.errors_only {
        query.push(" AND (b.log_type = 5 OR b.status = 40 OR b.request_failed)");
    }
    if let Some(window) = &filter.window {
        query
            .push(" AND b.created_at >= (")
            .push_bind(window.start)
            .push("::date::timestamp AT TIME ZONE ")
            .push_bind(window.timezone)
            .push(")");
        query
            .push(" AND b.created_at < ((")
            .push_bind(window.end)
            .push("::date + 1)::timestamp AT TIME ZONE ")
            .push_bind(window.timezone)
            .push(")");
    }
    query.push(
        r") SELECT jsonb_build_object(
            'day', day::text,
            'requests', COUNT(*),
            'errors', COUNT(*) FILTER (WHERE log_type = 5 OR status = 40 OR request_failed),
            'tokens', COALESCE(SUM(prompt_tokens::bigint + completion_tokens::bigint), 0),
            'amount_micro', COALESCE(SUM(amount_micro) FILTER (WHERE status = 20), 0)
        ) FROM scoped GROUP BY day",
    );
    Ok(query.build_query_scalar().fetch_all(pg).await?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn keyset_cursor_uses_direct_tuple_when_timestamp_present_and_rejects_half_cursor() {
        let ts = Utc.with_ymd_and_hms(2026, 12, 7, 12, 0, 0).unwrap();

        let mut direct = QueryBuilder::<Postgres>::new("SELECT 1 FROM billing_records b WHERE 1=1");
        push_keyset_cursor(&mut direct, Some(42), Some(ts), 7).unwrap();
        let direct_sql = direct.sql();
        let sql = direct_sql.as_str();
        assert!(sql.contains("(b.created_at, b.id) < ($1, $2)"));
        assert!(!sql.contains("SELECT c.created_at"));

        let mut legacy = QueryBuilder::<Postgres>::new("SELECT 1 FROM billing_records b WHERE 1=1");
        push_keyset_cursor(&mut legacy, Some(42), None, 7).unwrap();
        assert!(
            legacy
                .sql()
                .as_str()
                .contains("SELECT c.created_at, c.id FROM billing_records c")
        );

        let mut half = QueryBuilder::<Postgres>::new("SELECT 1 FROM billing_records b WHERE 1=1");
        assert!(push_keyset_cursor(&mut half, None, Some(ts), 7).is_err());

        let mut empty = QueryBuilder::<Postgres>::new("SELECT 1 FROM billing_records b WHERE 1=1");
        push_keyset_cursor(&mut empty, None, None, 7).unwrap();
        assert!(!empty.sql().as_str().contains("(b.created_at, b.id)"));
    }
}
