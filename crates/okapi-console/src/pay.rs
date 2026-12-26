//! 自助充值支付闭环（IMPLEMENTATION §11.2 / §13-M4）：
//! - epay 聚合（MD5 签名跳转 + 异步回调）
//! - Stripe Checkout（session 外呼 + webhook 验签）
//! - 官方支付宝直连（RSA2 电脑网站跳转 / 当面付扫码 + 异步通知验签）
//! - 官方微信支付 v3 直连（Native 扫码 + 异步回调 RSA-SHA256 验签 & AEAD_AES_256_GCM 解密）
//!
//! 回调幂等 = recharge_orders 状态机单向（0→1 行级原子恰一次）→ credit
//! （event_type=recharge，actor=system:payment）。
//!
//! settings：
//!   payment_epay   = {gateway_url, pid, key, usd_to_cny_milli?=7000}
//!   payment_stripe = {secret_key, webhook_secret, api_base?=https://api.stripe.com}
//!   payment_alipay = {app_id, private_key, alipay_public_key, product?="page"|"f2f", gateway_url?, usd_to_cny_milli?=7000}
//!   payment_wechat = {mchid, appid, serial_no, private_key, api_v3_key, platform_serial?, platform_public_key, api_base?, usd_to_cny_milli?=7000}

use crate::console_auth::authenticate;
use axum::Json;
use axum::extract::{RawQuery, State};
use axum::http::{HeaderMap, StatusCode};
use md5::{Digest as Md5Digest, Md5};
use okapi_kernel::error::AppError;
use okapi_kernel::extract::Json as ExtractJson;
use okapi_kernel::state::CoreState;
use okapi_providers::PassUpstream;
use okapi_providers::custom_pass::PassRequest;
use okapi_store::payments::Acceptance;
use rand::RngExt;
use rand::distr::Alphanumeric;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Connection;
use std::collections::BTreeMap;

mod alipay;
mod crypto;
mod validation;
mod wechat;

const MIN_TOPUP_MICRO: i64 = 1_000_000; // $1 起充
/// 每用户每分钟最多下几单（钱包充值与订阅购买合计）。Stripe 每单都要调一次外部 API 建会话，
/// 不设限时任何登录用户都能拿本站的商户账号刷 API。
const ORDERS_PER_MINUTE: i64 = 10;
/// 24 小时内未支付订单上限：未支付订单不会自动作废，不设上限时订单表可以被无限灌入。
const MAX_PENDING_ORDERS: i64 = 20;

// ---- 配置 ----

#[derive(Deserialize)]
struct EpayCfg {
    gateway_url: String,
    pid: String,
    key: String,
    #[serde(default = "default_rate")]
    usd_to_cny_milli: i64,
}

/// 站点地址：没配返回 None，配了但不合法照样报错（与 OAuth / 找回密码同一校验）。
async fn optional_site_url(state: &CoreState) -> Result<Option<String>, AppError> {
    match super::auth_web::site_base_url(state).await {
        Ok(site) => Ok(Some(site)),
        Err(error) if error.param.as_deref() == Some("site_url_required") => Ok(None),
        Err(error) => Err(error),
    }
}

fn default_rate() -> i64 {
    7000
}

#[derive(Deserialize)]
struct StripeCfg {
    secret_key: String,
    webhook_secret: String,
    #[serde(default)]
    api_base: Option<String>,
}

/// 查询站点已完整配置的支付网关列表（供 `/api/me` 告知门户端只展示可用方式）。
pub async fn configured_gateways(state: &CoreState) -> Vec<&'static str> {
    let (alipay_raw, wechat_raw, epay_raw, stripe_raw) = tokio::join!(
        state.setting_cached("payment_alipay"),
        state.setting_cached("payment_wechat"),
        state.setting_cached("payment_epay"),
        state.setting_cached("payment_stripe"),
    );
    let mut out = Vec::with_capacity(4);
    if alipay_raw
        .as_ref()
        .as_ref()
        .is_some_and(alipay::is_configured)
    {
        out.push("alipay");
    }
    if wechat_raw
        .as_ref()
        .as_ref()
        .is_some_and(wechat::is_configured)
    {
        out.push("wechat");
    }
    if epay_raw.as_ref().as_ref().is_some_and(epay_configured) {
        out.push("epay");
    }
    if stripe_raw.as_ref().as_ref().is_some_and(stripe_configured) {
        out.push("stripe");
    }
    out
}

fn epay_configured(raw: &Value) -> bool {
    let Ok(cfg) = serde_json::from_value::<EpayCfg>(raw.clone()) else {
        return false;
    };
    !cfg.gateway_url.trim().is_empty() && !cfg.pid.trim().is_empty() && !cfg.key.trim().is_empty()
}

fn stripe_configured(raw: &Value) -> bool {
    let Ok(cfg) = serde_json::from_value::<StripeCfg>(raw.clone()) else {
        return false;
    };
    !cfg.secret_key.trim().is_empty() && !cfg.webhook_secret.trim().is_empty()
}

async fn load_cfg<T: serde::de::DeserializeOwned>(
    state: &CoreState,
    key: &str,
) -> Result<T, AppError> {
    let raw = state
        .setting_fresh(key)
        .await?
        .filter(|v| !v.is_null())
        .ok_or_else(|| AppError::new(StatusCode::NOT_IMPLEMENTED, "payment_not_configured"))?;
    serde_json::from_value(raw).map_err(|_| AppError::internal())
}

// ---- 金额换算（纯整数，禁浮点） ----

/// Convert micro-USD and a milli exchange rate directly to cents. The wider
/// integer intermediate avoids saturation; round once, upwards, at the cent.
fn quote_cents(micro: i64, rate_milli: i64) -> Result<i128, AppError> {
    if rate_milli <= 0 {
        return Err(AppError::bad_request().with_param("usd_to_cny_milli"));
    }
    i128::from(micro)
        .checked_mul(i128::from(rate_milli))
        .and_then(|amount| amount.checked_add(9_999_999))
        .map(|amount| amount / 10_000_000)
        // recharge_orders.pay_amount is NUMERIC(12,2). Reject outside its
        // range before creating an order; never truncate the amount to fit.
        .filter(|cents| (1..=999_999_999_999).contains(cents))
        .ok_or_else(|| AppError::bad_request().with_param("amount_micro"))
}
fn decimal_cents(cents: i128) -> String {
    format!("{}.{:02}", cents / 100, cents % 100)
}

// ---- epay 签名（协议既定 MD5：ASCII 升序拼 k=v& + key） ----

fn epay_sign<K: AsRef<str> + Ord>(params: &BTreeMap<K, String>, key: &str) -> String {
    let mut buf = String::new();
    for (k, v) in params {
        let k = k.as_ref();
        if v.is_empty() || k == "sign" || k == "sign_type" {
            continue;
        }
        if !buf.is_empty() {
            buf.push('&');
        }
        buf.push_str(k);
        buf.push('=');
        buf.push_str(v);
    }
    buf.push_str(key);
    hex::encode(Md5::digest(buf.as_bytes()))
}

// ---- 下单 ----

#[derive(Deserialize)]
pub struct TopupReq {
    pub amount_micro: i64,
    /// epay | stripe | alipay | wechat
    pub gateway: String,
}

/// POST /api/me/topup：创建钱包充值订单并返回支付跳转信息。
pub async fn topup(
    State(state): State<CoreState>,
    State(pass): State<PassUpstream>,
    headers: HeaderMap,
    ExtractJson(req): ExtractJson<TopupReq>,
) -> Result<Json<Value>, AppError> {
    let key = authenticate(&state, &headers).await?;
    if req.amount_micro < MIN_TOPUP_MICRO {
        return Err(AppError::bad_request().with_param("amount_micro"));
    }
    let order = place_order(
        &state,
        &pass,
        key.user_id,
        req.amount_micro,
        &req.gateway,
        None,
        "okapi_topup",
    )
    .await?;
    Ok(Json(order))
}

/// 下单公共体（钱包充值与订阅购买共用，§11.28）：建 `recharge_orders` 行 + 网关跳转信息。
/// `plan_id` 非空 = 订阅购买单（`amount_micro` 为售价快照，回调激活订阅而不入钱包）。
/// `item_name` 是支付页上的商品名，按表单协议编码。
// 双网关下单线性分支，拆分割裂订单时序
#[allow(clippy::too_many_lines)]
pub async fn place_order(
    state: &CoreState,
    pass: &PassUpstream,
    user_id: i64,
    amount_micro: i64,
    gateway: &str,
    plan: Option<&okapi_store::subscriptions::SubPlan>,
    item_name: &str,
) -> Result<Value, AppError> {
    if !(1..=okapi_ledger::holds::MAXIMUM_MICROS).contains(&amount_micro) {
        return Err(AppError::bad_request().with_param("amount_micro"));
    }
    if state
        .sched
        .crit_rate_incr("place_order", &format!("user:{user_id}"))
        .await
        > ORDERS_PER_MINUTE
    {
        return Err(AppError::new(
            StatusCode::TOO_MANY_REQUESTS,
            okapi_api::codes::RATE_LIMITED,
        )
        .with_param("place_order"));
    }
    let pending: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM recharge_orders
         WHERE user_id = $1 AND status = 0 AND created_at > now() - interval '1 day'",
    )
    .bind(user_id)
    .fetch_one(&state.pg)
    .await
    .map_err(okapi_store::StoreError::from)?;
    if pending >= MAX_PENDING_ORDERS {
        return Err(AppError::new(
            StatusCode::TOO_MANY_REQUESTS,
            "too_many_pending_orders",
        ));
    }
    let order_no = format!(
        "okp{}{}",
        chrono::Utc::now().format("%Y%m%d%H%M%S"),
        rand::rng()
            .sample_iter(&Alphanumeric)
            .take(8)
            .map(char::from)
            .collect::<String>()
    );

    // 付完款回到哪一页、epay 往哪儿回调：都按站点地址（`site_url`）拼，不看请求头
    let page = if plan.is_some() {
        "/portal/plans"
    } else {
        "/portal/topup"
    };
    match gateway {
        "epay" => {
            // 没配站点地址时不带这两项，沿用商户后台里配的回调（此前的行为）；配了就显式带上
            let site = optional_site_url(state).await?;
            let cfg: EpayCfg = load_cfg(state, "payment_epay").await?;
            let money = decimal_cents(quote_cents(amount_micro, cfg.usd_to_cny_milli)?);
            okapi_store::admin::create_recharge_order(
                &state.pg,
                okapi_store::admin::NewOrder {
                    order_no: &order_no,
                    user_id,
                    amount_micro,
                    gateway: "epay",
                    pay_amount: &money,
                    currency: "CNY",
                    merchant_id: Some(&cfg.pid),
                    plan_id: plan.map(|p| p.id),
                    subscription_snapshot: plan
                        .map(serde_json::to_value)
                        .transpose()
                        .map_err(|_| AppError::internal())?,
                },
            )
            .await?;
            let mut params: BTreeMap<&str, String> = BTreeMap::new();
            params.insert("pid", cfg.pid.clone());
            params.insert("type", "alipay".to_owned());
            params.insert("out_trade_no", order_no.clone());
            params.insert("name", item_name.to_owned());
            params.insert("money", money.clone());
            if let Some(site) = &site {
                params.insert("notify_url", format!("{site}/pay/callback/epay"));
                params.insert("return_url", format!("{site}{page}"));
            }
            let sign = epay_sign(&params, &cfg.key);
            // 前端以表单/查询串提交给 epay 网关：签过名的参数原样给出，再加签名
            let mut fields: serde_json::Map<String, Value> = params
                .iter()
                .map(|(k, v)| ((*k).to_owned(), json!(v)))
                .collect();
            fields.insert("sign".into(), json!(sign));
            fields.insert("sign_type".into(), json!("MD5"));
            Ok(json!({
                "order_no": order_no,
                "gateway": "epay",
                "pay_url": cfg.gateway_url,
                "params": fields,
            }))
        }
        "stripe" => {
            let cfg: StripeCfg = load_cfg(state, "payment_stripe").await?;
            // Checkout 付完 / 取消后浏览器要回到本站：没有站点地址就没有可回的地方，下单前就拒
            let site = super::auth_web::site_base_url(state).await?;
            let success_url = format!("{site}{page}?payment=success");
            let cancel_url = format!("{site}{page}?payment=cancelled");
            let cents = quote_cents(amount_micro, 1000)?;
            let usd = decimal_cents(cents);
            okapi_store::admin::create_recharge_order(
                &state.pg,
                okapi_store::admin::NewOrder {
                    order_no: &order_no,
                    user_id,
                    amount_micro,
                    gateway: "stripe",
                    pay_amount: &usd,
                    currency: "USD",
                    merchant_id: None,
                    plan_id: plan.map(|p| p.id),
                    subscription_snapshot: plan
                        .map(serde_json::to_value)
                        .transpose()
                        .map_err(|_| AppError::internal())?,
                },
            )
            .await?;
            // 分整数（Stripe unit_amount 为最小货币单位）
            let mut form = reqwest::Url::parse("https://checkout.invalid")
                .map_err(|_| AppError::internal())?;
            form.query_pairs_mut().extend_pairs([
                ("mode", "payment"),
                ("success_url", success_url.as_str()),
                ("cancel_url", cancel_url.as_str()),
                ("metadata[order_no]", &order_no),
                ("line_items[0][quantity]", "1"),
                ("line_items[0][price_data][currency]", "usd"),
                ("line_items[0][price_data][unit_amount]", &cents.to_string()),
                ("line_items[0][price_data][product_data][name]", item_name),
            ]);
            let body = form.query().ok_or_else(AppError::internal)?.to_owned();
            let api = cfg
                .api_base
                .as_deref()
                .unwrap_or("https://api.stripe.com")
                .trim_end_matches('/')
                .to_owned();
            if let Err(err) = okapi_kernel::ssrf::validate_url(&state.pg, &api).await {
                let _ = okapi_store::payments::cancel_failed_order(&state.pg, &order_no).await;
                return Err(err);
            }
            let resp = pass
                .probe(PassRequest {
                    method: axum::http::Method::POST,
                    url: format!("{api}/v1/checkout/sessions"),
                    auth_header: "authorization".to_owned(),
                    auth_value: format!("Bearer {}", cfg.secret_key),
                    content_type: Some("application/x-www-form-urlencoded".to_owned()),
                    body: bytes::Bytes::from(body),
                    proxy_url: None,
                    extra_headers: vec![("idempotency-key".to_owned(), order_no.clone())],
                })
                .await;
            let session = match validation::read_pass_json(resp).await {
                Ok(session) => session,
                Err(err) => {
                    let _ = okapi_store::payments::cancel_failed_order(&state.pg, &order_no).await;
                    return Err(err);
                }
            };
            let (session_id, pay_url) = match validation::checkout_response(&session) {
                Ok(pair) => pair,
                Err(err) => {
                    let _ = okapi_store::payments::cancel_failed_order(&state.pg, &order_no).await;
                    return Err(err);
                }
            };
            if !okapi_store::payments::bind_checkout(&state.pg, &order_no, session_id).await? {
                let _ = okapi_store::payments::cancel_failed_order(&state.pg, &order_no).await;
                return Err(validation::gateway_error());
            }
            Ok(json!({
                "order_no": order_no,
                "gateway": "stripe",
                "pay_url": pay_url,
                "session_id": session_id,
            }))
        }
        "alipay" => {
            alipay::create_order(
                state,
                pass,
                user_id,
                amount_micro,
                &order_no,
                plan,
                item_name,
                page,
            )
            .await
        }
        "wechat" => {
            wechat::create_order(
                state,
                pass,
                user_id,
                amount_micro,
                &order_no,
                plan,
                item_name,
            )
            .await
        }
        _ => Err(AppError::bad_request().with_param("gateway")),
    }
}

// ---- 核销共用 ----

// rustfmt 展开后过了 100 行（原先靠写得紧凑压在上限内）；拆分留到改这里的时候做
#[allow(clippy::too_many_lines)]
async fn settle_paid_order(
    state: &CoreState,
    order_no: &str,
    proof: &okapi_store::payments::PaymentProof<'_>,
) -> Result<bool, AppError> {
    let Some(user_id) = sqlx::query_scalar!(
        "SELECT user_id FROM recharge_orders WHERE order_no=$1",
        order_no
    )
    .fetch_optional(&state.pg)
    .await
    .map_err(okapi_store::StoreError::from)?
    else {
        return Err(AppError::new(StatusCode::NOT_FOUND, "not_found").with_param("order_no"));
    };
    let mut guard = okapi_ledger::holds::UserGuard::acquire(&state.pg, user_id).await?;
    let mut tx = guard
        .connection()?
        .begin()
        .await
        .map_err(okapi_store::StoreError::from)?;
    let order = match okapi_store::payments::accept_in_tx(&mut tx, order_no, proof).await? {
        Acceptance::Applied(order) => order,
        Acceptance::Duplicate => return Ok(false),
        Acceptance::Missing => {
            return Err(AppError::new(StatusCode::NOT_FOUND, "not_found").with_param("order_no"));
        }
        Acceptance::Mismatch(field) => return Err(AppError::bad_request().with_param(field)),
        Acceptance::Conflict(field) => {
            return Err(AppError::new(StatusCode::CONFLICT, "bad_request").with_param(field));
        }
        Acceptance::AwaitingSession => {
            return Err(
                AppError::new(StatusCode::SERVICE_UNAVAILABLE, "payment_gateway_error")
                    .with_param("session_id"),
            );
        }
    };
    let trade_no = proof.trade_no;
    let user_id = order.user_id;
    let amount_micro = order.amount_micro;
    if order.plan_id.is_some() {
        let plan: okapi_store::subscriptions::SubPlan =
            serde_json::from_value(order.subscription_snapshot.ok_or_else(AppError::internal)?)
                .map_err(|_| AppError::internal())?;
        let id = okapi_ledger::subscriptions::enqueue(
            &mut tx,
            user_id,
            &plan,
            &format!("purchase:{order_no}"),
            "system:payment",
            true,
        )
        .await?;
        let reward = aff_reward_in_tx(state, &mut tx, user_id, amount_micro, order_no).await;
        tx.commit().await.map_err(okapi_store::StoreError::from)?;
        okapi_ledger::subscriptions::finish(&mut guard, &state.ledger, user_id, id).await;
        drop(guard);
        crate::console_auth::invalidate_user_auth(state, user_id).await;
        finish_aff_reward(state, reward).await;
        audit_settled(
            state,
            order_no,
            user_id,
            amount_micro,
            proof,
            json!({"kind": "subscription", "plan_id": order.plan_id}),
        )
        .await;
        return Ok(true);
    }
    let amount = okapi_domain::Money::from_micros(amount_micro);
    let operation_id = okapi_ledger::transfers::credit_in_tx(
        &mut tx,
        user_id,
        amount,
        "recharge",
        "system:payment",
        json!({"tags": ["recharge"], "order_no": order_no, "trade_no": trade_no}),
    )
    .await?;
    let reward = aff_reward_in_tx(state, &mut tx, user_id, amount_micro, order_no).await;
    tx.commit().await.map_err(okapi_store::StoreError::from)?;
    let receipt = okapi_ledger::transfers::finish(
        &mut guard,
        &state.ledger,
        user_id,
        operation_id,
        okapi_ledger::Pool::Wallet,
    )
    .await;
    drop(guard);
    finish_aff_reward(state, reward).await;
    audit_settled(
        state,
        order_no,
        user_id,
        amount_micro,
        proof,
        json!({"kind": "wallet", "operation_id": receipt.operation_id}),
    )
    .await;
    tracing::info!(
        order_no,
        user_id,
        amount_micro,
        balance_after = ?receipt.balance_after.map(okapi_domain::Money::as_micros),
        operation_id = %receipt.operation_id,
        "充值入账"
    );
    Ok(true)
}

async fn audit_settled(
    state: &CoreState,
    order_no: &str,
    user_id: i64,
    amount_micro: i64,
    proof: &okapi_store::payments::PaymentProof<'_>,
    mut extra: Value,
) {
    if let Some(obj) = extra.as_object_mut() {
        obj.insert("user_id".into(), json!(user_id));
        obj.insert("gateway".into(), json!(proof.gateway));
        obj.insert("trade_no".into(), json!(proof.trade_no));
        obj.insert("currency".into(), json!(proof.currency));
        obj.insert("amount_minor".into(), json!(proof.amount_minor));
        obj.insert("amount_micro".into(), json!(amount_micro));
    }
    super::audit::record_event(
        state,
        "system:payment",
        "payment.settled",
        order_no,
        extra,
        None,
    )
    .await;
}

// ---- epay 异步回调（GET 查询串，验 MD5，应答纯文本 "success"） ----

pub async fn epay_callback(
    State(state): State<CoreState>,
    RawQuery(query): RawQuery,
) -> Result<String, AppError> {
    let cfg: EpayCfg = load_cfg(&state, "payment_epay").await?;
    let params = validation::epay_params(query.as_deref().unwrap_or_default())?;
    validation::epay_signature(&params, &cfg.key)?;
    if params.get("trade_status").map(String::as_str) != Some("TRADE_SUCCESS") {
        return Ok("success".to_owned());
    }
    let order_no = validation::required(&params, "out_trade_no", 64)?;
    let trade_no = validation::required(&params, "trade_no", 128)?;
    let merchant_id = validation::required(&params, "pid", 128)?;
    if merchant_id != cfg.pid {
        return Err(AppError::bad_request().with_param("pid"));
    }
    let amount_minor = validation::money_minor(validation::required(&params, "money", 32)?)?;
    settle_paid_order(
        &state,
        order_no,
        &okapi_store::payments::PaymentProof {
            gateway: "epay",
            merchant_id,
            trade_no,
            currency: "CNY",
            amount_minor,
        },
    )
    .await?;
    Ok("success".to_owned())
}

/// Stripe validates the raw body before decoding; delayed payment methods are
/// fulfilled on async success, never merely because Checkout was completed.
pub async fn stripe_webhook(
    State(state): State<CoreState>,
    headers: HeaderMap,
    body: bytes::Bytes,
) -> Result<Json<Value>, AppError> {
    let cfg: StripeCfg = load_cfg(&state, "payment_stripe").await?;
    let mut signature_headers = headers.get_all("stripe-signature").iter();
    let signature = signature_headers
        .next()
        .and_then(|v| v.to_str().ok())
        .filter(|_| signature_headers.next().is_none())
        .ok_or_else(|| AppError::bad_request().with_param("stripe_signature"))?;
    validation::stripe_signature(signature, &body, &cfg.webhook_secret)?;
    if let Some(session) = validation::paid_session(&body)? {
        settle_paid_order(
            &state,
            &session.metadata.order_no,
            &okapi_store::payments::PaymentProof {
                gateway: "stripe",
                merchant_id: "",
                trade_no: &session.id,
                currency: &session.currency,
                amount_minor: session.amount_total,
            },
        )
        .await?;
    }
    Ok(Json(json!({"received": true})))
}

/// POST /pay/callback/alipay：官方支付宝 RSA2 异步通知，验签与商户绑定核对后幂等入账，返回纯文本 `success`。
pub async fn alipay_callback(
    State(state): State<CoreState>,
    body: bytes::Bytes,
) -> Result<String, AppError> {
    alipay::handle_callback(&state, &body).await
}

/// POST /pay/callback/wechat：官方微信支付 v3 异步通知，验签与 AEAD_AES_256_GCM 解密后幂等入账。
pub async fn wechat_callback(
    State(state): State<CoreState>,
    headers: HeaderMap,
    body: bytes::Bytes,
) -> Result<Json<Value>, AppError> {
    Ok(Json(
        wechat::handle_callback(&state, &headers, &body).await?,
    ))
}

/// 返佣已在付款事务里记账、还没落到热账本的那一笔（拿着邀请人的用户锁）。
struct PendingAffReward {
    inviter_id: i64,
    operation_id: uuid::Uuid,
    guard: okapi_ledger::holds::UserGuard,
}

/// 邀请返利（M4 aff）：充值核销成功后给邀请人按 settings.aff_percent_bp（基点）返利。
/// 缺省 0 = 关闭；仅充值触发（兑换码核销不返利，防套利）；失败不阻断充值主流程。
///
/// 返佣与付款**同一个 PG 事务**记账：订单置为已付和邀请人的入账意向一起提交、一起回滚，
/// 提交后再落热账本；落热账本失败或进程这时退出，由 worker 的 `transfers::recover_pending` 补上。
/// 此前在付款提交之后另起一笔入账，失败只留一条 error，进程正好退出时返佣就丢了，也没有任何补救。
///
/// 返佣自身出错（拿不到邀请人的锁、入账失败）只回滚到保存点、记 error，不连累付款本身：
/// 一个坏掉的邀请人账户不能卡住被邀请人的充值。锁的顺序固定是「付款人 → 邀请人」，
/// 邀请关系不成环（邀请人必先注册），不会互等。
async fn aff_reward_in_tx(
    state: &CoreState,
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    invitee: i64,
    amount_micro: i64,
    order_no: &str,
) -> Option<PendingAffReward> {
    // 设置页存的是 JSON 数字；写成数字字符串的也认
    let bp = state
        .setting_fresh("aff_percent_bp")
        .await
        .ok()
        .flatten()
        .and_then(|v| v.as_i64().or_else(|| v.as_str()?.trim().parse().ok()))
        .unwrap_or(0);
    if bp <= 0 {
        return None;
    }
    let inviter_id = sqlx::query_scalar!(
        r#"SELECT inviter_id FROM users WHERE id = $1 AND deleted_at IS NULL"#,
        invitee
    )
    .fetch_optional(&mut **tx)
    .await
    .ok()
    .flatten()
    .flatten()
    .filter(|inviter| *inviter != invitee)?;
    // i128 里乘：单笔上限 2^53 微元 × 1 万基点放不进 i64，saturating 会把大额返利算少
    let reward = i64::try_from(i128::from(amount_micro) * i128::from(bp.min(10_000)) / 10_000)
        .unwrap_or(i64::MAX);
    if reward <= 0 {
        return None;
    }
    let guard = match okapi_ledger::holds::UserGuard::acquire(&state.pg, inviter_id).await {
        Ok(guard) => guard,
        Err(err) => {
            tracing::error!(inviter_id, order_no, error = %err, "aff 返利跳过：拿不到邀请人的账本锁（需核对账本）");
            return None;
        }
    };
    let recorded = async {
        // 嵌套 begin = SAVEPOINT：返佣失败只回滚这一段，付款照常提交
        let mut savepoint = sqlx::Connection::begin(&mut **tx).await?;
        let operation_id = okapi_ledger::transfers::credit_in_tx(
            &mut savepoint,
            inviter_id,
            okapi_domain::Money::from_micros(reward),
            "adjust",
            "system:aff",
            json!({"reason": "aff_reward", "invitee": invitee, "order_no": order_no, "bp": bp}),
        )
        .await?;
        savepoint.commit().await?;
        Ok::<_, okapi_ledger::LedgerError>(operation_id)
    }
    .await;
    match recorded {
        Ok(operation_id) => Some(PendingAffReward {
            inviter_id,
            operation_id,
            guard,
        }),
        Err(err) => {
            tracing::error!(inviter_id, order_no, error = %err, "aff 返利入账失败，付款照常（需核对账本）");
            None
        }
    }
}

/// 付款提交之后把返佣落到邀请人的热账本（`finish` 失败只会留成待恢复，不会丢）。
async fn finish_aff_reward(state: &CoreState, reward: Option<PendingAffReward>) {
    if let Some(PendingAffReward {
        inviter_id,
        operation_id,
        mut guard,
    }) = reward
    {
        okapi_ledger::transfers::finish(
            &mut guard,
            &state.ledger,
            inviter_id,
            operation_id,
            okapi_ledger::Pool::Wallet,
        )
        .await;
    }
}
