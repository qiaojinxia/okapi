//! 用户级主动告警扫描仓储（低余额阈值触发、API key 到期预警）。

use crate::error::StoreError;
use chrono::{DateTime, Utc};
use sqlx::PgPool;

#[derive(Debug, sqlx::FromRow)]
pub struct LowBalanceAlertRow {
    pub user_id: i64,
    pub balance_micro: i64,
    pub threshold_micro: i64,
    pub email: Option<String>,
    pub language: String,
    pub email_enabled: bool,
    pub webhook_url: Option<String>,
    pub webhook_secret: Option<String>,
    pub min_interval_secs: i32,
}

#[derive(Debug, sqlx::FromRow)]
pub struct ExpiringKeyAlertRow {
    pub user_id: i64,
    pub key_id: i64,
    pub key_name: String,
    pub key_prefix: String,
    pub expires_at: DateTime<Utc>,
    pub warn_days: i32,
    pub email: Option<String>,
    pub language: String,
    pub email_enabled: bool,
    pub webhook_url: Option<String>,
    pub webhook_secret: Option<String>,
    pub min_interval_secs: i32,
}

/// 列出余额已触达个人低余额阈值且开启邮件或 Webhook 通知的活跃用户。
pub async fn list_low_balance_alerts(
    pg: &PgPool,
    limit: i64,
) -> Result<Vec<LowBalanceAlertRow>, StoreError> {
    let rows = sqlx::query_as::<_, LowBalanceAlertRow>(
        r"SELECT u.id AS user_id,
                 u.balance_micro,
                 p.low_balance_threshold_micro AS threshold_micro,
                 u.email,
                 u.language,
                 p.email_enabled,
                 p.webhook_url,
                 p.webhook_secret,
                 p.min_interval_secs
          FROM user_alert_prefs p
          JOIN users u ON u.id = p.user_id
          WHERE u.deleted_at IS NULL AND u.status = 1
            AND p.low_balance_threshold_micro IS NOT NULL
            AND u.balance_micro <= p.low_balance_threshold_micro
            AND (p.email_enabled OR p.webhook_url IS NOT NULL)
          ORDER BY u.balance_micro ASC, u.id ASC
          LIMIT $1",
    )
    .bind(limit)
    .fetch_all(pg)
    .await?;
    Ok(rows)
}

/// 列出即将到达过期提醒窗口的非会话活跃 API key 及其所属用户通知偏好。
pub async fn list_expiring_key_alerts(
    pg: &PgPool,
    limit: i64,
) -> Result<Vec<ExpiringKeyAlertRow>, StoreError> {
    let rows = sqlx::query_as::<_, ExpiringKeyAlertRow>(
        r"SELECT k.user_id,
                 k.id AS key_id,
                 k.name AS key_name,
                 k.key_prefix,
                 k.expires_at,
                 p.key_expiry_warn_days AS warn_days,
                 u.email,
                 u.language,
                 p.email_enabled,
                 p.webhook_url,
                 p.webhook_secret,
                 p.min_interval_secs
          FROM api_keys k
          JOIN user_alert_prefs p ON p.user_id = k.user_id
          JOIN users u ON u.id = k.user_id
          WHERE u.deleted_at IS NULL AND u.status = 1
            AND k.deleted_at IS NULL AND k.status = 1 AND k.session_hash IS NULL
            AND p.key_expiry_warn_days IS NOT NULL
            AND k.expires_at IS NOT NULL
            AND k.expires_at > now()
            AND k.expires_at <= now() + make_interval(days => p.key_expiry_warn_days)
            AND (p.email_enabled OR p.webhook_url IS NOT NULL)
          ORDER BY k.expires_at ASC, k.id ASC
          LIMIT $1",
    )
    .bind(limit)
    .fetch_all(pg)
    .await?;
    Ok(rows)
}
