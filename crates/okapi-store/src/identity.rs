//! 身份体系（IMPLEMENTATION §6.4）：邮箱密码（argon2id）+ TOTP（RFC 6238）。
//! TOTP 密钥 AES-256-GCM 信封加密落库（主密钥 `OKAPI_MASTER_KEY`，32 字节 hex）；
//! web 会话存 Redis（console 层），本模块只管凭证与密钥学。

use crate::StoreError;
use crate::credential::{KeyRing, SealStats, V2_MIN_LEN};
use aes_gcm::Nonce;
use aes_gcm::aead::{Aead, OsRng};
use argon2::Argon2;
use argon2::password_hash::rand_core::OsRng as HashOsRng;
use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use hmac::{Hmac, KeyInit as _, Mac};
use sha1::Sha1;
use sqlx::PgPool;

// ---- 密码 ----

/// argon2id 散列（缺省参数：RustCrypto 推荐档）。
pub fn hash_password(password: &str) -> Result<String, StoreError> {
    let salt = SaltString::generate(&mut HashOsRng);
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|_| StoreError::InvalidData("password_hash_failed"))
}

/// 校验密码。除本系统的 argon2id 外，兼容 bcrypt（`$2a$/$2b$/$2y$` 前缀）——
/// 老 ok-api 迁移用户免重置密码；新设/改密仍一律 argon2id。
#[must_use]
pub fn verify_password(password: &str, hash: &str) -> bool {
    if hash.starts_with("$2") {
        return bcrypt::verify(password, hash).unwrap_or(false);
    }
    PasswordHash::new(hash).is_ok_and(|parsed| {
        Argon2::default()
            .verify_password(password.as_bytes(), &parsed)
            .is_ok()
    })
}

/// Bound CPU and memory consumption across concurrent password operations.
static PASSWORD_WORK: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);

pub async fn hash_password_async(password: &str) -> Result<String, StoreError> {
    let permit = PASSWORD_WORK
        .acquire()
        .await
        .map_err(|_| StoreError::InvalidData("password_worker_closed"))?;
    let password = password.to_owned();
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        hash_password(&password)
    })
    .await
    .map_err(|_| StoreError::InvalidData("password_worker_failed"))?
}

/// 账户不存在或没有密码时空跑校验用的散列，参数与真实散列相同（`Argon2::default()`）。
/// 这两种情况若立刻返回，登录耗时就能区分邮箱是否注册。首次用到时在工作线程里生成。
static DUMMY_HASH: std::sync::LazyLock<String> =
    std::sync::LazyLock::new(|| hash_password("okapi-login-timing").unwrap_or_default());

/// `hash` 为 None（无此账户 / 无密码）时照样跑一次同等开销的校验，结果恒为 false。
async fn verify_password_async(password: &str, hash: Option<String>) -> Result<bool, StoreError> {
    let permit = PASSWORD_WORK
        .acquire()
        .await
        .map_err(|_| StoreError::InvalidData("password_worker_closed"))?;
    let password = password.to_owned();
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        if let Some(hash) = hash {
            verify_password(&password, &hash)
        } else {
            let _ = verify_password(&password, &DUMMY_HASH);
            false
        }
    })
    .await
    .map_err(|_| StoreError::InvalidData("password_worker_failed"))?;
    Ok(result)
}

/// 注册（email 唯一冲突返回 None）。
pub async fn register_user(
    pool: &PgPool,
    email: &str,
    username: &str,
    password: &str,
) -> Result<Option<i64>, StoreError> {
    let hash = hash_password_async(password).await?;
    let row = sqlx::query_scalar!(
        r#"
        INSERT INTO users (email, username, password_hash)
        VALUES ($1, $2, $3)
        ON CONFLICT (email) DO NOTHING
        RETURNING id
        "#,
        email,
        username,
        hash
    )
    .fetch_optional(pool)
    .await?;
    Ok(row)
}

/// 密码登录主体（含 TOTP 状态）。
pub struct LoginUser {
    pub user_id: i64,
    pub role: i16,
    pub totp_enabled: bool,
    pub totp_secret_ciphertext: Option<Vec<u8>>,
}

/// 按 email 取登录主体；密码不匹配/被禁用返回 None。
pub async fn find_login_user(
    pool: &PgPool,
    email: &str,
    password: &str,
) -> Result<Option<LoginUser>, StoreError> {
    let row = sqlx::query!(
        r#"SELECT id, role, password_hash, totp_secret_ciphertext
           FROM users WHERE email = $1 AND status = 1 AND deleted_at IS NULL"#,
        email
    )
    .fetch_optional(pool)
    .await?;
    // 无此账户、OAuth-only 账户（无密码）都照常付一次校验的开销，不提前返回
    let hash = row.as_ref().and_then(|row| row.password_hash.clone());
    if !verify_password_async(password, hash).await? {
        return Ok(None);
    }
    let Some(row) = row else { return Ok(None) };
    Ok(Some(LoginUser {
        user_id: row.id,
        role: row.role,
        totp_enabled: row.totp_secret_ciphertext.is_some(),
        totp_secret_ciphertext: row.totp_secret_ciphertext,
    }))
}

/// Result of resolving or creating an OAuth user binding.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OAuthLinkOutcome {
    /// Existing active user matched `(provider, subject)`.
    Existing(i64),
    /// Newly created user bound to `(provider, subject)`.
    Created(i64),
    /// Existing linked user is disabled (`status != 1`) or soft-deleted.
    UserDisabled,
    /// No existing binding and new-user registration is disallowed by policy.
    RegistrationClosed,
}

async fn find_oauth_user_status(
    pool: &PgPool,
    provider: &str,
    subject: &str,
) -> Result<Option<(i64, i16, bool)>, StoreError> {
    let row: Option<(i64, i16, bool)> = sqlx::query_as(
        r"SELECT u.id, u.status, u.deleted_at IS NOT NULL
          FROM oauth_identities oi
          JOIN users u ON u.id = oi.user_id
          WHERE oi.provider = $1 AND oi.subject = $2",
    )
    .bind(provider)
    .bind(subject)
    .fetch_optional(pool)
    .await?;
    Ok(row)
}

/// OAuth 首登注册或复用绑定（(provider, subject) 唯一），并校验用户启停状态与注册开关。
/// username 冲突时追加随机后缀重试一次。
pub async fn link_oauth_user_checked(
    pool: &PgPool,
    provider: &str,
    subject: &str,
    display: &str,
    allow_registration: bool,
) -> Result<OAuthLinkOutcome, StoreError> {
    if let Some((user_id, status, deleted)) =
        find_oauth_user_status(pool, provider, subject).await?
    {
        return if status == 1 && !deleted {
            Ok(OAuthLinkOutcome::Existing(user_id))
        } else {
            Ok(OAuthLinkOutcome::UserDisabled)
        };
    }
    if !allow_registration {
        return Ok(OAuthLinkOutcome::RegistrationClosed);
    }

    let mut tx = pool.begin().await?;
    let base_name: String = format!("{provider}-{display}").chars().take(56).collect();
    let attempt = sqlx::query_scalar!(
        r#"INSERT INTO users (username) VALUES ($1)
           ON CONFLICT (username) DO NOTHING RETURNING id"#,
        base_name
    )
    .fetch_optional(&mut *tx)
    .await?;
    let user_id = if let Some(id) = attempt {
        id
    } else {
        let salted = format!(
            "{base_name}-{}",
            &uuid::Uuid::new_v4().simple().to_string()[..6]
        );
        sqlx::query_scalar!(
            r#"INSERT INTO users (username) VALUES ($1) RETURNING id"#,
            salted
        )
        .fetch_one(&mut *tx)
        .await?
    };
    // 并发首登竞争：唯一约束吸收，冲突方读回胜者
    let inserted = sqlx::query_scalar!(
        r#"INSERT INTO oauth_identities (provider, subject, user_id, display)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (provider, subject) DO NOTHING RETURNING user_id"#,
        provider,
        subject,
        user_id,
        display
    )
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(id) = inserted {
        tx.commit().await?;
        return Ok(OAuthLinkOutcome::Created(id));
    }
    // The losing transaction also owns its provisional user. Never commit it.
    tx.rollback().await?;
    match find_oauth_user_status(pool, provider, subject).await? {
        Some((winner, status, deleted)) if status == 1 && !deleted => {
            Ok(OAuthLinkOutcome::Existing(winner))
        }
        Some(_) => Ok(OAuthLinkOutcome::UserDisabled),
        None => Err(StoreError::Sqlx(sqlx::Error::RowNotFound)),
    }
}

/// OAuth 首登注册或复用绑定（(provider, subject) 唯一）：返回 user_id。
/// username 冲突时追加随机后缀重试一次。
pub async fn link_oauth_user(
    pool: &PgPool,
    provider: &str,
    subject: &str,
    display: &str,
) -> Result<i64, StoreError> {
    match link_oauth_user_checked(pool, provider, subject, display, true).await? {
        OAuthLinkOutcome::Existing(id) | OAuthLinkOutcome::Created(id) => Ok(id),
        OAuthLinkOutcome::UserDisabled | OAuthLinkOutcome::RegistrationClosed => {
            Err(StoreError::Sqlx(sqlx::Error::RowNotFound))
        }
    }
}

/// 门户个人资料展示行。
#[derive(Debug, Clone, serde::Serialize, sqlx::FromRow)]
pub struct UserProfileRow {
    pub username: String,
    pub email: Option<String>,
    pub language: String,
    pub created_at: chrono::DateTime<chrono::Utc>,
}

/// 查询活跃普通用户个人资料。
pub async fn get_user_profile(
    pool: &PgPool,
    user_id: i64,
) -> Result<Option<UserProfileRow>, StoreError> {
    let row = sqlx::query_as::<_, UserProfileRow>(
        "SELECT username, email, language, created_at
         FROM users
         WHERE id = $1 AND deleted_at IS NULL AND status = 1 AND kind = 'user'",
    )
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    Ok(row)
}

/// 更新活跃普通用户用户名与语言偏好；用户名冲突返回 `StoreError::Conflict("profile_username_taken")`。
pub async fn update_user_profile(
    pool: &PgPool,
    user_id: i64,
    username: &str,
    language: &str,
) -> Result<Option<UserProfileRow>, StoreError> {
    let row = sqlx::query_as::<_, UserProfileRow>(
        "UPDATE users
         SET username = $2, language = $3, updated_at = now()
         WHERE id = $1 AND deleted_at IS NULL AND status = 1 AND kind = 'user'
         RETURNING username, email, language, created_at",
    )
    .bind(user_id)
    .bind(username)
    .bind(language)
    .fetch_optional(pool)
    .await
    .map_err(|error| {
        if error
            .as_database_error()
            .is_some_and(sqlx::error::DatabaseError::is_unique_violation)
        {
            StoreError::Conflict("profile_username_taken")
        } else {
            StoreError::from(error)
        }
    })?;
    Ok(row)
}

// ---- TOTP（RFC 6238，HMAC-SHA1，30s 步长，6 位）----

const TOTP_STEP_SECS: i64 = 30;

/// 生成随机 TOTP 密钥（20 字节）与 otpauth URL（base32 编码）。
#[must_use]
pub fn generate_totp_secret(account: &str) -> (Vec<u8>, String) {
    use aes_gcm::aead::rand_core::RngCore;
    let mut secret = vec![0u8; 20];
    OsRng.fill_bytes(&mut secret);
    let encoded = base32::encode(base32::Alphabet::Rfc4648 { padding: false }, &secret);
    let url = format!("otpauth://totp/Okapi:{account}?secret={encoded}&issuer=Okapi");
    (secret, url)
}

/// 校验 6 位码（±1 窗容忍时钟偏移）。
#[must_use]
pub fn verify_totp(secret: &[u8], code: &str, now_unix: i64) -> bool {
    matching_totp_counter(secret, code, now_unix).is_some()
}

pub fn matching_totp_counter(secret: &[u8], code: &str, now_unix: i64) -> Option<i64> {
    if code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let code_num = code.parse::<u32>().ok()?;
    let counter = now_unix / TOTP_STEP_SECS;
    [1, 0, -1]
        .into_iter()
        .filter_map(|offset| counter.checked_add(offset))
        .find(|&c| u64::try_from(c).is_ok_and(|c| totp_at(secret, c) == code_num))
}

fn totp_at(secret: &[u8], counter: u64) -> u32 {
    let mut mac = <Hmac<Sha1>>::new_from_slice(secret)
        .unwrap_or_else(|_| <Hmac<Sha1>>::new_from_slice(&[0u8; 20]).expect("fixed len"));
    mac.update(&counter.to_be_bytes());
    let digest = mac.finalize().into_bytes();
    let offset = usize::from(digest[19] & 0x0f);
    let bin = (u32::from(digest[offset]) & 0x7f) << 24
        | u32::from(digest[offset + 1]) << 16
        | u32::from(digest[offset + 2]) << 8
        | u32::from(digest[offset + 3]);
    bin % 1_000_000
}

// ---- TOTP 密钥信封加密 ----

const TOTP_MAGIC_V2: [u8; 4] = *b"okt2";
/// 当前写入格式：AAD 额外绑定 `user_id`（防止密文跨用户互换移植），兼容读取 `okt2` 与历史 v1。
const TOTP_MAGIC_V3: [u8; 4] = *b"okt3";
const TOTP_DOMAIN_V2: &[u8] = b"okapi:totp:v2";

fn seal_totp_with_ring(
    ring: &KeyRing,
    user_id: Option<i64>,
    secret: &[u8],
) -> Result<Vec<u8>, StoreError> {
    if let Some(uid) = user_id {
        ring.seal_v2(
            TOTP_MAGIC_V3,
            TOTP_DOMAIN_V2,
            &uid.to_be_bytes(),
            secret,
            "totp_seal_failed",
        )
    } else {
        ring.seal_v2(
            TOTP_MAGIC_V2,
            TOTP_DOMAIN_V2,
            &[],
            secret,
            "totp_seal_failed",
        )
    }
}

fn open_totp_with_ring(
    ring: &KeyRing,
    user_id: Option<i64>,
    sealed: &[u8],
) -> Result<Vec<u8>, StoreError> {
    if sealed.len() < 12 {
        return Err(StoreError::InvalidData("totp_ciphertext_too_short"));
    }
    if sealed.starts_with(&TOTP_MAGIC_V3) && sealed.len() >= V2_MIN_LEN {
        let uid = user_id.ok_or(StoreError::InvalidData("totp_open_failed"))?;
        return ring.open_v2(
            TOTP_MAGIC_V3,
            TOTP_DOMAIN_V2,
            &uid.to_be_bytes(),
            sealed,
            "totp_open_failed",
        );
    }
    if sealed.starts_with(&TOTP_MAGIC_V2) && sealed.len() >= V2_MIN_LEN {
        return ring.open_v2(
            TOTP_MAGIC_V2,
            TOTP_DOMAIN_V2,
            &[],
            sealed,
            "totp_open_failed",
        );
    }
    let (nonce, ct) = sealed.split_at(12);
    let nonce: [u8; 12] = nonce
        .try_into()
        .map_err(|_| StoreError::InvalidData("totp_ciphertext_too_short"))?;
    for entry in ring.iter() {
        if let Ok(plain) = entry.legacy_cipher().decrypt(&Nonce::from(nonce), ct) {
            return Ok(plain);
        }
    }
    Err(StoreError::InvalidData("totp_open_failed"))
}

/// AES-256-GCM + HKDF-SHA256 域隔离信封加密（绑定 `user_id` AAD：`okt3 || key_id(8B) || nonce(12B) || ct`）。
pub fn seal_totp_secret_for_user(
    master_key_spec: &str,
    user_id: i64,
    secret: &[u8],
) -> Result<Vec<u8>, StoreError> {
    let ring = KeyRing::parse(master_key_spec)?;
    seal_totp_with_ring(&ring, Some(user_id), secret)
}

/// 解密指定用户的 TOTP 密钥：优先校验 `okt3`（绑定 `user_id` AAD），兼容历史 `okt2` 与 v1。
pub fn open_totp_secret_for_user(
    master_key_spec: &str,
    user_id: i64,
    sealed: &[u8],
) -> Result<Vec<u8>, StoreError> {
    let ring = KeyRing::parse(master_key_spec)?;
    open_totp_with_ring(&ring, Some(user_id), sealed)
}

/// AES-256-GCM + HKDF-SHA256 域隔离信封加密（兼容旧调用方：`okt2` 无 `user_id` AAD）。
pub fn seal_totp_secret(master_key_spec: &str, secret: &[u8]) -> Result<Vec<u8>, StoreError> {
    let ring = KeyRing::parse(master_key_spec)?;
    seal_totp_with_ring(&ring, None, secret)
}

/// 解密历史 TOTP 密钥（`okt2` 或 v1）。
pub fn open_totp_secret(master_key_spec: &str, sealed: &[u8]) -> Result<Vec<u8>, StoreError> {
    let ring = KeyRing::parse(master_key_spec)?;
    open_totp_with_ring(&ring, None, sealed)
}

/// 将存量 v1、`okt2` 或旧主密钥加密的 `users.totp_secret_ciphertext` 轮换为当前活跃密钥 `okt3`（绑定 `user_id` AAD，逐行 CAS + 冲突重试）。
pub async fn rotate_existing_totp(
    pool: &PgPool,
    master_key_spec: &str,
) -> Result<SealStats, StoreError> {
    const MAX_CAS_RETRIES: usize = 3;
    let ring = KeyRing::parse(master_key_spec)?;
    let rows: Vec<(i64, Vec<u8>)> = sqlx::query_as(
        "SELECT id, totp_secret_ciphertext FROM users \
         WHERE totp_secret_ciphertext IS NOT NULL ORDER BY id",
    )
    .fetch_all(pool)
    .await?;
    let mut stats = SealStats::default();
    for (user_id, mut stored) in rows {
        let mut resolved = false;
        for attempt in 0..=MAX_CAS_RETRIES {
            if ring.is_current_v2(TOTP_MAGIC_V3, &stored) {
                stats.already_sealed += 1;
                resolved = true;
                break;
            }
            let Ok(plain) = open_totp_with_ring(&ring, Some(user_id), &stored) else {
                stats.unreadable.push(user_id);
                resolved = true;
                break;
            };
            let resealed = seal_totp_with_ring(&ring, Some(user_id), &plain)?;
            let affected = sqlx::query(
                "UPDATE users SET totp_secret_ciphertext = $2, updated_at = now() \
                 WHERE id = $1 AND totp_secret_ciphertext = $3",
            )
            .bind(user_id)
            .bind(resealed)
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
            let fresh: Option<Option<Vec<u8>>> =
                sqlx::query_scalar("SELECT totp_secret_ciphertext FROM users WHERE id = $1")
                    .bind(user_id)
                    .fetch_optional(pool)
                    .await?;
            if let Some(next) = fresh.flatten() {
                stored = next;
            } else {
                resolved = true;
                break;
            }
        }
        if !resolved {
            stats.conflicts.push(user_id);
        }
    }
    Ok(stats)
}

/// 找回密码用：按 email 取**可重设密码**的账户（启用、未删、有密码——OAuth-only 账户没有
/// 密码可重设，视为不存在；对外不区分，防枚举）。
pub async fn find_password_account(pool: &PgPool, email: &str) -> Result<Option<i64>, StoreError> {
    let id = sqlx::query_scalar!(
        r#"SELECT id FROM users
           WHERE email = $1 AND status = 1 AND deleted_at IS NULL AND password_hash IS NOT NULL"#,
        email
    )
    .fetch_optional(pool)
    .await?;
    Ok(id)
}

/// 首次绑定邮箱与密码（给老密钥管理员或 OAuth-only 账号补齐密码登录凭证）的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BindCredentialsOutcome {
    /// 绑定成功，返回最终生效的邮箱。
    Bound { email: String },
    /// 账号已设置密码，拒绝通过绑定接口覆盖。
    AlreadySet,
    /// 账号已绑定第三方 OAuth 登录，禁止仅凭裸 API Key 绑定密码，须走网页会话。
    SessionRequired,
    /// 账号尚未绑定邮箱且请求未提供邮箱。
    EmailRequired,
    /// 目标邮箱已被其它账号占用。
    EmailTaken,
    /// 用户不存在、已停用或已软删。
    NotFound,
}

/// 原子地为 `password_hash IS NULL` 的活跃个人账号（`kind = 'user'`）首次绑定密码（及尚未设置的邮箱）。
/// - 已有密码的账号恒返回 `AlreadySet`，防止持 API Key 劫持已有密码账号；
/// - 已绑定 OAuth 的账号要求 `caller_has_web_session == true`，防止裸 API Key 接管 OAuth-only 账号并提权为网页会话。
pub async fn bind_initial_credentials(
    pool: &PgPool,
    user_id: i64,
    supplied_email: Option<&str>,
    password: &str,
    caller_has_web_session: bool,
) -> Result<BindCredentialsOutcome, StoreError> {
    let hash = hash_password_async(password).await?;
    let mut tx = pool.begin().await?;
    let row: Option<(Option<String>, bool, bool)> = sqlx::query_as(
        "SELECT email, (password_hash IS NOT NULL), \
                EXISTS(SELECT 1 FROM oauth_identities WHERE user_id = users.id) \
         FROM users WHERE id = $1 AND kind = 'user' AND status = 1 AND deleted_at IS NULL FOR UPDATE",
    )
    .bind(user_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((existing_email, has_password, has_oauth)) = row else {
        return Ok(BindCredentialsOutcome::NotFound);
    };
    if has_password {
        return Ok(BindCredentialsOutcome::AlreadySet);
    }
    if has_oauth && !caller_has_web_session {
        return Ok(BindCredentialsOutcome::SessionRequired);
    }
    let final_email = match (existing_email, supplied_email) {
        (Some(existing), _) if !existing.trim().is_empty() => existing,
        (_, Some(supplied)) => supplied.to_owned(),
        (_, None) => return Ok(BindCredentialsOutcome::EmailRequired),
    };
    let updated = sqlx::query(
        "UPDATE users SET email = $2, password_hash = $3, updated_at = now() \
         WHERE id = $1 AND kind = 'user' AND status = 1 AND deleted_at IS NULL AND password_hash IS NULL",
    )
    .bind(user_id)
    .bind(&final_email)
    .bind(&hash)
    .execute(&mut *tx)
    .await;
    match updated {
        Ok(done) if done.rows_affected() == 1 => {
            tx.commit().await?;
            Ok(BindCredentialsOutcome::Bound { email: final_email })
        }
        Ok(_) => Ok(BindCredentialsOutcome::AlreadySet),
        Err(sqlx::Error::Database(db)) if db.constraint() == Some("users_email_key") => {
            Ok(BindCredentialsOutcome::EmailTaken)
        }
        Err(err) => Err(err.into()),
    }
}

/// 管理员重置目标用户密码的结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AdminResetPasswordOutcome {
    Updated,
    NotFound,
    ProtectedRole,
    NoEmail,
}

/// 管理员原子重置低权限个人用户的密码：
/// 仅允许 `kind = 'user'` 且已绑定邮箱（`email IS NOT NULL`）的非超管/低于操作者的用户，
/// 防止误将团队钱包或无邮箱 OAuth 账号写入无法登录的密码哈希。
pub async fn admin_reset_password(
    pool: &PgPool,
    target_user_id: i64,
    actor_role: i16,
    password: &str,
) -> Result<AdminResetPasswordOutcome, StoreError> {
    let hash = hash_password_async(password).await?;
    let mut tx = pool.begin().await?;
    let row: Option<(i16, Option<String>, String)> = sqlx::query_as(
        "SELECT role, email, kind FROM users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE",
    )
    .bind(target_user_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((target_role, email, kind)) = row else {
        return Ok(AdminResetPasswordOutcome::NotFound);
    };
    if kind != "user" {
        return Ok(AdminResetPasswordOutcome::NotFound);
    }
    if target_role >= 100 || target_role >= actor_role {
        return Ok(AdminResetPasswordOutcome::ProtectedRole);
    }
    if email.as_deref().map(str::trim).is_none_or(str::is_empty) {
        return Ok(AdminResetPasswordOutcome::NoEmail);
    }
    let done = sqlx::query(
        "UPDATE users SET password_hash = $2, updated_at = now() \
         WHERE id = $1 AND kind = 'user' AND email IS NOT NULL AND deleted_at IS NULL \
           AND role < 100 AND role < $3",
    )
    .bind(target_user_id)
    .bind(&hash)
    .bind(actor_role)
    .execute(&mut *tx)
    .await?;
    if done.rows_affected() != 1 {
        return Ok(AdminResetPasswordOutcome::ProtectedRole);
    }
    tx.commit().await?;
    Ok(AdminResetPasswordOutcome::Updated)
}

/// 管理员手动新建用户的结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AdminCreateUserOutcome {
    Created(i64),
    EmailTaken,
    UsernameTaken,
}

/// 管理员创建用户（argon2id 密码哈希 + 指定角色）。
pub async fn admin_create_user(
    pool: &PgPool,
    email: &str,
    username: &str,
    password: &str,
    role: i16,
) -> Result<AdminCreateUserOutcome, StoreError> {
    let hash = hash_password_async(password).await?;
    let res: Result<i64, sqlx::Error> = sqlx::query_scalar(
        "INSERT INTO users (email, username, password_hash, role) \
         VALUES ($1, $2, $3, $4) RETURNING id",
    )
    .bind(email)
    .bind(username)
    .bind(&hash)
    .bind(role)
    .fetch_one(pool)
    .await;
    match res {
        Ok(id) => Ok(AdminCreateUserOutcome::Created(id)),
        Err(sqlx::Error::Database(db)) if db.constraint() == Some("users_email_key") => {
            Ok(AdminCreateUserOutcome::EmailTaken)
        }
        Err(sqlx::Error::Database(db)) if db.constraint() == Some("users_username_key") => {
            Ok(AdminCreateUserOutcome::UsernameTaken)
        }
        Err(err) => Err(err.into()),
    }
}

/// 重设密码（argon2id；老 bcrypt 用户由此升级）。返回 false = 用户不存在 / 已删。
pub async fn set_password(pool: &PgPool, user_id: i64, password: &str) -> Result<bool, StoreError> {
    let hash = hash_password_async(password).await?;
    let done = sqlx::query!(
        r#"UPDATE users SET password_hash = $2, updated_at = now()
           WHERE id = $1 AND deleted_at IS NULL"#,
        user_id,
        hash
    )
    .execute(pool)
    .await?;
    Ok(done.rows_affected() == 1)
}

/// Reverify the account password before altering authenticators.
pub async fn reauthenticate(
    pool: &PgPool,
    user_id: i64,
    password: &str,
) -> Result<Option<LoginUser>, StoreError> {
    let row = sqlx::query!("SELECT id,role,password_hash,totp_secret_ciphertext FROM users WHERE id=$1 AND status=1 AND deleted_at IS NULL",user_id).fetch_optional(pool).await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let Some(hash) = row.password_hash else {
        return Ok(None);
    };
    if !verify_password_async(password, Some(hash)).await? {
        return Ok(None);
    }
    Ok(Some(LoginUser {
        user_id: row.id,
        role: row.role,
        totp_enabled: row.totp_secret_ciphertext.is_some(),
        totp_secret_ciphertext: row.totp_secret_ciphertext,
    }))
}

pub async fn enable_totp(
    pool: &PgPool,
    user_id: i64,
    sealed: &[u8],
    counter: i64,
) -> Result<bool, StoreError> {
    Ok(sqlx::query!("UPDATE users SET totp_secret_ciphertext=$2,totp_last_counter=$3,updated_at=now() WHERE id=$1 AND status=1 AND deleted_at IS NULL AND totp_secret_ciphertext IS NULL",user_id,sealed,counter).execute(pool).await?.rows_affected()==1)
}

pub async fn consume_totp(
    pool: &PgPool,
    user_id: i64,
    sealed: &[u8],
    counter: i64,
) -> Result<bool, StoreError> {
    Ok(sqlx::query!("UPDATE users SET totp_last_counter=$3 WHERE id=$1 AND status=1 AND deleted_at IS NULL AND totp_secret_ciphertext=$2 AND (totp_last_counter IS NULL OR totp_last_counter<$3)",user_id,sealed,counter).execute(pool).await?.rows_affected()==1)
}

pub async fn disable_totp(
    pool: &PgPool,
    user_id: i64,
    sealed: &[u8],
    counter: i64,
) -> Result<bool, StoreError> {
    Ok(sqlx::query!("UPDATE users SET totp_secret_ciphertext=NULL,totp_last_counter=NULL,updated_at=now() WHERE id=$1 AND status=1 AND deleted_at IS NULL AND totp_secret_ciphertext=$2 AND (totp_last_counter IS NULL OR totp_last_counter<$3)",user_id,sealed,counter).execute(pool).await?.rows_affected()==1)
}

#[derive(Debug, Clone)]
pub struct MeKeyProfile {
    pub name: String,
    pub prefix: String,
    pub quota_micro: Option<i64>,
    pub used_micro: i64,
}

#[derive(Debug, Clone)]
pub struct MeProfile {
    pub key: Option<MeKeyProfile>,
    pub username: Option<String>,
    pub email: Option<String>,
    pub has_password: bool,
    pub balance_expires_at: Option<chrono::DateTime<chrono::Utc>>,
}

/// 门户 `/api/me` 一次点查：优先关联 `api_keys` 获取密钥名、前缀、限额、操作者用户名/邮箱/密码状态与钱包有效期，
/// 缺失密钥时回退至 `users` 表读取。
pub async fn load_me_profile(
    pool: &PgPool,
    key_id: i64,
    wallet_user_id: i64,
    actor_user_id: i64,
) -> Result<MeProfile, StoreError> {
    type KeyRow = (
        String,
        String,
        String,
        Option<String>,
        bool,
        Option<i64>,
        i64,
        Option<chrono::DateTime<chrono::Utc>>,
    );
    let key_row: Option<KeyRow> = if key_id > 0 {
        sqlx::query_as(
            "SELECT k.name, k.key_prefix, actor.username, actor.email, \
                    (actor.password_hash IS NOT NULL), \
                    k.quota_micro, k.used_micro, wallet.balance_expires_at \
             FROM api_keys k \
             JOIN users actor ON actor.id = COALESCE(k.member_user_id, k.user_id) \
             JOIN users wallet ON wallet.id = k.user_id \
             WHERE k.id = $1 AND k.user_id = $2",
        )
        .bind(key_id)
        .bind(wallet_user_id)
        .fetch_optional(pool)
        .await?
    } else {
        None
    };
    if let Some((name, prefix, username, email, has_password, quota_micro, used_micro, expires)) =
        key_row
    {
        return Ok(MeProfile {
            key: Some(MeKeyProfile {
                name,
                prefix,
                quota_micro,
                used_micro,
            }),
            username: Some(username),
            email,
            has_password,
            balance_expires_at: expires,
        });
    }
    let (username, email, has_password, balance_expires_at): (
        Option<String>,
        Option<String>,
        bool,
        Option<chrono::DateTime<chrono::Utc>>,
    ) = if actor_user_id == wallet_user_id {
        type UserRow = (
            String,
            Option<String>,
            bool,
            Option<chrono::DateTime<chrono::Utc>>,
        );
        let row: Option<UserRow> = sqlx::query_as(
            "SELECT username, email, (password_hash IS NOT NULL), balance_expires_at \
             FROM users WHERE id = $1",
        )
        .bind(wallet_user_id)
        .fetch_optional(pool)
        .await?;
        row.map_or((None, None, false, None), |(u, em, hp, ex)| {
            (Some(u), em, hp, ex)
        })
    } else {
        sqlx::query_as(
            "SELECT (SELECT username FROM users WHERE id = $1), \
                    (SELECT email FROM users WHERE id = $1), \
                    COALESCE((SELECT password_hash IS NOT NULL FROM users WHERE id = $1), false), \
                    (SELECT balance_expires_at FROM users WHERE id = $2)",
        )
        .bind(actor_user_id)
        .bind(wallet_user_id)
        .fetch_one(pool)
        .await?
    };
    Ok(MeProfile {
        key: None,
        username,
        email,
        has_password,
        balance_expires_at,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn password_roundtrip() {
        let hash = hash_password("hunter2!").unwrap();
        assert!(verify_password("hunter2!", &hash));
        assert!(!verify_password("wrong", &hash));
    }

    /// 空跑用的散列解析不了或参数更轻，校验就会提前失败，耗时又能区分邮箱是否注册。
    #[test]
    fn dummy_hash_costs_the_same_as_a_real_one() {
        let real = hash_password("hunter2!").unwrap();
        let real = PasswordHash::new(&real).unwrap();
        let dummy = PasswordHash::new(&DUMMY_HASH).unwrap();
        assert_eq!(dummy.algorithm, real.algorithm);
        assert_eq!(dummy.version, real.version);
        assert_eq!(dummy.params.to_string(), real.params.to_string());
        assert!(!verify_password("hunter2!", &DUMMY_HASH));
    }

    #[test]
    fn password_bcrypt_compat() {
        // 老 ok-api（Go bcrypt.DefaultCost）迁移哈希；低 cost 仅为测试提速
        let hash = bcrypt::hash("legacy-pass", 4).unwrap();
        assert!(hash.starts_with("$2"));
        assert!(verify_password("legacy-pass", &hash));
        assert!(!verify_password("wrong", &hash));
    }

    /// RFC 6238 附录 B 测试向量（SHA1，secret = "12345678901234567890"）。
    #[test]
    fn totp_rfc6238_vectors() {
        let secret = b"12345678901234567890";
        // T=59 → 94287082（8 位向量取后 6 位 287082）
        assert_eq!(totp_at(secret, 59 / 30), 94_287_082 % 1_000_000);
        // T=1111111109 → 07081804
        assert_eq!(totp_at(secret, 1_111_111_109 / 30), 7_081_804 % 1_000_000);
        assert!(verify_totp(secret, "287082", 59));
        assert!(verify_totp(secret, "287082", 59 + 29), "±1 窗容忍");
        assert!(!verify_totp(secret, "000000", 59));
    }

    #[test]
    fn totp_seal_roundtrip_and_key_ring_rotation() {
        use aes_gcm::aead::AeadCore;
        let master_a = hex::encode([7u8; 32]);
        let master_b = hex::encode([8u8; 32]);
        let ring = format!("{master_b},{master_a}");
        let (secret, url) = generate_totp_secret("a@b.c");
        assert!(url.starts_with("otpauth://totp/Okapi:"));

        let sealed = seal_totp_secret(&master_a, &secret).unwrap();
        assert!(sealed.starts_with(&TOTP_MAGIC_V2));
        assert_ne!(sealed, secret);
        assert_eq!(open_totp_secret(&master_a, &sealed).unwrap(), secret);
        assert_eq!(open_totp_secret(&ring, &sealed).unwrap(), secret);
        assert!(
            open_totp_secret(&master_b, &sealed).is_err(),
            "错钥必须失败"
        );

        // 历史 v1（12B nonce || ct，无魔数、原始主密钥）在轮换密钥环下仍可平滑解密
        let entry_a = KeyRing::parse(&master_a).unwrap();
        let nonce = aes_gcm::Aes256Gcm::generate_nonce(&mut aes_gcm::aead::OsRng);
        let mut legacy = nonce.to_vec();
        legacy.extend(
            entry_a
                .active()
                .legacy_cipher()
                .encrypt(&nonce, secret.as_slice())
                .unwrap(),
        );
        assert_eq!(open_totp_secret(&ring, &legacy).unwrap(), secret);
        // 篡改密文必须 fail-closed
        let mut tampered = sealed;
        let last = tampered.len() - 1;
        tampered[last] ^= 1;
        assert!(open_totp_secret(&ring, &tampered).is_err());
    }

    #[test]
    fn totp_v3_binds_user_id_aad_and_opens_legacy_v2() {
        let master = hex::encode([9u8; 32]);
        let (secret, _) = generate_totp_secret("u42@example.com");
        let v3 = seal_totp_secret_for_user(&master, 42, &secret).unwrap();
        assert!(v3.starts_with(&TOTP_MAGIC_V3));
        assert_eq!(open_totp_secret_for_user(&master, 42, &v3).unwrap(), secret);
        assert!(
            open_totp_secret_for_user(&master, 99, &v3).is_err(),
            "跨用户移植密文必须被 user_id AAD 拒绝"
        );
        assert!(open_totp_secret(&master, &v3).is_err());

        // 历史 okt2（无 user_id AAD）仍可经 open_totp_secret_for_user 平滑读取
        let v2 = seal_totp_secret(&master, &secret).unwrap();
        assert_eq!(open_totp_secret_for_user(&master, 42, &v2).unwrap(), secret);
    }
}
