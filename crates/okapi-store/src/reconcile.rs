//! 余额对账与漂移修复仓储：按页拉取账本汇总、单用户两池总额读取与展示快照回写。

use crate::error::StoreError;
use chrono::{DateTime, Utc};
use sqlx::PgConnection;

#[derive(Debug, Clone, Copy, sqlx::FromRow)]
pub struct ReconcileRow {
    pub user_id: i64,
    pub balance_micro: i64,
    pub events_sum: i64,
    pub sub_events_sum: i64,
}

/// 在历史读连接/事务内按游标分页读取待对账用户的展示余额与双池账本总额。
/// `since = Some(ts)` 时仅扫 `billing_events` 在该时间后有变动的用户（增量对账）。
pub async fn reconcile_page(
    conn: &mut PgConnection,
    limit: i64,
    cursor: i64,
    since: Option<DateTime<Utc>>,
) -> Result<Vec<ReconcileRow>, StoreError> {
    let rows = if let Some(since) = since {
        sqlx::query_as::<_, ReconcileRow>(
            r"
            WITH active AS (
                SELECT DISTINCT user_id FROM billing_events
                WHERE created_at >= $3 AND user_id > $2
            ), page AS (
                SELECT u.id, u.balance_micro FROM users u JOIN active a ON a.user_id = u.id
                WHERE u.deleted_at IS NULL
                ORDER BY u.id LIMIT $1
            )
            SELECT u.id AS user_id, u.balance_micro,
                   COALESCE(e.wallet_sum, 0)::bigint AS events_sum,
                   COALESCE(e.sub_sum, 0)::bigint AS sub_events_sum
            FROM page u
            LEFT JOIN LATERAL (
                SELECT SUM(delta_micro) FILTER (WHERE pool = 0) AS wallet_sum,
                       SUM(delta_micro) FILTER (WHERE pool = 1) AS sub_sum
                FROM billing_balance_totals
                WHERE user_id = u.id
            ) e ON true
            ORDER BY u.id
            ",
        )
        .bind(limit)
        .bind(cursor)
        .bind(since)
        .fetch_all(conn)
        .await?
    } else {
        sqlx::query_as::<_, ReconcileRow>(
            r"
            WITH page AS (
                SELECT id, balance_micro FROM users
                WHERE deleted_at IS NULL AND id > $2
                ORDER BY id LIMIT $1
            )
            SELECT u.id AS user_id,
                   u.balance_micro,
                   COALESCE(e.wallet_sum, 0)::bigint AS events_sum,
                   COALESCE(e.sub_sum, 0)::bigint AS sub_events_sum
            FROM page u
            LEFT JOIN LATERAL (
                SELECT SUM(delta_micro) FILTER (WHERE pool = 0) AS wallet_sum,
                       SUM(delta_micro) FILTER (WHERE pool = 1) AS sub_sum
                FROM billing_balance_totals
                WHERE user_id = u.id
            ) e ON true
            ORDER BY u.id
            ",
        )
        .bind(limit)
        .bind(cursor)
        .fetch_all(conn)
        .await?
    };
    Ok(rows)
}

#[derive(Debug, Clone, Copy, sqlx::FromRow)]
pub struct UserBalanceTotals {
    pub balance_micro: i64,
    pub events_sum: i64,
    pub sub_events_sum: i64,
}

/// 在历史读连接/事务内读取单个活跃用户的 PG 展示快照与钱包/订阅双池账本总额。
pub async fn load_user_balance_totals_in(
    conn: &mut PgConnection,
    user_id: i64,
) -> Result<Option<UserBalanceTotals>, StoreError> {
    let row = sqlx::query_as::<_, UserBalanceTotals>(
        r"
        SELECT u.balance_micro,
               COALESCE((SELECT SUM(delta_micro) FROM billing_balance_totals e WHERE e.user_id = u.id AND e.pool = 0), 0)::bigint AS events_sum,
               COALESCE((SELECT SUM(delta_micro) FROM billing_balance_totals e WHERE e.user_id = u.id AND e.pool = 1), 0)::bigint AS sub_events_sum
        FROM users u WHERE u.id = $1 AND u.deleted_at IS NULL
        ",
    )
    .bind(user_id)
    .fetch_optional(conn)
    .await?;
    Ok(row)
}

/// 在已持有用户锁的连接上把 PG 展示快照 `users.balance_micro` 对齐到账本权威值。
pub async fn sync_user_balance_snapshot(
    conn: &mut PgConnection,
    user_id: i64,
    balance_micro: i64,
) -> Result<(), StoreError> {
    sqlx::query("UPDATE users SET balance_micro = $2, updated_at = now() WHERE id = $1")
        .bind(user_id)
        .bind(balance_micro)
        .execute(conn)
        .await?;
    Ok(())
}
