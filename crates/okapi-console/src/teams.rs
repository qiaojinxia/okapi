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
use okapi_store::teams::{self as store, NewTeamKey, UpsertMemberOutcome};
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
    let mut data = Vec::with_capacity(page.data.len());
    for r in page.data {
        // 团钱包余额走热账本（团数量少，逐个查可接受）
        let balance = state.ledger.balance(r.team_user_id).await?;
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

/// POST /api/teams/{id}/members：owner/admin 加人或调限额（upsert）。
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
    match store::upsert_member(
        &state.pg,
        team_id,
        req.user_id,
        &req.role,
        req.monthly_spend_limit_micro,
        actor_is_owner,
    )
    .await?
    {
        UpsertMemberOutcome::UserNotFound => {
            return Err(
                AppError::new(StatusCode::NOT_FOUND, okapi_api::codes::NOT_FOUND)
                    .with_param("user_id"),
            );
        }
        UpsertMemberOutcome::ProtectedOwner => {
            return Err(
                AppError::new(StatusCode::FORBIDDEN, okapi_api::codes::PERMISSION_DENIED)
                    .with_param("team_owner"),
            );
        }
        UpsertMemberOutcome::ProtectedAdmin => {
            return Err(
                AppError::new(StatusCode::FORBIDDEN, okapi_api::codes::PERMISSION_DENIED)
                    .with_param("team_role"),
            );
        }
        UpsertMemberOutcome::Updated => {}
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
    let mut data = Vec::with_capacity(rows.len());
    for r in rows {
        let month_spend = state
            .sched
            .member_spend_get(team_id, r.member_user_id)
            .await;
        data.push(json!({
            "member_user_id": r.member_user_id,
            "username": r.username,
            "role": r.role,
            "monthly_spend_limit_micro": r.monthly_spend_limit_micro,
            "total_spend_micro": r.used_micro,
            "month_spend_micro": month_spend,
        }));
    }
    let balance = state.ledger.balance(team_id).await?;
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
