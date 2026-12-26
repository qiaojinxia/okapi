//! Recoverable API keys. Unlike legacy channel credentials, never accept plaintext.
//! Bind the envelope to its owner and authentication hash to reject row swaps.
//!
//! - v2 (`okk2`): HKDF-SHA256 domain-isolated subkey + 8-byte `key_id` + AEAD AAD binding owner & hash.
//! - v1 (`okk1`): legacy raw master key envelope, readable across all keys in the key ring.

use crate::StoreError;
use crate::credential::{KeyRing, SealStats, V2_MIN_LEN};
use aes_gcm::Nonce;
use aes_gcm::aead::{Aead, Payload};

const MAGIC_V1: [u8; 4] = *b"okk1";
const MAGIC_V2: [u8; 4] = *b"okk2";
const DOMAIN_API_KEY: &[u8] = b"okapi:api-key:v2";

fn seal_with_ring(
    ring: &KeyRing,
    user_id: i64,
    hash: &str,
    token: &str,
) -> Result<Vec<u8>, StoreError> {
    let context = format!(":{user_id}:{hash}");
    ring.seal_v2(
        MAGIC_V2,
        DOMAIN_API_KEY,
        context.as_bytes(),
        token.as_bytes(),
        "api_key_seal_failed",
    )
}

fn open_with_ring(
    ring: &KeyRing,
    user_id: i64,
    hash: &str,
    stored: &[u8],
) -> Result<String, StoreError> {
    let plain = if stored.starts_with(&MAGIC_V2) && stored.len() >= V2_MIN_LEN {
        let context = format!(":{user_id}:{hash}");
        ring.open_v2(
            MAGIC_V2,
            DOMAIN_API_KEY,
            context.as_bytes(),
            stored,
            "api_key_open_failed",
        )?
    } else if stored.starts_with(&MAGIC_V1) && stored.len() >= 32 {
        let nonce: [u8; 12] = stored[4..16]
            .try_into()
            .map_err(|_| StoreError::InvalidData("api_key_envelope_invalid"))?;
        let aad = format!("okapi:api-key:v1:{user_id}:{hash}");
        let mut decoded = None;
        for entry in ring.iter() {
            if let Ok(pt) = entry.legacy_cipher().decrypt(
                &Nonce::from(nonce),
                Payload {
                    msg: &stored[16..],
                    aad: aad.as_bytes(),
                },
            ) {
                decoded = Some(pt);
                break;
            }
        }
        decoded.ok_or(StoreError::InvalidData("api_key_open_failed"))?
    } else {
        return Err(StoreError::InvalidData("api_key_envelope_invalid"));
    };
    String::from_utf8(plain).map_err(|_| StoreError::InvalidData("api_key_plaintext_invalid"))
}

pub fn seal(master: &str, user_id: i64, hash: &str, token: &str) -> Result<Vec<u8>, StoreError> {
    let ring = KeyRing::parse(master)?;
    seal_with_ring(&ring, user_id, hash, token)
}

pub fn open(master: &str, user_id: i64, hash: &str, stored: &[u8]) -> Result<String, StoreError> {
    let ring = KeyRing::parse(master)?;
    open_with_ring(&ring, user_id, hash, stored)
}

/// 将 `okk1` 或旧主密钥封装的 `api_keys.key_ciphertext` 轮换至当前活跃主密钥 `okk2`（逐行 CAS + 冲突重试）。
pub async fn rotate_existing(
    pg: &sqlx::PgPool,
    master_key_spec: &str,
) -> Result<SealStats, StoreError> {
    const MAX_CAS_RETRIES: usize = 3;
    let ring = KeyRing::parse(master_key_spec)?;
    let rows: Vec<(i64, i64, String, Vec<u8>)> = sqlx::query_as(
        "SELECT id, user_id, key_hash, key_ciphertext FROM api_keys \
         WHERE key_ciphertext IS NOT NULL ORDER BY id",
    )
    .fetch_all(pg)
    .await?;
    let mut stats = SealStats::default();
    for (id, user_id, mut hash, mut stored) in rows {
        let mut resolved = false;
        for attempt in 0..=MAX_CAS_RETRIES {
            if ring.is_current_v2(MAGIC_V2, &stored) {
                stats.already_sealed += 1;
                resolved = true;
                break;
            }
            let Ok(plain) = open_with_ring(&ring, user_id, &hash, &stored) else {
                stats.unreadable.push(id);
                resolved = true;
                break;
            };
            let resealed = seal_with_ring(&ring, user_id, &hash, &plain)?;
            let affected = sqlx::query(
                "UPDATE api_keys SET key_ciphertext = $2 WHERE id = $1 AND key_ciphertext = $3",
            )
            .bind(id)
            .bind(resealed)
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
            let fresh: Option<(String, Option<Vec<u8>>)> =
                sqlx::query_as("SELECT key_hash, key_ciphertext FROM api_keys WHERE id = $1")
                    .bind(id)
                    .fetch_optional(pg)
                    .await?;
            if let Some((next_hash, Some(next_ct))) = fresh {
                hash = next_hash;
                stored = next_ct;
            } else {
                resolved = true;
                break;
            }
        }
        if !resolved {
            stats.conflicts.push(id);
        }
    }
    Ok(stats)
}

/// Metadata only: do not load ciphertext into the list response path.
pub async fn saved_ids(
    pg: &sqlx::PgPool,
    user_id: i64,
    ids: &[i64],
) -> Result<Vec<i64>, sqlx::Error> {
    sqlx::query_scalar("SELECT id FROM api_keys WHERE user_id = $1 AND id = ANY($2) AND deleted_at IS NULL AND key_ciphertext IS NOT NULL")
        .bind(user_id).bind(ids).fetch_all(pg).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use aes_gcm::aead::AeadCore;

    #[test]
    fn api_key_envelope_is_random_authenticated_and_never_plaintext() {
        let master = hex::encode([7u8; 32]);
        let secret = "sk-fixture-copy-only";
        let sealed = seal(&master, 42, "hash", secret).unwrap();
        assert!(sealed.starts_with(&MAGIC_V2));
        assert_eq!(open(&master, 42, "hash", &sealed).unwrap(), secret);
        assert_ne!(sealed, seal(&master, 42, "hash", secret).unwrap());
        assert!(!sealed.windows(secret.len()).any(|w| w == secret.as_bytes()));
        assert!(open(&master, 43, "hash", &sealed).is_err());
        assert!(open(&master, 42, "other-hash", &sealed).is_err());
        assert!(open(&hex::encode([8u8; 32]), 42, "hash", &sealed).is_err());
        assert!(open(&master, 42, "hash", secret.as_bytes()).is_err());
        for len in 0..V2_MIN_LEN {
            assert!(open(&master, 42, "hash", &sealed[..len]).is_err());
        }
        let mut tampered = sealed;
        tampered[28] ^= 1;
        assert!(open(&master, 42, "hash", &tampered).is_err());
    }

    #[test]
    fn api_key_ring_opens_legacy_okk1_and_previous_okk2() {
        let old = hex::encode([7u8; 32]);
        let new = hex::encode([8u8; 32]);
        let ring = format!("{new},{old}");
        let secret = "sk-rotated-api-key";

        // 构造历史 okk1
        let old_ring = KeyRing::parse(&old).unwrap();
        let nonce = aes_gcm::Aes256Gcm::generate_nonce(&mut aes_gcm::aead::OsRng);
        let ct = old_ring
            .active()
            .legacy_cipher()
            .encrypt(
                &nonce,
                Payload {
                    msg: secret.as_bytes(),
                    aad: b"okapi:api-key:v1:42:hash",
                },
            )
            .unwrap();
        let mut v1 = MAGIC_V1.to_vec();
        v1.extend_from_slice(&nonce);
        v1.extend(ct);

        let v2_old = seal(&old, 42, "hash", secret).unwrap();
        assert_eq!(open(&ring, 42, "hash", &v1).unwrap(), secret);
        assert_eq!(open(&ring, 42, "hash", &v2_old).unwrap(), secret);

        // 新签发使用活跃密钥 new
        let v2_new = seal(&ring, 42, "hash", secret).unwrap();
        assert_eq!(open(&new, 42, "hash", &v2_new).unwrap(), secret);
        assert!(open(&old, 42, "hash", &v2_new).is_err());
    }
}
