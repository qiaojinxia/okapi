/// Serialize money operations and persist credit/refund recovery before Redis IO.
use crate::{BalanceLedger, LedgerError, holds::UserGuard, pg};
use okapi_domain::Money;
use serde_json::Value;
use sqlx::{Connection, PgPool};
use uuid::Uuid;

/// payload 带幂等键（`"idempotency": "<调用方:散列>"`）时，这个用户在窗口内是否已有同键事件。
/// 在用户锁（`UserGuard`）里查：同键的并发请求排队进来，后到的一定看得见先到的那笔。
/// 窗口 7 天：重试 / 重复提交都发生在几分钟内；限定时间也让查询只碰最近的分区（走 `idx_be_user_time`）。
async fn replayed(
    guard: &mut UserGuard,
    user_id: i64,
    payload: &Value,
) -> Result<bool, LedgerError> {
    let Some(key) = payload.get("idempotency").and_then(Value::as_str) else {
        return Ok(false);
    };
    Ok(sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM billing_events WHERE user_id = $1 \
         AND event_type <> 'commit' \
         AND created_at > now() - interval '7 days' AND payload->>'idempotency' = $2)",
    )
    .bind(user_id)
    .bind(key)
    .fetch_one(guard.connection()?)
    .await?)
}

/// Accept the event, snapshot and recovery intent in one PG transaction. A
/// transient Redis failure returns a pending receipt and is recovered by worker.
pub async fn credit(
    db: &PgPool,
    ledger: &BalanceLedger,
    user_id: i64,
    amount: Money,
    event_type: &str,
    actor: &str,
    payload: Value,
) -> Result<crate::transfers::Receipt, LedgerError> {
    // 负额入账就是一笔不受可用余额钳制的扣款（debit 才会钳到可用额），不允许借道
    if amount.as_micros() < 0 {
        return Err(LedgerError::InvalidAmount);
    }
    let mut guard = UserGuard::acquire(db, user_id).await?;
    ledger.invalidate_admission_fast_path(user_id).await?;
    if replayed(&mut guard, user_id, &payload).await? {
        return Err(LedgerError::Replayed);
    }
    let mut tx = guard.connection()?.begin().await?;
    let id = crate::transfers::credit_in_tx(&mut tx, user_id, amount, event_type, actor, payload)
        .await?;
    tx.commit().await?;
    Ok(crate::transfers::finish(&mut guard, ledger, user_id, id, crate::Pool::Wallet).await)
}

/// 若热账本键因 Redis 重启或淘汰而缺失，在 `UserGuard` 内按权威账本 `billing_balance_totals`
/// 重建热余额，防止 `debit` 静默扣 0 或 `expire` 误把未到期的可用额当 0 并永久清空 `balance_expires_at`。
async fn ensure_hot_balance(
    guard: &mut UserGuard,
    ledger: &BalanceLedger,
    user_id: i64,
) -> Result<(), LedgerError> {
    if ledger.balance_present(user_id).await? {
        return Ok(());
    }
    let totals = okapi_store::history::totals(guard.connection()?, user_id).await?;
    guard
        .repair(
            ledger,
            Money::from_micros(totals.wallet),
            Money::from_micros(totals.subscription),
        )
        .await?;
    Ok(())
}

/// Administrative clawback: drain the hot balance by `amount` (non-negative; a
/// negative amount is rejected with `InvalidAmount`), capped
/// at the currently available funds — same clamp as `expire`. The event carries
/// the **negative** amount, so downstream cash-flow aggregation sees one adjust
/// stream. The negative fund transfer reuses the durable recovery intent.
/// Returns the applied amount (smaller than requested when the balance is short)
/// and the receipt; no PG event is written when there is nothing to drain.
pub async fn debit(
    db: &PgPool,
    ledger: &BalanceLedger,
    user_id: i64,
    amount: Money,
    event_type: &str,
    actor: &str,
    payload: Value,
) -> Result<(Money, Option<crate::transfers::Receipt>), LedgerError> {
    // 负额会绕过下面「钳到可用额、为 0 早退」，取反后 PG 事件与 Redis 转账都按加钱执行
    if amount.as_micros() < 0 {
        return Err(LedgerError::InvalidAmount);
    }
    let mut guard = UserGuard::acquire(db, user_id).await?;
    ledger.invalidate_admission_fast_path(user_id).await?;
    if replayed(&mut guard, user_id, &payload).await? {
        return Err(LedgerError::Replayed);
    }
    guard.synchronize(ledger).await?;
    ensure_hot_balance(&mut guard, ledger, user_id).await?;
    let available = ledger.balance(user_id).await?.as_micros().max(0);
    let applied = amount.as_micros().min(available);
    if applied == 0 {
        return Ok((Money::ZERO, None));
    }
    let applied = Money::from_micros(applied);
    let mut tx = guard.connection()?.begin().await?;
    pg::record_credit_in_tx(
        &mut tx,
        user_id,
        Money::from_micros(applied.as_micros().saturating_neg()),
        event_type,
        actor,
        payload,
    )
    .await?;
    let id = crate::transfers::enqueue(
        &mut tx,
        user_id,
        Money::from_micros(-applied.as_micros()),
        crate::Pool::Wallet,
    )
    .await?;
    tx.commit().await?;
    let receipt =
        crate::transfers::finish(&mut guard, ledger, user_id, id, crate::Pool::Wallet).await;
    Ok((applied, Some(receipt)))
}

/// Refund status, bill/event updates and recovery intent are one PG commit.
pub async fn refund(
    db: &PgPool,
    ledger: &BalanceLedger,
    request_id: Uuid,
    reason: &str,
    actor: &str,
) -> Result<Option<(pg::AdminRefund, crate::transfers::Receipt)>, LedgerError> {
    let mut history = okapi_store::history::read(db).await?;
    let user_id = sqlx::query_scalar!(
        r#"SELECT user_id AS "user_id!" FROM billing_financial_records WHERE request_id=$1 ORDER BY created_at DESC LIMIT 1"#,
        request_id
    )
    .fetch_optional(&mut *history)
    .await?;
    history.commit().await?;
    let Some(user_id) = user_id else {
        return Ok(None);
    };
    let mut guard = UserGuard::acquire(db, user_id).await?;
    guard.synchronize(ledger).await?;
    ensure_hot_balance(&mut guard, ledger, user_id).await?;
    let mut tx = guard.connection()?.begin().await?;
    let result = pg::admin_refund_in_tx(&mut tx, request_id, reason, actor).await?;
    let Some(refund) = result else {
        tx.commit().await?;
        return Ok(None);
    };
    let id = crate::transfers::enqueue(&mut tx, user_id, refund.credit, refund.pool).await?;
    tx.commit().await?;
    let receipt = crate::transfers::finish(&mut guard, ledger, user_id, id, refund.pool).await;
    Ok(Some((refund, receipt)))
}

/// Migration imports one balance per user/source actor. Check its marker under
/// the same user lock, including PG-only offline imports.
pub async fn import_credit(
    db: &PgPool,
    ledger: Option<&BalanceLedger>,
    user_id: i64,
    amount: Money,
    actor: &str,
    payload: Value,
) -> Result<(), LedgerError> {
    // 导入只加钱：负额会绕过 debit 的「钳到可用额」，和 credit 同样拒掉
    if amount.as_micros() < 0 {
        return Err(LedgerError::InvalidAmount);
    }
    let mut guard = UserGuard::acquire(db, user_id).await?;
    if let Some(ledger) = ledger {
        guard.synchronize(ledger).await?;
    }
    let mut tx = guard.connection()?.begin().await?;
    okapi_store::history::read_lock(&mut tx).await?;
    let already = sqlx::query_scalar!(
        r#"SELECT EXISTS(SELECT 1 FROM billing_actor_totals WHERE user_id=$1 AND actor=$2) AS "exists!""#,
        user_id,
        actor
    )
    .fetch_one(&mut *tx)
    .await?;
    if already {
        tx.commit().await?;
        return Ok(());
    }
    pg::record_credit_in_tx(&mut tx, user_id, amount, "adjust", actor, payload).await?;
    let id = if ledger.is_some() {
        Some(crate::transfers::enqueue(&mut tx, user_id, amount, crate::Pool::Wallet).await?)
    } else {
        None
    };
    tx.commit().await?;
    if let (Some(ledger), Some(id)) = (ledger, id) {
        crate::transfers::finish(&mut guard, ledger, user_id, id, crate::Pool::Wallet).await;
    }
    Ok(())
}

/// Recheck expiry after acquiring the guard: another worker may have drained the
/// balance or an administrator may have extended its validity while we waited.
pub async fn expire(
    db: &PgPool,
    ledger: &BalanceLedger,
    user_id: i64,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<Money, LedgerError> {
    let mut guard = UserGuard::acquire(db, user_id).await?;
    guard.synchronize(ledger).await?;
    ensure_hot_balance(&mut guard, ledger, user_id).await?;
    let mut tx = guard.connection()?.begin().await?;
    let due = sqlx::query_scalar!(
        "SELECT id FROM users WHERE id=$1 AND balance_expires_at < $2 AND deleted_at IS NULL FOR UPDATE",
        user_id,
        now
    )
    .fetch_optional(&mut *tx)
    .await?;
    if due.is_none() {
        return Ok(Money::ZERO);
    }
    // Available funds only: in-flight charges/holds remain backed by the ledger.
    let drained = Money::from_micros(ledger.balance(user_id).await?.as_micros().max(0));
    if !drained.is_zero() {
        pg::record_credit_in_tx(
            &mut tx,
            user_id,
            Money::from_micros(drained.as_micros().saturating_neg()),
            "expire",
            "system:worker",
            serde_json::json!({"reason": "balance_expired"}),
        )
        .await?;
    }
    sqlx::query!(
        "UPDATE users SET balance_expires_at = NULL, updated_at = now() WHERE id = $1",
        user_id
    )
    .execute(&mut *tx)
    .await?;
    let transfer = if drained.is_zero() {
        None
    } else {
        Some(
            crate::transfers::enqueue(
                &mut tx,
                user_id,
                Money::from_micros(-drained.as_micros()),
                crate::Pool::Wallet,
            )
            .await?,
        )
    };
    tx.commit().await?;
    if let Some(id) = transfer {
        crate::transfers::finish(&mut guard, ledger, user_id, id, crate::Pool::Wallet).await;
    }
    Ok(drained)
}
