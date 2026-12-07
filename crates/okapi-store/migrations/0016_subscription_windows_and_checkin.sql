-- 0016: 订阅套餐支持按小时窗口（N 小时）与叠加周限额 + 每日签到表。

-- 1. plans：新增按小时窗口（period = 4, window_hours 1..=168）与可选周限额（weekly_quota_micro）
ALTER TABLE plans
    ADD COLUMN IF NOT EXISTS window_hours integer,
    ADD COLUMN IF NOT EXISTS weekly_quota_micro bigint;

ALTER TABLE plans DROP CONSTRAINT IF EXISTS plans_subscription_shape;
ALTER TABLE plans ADD CONSTRAINT plans_subscription_shape CHECK (
    (kind = 0 AND window_hours IS NULL AND weekly_quota_micro IS NULL)
    OR (
        kind = 1
        AND duration_days IS NOT NULL
        AND (
            (period IN (1, 2, 3) AND window_hours IS NULL)
            OR (period = 4 AND window_hours IS NOT NULL AND window_hours BETWEEN 1 AND 168)
        )
        AND (weekly_quota_micro IS NULL OR (weekly_quota_micro > 0 AND period <> 2))
    )
);

-- 2. user_subscriptions：快照小时窗口、周限额与当前 7 天周窗边界
ALTER TABLE user_subscriptions
    ADD COLUMN IF NOT EXISTS window_hours_snapshot integer,
    ADD COLUMN IF NOT EXISTS weekly_quota_micro bigint,
    ADD COLUMN IF NOT EXISTS week_window_start timestamptz,
    ADD COLUMN IF NOT EXISTS week_window_end timestamptz;

ALTER TABLE user_subscriptions DROP CONSTRAINT IF EXISTS user_subscriptions_period_snapshot_check;
ALTER TABLE user_subscriptions ADD CONSTRAINT user_subscriptions_period_snapshot_check CHECK (
    (period_snapshot IN (1, 2, 3) AND window_hours_snapshot IS NULL)
    OR (period_snapshot = 4 AND window_hours_snapshot IS NOT NULL AND window_hours_snapshot BETWEEN 1 AND 168)
);

ALTER TABLE user_subscriptions DROP CONSTRAINT IF EXISTS user_subscriptions_weekly_quota_check;
ALTER TABLE user_subscriptions ADD CONSTRAINT user_subscriptions_weekly_quota_check CHECK (
    (weekly_quota_micro IS NULL AND week_window_start IS NULL AND week_window_end IS NULL)
    OR (weekly_quota_micro > 0 AND week_window_start IS NOT NULL AND week_window_end IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_user_sub_week_window
    ON user_subscriptions (week_window_end)
    WHERE status = 1 AND week_window_end IS NOT NULL;

-- 3. user_checkins：每日签到留痕（按站点统计时区自然日唯一）
CREATE TABLE IF NOT EXISTS user_checkins (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    checkin_date date NOT NULL,
    reward_micro bigint NOT NULL CHECK (reward_micro > 0),
    streak_days integer NOT NULL DEFAULT 1 CHECK (streak_days > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_user_checkin_day UNIQUE (user_id, checkin_date)
);

CREATE INDEX IF NOT EXISTS idx_user_checkins_user_date
    ON user_checkins (user_id, checkin_date DESC);
