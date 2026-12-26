//! Team 层管理面（IMPLEMENTATION §6.1 定案）：team 即 user 主体（kind='team'），
//! 成员经 web session 鉴权自助操作；团 key 归属成员（member_user_id）。
//! 钱包入账走既有 admin credit（team 的 user_id 即钱包主体）。

use super::query::{PageQuery, Query};
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use okapi_kernel::error::AppError;
use okapi_kernel::extract::Json as ExtractJson;
use okapi_kernel::extract::Path;
use okapi_kernel::state::CoreState;
use okapi_store::teams::{
    self as store, AcceptInviteOutcome, CreateInviteOutcome, InviteTarget, NewTeamKey,
    RevokeInviteOutcome, UpdateMemberOutcome,
};
use rand::RngExt;
use rand::distr::Alphanumeric;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// Cookie 会话 → user_id（复用 auth_web 的会话鉴权：存储不可达回 503，不是 401）。
async fn require_session(state: &CoreState, headers: &HeaderMap) -> Result<i64, AppError> {
    super::auth_web::require_session(state, headers).await
}

fn can_manage(role: Option<&str>) -> bool {
    matches!(role, Some("owner" | "admin"))
}

// ---- 建团 ----

#[derive(Deserialize)]
pub struct CreateTeamReq {
    pub name: String,
}

/// POST /api/teams：建 team 用户（kind=team）+ 创建人入 owner。
pub async fn create_team(
    State(state): State<CoreState>,
    conn: super::auth_web::MaybeConnectInfo,
    headers: HeaderMap,
    ExtractJson(req): ExtractJson<CreateTeamReq>,
) -> Result<Json<Value>, AppError> {
    super::auth_web::critical_rate_guard(&state, &headers, conn.0.as_ref(), "teams", 30).await?;
    let creator = require_session(&state, &headers).await?;
    let name = req.name.trim();
    if name.is_empty() || name.len() > 48 {
        return Err(AppError::bad_request().with_param("name"));
    }
    let unique = format!(
        "team:{name}:{}",
        &uuid::Uuid::new_v4().simple().to_string()[..6]
    );
    let team_id = store::create_team(&state.pg, &unique, creator).await?;
    super::audit::record_event(
        &state,
        &format!("user:{creator}"),
        "team.create",
        &team_id.to_string(),
        json!({ "name": name }),
        None,
    )
    .await;
    Ok(Json(json!({ "team_id": team_id, "name": name })))
}

/// 建团时 username 存为 `team:{name}:{短uuid}`（保证全局唯一）；此处反解出展示名。
/// 取中间段而非首尾，因为团名本身可能含 `:`。
fn display_name(username: &str) -> String {
    let body = username.strip_prefix("team:").unwrap_or(username);
    body.rsplit_once(':')
        .map_or(body, |(name, _)| name)
        .to_owned()
}

/// GET /api/teams：我所属的团队列表（UI 入口——没有它前端无从知道自己在哪些团）；
/// `limit/offset` 分页，默认每页 20 条并返回当前成员可见的团队总数。
pub async fn list_my_teams(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Query(q): Query<PageQuery>,
) -> Result<Json<Value>, AppError> {
    let me = require_session(&state, &headers).await?;
    let page = store::list_user_teams(&state.pg, me, q.slice()).await?;
    let team_ids: Vec<i64> = page.data.iter().map(|r| r.team_user_id).collect();
    let balances = state.ledger.balances_many(&team_ids).await?;
    let mut data = Vec::with_capacity(page.data.len());
    for (r, balance) in page.data.into_iter().zip(balances) {
        data.push(json!({
            "team_id": r.team_user_id,
            "name": display_name(&r.username),
            "role": r.role,
            "member_count": r.member_count,
            "monthly_spend_limit_micro": r.monthly_spend_limit_micro,
            "balance_micro": balance.as_micros(),
        }));
    }
    Ok(Json(json!({ "data": data, "total": page.total })))
}

// ---- 成员管理 ----

#[derive(Deserialize)]
pub struct AddMemberReq {
    pub user_id: i64,
    #[serde(default = "default_member_role")]
    pub role: String,
    #[serde(default)]
    pub monthly_spend_limit_micro: Option<i64>,
}

fn default_member_role() -> String {
    "member".to_owned()
}

const TEAM_INVITE_TTL_DAYS: i32 = 7;

/// POST /api/teams/{id}/members：owner/admin 调整**既有成员**的角色与月度上限（禁止借此强行拉入非成员；
/// 新成员须走 `POST /api/teams/{id}/invites` 并由被邀请人确认）。
pub async fn upsert_member(
    State(state): State<CoreState>,
    conn: super::auth_web::MaybeConnectInfo,
    headers: HeaderMap,
    Path(team_id): Path<i64>,
    ExtractJson(req): ExtractJson<AddMemberReq>,
) -> Result<Json<Value>, AppError> {
    super::auth_web::critical_rate_guard(&state, &headers, conn.0.as_ref(), "teams", 30).await?;
    let actor = require_session(&state, &headers).await?;
    let role = store::member_role(&state.pg, team_id, actor).await?;
    if !can_manage(role.as_deref()) {
        return Err(AppError::new(
            StatusCode::FORBIDDEN,
            okapi_api::codes::PERMISSION_DENIED,
        ));
    }
    if !matches!(req.role.as_str(), "admin" | "member") {
        return Err(AppError::bad_request().with_param("role"));
    }
    let actor_is_owner = role.as_deref() == Some("owner");
    // 仅 owner 可指派 admin 角色；非 owner 禁止修改自身（防止 admin 自我解除月限额）。
    if !actor_is_owner && (req.role == "admin" || req.user_id == actor) {
        return Err(
            AppError::new(StatusCode::FORBIDDEN, okapi_api::codes::PERMISSION_DENIED)
                .with_param("team_role"),
        );
    }
    // 负限额在网关判定 spent >= limit 下等于永久封禁该成员；上限只能是不限额(null)或非负
    if req.monthly_spend_limit_micro.is_some_and(|v| v < 0) {
        return Err(AppError::bad_request().with_param("monthly_spend_limit_micro"));
    }
    match store::update_member(
        &state.pg,
        team_id,
        req.user_id,
        &req.role,
        req.monthly_spend_limit_micro,
        actor_is_owner,
    )
    .await?
    {
        UpdateMemberOutcome::NotMember => {
            return Err(
                AppError::new(StatusCode::NOT_FOUND, okapi_api::codes::NOT_FOUND)
                    .with_param("user_id"),
            );
        }
        UpdateMemberOutcome::ProtectedOwner => {
            return Err(
                AppError::new(StatusCode::FORBIDDEN, okapi_api::codes::PERMISSION_DENIED)
                    .with_param("team_owner"),
            );
        }
        UpdateMemberOutcome::ProtectedAdmin => {
            return Err(
                AppError::new(StatusCode::FORBIDDEN, okapi_api::codes::PERMISSION_DENIED)
                    .with_param("team_role"),
            );
        }
        UpdateMemberOutcome::Updated => {}
    }
    // 仅失效该团队下受影响成员的团 key 鉴权缓存，不再触发全站 auth_flush
    crate::console_auth::invalidate_team_member_auth(&state, team_id, req.user_id).await;
    super::audit::record_event(
        &state,
        &format!("user:{actor}"),
        "team.upsert_member",
        &format!("{team_id}:{}", req.user_id),
        json!({
            "team_id": team_id,
            "member_user_id": req.user_id,
            "role": req.role,
            "monthly_spend_limit_micro": req.monthly_spend_limit_micro,
        }),
        None,
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}

// ---- 邀请确认流（P1-8） ----

#[derive(Deserialize)]
pub struct CreateInviteReq {
    /// 被邀请人邮箱（推荐）或用户 ID，二选一。
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub user_id: Option<i64>,
    #[serde(default = "default_member_role")]
    pub role: String,
    #[serde(default)]
    pub monthly_spend_limit_micro: Option<i64>,
}

fn parse_invite_target(
    email: Option<&str>,
    user_id: Option<i64>,
) -> Result<(Option<String>, Option<i64>), AppError> {
    let email = email
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());
    match (email, user_id) {
        (Some(addr), None) => {
            if !super::identifiers::valid_email(&addr) {
                return Err(AppError::bad_request().with_param("email"));
            }
            Ok((Some(addr), None))
        }
        (None, Some(uid)) if uid > 0 => Ok((None, Some(uid))),
        _ => Err(AppError::bad_request().with_param("invitee")),
    }
}

/// POST /api/teams/{id}/invites：owner/admin 发起成员邀请（7 天有效），须被邀请人接受后方可入团。
pub async fn create_invite(
    State(state): State<CoreState>,
    conn: super::auth_web::MaybeConnectInfo,
    headers: HeaderMap,
    Path(team_id): Path<i64>,
    ExtractJson(req): ExtractJson<CreateInviteReq>,
) -> Result<Json<Value>, AppError> {
    super::auth_web::critical_rate_guard(&state, &headers, conn.0.as_ref(), "teams", 30).await?;
    let actor = require_session(&state, &headers).await?;
    let actor_role = store::member_role(&state.pg, team_id, actor).await?;
    if !can_manage(actor_role.as_deref()) {
        return Err(AppError::new(
            StatusCode::FORBIDDEN,
            okapi_api::codes::PERMISSION_DENIED,
        ));
    }
    if !matches!(req.role.as_str(), "admin" | "member") {
        return Err(AppError::bad_request().with_param("role"));
    }
    if actor_role.as_deref() != Some("owner") && req.role == "admin" {
        return Err(
            AppError::new(StatusCode::FORBIDDEN, okapi_api::codes::PERMISSION_DENIED)
                .with_param("team_role"),
        );
    }
    if req.monthly_spend_limit_micro.is_some_and(|v| v < 0) {
        return Err(AppError::bad_request().with_param("monthly_spend_limit_micro"));
    }

    let (email, user_id) = parse_invite_target(req.email.as_deref(), req.user_id)?;
    let target = match (email.as_deref(), user_id) {
        (Some(addr), _) => InviteTarget::Email(addr),
        (None, Some(uid)) => InviteTarget::UserId(uid),
        (None, None) => return Err(AppError::bad_request().with_param("invitee")),
    };

    let created = match store::create_invite(
        &state.pg,
        team_id,
        actor,
        target,
        &req.role,
        req.monthly_spend_limit_micro,
        TEAM_INVITE_TTL_DAYS,
    )
    .await?
    {
        CreateInviteOutcome::Created(row) => row,
        CreateInviteOutcome::InviteeNotFound => {
            return Err(
                AppError::new(StatusCode::NOT_FOUND, okapi_api::codes::NOT_FOUND)
                    .with_param("invitee"),
            );
        }
        CreateInviteOutcome::SelfInvite => {
            return Err(AppError::bad_request().with_param("self_target"));
        }
        CreateInviteOutcome::AlreadyMember => {
            return Err(AppError::new(StatusCode::CONFLICT, "already_team_member"));
        }
        CreateInviteOutcome::AlreadyPending => {
            return Err(AppError::new(StatusCode::CONFLICT, "team_invite_pending"));
        }
    };

    super::audit::record_event(
        &state,
        &format!("user:{actor}"),
        "team.invite_create",
        &format!("{team_id}:{}", created.id),
        json!({
            "team_id": team_id,
            "invite_id": created.id,
            "invitee_user_id": created.invitee_user_id,
            "role": req.role,
            "monthly_spend_limit_micro": req.monthly_spend_limit_micro,
        }),
        None,
    )
    .await;

    Ok(Json(json!({
        "invite_id": created.id,
        "team_id": team_id,
        "invitee_hint": created.invitee_email_hint.unwrap_or_else(|| format!("#{}", created.invitee_user_id)),
        "role": req.role,
        "monthly_spend_limit_micro": req.monthly_spend_limit_micro,
        "expires_at": created.expires_at.to_rfc3339(),
        "created_at": created.created_at.to_rfc3339(),
    })))
}

/// GET /api/teams/{id}/invites：owner/admin 查看本团待确认的邀请列表（不暴露未确认用户的 username）。
pub async fn list_team_invites(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Path(team_id): Path<i64>,
) -> Result<Json<Value>, AppError> {
    let actor = require_session(&state, &headers).await?;
    let actor_role = store::member_role(&state.pg, team_id, actor).await?;
    if !can_manage(actor_role.as_deref()) {
        return Err(AppError::new(
            StatusCode::FORBIDDEN,
            okapi_api::codes::PERMISSION_DENIED,
        ));
    }
    let rows = store::list_team_invites(&state.pg, team_id).await?;
    let data: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            json!({
                "invite_id": r.id,
                "invitee_hint": r.invitee_email_hint.unwrap_or_else(|| format!("#{}", r.invitee_user_id)),
                "role": r.role,
                "monthly_spend_limit_micro": r.monthly_spend_limit_micro,
                "expires_at": r.expires_at.to_rfc3339(),
                "created_at": r.created_at.to_rfc3339(),
            })
        })
        .collect();
    Ok(Json(json!({ "data": data })))
}

/// DELETE /api/teams/{id}/invites/{invite_id}：owner/admin 撤回待确认邀请。
pub async fn revoke_invite(
    State(state): State<CoreState>,
    conn: super::auth_web::MaybeConnectInfo,
    headers: HeaderMap,
    Path((team_id, invite_id)): Path<(i64, i64)>,
) -> Result<Json<Value>, AppError> {
    super::auth_web::critical_rate_guard(&state, &headers, conn.0.as_ref(), "teams", 30).await?;
    let actor = require_session(&state, &headers).await?;
    let actor_role = store::member_role(&state.pg, team_id, actor).await?;
    if !can_manage(actor_role.as_deref()) {
        return Err(AppError::new(
            StatusCode::FORBIDDEN,
            okapi_api::codes::PERMISSION_DENIED,
        ));
    }
    let actor_is_owner = actor_role.as_deref() == Some("owner");
    match store::revoke_invite(&state.pg, team_id, invite_id, actor_is_owner).await? {
        RevokeInviteOutcome::Revoked => {}
        RevokeInviteOutcome::ProtectedAdmin => {
            return Err(
                AppError::new(StatusCode::FORBIDDEN, okapi_api::codes::PERMISSION_DENIED)
                    .with_param("team_role"),
            );
        }
        RevokeInviteOutcome::NotFound => {
            return Err(
                AppError::new(StatusCode::NOT_FOUND, okapi_api::codes::NOT_FOUND)
                    .with_param("invite"),
            );
        }
    }
    super::audit::record_event(
        &state,
        &format!("user:{actor}"),
        "team.invite_revoke",
        &format!("{team_id}:{invite_id}"),
        json!({ "team_id": team_id, "invite_id": invite_id }),
        None,
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}

/// GET /api/me/team-invites：当前用户收到的待确认团队邀请。
pub async fn list_my_invites(
    State(state): State<CoreState>,
    headers: HeaderMap,
) -> Result<Json<Value>, AppError> {
    let me = require_session(&state, &headers).await?;
    let rows = store::list_user_invites(&state.pg, me).await?;
    let data: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            json!({
                "invite_id": r.id,
                "team_id": r.team_user_id,
                "team_name": display_name(&r.team_username),
                "inviter_username": r.inviter_username,
                "role": r.role,
                "monthly_spend_limit_micro": r.monthly_spend_limit_micro,
                "expires_at": r.expires_at.to_rfc3339(),
                "created_at": r.created_at.to_rfc3339(),
            })
        })
        .collect();
    Ok(Json(json!({ "data": data })))
}

/// POST /api/me/team-invites/{invite_id}/accept：被邀请人接受邀请并正式入团。
pub async fn accept_invite(
    State(state): State<CoreState>,
    conn: super::auth_web::MaybeConnectInfo,
    headers: HeaderMap,
    Path(invite_id): Path<i64>,
) -> Result<Json<Value>, AppError> {
    super::auth_web::critical_rate_guard(&state, &headers, conn.0.as_ref(), "teams", 30).await?;
    let me = require_session(&state, &headers).await?;
    let (team_id, role) = match store::accept_invite(&state.pg, invite_id, me).await? {
        AcceptInviteOutcome::Accepted { team_id, role } => (team_id, role),
        AcceptInviteOutcome::NotFound => {
            return Err(
                AppError::new(StatusCode::NOT_FOUND, okapi_api::codes::NOT_FOUND)
                    .with_param("invite"),
            );
        }
        AcceptInviteOutcome::Expired => {
            return Err(AppError::new(StatusCode::CONFLICT, "team_invite_expired"));
        }
    };
    crate::console_auth::invalidate_team_member_auth(&state, team_id, me).await;
    super::audit::record_event(
        &state,
        &format!("user:{me}"),
        "team.invite_accept",
        &format!("{team_id}:{invite_id}"),
        json!({ "team_id": team_id, "invite_id": invite_id, "role": role }),
        None,
    )
    .await;
    Ok(Json(json!({
        "ok": true,
        "team_id": team_id,
        "role": role,
    })))
}

/// POST /api/me/team-invites/{invite_id}/decline：被邀请人拒绝邀请。
pub async fn decline_invite(
    State(state): State<CoreState>,
    conn: super::auth_web::MaybeConnectInfo,
    headers: HeaderMap,
    Path(invite_id): Path<i64>,
) -> Result<Json<Value>, AppError> {
    super::auth_web::critical_rate_guard(&state, &headers, conn.0.as_ref(), "teams", 30).await?;
    let me = require_session(&state, &headers).await?;
    let Some(team_id) = store::decline_invite(&state.pg, invite_id, me).await? else {
        return Err(
            AppError::new(StatusCode::NOT_FOUND, okapi_api::codes::NOT_FOUND).with_param("invite"),
        );
    };
    super::audit::record_event(
        &state,
        &format!("user:{me}"),
        "team.invite_decline",
        &format!("{team_id}:{invite_id}"),
        json!({ "team_id": team_id, "invite_id": invite_id }),
        None,
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}

// ---- 成员自助发团 key ----

#[derive(Deserialize)]
pub struct TeamKeyReq {
    #[serde(default)]
    pub name: Option<String>,
}

/// POST /api/teams/{id}/keys：任意成员给自己发团 key（扣团钱包，明文一次）。
pub async fn create_team_key(
    State(state): State<CoreState>,
    conn: super::auth_web::MaybeConnectInfo,
    headers: HeaderMap,
    Path(team_id): Path<i64>,
    ExtractJson(req): ExtractJson<TeamKeyReq>,
) -> Result<Response, AppError> {
    super::auth_web::critical_rate_guard(&state, &headers, conn.0.as_ref(), "teams", 30).await?;
    let member = require_session(&state, &headers).await?;
    if store::member_role(&state.pg, team_id, member)
        .await?
        .is_none()
    {
        return Err(AppError::new(
            StatusCode::FORBIDDEN,
            okapi_api::codes::PERMISSION_DENIED,
        ));
    }
    let token = format!(
        "sk-okapi-{}",
        rand::rng()
            .sample_iter(&Alphanumeric)
            .take(43)
            .map(char::from)
            .collect::<String>()
    );
    let key_hash = hex::encode(Sha256::digest(token.as_bytes()));
    let name = match req.name.as_deref() {
        Some(name) => super::identifiers::ensure_optional_text("name", name, 128)?,
        None => "team",
    };
    let key_prefix: String = token.chars().take(16).collect();
    let key_id = store::create_team_key(
        &state.pg,
        &NewTeamKey {
            team_id,
            member_user_id: member,
            key_hash: &key_hash,
            key_prefix: &key_prefix,
            name,
        },
    )
    .await?;
    super::audit::record_event(
        &state,
        &format!("user:{member}"),
        "team.create_key",
        &key_id.to_string(),
        json!({
            "team_id": team_id,
            "name": name,
            "key_prefix": key_prefix,
        }),
        None,
    )
    .await;
    let mut response = Json(json!({
        "key_id": key_id,
        // 明文仅本次返回
        "api_key": token,
    }))
    .into_response();
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-store, private"),
    );
    response
        .headers_mut()
        .insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    Ok(response)
}

// ---- 成员分账 ----

/// GET /api/teams/{id}/usage：按成员分账（PG used_micro 累计 + 本月 Redis 计数）。
pub async fn team_usage(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Path(team_id): Path<i64>,
) -> Result<Json<Value>, AppError> {
    let actor = require_session(&state, &headers).await?;
    if store::member_role(&state.pg, team_id, actor)
        .await?
        .is_none()
    {
        return Err(AppError::new(
            StatusCode::FORBIDDEN,
            okapi_api::codes::PERMISSION_DENIED,
        ));
    }
    let rows = store::list_team_member_usage(&state.pg, team_id).await?;
    let member_ids: Vec<i64> = rows.iter().map(|r| r.member_user_id).collect();
    let (spends, balance_res) = tokio::join!(
        state.sched.member_spend_get_many(team_id, &member_ids),
        state.ledger.balance(team_id),
    );
    let balance = balance_res?;
    let mut data = Vec::with_capacity(rows.len());
    for (r, month_spend) in rows.into_iter().zip(spends) {
        data.push(json!({
            "member_user_id": r.member_user_id,
            "username": r.username,
            "role": r.role,
            "monthly_spend_limit_micro": r.monthly_spend_limit_micro,
            "total_spend_micro": r.used_micro,
            "month_spend_micro": month_spend,
        }));
    }
    Ok(Json(json!({
        "team_id": team_id,
        "balance_micro": balance.as_micros(),
        "members": data,
    })))
}

#[cfg(test)]
mod tests {
    use super::display_name;

    #[test]
    fn display_name_strips_uniqueness_suffix() {
        assert_eq!(display_name("team:Acme:a1b2c3"), "Acme");
        // 团名含冒号时只剥最后一段后缀
        assert_eq!(display_name("team:a:b:ffffff"), "a:b");
        // 非团格式（防御）原样返回
        assert_eq!(display_name("plain"), "plain");
    }
}
