//! 用户邀请码惰性分配与返利统计仓储。

use crate::error::StoreError;
use sqlx::{PgPool, Postgres, Transaction};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SetAffOutcome {
    Assigned,
    AlreadySet,
    Duplicate,
}

/// 读取活跃用户的邀请码（未生成返回 `None`）。
pub async fn find_active_aff_code(pg: &PgPool, user_id: i64) -> Result<Option<String>, StoreError> {
    let code = sqlx::query_scalar::<_, Option<String>>(
        "SELECT aff_code FROM users WHERE id = $1 AND deleted_at IS NULL",
    )
    .bind(user_id)
    .fetch_optional(pg)
    .await?
    .flatten();
    Ok(code)
}

/// 原子尝试为尚未分配邀请码的用户写入候选邀请码，区分成功、并发已写入与唯一约束碰撞。
pub async fn try_set_aff_code(
    pg: &PgPool,
    user_id: i64,
    candidate: &str,
) -> Result<SetAffOutcome, StoreError> {
    let res = sqlx::query("UPDATE users SET aff_code = $2 WHERE id = $1 AND aff_code IS NULL")
        .bind(user_id)
        .bind(candidate)
        .execute(pg)
        .await;
    match res {
        Ok(done) if done.rows_affected() == 1 => Ok(SetAffOutcome::Assigned),
        Ok(_) => Ok(SetAffOutcome::AlreadySet),
        Err(error)
            if error
                .as_database_error()
                .is_some_and(sqlx::error::DatabaseError::is_unique_violation) =>
        {
            Ok(SetAffOutcome::Duplicate)
        }
        Err(error) => Err(error.into()),
    }
}

/// 读取用户当前已落库的邀请码（并发写入后回读）。
pub async fn load_aff_code(pg: &PgPool, user_id: i64) -> Result<Option<String>, StoreError> {
    let code = sqlx::query_scalar::<_, Option<String>>("SELECT aff_code FROM users WHERE id = $1")
        .bind(user_id)
        .fetch_optional(pg)
        .await?
        .flatten();
    Ok(code)
}

/// 统计某用户邀请的活跃下级人数。
pub async fn count_invitees(pg: &PgPool, user_id: i64) -> Result<i64, StoreError> {
    let count = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*)::bigint FROM users WHERE inviter_id = $1 AND deleted_at IS NULL",
    )
    .bind(user_id)
    .fetch_one(pg)
    .await?;
    Ok(count)
}

/// 在历史读事务内汇总用户的累计返利总额（micro-USD）。
pub async fn sum_aff_rewards_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    user_id: i64,
) -> Result<i64, StoreError> {
    let sum = sqlx::query_scalar::<_, i64>(
        "SELECT COALESCE(SUM(delta_micro), 0)::bigint \
         FROM billing_actor_totals WHERE user_id = $1 AND actor = 'system:aff'",
    )
    .bind(user_id)
    .fetch_one(&mut **tx)
    .await?;
    Ok(sum)
}
