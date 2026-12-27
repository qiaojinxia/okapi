//! Lifetime key budget: settled spend + ordinary reservations + durable holds.
//! The same user guard fences admission, PG-first settlement and durable jobs.
use crate::{BalanceLedger, LedgerError, ReserveOutcome, ReserveRequest, holds::UserGuard};
use chrono::{DateTime, Utc};
use okapi_domain::Money;
use sqlx::PgPool;
use uuid::Uuid;

async fn fetch_key_budget_row(
    conn: &mut sqlx::PgConnection,
    user_id: i64,
    key_id: i64,
    exclude_hold: Option<Uuid>,
) -> Result<Option<(i16, Option<i64>, i64, i64)>, LedgerError> {
    let row = sqlx::query_as(
        "SELECT quota_mode,
                quota_micro,
                used_micro,
                CASE WHEN quota_mode = 1 THEN
                    COALESCE((SELECT SUM(maximum_micro)::bigint FROM balance_holds
                              WHERE api_key_id = $1 AND state IN ('pending', 'held')
                                AND ($3::uuid IS NULL OR id <> $3)), 0)
                ELSE 0::bigint END
           FROM api_keys
          WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL",
    )
    .bind(key_id)
    .bind(user_id)
    .bind(exclude_hold)
    .fetch_optional(conn)
    .await?;
    Ok(row)
}

fn validate_key_budget(
    key_id: i64,
    limit: Option<i64>,
    spent: i64,
    held: i64,
    amount: Money,
    reserved: Money,
) -> Result<(), LedgerError> {
    if amount.as_micros() < 0 || spent < 0 {
        return Err(LedgerError::AdmissionStateInvalid);
    }
    let total = i128::from(spent)
        + i128::from(held)
        + i128::from(amount.as_micros())
        + i128::from(reserved.as_micros());
    // 所有写入口都让 quota_mode = 1 与 quota_micro 非空同生同灭；到这里是空的说明行被改坏了。
    // 当成限额 0 会让这把 key 静默地永远 429，运维看不出原因——按状态非法拒绝并留错误日志。
    let Some(limit) = limit else {
        tracing::error!(key_id, "api_keys.quota_mode = 1 but quota_micro is NULL");
        return Err(LedgerError::AdmissionStateInvalid);
    };
    if spent >= limit || total > i128::from(limit) {
        return Err(LedgerError::KeyQuotaExceeded);
    }
    Ok(())
}

pub(crate) async fn check(
    guard: &mut UserGuard,
    ledger: &BalanceLedger,
    user_id: i64,
    key_id: i64,
    amount: Money,
    exclude_hold: Option<Uuid>,
) -> Result<(), LedgerError> {
    let (mode, limit, spent, held) =
        fetch_key_budget_row(guard.connection()?, user_id, key_id, exclude_hold)
            .await?
            .ok_or(LedgerError::InvalidReservation)?;
    if mode != 1 {
        return Ok(());
    }
    if amount.as_micros() < 0 || spent < 0 {
        return Err(LedgerError::AdmissionStateInvalid);
    }
    let reserved = ledger.reserved_for_key(user_id, key_id).await?;
    validate_key_budget(key_id, limit, spent, held, amount, reserved)
}

async fn check_limited_parallel(
    guard: &mut UserGuard,
    ledger: &BalanceLedger,
    user_id: i64,
    key_id: i64,
    amount: Money,
) -> Result<(), LedgerError> {
    // 已知为限额 key（`limited = true`）时并发重叠 PG 额度查询与 Redis 在途汇总，省去一次串行往返；
    // 若 DB 侧已取消限额（`mode != 1`），提前返回 Ok，不影响语义。
    let conn = guard.connection()?;
    let (row_res, reserved_res) = tokio::join!(
        fetch_key_budget_row(conn, user_id, key_id, None),
        ledger.reserved_for_key(user_id, key_id)
    );
    let (mode, limit, spent, held) = row_res?.ok_or(LedgerError::InvalidReservation)?;
    if mode != 1 {
        return Ok(());
    }
    if amount.as_micros() < 0 || spent < 0 {
        return Err(LedgerError::AdmissionStateInvalid);
    }
    validate_key_budget(key_id, limit, spent, held, amount, reserved_res?)
}

/// 零 PG 准入快路径租约最长有效期（秒）：到期自动回慢路径核对 PG 恢复队列与余额有效期。
const ADMISSION_FAST_PATH_TTL_SECS: i64 = 60;

impl BalanceLedger {
    /// All admissions share the settlement/expiry fence. Unlimited keys take a
    /// fail-closed zero-PG Redis fast path while their per-user `clean:{uid}` lease
    /// is valid (invalidated before every balance/expiry/subscription mutation);
    /// limited keys always check fresh PG key budget under `UserGuard`.
    pub async fn reserve_for_key(
        &self,
        pg: &PgPool,
        limited: bool,
        request: ReserveRequest,
        now: DateTime<Utc>,
    ) -> Result<ReserveOutcome, LedgerError> {
        if !limited && let Some(outcome) = self.try_reserve_fast(request, now).await? {
            return Ok(outcome);
        }
        let mut guard = UserGuard::acquire(pg, request.user_id).await?;
        let balance_expires_at = guard.synchronize_for_admission(self).await?;
        if limited {
            check_limited_parallel(
                &mut guard,
                self,
                request.user_id,
                request.api_key_id,
                request.est,
            )
            .await?;
            // Keep the guard through Redis admission so concurrent calls cannot both
            // spend the same remaining key budget. Refunds only make this conservative.
            return self.reserve(request, now).await;
        }
        let now_unix = now.timestamp();
        let max_until = now_unix.saturating_add(ADMISSION_FAST_PATH_TTL_SECS);
        let clean_until = match balance_expires_at {
            Some(exp) => {
                let exp_unix = exp.timestamp();
                (exp_unix > now_unix).then_some(exp_unix.min(max_until))
            }
            None => Some(max_until),
        };
        self.reserve_and_stamp_clean(request, now, clean_until)
            .await
    }
}
