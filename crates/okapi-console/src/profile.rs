//! Session-owned profile editing. API keys cannot change their owner's identity.
use crate::console_auth::authenticate;
use axum::{Json, extract::State, http::HeaderMap};
use okapi_kernel::error::AppError;
use okapi_kernel::extract::Json as ExtractJson;
use okapi_kernel::state::CoreState;
use serde::Deserialize;
use serde_json::{Value, json};

async fn owner(state: &CoreState, headers: &HeaderMap) -> Result<i64, AppError> {
    let key = authenticate(state, headers).await?;
    // 纯 Cookie 会话（key_id == 0）已通过 `authenticate_session` 验证活跃会话与用户状态，免二次往返。
    if key.key_id == 0 {
        return Ok(key.actor_user_id());
    }
    let user_id = super::auth_web::require_session(state, headers).await?;
    if user_id != key.actor_user_id() {
        return Err(AppError::unauthorized(okapi_api::codes::INVALID_API_KEY));
    }
    Ok(user_id)
}

pub async fn get(
    State(state): State<CoreState>,
    headers: HeaderMap,
) -> Result<Json<Value>, AppError> {
    let user_id = owner(&state, &headers).await?;
    let row = okapi_store::identity::get_user_profile(&state.pg, user_id)
        .await?
        .ok_or_else(|| AppError::unauthorized(okapi_api::codes::INVALID_API_KEY))?;
    Ok(Json(json!(row)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UpdateProfile {
    username: String,
    language: String,
}

pub async fn update(
    State(state): State<CoreState>,
    headers: HeaderMap,
    ExtractJson(req): ExtractJson<UpdateProfile>,
) -> Result<Json<Value>, AppError> {
    let user_id = owner(&state, &headers).await?;
    // 与注册同一套规则：NFC 后入库，长度按字符、禁控制与不可见字符（identifiers.rs）
    let username = super::identifiers::normalize_username(&req.username)?;
    if !matches!(req.language.as_str(), "auto" | "zh-CN" | "en") {
        return Err(AppError::bad_request().with_param("language"));
    }
    let row =
        okapi_store::identity::update_user_profile(&state.pg, user_id, &username, &req.language)
            .await?
            .ok_or_else(|| AppError::unauthorized(okapi_api::codes::INVALID_API_KEY))?;
    super::audit::record_event(
        &state,
        &format!("user:{user_id}"),
        "user.profile_update",
        &user_id.to_string(),
        json!({"username": username,"language": req.language}),
        None,
    )
    .await;
    Ok(Json(json!(row)))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cannot_supply_another_user_or_privileged_fields() {
        assert!(
            serde_json::from_value::<UpdateProfile>(
                json!({"username":"alice","language":"en","user_id":2})
            )
            .is_err()
        );
        assert!(
            serde_json::from_value::<UpdateProfile>(
                json!({"username":"alice","language":"en","role":100})
            )
            .is_err()
        );
    }
}
