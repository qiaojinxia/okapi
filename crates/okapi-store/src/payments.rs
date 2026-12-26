//! Payment-source validation and claiming within the caller's financial transaction.

use crate::{StoreError, admin::PaidOrder};

/// Fields extracted only after verifying the provider's signature and paid status.
pub struct PaymentProof<'a> {
    pub gateway: &'a str,
    pub merchant_id: &'a str,
    pub trade_no: &'a str,
    pub currency: &'a str,
    pub amount_minor: i64,
}

pub enum Acceptance {
    Applied(PaidOrder),
    Duplicate,
    Missing,
    Mismatch(&'static str),
    Conflict(&'static str),
    AwaitingSession,
}

/// The caller must commit the returned order together with its durable credit
/// or subscription grant. Any error must roll back the entire transaction.
#[allow(clippy::too_many_lines)]
pub async fn accept_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    order_no: &str,
    proof: &PaymentProof<'_>,
) -> Result<Acceptance, StoreError> {
    let Some(row) = sqlx::query!(
        r#"SELECT id,user_id,amount_micro,plan_id,subscription_snapshot,status,
                  gateway,currency,(pay_amount*100)::bigint AS amount_minor,
                  merchant_id,checkout_session_id,payment_contract_version,gateway_trade_no
           FROM recharge_orders WHERE order_no=$1 FOR UPDATE"#,
        order_no
    )
    .fetch_optional(&mut **tx)
    .await?
    else {
        return Ok(Acceptance::Missing);
    };
    for (matches, field) in [
        (row.gateway == proof.gateway, "gateway"),
        (
            row.currency.eq_ignore_ascii_case(proof.currency),
            "currency",
        ),
        (
            row.amount_minor == Some(proof.amount_minor) && proof.amount_minor > 0,
            "amount",
        ),
        (
            row.merchant_id.as_deref().map_or(
                row.payment_contract_version == 0 || proof.gateway == "stripe",
                |id| id == proof.merchant_id,
            ),
            "pid",
        ),
    ] {
        if !matches {
            return Ok(Acceptance::Mismatch(field));
        }
    }
    if proof.gateway == "stripe" {
        if let Some(session) = &row.checkout_session_id {
            if session != proof.trade_no {
                return Ok(Acceptance::Mismatch("session_id"));
            }
        } else if row.payment_contract_version > 0 {
            // A webhook may race the Checkout response. Do not acknowledge it
            // until the provider-created session has been durably bound.
            return Ok(Acceptance::AwaitingSession);
        }
    }
    if row.status != 0 {
        return Ok(
            if matches!(row.status, 1 | 3)
                && row.gateway_trade_no.as_deref() == Some(proof.trade_no)
            {
                Acceptance::Duplicate
            } else {
                Acceptance::Conflict("trade_no")
            },
        );
    }
    // Existing paid orders predate receipts. Do not backfill guessed merchant
    // identities or silently allow an old payment to be spent again.
    let legacy_claim = sqlx::query_scalar!(
        r#"SELECT EXISTS(SELECT 1 FROM recharge_orders
           WHERE gateway=$1 AND gateway_trade_no=$2 AND status IN (1,3) AND id<>$3
             AND (merchant_id IS NULL OR merchant_id=$4)) AS "claimed!""#,
        proof.gateway,
        proof.trade_no,
        row.id,
        proof.merchant_id
    )
    .fetch_one(&mut **tx)
    .await?;
    if legacy_claim {
        return Ok(Acceptance::Conflict("trade_no"));
    }
    let claim = sqlx::query_scalar!(
        r#"INSERT INTO payment_receipts (gateway,merchant_id,trade_no,order_id,currency,amount_minor)
           VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING order_id"#,
        proof.gateway,proof.merchant_id,proof.trade_no,row.id,proof.currency,proof.amount_minor
    ).fetch_optional(&mut **tx).await?;
    if claim.is_none() {
        return Ok(Acceptance::Conflict("trade_no"));
    }
    sqlx::query!(
        "UPDATE recharge_orders SET status=1,gateway_trade_no=$2,paid_at=now() WHERE id=$1",
        row.id,
        proof.trade_no
    )
    .execute(&mut **tx)
    .await?;
    Ok(Acceptance::Applied(PaidOrder {
        user_id: row.user_id,
        amount_micro: row.amount_micro,
        plan_id: row.plan_id,
        subscription_snapshot: row.subscription_snapshot,
    }))
}

pub async fn bind_checkout(
    pool: &sqlx::PgPool,
    order_no: &str,
    session: &str,
) -> Result<bool, StoreError> {
    Ok(sqlx::query!(
        "UPDATE recharge_orders SET checkout_session_id=$2 WHERE order_no=$1 AND gateway='stripe' AND status=0 AND checkout_session_id IS NULL AND payment_contract_version=1",
        order_no,session
    ).execute(pool).await?.rows_affected() == 1)
}

/// 外部收银台下单失败时将尚未绑定会话的待支付单标记为失败关闭（`status = 2`），
/// 避免反复重试失败持续占用用户每日 20 笔待支付配额。
pub async fn cancel_failed_order(pool: &sqlx::PgPool, order_no: &str) -> Result<(), StoreError> {
    sqlx::query(
        "UPDATE recharge_orders
         SET status = 2
         WHERE order_no = $1 AND status = 0 AND checkout_session_id IS NULL",
    )
    .bind(order_no)
    .execute(pool)
    .await?;
    Ok(())
}

#[derive(sqlx::FromRow)]
pub struct UserLedgerEventRow {
    pub event_id: i64,
    pub event_type: String,
    pub delta_micro: i64,
    pub balance_after_micro: Option<i64>,
    pub payload: Option<serde_json::Value>,
    pub actor: String,
    pub request_id: Option<uuid::Uuid>,
    pub created_at: chrono::DateTime<chrono::Utc>,
    pub pool: i16,
}

/// 门户 `/api/me/ledger`：按 keyset 倒序查询用户的非消费动账流水。
pub async fn list_user_ledger_events(
    pool: &sqlx::PgPool,
    user_id: i64,
    before: Option<i64>,
    limit: i64,
) -> Result<Vec<UserLedgerEventRow>, StoreError> {
    Ok(sqlx::query_as(
        "SELECT event_id, event_type, delta_micro, balance_after_micro, payload, actor,
                request_id, created_at, pool
         FROM billing_events
         WHERE user_id = $1
           AND event_type <> 'commit'
           AND event_type IN ('recharge', 'adjust', 'refund', 'expire',
                              'sub_grant', 'sub_reset', 'sub_expire',
                              'sub_purchase', 'checkin')
           AND delta_micro <> 0
           AND ($2::bigint IS NULL OR event_id < $2)
         ORDER BY event_id DESC LIMIT $3",
    )
    .bind(user_id)
    .bind(before)
    .bind(limit)
    .fetch_all(pool)
    .await?)
}

/// 统计用户过去 24 小时内的待支付订单数（防止无限建单刷库）。
pub async fn count_recent_pending_orders(
    pool: &sqlx::PgPool,
    user_id: i64,
) -> Result<i64, StoreError> {
    Ok(sqlx::query_scalar(
        "SELECT COUNT(*) FROM recharge_orders
         WHERE user_id = $1 AND status = 0 AND created_at > now() - interval '1 day'",
    )
    .bind(user_id)
    .fetch_one(pool)
    .await?)
}

/// 按订单号查询订单归属用户 ID。
pub async fn order_user_id(pool: &sqlx::PgPool, order_no: &str) -> Result<Option<i64>, StoreError> {
    Ok(
        sqlx::query_scalar("SELECT user_id FROM recharge_orders WHERE order_no = $1")
            .bind(order_no)
            .fetch_optional(pool)
            .await?,
    )
}

/// 门户 `/api/me/orders`：按 keyset 倒序查询用户的充值与订阅订单。
pub async fn list_user_recharge_orders(
    pool: &sqlx::PgPool,
    user_id: i64,
    before: Option<i64>,
    limit: i64,
) -> Result<Vec<serde_json::Value>, StoreError> {
    Ok(sqlx::query_scalar(
        r"SELECT to_jsonb(o) FROM (
               SELECT id, order_no, amount_micro, currency, pay_amount::text AS pay_amount,
                      gateway, status, paid_at, created_at,
                      CASE WHEN plan_id IS NULL THEN 'wallet' ELSE 'subscription' END AS kind,
                      CASE WHEN plan_id IS NOT NULL THEN subscription_snapshot->>'display_name' END AS plan_name
               FROM recharge_orders
               WHERE user_id = $1 AND ($2::bigint IS NULL OR id < $2)
               ORDER BY id DESC LIMIT $3
           ) o ORDER BY id DESC",
    )
    .bind(user_id)
    .bind(before)
    .bind(limit)
    .fetch_all(pool)
    .await?)
}
