//! 管理面用户列表、代客用户总览与账本变动史仓储。

use crate::error::StoreError;
use crate::listing::{Page, Slice, like_pattern};
use chrono::{DateTime, Utc};
use serde_json::Value;
use sqlx::PgPool;

#[derive(Debug, sqlx::FromRow)]
pub struct AdminUserRow {
    pub id: i64,
    pub username: String,
    pub email: Option<String>,
    pub role: i16,
    pub status: i16,
    pub balance_micro: i64,
    pub admin_role_id: Option<i64>,
    pub admin_role_ids: Vec<i64>,
    pub price_multiplier: String,
    pub created_at: DateTime<Utc>,
}

/// 分页列出活跃用户，可选按用户名 / 邮箱模糊过滤。大表始终经 `Slice::capped_limit` 封顶。
pub async fn list_users(
    pg: &PgPool,
    keyword: Option<&str>,
    slice: Slice,
) -> Result<Page<AdminUserRow>, StoreError> {
    let limit = slice.capped_limit();
    let offset = if slice.before_id.is_some() {
        0
    } else {
        slice.offset
    };
    let needle = like_pattern(keyword);
    let (data, total) = tokio::try_join!(
        sqlx::query_as::<_, AdminUserRow>(
            r"
            SELECT id, username, email, role, status, balance_micro, admin_role_id,
                   ARRAY(
                       SELECT role_id FROM (
                           SELECT uar.admin_role_id AS role_id FROM user_admin_roles uar WHERE uar.user_id = users.id
                           UNION
                           SELECT users.admin_role_id AS role_id WHERE users.admin_role_id IS NOT NULL
                       ) s ORDER BY role_id
                   ) AS admin_role_ids,
                   price_multiplier::text AS price_multiplier, created_at
            FROM users
            WHERE deleted_at IS NULL
              AND ($1::text IS NULL OR username ILIKE $1 OR email ILIKE $1)
              AND ($4::bigint IS NULL OR id < $4)
            ORDER BY id DESC
            LIMIT $2 OFFSET $3
            ",
        )
        .bind(needle.as_deref())
        .bind(limit)
        .bind(offset)
        .bind(slice.before_id)
        .fetch_all(pg),
        sqlx::query_scalar::<_, i64>(
            r"
            SELECT COUNT(*)::bigint FROM users
            WHERE deleted_at IS NULL
              AND ($1::text IS NULL OR username ILIKE $1 OR email ILIKE $1)
            ",
        )
        .bind(needle.as_deref())
        .fetch_one(pg),
    )?;
    Ok(Page { data, total })
}

#[derive(Debug, sqlx::FromRow)]
pub struct UserOverviewRow {
    pub id: i64,
    pub username: String,
    pub role: i16,
    pub status: i16,
    pub balance_micro: i64,
    pub admin_role_id: Option<i64>,
    pub admin_role_ids: Vec<i64>,
    pub price_multiplier: String,
}

#[derive(Debug, sqlx::FromRow)]
pub struct UserGroupRow {
    pub group_code: String,
    pub priority: i32,
}

#[derive(Debug, sqlx::FromRow)]
pub struct UserKeySummaryRow {
    pub id: i64,
    pub name: String,
    pub key_prefix: String,
    pub status: i16,
    pub used_micro: i64,
}

#[derive(Debug)]
pub struct UserOverview {
    pub user: UserOverviewRow,
    pub groups: Vec<UserGroupRow>,
    pub keys: Vec<UserKeySummaryRow>,
}

/// 读取活跃用户的代客总览：基础信息、分组列表与有效 API key 列表。
pub async fn load_user_overview(
    pg: &PgPool,
    user_id: i64,
) -> Result<Option<UserOverview>, StoreError> {
    let Some(user) = sqlx::query_as::<_, UserOverviewRow>(
        r"SELECT id, username, role, status, balance_micro, admin_role_id,
                 ARRAY(
                     SELECT role_id FROM (
                         SELECT uar.admin_role_id AS role_id FROM user_admin_roles uar WHERE uar.user_id = users.id
                         UNION
                         SELECT users.admin_role_id AS role_id WHERE users.admin_role_id IS NOT NULL
                     ) s ORDER BY role_id
                 ) AS admin_role_ids,
                 price_multiplier::text AS price_multiplier
          FROM users
          WHERE id = $1 AND deleted_at IS NULL",
    )
    .bind(user_id)
    .fetch_optional(pg)
    .await?
    else {
        return Ok(None);
    };
    let (groups, keys) = tokio::try_join!(
        sqlx::query_as::<_, UserGroupRow>(
            "SELECT group_code, priority FROM user_groups \
             WHERE user_id = $1 ORDER BY priority DESC",
        )
        .bind(user_id)
        .fetch_all(pg),
        sqlx::query_as::<_, UserKeySummaryRow>(
            "SELECT id, name, key_prefix, status, used_micro FROM api_keys \
             WHERE user_id = $1 AND deleted_at IS NULL ORDER BY id",
        )
        .bind(user_id)
        .fetch_all(pg),
    )?;
    Ok(Some(UserOverview { user, groups, keys }))
}

#[derive(Debug, sqlx::FromRow)]
pub struct UserLedgerEventRow {
    pub event_id: i64,
    pub event_type: String,
    pub delta_micro: i64,
    pub balance_after_micro: Option<i64>,
    pub payload: Option<Value>,
    pub actor: String,
    pub created_at: DateTime<Utc>,
}

/// 读取用户最近 N 条非零余额变动账本事件（含操作者 actor，供管理面代客查看）。
pub async fn list_recent_ledger_events(
    pg: &PgPool,
    user_id: i64,
    limit: i64,
) -> Result<Vec<UserLedgerEventRow>, StoreError> {
    let rows = sqlx::query_as::<_, UserLedgerEventRow>(
        "SELECT event_id, event_type, delta_micro, balance_after_micro, payload, actor, created_at
         FROM billing_events
         WHERE user_id = $1
           AND event_type IN ('recharge', 'adjust', 'refund', 'expire', 'sub_purchase', 'checkin')
           AND delta_micro <> 0
         ORDER BY event_id DESC LIMIT $2",
    )
    .bind(user_id)
    .bind(limit)
    .fetch_all(pg)
    .await?;
    Ok(rows)
}
