//! 渠道凭证落库信封（AES-256-GCM + HKDF-SHA256 域隔离 + 版本化密钥环）。
//!
//! 密钥环格式（`OKAPI_MASTER_KEY`，可叠加 `OKAPI_MASTER_KEY_PREVIOUS`）：
//! - 单把 32 字节 hex，或英文逗号分隔的多把 32 字节 hex（第一把为当前写密钥，其余为历史解密密钥）。
//!
//! 落库布局：
//! - **v2（当前写入格式）**：`okc2(4B) || key_id(8B) || nonce(12B) || ciphertext_with_tag`
//!   - `key_id` = `SHA-256("okapi:key-id:v1" || raw_key)[..8]`，零泄漏主密钥且 $O(1)$ 定位密钥环条目。
//!   - AES-256-GCM 密钥由 RFC 5869 HKDF-SHA256 派生（`salt = "okapi-master-hkdf-v2"`，`info = domain`），
//!     使渠道凭证、TOTP、可复制 API Key 各自使用密码学独立的子密钥；AAD 绑定 `magic || key_id || domain || context`。
//! - **v1（历史只读兼容）**：`okc1(4B) || nonce(12B) || ciphertext`，直接使用主密钥原始 32 字节解密。
//! - **无前缀（历史明文）**：升级前落库明文按 UTF-8 读取，写入时升级为 `okc2`；离线一次性收口/轮换用
//!   `okapi seal-credentials [--rotate]`。

use crate::StoreError;
use aes_gcm::aead::{Aead, AeadCore, KeyInit, OsRng, Payload};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use hmac::{Hmac, KeyInit as HmacKeyInit, Mac};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, RwLock};
use zeroize::Zeroize;

/// 历史 v1 信封前缀（原始主密钥、无 AAD）。
const MAGIC_V1: [u8; 4] = *b"okc1";
/// 当前 v2 渠道凭证信封前缀（HKDF 域隔离 + key_id + AAD）。
const MAGIC_V2: [u8; 4] = *b"okc2";
/// 当前 v2 出口代理 URL 信封前缀（独立 HKDF 域 `okapi:proxy:v2`）。
pub(crate) const MAGIC_PROXY_V2: [u8; 4] = *b"okp2";
const DOMAIN_CREDENTIAL: &[u8] = b"okapi:credential:v2";
const DOMAIN_PROXY: &[u8] = b"okapi:proxy:v2";
const HKDF_SALT_V2: &[u8] = b"okapi-master-hkdf-v2";
const KEY_ID_TAG: &[u8] = b"okapi:key-id:v1";

pub(crate) const KEY_ID_LEN: usize = 8;
pub(crate) const NONCE_LEN: usize = 12;
pub(crate) const TAG_LEN: usize = 16;
pub(crate) const V2_MIN_LEN: usize = 4 + KEY_ID_LEN + NONCE_LEN + TAG_LEN;

/// RFC 5869 HKDF-SHA256（Extract + Expand）。
pub(crate) fn hkdf_sha256(salt: &[u8], ikm: &[u8], info: &[u8], out: &mut [u8]) {
    type HmacSha256 = Hmac<Sha256>;

    let salt_bytes = if salt.is_empty() {
        &[0u8; 32][..]
    } else {
        salt
    };
    let mut extract = <HmacSha256 as HmacKeyInit>::new_from_slice(salt_bytes)
        .expect("HMAC-SHA256 accepts any key length");
    extract.update(ikm);
    let mut prk = extract.finalize().into_bytes();

    let mut prev: &[u8] = &[];
    let mut prev_buf = [0u8; 32];
    let mut written = 0usize;
    let mut counter = 1u8;
    while written < out.len() {
        let mut expand = <HmacSha256 as HmacKeyInit>::new_from_slice(&prk)
            .expect("HMAC-SHA256 accepts 32-byte PRK");
        expand.update(prev);
        expand.update(info);
        expand.update(&[counter]);
        let mut block = expand.finalize().into_bytes();
        prev_buf.copy_from_slice(&block);
        block.as_mut_slice().zeroize();
        prev = &prev_buf;

        let take = (out.len() - written).min(prev_buf.len());
        out[written..written + take].copy_from_slice(&prev_buf[..take]);
        written += take;
        counter = counter.checked_add(1).expect("HKDF output <= 255 blocks");
    }
    prk.as_mut_slice().zeroize();
    prev_buf.zeroize();
}

#[derive(Clone)]
pub(crate) struct KeyEntry {
    raw: [u8; 32],
    id: [u8; KEY_ID_LEN],
    credential_cipher: Aes256Gcm,
    proxy_cipher: Aes256Gcm,
    legacy_cipher: Aes256Gcm,
}

impl Drop for KeyEntry {
    fn drop(&mut self) {
        self.raw.zeroize();
    }
}

fn derive_subkey_cipher(raw: &[u8; 32], domain: &[u8]) -> Aes256Gcm {
    let mut subkey = [0u8; 32];
    hkdf_sha256(HKDF_SALT_V2, raw, domain, &mut subkey);
    let cipher = Aes256Gcm::new(&Key::<Aes256Gcm>::from(subkey));
    subkey.zeroize();
    cipher
}

impl KeyEntry {
    fn from_hex(hex_str: &str) -> Result<Self, StoreError> {
        let mut bytes = hex::decode(hex_str.trim())
            .map_err(|_| StoreError::InvalidData("master_key_not_hex"))?;
        if bytes.len() != 32 {
            bytes.zeroize();
            return Err(StoreError::InvalidData("master_key_must_be_32_bytes"));
        }
        let mut raw = [0u8; 32];
        raw.copy_from_slice(&bytes);
        bytes.zeroize();
        let mut hasher = Sha256::new();
        hasher.update(KEY_ID_TAG);
        hasher.update(raw);
        let digest = hasher.finalize();
        let mut id = [0u8; KEY_ID_LEN];
        id.copy_from_slice(&digest[..KEY_ID_LEN]);
        let credential_cipher = derive_subkey_cipher(&raw, DOMAIN_CREDENTIAL);
        let proxy_cipher = derive_subkey_cipher(&raw, DOMAIN_PROXY);
        let legacy_cipher = Aes256Gcm::new(&Key::<Aes256Gcm>::from(raw));
        Ok(Self {
            raw,
            id,
            credential_cipher,
            proxy_cipher,
            legacy_cipher,
        })
    }

    pub(crate) fn derive_cipher(&self, domain: &[u8]) -> Aes256Gcm {
        if domain == DOMAIN_CREDENTIAL {
            return self.credential_cipher.clone();
        }
        if domain == DOMAIN_PROXY {
            return self.proxy_cipher.clone();
        }
        derive_subkey_cipher(&self.raw, domain)
    }

    pub(crate) fn legacy_cipher(&self) -> Aes256Gcm {
        self.legacy_cipher.clone()
    }
}

/// 版本化主密钥环：首项为当前写入密钥，其余为轮换期只读历史密钥。
#[derive(Clone)]
pub(crate) struct KeyRing {
    keys: Vec<KeyEntry>,
}

const KEY_RING_CACHE_CAP: usize = 32;
static KEY_RING_CACHE: LazyLock<RwLock<HashMap<[u8; 32], Arc<KeyRing>>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

impl KeyRing {
    /// 按主密钥环规格的 SHA-256 指纹进程级缓存已解析密钥环与预派生 AES-256-GCM 轮密钥，
    /// 避免每次 `credential::open` / `seal` 重跑 hex 解码 + HKDF-SHA256 + AES 密钥扩展（10–20×）。
    pub(crate) fn cached(spec: &str) -> Result<Arc<Self>, StoreError> {
        let trimmed = spec.trim();
        let fingerprint: [u8; 32] = Sha256::digest(trimmed.as_bytes()).into();
        {
            let guard = KEY_RING_CACHE
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(hit) = guard.get(&fingerprint) {
                return Ok(Arc::clone(hit));
            }
        }
        let parsed = Arc::new(Self::parse(trimmed)?);
        let mut guard = KEY_RING_CACHE
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.len() >= KEY_RING_CACHE_CAP {
            guard.clear();
        }
        guard.insert(fingerprint, Arc::clone(&parsed));
        Ok(parsed)
    }
    pub(crate) fn parse(spec: &str) -> Result<Self, StoreError> {
        let trimmed = spec.trim();
        if trimmed.is_empty() {
            return Err(StoreError::InvalidData("master_key_not_hex"));
        }
        let mut keys: Vec<KeyEntry> = Vec::new();
        for part in trimmed.split(',') {
            let entry = KeyEntry::from_hex(part)?;
            if !keys.iter().any(|existing| existing.raw == entry.raw) {
                keys.push(entry);
            }
        }
        if keys.is_empty() {
            return Err(StoreError::InvalidData("master_key_not_hex"));
        }
        Ok(Self { keys })
    }

    pub(crate) fn active(&self) -> &KeyEntry {
        &self.keys[0]
    }

    pub(crate) fn iter(&self) -> impl Iterator<Item = &KeyEntry> {
        self.keys.iter()
    }

    pub(crate) fn is_current_v2(&self, magic: [u8; 4], stored: &[u8]) -> bool {
        stored.len() >= V2_MIN_LEN
            && stored.starts_with(&magic)
            && &stored[4..4 + KEY_ID_LEN] == self.active().id.as_slice()
    }

    pub(crate) fn seal_v2(
        &self,
        magic: [u8; 4],
        domain: &[u8],
        context_aad: &[u8],
        plaintext: &[u8],
        err_code: &'static str,
    ) -> Result<Vec<u8>, StoreError> {
        let active = self.active();
        let cipher = active.derive_cipher(domain);
        let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
        let aad = build_v2_aad(magic, &active.id, domain, context_aad);
        let ct = cipher
            .encrypt(
                &nonce,
                Payload {
                    msg: plaintext,
                    aad: &aad,
                },
            )
            .map_err(|_| StoreError::InvalidData(err_code))?;
        let mut out = Vec::with_capacity(4 + KEY_ID_LEN + NONCE_LEN + ct.len());
        out.extend_from_slice(&magic);
        out.extend_from_slice(&active.id);
        out.extend_from_slice(&nonce);
        out.extend(ct);
        Ok(out)
    }

    pub(crate) fn open_v2(
        &self,
        magic: [u8; 4],
        domain: &[u8],
        context_aad: &[u8],
        stored: &[u8],
        err_code: &'static str,
    ) -> Result<Vec<u8>, StoreError> {
        if stored.len() < V2_MIN_LEN || !stored.starts_with(&magic) {
            return Err(StoreError::InvalidData(err_code));
        }
        let key_id = &stored[4..4 + KEY_ID_LEN];
        let nonce: [u8; NONCE_LEN] = stored[4 + KEY_ID_LEN..4 + KEY_ID_LEN + NONCE_LEN]
            .try_into()
            .map_err(|_| StoreError::InvalidData(err_code))?;
        let ct = &stored[4 + KEY_ID_LEN + NONCE_LEN..];
        let aad = build_v2_aad(magic, key_id, domain, context_aad);
        for entry in self.keys.iter().filter(|e| e.id.as_slice() == key_id) {
            if let Ok(plain) = entry
                .derive_cipher(domain)
                .decrypt(&Nonce::from(nonce), Payload { msg: ct, aad: &aad })
            {
                return Ok(plain);
            }
        }
        Err(StoreError::InvalidData(err_code))
    }

    pub(crate) fn seal_credential(&self, plaintext: &str) -> Result<Vec<u8>, StoreError> {
        self.seal_v2(
            MAGIC_V2,
            DOMAIN_CREDENTIAL,
            &[],
            plaintext.as_bytes(),
            "credential_seal_failed",
        )
    }

    pub(crate) fn seal_proxy(&self, plaintext: &str) -> Result<Vec<u8>, StoreError> {
        self.seal_v2(
            MAGIC_PROXY_V2,
            DOMAIN_PROXY,
            &[],
            plaintext.as_bytes(),
            "proxy_seal_failed",
        )
    }

    pub(crate) fn open_credential(&self, stored: &[u8]) -> Result<String, StoreError> {
        if !is_sealed(stored) {
            return String::from_utf8(stored.to_vec())
                .map_err(|_| StoreError::InvalidData("channel_key credential not utf-8"));
        }
        let plain = if stored.starts_with(&MAGIC_PROXY_V2) && stored.len() >= V2_MIN_LEN {
            self.open_v2(
                MAGIC_PROXY_V2,
                DOMAIN_PROXY,
                &[],
                stored,
                "proxy_open_failed",
            )?
        } else if stored.starts_with(&MAGIC_V2) && stored.len() >= V2_MIN_LEN {
            self.open_v2(
                MAGIC_V2,
                DOMAIN_CREDENTIAL,
                &[],
                stored,
                "credential_open_failed",
            )?
        } else {
            open_v1_with_ring(self, stored)?
        };
        String::from_utf8(plain)
            .map_err(|_| StoreError::InvalidData("channel_key credential not utf-8"))
    }
}

fn build_v2_aad(magic: [u8; 4], key_id: &[u8], domain: &[u8], context_aad: &[u8]) -> Vec<u8> {
    let mut aad = Vec::with_capacity(magic.len() + key_id.len() + domain.len() + context_aad.len());
    aad.extend_from_slice(&magic);
    aad.extend_from_slice(key_id);
    aad.extend_from_slice(domain);
    aad.extend_from_slice(context_aad);
    aad
}

/// 校验主密钥环语法并确保每把密钥均合法（供启动探测调用）。
pub fn validate_master_key(master_key_spec: &str) -> Result<(), StoreError> {
    let _ = KeyRing::parse(master_key_spec)?;
    Ok(())
}

const V1_MIN_LEN: usize = MAGIC_V1.len() + NONCE_LEN + 16;

/// 该字节串是否为本模块封装的密文（v1 `okc1`、v2 渠道 `okc2` 或 v2 代理 `okp2`；
/// v1 至少含 4B 魔数 + 12B nonce + 16B GCM tag）。
#[must_use]
pub fn is_sealed(stored: &[u8]) -> bool {
    (stored.len() >= V2_MIN_LEN
        && (stored.starts_with(&MAGIC_V2) || stored.starts_with(&MAGIC_PROXY_V2)))
        || (stored.len() >= V1_MIN_LEN && stored.starts_with(&MAGIC_V1))
}

/// 该密文是否已由当前活跃主密钥使用最新 v2 信封封装。
pub fn is_current_sealed(master_key_spec: &str, stored: &[u8]) -> Result<bool, StoreError> {
    let ring = KeyRing::cached(master_key_spec)?;
    Ok(ring.is_current_v2(MAGIC_V2, stored))
}

/// 封装一条凭证（使用密钥环中当前活跃主密钥 + HKDF-SHA256 `okc2` 信封）。
pub fn seal(master_key_spec: &str, plaintext: &str) -> Result<Vec<u8>, StoreError> {
    let ring = KeyRing::cached(master_key_spec)?;
    ring.seal_v2(
        MAGIC_V2,
        DOMAIN_CREDENTIAL,
        &[],
        plaintext.as_bytes(),
        "credential_seal_failed",
    )
}

/// 落库形态：配了主密钥就封，没配就退回明文。
///
/// 没配主密钥仍放行（而不是拒绝建渠道）是刻意的：加密是本次补上的能力，
/// 不该让既有部署一升级就建不了渠道。缺密钥的告警在 `warn_if_unprotected`。
pub fn seal_or_plain(
    master_key_spec: Option<&str>,
    plaintext: &str,
) -> Result<Vec<u8>, StoreError> {
    match master_key_spec {
        Some(key) => seal(key, plaintext),
        None => Ok(plaintext.as_bytes().to_vec()),
    }
}

/// 封装一条出口代理 URL（独立 HKDF 域 `okapi:proxy:v2`，魔数 `okp2`）。
pub fn seal_proxy(master_key_spec: &str, plaintext: &str) -> Result<Vec<u8>, StoreError> {
    let ring = KeyRing::cached(master_key_spec)?;
    ring.seal_proxy(plaintext)
}

/// 出口代理 URL 落库形态：配了主密钥就封 `okp2`，没配退回明文。
pub fn seal_proxy_or_plain(
    master_key_spec: Option<&str>,
    plaintext: &str,
) -> Result<Vec<u8>, StoreError> {
    match master_key_spec {
        Some(key) => seal_proxy(key, plaintext),
        None => Ok(plaintext.as_bytes().to_vec()),
    }
}

/// 读出一条凭证或代理 URL：支持 `okp2` / `okc2`（按 `key_id` 定向解密）、历史 `okc1` 与历史明文。
pub fn open(master_key_spec: Option<&str>, stored: &[u8]) -> Result<String, StoreError> {
    if !is_sealed(stored) {
        return String::from_utf8(stored.to_vec())
            .map_err(|_| StoreError::InvalidData("channel_key credential not utf-8"));
    }
    let key = master_key_spec.ok_or(StoreError::InvalidData(
        "credential_sealed_but_no_master_key",
    ))?;
    let ring = KeyRing::cached(key)?;
    ring.open_credential(stored)
}

fn open_v1_with_ring(ring: &KeyRing, stored: &[u8]) -> Result<Vec<u8>, StoreError> {
    let body = &stored[MAGIC_V1.len()..];
    if body.len() < NONCE_LEN {
        return Err(StoreError::InvalidData("credential_ciphertext_too_short"));
    }
    let (nonce, ct) = body.split_at(NONCE_LEN);
    let nonce: [u8; NONCE_LEN] = nonce
        .try_into()
        .map_err(|_| StoreError::InvalidData("credential_ciphertext_too_short"))?;
    for entry in ring.iter() {
        if let Ok(plain) = entry.legacy_cipher().decrypt(&Nonce::from(nonce), ct) {
            return Ok(plain);
        }
    }
    Err(StoreError::InvalidData("credential_open_failed"))
}

/// OAuth 订阅凭证（IMPLEMENTATION §11.38）：与静态 key 共用同一个 `credential_ciphertext` 列，
/// 明文是一份 JSON。识别靠 `kind = "oauth"`，非 JSON / 非此形状的凭证一律是静态 key。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct OAuthCredential {
    pub access_token: String,
    /// Empty for manually imported access tokens that cannot be refreshed.
    #[serde(default)]
    pub refresh_token: String,
    /// access token 到期 unix 秒；0 means unknown for access-token-only imports.
    #[serde(default)]
    pub expires_at: i64,
    /// ChatGPT 账号 id（codex 必带）；anthropic_max：换码响应里的账号/组织 UUID
    /// （全伪装 metadata.user_id 用，见 `okapi_providers::profiles::identity`，常为 None）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    /// 账号的可读标识（邮箱），只用于控制台展示，不参与鉴权或身份模拟。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_label: Option<String>,
    /// token 端点最近一次回报的已授 scope（空格分隔）。刷新被拒 `invalid_scope` 时据此判断能否
    /// 退回旧 scope：原本就授过的 scope 不能因上游一次误报被降级。旧凭证没有此字段。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
}

impl OAuthCredential {
    /// 从明文凭证里认出 OAuth 形态；静态 key 返回 None。
    #[must_use]
    pub fn parse(plaintext: &str) -> Option<Self> {
        let trimmed = plaintext.trim_start();
        if !trimmed.starts_with('{') {
            return None;
        }
        let value: serde_json::Value = serde_json::from_str(trimmed).ok()?;
        if value.get("kind").and_then(serde_json::Value::as_str) != Some("oauth") {
            return None;
        }
        serde_json::from_value(value).ok()
    }

    /// 落库明文。
    #[must_use]
    pub fn to_plaintext(&self) -> String {
        let mut value = serde_json::to_value(self).unwrap_or_default();
        if let Some(obj) = value.as_object_mut() {
            obj.insert(
                "kind".to_owned(),
                serde_json::Value::String("oauth".to_owned()),
            );
        }
        value.to_string()
    }

    /// 到期前 `margin_secs` 内即视为需要刷新。
    #[must_use]
    pub fn needs_refresh(&self, now: i64, margin_secs: i64) -> bool {
        if !self.can_refresh() {
            // An unknown expiry must not be fabricated. Known expiry only triggers invalidation
            // when actually expired, never early refresh of a token without refresh authority.
            return self.expires_at > 0 && self.expires_at <= now;
        }
        self.expires_at <= now.saturating_add(margin_secs)
    }

    #[must_use]
    pub fn can_refresh(&self) -> bool {
        !self.refresh_token.trim().is_empty()
    }
}

/// 未配主密钥时提示一次：凭证会明文落库。
pub fn warn_if_unprotected(master_key_spec: Option<&str>) {
    if master_key_spec.is_none() {
        tracing::warn!("未配置 OKAPI_MASTER_KEY，渠道凭证将明文落库");
    }
}

/// `seal_existing` / `rotate_existing` 的统计。
#[derive(Debug, Default)]
pub struct SealStats {
    /// 本次新封或重加密的行。
    pub sealed: u64,
    /// 已满足目标密文形态、跳过的行。
    pub already_sealed: u64,
    /// 非 UTF-8 或无法解密、跳过的行 ID。
    pub unreadable: Vec<i64>,
    /// 并发写入导致 CAS 多次重试仍未落盘的行 ID（运维不得在此之前摘除旧主密钥）。
    pub conflicts: Vec<i64>,
}

/// 把存量明文凭证一次性封起来（`okapi seal-credentials`）。
///
/// 幂等：已带 `okc1`/`okc2` 前缀的行跳过，重复跑不会二次封装。逐行 CAS 更新。
pub async fn seal_existing(
    pool: &sqlx::PgPool,
    master_key_spec: &str,
) -> Result<SealStats, StoreError> {
    seal_or_rotate_channel_keys(pool, master_key_spec, false).await
}

/// 轮换升级存量渠道凭证（`okapi seal-credentials --rotate`）：
/// 将明文、历史 `okc1` 以及旧主密钥封装的 `okc2` 统一重加密为当前活跃密钥的 `okc2`。
pub async fn rotate_existing(
    pool: &sqlx::PgPool,
    master_key_spec: &str,
) -> Result<SealStats, StoreError> {
    seal_or_rotate_channel_keys(pool, master_key_spec, true).await
}

const MAX_CAS_RETRIES: usize = 3;

async fn seal_or_rotate_channel_keys(
    pool: &sqlx::PgPool,
    master_key_spec: &str,
    rotate: bool,
) -> Result<SealStats, StoreError> {
    let ring = KeyRing::parse(master_key_spec)?;
    let rows: Vec<(i64, Vec<u8>)> =
        sqlx::query_as("SELECT id, credential_ciphertext FROM channel_keys ORDER BY id")
            .fetch_all(pool)
            .await?;
    let mut stats = SealStats::default();
    for (id, mut stored) in rows {
        let mut resolved = false;
        for attempt in 0..=MAX_CAS_RETRIES {
            let skip = if rotate {
                ring.is_current_v2(MAGIC_V2, &stored)
            } else {
                is_sealed(&stored)
            };
            if skip {
                stats.already_sealed += 1;
                resolved = true;
                break;
            }
            let Ok(plain) = ring.open_credential(&stored) else {
                stats.unreadable.push(id);
                resolved = true;
                break;
            };
            let sealed = ring.seal_credential(&plain)?;
            let affected = sqlx::query(
                "UPDATE channel_keys SET credential_ciphertext = $2, updated_at = now() \
                 WHERE id = $1 AND credential_ciphertext = $3",
            )
            .bind(id)
            .bind(sealed)
            .bind(&stored)
            .execute(pool)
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
            let Some(fresh): Option<Vec<u8>> =
                sqlx::query_scalar("SELECT credential_ciphertext FROM channel_keys WHERE id = $1")
                    .bind(id)
                    .fetch_optional(pool)
                    .await?
            else {
                resolved = true;
                break;
            };
            stored = fresh;
        }
        if !resolved {
            stats.conflicts.push(id);
        }
    }
    Ok(stats)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key_a() -> String {
        hex::encode([7u8; 32])
    }

    fn key_b() -> String {
        hex::encode([9u8; 32])
    }

    fn seal_legacy_v1(raw_key_hex: &str, plaintext: &str) -> Vec<u8> {
        let entry = KeyEntry::from_hex(raw_key_hex).unwrap();
        let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
        let ct = entry
            .legacy_cipher()
            .encrypt(&nonce, plaintext.as_bytes())
            .unwrap();
        let mut out = MAGIC_V1.to_vec();
        out.extend_from_slice(&nonce);
        out.extend(ct);
        out
    }

    /// RFC 5869 Appendix A.1（SHA-256 基本测试向量）。
    #[test]
    fn hkdf_sha256_matches_rfc5869_test_case_1() {
        let ikm = hex::decode("0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b").unwrap();
        let salt = hex::decode("000102030405060708090a0b0c").unwrap();
        let info = hex::decode("f0f1f2f3f4f5f6f7f8f9").unwrap();
        let expected = hex::decode(
            "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865",
        )
        .unwrap();
        let mut okm = vec![0u8; expected.len()];
        hkdf_sha256(&salt, &ikm, &info, &mut okm);
        assert_eq!(okm, expected);
    }

    #[test]
    fn seal_open_roundtrip_and_v2_header() {
        let sealed = seal(&key_a(), "sk-upstream-secret").unwrap();
        assert!(sealed.starts_with(&MAGIC_V2));
        assert!(is_sealed(&sealed));
        assert!(is_current_sealed(&key_a(), &sealed).unwrap());
        assert_eq!(open(Some(&key_a()), &sealed).unwrap(), "sk-upstream-secret");
    }

    #[test]
    fn key_ring_rotates_and_opens_legacy_v1_and_previous_v2() {
        let old_v1 = seal_legacy_v1(&key_a(), "sk-from-v1");
        let old_v2 = seal(&key_a(), "sk-from-old-v2").unwrap();
        let ring = format!("{},{}", key_b(), key_a());

        assert!(is_sealed(&old_v1));
        assert!(!is_current_sealed(&ring, &old_v1).unwrap());
        assert!(!is_current_sealed(&ring, &old_v2).unwrap());
        assert_eq!(open(Some(&ring), &old_v1).unwrap(), "sk-from-v1");
        assert_eq!(open(Some(&ring), &old_v2).unwrap(), "sk-from-old-v2");

        // 新写入恒使用活跃主密钥（key_b）
        let fresh = seal(&ring, "sk-fresh").unwrap();
        assert!(is_current_sealed(&ring, &fresh).unwrap());
        assert_eq!(open(Some(&key_b()), &fresh).unwrap(), "sk-fresh");
        assert!(
            open(Some(&key_a()), &fresh).is_err(),
            "旧主密钥绝不能解开新主密钥封装的密文"
        );
    }

    #[test]
    fn hkdf_domains_are_cryptographically_isolated() {
        let ring = KeyRing::parse(&key_a()).unwrap();
        let cred_ct = ring
            .seal_v2(MAGIC_V2, DOMAIN_CREDENTIAL, &[], b"secret", "err")
            .unwrap();
        assert!(
            ring.open_v2(MAGIC_V2, b"okapi:totp:v2", &[], &cred_ct, "err")
                .is_err(),
            "跨业务域必须无法解密"
        );
        // 即使篡改 key_id 或 magic 也会因 AAD 校验失败
        let mut swapped = cred_ct;
        swapped[5] ^= 1;
        assert!(open(Some(&key_a()), &swapped).is_err());
    }

    #[test]
    fn sealed_bytes_do_not_leak_plaintext() {
        let sealed = seal(&key_a(), "sk-upstream-secret").unwrap();
        assert!(
            !sealed
                .windows(6)
                .any(|w| w == b"sk-upstream-secret"[..6].as_ref()),
            "密文里不该出现明文片段"
        );
    }

    #[test]
    fn legacy_plaintext_row_still_reads() {
        let legacy = b"sk-legacy-plaintext".to_vec();
        assert_eq!(open(None, &legacy).unwrap(), "sk-legacy-plaintext");
        assert_eq!(
            open(Some(&key_a()), &legacy).unwrap(),
            "sk-legacy-plaintext"
        );
    }

    #[test]
    fn sealed_row_without_master_key_is_an_error_not_garbage() {
        let sealed = seal(&key_a(), "sk-upstream-secret").unwrap();
        assert!(open(None, &sealed).is_err());
    }

    #[test]
    fn wrong_master_key_fails_closed() {
        let sealed = seal(&key_a(), "sk-upstream-secret").unwrap();
        assert!(open(Some(&key_b()), &sealed).is_err());
    }

    #[test]
    fn tampered_ciphertext_is_rejected() {
        let mut sealed = seal(&key_a(), "sk-upstream-secret").unwrap();
        let last = sealed.len() - 1;
        sealed[last] ^= 0xff;
        assert!(
            open(Some(&key_a()), &sealed).is_err(),
            "GCM 认证标签应拒绝篡改"
        );
    }

    #[test]
    fn seal_or_plain_follows_master_key_presence() {
        assert!(is_sealed(&seal_or_plain(Some(&key_a()), "sk-x").unwrap()));
        assert_eq!(seal_or_plain(None, "sk-x").unwrap(), b"sk-x".to_vec());
    }

    #[test]
    fn nonce_is_fresh_per_seal() {
        let a = seal(&key_a(), "sk-x").unwrap();
        let b = seal(&key_a(), "sk-x").unwrap();
        assert_ne!(a, b, "同明文两次封装必须不同（nonce 复用会毁掉 GCM）");
    }

    #[test]
    fn rejects_bad_master_key_and_partial_ring() {
        assert!(seal("not-hex", "sk-x").is_err());
        assert!(seal(&hex::encode([1u8; 16]), "sk-x").is_err());
        assert!(seal(&format!("{},not-hex", key_a()), "sk-x").is_err());
        assert!(seal(&format!("{},", key_a()), "sk-x").is_err());
    }

    #[test]
    fn short_prefixed_value_is_treated_as_plaintext() {
        assert_eq!(open(Some(&key_a()), b"okc1").unwrap(), "okc1");
        assert_eq!(open(Some(&key_a()), b"okc2short").unwrap(), "okc2short");
        assert_eq!(open(Some(&key_a()), b"okp2short").unwrap(), "okp2short");
    }

    #[test]
    fn proxy_envelope_uses_isolated_domain_and_opens_transparently() {
        let url = "socks5h://u:p@proxy.example.com:1080";
        let sealed = seal_proxy(&key_a(), url).unwrap();
        assert!(sealed.starts_with(&MAGIC_PROXY_V2));
        assert!(is_sealed(&sealed));
        assert_eq!(open(Some(&key_a()), &sealed).unwrap(), url);
        // 把代理魔数改成渠道魔数试图跨域解密必须 fail-closed
        let mut swapped = sealed.clone();
        swapped[..4].copy_from_slice(&MAGIC_V2);
        assert!(open(Some(&key_a()), &swapped).is_err());
    }

    #[test]
    fn oauth_credential_roundtrip_and_static_key_passthrough() {
        let cred = OAuthCredential {
            access_token: "sk-ant-oat01-x".to_owned(),
            refresh_token: "sk-ant-ort01-y".to_owned(),
            expires_at: 1_700_000_000,
            account_id: None,
            account_label: None,
            scope: None,
        };
        let text = cred.to_plaintext();
        assert!(text.contains(r#""kind":"oauth""#));
        assert_eq!(OAuthCredential::parse(&text).unwrap(), cred);
        assert!(OAuthCredential::parse("sk-ant-api03-plain").is_none());
        assert!(
            OAuthCredential::parse(r#"{"type":"service_account","client_email":"x"}"#).is_none()
        );
        assert!(cred.needs_refresh(1_700_000_000 - 120, 120));
        assert!(!cred.needs_refresh(1_700_000_000 - 121, 120));
        let extreme = OAuthCredential {
            expires_at: i64::MIN,
            ..cred
        };
        assert!(extreme.needs_refresh(i64::MAX, 300));
    }

    #[test]
    fn imported_access_token_has_unknown_expiry_and_no_refresh_authority() {
        let mut token =
            OAuthCredential::parse(r#"{"kind":"oauth","access_token":"sk-ant-oat01-imported"}"#)
                .unwrap();
        assert!(!token.can_refresh());
        assert_eq!(token.expires_at, 0);
        assert!(!token.needs_refresh(i64::MAX, 300));
        assert_eq!(
            OAuthCredential::parse(&token.to_plaintext()).unwrap(),
            token
        );
        token.expires_at = 1000;
        assert!(!token.needs_refresh(999, 300));
        assert!(token.needs_refresh(1000, 300));
    }
}
