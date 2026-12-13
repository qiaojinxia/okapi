//! 官方支付宝（RSA2 Page / F2F）与微信支付 v3（Native + AES-256-GCM 回调）端到端闭环验收。

use super::{SITE, setup};
use aws_lc_rs::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use aws_lc_rs::rand::SystemRandom;
use aws_lc_rs::rsa::{KeySize, PrivateDecryptingKey};
use aws_lc_rs::signature::{
    KeyPair as _, RSA_PKCS1_2048_8192_SHA256, RSA_PKCS1_SHA256, RsaKeyPair, UnparsedPublicKey,
};
use axum::response::IntoResponse;
use axum::routing::post;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::sync::Arc;
use uuid::Uuid;

const RSA_OID_DER: &[u8] = &[
    0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
];
const WECHAT_API_V3_KEY: &str = "okapi_wechat_v3_secret_key_32chr";

struct RsaFixture {
    pair: RsaKeyPair,
    pkcs8_pem: String,
    pkcs8_b64: String,
    pkcs1_pub: Vec<u8>,
    spki_b64: String,
    cert_pem: String,
}

fn der_tlv(tag: u8, body: &[u8]) -> Vec<u8> {
    let mut out = vec![tag];
    if body.len() < 0x80 {
        out.push(u8::try_from(body.len()).unwrap());
    } else if body.len() <= 0xff {
        out.push(0x81);
        out.push(u8::try_from(body.len()).unwrap());
    } else {
        out.push(0x82);
        out.push(u8::try_from(body.len() >> 8).unwrap());
        out.push(u8::try_from(body.len() & 0xff).unwrap());
    }
    out.extend_from_slice(body);
    out
}

fn gen_rsa() -> RsaFixture {
    let key = PrivateDecryptingKey::generate(KeySize::Rsa2048).unwrap();
    let pkcs8 = aws_lc_rs::encoding::AsDer::as_der(&key).unwrap();
    let pkcs8_b64 = B64.encode(pkcs8.as_ref());
    let pkcs8_pem = format!("-----BEGIN PRIVATE KEY-----\n{pkcs8_b64}\n-----END PRIVATE KEY-----");
    let pair = RsaKeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
    let pkcs1_pub = pair.public_key().as_ref().to_vec();

    let mut alg = RSA_OID_DER.to_vec();
    alg.extend_from_slice(&[0x05, 0x00]);
    let mut bits = Vec::with_capacity(1 + pkcs1_pub.len());
    bits.push(0x00);
    bits.extend_from_slice(&pkcs1_pub);
    let mut spki_inner = der_tlv(0x30, &alg);
    spki_inner.extend_from_slice(&der_tlv(0x03, &bits));
    let spki_der = der_tlv(0x30, &spki_inner);
    let spki_b64 = B64.encode(&spki_der);

    let mut tbs = Vec::new();
    tbs.extend_from_slice(&der_tlv(0xa0, &der_tlv(0x02, &[0x02])));
    tbs.extend_from_slice(&der_tlv(0x02, &[0x01]));
    tbs.extend_from_slice(&der_tlv(0x30, RSA_OID_DER));
    tbs.extend_from_slice(&der_tlv(0x30, &[]));
    tbs.extend_from_slice(&der_tlv(0x30, &[]));
    tbs.extend_from_slice(&der_tlv(0x30, &[]));
    tbs.extend_from_slice(&spki_der);
    let mut cert_inner = der_tlv(0x30, &tbs);
    cert_inner.extend_from_slice(&der_tlv(0x30, RSA_OID_DER));
    cert_inner.extend_from_slice(&der_tlv(0x03, &[0x00, 0x01]));
    let cert_der = der_tlv(0x30, &cert_inner);
    let cert_pem = format!(
        "-----BEGIN CERTIFICATE-----\n{}\n-----END CERTIFICATE-----",
        B64.encode(cert_der)
    );

    RsaFixture {
        pair,
        pkcs8_pem,
        pkcs8_b64,
        pkcs1_pub,
        spki_b64,
        cert_pem,
    }
}

fn rsa_sign(pair: &RsaKeyPair, msg: &[u8]) -> String {
    let mut sig = vec![0_u8; pair.public_modulus_len()];
    pair.sign(&RSA_PKCS1_SHA256, &SystemRandom::new(), msg, &mut sig)
        .unwrap();
    B64.encode(sig)
}

fn rsa_verify(pkcs1_pub: &[u8], msg: &[u8], sig_b64: &str) {
    let sig = B64.decode(sig_b64.as_bytes()).unwrap();
    UnparsedPublicKey::new(&RSA_PKCS1_2048_8192_SHA256, pkcs1_pub)
        .verify(msg, &sig)
        .expect("RSA-SHA256 验签失败");
}

fn alipay_sign_string(params: &BTreeMap<String, String>, include_sign_type: bool) -> String {
    params
        .iter()
        .filter(|(k, v)| !v.is_empty() && *k != "sign" && (include_sign_type || *k != "sign_type"))
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&")
}

fn encode_form(params: &BTreeMap<String, String>) -> String {
    let mut url = reqwest::Url::parse("https://form.invalid").unwrap();
    {
        let mut pairs = url.query_pairs_mut();
        for (k, v) in params {
            pairs.append_pair(k, v);
        }
    }
    url.query().unwrap().to_owned()
}

async fn spawn_mock_alipay(app_id: &'static str, merchant_pub: Vec<u8>) -> String {
    let mock_router = axum::Router::new().route(
        "/gateway.do",
        post(move |body: String| {
            let m_pub = merchant_pub.clone();
            async move {
                let mut url = reqwest::Url::parse("https://alipay.mock").unwrap();
                url.set_query(Some(&body));
                let params: BTreeMap<String, String> = url.query_pairs().into_owned().collect();
                assert_eq!(params["method"], "alipay.trade.precreate");
                assert_eq!(params["app_id"], app_id);
                assert_eq!(params["sign_type"], "RSA2");
                let sign_content = alipay_sign_string(&params, true);
                rsa_verify(&m_pub, sign_content.as_bytes(), &params["sign"]);
                let biz: Value = serde_json::from_str(&params["biz_content"]).unwrap();
                let order_no = biz["out_trade_no"].as_str().unwrap().to_owned();
                assert_eq!(biz["total_amount"], "70.00");
                axum::Json(json!({
                    "alipay_trade_precreate_response": {
                        "code": "10000",
                        "msg": "Success",
                        "out_trade_no": order_no,
                        "qr_code": format!("https://qr.alipay.com/bax_{order_no}")
                    }
                }))
                .into_response()
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, mock_router).await.unwrap() });
    format!("http://{mock_addr}/gateway.do")
}

fn build_alipay_cb(
    platform: &RsaKeyPair,
    app_id: &str,
    order_no: &str,
    trade_no: &str,
    amount: &str,
    tamper_sig: bool,
) -> String {
    let mut cb = BTreeMap::new();
    cb.insert("app_id".to_owned(), app_id.to_owned());
    cb.insert("out_trade_no".to_owned(), order_no.to_owned());
    cb.insert("trade_no".to_owned(), trade_no.to_owned());
    cb.insert("total_amount".to_owned(), amount.to_owned());
    cb.insert("trade_status".to_owned(), "TRADE_SUCCESS".to_owned());
    cb.insert("sign_type".to_owned(), "RSA2".to_owned());
    let mut sig = rsa_sign(platform, alipay_sign_string(&cb, false).as_bytes());
    if tamper_sig {
        sig.replace_range(0..4, "AAAA");
    }
    cb.insert("sign".to_owned(), sig);
    encode_form(&cb)
}

async fn post_alipay_cb(
    client: &reqwest::Client,
    addr: SocketAddr,
    body: String,
) -> reqwest::Response {
    client
        .post(format!("http://{addr}/pay/callback/alipay"))
        .header("content-type", "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .await
        .unwrap()
}

#[tokio::test]
async fn alipay_page_f2f_checkout_and_rsa2_callback_settle() {
    let env = setup().await;
    let merchant = Arc::new(gen_rsa());
    let platform = gen_rsa();
    let app_id = "2021004100001234";
    let gateway_url = spawn_mock_alipay(app_id, merchant.pkcs1_pub.clone()).await;

    sqlx::query(
        "INSERT INTO settings (key, value) VALUES ('payment_alipay', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    )
    .bind(json!({
        "app_id": app_id, "private_key": merchant.pkcs8_b64,
        "alipay_public_key": platform.spki_b64, "product": "page",
        "gateway_url": gateway_url, "usd_to_cny_milli": 7000
    }))
    .execute(&env.pg)
    .await
    .unwrap();

    let client = reqwest::Client::new();
    let page_order: Value = client
        .post(format!("http://{}/api/me/topup", env.addr))
        .bearer_auth(&env.user_token)
        .json(&json!({"amount_micro": 10_000_000, "gateway": "alipay"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(page_order["gateway"], "alipay");
    assert_eq!(page_order["pay_url"], gateway_url);
    assert_eq!(page_order["pay_amount"], "70.00");
    let params_map: BTreeMap<String, String> = page_order["params"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(k, v)| (k.clone(), v.as_str().unwrap().to_owned()))
        .collect();
    assert_eq!(params_map["method"], "alipay.trade.page.pay");
    assert_eq!(
        params_map["notify_url"],
        format!("{SITE}/pay/callback/alipay")
    );
    rsa_verify(
        &merchant.pkcs1_pub,
        alipay_sign_string(&params_map, true).as_bytes(),
        &params_map["sign"],
    );

    sqlx::query(
        "UPDATE settings SET value = jsonb_set(value, '{product}', '\"f2f\"') WHERE key = 'payment_alipay'",
    )
    .execute(&env.pg)
    .await
    .unwrap();
    let f2f_order: Value = client
        .post(format!("http://{}/api/me/topup", env.addr))
        .bearer_auth(&env.user_token)
        .json(&json!({"amount_micro": 10_000_000, "gateway": "alipay"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let order_no = f2f_order["order_no"].as_str().unwrap().to_owned();
    assert!(f2f_order["pay_url"].is_null());
    assert_eq!(
        f2f_order["qr_code"],
        format!("https://qr.alipay.com/bax_{order_no}")
    );

    let balance_before = env.ledger.balance(env.user_id).await.unwrap().as_micros();
    let trade_no = format!("20261212220014{}", Uuid::new_v4().simple());
    for bad in [
        build_alipay_cb(&platform.pair, app_id, &order_no, &trade_no, "70.00", true),
        build_alipay_cb(
            &platform.pair,
            "2021009999999999",
            &order_no,
            &trade_no,
            "70.00",
            false,
        ),
        build_alipay_cb(&platform.pair, app_id, &order_no, &trade_no, "69.99", false),
    ] {
        assert_eq!(
            post_alipay_cb(&client, env.addr, bad).await.status(),
            reqwest::StatusCode::BAD_REQUEST
        );
    }

    let good = build_alipay_cb(&platform.pair, app_id, &order_no, &trade_no, "70.00", false);
    for _ in 0..2 {
        let ok = post_alipay_cb(&client, env.addr, good.clone()).await;
        assert_eq!(ok.status(), reqwest::StatusCode::OK);
        assert_eq!(ok.text().await.unwrap(), "success");
    }
    assert_eq!(
        env.ledger.balance(env.user_id).await.unwrap().as_micros() - balance_before,
        10_000_000,
        "支付宝首次入账且重复异步通知不得二次入账"
    );
}

fn encrypt_wechat_resource(plaintext: &[u8], nonce: &str, aad: &str) -> String {
    let key =
        LessSafeKey::new(UnboundKey::new(&AES_256_GCM, WECHAT_API_V3_KEY.as_bytes()).unwrap());
    let nonce_bytes: [u8; 12] = nonce.as_bytes().try_into().unwrap();
    let mut buf = plaintext.to_vec();
    key.seal_in_place_append_tag(
        Nonce::assume_unique_for_key(nonce_bytes),
        Aad::from(aad.as_bytes()),
        &mut buf,
    )
    .unwrap();
    B64.encode(buf)
}

async fn spawn_mock_wechat(
    mchid: &'static str,
    appid: &'static str,
    serial_no: &'static str,
    merchant_pub: Vec<u8>,
) -> String {
    let mock_router = axum::Router::new().route(
        "/v3/pay/transactions/native",
        post(move |headers: axum::http::HeaderMap, body: String| {
            let m_pub = merchant_pub.clone();
            async move {
                let auth = headers["authorization"].to_str().unwrap();
                assert!(auth.starts_with("WECHATPAY2-SHA256-RSA2048 "));
                let mut kv = BTreeMap::new();
                for part in auth
                    .trim_start_matches("WECHATPAY2-SHA256-RSA2048 ")
                    .split(',')
                {
                    let (k, v) = part.split_once('=').unwrap();
                    kv.insert(k.trim().to_owned(), v.trim().trim_matches('"').to_owned());
                }
                assert_eq!(kv["mchid"], mchid);
                assert_eq!(kv["serial_no"], serial_no);
                let msg = format!(
                    "POST\n/v3/pay/transactions/native\n{}\n{}\n{}\n",
                    kv["timestamp"], kv["nonce_str"], body
                );
                rsa_verify(&m_pub, msg.as_bytes(), &kv["signature"]);

                let req_json: Value = serde_json::from_str(&body).unwrap();
                assert_eq!(req_json["appid"], appid);
                assert_eq!(req_json["mchid"], mchid);
                assert_eq!(req_json["amount"]["total"], 3500);
                assert_eq!(req_json["amount"]["currency"], "CNY");
                assert_eq!(
                    req_json["notify_url"],
                    format!("{SITE}/pay/callback/wechat")
                );
                let order_no = req_json["out_trade_no"].as_str().unwrap();
                axum::Json(json!({
                    "code_url": format!("weixin://wxpay/bizpayurl?pr={order_no}")
                }))
                .into_response()
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, mock_router).await.unwrap() });
    format!("http://{mock_addr}")
}

struct WechatCbArgs<'a> {
    platform: &'a RsaKeyPair,
    appid: &'a str,
    order_no: &'a str,
    tx_id: &'a str,
    ts: i64,
    serial: &'a str,
    mch_in_body: &'a str,
    total: i64,
    tamper_sig: bool,
}

async fn post_wechat_cb(
    client: &reqwest::Client,
    addr: SocketAddr,
    args: WechatCbArgs<'_>,
) -> reqwest::Response {
    let plaintext = json!({
        "appid": args.appid,
        "mchid": args.mch_in_body,
        "out_trade_no": args.order_no,
        "transaction_id": args.tx_id,
        "trade_state": "SUCCESS",
        "amount": { "total": args.total, "currency": "CNY" }
    })
    .to_string();
    let res_nonce = "1234567890ab";
    let aad = "transaction";
    let body = json!({
        "id": format!("EV-{}", Uuid::new_v4().simple()),
        "event_type": "TRANSACTION.SUCCESS",
        "resource": {
            "algorithm": "AEAD_AES_256_GCM",
            "ciphertext": encrypt_wechat_resource(plaintext.as_bytes(), res_nonce, aad),
            "nonce": res_nonce,
            "associated_data": aad
        }
    })
    .to_string();
    let hdr_nonce = "hdrnonce123456";
    let verify_msg = format!("{}\n{hdr_nonce}\n{body}\n", args.ts);
    let mut sig = rsa_sign(args.platform, verify_msg.as_bytes());
    if args.tamper_sig {
        sig.replace_range(0..4, "AAAA");
    }
    client
        .post(format!("http://{addr}/pay/callback/wechat"))
        .header("content-type", "application/json")
        .header("wechatpay-timestamp", args.ts.to_string())
        .header("wechatpay-nonce", hdr_nonce)
        .header("wechatpay-serial", args.serial)
        .header("wechatpay-signature", sig)
        .body(body)
        .send()
        .await
        .unwrap()
}

#[tokio::test]
async fn wechat_v3_native_checkout_and_encrypted_callback_settle() {
    let env = setup().await;
    let merchant = Arc::new(gen_rsa());
    let platform = gen_rsa();
    let mchid = "1900000109";
    let appid = "wx8888888888888888";
    let serial_no = "MERCHSERIAL001";
    let platform_serial = "PUB_KEY_ID_011900000109";
    let api_base = spawn_mock_wechat(mchid, appid, serial_no, merchant.pkcs1_pub.clone()).await;

    // 使用 X.509 平台证书 PEM，验证证书公钥提取全链路
    sqlx::query(
        "INSERT INTO settings (key, value) VALUES ('payment_wechat', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    )
    .bind(json!({
        "mchid": mchid,
        "appid": appid,
        "serial_no": serial_no,
        "private_key": merchant.pkcs8_pem,
        "api_v3_key": WECHAT_API_V3_KEY,
        "platform_serial": platform_serial,
        "platform_public_key": platform.cert_pem,
        "api_base": api_base,
        "usd_to_cny_milli": 7000
    }))
    .execute(&env.pg)
    .await
    .unwrap();

    let client = reqwest::Client::new();
    let order: Value = client
        .post(format!("http://{}/api/me/topup", env.addr))
        .bearer_auth(&env.user_token)
        .json(&json!({"amount_micro": 5_000_000, "gateway": "wechat"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let order_no = order["order_no"].as_str().unwrap().to_owned();
    assert_eq!(order["gateway"], "wechat");
    assert!(order["pay_url"].is_null());
    assert_eq!(order["pay_amount"], "35.00");
    assert_eq!(
        order["qr_code"],
        format!("weixin://wxpay/bizpayurl?pr={order_no}")
    );

    let balance_before = env.ledger.balance(env.user_id).await.unwrap().as_micros();
    let tx_id = format!("42000024{}", Uuid::new_v4().simple());
    let now = chrono::Utc::now().timestamp();
    let bad_cases = [
        (now, "WRONG_SERIAL", mchid, 3500, false),
        (now - 600, platform_serial, mchid, 3500, false),
        (now, platform_serial, mchid, 3500, true),
        (now, platform_serial, "1900999999", 3500, false),
        (now, platform_serial, mchid, 3499, false),
    ];
    for (ts, serial, mch, total, tamper) in bad_cases {
        let r = post_wechat_cb(
            &client,
            env.addr,
            WechatCbArgs {
                platform: &platform.pair,
                appid,
                order_no: &order_no,
                tx_id: &tx_id,
                ts,
                serial,
                mch_in_body: mch,
                total,
                tamper_sig: tamper,
            },
        )
        .await;
        assert_eq!(r.status(), reqwest::StatusCode::BAD_REQUEST);
    }

    for _ in 0..2 {
        let ok = post_wechat_cb(
            &client,
            env.addr,
            WechatCbArgs {
                platform: &platform.pair,
                appid,
                order_no: &order_no,
                tx_id: &tx_id,
                ts: now,
                serial: platform_serial,
                mch_in_body: mchid,
                total: 3500,
                tamper_sig: false,
            },
        )
        .await;
        assert_eq!(ok.status(), reqwest::StatusCode::OK);
        let ok_json: Value = ok.json().await.unwrap();
        assert_eq!(ok_json["code"], "SUCCESS");
    }
    assert_eq!(
        env.ledger.balance(env.user_id).await.unwrap().as_micros() - balance_before,
        5_000_000,
        "微信支付首次入账且重复回调不得二次入账"
    );
}
