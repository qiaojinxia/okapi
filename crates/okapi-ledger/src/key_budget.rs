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

/// PG 侧还剩多少：限额 − 已结算 − 持久冻结。限额 key 的唯一判定口径——调用方再减在途预扣。
fn budget_left(
    key_id: i64,
    limit: Option<i64>,
    spent: i64,
    held: i64,
) -> Result<Money, LedgerError> {
    if spent < 0 || held < 0 {
        return Err(LedgerError::AdmissionStateInvalid);
    }
    // 所有写入口都让 quota_mode = 1 与 quota_micro 非空同生同灭；到这里是空的说明行被改坏了。
    // 当成限额 0 会让这把 key 静默地永远 429，运维看不出原因——按状态非法拒绝并留错误日志。
    let Some(limit) = limit else {
        tracing::error!(key_id, "api_keys.quota_mode = 1 but quota_micro is NULL");
        return Err(LedgerError::AdmissionStateInvalid);
    };
    let left = i128::from(limit) - i128::from(spent) - i128::from(held);
    if spent >= limit || left < 0 {
        return Err(LedgerError::KeyQuotaExceeded);
    }
    i64::try_from(left)
        .map(Money::from_micros)
        .map_err(|_| LedgerError::AdmissionStateInvalid)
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
    if amount.as_micros() < 0 {
        return Err(LedgerError::AdmissionStateInvalid);
    }
    let left = budget_left(key_id, limit, spent, held)?;
    let reserved = ledger.reserved_for_key(user_id, key_id).await?;
    let wanted = i128::from(amount.as_micros()) + i128::from(reserved.as_micros());
    if wanted > i128::from(left.as_micros()) {
        return Err(LedgerError::KeyQuotaExceeded);
    }
    Ok(())
}

/// 零 PG 准入快路径租约最长有效期（秒）：到期自动回慢路径核对 PG 恢复队列与余额有效期。
const ADMISSION_FAST_PATH_TTL_SECS: i64 = 60;

impl BalanceLedger {
    /// All admissions share the settlement/expiry fence and a fail-closed zero-PG
    /// Redis fast path, open while the per-user `clean:{uid}` lease is valid (dropped
    /// before every balance/expiry/subscription/hold mutation). Limited keys also need
    /// room in their `kb:{uid}` budget lease; anything short of that is decided here,
    /// from fresh PG figures under `UserGuard`.
    pub async fn reserve_for_key(
        &self,
        pg: &PgPool,
        limited: bool,
        request: ReserveRequest,
        now: DateTime<Utc>,
    ) -> Result<ReserveOutcome, LedgerError> {
        if let Some(outcome) = self.try_reserve_fast(limited, request, now).await? {
            return Ok(outcome);
        }
        let mut guard = UserGuard::acquire(pg, request.user_id).await?;
        let balance_expires_at = guard.synchronize_for_admission(self).await?;
        let mut key_budget = None;
        if limited {
            let (mode, limit, spent, held) = fetch_key_budget_row(
                guard.connection()?,
                request.user_id,
                request.api_key_id,
                None,
            )
            .await?
            .ok_or(LedgerError::InvalidReservation)?;
            // 限额刚被取消（身份缓存还没跟上）就按不限额放行
            if mode == 1 {
                key_budget = Some(budget_left(request.api_key_id, limit, spent, held)?);
            }
        }
        let now_unix = now.timestamp();
        let max_until = now_unix.saturating_add(ADMISSION_FAST_PATH_TTL_SECS);
        let lease_until = match balance_expires_at {
            Some(exp) => {
                let exp_unix = exp.timestamp();
                (exp_unix > now_unix).then_some(exp_unix.min(max_until))
            }
            None => Some(max_until),
        };
        // 持锁到 Redis 预扣完成：结算、冻结、改限额都在同一把锁后面，写下的租约不会漏掉它们。
        self.reserve_verified(request, now, lease_until, key_budget)
            .await
    }

    /// 改了 key 的限额之后调用（先提交、后作废）：先等锁，读到旧限额的慢路径都已写完租约，
    /// 再一次删掉；之后的请求只会读到新限额。等不到锁也要删，最坏是旧租约多活不到 60 秒。
    pub async fn revoke_admission_leases(
        &self,
        pg: &PgPool,
        user_id: i64,
    ) -> Result<(), LedgerError> {
        let guard = UserGuard::acquire(pg, user_id).await;
        self.invalidate_admission_fast_path(user_id).await?;
        guard.map(drop)
    }
}
