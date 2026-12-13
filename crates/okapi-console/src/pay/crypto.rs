//! 官方支付直连所需的密码原语：RSA-SHA256（支付宝 RSA2 / 微信支付 v3）、
//! X.509 证书公钥提取（兼容微信支付平台证书与微信支付公钥）、以及 AEAD_AES_256_GCM 回调解密。
//!
//! 全部复用工作区已有 `aws-lc-rs` / `base64`，不引入额外密码依赖。

use aws_lc_rs::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use aws_lc_rs::rand::SystemRandom;
use aws_lc_rs::signature::{
    RSA_PKCS1_2048_8192_SHA256, RSA_PKCS1_SHA256, RsaKeyPair, UnparsedPublicKey,
};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use okapi_kernel::error::AppError;

/// RSA 公钥算法 OID `1.2.840.113549.1.1.1` 的 DER 编码（Tag 0x06 + Len 0x09 + Value）。
const RSA_ENCRYPTION_OID_DER: &[u8] = &[
    0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
];
/// 最小 RSA 模长（2048 位 = 256 字节）；支付宝 RSA2 与微信支付 v3 均要求 ≥ 2048 位。
const MIN_RSA_MODULUS_BYTES: usize = 256;
/// 回调密文最大长度（64 KiB），防止恶意大包在解密前占满内存。
const MAX_CIPHERTEXT_BYTES: usize = 65_536;

/// 解析 PEM 或支付宝风格的裸 Base64 DER 文本，返回 `(可选 PEM 标签, DER 字节)`。
fn decode_pem_or_base64(raw: &str) -> Option<(Option<String>, Vec<u8>)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    // 兼容在 JSON 文本或环境变量中粘贴的字面量 `\n`
    let normalized = if trimmed.contains('\n') {
        trimmed.to_owned()
    } else {
        trimmed.replace("\\n", "\n")
    };
    let mut lines = normalized.lines().map(str::trim).filter(|l| !l.is_empty());
    let first = lines.next()?;
    if let Some(rest) = first.strip_prefix("-----BEGIN ")
        && let Some(label) = rest.strip_suffix("-----")
    {
        let end_marker = format!("-----END {label}-----");
        let mut body = String::new();
        let mut closed = false;
        for line in lines {
            if line == end_marker {
                closed = true;
                break;
            }
            body.push_str(line);
        }
        if !closed || body.is_empty() {
            return None;
        }
        let der = B64.decode(body.as_bytes()).ok()?;
        return Some((Some(label.to_owned()), der));
    }
    let compact: String = normalized.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.is_empty() {
        return None;
    }
    let der = B64.decode(compact.as_bytes()).ok()?;
    Some((None, der))
}

/// 解析商户 RSA 私钥（支持 PKCS#8 PEM / PKCS#1 PEM / 支付宝裸 Base64 PKCS#8）。
pub(super) fn parse_rsa_private_key(raw: &str) -> Result<RsaKeyPair, AppError> {
    let (label, der) = decode_pem_or_base64(raw).ok_or_else(AppError::internal)?;
    let pair = match label.as_deref() {
        Some("RSA PRIVATE KEY") => RsaKeyPair::from_der(&der).map_err(|_| AppError::internal())?,
        Some("PRIVATE KEY") => RsaKeyPair::from_pkcs8(&der).map_err(|_| AppError::internal())?,
        Some(_) => return Err(AppError::internal()),
        None => RsaKeyPair::from_pkcs8(&der)
            .or_else(|_| RsaKeyPair::from_der(&der))
            .map_err(|_| AppError::internal())?,
    };
    if pair.public_modulus_len() < MIN_RSA_MODULUS_BYTES {
        return Err(AppError::internal());
    }
    Ok(pair)
}

/// 解析 RSA 公钥为 PKCS#1 `RSAPublicKey` DER（支持 X.509 证书 PEM、SPKI `PUBLIC KEY` PEM、
/// `RSA PUBLIC KEY` PEM 以及支付宝裸 Base64 SPKI 公钥）。
pub(super) fn parse_rsa_public_key_pkcs1(raw: &str) -> Result<Vec<u8>, AppError> {
    let (label, der) = decode_pem_or_base64(raw).ok_or_else(AppError::internal)?;
    let pkcs1 = match label.as_deref() {
        Some("CERTIFICATE") => extract_pkcs1_from_x509_cert(&der),
        Some("PUBLIC KEY") => extract_pkcs1_from_spki(&der),
        Some("RSA PUBLIC KEY") => validate_pkcs1_rsa_public_key(&der).map(<[u8]>::to_vec),
        Some(_) => None,
        None => extract_pkcs1_from_spki(&der)
            .or_else(|| extract_pkcs1_from_x509_cert(&der))
            .or_else(|| validate_pkcs1_rsa_public_key(&der).map(<[u8]>::to_vec)),
    }
    .ok_or_else(AppError::internal)?;
    Ok(pkcs1)
}

/// 使用商户 RSA 私钥计算 `RSA-PKCS1-v1.5-SHA256` 签名（Base64 标准编码）。
pub(super) fn rsa_sha256_sign(key: &RsaKeyPair, message: &[u8]) -> Result<String, AppError> {
    let mut sig = vec![0_u8; key.public_modulus_len()];
    key.sign(&RSA_PKCS1_SHA256, &SystemRandom::new(), message, &mut sig)
        .map_err(|_| AppError::internal())?;
    Ok(B64.encode(sig))
}

/// 使用平台 RSA 公钥 / X.509 证书验证 `RSA-PKCS1-v1.5-SHA256` Base64 签名。
pub(super) fn rsa_sha256_verify(
    public_key_raw: &str,
    message: &[u8],
    signature_b64: &str,
    param_name: &'static str,
) -> Result<(), AppError> {
    let pkcs1 = parse_rsa_public_key_pkcs1(public_key_raw)?;
    let sig_bytes = B64
        .decode(signature_b64.trim().as_bytes())
        .map_err(|_| AppError::bad_request().with_param(param_name))?;
    UnparsedPublicKey::new(&RSA_PKCS1_2048_8192_SHA256, &pkcs1)
        .verify(message, &sig_bytes)
        .map_err(|_| AppError::bad_request().with_param(param_name))
}

/// 微信支付 v3 异步回调 `AEAD_AES_256_GCM` 解密。
pub(super) fn aes_256_gcm_decrypt(
    api_v3_key: &str,
    nonce: &str,
    associated_data: &str,
    ciphertext_b64: &str,
) -> Result<Vec<u8>, AppError> {
    if api_v3_key.len() != 32 {
        return Err(AppError::internal());
    }
    let nonce_bytes: [u8; 12] = nonce
        .as_bytes()
        .try_into()
        .map_err(|_| AppError::bad_request().with_param("nonce"))?;
    let mut in_out = B64
        .decode(ciphertext_b64.trim().as_bytes())
        .map_err(|_| AppError::bad_request().with_param("ciphertext"))?;
    if in_out.len() < 16 || in_out.len() > MAX_CIPHERTEXT_BYTES {
        return Err(AppError::bad_request().with_param("ciphertext"));
    }
    let unbound =
        UnboundKey::new(&AES_256_GCM, api_v3_key.as_bytes()).map_err(|_| AppError::internal())?;
    let key = LessSafeKey::new(unbound);
    let plaintext = key
        .open_in_place(
            Nonce::assume_unique_for_key(nonce_bytes),
            Aad::from(associated_data.as_bytes()),
            &mut in_out,
        )
        .map_err(|_| AppError::bad_request().with_param("ciphertext"))?;
    Ok(plaintext.to_vec())
}

// ---- 最小严格 ASN.1 DER 读取器（无 panic、拒绝不定长与尾随垃圾） ----

fn read_tlv(input: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let (&tag, rest) = input.split_first()?;
    let (&first_len, rest) = rest.split_first()?;
    let (len, rest) = if first_len < 0x80 {
        (usize::from(first_len), rest)
    } else {
        let octets = usize::from(first_len & 0x7f);
        // 拒绝不定长（0x80）与超 4 字节长度（> 4 GiB）
        if octets == 0 || octets > 4 || rest.len() < octets {
            return None;
        }
        let (len_bytes, rest) = rest.split_at(octets);
        // 拒绝非最短编码（前导 0 或本可用短格式表示）
        if len_bytes[0] == 0 {
            return None;
        }
        let mut len = 0_usize;
        for &b in len_bytes {
            len = (len << 8) | usize::from(b);
        }
        if len < 0x80 {
            return None;
        }
        (len, rest)
    };
    if rest.len() < len {
        return None;
    }
    let (value, tail) = rest.split_at(len);
    Some((tag, value, tail))
}

/// 校验 DER 是合法的 `RSAPublicKey ::= SEQUENCE { modulus INTEGER, publicExponent INTEGER }`。
fn validate_pkcs1_rsa_public_key(der: &[u8]) -> Option<&[u8]> {
    let (tag, body, tail) = read_tlv(der)?;
    if tag != 0x30 || !tail.is_empty() {
        return None;
    }
    let (n_tag, n_val, rest) = read_tlv(body)?;
    let (e_tag, e_val, end) = read_tlv(rest)?;
    if n_tag != 0x02 || e_tag != 0x02 || !end.is_empty() || n_val.is_empty() || e_val.is_empty() {
        return None;
    }
    // 剔除 DER 正整数符号前导 0x00 后，模长不得低于 2048 位
    let modulus_bytes = n_val.strip_prefix(&[0x00]).unwrap_or(n_val);
    if modulus_bytes.len() < MIN_RSA_MODULUS_BYTES {
        return None;
    }
    Some(der)
}

/// 从 `SubjectPublicKeyInfo ::= SEQUENCE { algorithm AlgorithmIdentifier, subjectPublicKey BIT STRING }`
/// 提取内层 PKCS#1 `RSAPublicKey` DER。
fn extract_pkcs1_from_spki(der: &[u8]) -> Option<Vec<u8>> {
    let (tag, body, tail) = read_tlv(der)?;
    if tag != 0x30 || !tail.is_empty() {
        return None;
    }
    let (alg_tag, alg_body, rest) = read_tlv(body)?;
    if alg_tag != 0x30 || !alg_body.starts_with(RSA_ENCRYPTION_OID_DER) {
        return None;
    }
    let (bits_tag, bits_val, end) = read_tlv(rest)?;
    if bits_tag != 0x03 || !end.is_empty() {
        return None;
    }
    let (&unused_bits, pkcs1) = bits_val.split_first()?;
    if unused_bits != 0 {
        return None;
    }
    validate_pkcs1_rsa_public_key(pkcs1).map(<[u8]>::to_vec)
}

/// 从 X.509 `Certificate` DER 中依次跳过 tbsCertificate 的 version / serialNumber / signature /
/// issuer / validity / subject，提取 `subjectPublicKeyInfo` 并解出 PKCS#1 公钥。
fn extract_pkcs1_from_x509_cert(der: &[u8]) -> Option<Vec<u8>> {
    let (cert_tag, cert_body, cert_tail) = read_tlv(der)?;
    if cert_tag != 0x30 || !cert_tail.is_empty() {
        return None;
    }
    let (tbs_tag, mut cursor, _) = read_tlv(cert_body)?;
    if tbs_tag != 0x30 {
        return None;
    }
    // [0] EXPLICIT Version（可选，v3 证书必带）
    if cursor.first() == Some(&0xa0) {
        let (_, _, next) = read_tlv(cursor)?;
        cursor = next;
    }
    // 跳过 serialNumber(0x02), signature(0x30), issuer(0x30), validity(0x30), subject(0x30)
    for expected_tag in [0x02_u8, 0x30, 0x30, 0x30, 0x30] {
        let (t, _, next) = read_tlv(cursor)?;
        if t != expected_tag {
            return None;
        }
        cursor = next;
    }
    // 下一个完整 TLV 即 subjectPublicKeyInfo（SEQUENCE）
    let (spki_tag, _, rest_after_spki) = read_tlv(cursor)?;
    if spki_tag != 0x30 {
        return None;
    }
    let spki_len = cursor.len().checked_sub(rest_after_spki.len())?;
    extract_pkcs1_from_spki(&cursor[..spki_len])
}

#[cfg(test)]
mod tests {
    use super::*;
    use aws_lc_rs::rsa::{KeySize, PrivateDecryptingKey};
    use aws_lc_rs::signature::KeyPair as _;

    /// 生成真实 2048 位 RSA 密钥对，返回 (PKCS#8 PEM, 裸 Base64 PKCS#8, SPKI PEM, 裸 Base64 SPKI, PKCS#1 PEM)。
    fn generate_test_rsa() -> (String, String, String, String, String) {
        let priv_key = PrivateDecryptingKey::generate(KeySize::Rsa2048).unwrap();
        let pkcs8 = aws_lc_rs::encoding::AsDer::as_der(&priv_key).unwrap();
        let pkcs8_b64 = B64.encode(pkcs8.as_ref());
        let pkcs8_pem =
            format!("-----BEGIN PRIVATE KEY-----\n{pkcs8_b64}\n-----END PRIVATE KEY-----");
        let pair = RsaKeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let pkcs1_pub = pair.public_key().as_ref();
        let pkcs1_pem = format!(
            "-----BEGIN RSA PUBLIC KEY-----\n{}\n-----END RSA PUBLIC KEY-----",
            B64.encode(pkcs1_pub)
        );
        // 按 ASN.1 DER 构造标准 SubjectPublicKeyInfo 包裹 pkcs1_pub
        let spki_der = wrap_spki(pkcs1_pub);
        let spki_b64 = B64.encode(&spki_der);
        let spki_pem = format!("-----BEGIN PUBLIC KEY-----\n{spki_b64}\n-----END PUBLIC KEY-----");
        (pkcs8_pem, pkcs8_b64, spki_pem, spki_b64, pkcs1_pem)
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

    fn wrap_spki(pkcs1_pub: &[u8]) -> Vec<u8> {
        let mut alg = RSA_ENCRYPTION_OID_DER.to_vec();
        alg.extend_from_slice(&[0x05, 0x00]); // NULL
        let alg_seq = der_tlv(0x30, &alg);
        let mut bit_str = Vec::with_capacity(1 + pkcs1_pub.len());
        bit_str.push(0x00);
        bit_str.extend_from_slice(pkcs1_pub);
        let bits = der_tlv(0x03, &bit_str);
        let mut inner = alg_seq;
        inner.extend_from_slice(&bits);
        der_tlv(0x30, &inner)
    }

    /// 构造最小合成 X.509 v3 证书（带真实 SPKI 公钥），用于测试平台证书提取。
    fn wrap_x509_cert(spki_der: &[u8]) -> String {
        let mut tbs = Vec::new();
        tbs.extend_from_slice(&der_tlv(0xa0, &der_tlv(0x02, &[0x02]))); // v3
        tbs.extend_from_slice(&der_tlv(0x02, &[0x01])); // serialNumber
        tbs.extend_from_slice(&der_tlv(0x30, RSA_ENCRYPTION_OID_DER)); // signature alg
        tbs.extend_from_slice(&der_tlv(0x30, &[])); // issuer
        tbs.extend_from_slice(&der_tlv(0x30, &[])); // validity
        tbs.extend_from_slice(&der_tlv(0x30, &[])); // subject
        tbs.extend_from_slice(spki_der); // subjectPublicKeyInfo
        let mut cert_inner = der_tlv(0x30, &tbs);
        cert_inner.extend_from_slice(&der_tlv(0x30, RSA_ENCRYPTION_OID_DER));
        cert_inner.extend_from_slice(&der_tlv(0x03, &[0x00, 0x01]));
        let cert_der = der_tlv(0x30, &cert_inner);
        format!(
            "-----BEGIN CERTIFICATE-----\n{}\n-----END CERTIFICATE-----",
            B64.encode(cert_der)
        )
    }

    #[test]
    fn rsa_sign_and_verify_supports_pem_bare_base64_and_x509_cert() {
        let (pkcs8_pem, pkcs8_b64, spki_pem, spki_b64, pkcs1_pem) = generate_test_rsa();
        let msg = b"app_id=20210001&out_trade_no=okp1&total_amount=70.00";
        let key_from_pem = parse_rsa_private_key(&pkcs8_pem).unwrap();
        let key_from_bare = parse_rsa_private_key(&pkcs8_b64).unwrap();
        let sig = rsa_sha256_sign(&key_from_pem, msg).unwrap();
        let sig2 = rsa_sha256_sign(&key_from_bare, msg).unwrap();
        assert_eq!(sig, sig2, "PKCS#1 v1.5 签名确定性一致");

        let spki_der = B64.decode(spki_b64.as_bytes()).unwrap();
        let cert_pem = wrap_x509_cert(&spki_der);
        let escaped_pem = spki_pem.replace('\n', "\\n");

        for pub_key in [&spki_pem, &spki_b64, &pkcs1_pem, &cert_pem, &escaped_pem] {
            rsa_sha256_verify(pub_key, msg, &sig, "sign").unwrap();
        }
        // 篡改报文或签名必须失败
        assert!(rsa_sha256_verify(&spki_pem, b"tampered", &sig, "sign").is_err());
        assert!(rsa_sha256_verify(&cert_pem, msg, "AAAA", "sign").is_err());
    }

    #[test]
    fn aes_256_gcm_roundtrip_enforces_aad_and_key_length() {
        let key = "0123456789abcdef0123456789abcdef";
        let nonce = "123456789012";
        let aad = "transaction";
        let plaintext = br#"{"out_trade_no":"okp1","trade_state":"SUCCESS"}"#;
        let unbound = UnboundKey::new(&AES_256_GCM, key.as_bytes()).unwrap();
        let less_safe = LessSafeKey::new(unbound);
        let nonce_bytes: [u8; 12] = nonce.as_bytes().try_into().unwrap();
        let mut buf = plaintext.to_vec();
        less_safe
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key(nonce_bytes),
                Aad::from(aad.as_bytes()),
                &mut buf,
            )
            .unwrap();
        let ct_b64 = B64.encode(&buf);
        let decrypted = aes_256_gcm_decrypt(key, nonce, aad, &ct_b64).unwrap();
        assert_eq!(decrypted, plaintext);
        // AAD 篡改必须失败
        assert!(aes_256_gcm_decrypt(key, nonce, "wrong_aad", &ct_b64).is_err());
        // 短密钥拒绝
        assert!(aes_256_gcm_decrypt("short", nonce, aad, &ct_b64).is_err());
    }
}
