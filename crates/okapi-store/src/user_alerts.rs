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

/// 列出余额已触达个人低余额阈值且开启邮件或 Webhook 通知的活跃用户（按 `u.id` 游标分页，避免第 101+ 用户饥饿）。
pub async fn list_low_balance_alerts_page(
    pg: &PgPool,
    after_user_id: i64,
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
            AND u.id > $1
            AND p.low_balance_threshold_micro IS NOT NULL
            AND u.balance_micro <= p.low_balance_threshold_micro
            AND (p.email_enabled OR p.webhook_url IS NOT NULL)
          ORDER BY u.id ASC
          LIMIT $2",
    )
    .bind(after_user_id)
    .bind(limit)
    .fetch_all(pg)
    .await?;
    Ok(rows)
}

/// 列出余额已触达个人低余额阈值且开启邮件或 Webhook 通知的活跃用户（首页快捷包装）。
pub async fn list_low_balance_alerts(
    pg: &PgPool,
    limit: i64,
) -> Result<Vec<LowBalanceAlertRow>, StoreError> {
    list_low_balance_alerts_page(pg, 0, limit).await
}

/// 列出即将到达过期提醒窗口的非会话活跃 API key 及其所属用户通知偏好（按 `k.id` 游标分页，避免截断饥饿）。
pub async fn list_expiring_key_alerts_page(
    pg: &PgPool,
    after_key_id: i64,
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
            AND k.id > $1
            AND p.key_expiry_warn_days IS NOT NULL
            AND k.expires_at IS NOT NULL
            AND k.expires_at > now()
            AND k.expires_at <= now() + make_interval(days => p.key_expiry_warn_days)
            AND (p.email_enabled OR p.webhook_url IS NOT NULL)
          ORDER BY k.id ASC
          LIMIT $2",
    )
    .bind(after_key_id)
    .bind(limit)
    .fetch_all(pg)
    .await?;
    Ok(rows)
}

/// 列出即将到达过期提醒窗口的非会话活跃 API key 及其所属用户通知偏好（首页快捷包装）。
pub async fn list_expiring_key_alerts(
    pg: &PgPool,
    limit: i64,
) -> Result<Vec<ExpiringKeyAlertRow>, StoreError> {
    list_expiring_key_alerts_page(pg, 0, limit).await
}

/// 门户用户个人告警偏好配置行。
#[derive(Debug, sqlx::FromRow)]
pub struct AlertPrefRow {
    pub low_balance_threshold_micro: Option<i64>,
    pub key_expiry_warn_days: Option<i32>,
    pub email_enabled: bool,
    pub webhook_url: Option<String>,
    pub webhook_secret: Option<String>,
    pub min_interval_secs: i32,
    pub updated_at: DateTime<Utc>,
}

/// 保存个人告警偏好入参。
pub struct UpsertAlertPref<'a> {
    pub user_id: i64,
    pub low_balance_threshold_micro: Option<i64>,
    pub key_expiry_warn_days: Option<i32>,
    pub email_enabled: bool,
    pub webhook_url: Option<&'a str>,
    pub webhook_secret: Option<&'a str>,
    pub min_interval_secs: i32,
    pub update_secret: bool,
}

/// 查询用户个人告警偏好。
pub async fn get_alert_pref(pg: &PgPool, user_id: i64) -> Result<Option<AlertPrefRow>, StoreError> {
    let row = sqlx::query_as::<_, AlertPrefRow>(
        "SELECT low_balance_threshold_micro, key_expiry_warn_days, email_enabled,
                webhook_url, webhook_secret, min_interval_secs, updated_at
         FROM user_alert_prefs
         WHERE user_id = $1",
    )
    .bind(user_id)
    .fetch_optional(pg)
    .await?;
    Ok(row)
}

/// 查询活跃用户已绑定的邮箱（用于开启邮件告警前校验）。
pub async fn active_user_email(pg: &PgPool, user_id: i64) -> Result<Option<String>, StoreError> {
    let email: Option<Option<String>> = sqlx::query_scalar(
        "SELECT email FROM users WHERE id = $1 AND deleted_at IS NULL AND status = 1",
    )
    .bind(user_id)
    .fetch_optional(pg)
    .await?;
    Ok(email.flatten())
}

const ALERT_SECRET_PREFIX: &str = "oka2:";
const ALERT_MAGIC_V2: [u8; 4] = *b"oka2";
const ALERT_DOMAIN_V2: &[u8] = b"okapi:user-alert:v2";

/// 封装 `user_alert_prefs.webhook_secret`：配置了 `OKAPI_MASTER_KEY` 时以 HKDF-SHA256
/// 域隔离信封加密并绑定 `user_id` AAD（`oka2:<hex>`）；未配置主密钥时保持明文以兼容既有部署。
pub fn seal_webhook_secret(
    master_key_spec: Option<&str>,
    user_id: i64,
    plain: &str,
) -> Result<String, StoreError> {
    let Some(spec) = master_key_spec else {
        return Ok(plain.to_owned());
    };
    let ring = crate::credential::KeyRing::parse(spec)?;
    seal_webhook_secret_with_ring(&ring, user_id, plain)
}

fn seal_webhook_secret_with_ring(
    ring: &crate::credential::KeyRing,
    user_id: i64,
    plain: &str,
) -> Result<String, StoreError> {
    let ctx = format!(":{user_id}");
    let raw = ring.seal_v2(
        ALERT_MAGIC_V2,
        ALERT_DOMAIN_V2,
        ctx.as_bytes(),
        plain.as_bytes(),
        "user_alert_secret_seal_failed",
    )?;
    Ok(format!("{ALERT_SECRET_PREFIX}{}", hex::encode(raw)))
}

/// 解密 `user_alert_prefs.webhook_secret`：识别 `oka2:<hex>` 信封并按 `user_id` AAD 解密；
/// 无前缀的存量明文原样返回。
pub fn open_webhook_secret(
    master_key_spec: Option<&str>,
    user_id: i64,
    stored: &str,
) -> Result<String, StoreError> {
    let Some(hex_body) = stored.strip_prefix(ALERT_SECRET_PREFIX) else {
        return Ok(stored.to_owned());
    };
    let spec = master_key_spec.ok_or(StoreError::InvalidData(
        "user_alert_secret_sealed_but_no_master_key",
    ))?;
    let ring = crate::credential::KeyRing::parse(spec)?;
    open_webhook_secret_with_ring(&ring, user_id, hex_body)
}

fn open_webhook_secret_with_ring(
    ring: &crate::credential::KeyRing,
    user_id: i64,
    hex_body: &str,
) -> Result<String, StoreError> {
    let raw = hex::decode(hex_body)
        .map_err(|_| StoreError::InvalidData("user_alert_secret_envelope_invalid"))?;
    let ctx = format!(":{user_id}");
    let plain = ring.open_v2(
        ALERT_MAGIC_V2,
        ALERT_DOMAIN_V2,
        ctx.as_bytes(),
        &raw,
        "user_alert_secret_open_failed",
    )?;
    String::from_utf8(plain)
        .map_err(|_| StoreError::InvalidData("user_alert_secret_plaintext_invalid"))
}

/// 封装或轮换存量 `user_alert_prefs.webhook_secret`（逐行 CAS + 冲突重试，供 `okapi seal-credentials [--rotate]` 调用）。
pub async fn seal_or_rotate_secrets(
    pg: &PgPool,
    master_key_spec: &str,
    rotate: bool,
) -> Result<crate::credential::SealStats, StoreError> {
    const MAX_CAS_RETRIES: usize = 3;
    let ring = crate::credential::KeyRing::parse(master_key_spec)?;
    let rows: Vec<(i64, String)> = sqlx::query_as(
        "SELECT user_id, webhook_secret FROM user_alert_prefs \
         WHERE webhook_secret IS NOT NULL AND webhook_secret <> '' ORDER BY user_id",
    )
    .fetch_all(pg)
    .await?;
    let mut stats = crate::credential::SealStats::default();
    for (user_id, mut stored) in rows {
        let mut resolved = false;
        for attempt in 0..=MAX_CAS_RETRIES {
            let skip = if let Some(hex_body) = stored.strip_prefix(ALERT_SECRET_PREFIX) {
                if rotate {
                    hex::decode(hex_body).is_ok_and(|raw| ring.is_current_v2(ALERT_MAGIC_V2, &raw))
                } else {
                    true
                }
            } else {
                false
            };
            if skip {
                stats.already_sealed += 1;
                resolved = true;
                break;
            }
            let plain = match stored.strip_prefix(ALERT_SECRET_PREFIX) {
                Some(hex_body) => {
                    if let Ok(p) = open_webhook_secret_with_ring(&ring, user_id, hex_body) {
                        p
                    } else {
                        stats.unreadable.push(user_id);
                        resolved = true;
                        break;
                    }
                }
                None => stored.clone(),
            };
            let sealed = seal_webhook_secret_with_ring(&ring, user_id, &plain)?;
            let affected = sqlx::query(
                "UPDATE user_alert_prefs SET webhook_secret = $2, updated_at = now() \
                 WHERE user_id = $1 AND webhook_secret = $3",
            )
            .bind(user_id)
            .bind(sealed)
            .bind(&stored)
            .execute(pg)
            .await?
            .rows_affected();
            if affected > 0 {
                stats.sealed += affected;
                resolved = true;
                break;
            }
            if attempt == MAX_CAS_RETRIES {
                break;
            }
            let fresh: Option<Option<String>> = sqlx::query_scalar(
                "SELECT webhook_secret FROM user_alert_prefs WHERE user_id = $1",
            )
            .bind(user_id)
            .fetch_optional(pg)
            .await?;
            if let Some(next) = fresh.flatten().filter(|s| !s.is_empty()) {
                stored = next;
            } else {
                resolved = true;
                break;
            }
        }
        if !resolved {
            stats.conflicts.push(user_id);
        }
    }
    Ok(stats)
}

/// 写入或更新用户个人告警偏好。
pub async fn upsert_alert_pref(
    pg: &PgPool,
    input: UpsertAlertPref<'_>,
) -> Result<AlertPrefRow, StoreError> {
    let row = sqlx::query_as::<_, AlertPrefRow>(
        r"INSERT INTO user_alert_prefs (
              user_id, low_balance_threshold_micro, key_expiry_warn_days,
              email_enabled, webhook_url, webhook_secret, min_interval_secs, updated_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, now())
          ON CONFLICT (user_id) DO UPDATE SET
              low_balance_threshold_micro = EXCLUDED.low_balance_threshold_micro,
              key_expiry_warn_days = EXCLUDED.key_expiry_warn_days,
              email_enabled = EXCLUDED.email_enabled,
              webhook_url = EXCLUDED.webhook_url,
              webhook_secret = CASE WHEN $8::bool THEN EXCLUDED.webhook_secret ELSE user_alert_prefs.webhook_secret END,
              min_interval_secs = EXCLUDED.min_interval_secs,
              updated_at = now()
          RETURNING low_balance_threshold_micro, key_expiry_warn_days, email_enabled,
                    webhook_url, webhook_secret, min_interval_secs, updated_at",
    )
    .bind(input.user_id)
    .bind(input.low_balance_threshold_micro)
    .bind(input.key_expiry_warn_days)
    .bind(input.email_enabled)
    .bind(input.webhook_url)
    .bind(input.webhook_secret)
    .bind(input.min_interval_secs)
    .bind(input.update_secret)
    .fetch_one(pg)
    .await?;
    Ok(row)
}
