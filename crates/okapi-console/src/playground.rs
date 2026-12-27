//! Playground 试用台（IMPLEMENTATION §11.39）：同源流式中继 + 站点聊天预设。
//!
//! 数据面不开 CORS：gateway 与 console 分端口，浏览器直打 `/v1` 在所有单机形态下都是跨域。
//! 中继经 `State<DataPlane>`（`DataPlaneBridge`：单机进程内直调、独立部署走内网 HTTP）转发到
//! 数据面（同一把 key），鉴权 / 限流 / 计费 / 日志与真实 SDK 调用逐字节一致——试用台看到的就是用户会看到的。
//! 中继只做三件事：强制 `stream: true`、请求体上限 1MB、按请求头选用同一用户的另一把令牌。

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::Response;
use okapi_engine::state::DataPlane;
use okapi_kernel::error::AppError;
use okapi_kernel::state::CoreState;
use serde_json::{Value, json};

/// 试用台请求体上限：对话历史 + 系统提示词，1MB 已远超交互式用法。
pub const PLAYGROUND_BODY_LIMIT: usize = 1024 * 1024;

/// 试用台同步生图请求体上限（纯 JSON 提示词与参数）。
pub const PLAYGROUND_IMAGE_GEN_BODY_LIMIT: usize = 1024 * 1024;

/// 试用台同步改图请求体上限（允许内联 base64 或 multipart 参考图，仍低于网关 32MB 上限）。
pub const PLAYGROUND_IMAGE_EDIT_BODY_LIMIT: usize = 16 * 1024 * 1024;

/// 选用令牌的请求头：值为 `api_keys.id`。缺省 = 用登录 key 本身。
pub const SELECTED_KEY_HEADER: &str = "x-okapi-playground-key";

/// POST /api/me/playground/chat：改写 `stream: true`、按需换成选用的令牌后交给数据面处理器。
pub async fn chat(
    State(state): State<CoreState>,
    State(data_plane): State<DataPlane>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if body.len() > PLAYGROUND_BODY_LIMIT {
        return AppError::new(StatusCode::PAYLOAD_TOO_LARGE, okapi_api::codes::BAD_REQUEST)
            .with_param("body_too_large")
            .into_response_with(None);
    }
    let Some((body, value)) = force_stream(&body) else {
        return AppError::bad_request().into_response_with(None);
    };
    let headers = match with_selected_key(&state, headers).await {
        Ok(headers) => headers,
        Err(err) => return err.into_response_with(None),
    };
    let bridge = match data_plane.get() {
        Ok(bridge) => bridge,
        Err(err) => return err.into_response_with(None),
    };
    // Check user-supplied controls against the actual mapped upstream contract,
    // including failover candidates and channel strip/inject rules, before billing.
    if let Some(model) = value.get("model").and_then(Value::as_str) {
        match bridge.playground_parameters(&headers, model).await {
            Ok(profile) => {
                if let Err(param) = profile.validate(&value) {
                    return AppError::new(StatusCode::BAD_REQUEST, okapi_api::codes::BAD_REQUEST)
                        .with_param(param)
                        .into_response_with(None);
                }
            }
            Err(err) => return err.into_response_with(None),
        }
    }
    // This direct call bypasses the gateway router's diagnostic middleware.
    // Initialize after selecting the key so credential redaction uses the actual key.
    let trace = okapi_engine::diagnostics::Trace::new(&headers);
    trace
        .scope(Box::pin(bridge.chat_completions(headers, body)))
        .await
}

/// POST /api/me/playground/images/generations：同源中继同步生图到数据面 `/v1/images/generations`。
pub async fn images_generations(
    State(state): State<CoreState>,
    State(data_plane): State<DataPlane>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    relay_image(
        &state,
        data_plane,
        headers,
        body,
        PLAYGROUND_IMAGE_GEN_BODY_LIMIT,
        false,
    )
    .await
}

/// POST /api/me/playground/images/edits：同源中继同步改图到数据面 `/v1/images/edits`。
pub async fn images_edits(
    State(state): State<CoreState>,
    State(data_plane): State<DataPlane>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    relay_image(
        &state,
        data_plane,
        headers,
        body,
        PLAYGROUND_IMAGE_EDIT_BODY_LIMIT,
        true,
    )
    .await
}

async fn relay_image(
    state: &CoreState,
    data_plane: DataPlane,
    headers: HeaderMap,
    body: Bytes,
    limit: usize,
    edit: bool,
) -> Response {
    if body.len() > limit {
        return AppError::new(StatusCode::PAYLOAD_TOO_LARGE, okapi_api::codes::BAD_REQUEST)
            .with_param("body_too_large")
            .into_response_with(None);
    }
    let is_multipart = edit && is_multipart_content_type(&headers);
    if !is_multipart && let Err(err) = validate_sync_image_json(&body) {
        return err.into_response_with(None);
    }
    let headers = match with_selected_key(state, headers).await {
        Ok(headers) => headers,
        Err(err) => return err.into_response_with(None),
    };
    let bridge = match data_plane.get() {
        Ok(bridge) => bridge,
        Err(err) => return err.into_response_with(None),
    };
    let trace = okapi_engine::diagnostics::Trace::new(&headers);
    if edit {
        trace
            .scope(Box::pin(bridge.images_edits(headers, body)))
            .await
    } else {
        trace
            .scope(Box::pin(bridge.images_generations(headers, body)))
            .await
    }
}

fn is_multipart_content_type(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("multipart/form-data"))
}

/// 试用台图片中继只受理同步 JSON 请求（显式拒绝 `stream: true`），保持 Agent 工具结果确定可解析。
fn validate_sync_image_json(body: &[u8]) -> Result<(), AppError> {
    let value: Value = serde_json::from_slice(body).map_err(|_| AppError::bad_request())?;
    let obj = value.as_object().ok_or_else(AppError::bad_request)?;
    if obj.get("stream") == Some(&Value::Bool(true)) {
        return Err(AppError::bad_request().with_param("stream"));
    }
    if obj
        .get("partial_images")
        .and_then(Value::as_u64)
        .is_some_and(|n| n > 0)
    {
        return Err(AppError::bad_request().with_param("partial_images"));
    }
    Ok(())
}

#[derive(serde::Deserialize)]
pub struct ParameterQuery {
    model: String,
}

/// GET /api/me/playground/parameters?model=...; only safe parameter metadata.
pub async fn parameters(
    State(state): State<CoreState>,
    State(data_plane): State<DataPlane>,
    headers: HeaderMap,
    query: Result<Query<ParameterQuery>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<Value>, AppError> {
    // Authenticate before reporting malformed metadata queries, and keep the common error envelope.
    crate::console_auth::authenticate(&state, &headers).await?;
    let Query(query) = query.map_err(|_| AppError::bad_request().with_param("query"))?;
    if query.model.trim().is_empty() || query.model.len() > 256 {
        return Err(AppError::bad_request());
    }
    let headers = with_selected_key(&state, headers).await?;
    let profile = data_plane
        .get()?
        .playground_parameters(&headers, query.model.trim())
        .await?;
    Ok(Json(json!(profile)))
}

/// 把凭证换成用户在试用台里选的那把令牌，让数据面按它的分组 / 模型白名单 / 限额 / 过期与计费走。
///
/// 明文只在服务端解开、直接放进转交给数据面处理器的 `Authorization`，不回给浏览器；
/// 登录 key 先证明身份，选用的令牌必须与它同属一个用户（别人的 id 一律 404，不泄露存在性）。
/// 没保存加密副本的旧令牌无法解出，回 `key_copy_not_saved`（与"复制完整 Token"同一口径）。
/// 令牌是否启用 / 过期 / 受限，仍由数据面处理器照常判定——试用台看到的就是 SDK 会看到的。
fn check_selected_key_access(
    login: &okapi_store::AuthedKey,
    selected_id: i64,
    owner_session_verified: bool,
) -> Result<(), AppError> {
    if selected_id == login.key_id {
        return Ok(());
    }
    if login.member_user_id.is_some() {
        return Err(AppError::new(
            StatusCode::FORBIDDEN,
            okapi_api::codes::PERMISSION_DENIED,
        ));
    }
    if login.is_restricted() && !owner_session_verified {
        return Err(AppError::new(
            StatusCode::FORBIDDEN,
            "key_limits_session_required",
        ));
    }
    Ok(())
}

async fn with_selected_key(
    state: &CoreState,
    mut headers: HeaderMap,
) -> Result<HeaderMap, AppError> {
    let Some(raw) = headers.remove(SELECTED_KEY_HEADER) else {
        return Ok(headers);
    };
    let id: i64 = raw
        .to_str()
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .filter(|id| *id > 0)
        .ok_or_else(AppError::bad_request)?;
    let login = crate::console_auth::authenticate(state, &headers).await?;
    let owner_session_verified = if id != login.key_id && login.is_restricted() {
        crate::auth_web::require_session(state, &headers).await.ok() == Some(login.user_id)
    } else {
        false
    };
    check_selected_key_access(&login, id, owner_session_verified)?;
    let row = okapi_store::lookups::api_key_secret_row(&state.pg, id, login.user_id)
        .await
        .map_err(okapi_store::StoreError::from)?;
    let okapi_store::lookups::ApiKeySecretRow {
        key_hash: hash,
        key_ciphertext: ciphertext,
        ..
    } = row.ok_or_else(|| AppError::new(StatusCode::NOT_FOUND, "not_found"))?;
    let ciphertext =
        ciphertext.ok_or_else(|| AppError::new(StatusCode::CONFLICT, "key_copy_not_saved"))?;
    let unavailable = || AppError::new(StatusCode::SERVICE_UNAVAILABLE, "key_copy_unavailable");
    let master = state.master_key.as_deref().ok_or_else(unavailable)?;
    let token = okapi_store::api_key_secret::open(master, login.user_id, &hash, &ciphertext)
        .map_err(|_| unavailable())?;
    let bearer = HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| unavailable())?;
    headers.insert(header::AUTHORIZATION, bearer);
    // 数据面还认这两个头；留着会让登录 key 抢在选用的令牌前被鉴权
    headers.remove("x-api-key");
    headers.remove("x-goog-api-key");
    Ok(headers)
}

/// 请求体必须是 JSON 对象；`stream` 置 true（非流式在同源长连接上没有意义，且流式才有首字体验）。
/// 同时返回已解析的 `Value` 供参数合同校验复用，免去二次反序列化至多 1MB 请求体。
fn force_stream(body: &[u8]) -> Option<(Bytes, Value)> {
    let mut value: Value = serde_json::from_slice(body).ok()?;
    let obj = value.as_object_mut()?;
    obj.insert("stream".to_owned(), Value::Bool(true));
    let bytes = serde_json::to_vec(&value).ok().map(Bytes::from)?;
    Some((bytes, value))
}

/// 站点预设一条（白名单字段、类型收口后的形状）。
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct Preset {
    pub name: String,
    pub model: String,
    pub system: String,
    pub temperature: Option<f64>,
    pub max_tokens: Option<u32>,
    pub top_p: Option<f64>,
    pub reasoning_effort: Option<String>,
    pub thinking_budget: Option<u32>,
}

/// `settings.playground_presets` → 白名单收口：缺 name / model 的条目丢弃、文本截断、数值夹到合法区间。
/// settings 写入口是泛型 key/value，不能假设值形状（与 `site_notices` 同一立场）。
#[must_use]
pub fn sanitize_presets(raw: Option<&Value>) -> Vec<Preset> {
    let Some(items) = raw.and_then(Value::as_array) else {
        return Vec::new();
    };
    let text = |v: &Value, key: &str, max: usize| -> String {
        v.get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .chars()
            .take(max)
            .collect()
    };
    items
        .iter()
        .take(50)
        .filter_map(|item| {
            let name = text(item, "name", 64);
            let model = text(item, "model", 128);
            if name.is_empty() || model.is_empty() {
                return None;
            }
            Some(Preset {
                name,
                model,
                system: text(item, "system", 8000),
                temperature: item
                    .get("temperature")
                    .and_then(Value::as_f64)
                    .map(|t| t.clamp(0.0, 2.0)),
                max_tokens: item
                    .get("max_tokens")
                    .and_then(Value::as_u64)
                    .filter(|n| *n > 0)
                    .map(|n| u32::try_from(n.min(1_000_000)).unwrap_or(u32::MAX)),
                top_p: item
                    .get("top_p")
                    .and_then(Value::as_f64)
                    .map(|p| p.clamp(0.0, 1.0)),
                reasoning_effort: item
                    .get("reasoning_effort")
                    .and_then(Value::as_str)
                    .filter(|e| {
                        matches!(
                            *e,
                            "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
                        )
                    })
                    .map(str::to_owned),
                thinking_budget: item
                    .get("thinking_budget")
                    .and_then(Value::as_u64)
                    .filter(|n| *n > 0 && *n <= 1_048_576)
                    .and_then(|n| u32::try_from(n).ok()),
            })
        })
        .collect()
}

/// GET /api/playground/presets：公开只读（登录前的试用台占位页也要能列出）。
pub async fn presets(State(state): State<CoreState>) -> Result<Json<Value>, AppError> {
    let raw = state.setting_cached("playground_presets").await;
    Ok(Json(
        json!({ "data": sanitize_presets(raw.as_ref().as_ref()) }),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn force_stream_rewrites_and_rejects_non_objects() {
        let (out, parsed) = force_stream(br#"{"model":"m","stream":false,"messages":[]}"#).unwrap();
        let v: Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(v, parsed);
        assert_eq!(v["stream"], true);
        assert_eq!(v["model"], "m");
        assert!(force_stream(b"[1,2]").is_none());
        assert!(force_stream(b"not json").is_none());
    }

    #[test]
    fn validate_sync_image_json_rejects_streaming_and_non_objects() {
        assert!(
            validate_sync_image_json(br#"{"model":"gpt-image-1","prompt":"a cat","n":1}"#).is_ok()
        );
        assert!(
            validate_sync_image_json(br#"{"model":"gpt-image-1","prompt":"a cat","stream":false}"#)
                .is_ok()
        );
        let stream_err =
            validate_sync_image_json(br#"{"model":"gpt-image-1","prompt":"a cat","stream":true}"#)
                .unwrap_err();
        assert_eq!(stream_err.status, StatusCode::BAD_REQUEST);
        assert_eq!(stream_err.param.as_deref(), Some("stream"));

        let partial_err = validate_sync_image_json(
            br#"{"model":"gpt-image-1","prompt":"a cat","partial_images":1}"#,
        )
        .unwrap_err();
        assert_eq!(partial_err.status, StatusCode::BAD_REQUEST);
        assert_eq!(partial_err.param.as_deref(), Some("partial_images"));

        assert!(validate_sync_image_json(b"[1,2]").is_err());
        assert!(validate_sync_image_json(b"not json").is_err());
    }

    #[test]
    fn presets_are_whitelisted_and_clamped() {
        let raw = json!([
            {"name": " Writer ", "model": "gpt-4o", "system": "be brief", "temperature": 5,
             "max_tokens": 0, "top_p": -1, "secret": "x"},
            {"name": "", "model": "gpt-4o"},
            {"name": "no-model"},
            {"name": "Plain", "model": "claude", "temperature": "hot", "max_tokens": 512}
        ]);
        let out = sanitize_presets(Some(&raw));
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].name, "Writer");
        assert_eq!(out[0].temperature, Some(2.0));
        assert_eq!(out[0].max_tokens, None, "0 视为未设置");
        assert_eq!(out[0].top_p, Some(0.0));
        assert_eq!(out[1].temperature, None, "非数值丢弃");
        assert_eq!(out[1].max_tokens, Some(512));
        assert!(
            serde_json::to_value(&out[0])
                .unwrap()
                .get("secret")
                .is_none()
        );
        assert!(
            sanitize_presets(Some(&json!({"not": "array"}))).is_empty(),
            "sanitize_presets(Some(&json!({{\"not\": \"array\"}}))) should be empty"
        );
        assert!(
            sanitize_presets(None).is_empty(),
            "sanitize_presets(None) should be empty"
        );
    }

    fn sample_key(
        key_id: i64,
        quota_limited: bool,
        member_user_id: Option<i64>,
    ) -> okapi_store::AuthedKey {
        okapi_store::AuthedKey {
            key_id,
            user_id: 10,
            key_status: 1,
            quota_limited,
            user_status: 1,
            role: 1,
            permissions: None,
            pools: vec!["default".into()],
            group_code: "default".into(),
            group_rpm_limit: None,
            group_rph_limit: None,
            multiplier_scaled: 1_000_000,
            rpm_limit: None,
            tpm_limit: None,
            rpd_limit: None,
            daily_token_limit: None,
            daily_quota_micro: None,
            monthly_quota_micro: None,
            max_concurrency: None,
            model_allowlist: None,
            ip_allowlist: None,
            scopes: None,
            expires_at: None,
            member_user_id,
            member_monthly_limit_micro: None,
            session_hash: None,
            has_group_override: false,
            has_pool_override: false,
        }
    }

    #[test]
    fn selected_key_blocks_restricted_and_delegated_escalation() {
        let unrestricted = sample_key(1, false, None);
        assert!(check_selected_key_access(&unrestricted, 2, false).is_ok());

        let cookie_session = sample_key(0, false, None);
        assert!(check_selected_key_access(&cookie_session, 2, false).is_ok());

        let restricted = sample_key(1, true, None);
        assert!(check_selected_key_access(&restricted, 1, false).is_ok());
        let err = check_selected_key_access(&restricted, 2, false).unwrap_err();
        assert_eq!(err.status, StatusCode::FORBIDDEN);
        assert_eq!(err.code, "key_limits_session_required");
        assert!(check_selected_key_access(&restricted, 2, true).is_ok());

        let delegated = sample_key(3, false, Some(99));
        assert!(check_selected_key_access(&delegated, 3, false).is_ok());
        let err = check_selected_key_access(&delegated, 2, true).unwrap_err();
        assert_eq!(err.status, StatusCode::FORBIDDEN);
        assert_eq!(err.code, okapi_api::codes::PERMISSION_DENIED);
    }
}
