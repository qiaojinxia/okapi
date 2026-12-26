//! 每日签到存储（`user_checkins` 表）：按站点统计时区自然日唯一约束防重复领取。

use crate::error::StoreError;
use chrono::{DateTime, NaiveDate, Utc};
use sqlx::{PgPool, Postgres, Transaction};

/// 单条签到记录。
#[derive(Debug, Clone, serde::Serialize, sqlx::FromRow)]
pub struct CheckinRecord {
    pub id: i64,
    pub user_id: i64,
    pub checkin_date: NaiveDate,
    pub reward_micro: i64,
    pub streak_days: i32,
    pub created_at: DateTime<Utc>,
}

/// 门户签到概览。
#[derive(Debug, Clone)]
pub struct CheckinSummary {
    pub today_record: Option<CheckinRecord>,
    pub latest_record: Option<CheckinRecord>,
    pub total_days: i64,
    pub total_reward_micro: i64,
    pub recent: Vec<CheckinRecord>,
}

/// 按指定时区读取数据库当前自然日。
pub async fn today_in_timezone<'e, E>(executor: E, zone: &str) -> Result<NaiveDate, StoreError>
where
    E: sqlx::Executor<'e, Database = Postgres>,
{
    let today: NaiveDate = sqlx::query_scalar("SELECT (now() AT TIME ZONE $1)::date")
        .bind(zone)
        .fetch_one(executor)
        .await?;
    Ok(today)
}

/// 查询用户今日签到状态、连签基线、累计统计与近期记录。
pub async fn summary(
    pool: &PgPool,
    user_id: i64,
    today: NaiveDate,
    recent_limit: i64,
) -> Result<CheckinSummary, StoreError> {
    let recent = sqlx::query_as::<_, CheckinRecord>(
        "SELECT id, user_id, checkin_date, reward_micro, streak_days, created_at
         FROM user_checkins
         WHERE user_id = $1
         ORDER BY checkin_date DESC
         LIMIT $2",
    )
    .bind(user_id)
    .bind(recent_limit.clamp(1, 90))
    .fetch_all(pool)
    .await?;

    let (total_days, total_reward_micro): (i64, i64) = sqlx::query_as(
        "SELECT COUNT(*)::bigint, COALESCE(SUM(reward_micro), 0)::bigint
         FROM user_checkins
         WHERE user_id = $1",
    )
    .bind(user_id)
    .fetch_one(pool)
    .await?;

    let today_record = recent.iter().find(|r| r.checkin_date == today).cloned();
    let latest_record = recent.first().cloned();

    Ok(CheckinSummary {
        today_record,
        latest_record,
        total_days,
        total_reward_micro,
        recent,
    })
}

/// 在调用方 `UserGuard` 事务内计算连续签到天数（查昨日签到记录）。
pub async fn next_streak_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    user_id: i64,
    today: NaiveDate,
) -> Result<i32, StoreError> {
    let Some(yesterday) = today.pred_opt() else {
        return Ok(1);
    };
    let prev: Option<i32> = sqlx::query_scalar(
        "SELECT streak_days FROM user_checkins WHERE user_id = $1 AND checkin_date = $2",
    )
    .bind(user_id)
    .bind(yesterday)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(prev.map_or(1, |n| n.saturating_add(1)))
}

/// 在调用方 `UserGuard` 事务内插入当日签到行；当日已签时返回 `StoreError::Conflict("already_checked_in")`。
pub async fn insert_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    user_id: i64,
    today: NaiveDate,
    reward_micro: i64,
    streak_days: i32,
) -> Result<CheckinRecord, StoreError> {
    let res = sqlx::query_as::<_, CheckinRecord>(
        "INSERT INTO user_checkins (user_id, checkin_date, reward_micro, streak_days)
         VALUES ($1, $2, $3, $4)
         RETURNING id, user_id, checkin_date, reward_micro, streak_days, created_at",
    )
    .bind(user_id)
    .bind(today)
    .bind(reward_micro)
    .bind(streak_days)
    .fetch_one(&mut **tx)
    .await;

    match res {
        Ok(record) => Ok(record),
        Err(sqlx::Error::Database(db)) if db.code().as_deref() == Some("23505") => {
            Err(StoreError::Conflict("already_checked_in"))
        }
        Err(err) => Err(StoreError::from(err)),
    }
}
