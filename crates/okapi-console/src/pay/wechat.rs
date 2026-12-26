//! 官方微信支付 API v3 直连（Native 扫码下单 + 异步回调 RSA-SHA256 验签与 AEAD_AES_256_GCM 解密）。
//!
//! 同时兼容微信支付新版的「微信支付公钥」（`PUB_KEY_ID_*` + `BEGIN PUBLIC KEY`）与旧版
//! 「平台证书」（十六进制序列号 + `BEGIN CERTIFICATE`）。
//!
//! settings `payment_wechat`：
//! `{mchid, appid, serial_no, private_key, api_v3_key, platform_serial?, platform_public_key, api_base?, usd_to_cny_milli?=7000}`

use super::{
    crypto, decimal_cents, default_rate, load_cfg, quote_cents, settle_paid_order, validation,
};
use axum::http::{HeaderMap, StatusCode};
use okapi_kernel::error::AppError;
use okapi_kernel::state::CoreState;
use okapi_providers::PassUpstream;
use okapi_providers::custom_pass::PassRequest;
use rand::RngExt;
use rand::distr::Alphanumeric;
use serde::Deserialize;
use serde_json::{Value, json};

const DEFAULT_API_BASE: &str = "https://api.mch.weixin.qq.com";
const NATIVE_PATH: &str = "/v3/pay/transactions/native";
const MAX_CALLBACK_BYTES: usize = 262_144;
const REPLAY_WINDOW_SECS: u64 = 300;

#[derive(Deserialize)]
pub(super) struct WechatCfg {
    pub mchid: String,
    pub appid: String,
    pub serial_no: String,
    pub private_key: String,
    pub api_v3_key: String,
    #[serde(default)]
    pub platform_serial: Option<String>,
    pub platform_public_key: String,
    #[serde(default)]
    pub api_base: Option<String>,
    #[serde(default = "default_rate")]
    pub usd_to_cny_milli: i64,
}

impl WechatCfg {
    fn api_base(&self) -> &str {
        self.api_base
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_API_BASE)
            .trim_end_matches('/')
    }

    fn validate_basics(&self) -> Result<(), AppError> {
        if !validation::valid_identity(&self.mchid, 64)
            || !validation::valid_identity(&self.appid, 64)
            || !validation::valid_identity(&self.serial_no, 128)
            || self.api_v3_key.len() != 32
        {
            return Err(AppError::internal());
        }
        Ok(())
    }
}

/// 微信支付是否已配置完整（用于 `/api/me` 告知前端展示哪些支付方式）。
pub(super) fn is_configured(raw: &Value) -> bool {
    let Ok(cfg) = serde_json::from_value::<WechatCfg>(raw.clone()) else {
        return false;
    };
    !cfg.mchid.trim().is_empty()
        && !cfg.appid.trim().is_empty()
        && !cfg.serial_no.trim().is_empty()
        && !cfg.private_key.trim().is_empty()
        && cfg.api_v3_key.len() == 32
        && !cfg.platform_public_key.trim().is_empty()
}

/// 生成微信支付 v3 `WECHATPAY2-SHA256-RSA2048` 鉴权头。
fn build_authorization(
    cfg: &WechatCfg,
    private_key: &aws_lc_rs::signature::RsaKeyPair,
    method: &str,
    canonical_path: &str,
    timestamp: i64,
    nonce_str: &str,
    body: &str,
) -> Result<String, AppError> {
    let message = format!("{method}\n{canonical_path}\n{timestamp}\n{nonce_str}\n{body}\n");
    let signature = crypto::rsa_sha256_sign(private_key, message.as_bytes())?;
    Ok(format!(
        "WECHATPAY2-SHA256-RSA2048 mchid=\"{}\",nonce_str=\"{}\",signature=\"{}\",timestamp=\"{}\",serial_no=\"{}\"",
        cfg.mchid, nonce_str, signature, timestamp, cfg.serial_no
    ))
}

fn single_header<'a>(
    headers: &'a HeaderMap,
    name: &'static str,
    max_len: usize,
) -> Result<&'a str, AppError> {
    let mut values = headers.get_all(name).iter();
    let value = values
        .next()
        .and_then(|v| v.to_str().ok())
        .filter(|_| values.next().is_none())
        .map(str::trim)
        .filter(|v| !v.is_empty() && v.len() <= max_len)
        .ok_or_else(|| AppError::bad_request().with_param(name))?;
    Ok(value)
}

struct NativeOrderReq<'a> {
    api: &'a str,
    site: &'a str,
    order_no: &'a str,
    item_name: &'a str,
    total_cents: i64,
}

async fn request_native_code_url(
    pass: &PassUpstream,
    cfg: &WechatCfg,
    private_key: &aws_lc_rs::signature::RsaKeyPair,
    req: NativeOrderReq<'_>,
) -> Result<String, AppError> {
    let url = format!("{}{NATIVE_PATH}", req.api);
    let parsed_url = reqwest::Url::parse(&url).map_err(|_| AppError::internal())?;
    let canonical_path = match parsed_url.query() {
        Some(q) => format!("{}?{q}", parsed_url.path()),
        None => parsed_url.path().to_owned(),
    };
    let notify_url = format!("{}/pay/callback/wechat", req.site);
    let body = json!({
        "appid": cfg.appid,
        "mchid": cfg.mchid,
        "description": req.item_name,
        "out_trade_no": req.order_no,
        "notify_url": notify_url,
        "amount": {
            "total": req.total_cents,
            "currency": "CNY",
        },
    })
    .to_string();
    let timestamp = chrono::Utc::now().timestamp();
    let nonce_str: String = rand::rng()
        .sample_iter(&Alphanumeric)
        .take(32)
        .map(char::from)
        .collect();
    let auth = build_authorization(
        cfg,
        private_key,
        "POST",
        &canonical_path,
        timestamp,
        &nonce_str,
        &body,
    )?;

    let resp = pass
        .probe(PassRequest {
            method: axum::http::Method::POST,
            url,
            auth_header: "authorization".to_owned(),
            auth_value: auth,
            content_type: Some("application/json".to_owned()),
            body: bytes::Bytes::from(body),
            proxy_url: None,
            extra_headers: vec![
                ("accept".to_owned(), "application/json".to_owned()),
                ("user-agent".to_owned(), "okapi-payment/1.0".to_owned()),
            ],
        })
        .await;
    let payload = validation::read_pass_json(resp).await?;
    payload
        .get("code_url")
        .and_then(Value::as_str)
        .filter(|u| validation::valid_qr_url(u, &["weixin", "https"]))
        .map(str::to_owned)
        .ok_or_else(validation::gateway_error)
}

pub(super) async fn create_order(
    state: &CoreState,
    pass: &PassUpstream,
    user_id: i64,
    amount_micro: i64,
    order_no: &str,
    plan: Option<&okapi_store::subscriptions::SubPlan>,
    item_name: &str,
) -> Result<Value, AppError> {
    let cfg: WechatCfg = load_cfg(state, "payment_wechat").await?;
    cfg.validate_basics()?;
    let private_key = crypto::parse_rsa_private_key(&cfg.private_key)?;
    // 提前校验平台公钥/证书格式，避免建出无法核销的订单
    let _ = crypto::parse_rsa_public_key_pkcs1(&cfg.platform_public_key)?;
    let site = super::super::auth_web::site_base_url(state).await?;
    let api = cfg.api_base().to_owned();
    okapi_kernel::ssrf::validate_url(&state.pg, &api).await?;

    let cents = quote_cents(amount_micro, cfg.usd_to_cny_milli)?;
    let total =
        i64::try_from(cents).map_err(|_| AppError::bad_request().with_param("amount_micro"))?;
    let money = decimal_cents(cents);

    okapi_store::admin::create_recharge_order(
        &state.pg,
        okapi_store::admin::NewOrder {
            order_no,
            user_id,
            amount_micro,
            gateway: "wechat",
            pay_amount: &money,
            currency: "CNY",
            merchant_id: Some(&cfg.mchid),
            plan_id: plan.map(|p| p.id),
            subscription_snapshot: plan
                .map(serde_json::to_value)
                .transpose()
                .map_err(|_| AppError::internal())?,
        },
    )
    .await?;

    let code_url = match request_native_code_url(
        pass,
        &cfg,
        &private_key,
        NativeOrderReq {
            api: &api,
            site: &site,
            order_no,
            item_name,
            total_cents: total,
        },
    )
    .await
    {
        Ok(url) => url,
        Err(err) => {
            let _ = okapi_store::payments::cancel_failed_order(&state.pg, order_no).await;
            return Err(err);
        }
    };

    Ok(json!({
        "order_no": order_no,
        "gateway": "wechat",
        "pay_url": Value::Null,
        "qr_code": code_url,
        "currency": "CNY",
        "pay_amount": money,
    }))
}

#[derive(Deserialize)]
struct NotifyEnvelope {
    event_type: String,
    resource: NotifyResource,
}

#[derive(Deserialize)]
struct NotifyResource {
    algorithm: String,
    ciphertext: String,
    nonce: String,
    #[serde(default)]
    associated_data: Option<String>,
}

#[derive(Deserialize)]
struct DecryptedTransaction {
    appid: String,
    mchid: String,
    out_trade_no: String,
    transaction_id: String,
    trade_state: String,
    amount: TransactionAmount,
}

#[derive(Deserialize)]
struct TransactionAmount {
    total: i64,
    #[serde(default)]
    currency: Option<String>,
}

/// POST /pay/callback/wechat：验头签名与防重放窗 → AES-256-GCM 解密 → 校验商户/金额 → 幂等入账。
pub(super) async fn handle_callback(
    state: &CoreState,
    headers: &HeaderMap,
    body: &bytes::Bytes,
) -> Result<Value, AppError> {
    if body.len() > MAX_CALLBACK_BYTES {
        return Err(AppError::new(StatusCode::PAYLOAD_TOO_LARGE, "bad_request"));
    }
    let cfg: WechatCfg = load_cfg(state, "payment_wechat").await?;
    cfg.validate_basics()?;

    let timestamp_str = single_header(headers, "wechatpay-timestamp", 32)?;
    let ts: i64 = timestamp_str
        .parse()
        .map_err(|_| AppError::bad_request().with_param("wechatpay-timestamp"))?;
    if chrono::Utc::now().timestamp().abs_diff(ts) > REPLAY_WINDOW_SECS {
        return Err(AppError::bad_request().with_param("wechatpay-timestamp"));
    }
    let nonce = single_header(headers, "wechatpay-nonce", 128)?;
    let signature = single_header(headers, "wechatpay-signature", 2048)?;
    let serial = single_header(headers, "wechatpay-serial", 128)?;
    if let Some(expected_serial) = cfg
        .platform_serial
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && serial != expected_serial
    {
        return Err(AppError::bad_request().with_param("wechatpay-serial"));
    }

    // 微信支付 v3 回调验签串："{timestamp}\n{nonce}\n{raw_body}\n"
    let mut verify_msg = Vec::with_capacity(timestamp_str.len() + nonce.len() + body.len() + 3);
    verify_msg.extend_from_slice(timestamp_str.as_bytes());
    verify_msg.push(b'\n');
    verify_msg.extend_from_slice(nonce.as_bytes());
    verify_msg.push(b'\n');
    verify_msg.extend_from_slice(body);
    verify_msg.push(b'\n');
    crypto::rsa_sha256_verify(
        &cfg.platform_public_key,
        &verify_msg,
        signature,
        "wechatpay-signature",
    )?;

    let envelope: NotifyEnvelope =
        serde_json::from_slice(body).map_err(|_| AppError::bad_request().with_param("body"))?;
    if envelope.event_type != "TRANSACTION.SUCCESS" {
        return Ok(json!({"code": "SUCCESS", "message": "OK"}));
    }
    if envelope.resource.algorithm != "AEAD_AES_256_GCM" {
        return Err(AppError::bad_request().with_param("algorithm"));
    }
    let plaintext = crypto::aes_256_gcm_decrypt(
        &cfg.api_v3_key,
        &envelope.resource.nonce,
        envelope.resource.associated_data.as_deref().unwrap_or(""),
        &envelope.resource.ciphertext,
    )?;
    let tx: DecryptedTransaction = serde_json::from_slice(&plaintext)
        .map_err(|_| AppError::bad_request().with_param("resource"))?;
    if tx.appid != cfg.appid {
        return Err(AppError::bad_request().with_param("appid"));
    }
    if tx.mchid != cfg.mchid {
        return Err(AppError::bad_request().with_param("mchid"));
    }
    if tx.trade_state != "SUCCESS" {
        return Ok(json!({"code": "SUCCESS", "message": "OK"}));
    }
    if !validation::valid_identity(&tx.out_trade_no, 64) {
        return Err(AppError::bad_request().with_param("out_trade_no"));
    }
    if !validation::valid_identity(&tx.transaction_id, 128) {
        return Err(AppError::bad_request().with_param("transaction_id"));
    }
    let currency = tx.amount.currency.as_deref().unwrap_or("CNY");
    if !currency.eq_ignore_ascii_case("CNY") {
        return Err(AppError::bad_request().with_param("currency"));
    }
    if tx.amount.total <= 0 {
        return Err(AppError::bad_request().with_param("amount"));
    }

    settle_paid_order(
        state,
        &tx.out_trade_no,
        &okapi_store::payments::PaymentProof {
            gateway: "wechat",
            merchant_id: &tx.mchid,
            trade_no: &tx.transaction_id,
            currency: "CNY",
            amount_minor: tx.amount.total,
        },
    )
    .await?;

    Ok(json!({"code": "SUCCESS", "message": "OK"}))
}
