//! 悬置预扣扫描相关的 PG 仓储：活跃用户分页游标、财务终态查询与过期退款账本留痕。

use crate::error::StoreError;
use serde_json::Value;
use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

/// 按游标增量拉取活跃用户 ID（供悬置预扣批量扫面）。
pub async fn list_active_user_ids_after(
    pg: &PgPool,
    cursor: i64,
    limit: i64,
) -> Result<Vec<i64>, StoreError> {
    let ids = sqlx::query_scalar::<_, i64>(
        "SELECT id FROM users WHERE deleted_at IS NULL AND id > $1 ORDER BY id LIMIT $2",
    )
    .bind(cursor)
    .bind(limit)
    .fetch_all(pg)
    .await?;
    Ok(ids)
}

#[derive(Debug, sqlx::FromRow)]
pub struct TerminalFinancialRecord {
    pub status: i16,
    pub amount_micro: i64,
}

/// 在事务内查询指定 `request_id` 的最新财务终态记录。
pub async fn latest_financial_record_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    request_id: Uuid,
) -> Result<Option<TerminalFinancialRecord>, StoreError> {
    let row = sqlx::query_as::<_, TerminalFinancialRecord>(
        "SELECT status, amount_micro FROM billing_financial_records \
         WHERE request_id = $1 ORDER BY created_at DESC LIMIT 1",
    )
    .bind(request_id)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row)
}

/// 在事务内记录悬置预扣超时释放的退款账本事件。
pub async fn record_expired_reservation_refund_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    user_id: i64,
    request_id: Uuid,
    payload: &Value,
    pool: i16,
) -> Result<(), StoreError> {
    sqlx::query(
        "INSERT INTO billing_events (user_id, request_id, event_type, delta_micro, payload, actor, pool) \
         VALUES ($1, $2, 'refund', 0, $3, 'system:worker', $4)",
    )
    .bind(user_id)
    .bind(request_id)
    .bind(payload)
    .bind(pool)
    .execute(&mut **tx)
    .await?;
    Ok(())
}
