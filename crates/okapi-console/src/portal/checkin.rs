//! 每日签到端点（GET / POST `/api/me/checkin`）：
//! 按站点统计时区自然日唯一、单 PG 事务原子入账钱包（`event_type = "checkin"`，
//! `actor = "system:checkin"`）并同步 Redis 热余额。

use crate::console_auth::authenticate;
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use chrono::NaiveDate;
use okapi_domain::Money;
use okapi_kernel::error::AppError;
use okapi_kernel::policies::{CHECKIN_POLICY_SETTING, CheckinPolicy};
use okapi_kernel::state::CoreState;
use okapi_ledger::Pool;
use okapi_ledger::holds::UserGuard;
use serde_json::{Value, json};
use sqlx::Connection;

async fn load_policy(state: &CoreState) -> CheckinPolicy {
    let raw = state.setting_cached(CHECKIN_POLICY_SETTING).await;
    raw.as_ref()
        .as_ref()
        .and_then(CheckinPolicy::parse)
        .unwrap_or_default()
}

fn active_timezone() -> &'static str {
    okapi_store::timezone::reporting_timezone().unwrap_or("UTC")
}

async fn pg_today<'e, E>(executor: E, zone: &str) -> Result<NaiveDate, AppError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let today: NaiveDate = sqlx::query_scalar("SELECT (now() AT TIME ZONE $1)::date")
        .bind(zone)
        .fetch_one(executor)
        .await
        .map_err(okapi_store::StoreError::from)?;
    Ok(today)
}

/// GET /api/me/checkin：返回当前签到策略、今日是否已签、当前连签天数、累计统计与近期记录。
pub async fn checkin_status(
    State(state): State<CoreState>,
    headers: HeaderMap,
) -> Result<Json<Value>, AppError> {
    let key = authenticate(&state, &headers).await?;
    let policy = load_policy(&state).await;
    let zone = active_timezone();
    if !policy.enabled {
        return Ok(Json(json!({
            "enabled": false,
            "today": null,
            "timezone": zone,
            "checked_in_today": false,
            "today_reward_micro": null,
            "streak_days": 0,
            "total_days": 0,
            "total_reward_micro": 0,
            "min_reward_micro": policy.min_reward_micro,
            "max_reward_micro": policy.max_reward_micro,
            "streak_bonus_micro": policy.streak_bonus_micro,
            "max_streak_days": policy.max_streak_days,
            "recent": [],
        })));
    }
    let today = pg_today(&state.pg, zone).await?;
    let summary = okapi_store::checkins::summary(&state.pg, key.user_id, today, 14).await?;

    let yesterday = today.pred_opt();
    let active_streak = if let Some(today_row) = &summary.today_record {
        today_row.streak_days
    } else if let Some(latest) = &summary.latest_record
        && yesterday == Some(latest.checkin_date)
    {
        latest.streak_days
    } else {
        0
    };

    let recent: Vec<Value> = summary
        .recent
        .into_iter()
        .map(|row| {
            json!({
                "checkin_date": row.checkin_date.to_string(),
                "reward_micro": row.reward_micro,
                "streak_days": row.streak_days,
                "created_at": row.created_at.to_rfc3339(),
            })
        })
        .collect();

    Ok(Json(json!({
        "enabled": policy.enabled,
        "today": today.to_string(),
        "timezone": zone,
        "checked_in_today": summary.today_record.is_some(),
        "today_reward_micro": summary.today_record.as_ref().map(|r| r.reward_micro),
        "streak_days": active_streak,
        "total_days": summary.total_days,
        "total_reward_micro": summary.total_reward_micro,
        "min_reward_micro": policy.min_reward_micro,
        "max_reward_micro": policy.max_reward_micro,
        "streak_bonus_micro": policy.streak_bonus_micro,
        "max_streak_days": policy.max_streak_days,
        "recent": recent,
    })))
}

/// POST /api/me/checkin：每日签到领余额（按站点时区自然日唯一，原子写 `user_checkins` + 钱包入账）。
pub async fn checkin(
    State(state): State<CoreState>,
    conn: crate::auth_web::MaybeConnectInfo,
    headers: HeaderMap,
) -> Result<Json<Value>, AppError> {
    crate::auth_web::critical_rate_guard(&state, &headers, conn.0.as_ref(), "checkin", 10).await?;
    let key = authenticate(&state, &headers).await?;
    let raw = state.setting_fresh(CHECKIN_POLICY_SETTING).await?;
    let policy = raw
        .as_ref()
        .and_then(CheckinPolicy::parse)
        .unwrap_or_default();
    if !policy.enabled {
        return Err(AppError::new(StatusCode::FORBIDDEN, "checkin_disabled"));
    }

    let zone = active_timezone();
    let mut guard = UserGuard::acquire(&state.pg, key.user_id).await?;
    guard.synchronize(&state.ledger).await?;

    let mut tx = guard
        .connection()
        .map_err(AppError::from)?
        .begin()
        .await
        .map_err(okapi_store::StoreError::from)?;

    let today = pg_today(&mut *tx, zone).await?;
    let streak_days = okapi_store::checkins::next_streak_in_tx(&mut tx, key.user_id, today).await?;
    let base_reward = policy.pick_base_reward(rand::random::<u64>());
    let (base_micro, bonus_micro, total_micro) = policy.compute_reward(base_reward, streak_days);

    let record =
        okapi_store::checkins::insert_in_tx(&mut tx, key.user_id, today, total_micro, streak_days)
            .await?;

    let op_id = okapi_ledger::transfers::credit_in_tx(
        &mut tx,
        key.user_id,
        Money::from_micros(total_micro),
        "checkin",
        "system:checkin",
        json!({
            "checkin_date": today.to_string(),
            "streak_days": streak_days,
            "base_reward_micro": base_micro,
            "bonus_reward_micro": bonus_micro,
        }),
    )
    .await?;

    tx.commit().await.map_err(okapi_store::StoreError::from)?;

    let receipt = okapi_ledger::transfers::finish(
        &mut guard,
        &state.ledger,
        key.user_id,
        op_id,
        Pool::Wallet,
    )
    .await;
    drop(guard);

    let actor = format!("user:{}", key.actor_user_id());
    crate::audit::record_event(
        &state,
        &actor,
        "user.checkin",
        &today.to_string(),
        json!({
            "checkin_date": today.to_string(),
            "reward_micro": total_micro,
            "base_reward_micro": base_micro,
            "bonus_reward_micro": bonus_micro,
            "streak_days": streak_days,
            "operation_id": receipt.operation_id,
        }),
        Some(key.key_id),
    )
    .await;

    Ok(Json(json!({
        "checkin_date": record.checkin_date.to_string(),
        "reward_micro": record.reward_micro,
        "base_reward_micro": base_micro,
        "bonus_reward_micro": bonus_micro,
        "streak_days": record.streak_days,
        "balance_after_micro": receipt.balance_after.map(Money::as_micros),
        "pending": receipt.balance_after.is_none(),
        "created_at": record.created_at.to_rfc3339(),
    })))
}
