//! 官方支付宝直连（RSA2）：支持电脑网站支付（`alipay.trade.page.pay`）与当面付扫码
//! （`alipay.trade.precreate`），异步通知验签后走统一 `settle_paid_order` 幂等入账。
//!
//! settings `payment_alipay`：
//! `{app_id, private_key, alipay_public_key, product?="page"|"f2f", gateway_url?, usd_to_cny_milli?=7000}`

use super::{
    crypto, decimal_cents, default_rate, load_cfg, quote_cents, settle_paid_order, validation,
};
use axum::http::StatusCode;
use okapi_kernel::error::AppError;
use okapi_kernel::state::CoreState;
use okapi_providers::PassUpstream;
use okapi_providers::custom_pass::PassRequest;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;

const DEFAULT_GATEWAY_URL: &str = "https://openapi.alipay.com/gateway.do";
const MAX_CALLBACK_BYTES: usize = 65_536;

#[derive(Deserialize)]
pub(super) struct AlipayCfg {
    pub app_id: String,
    pub private_key: String,
    pub alipay_public_key: String,
    #[serde(default)]
    pub product: Option<String>,
    #[serde(default)]
    pub gateway_url: Option<String>,
    #[serde(default = "default_rate")]
    pub usd_to_cny_milli: i64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Product {
    Page,
    F2f,
}

impl AlipayCfg {
    fn parse_product(&self) -> Result<Product, AppError> {
        match self.product.as_deref().map(str::trim) {
            None | Some("" | "page") => Ok(Product::Page),
            Some("f2f") => Ok(Product::F2f),
            Some(_) => Err(AppError::internal()),
        }
    }

    fn gateway_url(&self) -> &str {
        self.gateway_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_GATEWAY_URL)
    }

    fn validate_basics(&self) -> Result<(), AppError> {
        if !validation::valid_identity(&self.app_id, 64) {
            return Err(AppError::internal());
        }
        Ok(())
    }
}

/// 支付宝是否已配置完整（用于 `/api/me` 告知前端展示哪些支付方式）。
pub(super) fn is_configured(raw: &Value) -> bool {
    let Ok(cfg) = serde_json::from_value::<AlipayCfg>(raw.clone()) else {
        return false;
    };
    !cfg.app_id.trim().is_empty()
        && !cfg.private_key.trim().is_empty()
        && !cfg.alipay_public_key.trim().is_empty()
        && cfg.parse_product().is_ok()
}

/// 支付宝规范待签串：按 ASCII 键名升序拼 `k=v&...`，忽略空值与 `sign`。
/// - 出站请求签名：`include_sign_type = true`（保留 `sign_type=RSA2`）
/// - 异步回调验签：`include_sign_type = false`（按支付宝异步通知规范剔除 `sign` 与 `sign_type`）
pub(super) fn build_sign_content<K: AsRef<str> + Ord>(
    params: &BTreeMap<K, String>,
    include_sign_type: bool,
) -> String {
    let mut out = String::new();
    for (k, v) in params {
        let k = k.as_ref();
        if v.is_empty() || k == "sign" || (!include_sign_type && k == "sign_type") {
            continue;
        }
        if !out.is_empty() {
            out.push('&');
        }
        out.push_str(k);
        out.push('=');
        out.push_str(v);
    }
    out
}

/// 支付宝 OpenAPI 要求东八区（GMT+8）时间戳 `YYYY-MM-DD HH:MM:SS`。
fn alipay_timestamp() -> String {
    let now = chrono::Utc::now();
    match chrono::FixedOffset::east_opt(8 * 3600) {
        Some(offset) => now
            .with_timezone(&offset)
            .format("%Y-%m-%d %H:%M:%S")
            .to_string(),
        None => now.format("%Y-%m-%d %H:%M:%S").to_string(),
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn create_order(
    state: &CoreState,
    pass: &PassUpstream,
    user_id: i64,
    amount_micro: i64,
    order_no: &str,
    plan: Option<&okapi_store::subscriptions::SubPlan>,
    item_name: &str,
    page: &str,
) -> Result<Value, AppError> {
    let cfg: AlipayCfg = load_cfg(state, "payment_alipay").await?;
    cfg.validate_basics()?;
    let product = cfg.parse_product()?;
    let private_key = crypto::parse_rsa_private_key(&cfg.private_key)?;
    // 提前校验公钥格式，避免建出无法核销的订单
    let _ = crypto::parse_rsa_public_key_pkcs1(&cfg.alipay_public_key)?;
    let site = super::super::auth_web::site_base_url(state).await?;
    let gateway_url = cfg.gateway_url().to_owned();
    okapi_kernel::ssrf::validate_url(&state.pg, &gateway_url).await?;

    let cents = quote_cents(amount_micro, cfg.usd_to_cny_milli)?;
    let total_amount = decimal_cents(cents);

    okapi_store::admin::create_recharge_order(
        &state.pg,
        okapi_store::admin::NewOrder {
            order_no,
            user_id,
            amount_micro,
            gateway: "alipay",
            pay_amount: &total_amount,
            currency: "CNY",
            merchant_id: Some(&cfg.app_id),
            plan_id: plan.map(|p| p.id),
            subscription_snapshot: plan
                .map(serde_json::to_value)
                .transpose()
                .map_err(|_| AppError::internal())?,
        },
    )
    .await?;

    let notify_url = format!("{site}/pay/callback/alipay");
    let mut params: BTreeMap<&str, String> = BTreeMap::new();
    params.insert("app_id", cfg.app_id.clone());
    params.insert("charset", "utf-8".to_owned());
    params.insert("format", "JSON".to_owned());
    params.insert("notify_url", notify_url);
    params.insert("sign_type", "RSA2".to_owned());
    params.insert("timestamp", alipay_timestamp());
    params.insert("version", "1.0".to_owned());

    let result = match product {
        Product::Page => build_page_order(
            params,
            &private_key,
            &gateway_url,
            order_no,
            item_name,
            &total_amount,
            &format!("{site}{page}?payment=success"),
        ),
        Product::F2f => {
            create_f2f_order(
                pass,
                params,
                &private_key,
                gateway_url,
                order_no,
                item_name,
                &total_amount,
            )
            .await
        }
    };
    if result.is_err() {
        let _ = okapi_store::payments::cancel_failed_order(&state.pg, order_no).await;
    }
    result
}

fn build_page_order(
    mut params: BTreeMap<&'static str, String>,
    private_key: &aws_lc_rs::signature::RsaKeyPair,
    gateway_url: &str,
    order_no: &str,
    item_name: &str,
    total_amount: &str,
    return_url: &str,
) -> Result<Value, AppError> {
    params.insert("method", "alipay.trade.page.pay".to_owned());
    params.insert("return_url", return_url.to_owned());
    let biz = json!({
        "out_trade_no": order_no,
        "product_code": "FAST_INSTANT_TRADE_PAY",
        "total_amount": total_amount,
        "subject": item_name,
    });
    params.insert("biz_content", biz.to_string());
    let sign_content = build_sign_content(&params, true);
    let sign = crypto::rsa_sha256_sign(private_key, sign_content.as_bytes())?;
    let mut fields: serde_json::Map<String, Value> = params
        .iter()
        .map(|(k, v)| ((*k).to_owned(), json!(v)))
        .collect();
    fields.insert("sign".into(), json!(sign));
    Ok(json!({
        "order_no": order_no,
        "gateway": "alipay",
        "pay_url": gateway_url,
        "params": fields,
        "currency": "CNY",
        "pay_amount": total_amount,
    }))
}

async fn create_f2f_order(
    pass: &PassUpstream,
    mut params: BTreeMap<&'static str, String>,
    private_key: &aws_lc_rs::signature::RsaKeyPair,
    gateway_url: String,
    order_no: &str,
    item_name: &str,
    total_amount: &str,
) -> Result<Value, AppError> {
    params.insert("method", "alipay.trade.precreate".to_owned());
    let biz = json!({
        "out_trade_no": order_no,
        "total_amount": total_amount,
        "subject": item_name,
    });
    params.insert("biz_content", biz.to_string());
    let sign_content = build_sign_content(&params, true);
    let sign = crypto::rsa_sha256_sign(private_key, sign_content.as_bytes())?;

    let mut form =
        reqwest::Url::parse("https://alipay.invalid").map_err(|_| AppError::internal())?;
    {
        let mut pairs = form.query_pairs_mut();
        for (k, v) in &params {
            pairs.append_pair(k, v);
        }
        pairs.append_pair("sign", &sign);
    }
    let body = form.query().ok_or_else(AppError::internal)?.to_owned();
    let resp = pass
        .probe(PassRequest {
            method: axum::http::Method::POST,
            url: gateway_url,
            auth_header: "accept".to_owned(),
            auth_value: "application/json".to_owned(),
            content_type: Some("application/x-www-form-urlencoded;charset=utf-8".to_owned()),
            body: bytes::Bytes::from(body),
            proxy_url: None,
            extra_headers: vec![("user-agent".to_owned(), "okapi-payment/1.0".to_owned())],
        })
        .await;
    let payload = validation::read_pass_json(resp).await?;
    let qr_code = parse_precreate_qr(&payload, order_no)?;
    Ok(json!({
        "order_no": order_no,
        "gateway": "alipay",
        "pay_url": Value::Null,
        "qr_code": qr_code,
        "currency": "CNY",
        "pay_amount": total_amount,
    }))
}

fn parse_precreate_qr<'a>(
    payload: &'a Value,
    expected_order_no: &str,
) -> Result<&'a str, AppError> {
    let resp = payload
        .get("alipay_trade_precreate_response")
        .ok_or_else(validation::gateway_error)?;
    if resp.get("code").and_then(Value::as_str) != Some("10000") {
        return Err(validation::gateway_error());
    }
    if let Some(returned) = resp.get("out_trade_no").and_then(Value::as_str)
        && returned != expected_order_no
    {
        return Err(validation::gateway_error());
    }
    let qr = resp
        .get("qr_code")
        .and_then(Value::as_str)
        .filter(|u| validation::valid_qr_url(u, &["https"]))
        .ok_or_else(validation::gateway_error)?;
    Ok(qr)
}

/// POST /pay/callback/alipay：表单异步通知，验 RSA2 签名与 app_id 后幂等核销，返回纯文本 `success`。
pub(super) async fn handle_callback(
    state: &CoreState,
    body: &bytes::Bytes,
) -> Result<String, AppError> {
    if body.len() > MAX_CALLBACK_BYTES {
        return Err(AppError::new(StatusCode::PAYLOAD_TOO_LARGE, "bad_request"));
    }
    let cfg: AlipayCfg = load_cfg(state, "payment_alipay").await?;
    cfg.validate_basics()?;
    let raw = std::str::from_utf8(body).map_err(|_| AppError::bad_request().with_param("body"))?;
    let params = validation::form_params(raw)?;
    if params.get("sign_type").map(String::as_str) != Some("RSA2") {
        return Err(AppError::bad_request().with_param("sign_type"));
    }
    let sign = params
        .get("sign")
        .map(String::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 2048)
        .ok_or_else(|| AppError::bad_request().with_param("sign"))?;

    let sign_content = build_sign_content(&params, false);
    crypto::rsa_sha256_verify(
        &cfg.alipay_public_key,
        sign_content.as_bytes(),
        sign,
        "sign",
    )?;

    let app_id = validation::required(&params, "app_id", 64)?;
    if app_id != cfg.app_id {
        return Err(AppError::bad_request().with_param("app_id"));
    }
    match params.get("trade_status").map(String::as_str) {
        Some("TRADE_SUCCESS" | "TRADE_FINISHED") => {}
        Some("WAIT_BUYER_PAY" | "TRADE_CLOSED") => return Ok("success".to_owned()),
        _ => return Err(AppError::bad_request().with_param("trade_status")),
    }
    let order_no = validation::required(&params, "out_trade_no", 64)?;
    let trade_no = validation::required(&params, "trade_no", 128)?;
    let amount_minor = validation::money_minor(validation::required(&params, "total_amount", 32)?)?;

    settle_paid_order(
        state,
        order_no,
        &okapi_store::payments::PaymentProof {
            gateway: "alipay",
            merchant_id: app_id,
            trade_no,
            currency: "CNY",
            amount_minor,
        },
    )
    .await?;
    Ok("success".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sign_content_distinguishes_request_vs_notify_sign_type() {
        let mut params = BTreeMap::new();
        params.insert("app_id", "20210001".to_owned());
        params.insert("sign_type", "RSA2".to_owned());
        params.insert("sign", "IGNORED".to_owned());
        params.insert("empty", String::new());
        params.insert("total_amount", "70.00".to_owned());

        assert_eq!(
            build_sign_content(&params, true),
            "app_id=20210001&sign_type=RSA2&total_amount=70.00"
        );
        assert_eq!(
            build_sign_content(&params, false),
            "app_id=20210001&total_amount=70.00"
        );
    }

    #[test]
    fn precreate_qr_parser_rejects_bad_code_mismatch_and_non_https() {
        let ok = json!({
            "alipay_trade_precreate_response": {
                "code": "10000",
                "out_trade_no": "okp123",
                "qr_code": "https://qr.alipay.com/bax0001"
            }
        });
        assert_eq!(
            parse_precreate_qr(&ok, "okp123").unwrap(),
            "https://qr.alipay.com/bax0001"
        );
        assert!(parse_precreate_qr(&ok, "okp999").is_err());

        let bad_scheme = json!({
            "alipay_trade_precreate_response": {
                "code": "10000",
                "out_trade_no": "okp123",
                "qr_code": "javascript:alert(1)"
            }
        });
        assert!(parse_precreate_qr(&bad_scheme, "okp123").is_err());
    }
}
