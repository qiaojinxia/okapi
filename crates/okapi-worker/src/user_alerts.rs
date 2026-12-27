//! 用户级主动告警评估与投递（个人低余额、API key 即将到期）。
//!
//! 每用户独立静默窗（Redis `notify:user:{uid}:{event}` `SET NX EX`），
//! 出站 Webhook 每次发送前均执行 `okapi_kernel::ssrf::validate_url` 且禁用重定向，
//! 邮件复用全站 `okapi_kernel::mail::Mailer`。
use chrono::Utc;
use fred::clients::Client;
use fred::interfaces::KeysInterface;
use fred::types::{Expiration, SetOptions};
use futures::StreamExt as _;
use okapi_kernel::mail::Mailer;
use okapi_store::user_alerts::ExpiringKeyAlertRow;
use serde_json::{Value, json};
use sqlx::PgPool;
use std::collections::BTreeMap;
use std::time::Duration;

const SEND_TIMEOUT: Duration = Duration::from_secs(5);
const EMAIL_SEND_TIMEOUT: Duration = Duration::from_secs(25);
const USER_ALERT_CONCURRENCY: usize = 16;
const LOW_BALANCE_BATCH_LIMIT: i64 = 100;
const EXPIRING_KEY_BATCH_LIMIT: i64 = 200;
/// 每轮游标翻页上限：既覆盖数千级活跃低余额/即将过期用户不饥饿，又保证单轮维护时间有界。
const MAX_ALERT_PAGES_PER_ROUND: usize = 20;

/// 轮次内复用的邮件发送上下文，避免对最多 300 个用户重复查 PG `settings.smtp` 与 `site_name`。
struct EmailContext {
    mailer: Option<Mailer>,
    site_name: String,
}

impl EmailContext {
    async fn load(pg: &PgPool, master_key: Option<&str>) -> Self {
        let mailer = Mailer::from_pg_with_key(pg, master_key).await.ok();
        let site_name = if mailer.is_some() {
            okapi_store::housekeeping::load_setting(pg, "site_name")
                .await
                .ok()
                .flatten()
                .and_then(|v| v.as_str().map(str::to_owned))
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "Okapi".to_owned())
        } else {
            "Okapi".to_owned()
        };
        Self { mailer, site_name }
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct UserAlertReport {
    pub low_balance_sent: usize,
    pub key_expiry_sent: usize,
}

struct Target<'a> {
    user_id: i64,
    email: Option<&'a str>,
    language: &'a str,
    email_enabled: bool,
    webhook_url: Option<&'a str>,
    webhook_secret: Option<&'a str>,
    min_interval_secs: i32,
}

/// 复用调用方传入的 [`okapi_providers::HttpPool`] 扫描一轮用户低余额与即将到期的 API key，并按用户偏好有界并发派发通知。
pub async fn evaluate_and_notify(
    pg: &PgPool,
    redis: &Client,
    http: &okapi_providers::HttpPool,
) -> anyhow::Result<UserAlertReport> {
    evaluate_and_notify_with_key(pg, redis, http, None).await
}

/// 带主密钥环的用户告警扫描：用于解密 `user_alert_prefs.webhook_secret` 的 `oka2:` 信封。
pub async fn evaluate_and_notify_with_key(
    pg: &PgPool,
    redis: &Client,
    http: &okapi_providers::HttpPool,
    master_key: Option<&str>,
) -> anyhow::Result<UserAlertReport> {
    let client = http.direct_probe_client();
    let email_ctx = tokio::sync::OnceCell::new();
    let ssrf_policy = tokio::sync::OnceCell::new();
    let low_balance_sent =
        eval_low_balance(pg, redis, &client, &email_ctx, &ssrf_policy, master_key).await?;
    let key_expiry_sent =
        eval_expiring_keys(pg, redis, &client, &email_ctx, &ssrf_policy, master_key).await?;
    Ok(UserAlertReport {
        low_balance_sent,
        key_expiry_sent,
    })
}

fn decode_webhook_secret(
    master_key: Option<&str>,
    user_id: i64,
    raw: Option<&str>,
) -> Option<String> {
    let stored = raw?.trim();
    if stored.is_empty() {
        return None;
    }
    match okapi_store::user_alerts::open_webhook_secret(master_key, user_id, stored) {
        Ok(plain) => Some(plain),
        Err(err) => {
            tracing::warn!(user_id, error = %err, "用户告警 webhook_secret 解密失败，跳过签名");
            None
        }
    }
}

const LOW_BALANCE_CURSOR_KEY: &str = "maint:cursor:user_alerts_low_balance";
const EXPIRING_KEY_CURSOR_KEY: &str = "maint:cursor:user_alerts_expiring_keys";
const CURSOR_TTL_SECS: i64 = 86_400;

async fn load_cursor(redis: &Client, key: &str) -> i64 {
    redis
        .get::<Option<String>, _>(key)
        .await
        .ok()
        .flatten()
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|&v| v > 0)
        .unwrap_or(0)
}

async fn save_cursor(redis: &Client, key: &str, value: i64) {
    if value <= 0 {
        let _: Result<(), _> = redis.del(key).await;
    } else {
        let _: Result<(), _> = redis
            .set(
                key,
                value.to_string(),
                Some(Expiration::EX(CURSOR_TTL_SECS)),
                None,
                false,
            )
            .await;
    }
}

async fn eval_low_balance(
    pg: &PgPool,
    redis: &Client,
    http: &reqwest::Client,
    email_ctx: &tokio::sync::OnceCell<EmailContext>,
    ssrf_policy: &tokio::sync::OnceCell<okapi_kernel::ssrf::SsrfPolicy>,
    master_key: Option<&str>,
) -> anyhow::Result<usize> {
    let mut total_sent = 0usize;
    let mut after_user_id = load_cursor(redis, LOW_BALANCE_CURSOR_KEY).await;
    let mut wrapped = false;
    for _ in 0..MAX_ALERT_PAGES_PER_ROUND {
        let rows = okapi_store::user_alerts::list_low_balance_alerts_page(
            pg,
            after_user_id,
            LOW_BALANCE_BATCH_LIMIT,
        )
        .await?;
        let fetched = rows.len();
        if let Some(last) = rows.last() {
            after_user_id = last.user_id;
        }
        let sent = futures::stream::iter(rows)
            .map(|r| async move {
                let decoded_secret =
                    decode_webhook_secret(master_key, r.user_id, r.webhook_secret.as_deref());
                let target = Target {
                    user_id: r.user_id,
                    email: r.email.as_deref(),
                    language: &r.language,
                    email_enabled: r.email_enabled,
                    webhook_url: r.webhook_url.as_deref(),
                    webhook_secret: decoded_secret.as_deref(),
                    min_interval_secs: r.min_interval_secs,
                };
                let payload = json!({
                    "user_id": r.user_id,
                    "balance_micro": r.balance_micro,
                    "threshold_micro": r.threshold_micro,
                });
                usize::from(
                    deliver_once(
                        pg,
                        redis,
                        http,
                        email_ctx,
                        ssrf_policy,
                        master_key,
                        &target,
                        "user_balance_low",
                        &payload,
                    )
                    .await,
                )
            })
            .buffer_unordered(USER_ALERT_CONCURRENCY)
            .fold(0usize, |acc, n| async move { acc + n })
            .await;
        total_sent += sent;
        if i64::try_from(fetched).unwrap_or(i64::MAX) < LOW_BALANCE_BATCH_LIMIT {
            wrapped = true;
            break;
        }
    }
    save_cursor(
        redis,
        LOW_BALANCE_CURSOR_KEY,
        if wrapped { 0 } else { after_user_id },
    )
    .await;
    Ok(total_sent)
}

async fn eval_expiring_keys(
    pg: &PgPool,
    redis: &Client,
    http: &reqwest::Client,
    email_ctx: &tokio::sync::OnceCell<EmailContext>,
    ssrf_policy: &tokio::sync::OnceCell<okapi_kernel::ssrf::SsrfPolicy>,
    master_key: Option<&str>,
) -> anyhow::Result<usize> {
    let mut grouped: BTreeMap<i64, Vec<ExpiringKeyAlertRow>> = BTreeMap::new();
    let mut after_key_id = load_cursor(redis, EXPIRING_KEY_CURSOR_KEY).await;
    let mut wrapped = false;
    for _ in 0..MAX_ALERT_PAGES_PER_ROUND {
        let rows = okapi_store::user_alerts::list_expiring_key_alerts_page(
            pg,
            after_key_id,
            EXPIRING_KEY_BATCH_LIMIT,
        )
        .await?;
        let fetched = rows.len();
        if let Some(last) = rows.last() {
            after_key_id = last.key_id;
        }
        for row in rows {
            grouped.entry(row.user_id).or_default().push(row);
        }
        if i64::try_from(fetched).unwrap_or(i64::MAX) < EXPIRING_KEY_BATCH_LIMIT {
            wrapped = true;
            break;
        }
    }
    save_cursor(
        redis,
        EXPIRING_KEY_CURSOR_KEY,
        if wrapped { 0 } else { after_key_id },
    )
    .await;

    let sent = futures::stream::iter(grouped)
        .map(|(user_id, items)| async move {
            let Some(first) = items.first() else {
                return 0usize;
            };
            let decoded_secret =
                decode_webhook_secret(master_key, user_id, first.webhook_secret.as_deref());
            let target = Target {
                user_id,
                email: first.email.as_deref(),
                language: &first.language,
                email_enabled: first.email_enabled,
                webhook_url: first.webhook_url.as_deref(),
                webhook_secret: decoded_secret.as_deref(),
                min_interval_secs: first.min_interval_secs,
            };
            let keys: Vec<Value> = items
                .iter()
                .map(|k| {
                    json!({
                        "key_id": k.key_id,
                        "name": k.key_name,
                        "key_prefix": k.key_prefix,
                        "expires_at": k.expires_at.to_rfc3339(),
                    })
                })
                .collect();
            let payload = json!({
                "user_id": user_id,
                "warn_days": first.warn_days,
                "keys": keys,
            });
            usize::from(
                deliver_once(
                    pg,
                    redis,
                    http,
                    email_ctx,
                    ssrf_policy,
                    master_key,
                    &target,
                    "user_key_expiring",
                    &payload,
                )
                .await,
            )
        })
        .buffer_unordered(USER_ALERT_CONCURRENCY)
        .fold(0usize, |acc, n| async move { acc + n })
        .await;
    Ok(sent)
}

#[allow(clippy::too_many_arguments)]
async fn deliver_once(
    pg: &PgPool,
    redis: &Client,
    http: &reqwest::Client,
    email_ctx: &tokio::sync::OnceCell<EmailContext>,
    ssrf_policy: &tokio::sync::OnceCell<okapi_kernel::ssrf::SsrfPolicy>,
    master_key: Option<&str>,
    target: &Target<'_>,
    event: &str,
    payload: &Value,
) -> bool {
    let mute_key = format!("notify:user:{}:{event}", target.user_id);
    let interval = i64::from(target.min_interval_secs.max(60));
    let claimed: Option<String> = redis
        .set(
            &mute_key,
            "1",
            Some(Expiration::EX(interval)),
            Some(SetOptions::NX),
            false,
        )
        .await
        .ok()
        .flatten();
    if claimed.is_none() {
        return false;
    }

    let at = Utc::now().to_rfc3339();
    let webhook_fut = async {
        match target.webhook_url.filter(|u| !u.is_empty()) {
            Some(url) => {
                let policy = *ssrf_policy
                    .get_or_init(|| okapi_kernel::ssrf::load_policy(pg))
                    .await;
                send_webhook(
                    policy,
                    http,
                    url,
                    target.webhook_secret,
                    event,
                    &at,
                    payload,
                )
                .await
            }
            None => false,
        }
    };
    let email_fut = async {
        if target.email_enabled
            && let Some(email) = target.email.filter(|e| !e.trim().is_empty())
        {
            let ctx = email_ctx
                .get_or_init(|| EmailContext::load(pg, master_key))
                .await;
            send_email(ctx, email, target.language, event, &at, payload).await
        } else {
            false
        }
    };
    let (webhook_ok, email_ok) = tokio::join!(webhook_fut, email_fut);
    let delivered = webhook_ok || email_ok;

    if !delivered {
        let _: Result<i64, _> = redis.del(&mute_key).await;
    }
    delivered
}

async fn send_webhook(
    policy: okapi_kernel::ssrf::SsrfPolicy,
    http: &reqwest::Client,
    url: &str,
    secret: Option<&str>,
    event: &str,
    at: &str,
    payload: &Value,
) -> bool {
    if let Err(err) = okapi_kernel::ssrf::validate_url_against_policy(url, policy).await {
        tracing::warn!(event, code = err.code, "user alert webhook blocked by ssrf");
        return false;
    }
    let body = json!({ "event": event, "at": at, "payload": payload }).to_string();
    let mut req = http
        .post(url)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .timeout(SEND_TIMEOUT);
    if let Some(secret) = secret.filter(|s| !s.is_empty()) {
        use hmac::{Hmac, KeyInit, Mac};
        if let Ok(mut mac) = Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes()) {
            mac.update(at.as_bytes());
            mac.update(b".");
            mac.update(body.as_bytes());
            req = req.header("x-okapi-timestamp", at).header(
                "x-okapi-signature",
                format!("sha256={}", hex::encode(mac.finalize().into_bytes())),
            );
        }
    }
    match req.body(body).send().await {
        Ok(resp) if resp.status().is_success() => true,
        Ok(resp) => {
            tracing::warn!(event, status = %resp.status(), "user alert webhook rejected");
            false
        }
        Err(err) => {
            tracing::warn!(event, error = %err, "user alert webhook failed");
            false
        }
    }
}

async fn send_email(
    ctx: &EmailContext,
    to: &str,
    language: &str,
    event: &str,
    at: &str,
    payload: &Value,
) -> bool {
    let Some(mailer) = ctx.mailer.as_ref() else {
        return false;
    };
    let lang = okapi_kernel::mail::templates::Lang::resolve(Some(language), None);
    let mail =
        okapi_kernel::mail::templates::event_notice(lang, &ctx.site_name, to, event, at, payload);
    match tokio::time::timeout(EMAIL_SEND_TIMEOUT, mailer.send(mail)).await {
        Ok(Ok(())) => true,
        Ok(Err(err)) => {
            tracing::warn!(event, to, error = %err, "user alert email failed");
            false
        }
        Err(_) => {
            tracing::warn!(event, to, "user alert email timed out");
            false
        }
    }
}
