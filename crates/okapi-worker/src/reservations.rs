//! 悬置预扣清理：超时未结算的 Redis 预扣按 deadline 释放并记事件。

use okapi_ledger::{BalanceLedger, Reservation};
use sqlx::{Connection, PgPool};

const USER_BATCH_LIMIT: i64 = 1000;

/// 已清理的悬置预扣。
#[derive(Debug)]
pub struct SweptReservation {
    pub user_id: i64,
    pub request_id: uuid::Uuid,
    /// refund 路径 = 释放金额；commit 补偿路径 = 补扣后的净释放（reserved − actual）。
    pub released_micro: i64,
    /// "refund" | "commit_replayed"。
    pub action: &'static str,
}

/// 悬置预扣清理（docs/database.md §5）：deadline 已过的在途预扣，
/// **按 billing_records 终态决定补偿方向**。
///
/// - 终态 committed（PG 结算成功、Redis commit 丢失）→ 重放 commit 补扣实际金额；
/// - 终态 refunded/failed 或无记录（请求死亡）→ 全额 refund。
///
/// 场景：gateway 崩溃/断电/Redis 抖动导致 reserve 后未终结。幂等。
pub async fn sweep_expired_reservations(
    pg: &PgPool,
    ledger: &BalanceLedger,
    now: chrono::DateTime<chrono::Utc>,
) -> anyhow::Result<Vec<SweptReservation>> {
    okapi_ledger::sync::recover_pending(pg, ledger, 100).await?;
    okapi_ledger::transfers::recover_pending(pg, ledger, 100).await?;
    let now_ms = now.timestamp_millis();
    let mut swept = Vec::new();
    let mut cursor = 0i64;
    loop {
        let user_ids =
            okapi_store::reservations::list_active_user_ids_after(pg, cursor, USER_BATCH_LIMIT)
                .await?;
        if user_ids.is_empty() {
            break;
        }
        // 一页用户的预扣一次往返读完：此前逐用户 HGETALL，每分钟要扫全部用户就是用户数那么多次往返。
        // 读到处理之间预扣可能已被正常结算，但下面的 commit / refund 本就幂等（`closed=false` 即跳过）；
        // 预扣的 deadline 创建后不会被延长，读到的过期判断不会变成误判。
        let held = ledger.list_reservations_many(&user_ids).await?;
        for (user_id, reservations) in user_ids.into_iter().zip(held) {
            cursor = user_id;
            // 单个用户的锁超时、坏回执或 Redis 抖动只跳过这个用户：此前一处 `?` 就中止整轮，
            // 下一轮又从头卡在同一个用户上，id 更大的用户的过期预扣永远收不回来。
            match reservations {
                Ok(reservations) => {
                    if let Err(error) = sweep_user_reservations(
                        pg,
                        ledger,
                        user_id,
                        reservations,
                        now_ms,
                        &mut swept,
                    )
                    .await
                    {
                        tracing::error!(user_id, %error, "expired reservations of this user deferred");
                    }
                }
                Err(error) => {
                    tracing::error!(user_id, %error, "expired reservations of this user deferred");
                }
            }
        }
    }
    Ok(swept)
}

async fn sweep_user_reservations(
    pg: &PgPool,
    ledger: &BalanceLedger,
    user_id: i64,
    reservations: Vec<Reservation>,
    now_ms: i64,
    swept: &mut Vec<SweptReservation>,
) -> anyhow::Result<()> {
    if !reservations.iter().any(|r| r.deadline_ms < now_ms) {
        return Ok(());
    }
    let mut guard = okapi_ledger::holds::UserGuard::acquire(pg, user_id).await?;
    if let Err(error) = guard.synchronize(ledger).await {
        tracing::error!(user_id, %error, "skip expiry while durable settlement is pending");
        return Ok(());
    }
    for reservation in reservations {
        if reservation.deadline_ms >= now_ms {
            continue;
        }
        if let Some(record) =
            settle_expired_reservation(&mut guard, ledger, user_id, &reservation).await?
        {
            swept.push(record);
        }
    }
    Ok(())
}

async fn settle_expired_reservation(
    guard: &mut okapi_ledger::holds::UserGuard,
    ledger: &BalanceLedger,
    user_id: i64,
    reservation: &Reservation,
) -> anyhow::Result<Option<SweptReservation>> {
    // Serialize an image result/ledger commit with expiry. Otherwise the result
    // transaction could commit immediately after this sweep had refunded its hold.
    let mut tx = guard.connection()?.begin().await?;
    okapi_store::image_tasks::lock_for_balance_in_tx(&mut tx, reservation.request_id).await?;
    okapi_store::history::read_lock(&mut tx).await?;
    let terminal =
        okapi_store::reservations::latest_financial_record_in_tx(&mut tx, reservation.request_id)
            .await?;

    if let Some(rec) = &terminal
        && rec.status == 20
    {
        // PG 已结算：重放 Redis commit（补扣 actual，多退少补）；
        // commit 事件已在结算事务中写过，此处不重复记账。
        let outcome = ledger
            .commit(
                user_id,
                reservation.api_key_id,
                reservation.request_id,
                okapi_domain::Money::from_micros(rec.amount_micro),
            )
            .await?;
        if let okapi_ledger::CommitOutcome::Committed { refund_delta, .. } = outcome {
            return Ok(Some(SweptReservation {
                user_id,
                request_id: reservation.request_id,
                released_micro: refund_delta.as_micros(),
                action: "commit_replayed",
            }));
        }
        return Ok(None);
    }

    // 若该请求仍在 settlement_retry 重试队列或隔离区中等待补账，绝不能提前退回 Redis 预扣，
    // 否则在最长 5 分钟退避窗口内用户可重复消费并透支余额；查询失败时同样 fail-closed 跳过。
    match okapi_engine::settlement_retry::is_retained_in_redis(
        ledger.client(),
        reservation.request_id,
    )
    .await
    {
        Ok(true) => {
            tracing::info!(
                user_id,
                request_id = %reservation.request_id,
                "skip expired reservation refund: entry still retained in settlement retry journal or quarantine"
            );
            return Ok(None);
        }
        Err(error) => {
            tracing::warn!(
                user_id,
                request_id = %reservation.request_id,
                %error,
                "skip expired reservation refund: unable to inspect settlement retry journal"
            );
            return Ok(None);
        }
        Ok(false) => {}
    }

    let refund = ledger
        .refund(user_id, reservation.api_key_id, reservation.request_id)
        .await?;
    if !refund.closed {
        return Ok(None); // 竞争：已被正常终结
    }
    let event_payload = serde_json::json!({
        "reason": "reservation_expired",
        "released_micro": refund.released.as_micros(),
    });
    okapi_store::reservations::record_expired_reservation_refund_in_tx(
        &mut tx,
        user_id,
        reservation.request_id,
        &event_payload,
        refund.pool.as_i16(),
    )
    .await?;
    tx.commit().await?;
    Ok(Some(SweptReservation {
        user_id,
        request_id: reservation.request_id,
        released_micro: refund.released.as_micros(),
        action: "refund",
    }))
}
