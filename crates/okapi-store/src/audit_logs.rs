//! 审计日志检索、计数、操作者标签反查与用户登录记录仓储。

use crate::StoreError;
use chrono::{DateTime, Utc};
use serde_json::Value;
use sqlx::PgPool;
use std::collections::HashMap;

#[derive(Debug, sqlx::FromRow)]
pub struct AuditLogRow {
    pub id: i64,
    pub actor: String,
    pub action: String,
    pub target: Option<String>,
    pub detail: Option<Value>,
    pub ip: Option<String>,
    pub user_agent: Option<String>,
    pub trace_id: Option<String>,
    pub actor_key_id: Option<i64>,
    pub created_at: DateTime<Utc>,
}

/// 已规范化的审计过滤条件（`action` 与 `keyword` 由调用方经 `listing::escape_like` 转义）。
pub struct AuditLogFilter {
    pub from: DateTime<Utc>,
    pub to: Option<DateTime<Utc>>,
    pub actor: Option<String>,
    pub action: Option<String>,
    pub target: Option<String>,
    pub ip: Option<String>,
    pub keyword: Option<String>,
    pub trace_id: Option<String>,
    pub actor_key_id: Option<i64>,
    pub before: Option<i64>,
}

/// 列表、计数与导出共用的过滤条件（`$1`–`$10`，绑定顺序见 [`bind_filters`]）。
macro_rules! audit_where {
    () => {
        r"
        WHERE created_at >= $1
          AND ($2::timestamptz IS NULL OR created_at < $2)
          AND ($3::text IS NULL OR actor = $3)
          AND ($4::text IS NULL OR action LIKE $4 || '%' ESCAPE '\')
          AND ($5::text IS NULL OR target = $5)
          AND ($6::bigint IS NULL OR id < $6)
          AND ($7::text IS NULL OR ip <<= $7::inet OR (ip IS NULL AND detail->>'ip' = $7))
          AND ($8::text IS NULL OR trace_id = $8)
          AND ($9::bigint IS NULL OR actor_key_id = $9)
          AND ($10::text IS NULL OR search_text ILIKE '%' || $10 || '%' ESCAPE '\')
        "
    };
}

fn bind_filters<'q, O>(
    query: sqlx::query::QueryAs<'q, sqlx::Postgres, O, sqlx::postgres::PgArguments>,
    f: &'q AuditLogFilter,
) -> sqlx::query::QueryAs<'q, sqlx::Postgres, O, sqlx::postgres::PgArguments> {
    query
        .bind(f.from)
        .bind(f.to)
        .bind(&f.actor)
        .bind(&f.action)
        .bind(&f.target)
        .bind(f.before)
        .bind(&f.ip)
        .bind(&f.trace_id)
        .bind(f.actor_key_id)
        .bind(&f.keyword)
}

pub async fn fetch_rows(
    pg: &PgPool,
    filter: &AuditLogFilter,
    limit: i64,
    offset: i64,
) -> Result<Vec<AuditLogRow>, StoreError> {
    let query = sqlx::query_as::<_, AuditLogRow>(concat!(
        r"
        SELECT id, actor, action, target, detail, host(ip) AS ip,
               user_agent, trace_id, actor_key_id, created_at
        FROM audit_logs",
        audit_where!(),
        r"
        ORDER BY id DESC
        LIMIT $11 OFFSET $12
        ",
    ));
    let rows = bind_filters(query, filter)
        .bind(limit)
        .bind(offset)
        .fetch_all(pg)
        .await?;
    Ok(rows)
}

/// 过滤后的总条数（页码用）。审计表按月分区、按保留期清理，量级在万条以内。
pub async fn count_rows(pg: &PgPool, filter: &AuditLogFilter) -> Result<i64, StoreError> {
    let query = sqlx::query_as::<_, (i64,)>(concat!(
        "SELECT COUNT(*)::bigint FROM audit_logs",
        audit_where!()
    ));
    let (total,) = bind_filters(query, filter).fetch_one(pg).await?;
    Ok(total)
}

/// 按用户 ID 批量反查用户名（`admin:*` / `user:*` 标签回填）。
pub async fn resolve_usernames(
    pg: &PgPool,
    user_ids: &[i64],
) -> Result<HashMap<i64, String>, StoreError> {
    if user_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows: Vec<(i64, String)> =
        sqlx::query_as("SELECT id, username FROM users WHERE id = ANY($1)")
            .bind(user_ids)
            .fetch_all(pg)
            .await?;
    Ok(rows.into_iter().collect())
}

/// 按 API key ID 批量反查 `(key_name, owner_username)`（`mcp:*` 标签回填）。
pub async fn resolve_api_keys(
    pg: &PgPool,
    key_ids: &[i64],
) -> Result<HashMap<i64, (String, String)>, StoreError> {
    if key_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows: Vec<(i64, String, String)> = sqlx::query_as(
        "SELECT k.id, k.name, u.username FROM api_keys k JOIN users u ON u.id = k.user_id \
         WHERE k.id = ANY($1)",
    )
    .bind(key_ids)
    .fetch_all(pg)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(id, name, owner)| (id, (name, owner)))
        .collect())
}

/// 近 90 天出现过的全部动作名（过滤下拉的数据源）。
pub async fn recent_actions(pg: &PgPool) -> Result<Vec<String>, StoreError> {
    let rows = sqlx::query_scalar::<_, String>(
        "SELECT DISTINCT action FROM audit_logs \
         WHERE created_at >= now() - interval '90 days' ORDER BY action",
    )
    .fetch_all(pg)
    .await?;
    Ok(rows)
}

/// 按邮箱反查活跃用户 ID（失败登录归属到对应用户名下）。
pub async fn active_user_id_by_email(pg: &PgPool, email: &str) -> Result<Option<i64>, StoreError> {
    let id = sqlx::query_scalar::<_, i64>(
        "SELECT id FROM users WHERE email = $1 AND deleted_at IS NULL",
    )
    .bind(email)
    .fetch_optional(pg)
    .await?;
    Ok(id)
}

#[derive(Debug, sqlx::FromRow)]
pub struct UserLoginRow {
    pub action: String,
    pub detail: Option<Value>,
    pub ip: Option<String>,
    pub user_agent: Option<String>,
    pub created_at: DateTime<Utc>,
}

/// 查询某用户最近 N 条登录审计记录（成功与失败）。
/// 优先裁剪到近 90 天分区并走 `idx_audit_actor_time`，仅当近 90 天不足 `limit` 条时再放宽到全量。
pub async fn list_recent_user_logins(
    pg: &PgPool,
    actor: &str,
    limit: i64,
) -> Result<Vec<UserLoginRow>, StoreError> {
    let rows = sqlx::query_as::<_, UserLoginRow>(
        "SELECT action, detail, host(ip) AS ip, user_agent, created_at \
         FROM audit_logs \
         WHERE actor = $1 AND action IN ('user.login', 'user.login_failed') \
           AND created_at >= now() - interval '90 days' \
         ORDER BY id DESC LIMIT $2",
    )
    .bind(actor)
    .bind(limit)
    .fetch_all(pg)
    .await?;
    let wanted = usize::try_from(limit.max(0)).unwrap_or(0);
    if rows.len() >= wanted {
        return Ok(rows);
    }
    let rows = sqlx::query_as::<_, UserLoginRow>(
        "SELECT action, detail, host(ip) AS ip, user_agent, created_at \
         FROM audit_logs \
         WHERE actor = $1 AND action IN ('user.login', 'user.login_failed') \
         ORDER BY id DESC LIMIT $2",
    )
    .bind(actor)
    .bind(limit)
    .fetch_all(pg)
    .await?;
    Ok(rows)
}
