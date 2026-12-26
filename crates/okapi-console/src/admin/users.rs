//! 用户列表、用户总览与用量、消费排行。
use super::super::query::{PageQuery, Query};
use super::{audit, guard};
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use okapi_api::{codes, permissions};
use okapi_kernel::error::AppError;
use okapi_kernel::extract::Json as ExtractJson;
use okapi_kernel::extract::Path;
use okapi_kernel::state::CoreState;
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
pub struct LeaderboardQuery {
    #[serde(default)]
    pub cached: bool,
    #[serde(default)]
    pub days: Option<u32>,
    #[serde(default)]
    pub limit: Option<u32>,
}

/// GET /admin/leaderboard：用户消费排行（#1790-11，CH mv_user_day 聚合 + PG 补用户名）。
pub async fn leaderboard(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Query(q): Query<LeaderboardQuery>,
) -> Result<Json<Value>, AppError> {
    let _ = guard(&state, &headers, permissions::BILLING_READ).await?;
    if state.ch.is_none() {
        return Err(AppError::new(
            StatusCode::NOT_IMPLEMENTED,
            codes::STATS_DISABLED,
        ));
    }
    let days = q.days.unwrap_or(7).clamp(1, 90);
    let limit = q.limit.unwrap_or(20).clamp(1, 100);
    let cached = crate::stats_cache::prefer_cached(&headers, q.cached);
    let sql = format!(
        "SELECT user_id, countMerge(requests) AS requests, \
                sumMerge(tokens) AS tokens, sumMerge(amount) AS amount_micro \
         FROM mv_user_day WHERE day > today() - {days} \
         GROUP BY user_id ORDER BY amount_micro DESC LIMIT {limit}"
    );
    let rows = crate::stats_cache::query(&state, &sql, &[], cached).await?;
    let rows = std::sync::Arc::unwrap_or_clone(rows);

    // 用户名补齐（PG 点查；榜单 ≤100 行）
    let ids: Vec<i64> = rows
        .iter()
        .filter_map(|r| {
            r.get("user_id")
                .and_then(|v| v.as_str().map_or_else(|| v.as_i64(), |s| s.parse().ok()))
        })
        .collect();
    let name_of = okapi_store::audit_logs::resolve_usernames(&state.pg, &ids).await?;

    let data: Vec<Value> = rows
        .into_iter()
        .map(|mut r| {
            let uid = r
                .get("user_id")
                .and_then(|v| v.as_str().map_or_else(|| v.as_i64(), |s| s.parse().ok()))
                .unwrap_or(0);
            if let Some(obj) = r.as_object_mut() {
                obj.insert(
                    "username".into(),
                    json!(name_of.get(&uid).cloned().unwrap_or_default()),
                );
            }
            r
        })
        .collect();
    Ok(Json(json!({ "days": days, "data": data })))
}

// ---- 代客查看（#1790-2，强审计）----

/// GET /admin/users：用户列表（此前只能按 ID 操作，没有列表入口）。`?q=` 匹配用户名 / 邮箱，
/// `limit/offset` 与令牌 / 兑换码同一套 `PageQuery`（大表：不传 limit 缺省 `DEFAULT_LIMIT`）。
/// 只读点 `user.read` 即可（与 /admin/keys 列表一致，§11.6 读写分离）：此前守的是
/// `user.manage`，只读运营角色在侧栏看得见"用户"却点进去 403——文档、导航与后端三处
/// 里后端是那个错的。管理动作（manage/credit/role/groups）仍要 `user.manage`。
pub async fn list_users(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Query(q): Query<PageQuery>,
) -> Result<Json<Value>, AppError> {
    guard(&state, &headers, permissions::USER_READ).await?;
    let page = okapi_store::admin_users::list_users(&state.pg, q.keyword(), q.slice()).await?;

    let data: Vec<Value> = page
        .data
        .into_iter()
        .map(|r| {
            json!({
                "id": r.id,
                "username": r.username,
                "email": r.email,
                "role": r.role,
                "status": r.status,
                "balance_micro": r.balance_micro,
                "admin_role_id": r.admin_role_id,
                "admin_role_ids": r.admin_role_ids,
                "price_multiplier": r.price_multiplier,
                "created_at": r.created_at.to_rfc3339(),
            })
        })
        .collect();
    Ok(Json(json!({ "total": page.total, "data": data })))
}

pub async fn user_overview(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Path(user_id): Path<i64>,
) -> Result<Json<Value>, AppError> {
    let actor = guard(&state, &headers, permissions::USER_ASSIST).await?;
    let Some(overview) = okapi_store::admin_users::load_user_overview(&state.pg, user_id).await?
    else {
        return Err(AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND));
    };
    let hot_balance = state.ledger.balance(user_id).await?;

    // 代客操作必须留痕（谁看了谁）
    audit(
        &state,
        &actor,
        "user.assist.view",
        &user_id.to_string(),
        json!({}),
    )
    .await;

    let user = overview.user;
    Ok(Json(json!({
        "user": {
            "id": user.id, "username": user.username, "role": user.role,
            "status": user.status, "balance_micro": user.balance_micro,
            "hot_balance_micro": hot_balance.as_micros(),
            "admin_role_id": user.admin_role_id,
            "admin_role_ids": user.admin_role_ids,
            "price_multiplier": user.price_multiplier,
        },
        "groups": overview.groups.iter().map(|g| json!({"code": g.group_code, "priority": g.priority})).collect::<Vec<_>>(),
        "keys": overview.keys.iter().map(|k| json!({
            "id": k.id, "name": k.name, "key_prefix": k.key_prefix,
            "status": k.status, "used_micro": k.used_micro,
        })).collect::<Vec<_>>(),
    })))
}

#[derive(Deserialize)]
pub struct UserUsageQuery {
    #[serde(default)]
    pub cached: bool,
    #[serde(default)]
    pub days: Option<u32>,
}

/// GET /admin/users/{id}/usage：代客视角的用量与余额变动史（老 ok-api 用户详情
/// UsageOverviewTab / UsageTrendChart 的吸收）。
///
/// 管理员调余额、处理"为什么扣这么多"之前要先看两件事：他平时花多少（按日/按模型，
/// CH mv_key_model_day 用户前缀）与上次动过什么账（PG billing_events，含 actor——
/// 这是管理面，谁调的账要看得见，与门户端点隐去管理员 id 相反）。
/// CH 未启用时用量部分为空数组而非整体 501：余额变动史不依赖 CH，不该被连坐。
pub async fn user_usage(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Path(user_id): Path<i64>,
    Query(q): Query<UserUsageQuery>,
) -> Result<Json<Value>, AppError> {
    let actor = guard(&state, &headers, permissions::USER_ASSIST).await?;
    let days = q.days.unwrap_or(7).clamp(1, 90);
    let cached = crate::stats_cache::prefer_cached(&headers, q.cached);

    let mut daily: Vec<Value> = Vec::new();
    let mut by_model: Vec<Value> = Vec::new();
    if state.ch.is_some() {
        let sql = format!(
            "SELECT day, model, countMerge(requests) AS reqs, sumMerge(amount) AS spend, \
                    sumMerge(prompt_tokens) + sumMerge(completion_tokens) AS toks \
             FROM mv_key_model_day WHERE user_id = {user_id} AND day > today() - {days} \
             GROUP BY day, model ORDER BY day"
        );
        let rows = crate::stats_cache::query(&state, &sql, &[], cached).await?;
        // BTreeMap：按日键有序输出，前端直接画不用再排
        let mut per_day: std::collections::BTreeMap<String, (i64, i64)> =
            std::collections::BTreeMap::new();
        let mut per_model: std::collections::HashMap<String, (i64, i64, i64)> =
            std::collections::HashMap::new();
        for r in rows.iter() {
            let day = r.get("day").and_then(Value::as_str).unwrap_or_default();
            let model = r.get("model").and_then(Value::as_str).unwrap_or_default();
            let (reqs, spend, toks) = (
                crate::ch_access::ch_i64(r, "reqs"),
                crate::ch_access::ch_i64(r, "spend"),
                crate::ch_access::ch_i64(r, "toks"),
            );
            let d = per_day.entry(day.to_owned()).or_default();
            d.0 += reqs;
            d.1 += spend;
            let m = per_model.entry(model.to_owned()).or_default();
            m.0 += reqs;
            m.1 += spend;
            m.2 += toks;
        }
        daily = per_day
            .into_iter()
            .map(|(day, (reqs, spend))| json!({ "day": day, "requests": reqs, "amount_micro": spend }))
            .collect();
        let mut models: Vec<(String, (i64, i64, i64))> = per_model.into_iter().collect();
        models.sort_by_key(|m| std::cmp::Reverse(m.1.1));
        by_model = models
            .into_iter()
            .take(10)
            .map(|(model, (reqs, spend, toks))| {
                json!({ "model": model, "requests": reqs, "amount_micro": spend, "tokens": toks })
            })
            .collect();
    }

    let events =
        okapi_store::admin_users::list_recent_ledger_events(&state.pg, user_id, 10).await?;
    let ledger: Vec<Value> = events
        .into_iter()
        .map(|e| {
            json!({
                "event_id": e.event_id,
                "event_type": e.event_type,
                "delta_micro": e.delta_micro,
                "balance_after_micro": e.balance_after_micro,
                "actor": e.actor,
                "tags": e.payload.as_ref().and_then(|p| p.get("tags")).cloned().unwrap_or(Value::Array(vec![])),
                "reason": e.payload.as_ref().and_then(|p| p.get("reason")).cloned(),
                "created_at": e.created_at.to_rfc3339(),
            })
        })
        .collect();

    audit(
        &state,
        &actor,
        "user.assist.usage",
        &user_id.to_string(),
        json!({ "days": days }),
    )
    .await;

    Ok(Json(json!({
        "days": days,
        "stats_available": state.ch.is_some(),
        "daily": daily,
        "by_model": by_model,
        "ledger": ledger,
    })))
}

#[derive(Deserialize)]
pub struct CreateUserReq {
    pub username: String,
    pub email: String,
    pub password: String,
    /// 可选内置角色（默认 1=普通用户；10=管理员仅允许 super_admin 创建；不允许直建 100）。
    #[serde(default)]
    pub role: Option<i16>,
}

/// POST /admin/users：管理员手动创建带账号密码的用户。
pub async fn create_user(
    State(state): State<CoreState>,
    headers: HeaderMap,
    ExtractJson(req): ExtractJson<CreateUserReq>,
) -> Result<Json<Value>, AppError> {
    let actor = guard(&state, &headers, permissions::USER_MANAGE).await?;
    let email = req.email.trim().to_lowercase();
    if !crate::identifiers::valid_email(&email) {
        return Err(AppError::bad_request().with_param("email"));
    }
    if req.password.len() < 8 {
        return Err(AppError::bad_request().with_param("password"));
    }
    let username = crate::identifiers::normalize_username(&req.username)?;
    let role = req.role.unwrap_or(1);
    if !matches!(role, 1 | 10) {
        return Err(AppError::bad_request().with_param("role"));
    }
    if role >= actor.role {
        return Err(
            AppError::new(StatusCode::FORBIDDEN, codes::PERMISSION_DENIED)
                .with_param("super_admin_required"),
        );
    }

    let id = match okapi_store::identity::admin_create_user(
        &state.pg,
        &email,
        &username,
        &req.password,
        role,
    )
    .await?
    {
        okapi_store::identity::AdminCreateUserOutcome::Created(id) => id,
        okapi_store::identity::AdminCreateUserOutcome::EmailTaken => {
            return Err(AppError::new(StatusCode::CONFLICT, "email_taken"));
        }
        okapi_store::identity::AdminCreateUserOutcome::UsernameTaken => {
            return Err(AppError::new(
                StatusCode::CONFLICT,
                "profile_username_taken",
            ));
        }
    };

    audit(
        &state,
        &actor,
        "admin.user_create",
        &id.to_string(),
        json!({ "username": username, "email": email, "role": role }),
    )
    .await;

    Ok(Json(json!({
        "id": id,
        "username": username,
        "email": email,
        "role": role,
    })))
}

#[derive(Deserialize)]
pub struct ResetUserPasswordReq {
    pub password: String,
}

/// POST /admin/users/{id}/password：管理员重置低权限用户密码并强制踢掉其全部会话。
pub async fn reset_user_password(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Path(user_id): Path<i64>,
    ExtractJson(req): ExtractJson<ResetUserPasswordReq>,
) -> Result<Json<Value>, AppError> {
    let actor = guard(&state, &headers, permissions::USER_MANAGE).await?;
    if req.password.len() < 8 {
        return Err(AppError::bad_request().with_param("password"));
    }
    if user_id == actor.actor_user_id() {
        return Err(AppError::bad_request().with_param("self_target"));
    }
    let target_role = okapi_store::lookups::active_user_role(&state.pg, user_id)
        .await
        .map_err(okapi_store::StoreError::from)?
        .ok_or_else(|| AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND))?;
    crate::user_management::check_target_role(actor.role, target_role)?;

    match okapi_store::identity::admin_reset_password(&state.pg, user_id, actor.role, &req.password)
        .await?
    {
        okapi_store::identity::AdminResetPasswordOutcome::Updated => {}
        okapi_store::identity::AdminResetPasswordOutcome::NotFound => {
            return Err(AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND));
        }
        okapi_store::identity::AdminResetPasswordOutcome::ProtectedRole => {
            return Err(AppError::new(
                StatusCode::FORBIDDEN,
                codes::PERMISSION_DENIED,
            ));
        }
        okapi_store::identity::AdminResetPasswordOutcome::NoEmail => {
            return Err(AppError::new(StatusCode::CONFLICT, "user_email_required"));
        }
    }

    let revoked_session_keys =
        match okapi_store::admin::soft_delete_user_session_keys(&state.pg, user_id, None).await {
            Ok(hashes) => {
                let count = hashes.len();
                state.sched.auth_del_many(&hashes).await;
                count
            }
            Err(error) => {
                tracing::error!(user_id, %error, "管理员重置密码后作废会话绑定 key 失败");
                0
            }
        };
    // 先清理既有会话与密钥的鉴权缓存，再销毁 Redis 会话索引，确保 auth:key:sess:* 同步清空。
    crate::console_auth::invalidate_user_auth(&state, user_id).await;
    state.sched.web_session_revoke_user(user_id).await;

    audit(
        &state,
        &actor,
        "admin.user_password_reset",
        &user_id.to_string(),
        json!({
            "sessions_revoked": true,
            "revoked_session_keys": revoked_session_keys,
        }),
    )
    .await;

    Ok(Json(json!({ "ok": true })))
}
