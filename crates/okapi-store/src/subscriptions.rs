//! 订阅实例（`plans.kind = 1` → `user_subscriptions`；IMPLEMENTATION §11.28）。
//!
//! Store mutations use the caller's PG transaction. The ledger commits state,
//! financial events and pending recovery together, then synchronizes Redis.
//! This module owns immutable terms and window boundaries, not monetary effects.

use crate::error::StoreError;
use chrono::{DateTime, Duration, Months, Utc};
use sqlx::PgPool;

/// 按小时周期的 `period` 枚举值。
pub const HOURS_PERIOD: i16 = 4;
/// 按小时周期允许的最大小时数（1..=168，即 1 小时至 7 天）。
pub const MAX_WINDOW_HOURS: i32 = 168;

/// 周期：1 日 / 2 周 / 3 月 / 4 按 N 小时（自激活时刻起算，非自然日历）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Period {
    Day,
    Week,
    Month,
    Hours(i32),
}

impl Period {
    #[must_use]
    pub const fn from_i16(v: i16) -> Option<Self> {
        match v {
            1 => Some(Self::Day),
            2 => Some(Self::Week),
            3 => Some(Self::Month),
            _ => None,
        }
    }

    #[must_use]
    pub const fn from_parts(period: i16, window_hours: Option<i32>) -> Option<Self> {
        match (period, window_hours) {
            (1, None) => Some(Self::Day),
            (2, None) => Some(Self::Week),
            (3, None) => Some(Self::Month),
            (HOURS_PERIOD, Some(h)) if h >= 1 && h <= MAX_WINDOW_HOURS => Some(Self::Hours(h)),
            _ => None,
        }
    }

    #[must_use]
    pub const fn as_i16(self) -> i16 {
        match self {
            Self::Day => 1,
            Self::Week => 2,
            Self::Month => 3,
            Self::Hours(_) => HOURS_PERIOD,
        }
    }

    #[must_use]
    pub const fn window_hours(self) -> Option<i32> {
        match self {
            Self::Hours(h) => Some(h),
            Self::Day | Self::Week | Self::Month => None,
        }
    }

    /// 窗口终点。月周期用日历月（1/31 起算 → 2/28|29 → 3/28|29，chrono `Months` 语义）。
    #[must_use]
    pub fn next(self, start: DateTime<Utc>) -> DateTime<Utc> {
        match self {
            Self::Day => start + Duration::days(1),
            Self::Week => start + Duration::weeks(1),
            Self::Month => start
                .checked_add_months(Months::new(1))
                .unwrap_or(start + Duration::days(30)),
            Self::Hours(h) => start + Duration::hours(i64::from(h.clamp(1, MAX_WINDOW_HOURS))),
        }
    }
}

/// 订阅套餐（`plans.kind = 1`）。
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, sqlx::FromRow)]
pub struct SubPlan {
    pub id: i64,
    pub plan_code: String,
    pub display_name: String,
    /// 每窗额度（micro）。
    pub quota_micro: i64,
    pub group_code: Option<String>,
    /// 售价（0 = 不可自助购买）。
    pub price_micro: i64,
    /// 1 日 / 2 周 / 3 月 / 4 按 N 小时。
    pub period: i16,
    /// period = 4 时的窗口小时数（1..=168）。
    #[serde(default)]
    pub window_hours: Option<i32>,
    /// 可选叠加周限额（7 天滚动窗口内订阅池累计消耗上限，micro；None = 不另设周限额）。
    #[serde(default)]
    pub weekly_quota_micro: Option<i64>,
    pub duration_days: i32,
    pub sort_order: i32,
    pub description: Option<String>,
}

impl SubPlan {
    #[must_use]
    pub fn period(&self) -> Period {
        Period::from_parts(self.period, self.window_hours).unwrap_or(Period::Month)
    }

    /// 首窗可用注资上限：同时受主窗与周窗约束。
    #[must_use]
    pub fn initial_pool_quota(&self) -> i64 {
        match self.weekly_quota_micro {
            Some(weekly) => self.quota_micro.min(weekly),
            None => self.quota_micro,
        }
    }
}

/// Reject unrepresentable durations before accepting money or consuming a code.
pub fn expiry_after(base: DateTime<Utc>, days: i32) -> Result<DateTime<Utc>, StoreError> {
    if days <= 0 {
        return Err(StoreError::InvalidData("subscription_expiry"));
    }
    Duration::try_days(i64::from(days))
        .and_then(|duration| base.checked_add_signed(duration))
        .ok_or(StoreError::InvalidData("subscription_expiry"))
}

macro_rules! sub_plan_sql {
    ($suffix:literal) => {
        concat!(
            "SELECT id, plan_code, display_name, grant_micro AS quota_micro, group_code, price_micro, ",
            "period, window_hours, weekly_quota_micro, duration_days, sort_order, description ",
            "FROM plans ",
            $suffix
        )
    };
}

/// 启用中的订阅套餐（门户套餐页 / 购买校验）。
pub async fn list_sub_plans(pool: &PgPool) -> Result<Vec<SubPlan>, StoreError> {
    let rows = sqlx::query_as::<_, SubPlan>(sub_plan_sql!(
        "WHERE kind = 1 AND status = 1 ORDER BY sort_order, id"
    ))
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

/// 按 plan_code 找启用中的订阅套餐。
pub async fn find_sub_plan(pool: &PgPool, plan_code: &str) -> Result<Option<SubPlan>, StoreError> {
    let row = sqlx::query_as::<_, SubPlan>(sub_plan_sql!(
        "WHERE plan_code = $1 AND kind = 1 AND status = 1"
    ))
    .bind(plan_code)
    .fetch_optional(pool)
    .await?;
    Ok(row)
}

/// 按 id 找订阅套餐（支付回调 / 兑换码核销时套餐可能已停用，故不限 status：
/// 用户已付钱 / 已核销，套餐下架不该让他拿不到东西）。
pub async fn sub_plan_by_id(pool: &PgPool, id: i64) -> Result<Option<SubPlan>, StoreError> {
    let row = sqlx::query_as::<_, SubPlan>(sub_plan_sql!("WHERE id = $1 AND kind = 1"))
        .bind(id)
        .fetch_optional(pool)
        .await?;
    Ok(row)
}

/// 一条订阅实例（含套餐展示字段）。
#[derive(Debug, Clone, serde::Serialize, sqlx::FromRow)]
pub struct Subscription {
    pub id: i64,
    pub user_id: i64,
    pub plan_id: i64,
    pub plan_code: String,
    pub display_name: String,
    pub period: i16,
    pub window_hours: Option<i32>,
    pub status: i16,
    pub quota_micro: i64,
    pub weekly_quota_micro: Option<i64>,
    pub group_code: Option<String>,
    pub granted_group: bool,
    pub starts_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
    pub window_start: DateTime<Utc>,
    pub window_end: DateTime<Utc>,
    pub week_window_start: Option<DateTime<Utc>>,
    pub week_window_end: Option<DateTime<Utc>>,
    pub source: String,
}

impl Subscription {
    /// Redis `sub_until`：池可用截止 = min(window_end, week_window_end?, expires_at)。
    #[must_use]
    pub fn sub_until(&self) -> DateTime<Utc> {
        let base = self.window_end.min(self.expires_at);
        match self.week_window_end {
            Some(week_end) => base.min(week_end),
            None => base,
        }
    }

    #[must_use]
    pub fn period(&self) -> Period {
        Period::from_parts(self.period, self.window_hours).unwrap_or(Period::Month)
    }

    /// 检查激活中的订阅是否与给定套餐条款完全一致（决定续期还是异套餐冲突）。
    #[must_use]
    pub fn matches_plan(&self, plan: &SubPlan) -> bool {
        self.plan_id == plan.id
            && self.quota_micro == plan.quota_micro
            && self.period == plan.period
            && self.window_hours == plan.window_hours
            && self.weekly_quota_micro == plan.weekly_quota_micro
            && self.group_code == plan.group_code
    }
}

macro_rules! subscription_sql {
    ($suffix:literal) => {
        concat!(
            "SELECT s.id, s.user_id, s.plan_id, ",
            "s.plan_code_snapshot AS plan_code, ",
            "s.display_name_snapshot AS display_name, ",
            "s.period_snapshot AS period, ",
            "s.window_hours_snapshot AS window_hours, ",
            "s.status, s.quota_micro, s.weekly_quota_micro, ",
            "s.group_code_snapshot AS group_code, ",
            "s.granted_group, s.starts_at, s.expires_at, ",
            "s.window_start, s.window_end, ",
            "s.week_window_start, s.week_window_end, ",
            "s.source ",
            "FROM user_subscriptions s ",
            $suffix
        )
    };
}

/// 当前激活订阅（至多一条，partial unique index 保证）。
pub async fn active_for_user(
    pool: &PgPool,
    user_id: i64,
) -> Result<Option<Subscription>, StoreError> {
    let row = sqlx::query_as::<_, Subscription>(subscription_sql!(
        "WHERE s.user_id = $1 AND s.status = 1"
    ))
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    Ok(row)
}

/// 用户订阅历史（门户 / 管理端）。
pub async fn history_for_user(
    pool: &PgPool,
    user_id: i64,
    limit: i64,
) -> Result<Vec<Subscription>, StoreError> {
    let rows = sqlx::query_as::<_, Subscription>(subscription_sql!(
        "WHERE s.user_id = $1 ORDER BY s.id DESC LIMIT $2"
    ))
    .bind(user_id)
    .bind(limit)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

pub async fn by_id<'e, E>(executor: E, id: i64) -> Result<Option<Subscription>, StoreError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    Ok(
        sqlx::query_as::<_, Subscription>(subscription_sql!("WHERE s.id = $1"))
            .bind(id)
            .fetch_optional(executor)
            .await?,
    )
}

/// 统计自 `since` 起订阅池（`pool = 1`）的净消耗（`commit`、`refund` 与跨窗修正事件
/// `sub_expire (actor = 'system:window')` 净额，下钳为 0）。
/// 不计入普通周期重置 / 过期清空（`sub_grant` / `sub_reset` / 非 `system:window` 的 `sub_expire`），
/// 同时精确抵消旧窗延迟结算与过期窗管理员退款对新周期的串窗污染。
pub async fn pool_spent_since<'e, E>(
    executor: E,
    user_id: i64,
    since: DateTime<Utc>,
) -> Result<i64, StoreError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let spent: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(-delta_micro), 0)::bigint
         FROM billing_events
         WHERE user_id = $1
           AND pool = 1
           AND (
               event_type IN ('commit', 'refund')
               OR (event_type = 'sub_expire' AND actor = 'system:window')
           )
           AND created_at >= $2",
    )
    .bind(user_id)
    .bind(since)
    .fetch_one(executor)
    .await?;
    Ok(spent.max(0))
}

/// 激活结果。
#[derive(Debug)]
pub enum ActivateOutcome {
    /// 新订阅：调用方在同一事务记 `sub_grant` 与待同步效果，再恢复第二池。
    Activated(Subscription),
    /// 同套餐续期：只延 `expires_at`（窗口与池余额不动）；调用方刷新 `sub_until`。
    Renewed(Subscription),
    /// 激活期内换别的套餐：409 `subscription_active`（升降级 backlog）。
    Conflict { active_plan_code: String },
}

/// 激活 / 续期（购买回调、钱包购买、兑换码核销、管理员发放共用）。
///
/// 单事务：锁当前激活行 → 同套餐续期 / 异套餐冲突 / 无则插入。分组只在用户**不在组里**时
/// 才加并标 `granted_group = true`，到期只收回订阅新加的那份。
pub async fn activate_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user_id: i64,
    plan: &SubPlan,
    now: DateTime<Utc>,
    source: &str,
) -> Result<ActivateOutcome, StoreError> {
    let current = sqlx::query_as::<_, Subscription>(subscription_sql!(
        "WHERE s.user_id = $1 AND s.status = 1 FOR UPDATE"
    ))
    .bind(user_id)
    .fetch_optional(&mut **tx)
    .await?;

    if let Some(cur) = current {
        if !cur.matches_plan(plan) {
            return Ok(ActivateOutcome::Conflict {
                active_plan_code: cur.plan_code,
            });
        }
        // 续期：从"当前到期时刻"或"现在"中较晚者起算，worker 滞后不该吃掉用户的天数
        let base = cur.expires_at.max(now);
        sqlx::query(
            "UPDATE user_subscriptions
             SET expires_at = $2, source = $3, updated_at = now(), maintenance_retry_after = NULL
             WHERE id = $1",
        )
        .bind(cur.id)
        .bind(expiry_after(base, plan.duration_days)?)
        .bind(source)
        .execute(&mut **tx)
        .await?;
        let renewed = by_id(&mut **tx, cur.id)
            .await?
            .ok_or(StoreError::InvalidData("subscription_vanished"))?;
        return Ok(ActivateOutcome::Renewed(renewed));
    }

    let mut granted_group = false;
    if let Some(group) = plan.group_code.as_deref() {
        let inserted = sqlx::query(
            "INSERT INTO user_groups (user_id, group_code, priority) VALUES ($1, $2, 0)
             ON CONFLICT (user_id, group_code) DO NOTHING",
        )
        .bind(user_id)
        .bind(group)
        .execute(&mut **tx)
        .await?
        .rows_affected();
        granted_group = inserted > 0;
    }
    let window_end = plan.period().next(now);
    let (week_window_start, week_window_end) = if plan.weekly_quota_micro.is_some() {
        (Some(now), Some(Period::Week.next(now)))
    } else {
        (None, None)
    };
    let id: i64 = sqlx::query_scalar(
        "INSERT INTO user_subscriptions
            (user_id, plan_id, status, starts_at, expires_at, window_start, window_end,
             quota_micro, granted_group, source, plan_code_snapshot, display_name_snapshot,
             period_snapshot, window_hours_snapshot, weekly_quota_micro,
             week_window_start, week_window_end, group_code_snapshot)
         VALUES ($1, $2, 1, $3, $4, $3, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
         RETURNING id",
    )
    .bind(user_id)
    .bind(plan.id)
    .bind(now)
    .bind(expiry_after(now, plan.duration_days)?)
    .bind(window_end)
    .bind(plan.quota_micro)
    .bind(granted_group)
    .bind(source)
    .bind(&plan.plan_code)
    .bind(&plan.display_name)
    .bind(plan.period)
    .bind(plan.window_hours)
    .bind(plan.weekly_quota_micro)
    .bind(week_window_start)
    .bind(week_window_end)
    .bind(&plan.group_code)
    .fetch_one(&mut **tx)
    .await?;
    let created = by_id(&mut **tx, id)
        .await?
        .ok_or(StoreError::InvalidData("subscription_vanished"))?;
    Ok(ActivateOutcome::Activated(created))
}

/// 结束一条激活订阅（2 到期 / 3 取消）；返回被结束的那条供调用方清池、收组。
/// 已非激活 → None（幂等）。
pub async fn finish_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    subscription_id: i64,
    status: i16,
) -> Result<Option<Subscription>, StoreError> {
    let before = sqlx::query_as::<_, Subscription>(subscription_sql!(
        "WHERE s.id = $1 AND s.status = 1 FOR UPDATE"
    ))
    .bind(subscription_id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(sub) = before else {
        return Ok(None);
    };
    let flipped = sqlx::query(
        "UPDATE user_subscriptions SET status = $2, updated_at = now()
         WHERE id = $1 AND status = 1",
    )
    .bind(subscription_id)
    .bind(status)
    .execute(&mut **tx)
    .await?
    .rows_affected();
    if flipped == 0 {
        return Ok(None); // 竞争：别处已结束
    }
    if sub.granted_group
        && let Some(group) = sub.group_code.as_deref()
    {
        sqlx::query("DELETE FROM user_groups WHERE user_id = $1 AND group_code = $2")
            .bind(sub.user_id)
            .bind(group)
            .execute(&mut **tx)
            .await?;
    }
    Ok(Some(sub))
}

/// worker 扫描：主窗、周窗或订阅到期已到点的激活订阅。
pub async fn due(
    pool: &PgPool,
    now: DateTime<Utc>,
    limit: i64,
) -> Result<Vec<Subscription>, StoreError> {
    let rows = sqlx::query_as::<_, Subscription>(subscription_sql!(
        "WHERE s.status = 1
           AND (
             s.window_end <= $1
             OR s.expires_at <= $1
             OR (s.week_window_end IS NOT NULL AND s.week_window_end <= $1)
           )
           AND (s.maintenance_retry_after IS NULL OR s.maintenance_retry_after <= $1)
         ORDER BY LEAST(s.window_end, COALESCE(s.week_window_end, s.expires_at), s.expires_at)
         LIMIT $2"
    ))
    .bind(now)
    .bind(limit)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

/// 窗口前滚到覆盖 `now` 的那一格（worker 停过就连跳，不补发错过的窗）。
#[must_use]
pub fn advance_window(
    window_end: DateTime<Utc>,
    period: Period,
    now: DateTime<Utc>,
) -> (DateTime<Utc>, DateTime<Utc>) {
    // 1 小时窗：用整数除步进，避免长时间停机后循环次数触顶
    if let Period::Hours(hours) = period {
        let step_secs = i64::from(hours.clamp(1, MAX_WINDOW_HOURS)) * 3600;
        let elapsed = (now - window_end).num_seconds();
        let skips = if elapsed >= 0 { elapsed / step_secs } else { 0 };
        let start = window_end + Duration::seconds(skips.saturating_mul(step_secs));
        let end = start + Duration::seconds(step_secs);
        return (start, end);
    }
    let mut start = window_end;
    let mut end = period.next(start);
    // 上限防御：一次最多跳 10 年的日窗，避免坏数据造成长循环
    let mut guard = 0;
    while end <= now && guard < 4000 {
        start = end;
        end = period.next(start);
        guard += 1;
    }
    (start, end)
}

#[derive(Debug, sqlx::FromRow)]
pub struct PendingGrantRow {
    pub id: uuid::Uuid,
    pub sequence: i64,
    pub plan_snapshot: serde_json::Value,
    pub created_at: DateTime<Utc>,
    pub last_error: Option<String>,
}

/// 检查用户是否有待同步到 Redis 订阅池的队列记录。
pub async fn has_pending_sync(pool: &PgPool, user_id: i64) -> Result<bool, StoreError> {
    Ok(
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM subscription_sync WHERE user_id = $1)")
            .bind(user_id)
            .fetch_one(pool)
            .await?,
    )
}

/// 分页查询用户尚未落账的待生效订阅发放单。
pub async fn list_pending_grants(
    pool: &PgPool,
    user_id: i64,
    before: Option<i64>,
    limit: i64,
) -> Result<Vec<PendingGrantRow>, StoreError> {
    Ok(sqlx::query_as::<_, PendingGrantRow>(
        "SELECT id, sequence, plan_snapshot, created_at, last_error \
         FROM subscription_grants \
         WHERE user_id = $1 AND applied_at IS NULL \
           AND ($2::bigint IS NULL OR sequence < $2) \
         ORDER BY sequence DESC LIMIT $3",
    )
    .bind(user_id)
    .bind(before)
    .bind(limit)
    .fetch_all(pool)
    .await?)
}

/// 按幂等源键查询已受理订阅发放单的套餐快照。
pub async fn grant_plan_snapshot(
    pool: &PgPool,
    user_id: i64,
    source: &str,
) -> Result<Option<serde_json::Value>, StoreError> {
    Ok(sqlx::query_scalar(
        "SELECT plan_snapshot FROM subscription_grants WHERE user_id = $1 AND source = $2",
    )
    .bind(user_id)
    .bind(source)
    .fetch_optional(pool)
    .await?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn month_period_uses_calendar_months() {
        let jan31 = Utc
            .with_ymd_and_hms(2026, 1, 31, 10, 0, 0)
            .single()
            .unwrap_or_default();
        let next = Period::Month.next(jan31);
        assert_eq!(
            next,
            Utc.with_ymd_and_hms(2026, 2, 28, 10, 0, 0)
                .single()
                .unwrap_or_default()
        );
    }

    #[test]
    fn hourly_period_advances_in_constant_time() {
        let start = Utc
            .with_ymd_and_hms(2026, 3, 1, 0, 0, 0)
            .single()
            .unwrap_or_default();
        let end = Period::Hours(5).next(start);
        assert_eq!(end, start + Duration::hours(5));

        // 停机 12 小时后直接跳到 [15:00, 20:00)
        let now = start + Duration::hours(17);
        let (ws, we) = advance_window(end, Period::Hours(5), now);
        assert_eq!(ws, start + Duration::hours(15));
        assert_eq!(we, start + Duration::hours(20));
    }

    #[test]
    fn advance_skips_missed_windows() {
        let start = Utc
            .with_ymd_and_hms(2026, 3, 1, 0, 0, 0)
            .single()
            .unwrap_or_default();
        let end = Period::Day.next(start);
        // worker 停了三天半：一次跳到覆盖 now 的那一格
        let now = start + Duration::hours(24 * 3 + 12);
        let (ws, we) = advance_window(end, Period::Day, now);
        assert_eq!(ws, start + Duration::days(3));
        assert_eq!(we, start + Duration::days(4));
    }

    #[test]
    fn advance_one_step_when_on_time() {
        let start = Utc
            .with_ymd_and_hms(2026, 3, 1, 0, 0, 0)
            .single()
            .unwrap_or_default();
        let end = Period::Week.next(start);
        let (ws, we) = advance_window(end, Period::Week, end + Duration::seconds(30));
        assert_eq!(ws, end);
        assert_eq!(we, end + Duration::weeks(1));
    }

    #[test]
    fn period_parts_validates_hourly_bounds() {
        assert_eq!(Period::from_parts(4, Some(5)), Some(Period::Hours(5)));
        assert_eq!(Period::from_parts(4, None), None);
        assert_eq!(Period::from_parts(4, Some(0)), None);
        assert_eq!(Period::from_parts(4, Some(169)), None);
        assert_eq!(Period::from_parts(1, Some(5)), None);
        assert_eq!(Period::from_parts(1, None), Some(Period::Day));
    }
}
