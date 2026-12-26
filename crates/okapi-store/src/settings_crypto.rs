//! `settings` 表敏感字段的静态信封加密（HKDF-SHA256 域隔离 `oks2:<hex>`，AAD 绑定 `settings.key`）。
//!
//! - 配置 `OKAPI_MASTER_KEY` 后，写库前将支付私钥 / Webhook 密钥 / OAuth `client_secret` /
//!   SMTP 密码 / 通知 Webhook / Turnstile 密钥 / GCS 私钥等敏感叶节点自动封成 `oks2:<hex>`；
//! - 读库时按 `settings.key` 透明解密；无 `oks2:` 前缀的历史明文原样兼容；
//! - `okapi seal-credentials [--rotate]` 可一次性封装存量明文并在线轮换旧主密钥密文。

use crate::credential::{KeyRing, SealStats};
use crate::error::StoreError;
use serde_json::{Map, Value};
use sqlx::PgPool;

pub const SETTING_SECRET_PREFIX: &str = "oks2:";
const SETTING_MAGIC_V2: [u8; 4] = *b"oks2";
const SETTING_DOMAIN_V2: &[u8] = b"okapi:setting:v2";
const MAX_CAS_RETRIES: usize = 3;

/// 判断 JSON 对象字段名是否为敏感密钥字段（按 `_`/`-`/`.` 切段，与控制面脱敏判据保持一致）。
#[must_use]
pub fn is_secret_field(name: &str) -> bool {
    name.to_ascii_lowercase()
        .split(['_', '-', '.'])
        .any(|segment| {
            matches!(
                segment,
                "key"
                    | "secret"
                    | "password"
                    | "passwd"
                    | "token"
                    | "credential"
                    | "credentials"
                    | "webhook"
            )
        })
}

/// 判断整键（顶层标量值）本身是否属于敏感设置键（如 `turnstile_secret`）。
#[must_use]
pub fn is_secret_setting_key(setting_key: &str) -> bool {
    is_secret_field(setting_key)
}

fn seal_leaf(ring: &KeyRing, setting_key: &str, plain: &str) -> Result<String, StoreError> {
    if plain.is_empty() || plain.starts_with(SETTING_SECRET_PREFIX) {
        return Ok(plain.to_owned());
    }
    let ctx = format!(":{setting_key}");
    let raw = ring.seal_v2(
        SETTING_MAGIC_V2,
        SETTING_DOMAIN_V2,
        ctx.as_bytes(),
        plain.as_bytes(),
        "setting_secret_seal_failed",
    )?;
    Ok(format!("{SETTING_SECRET_PREFIX}{}", hex::encode(raw)))
}

fn open_leaf(ring: &KeyRing, setting_key: &str, stored: &str) -> Result<String, StoreError> {
    let Some(hex_body) = stored.strip_prefix(SETTING_SECRET_PREFIX) else {
        return Ok(stored.to_owned());
    };
    let raw = hex::decode(hex_body)
        .map_err(|_| StoreError::InvalidData("setting_secret_envelope_invalid"))?;
    let ctx = format!(":{setting_key}");
    let plain = ring.open_v2(
        SETTING_MAGIC_V2,
        SETTING_DOMAIN_V2,
        ctx.as_bytes(),
        &raw,
        "setting_secret_open_failed",
    )?;
    String::from_utf8(plain)
        .map_err(|_| StoreError::InvalidData("setting_secret_plaintext_invalid"))
}

fn seal_value_with_ring(
    ring: &KeyRing,
    setting_key: &str,
    value: &Value,
    encrypt_scalar: bool,
) -> Result<Value, StoreError> {
    match value {
        Value::String(s) if encrypt_scalar => Ok(Value::String(seal_leaf(ring, setting_key, s)?)),
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (k, v) in map {
                let child = seal_value_with_ring(ring, setting_key, v, is_secret_field(k))?;
                out.insert(k.clone(), child);
            }
            Ok(Value::Object(out))
        }
        Value::Array(items) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                out.push(seal_value_with_ring(ring, setting_key, item, false)?);
            }
            Ok(Value::Array(out))
        }
        other => Ok(other.clone()),
    }
}

fn open_value_with_ring(
    ring: Option<&KeyRing>,
    setting_key: &str,
    value: Value,
) -> Result<Value, StoreError> {
    match value {
        Value::String(s) if s.starts_with(SETTING_SECRET_PREFIX) => {
            let ring = ring.ok_or(StoreError::InvalidData(
                "setting_secret_sealed_but_no_master_key",
            ))?;
            Ok(Value::String(open_leaf(ring, setting_key, &s)?))
        }
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (k, v) in map {
                out.insert(k, open_value_with_ring(ring, setting_key, v)?);
            }
            Ok(Value::Object(out))
        }
        Value::Array(items) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                out.push(open_value_with_ring(ring, setting_key, item)?);
            }
            Ok(Value::Array(out))
        }
        other => Ok(other),
    }
}

fn needs_seal_or_rotate(ring: &KeyRing, value: &Value, encrypt_scalar: bool, rotate: bool) -> bool {
    match value {
        Value::String(s) if encrypt_scalar && !s.is_empty() => {
            if let Some(hex_body) = s.strip_prefix(SETTING_SECRET_PREFIX) {
                if rotate {
                    !hex::decode(hex_body)
                        .is_ok_and(|raw| ring.is_current_v2(SETTING_MAGIC_V2, &raw))
                } else {
                    false
                }
            } else {
                true
            }
        }
        Value::String(s) if rotate && s.starts_with(SETTING_SECRET_PREFIX) => {
            let Some(hex_body) = s.strip_prefix(SETTING_SECRET_PREFIX) else {
                return false;
            };
            !hex::decode(hex_body).is_ok_and(|raw| ring.is_current_v2(SETTING_MAGIC_V2, &raw))
        }
        Value::Object(map) => map
            .iter()
            .any(|(k, v)| needs_seal_or_rotate(ring, v, is_secret_field(k), rotate)),
        Value::Array(items) => items
            .iter()
            .any(|item| needs_seal_or_rotate(ring, item, false, rotate)),
        _ => false,
    }
}

/// 写库前加密 `settings.value` 中的敏感叶字段（未配置主密钥时原样返回）。
pub fn seal_setting_value(
    master_key_spec: Option<&str>,
    setting_key: &str,
    value: &Value,
) -> Result<Value, StoreError> {
    let Some(spec) = master_key_spec else {
        return Ok(value.clone());
    };
    let ring = KeyRing::parse(spec)?;
    seal_value_with_ring(
        &ring,
        setting_key,
        value,
        is_secret_setting_key(setting_key),
    )
}

/// 读库后透明解密 `settings.value` 中的 `oks2:` 信封（历史明文原样返回）。
pub fn open_setting_value(
    master_key_spec: Option<&str>,
    setting_key: &str,
    value: Value,
) -> Result<Value, StoreError> {
    let ring = master_key_spec.map(KeyRing::parse).transpose()?;
    open_value_with_ring(ring.as_ref(), setting_key, value)
}

/// 解密单条设置字符串（如 `turnstile_secret`）。
pub fn open_setting_string(
    master_key_spec: Option<&str>,
    setting_key: &str,
    stored: &str,
) -> Result<String, StoreError> {
    if !stored.starts_with(SETTING_SECRET_PREFIX) {
        return Ok(stored.to_owned());
    }
    let spec = master_key_spec.ok_or(StoreError::InvalidData(
        "setting_secret_sealed_but_no_master_key",
    ))?;
    let ring = KeyRing::parse(spec)?;
    open_leaf(&ring, setting_key, stored)
}

/// 封装或轮换存量 `settings` 表中的敏感字段（逐键 CAS + 冲突重试，供 `okapi seal-credentials [--rotate]` 调用）。
/// 返回 `(stats, unreadable_keys, conflict_keys)`。
pub async fn seal_or_rotate_settings(
    pg: &PgPool,
    master_key_spec: &str,
    rotate: bool,
) -> Result<(SealStats, Vec<String>, Vec<String>), StoreError> {
    let ring = KeyRing::parse(master_key_spec)?;
    let rows: Vec<(String, Value)> = sqlx::query_as("SELECT key, value FROM settings ORDER BY key")
        .fetch_all(pg)
        .await?;
    let mut stats = SealStats::default();
    let mut unreadable_keys = Vec::new();
    let mut conflict_keys = Vec::new();
    for (key, mut stored) in rows {
        let top_secret = is_secret_setting_key(&key);
        let mut resolved = false;
        for attempt in 0..=MAX_CAS_RETRIES {
            if !needs_seal_or_rotate(&ring, &stored, top_secret, rotate) {
                stats.already_sealed += 1;
                resolved = true;
                break;
            }
            let Ok(plain) = open_value_with_ring(Some(&ring), &key, stored.clone()) else {
                unreadable_keys.push(key.clone());
                resolved = true;
                break;
            };
            let sealed = seal_value_with_ring(&ring, &key, &plain, top_secret)?;
            let affected = sqlx::query(
                "UPDATE settings SET value = $2, updated_at = now() \
                 WHERE key = $1 AND value = $3",
            )
            .bind(&key)
            .bind(&sealed)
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
            let Some(fresh): Option<Value> =
                sqlx::query_scalar("SELECT value FROM settings WHERE key = $1")
                    .bind(&key)
                    .fetch_optional(pg)
                    .await?
            else {
                resolved = true;
                break;
            };
            stored = fresh;
        }
        if !resolved {
            conflict_keys.push(key);
        }
    }
    Ok((stats, unreadable_keys, conflict_keys))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn round_trips_nested_secret_fields_and_keeps_non_secrets_readable() {
        let key_a = hex::encode([11u8; 32]);
        let key_b = hex::encode([22u8; 32]);
        let input = json!({
            "api_base": "https://api.stripe.com",
            "secret_key": "sk_live_123",
            "webhook_secret": "whsec_456",
            "max_tokens": 4096
        });
        let sealed = seal_setting_value(Some(&key_a), "payment_stripe", &input).unwrap();
        assert_eq!(sealed["api_base"], "https://api.stripe.com");
        assert_eq!(sealed["max_tokens"], 4096);
        assert!(
            sealed["secret_key"]
                .as_str()
                .unwrap()
                .starts_with(SETTING_SECRET_PREFIX)
        );
        assert!(
            sealed["webhook_secret"]
                .as_str()
                .unwrap()
                .starts_with(SETTING_SECRET_PREFIX)
        );

        let ring = format!("{key_b},{key_a}");
        let opened = open_setting_value(Some(&ring), "payment_stripe", sealed.clone()).unwrap();
        assert_eq!(opened, input);
        // AAD 绑定 settings.key：换键名必须拒解
        assert!(open_setting_value(Some(&ring), "payment_epay", sealed).is_err());
    }
}
