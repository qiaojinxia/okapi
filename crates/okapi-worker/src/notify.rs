//! 通知多路（IMPLEMENTATION #1790-8，M4）：worker 事件 → 多通道分发。
//!
//! 配置 `settings.notify_channels` = JSON 数组：
//! `[{"type":"webhook","url":"https://...","events":["drift","channel_cooldown","balance_low"],
//!    "min_interval_secs":300},
//!   {"type":"email","to":["ops@example.com"],"events":["drift"],"lang":"zh-CN"}]`
//! webhook 通道 POST JSON；email 通道走 `settings.smtp`（IMPLEMENTATION §11.27），
//! 未配置 SMTP 只打日志。
//! Redis `notify:mute:<idx>:<event>` 先认领短租约，成功才开始静默窗，失败释放；
//! Redis 故障放行。Webhook 可配置签名 secret，逐用户余额须 include_balances 显式开启。

use fred::clients::Client;
use fred::interfaces::KeysInterface;
use fred::types::{Expiration, SetOptions};
use futures::StreamExt as _;
use okapi_store::CachedScript;
use okapi_store::notify as store;
use serde_json::Value;
use sqlx::PgPool;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

const DEFAULT_MIN_INTERVAL_SECS: i64 = 300;
const SEND_TIMEOUT: Duration = Duration::from_secs(10);
const DISPATCH_CONCURRENCY: usize = 8;
const EMAIL_RECIPIENT_CONCURRENCY: usize = 4;

#[derive(Clone)]
pub struct Notifier {
    pg: PgPool,
    redis: Client,
    http: reqwest::Client,
    master_key: Option<std::sync::Arc<str>>,
}

impl Notifier {
    #[must_use]
    pub fn new(pg: PgPool, redis: Client) -> Self {
        Self {
            pg,
            redis,
            http: okapi_providers::http::guarded_direct_client()
                .expect("guarded outbound HTTP client builds"),
            master_key: None,
        }
    }

    /// 复用进程共享的 [`okapi_providers::HttpPool`] 直连探针池（禁重定向 + SSRF 连接期校验）。
    #[must_use]
    pub fn with_http(pg: PgPool, redis: Client, http: &okapi_providers::HttpPool) -> Self {
        Self {
            pg,
            redis,
            http: http.direct_probe_client(),
            master_key: None,
        }
    }

    /// 注入集群主密钥环，用于透明解密 `settings.notify_channels` 与 `settings.smtp` 中的 `oks2:` 密文。
    #[must_use]
    pub fn with_master_key(mut self, master_key: Option<&str>) -> Self {
        self.master_key = master_key.map(std::sync::Arc::from);
        self
    }

    /// 事件分发：读通道配置 → 订阅过滤 → 频率闸 → webhook POST。
    pub async fn dispatch(&self, event: &str, payload: &Value) {
        let channels = match store::notify_channels_config(&self.pg).await {
            Ok(Some(raw)) => match okapi_store::settings_crypto::open_setting_value(
                self.master_key.as_deref(),
                "notify_channels",
                raw,
            ) {
                Ok(opened) => Some(opened),
                Err(error) => {
                    tracing::error!(event, %error, "notification configuration could not be decrypted");
                    return;
                }
            },
            Ok(None) => None,
            Err(error) => {
                tracing::error!(event, %error, "notification configuration could not be read");
                return;
            }
        };
        let Some(Value::Array(channels)) = channels else {
            return;
        };
        // 并发扇出各订阅通道，避免单个超时 SMTP（60s）或失联 Webhook 阻塞其他告警通道。
        futures::stream::iter(channels.into_iter().enumerate())
            .for_each_concurrent(DISPATCH_CONCURRENCY, |(idx, ch)| async move {
                self.dispatch_channel(idx, &ch, event, payload).await;
            })
            .await;
    }

    async fn dispatch_channel(&self, idx: usize, ch: &Value, event: &str, payload: &Value) {
        let kind = ch.get("type").and_then(Value::as_str).unwrap_or("");
        if kind != "webhook" && kind != "email" {
            return;
        }
        let subscribed = ch
            .get("events")
            .and_then(Value::as_array)
            .is_some_and(|evs| evs.iter().any(|e| e.as_str() == Some(event)));
        if !subscribed {
            return;
        }
        let interval = ch
            .get("min_interval_secs")
            .and_then(Value::as_i64)
            .filter(|v| *v > 0)
            .unwrap_or(DEFAULT_MIN_INTERVAL_SECS);
        let claim = uuid::Uuid::new_v4().to_string();
        if !self.claim(idx, event, &claim).await {
            return;
        }
        let payload = notification_payload(ch, event, payload);
        let at = chrono::Utc::now().to_rfc3339();
        if kind == "email" {
            let success = tokio::time::timeout(
                Duration::from_mins(1),
                self.send_email(ch, event, &at, &payload),
            )
            .await
            .unwrap_or(false);
            self.finish_claim(idx, event, &claim, interval, success)
                .await;
            return;
        }
        let Some(url) = ch.get("url").and_then(Value::as_str) else {
            self.finish_claim(idx, event, &claim, interval, false).await;
            return;
        };
        if let Err(error) = okapi_kernel::ssrf::validate_url(&self.pg, url).await {
            tracing::error!(event, channel=idx, code = %error.code, "notification URL rejected; configure ssrf_policy for private deployments");
            if self.mute_acquire(idx, "ssrf_rejected_audit", 86400).await {
                let detail = serde_json::json!({"channel_index":idx,"event":event,"error_code":error.code,"reason":error.param});
                if let Err(error) = okapi_store::admin::record_audit(
                    &self.pg,
                    "worker",
                    "notification.url_rejected",
                    &idx.to_string(),
                    detail,
                )
                .await
                {
                    tracing::error!(%error,"blocked notification audit could not be persisted");
                }
            }
            self.finish_claim(idx, event, &claim, interval, false).await;
            return;
        }
        let body = serde_json::json!({"event":event,"at":at,"payload":payload}).to_string();
        let mut request = self
            .http
            .post(url)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .timeout(SEND_TIMEOUT);
        request = signed_webhook(request, ch, &at, &body);
        let success = match request.body(body).send().await {
            Ok(resp) if resp.status().is_success() => true,
            Ok(resp) => {
                tracing::warn!(event,channel=idx,status=%resp.status(),"notification webhook rejected");
                false
            }
            Err(_) => {
                tracing::warn!(event, channel = idx, "notification webhook failed");
                false
            }
        };
        self.finish_claim(idx, event, &claim, interval, success)
            .await;
    }

    /// email 通道：`to` 数组逐个投递（一封一收件人，收件人互不可见，有界并发）；
    /// `lang` 选模板语言（缺省 en）；SMTP 未配置只打一条日志。
    async fn send_email(&self, ch: &Value, event: &str, at: &str, payload: &Value) -> bool {
        let recipients: Vec<&str> = ch
            .get("to")
            .and_then(Value::as_array)
            .map(|arr| arr.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        if recipients.is_empty() {
            return false;
        }
        let mailer = match okapi_kernel::mail::Mailer::from_pg_with_key(
            &self.pg,
            self.master_key.as_deref(),
        )
        .await
        {
            Ok(m) => m,
            Err(okapi_kernel::mail::MailError::NotConfigured) => {
                tracing::warn!(event, "email 通知通道跳过：SMTP 未配置");
                return false;
            }
            Err(error) => {
                tracing::error!(event, %error, "email 通知通道跳过：SMTP 配置读取失败");
                return false;
            }
        };
        let lang = okapi_kernel::mail::templates::Lang::resolve(
            ch.get("lang").and_then(Value::as_str),
            None,
        );
        let site = match store::site_name(&self.pg).await {
            Ok(site) => site,
            Err(error) => {
                tracing::error!(event, %error, "notification site name could not be read");
                return false;
            }
        }
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "Okapi".to_owned());
        let all_ok = AtomicBool::new(true);
        let mailer = &mailer;
        let site = &site;
        let all_ok_ref = &all_ok;
        futures::stream::iter(recipients)
            .for_each_concurrent(EMAIL_RECIPIENT_CONCURRENCY, |to| async move {
                let mail =
                    okapi_kernel::mail::templates::event_notice(lang, site, to, event, at, payload);
                if let Err(err) = mailer.send(mail).await {
                    all_ok_ref.store(false, Ordering::Relaxed);
                    tracing::warn!(event, to, error = %err, "通知邮件发送失败");
                }
            })
            .await;
        all_ok.load(Ordering::Relaxed)
    }

    async fn claim(&self, idx: usize, event: &str, owner: &str) -> bool {
        let key = format!("notify:mute:{idx}:{event}");
        let result: Result<Option<String>, _> = self
            .redis
            .set(
                key,
                owner,
                Some(Expiration::EX(120)),
                Some(SetOptions::NX),
                false,
            )
            .await;
        result.map_or(true, |r| r.is_some())
    }
    async fn finish_claim(
        &self,
        idx: usize,
        event: &str,
        owner: &str,
        interval: i64,
        success: bool,
    ) {
        static SCRIPT: CachedScript = CachedScript::new(
            "if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end if ARGV[2]=='1' then redis.call('SET',KEYS[1],'sent','EX',ARGV[3]) else redis.call('DEL',KEYS[1]) end return 1",
        );
        let _: Result<i64, _> = SCRIPT
            .eval(
                &self.redis,
                vec![format!("notify:mute:{idx}:{event}")],
                vec![
                    owner.to_owned(),
                    if success { "1" } else { "0" }.to_owned(),
                    interval.to_string(),
                ],
            )
            .await;
    }

    /// 频率闸：NX 抢占成功 = 允许发送；静默期内返回 false。Redis 故障放行。
    async fn mute_acquire(&self, idx: usize, event: &str, interval_secs: i64) -> bool {
        let key = format!("notify:mute:{idx}:{event}");
        let set: Result<Option<String>, _> = self
            .redis
            .set(
                &key,
                "1",
                Some(Expiration::EX(interval_secs)),
                Some(SetOptions::NX),
                false,
            )
            .await;
        // NX 抢到 = Ok(Some("OK"))；静默期内（键已存在）= Ok(None)
        match set {
            Ok(reply) => reply.is_some(),
            Err(_) => true,
        }
    }
}

fn signed_webhook(
    mut request: reqwest::RequestBuilder,
    ch: &Value,
    at: &str,
    body: &str,
) -> reqwest::RequestBuilder {
    if let Some(secret) = ch
        .get("secret")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        use hmac::{Hmac, KeyInit, Mac};
        if let Ok(mut mac) = Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes()) {
            mac.update(at.as_bytes());
            mac.update(b".");
            mac.update(body.as_bytes());
            request = request.header("x-okapi-timestamp", at).header(
                "x-okapi-signature",
                format!("sha256={}", hex::encode(mac.finalize().into_bytes())),
            );
        }
    }
    request
}

fn notification_payload(ch: &Value, event: &str, payload: &Value) -> Value {
    let mut payload = payload.clone();
    if event == "balance_low"
        && ch.get("include_balances").and_then(Value::as_bool) != Some(true)
        && let Some(users) = payload.get_mut("users").and_then(Value::as_array_mut)
    {
        for user in users {
            if let Some(user) = user.as_object_mut() {
                user.remove("balance_micro");
            }
        }
    }
    payload
}

/// 余额低于阈值的用户扫描（settings.balance_low_threshold_micro，缺省 0=关闭）。
/// 返回 (user_id, balance_micro) 列表（上限 20，防 payload 膨胀）；
/// 按余额降序：优先展示尚有余额但将耗尽的用户（0 余额沉睡用户排后）。
/// 同额再按 id 降序兜底排序：没有 tie-break 时 `LIMIT 20` 从同额用户里取谁由 PG 自由决定，
/// 同一批数据两次轮询能给出不同的 20 个人，通知收件人随机漂移。
pub async fn scan_balance_low(pg: &PgPool) -> anyhow::Result<Vec<(i64, i64)>> {
    let threshold = store::balance_low_threshold_micro(pg).await?;
    if threshold <= 0 {
        return Ok(Vec::new());
    }
    Ok(store::list_low_balance_users(pg, threshold, 20).await?)
}

/// 扫一轮低余额并派发 `balance_low`；阈值关闭或无人低于阈值时不吵。
///
/// 载荷在这里拼而不是在 worker 主循环的 `select!` 臂里：拼在循环里的话，用例只能照抄一份
/// `json!` 自娱自乐，字段改坏了照样绿（`margin_breaker` 同理，见 `margin_breaker::evaluate_and_notify`）。
pub async fn balance_low_and_notify(pg: &PgPool, notifier: &Notifier) -> anyhow::Result<usize> {
    let low = scan_balance_low(pg).await?;
    if low.is_empty() {
        return Ok(0);
    }
    let users: Vec<Value> = low
        .iter()
        .map(|(id, bal)| serde_json::json!({ "user_id": id, "balance_micro": bal }))
        .collect();
    notifier
        .dispatch("balance_low", &serde_json::json!({ "users": users }))
        .await;
    Ok(low.len())
}

/// 需要人工处理的两条队列：统计投递死信（`dlq_backlog`）与结算 journal 隔离区
/// （`settlement_quarantine`）。两者都不会自己消失，此前只有日志，没人会被叫醒。
/// 非零就派发，重复提醒由通道的 `min_interval_secs` 节流。
pub async fn manual_queues_and_notify(
    pg: &PgPool,
    redis: &Client,
    notifier: &Notifier,
) -> anyhow::Result<(i64, i64)> {
    use fred::interfaces::HashesInterface;
    let dlq = store::pending_dlq_count(pg).await?;
    if dlq > 0 {
        notifier
            .dispatch("dlq_backlog", &serde_json::json!({ "pending": dlq }))
            .await;
    }
    let quarantined: i64 = redis
        .hlen(okapi_engine::settlement_retry::QUARANTINE)
        .await?;
    if quarantined > 0 {
        notifier
            .dispatch(
                "settlement_quarantine",
                &serde_json::json!({ "quarantined": quarantined }),
            )
            .await;
    }
    Ok((dlq, quarantined))
}

/// 冷却和凭证失效共用 `channel_cooldown` 订阅与频率闸；人工 banned 不告警。
pub async fn channel_cooldown_and_notify(pg: &PgPool, notifier: &Notifier) -> anyhow::Result<i64> {
    let cooling = count_cooling_keys(pg).await?;
    if cooling > 0 {
        let keys = store::sample_cooling_key_ids(pg, 20).await?;
        notifier
            .dispatch(
                "channel_cooldown",
                &serde_json::json!({ "count": cooling, "channel_key_ids": keys }),
            )
            .await;
    }
    Ok(cooling)
}

/// 当前处于冷却/受限/凭证失效状态的 key 数（channel_cooldown 事件源）。
pub async fn count_cooling_keys(pg: &PgPool) -> anyhow::Result<i64> {
    Ok(store::count_cooling_keys(pg).await?)
}
