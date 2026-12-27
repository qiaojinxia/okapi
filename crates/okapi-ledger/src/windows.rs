//! Recorded subscription identity remains stable after clock expiry until an
//! explicit roll/end replaces it. Redis admission separately checks its deadline.
use crate::{LedgerError, Pool};
use chrono::{DateTime, Utc};
use sqlx::{PgConnection, Postgres, Transaction};
use uuid::Uuid;

pub(crate) struct Window {
    pub token: String,
    pub until: i64,
}

type WindowRow = (
    i64,
    DateTime<Utc>,
    Option<DateTime<Utc>>,
    Option<DateTime<Utc>>,
);

pub(crate) async fn current(
    connection: &mut PgConnection,
    user_id: i64,
) -> Result<Option<Window>, LedgerError> {
    current_at(connection, user_id, Utc::now()).await
}

pub(crate) async fn current_at(
    connection: &mut PgConnection,
    user_id: i64,
    now: DateTime<Utc>,
) -> Result<Option<Window>, LedgerError> {
    let row: Option<WindowRow> = sqlx::query_as(
        "SELECT id, window_start, week_window_start,
                    LEAST(window_end, COALESCE(week_window_end, expires_at), expires_at) AS until_at
             FROM user_subscriptions
             WHERE user_id = $1 AND status = 1
             ORDER BY id DESC
             LIMIT 1",
    )
    .bind(user_id)
    .fetch_optional(connection)
    .await?;
    Ok(row.map(|(id, window_start, week_window_start, until_at)| {
        build_window(id, window_start, week_window_start, until_at, now)
    }))
}

pub(crate) fn format_token(
    id: i64,
    window_start: DateTime<Utc>,
    week_window_start: Option<DateTime<Utc>>,
) -> String {
    match week_window_start {
        Some(wws) => format!(
            "{id}:{}:{}",
            window_start.timestamp_micros(),
            wws.timestamp_micros()
        ),
        None => format!("{id}:{}", window_start.timestamp_micros()),
    }
}

pub(crate) fn is_valid_source(pool: Pool, source: &str) -> bool {
    pool == Pool::Subscription
        && !source.is_empty()
        && source.len() <= 128
        && source
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-:._".contains(&b))
}

/// 批量读取一组用户当前的活跃订阅窗口 token（单次 SQL，等价于逐用户 `current`）。
pub(crate) async fn active_tokens_for_users(
    tx: &mut Transaction<'_, Postgres>,
    user_ids: &[i64],
) -> Result<std::collections::HashMap<i64, String>, LedgerError> {
    type ActiveRow = (i64, i64, DateTime<Utc>, Option<DateTime<Utc>>);
    let rows: Vec<ActiveRow> = sqlx::query_as(
        "SELECT DISTINCT ON (user_id) user_id, id, window_start, week_window_start
           FROM user_subscriptions
          WHERE user_id = ANY($1::bigint[]) AND status = 1
          ORDER BY user_id, id DESC",
    )
    .bind(user_ids)
    .fetch_all(&mut **tx)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(user_id, id, window_start, week_window_start)| {
            (user_id, format_token(id, window_start, week_window_start))
        })
        .collect())
}

fn build_window(
    id: i64,
    window_start: DateTime<Utc>,
    week_window_start: Option<DateTime<Utc>>,
    until_at: Option<DateTime<Utc>>,
    now: DateTime<Utc>,
) -> Window {
    let token = format_token(id, window_start, week_window_start);
    Window {
        token,
        until: if window_start <= now {
            until_at.map_or(0, |until| until.timestamp())
        } else {
            0
        },
    }
}

pub(crate) async fn replaced(
    connection: &mut PgConnection,
    user_id: i64,
    pool: Pool,
    source: Option<&str>,
) -> Result<bool, LedgerError> {
    let Some(source) = source else {
        return Ok(false);
    };
    if !is_valid_source(pool, source) {
        return Err(LedgerError::InvalidSettlement);
    }
    Ok(current(connection, user_id)
        .await?
        .as_ref()
        .map(|w| w.token.as_str())
        != Some(source))
}

pub(crate) async fn expired_refund(
    connection: &mut PgConnection,
    user_id: i64,
    pool: Pool,
    source: Option<&str>,
) -> Result<bool, LedgerError> {
    if replaced(connection, user_id, pool, source).await? {
        return Ok(true);
    }
    if source.is_none() {
        return Ok(false);
    }
    Ok(current(connection, user_id)
        .await?
        .is_none_or(|window| Utc::now().timestamp() >= window.until))
}

/// Revise an earlier expiry without granting current-window spendable credit.
/// Positive delta offsets a late old-window consumption; negative expires an
/// administrator's refund of an already ended window. The bill stays exact.
pub(crate) async fn revise_expiry(
    tx: &mut Transaction<'_, Postgres>,
    user_id: i64,
    request_id: Uuid,
    delta: i64,
    source: Option<&str>,
    reason: &str,
) -> Result<(), LedgerError> {
    sqlx::query!("INSERT INTO billing_events(user_id,request_id,event_type,delta_micro,payload,actor,pool) VALUES($1,$2,'sub_expire',$3,$4,'system:window',1)",
        user_id, request_id, delta, serde_json::json!({"reason":reason,"source_window":source}))
        .execute(&mut **tx).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn build_window_formats_weekly_cap_token_and_respects_not_started_window() {
        let ws = Utc.with_ymd_and_hms(2026, 12, 1, 0, 0, 0).unwrap();
        let wws = Utc.with_ymd_and_hms(2026, 11, 30, 0, 0, 0).unwrap();
        let until = Utc.with_ymd_and_hms(2026, 12, 7, 0, 0, 0).unwrap();
        let active_now = Utc.with_ymd_and_hms(2026, 12, 2, 0, 0, 0).unwrap();
        let before_now = Utc.with_ymd_and_hms(2026, 11, 29, 0, 0, 0).unwrap();

        let weekly = build_window(42, ws, Some(wws), Some(until), active_now);
        assert_eq!(
            weekly.token,
            format!("42:{}:{}", ws.timestamp_micros(), wws.timestamp_micros())
        );
        assert_eq!(weekly.until, until.timestamp());

        let plain = build_window(42, ws, None, Some(until), active_now);
        assert_eq!(plain.token, format!("42:{}", ws.timestamp_micros()));
        assert_eq!(plain.until, until.timestamp());

        let future = build_window(42, ws, Some(wws), Some(until), before_now);
        assert_eq!(future.until, 0);
    }
}
