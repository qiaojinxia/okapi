use super::support::{Bed, TestResult};
use fred::interfaces::HashesInterface;
use okapi_domain::Money;
use okapi_ledger::{LedgerError, ReserveOutcome, holds};
use uuid::Uuid;

async fn cap(bed: &Bed, amount: Option<i64>) -> TestResult {
    sqlx::query("UPDATE api_keys SET quota_mode=$2,quota_micro=$3 WHERE id=$1")
        .bind(bed.kid)
        .bind(i16::from(amount.is_some()))
        .bind(amount)
        .execute(&bed.pg)
        .await?;
    // 管理面 / 门户改限额后都会这样作废租约
    bed.ledger.revoke_admission_leases(&bed.pg, bed.uid).await?;
    Ok(())
}

/// quota_mode = 1 而 quota_micro 为空是被改坏的行：不能当成「限额 0」静默地永远 429，
/// 要按状态非法拒绝（并留错误日志），而且什么都不预扣。
#[tokio::test]
async fn a_limited_key_without_a_limit_is_a_broken_row_not_a_zero_limit() -> TestResult {
    let bed = Bed::new().await?;
    sqlx::query("UPDATE api_keys SET quota_mode=1,quota_micro=NULL WHERE id=$1")
        .bind(bed.kid)
        .execute(&bed.pg)
        .await?;
    assert!(matches!(
        bed.ledger
            .reserve_for_key(&bed.pg, true, bed.regular(Uuid::new_v4()), bed.now)
            .await,
        Err(LedgerError::AdmissionStateInvalid)
    ));
    assert!(bed.ledger.list_reservations(bed.uid).await?.is_empty());
    assert_eq!(bed.wallet().await?, 10_000);
    Ok(())
}

#[tokio::test]
async fn concurrent_requests_cannot_reserve_the_same_key_budget() -> TestResult {
    let bed = Bed::new().await?;
    cap(&bed, Some(1_500)).await?;
    let a = bed.regular(Uuid::new_v4());
    let b = bed.regular(Uuid::new_v4());
    let (ra, rb) = tokio::join!(
        bed.ledger.reserve_for_key(&bed.pg, true, a, bed.now),
        bed.ledger.reserve_for_key(&bed.pg, true, b, bed.now)
    );
    let winner = match (ra, rb) {
        (Ok(ReserveOutcome::Reserved { .. }), Err(LedgerError::KeyQuotaExceeded)) => a,
        (Err(LedgerError::KeyQuotaExceeded), Ok(ReserveOutcome::Reserved { .. })) => b,
        other => panic!("expected exactly one admission: {other:?}"),
    };
    assert_eq!(bed.wallet().await?, 9_000);
    bed.ledger
        .refund(bed.uid, bed.kid, winner.request_id)
        .await?;
    assert!(matches!(
        bed.ledger
            .reserve_for_key(&bed.pg, true, bed.regular(Uuid::new_v4()), bed.now)
            .await?,
        ReserveOutcome::Reserved { .. }
    ));
    Ok(())
}

#[tokio::test]
async fn ordinary_and_durable_work_share_the_same_key_budget_in_both_directions() -> TestResult {
    let bed = Bed::new().await?;
    cap(&bed, Some(2_000)).await?;
    let regular = bed.regular(Uuid::new_v4());
    bed.ledger
        .reserve_for_key(&bed.pg, true, regular, bed.now)
        .await?;
    let id = Uuid::new_v4();
    assert!(matches!(
        holds::reserve(&bed.pg, &bed.ledger, bed.request(id, 1_500), bed.now).await,
        Err(LedgerError::KeyQuotaExceeded)
    ));
    bed.ledger
        .refund(bed.uid, bed.kid, regular.request_id)
        .await?;
    bed.reserve(id).await?;
    assert!(matches!(
        bed.ledger
            .reserve_for_key(&bed.pg, true, bed.regular(Uuid::new_v4()), bed.now)
            .await,
        Err(LedgerError::KeyQuotaExceeded)
    ));
    // Existing durable admissions remain replayable even when their cap is reduced.
    cap(&bed, Some(1_000)).await?;
    assert!(matches!(
        holds::reserve(&bed.pg, &bed.ledger, bed.request(id, 1_500), bed.now).await?,
        holds::Admission::Held { replayed: true, .. }
    ));
    holds::settle(&bed.pg, &bed.ledger, bed.bill(id, 1_000)?, bed.now).await?;
    assert!(matches!(
        bed.ledger
            .reserve_for_key(&bed.pg, true, bed.regular(Uuid::new_v4()), bed.now)
            .await,
        Err(LedgerError::KeyQuotaExceeded)
    ));
    Ok(())
}

#[tokio::test]
async fn fresh_spending_and_limit_changes_are_used_and_other_keys_stay_independent() -> TestResult {
    let bed = Bed::new().await?;
    cap(&bed, Some(1_500)).await?;
    let request = bed.regular(Uuid::new_v4());
    bed.ledger
        .reserve_for_key(&bed.pg, true, request, bed.now)
        .await?;
    let mut bill = bed.bill(request.request_id, 600)?;
    bill.event_type = "commit";
    bill.delta_micro = -600;
    okapi_ledger::sync::record(&bed.pg, &bed.ledger, bill).await?;
    assert!(bed.ledger.list_reservations(bed.uid).await?.is_empty());
    assert!(matches!(
        bed.ledger
            .reserve_for_key(&bed.pg, true, bed.regular(Uuid::new_v4()), bed.now)
            .await,
        Err(LedgerError::KeyQuotaExceeded)
    ));
    // A sibling key is not charged for this key's spending or reservations.
    let other = okapi_store::provision::create_api_key(
        &bed.pg,
        bed.uid,
        &Uuid::new_v4().simple().to_string().repeat(2),
        "sk-other",
    )
    .await?;
    let mut sibling = bed.regular(Uuid::new_v4());
    sibling.api_key_id = other;
    bed.ledger
        .reserve_for_key(&bed.pg, false, sibling, bed.now)
        .await?;
    cap(&bed, Some(1_600)).await?;
    let mut exact = bed.regular(Uuid::new_v4());
    exact.est = Money::from_micros(1_000);
    assert!(matches!(
        bed.ledger
            .reserve_for_key(&bed.pg, true, exact, bed.now)
            .await?,
        ReserveOutcome::Reserved { .. }
    ));
    cap(&bed, None).await?;
    // A stale 'limited' hint only adds a fresh PG read; clearing is immediately effective.
    assert!(matches!(
        bed.ledger
            .reserve_for_key(&bed.pg, true, bed.regular(Uuid::new_v4()), bed.now)
            .await?,
        ReserveOutcome::Reserved { .. }
    ));
    Ok(())
}

#[tokio::test]
async fn unlimited_admission_uses_zero_pg_fast_path_until_expiry_or_invalidation() -> TestResult {
    let bed = Bed::new().await?;
    let expiry = bed.now + chrono::Duration::seconds(20);
    sqlx::query("UPDATE users SET balance_expires_at=$2 WHERE id=$1")
        .bind(bed.uid)
        .bind(expiry)
        .execute(&bed.pg)
        .await?;

    // Cold user hits slow path, synchronizes PG, and stamps clean:{uid} bounded by balance_expires_at.
    assert!(matches!(
        bed.ledger
            .reserve_for_key(&bed.pg, false, bed.regular(Uuid::new_v4()), bed.now)
            .await?,
        ReserveOutcome::Reserved { .. }
    ));

    // Hold UserGuard in PG: a warm unlimited admission must complete purely in Redis without touching PG.
    let guard = holds::UserGuard::acquire(&bed.pg, bed.uid).await?;
    let fast = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        bed.ledger.reserve_for_key(
            &bed.pg,
            false,
            bed.regular(Uuid::new_v4()),
            bed.now + chrono::Duration::seconds(10),
        ),
    )
    .await
    .expect("warm fast path must not block on PG UserGuard")?;
    assert!(matches!(fast, ReserveOutcome::Reserved { .. }));

    // Once `now` reaches `balance_expires_at`, the fast path fails closed back to SLOW_PATH.
    assert!(
        bed.ledger
            .try_reserve_fast(false, bed.regular(Uuid::new_v4()), expiry)
            .await?
            .is_none(),
        "must fall back to slow path at balance_expires_at"
    );

    // Explicit invalidation (as performed before expire/debit/credit/subscriptions) drops the lease.
    bed.ledger.invalidate_admission_fast_path(bed.uid).await?;
    assert!(
        bed.ledger
            .try_reserve_fast(
                false,
                bed.regular(Uuid::new_v4()),
                bed.now + chrono::Duration::seconds(11),
            )
            .await?
            .is_none(),
        "invalidated lease must fall back to slow path"
    );
    drop(guard);
    Ok(())
}

/// 限额 key 的租约：`kb:{uid}` 里这把 key 还剩多少；没有租约为 None。
async fn lease(bed: &Bed) -> TestResult<Option<i64>> {
    let raw: Option<String> = bed
        .redis
        .hget(format!("kb:{{{}}}", bed.uid), bed.kid.to_string())
        .await?;
    raw.map(|v| Ok(v.split('|').next().unwrap_or_default().parse()?))
        .transpose()
}

async fn fast(bed: &Bed, est: i64) -> TestResult<Option<Uuid>> {
    let mut request = bed.regular(Uuid::new_v4());
    request.est = Money::from_micros(est);
    let id = request.request_id;
    Ok(
        match bed.ledger.try_reserve_fast(true, request, bed.now).await? {
            Some(ReserveOutcome::Reserved { .. }) => Some(id),
            None => None,
            other => panic!("unexpected fast-path answer: {other:?}"),
        },
    )
}

async fn slow(bed: &Bed, est: i64) -> Result<Uuid, LedgerError> {
    let mut request = bed.regular(Uuid::new_v4());
    request.est = Money::from_micros(est);
    let id = request.request_id;
    match bed
        .ledger
        .reserve_for_key(&bed.pg, true, request, bed.now)
        .await?
    {
        ReserveOutcome::Reserved { .. } => Ok(id),
        other => panic!("unexpected admission: {other:?}"),
    }
}

async fn settle(bed: &Bed, id: Uuid, actual: i64) -> TestResult {
    let mut bill = bed.bill(id, actual)?;
    bill.event_type = "commit";
    bill.delta_micro = -actual;
    okapi_ledger::sync::record(&bed.pg, &bed.ledger, bill).await?;
    Ok(())
}

/// PG 现值减在途 = 真实剩余；租约任何时候都不能比它多，否则就会放过超额请求。
async fn true_remaining(bed: &Bed) -> TestResult<i64> {
    let (limit, used, held): (i64, i64, i64) = sqlx::query_as(
        "SELECT quota_micro, used_micro,
                COALESCE((SELECT SUM(maximum_micro)::bigint FROM balance_holds
                          WHERE api_key_id = $1 AND state IN ('pending','held')), 0)
           FROM api_keys WHERE id = $1",
    )
    .bind(bed.kid)
    .fetch_one(&bed.pg)
    .await?;
    let reserved = bed.ledger.reserved_for_key(bed.uid, bed.kid).await?;
    Ok(limit - used - held - reserved.as_micros())
}

/// 热的限额 key 不碰 PG：别人占着用户锁时照样放行；预估、结算、退款都如实记进租约；
/// 装不下时退回慢路径，由 PG 判拒绝。
#[tokio::test]
async fn a_warm_limited_key_is_admitted_from_its_lease_and_never_past_its_limit() -> TestResult {
    let bed = Bed::new().await?;
    cap(&bed, Some(5_000)).await?;
    assert_eq!(fast(&bed, 1_000).await?, None, "no lease yet");
    let first = slow(&bed, 1_000).await?;
    assert_eq!(lease(&bed).await?, Some(4_000));

    let guard = holds::UserGuard::acquire(&bed.pg, bed.uid).await?;
    let warm = tokio::time::timeout(std::time::Duration::from_secs(2), slow(&bed, 1_500))
        .await
        .expect("a warm limited key must not wait for the PG user lock")?;
    assert_eq!(lease(&bed).await?, Some(2_500));
    drop(guard);

    settle(&bed, first, 1_700).await?;
    assert_eq!(
        lease(&bed).await?,
        Some(1_800),
        "actual spend beyond the estimate counts"
    );
    bed.ledger.refund(bed.uid, bed.kid, warm).await?;
    assert_eq!(lease(&bed).await?, Some(3_300));
    assert_eq!(true_remaining(&bed).await?, 3_300);

    assert!(
        fast(&bed, 3_300).await?.is_some(),
        "exactly the remainder fits"
    );
    assert_eq!(lease(&bed).await?, Some(0));
    assert_eq!(fast(&bed, 0).await?, None, "a used-up lease admits nothing");
    assert!(matches!(
        slow(&bed, 1).await,
        Err(LedgerError::KeyQuotaExceeded)
    ));
    Ok(())
}

/// 持久冻结、改限额、账已落库但预扣早被清掉的结算：三种情况租约都必须作废，不能留着旧数放行。
#[tokio::test]
async fn holds_limit_cuts_and_swept_settlements_all_revoke_the_lease() -> TestResult {
    let bed = Bed::new().await?;
    cap(&bed, Some(6_000)).await?;
    slow(&bed, 1_000).await?;
    bed.reserve(Uuid::new_v4()).await?;
    assert_eq!(lease(&bed).await?, None, "a durable hold takes budget");
    let swept = slow(&bed, 1_000).await?;
    assert_eq!(lease(&bed).await?, Some(true_remaining(&bed).await?));

    bed.ledger.refund(bed.uid, bed.kid, swept).await?;
    settle(&bed, swept, 900).await?;
    assert_eq!(
        lease(&bed).await?,
        None,
        "spend without a receipt cannot be tracked"
    );

    slow(&bed, 100).await?;
    cap(&bed, Some(1_000)).await?;
    assert_eq!(lease(&bed).await?, None);
    assert!(matches!(
        slow(&bed, 100).await,
        Err(LedgerError::KeyQuotaExceeded)
    ));
    Ok(())
}

/// 并发：八路混着预扣、结算（有超预估的）、退款，成功的预扣与已花合计从不超过限额，
/// 租约也从不比 PG 现值多。
#[tokio::test]
async fn concurrent_lease_admissions_settlements_and_refunds_never_exceed_the_limit() -> TestResult
{
    let bed = std::sync::Arc::new(Bed::with_pool(8).await?);
    cap(&bed, Some(4_000)).await?;
    let mut tasks = tokio::task::JoinSet::new();
    for worker in 0..8_i64 {
        let bed = bed.clone();
        tasks.spawn(async move {
            let mut admitted = 0;
            for round in 0..12_i64 {
                let id = match slow(&bed, 100).await {
                    Ok(id) => id,
                    Err(LedgerError::KeyQuotaExceeded) => continue,
                    Err(error) => panic!("admission failed: {error}"),
                };
                admitted += 1;
                match (worker + round) % 3 {
                    0 => {
                        bed.ledger
                            .refund(bed.uid, bed.kid, id)
                            .await
                            .expect("refund");
                    }
                    // 实际花费从不高于预估，合计就必须守在限额内
                    1 => settle(&bed, id, 60).await.expect("settle"),
                    _ => settle(&bed, id, 100).await.expect("settle"),
                }
            }
            admitted
        });
    }
    let mut admitted = 0;
    while let Some(done) = tasks.join_next().await {
        admitted += done?;
    }
    assert!(
        admitted > 40,
        "the limit must actually be reached: {admitted}"
    );
    let left = true_remaining(&bed).await?;
    assert!(left >= 0, "overspent by {}", -left);
    if let Some(leased) = lease(&bed).await? {
        assert!(leased <= left, "lease {leased} promises more than {left}");
    }
    Ok(())
}
