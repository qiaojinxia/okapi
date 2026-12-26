//! 账号：注册、邮箱验证码、找回 / 重置密码、邀请人绑定与 Turnstile 校验。
use super::{MaybeConnectInfo, critical_rate_guard, rand_token, site_base_url, site_name};
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use okapi_kernel::error::AppError;
use okapi_kernel::extract::Json as ExtractJson;
use okapi_kernel::state::CoreState;
use okapi_providers::PassUpstream;
use okapi_store::identity;
use rand::RngExt;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

// ---- 注册 ----

#[derive(Deserialize)]
pub struct RegisterReq {
    pub email: String,
    pub username: String,
    pub password: String,
    #[serde(default)]
    pub turnstile_token: Option<String>,
    /// 邀请码（可选；无效/自邀静默忽略，不阻注册）。
    #[serde(default)]
    pub aff_code: Option<String>,
    /// 邮箱验证码（策略 `email_verification` 开启时必填，§11.27）。
    #[serde(default)]
    pub email_code: Option<String>,
}

pub async fn register(
    State(state): State<CoreState>,
    State(pass): State<PassUpstream>,
    conn: MaybeConnectInfo,
    headers: HeaderMap,
    ExtractJson(req): ExtractJson<RegisterReq>,
) -> Result<Json<Value>, AppError> {
    critical_rate_guard(&state, &headers, conn.0.as_ref(), "register", 5).await?;
    let email = req.email.trim().to_lowercase();
    if !super::super::identifiers::valid_email(&email) || req.password.len() < 8 {
        return Err(AppError::bad_request().with_param("register_fields"));
    }
    // 与资料页改名同一套规则；此前注册只查非空，超长名在 PG 那里变成 500
    let username = super::super::identifiers::normalize_username(&req.username)?;
    // 注册策略（§11.16）：关闭 / 邀请制 / 邮箱域名——在 Turnstile 与写库之前判定
    let policy = super::super::registration::RegistrationPolicy::load(&state).await?;
    super::super::registration::check(&policy, &email)?;
    let inviter =
        super::super::registration::resolve_inviter(&state, req.aff_code.as_deref()).await?;
    if policy.mode == super::super::registration::RegisterMode::InviteOnly && inviter.is_none() {
        return Err(AppError::new(StatusCode::FORBIDDEN, "invite_required"));
    }
    verify_turnstile(&state, &pass, req.turnstile_token.as_deref()).await?;
    // 邮箱验证码（§11.27）：放在 Turnstile 之后、写库之前——码对上即销毁，
    // 若后面 email_taken 用户需重新取码，代价可接受（重复邮箱本就是异常路径）
    if policy.email_verification {
        let code = req
            .email_code
            .as_deref()
            .map(str::trim)
            .filter(|c| !c.is_empty())
            .ok_or_else(|| AppError::bad_request().with_param("email_code"))?;
        if !state.sched.email_code_take(&email, code).await {
            return Err(AppError::bad_request().with_param("email_code_invalid"));
        }
    }
    // 邮箱冲突在 SQL 里 DO NOTHING；用户名冲突是唯一键报错，此前直接成了 500
    let user_id =
        match identity::register_user(&state.pg, &email, &username, &req.password).await {
            Ok(user_id) => user_id,
            Err(okapi_store::StoreError::Sqlx(sqlx::Error::Database(db)))
                if db.constraint() == Some("users_username_key") =>
            {
                return Err(AppError::new(
                    StatusCode::CONFLICT,
                    "profile_username_taken",
                ));
            }
            Err(err) => return Err(err.into()),
        }
        .ok_or_else(|| AppError::new(StatusCode::CONFLICT, "email_taken"))?;
    bind_inviter(&state, user_id, inviter).await;
    super::super::registration::grant_credits(&state, &policy, user_id, inviter).await;
    super::super::audit::record_event(
        &state,
        &format!("user:{user_id}"),
        "user.register",
        &email,
        json!({
            "username": username,
            "inviter_id": inviter,
            "email_verified": policy.email_verification,
        }),
        None,
    )
    .await;
    Ok(Json(json!({ "user_id": user_id })))
}

// ---- 邮箱验证码 / 找回密码（IMPLEMENTATION §11.27）----

pub(super) const EMAIL_CODE_TTL_SECS: i64 = 600;
pub(super) const EMAIL_CODE_COOLDOWN_SECS: i64 = 60;
pub(super) const PWRESET_TTL_SECS: i64 = 1800;
/// 每个收件箱每天最多收几封验证码 / 找回密码邮件（两类分开计）。每 IP 限流挡不住
/// 换 IP 轮着发，没有这道闸，任何人都能拿本站给别人的邮箱持续发信。
pub(super) const MAIL_DAILY_CAP: i64 = 10;

/// 发信限额按收件箱计：去掉 `+标签`，Gmail 再去掉本地部分的点。这些写法投进同一个信箱，
/// 分开计数等于给轰炸者无限个额度。只用于计数，不改用户填写的地址。
pub(super) fn mailbox_key(email: &str) -> String {
    let Some((local, domain)) = email.rsplit_once('@') else {
        return email.to_owned();
    };
    let local = local.split_once('+').map_or(local, |(base, _)| base);
    // googlemail.com 是 gmail.com 的别名，两个域名投进同一个信箱
    if matches!(domain, "gmail.com" | "googlemail.com") {
        return format!("{}@gmail.com", local.replace('.', ""));
    }
    format!("{local}@{domain}")
}

/// 收件箱当日发信额度；在判断账号是否存在之前计，限额本身不泄露邮箱是否注册。
pub(super) async fn mail_daily_guard(
    state: &CoreState,
    scope: &str,
    email: &str,
) -> Result<(), AppError> {
    if state
        .sched
        .mail_daily_incr(scope, &mailbox_key(email))
        .await
        > MAIL_DAILY_CAP
    {
        return Err(AppError::new(
            StatusCode::TOO_MANY_REQUESTS,
            "email_daily_limit",
        ));
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct EmailCodeReq {
    pub email: String,
    /// 邮件语言（zh-CN / en）；缺省看 Accept-Language。
    #[serde(default)]
    pub lang: Option<String>,
}

pub(super) fn mail_lang(
    headers: &HeaderMap,
    explicit: Option<&str>,
) -> okapi_kernel::mail::templates::Lang {
    let accept = headers
        .get(header::ACCEPT_LANGUAGE)
        .and_then(|v| v.to_str().ok());
    okapi_kernel::mail::templates::Lang::resolve(explicit, accept)
}

pub(super) fn map_mail_error(err: okapi_kernel::mail::MailError) -> AppError {
    match err {
        okapi_kernel::mail::MailError::NotConfigured => {
            AppError::new(StatusCode::NOT_IMPLEMENTED, "smtp_not_configured")
        }
        other => {
            tracing::warn!(error = %other, "邮件发送失败");
            AppError::new(StatusCode::BAD_GATEWAY, "smtp_send_failed")
        }
    }
}

/// POST /auth/email-code：注册邮箱验证码。先过注册策略（关闭 / 域名黑白名单都不给码），
/// 每 IP 限流 + 每邮箱 60s 冷却 + 每收件箱每日上限；SMTP 未配置 501。
pub async fn email_code(
    State(state): State<CoreState>,
    conn: MaybeConnectInfo,
    headers: HeaderMap,
    ExtractJson(req): ExtractJson<EmailCodeReq>,
) -> Result<Json<Value>, AppError> {
    critical_rate_guard(&state, &headers, conn.0.as_ref(), "email_code", 3).await?;
    let email = req.email.trim().to_lowercase();
    if !super::super::identifiers::valid_email(&email) {
        return Err(AppError::bad_request().with_param("email"));
    }
    let policy = super::super::registration::RegistrationPolicy::load(&state).await?;
    super::super::registration::check(&policy, &email)?;
    if !policy.email_verification {
        // 策略没开验证却来取码：不是错误，但也没必要发信
        return Err(AppError::bad_request().with_param("email_verification_disabled"));
    }
    let mailer = okapi_kernel::mail::Mailer::from_state(&state)
        .await
        .map_err(map_mail_error)?;
    if !state
        .sched
        .email_code_cooldown_acquire(&email, EMAIL_CODE_COOLDOWN_SECS)
        .await
    {
        return Err(AppError::new(
            StatusCode::TOO_MANY_REQUESTS,
            "email_code_cooldown",
        ));
    }
    mail_daily_guard(&state, "email_code", &email).await?;
    let code = format!("{:06}", rand::rng().random_range(0..1_000_000u32));
    if !state
        .sched
        .email_code_set(&email, &code, EMAIL_CODE_TTL_SECS)
        .await
    {
        return Err(AppError::internal());
    }
    let lang = mail_lang(&headers, req.lang.as_deref());
    let site = site_name(&state).await;
    let ttl_min = u32::try_from(EMAIL_CODE_TTL_SECS / 60).unwrap_or(10);
    mailer
        .send(okapi_kernel::mail::templates::verification_code(
            lang, &site, &email, &code, ttl_min,
        ))
        .await
        .map_err(map_mail_error)?;
    Ok(Json(json!({ "ok": true, "ttl_secs": EMAIL_CODE_TTL_SECS })))
}

#[derive(Deserialize)]
pub struct ForgotReq {
    pub email: String,
    #[serde(default)]
    pub lang: Option<String>,
}

/// POST /auth/password/forgot：无论邮箱是否存在都回 ok（防枚举）；存在且有密码才发信。
/// SMTP 未配置 501——这是配置问题，前端该提示"联系管理员"而不是假装发出去了。
/// 每收件箱每日上限对存在与否一视同仁地计，429 不泄露邮箱是否注册。
pub async fn password_forgot(
    State(state): State<CoreState>,
    conn: MaybeConnectInfo,
    headers: HeaderMap,
    ExtractJson(req): ExtractJson<ForgotReq>,
) -> Result<Json<Value>, AppError> {
    critical_rate_guard(&state, &headers, conn.0.as_ref(), "password_forgot", 3).await?;
    let email = req.email.trim().to_lowercase();
    if !super::super::identifiers::valid_email(&email) {
        return Err(AppError::bad_request().with_param("email"));
    }
    let mailer = okapi_kernel::mail::Mailer::from_state(&state)
        .await
        .map_err(map_mail_error)?;
    let base = site_base_url(&state).await?;
    mail_daily_guard(&state, "password_forgot", &email).await?;
    let Some(user_id) = identity::find_password_account(&state.pg, &email).await? else {
        return Ok(Json(json!({ "ok": true })));
    };
    let token = rand_token(32);
    let token_hash = hex::encode(Sha256::digest(token.as_bytes()));
    if !state
        .sched
        .pwreset_set(&token_hash, user_id, PWRESET_TTL_SECS)
        .await
    {
        return Err(AppError::internal());
    }
    let link = format!("{base}/reset-password?token={token}");
    let lang = mail_lang(&headers, req.lang.as_deref());
    let site = site_name(&state).await;
    let ttl_min = u32::try_from(PWRESET_TTL_SECS / 60).unwrap_or(30);
    // 发信失败对外仍 ok：否则"发信失败"与"邮箱不存在"可被区分出来；细节进日志
    let mail_sent = if let Err(err) = mailer
        .send(okapi_kernel::mail::templates::password_reset(
            lang, &site, &email, &link, ttl_min,
        ))
        .await
    {
        tracing::warn!(user_id, error = %err, "找回密码邮件发送失败");
        false
    } else {
        true
    };
    super::super::audit::record_event(
        &state,
        &format!("user:{user_id}"),
        "user.password_forgot",
        &email,
        json!({ "mail_sent": mail_sent }),
        None,
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct ResetReq {
    pub token: String,
    pub password: String,
}

/// POST /auth/password/reset：token 一次性；成功后吊销该用户全部 web 会话。
pub async fn password_reset(
    State(state): State<CoreState>,
    conn: MaybeConnectInfo,
    headers: HeaderMap,
    ExtractJson(req): ExtractJson<ResetReq>,
) -> Result<Json<Value>, AppError> {
    critical_rate_guard(&state, &headers, conn.0.as_ref(), "password_reset", 10).await?;
    if req.password.len() < 8 {
        return Err(AppError::bad_request().with_param("password"));
    }
    let token = req.token.trim();
    if token.is_empty() || token.len() > 128 {
        return Err(AppError::bad_request().with_param("token"));
    }
    let token_hash = hex::encode(Sha256::digest(token.as_bytes()));
    let Some(user_id) = state.sched.pwreset_take(&token_hash).await else {
        return Err(AppError::bad_request().with_param("reset_token_invalid"));
    };
    if !identity::set_password(&state.pg, user_id, &req.password).await? {
        return Err(AppError::bad_request().with_param("reset_token_invalid"));
    }
    if let Ok(hashes) =
        okapi_store::admin::soft_delete_user_session_keys(&state.pg, user_id, None).await
    {
        state.sched.auth_del_many(&hashes).await;
    }
    state.sched.web_session_revoke_user(user_id).await;
    // 改了密码、踢掉了全部会话：和门户里吊销会话一样留审计（这里没有 key，凭的是重置 token）
    super::super::audit::record_event(
        &state,
        &format!("user:{user_id}"),
        "user.password_reset",
        &user_id.to_string(),
        json!({"sessions_revoked": true}),
        None,
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct BindPasswordReq {
    #[serde(default)]
    pub email: Option<String>,
    pub password: String,
}

/// POST /auth/password/bind：为尚未设置密码的账号（旧版密钥登录的管理员或纯 OAuth 用户）
/// 首次绑定邮箱与密码，并顺带签发 HttpOnly 会话 Cookie。
/// 已有密码的账号恒返回 409 `password_already_set`，杜绝凭 API Key 劫持已有密码账号。
pub async fn password_bind(
    State(state): State<CoreState>,
    conn: MaybeConnectInfo,
    headers: HeaderMap,
    ExtractJson(req): ExtractJson<BindPasswordReq>,
) -> Result<Response, AppError> {
    critical_rate_guard(&state, &headers, conn.0.as_ref(), "password_bind", 5).await?;
    let key = crate::console_auth::authenticate(&state, &headers).await?;
    if crate::console_auth::pinned_portal_key_id(&key).is_some() {
        return Err(AppError::new(
            StatusCode::FORBIDDEN,
            okapi_api::codes::PERMISSION_DENIED,
        ));
    }
    if req.password.len() < 8 {
        return Err(AppError::bad_request().with_param("password"));
    }
    let email = req
        .email
        .as_deref()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());
    if let Some(ref addr) = email
        && !super::super::identifiers::valid_email(addr)
    {
        return Err(AppError::bad_request().with_param("email"));
    }
    let user_id = key.actor_user_id();
    let caller_has_web_session = if key.key_id > 0 && key.session_hash.is_none() {
        false
    } else if let Some(sid) = super::session_id(&headers) {
        let session_matches = super::require_session(&state, &headers)
            .await
            .is_ok_and(|uid| uid == user_id);
        session_matches
            && (key.key_id == 0
                || key.session_hash.as_deref() == Some(super::session_hash(&sid).as_str()))
    } else {
        false
    };
    let bound_email = match identity::bind_initial_credentials(
        &state.pg,
        user_id,
        email.as_deref(),
        &req.password,
        caller_has_web_session,
    )
    .await?
    {
        identity::BindCredentialsOutcome::Bound { email } => email,
        identity::BindCredentialsOutcome::AlreadySet => {
            return Err(AppError::new(StatusCode::CONFLICT, "password_already_set"));
        }
        identity::BindCredentialsOutcome::SessionRequired => {
            return Err(AppError::unauthorized(okapi_api::codes::SESSION_REQUIRED));
        }
        identity::BindCredentialsOutcome::EmailRequired => {
            return Err(AppError::bad_request().with_param("email"));
        }
        identity::BindCredentialsOutcome::EmailTaken => {
            return Err(AppError::new(StatusCode::CONFLICT, "email_taken"));
        }
        identity::BindCredentialsOutcome::NotFound => {
            return Err(AppError::unauthorized(okapi_api::codes::INVALID_API_KEY));
        }
    };

    crate::console_auth::invalidate_user_auth(&state, user_id).await;
    super::super::audit::record_event(
        &state,
        &format!("user:{user_id}"),
        "user.password_bind",
        &bound_email,
        json!({ "key_id": key.key_id }),
        (key.key_id > 0).then_some(key.key_id),
    )
    .await;

    let mut resp = Json(json!({
        "ok": true,
        "email": bound_email,
        "has_web_session": true,
    }))
    .into_response();
    if !caller_has_web_session {
        let ip = okapi_kernel::clients::detect_client_ip(&headers)
            .or_else(|| conn.0.as_ref().map(|a| a.ip().to_string()));
        let sid = super::open_web_session(&state, user_id, ip.as_deref(), &headers).await;
        if let Ok(value) = axum::http::HeaderValue::from_str(&super::session_cookie(&sid)) {
            resp.headers_mut().insert(header::SET_COOKIE, value);
        }
    }
    Ok(resp)
}

#[derive(Deserialize)]
pub struct ChangePasswordReq {
    pub current_password: String,
    pub new_password: String,
}

/// POST /auth/password/change：用户自助修改密码。
/// 仅允许非密钥登录（有效 HttpOnly web 会话；若同时带 Authorization 必须是当前会话绑定的登录 key），
/// 校验原密码后更新 argon2id 哈希，保留当前会话并踢掉其它全部设备会话。
pub async fn password_change(
    State(state): State<CoreState>,
    conn: MaybeConnectInfo,
    headers: HeaderMap,
    ExtractJson(req): ExtractJson<ChangePasswordReq>,
) -> Result<Json<Value>, AppError> {
    critical_rate_guard(&state, &headers, conn.0.as_ref(), "password_change", 10).await?;
    let sid = super::session_id(&headers)
        .ok_or_else(|| AppError::unauthorized(okapi_api::codes::SESSION_REQUIRED))?;
    let session_actor = crate::console_auth::authenticate_session(&state, &sid).await?;
    let current_session_hash = super::session_hash(&sid);
    if crate::console_auth::has_api_key_header(&headers) {
        let key = okapi_kernel::auth::authenticate(&state, &headers).await?;
        if key.actor_user_id() != session_actor.user_id
            || key.session_hash.as_deref() != Some(current_session_hash.as_str())
        {
            return Err(AppError::unauthorized(okapi_api::codes::SESSION_REQUIRED));
        }
    }
    let user_id = session_actor.user_id;

    if req.new_password.len() < 8 {
        return Err(AppError::bad_request().with_param("new_password"));
    }
    if req.new_password == req.current_password {
        return Err(AppError::new(StatusCode::BAD_REQUEST, "password_unchanged"));
    }
    if identity::reauthenticate(&state.pg, user_id, &req.current_password)
        .await?
        .is_none()
    {
        super::super::audit::record_event(
            &state,
            &format!("user:{user_id}"),
            "user.password_change_denied",
            &user_id.to_string(),
            json!({ "reason": "invalid_credentials" }),
            None,
        )
        .await;
        return Err(AppError::unauthorized("invalid_credentials"));
    }
    if !identity::set_password(&state.pg, user_id, &req.new_password).await? {
        return Err(AppError::unauthorized(okapi_api::codes::SESSION_EXPIRED));
    }

    let mut revoked_sessions = 0usize;
    let mut cache_keys = Vec::new();
    for session in state.sched.web_session_list(user_id).await {
        if session.sid != sid && state.sched.web_session_revoke(user_id, &session.sid).await {
            revoked_sessions += 1;
            cache_keys.push(format!("sess:{}", super::session_hash(&session.sid)));
        }
    }
    match okapi_store::admin::soft_delete_user_session_keys(
        &state.pg,
        user_id,
        Some(&current_session_hash),
    )
    .await
    {
        Ok(hashes) => cache_keys.extend(hashes),
        Err(error) => {
            tracing::error!(user_id, %error, "修改密码后作废其他会话绑定 key 失败");
        }
    }
    if !cache_keys.is_empty() {
        state.sched.auth_del_many(&cache_keys).await;
    }

    super::super::audit::record_event(
        &state,
        &format!("user:{user_id}"),
        "user.password_change",
        &user_id.to_string(),
        json!({ "revoked_other_sessions": revoked_sessions }),
        None,
    )
    .await;
    Ok(Json(json!({
        "ok": true,
        "revoked_other_sessions": revoked_sessions,
    })))
}

/// aff 邀请绑定（M4）：邀请人已在策略层解析；自邀不可能（新用户还没有 aff 码）。
/// 绑定失败不阻注册——邀请关系是增益信息。
pub(super) async fn bind_inviter(state: &CoreState, user_id: i64, inviter: Option<i64>) {
    let Some(inviter_id) = inviter else {
        return;
    };
    if let Err(err) = okapi_store::mutate::bind_user_inviter(&state.pg, user_id, inviter_id).await {
        tracing::warn!(user_id, error = %err, "aff 绑定失败（忽略）");
    }
}

pub(super) const TURNSTILE_VERIFY_URL: &str =
    "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/// Turnstile 校验（settings.turnstile_secret 未配置即跳过）。
/// `settings.turnstile_verify_url` 可覆写 siteverify 地址（内网出口代理 / 自动化用例的 mock），
/// 缺省 Cloudflare 官方端点。
pub(super) async fn verify_turnstile(
    state: &CoreState,
    pass: &PassUpstream,
    token: Option<&str>,
) -> Result<(), AppError> {
    let rows = okapi_store::lookups::turnstile_settings(&state.pg)
        .await
        .map_err(okapi_store::StoreError::from)?;
    let mut secret = None;
    let mut verify_url = None;
    for (key, value) in rows {
        let value = value.filter(|v| !v.trim().is_empty());
        match key.as_str() {
            "turnstile_secret" => {
                secret = value
                    .map(|v| {
                        okapi_store::settings_crypto::open_setting_string(
                            state.master_key.as_deref(),
                            "turnstile_secret",
                            &v,
                        )
                    })
                    .transpose()?;
            }
            "turnstile_verify_url" => verify_url = value,
            _ => {}
        }
    }
    let Some(secret) = secret else {
        return Ok(());
    };
    let Some(token) = token else {
        return Err(AppError::bad_request().with_param("turnstile_token"));
    };
    let body = format!(
        "secret={}&response={}",
        urlencoding_escape(&secret),
        urlencoding_escape(token)
    );
    let verify_url = verify_url.unwrap_or_else(|| TURNSTILE_VERIFY_URL.to_owned());
    okapi_kernel::ssrf::validate_url(&state.pg, &verify_url).await?;
    let outcome = pass
        .probe(okapi_providers::custom_pass::PassRequest {
            method: axum::http::Method::POST,
            url: verify_url,
            auth_header: "x-okapi-noop".to_owned(),
            auth_value: "1".to_owned(),
            content_type: Some("application/x-www-form-urlencoded".to_owned()),
            body: bytes::Bytes::from(body),
            proxy_url: None,
            extra_headers: Vec::new(),
        })
        .await;
    match outcome {
        Ok(okapi_providers::custom_pass::PassResponse::Ok { stream, .. }) => {
            let buf = super::super::outbound_body::collect(stream, 64 * 1024).await?;
            let ok = serde_json::from_slice::<Value>(&buf)
                .ok()
                .and_then(|v| v.get("success").and_then(Value::as_bool))
                .unwrap_or(false);
            if ok {
                Ok(())
            } else {
                Err(AppError::bad_request().with_param("turnstile_failed"))
            }
        }
        _ => Err(AppError::bad_request().with_param("turnstile_unreachable")),
    }
}

pub(super) fn urlencoding_escape(s: &str) -> String {
    // 表单值转义（防御性处理 % & = +，避免 + 在 application/x-www-form-urlencoded 中被解为空格）
    s.replace('%', "%25")
        .replace('&', "%26")
        .replace('=', "%3D")
        .replace('+', "%2B")
}

#[cfg(test)]
mod mailbox_tests {
    use super::mailbox_key;

    #[test]
    fn variants_of_one_inbox_share_a_quota() {
        assert_eq!(mailbox_key("a.b+x@ok.test"), "a.b@ok.test");
        assert_eq!(mailbox_key("a.b+x+y@gmail.com"), "ab@gmail.com");
        // googlemail.com 是 gmail.com 的别名：同一个信箱不能靠换域名拿到第二份额度
        assert_eq!(mailbox_key("a.b@googlemail.com"), "ab@gmail.com");
        assert_eq!(
            mailbox_key("a.b@googlemail.com"),
            mailbox_key("ab+tag@gmail.com")
        );
        assert_eq!(mailbox_key("plain@ok.test"), "plain@ok.test");
        assert_eq!(mailbox_key("no-at-sign"), "no-at-sign");
    }
}
