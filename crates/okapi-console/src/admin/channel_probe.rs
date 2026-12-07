//! 渠道测活与上游模型发现（保存前的草稿渠道也能拉模型）。
use super::{audit, ensure_channel_owner, guard_scoped, validate_channel_settings};
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use okapi_api::permissions;
use okapi_engine::channel_probe::{ChannelProbeInput, DiscoverInput};
use okapi_engine::state::AppState;
use okapi_kernel::error::AppError;
use okapi_kernel::extract::Json as ExtractJson;
use okapi_kernel::extract::Path;
use serde::Deserialize;
use serde_json::{Value, json};

/// 渠道测活：按渠道协议发轻量探测（models 列表/根路径），返回可达性与延迟。
/// 语义：2xx = ok；401/403 = 可达但凭证问题（http_status 供管理员判断）；
/// 网络失败 = 不可达。own 范围管理员只能测自己名下渠道。
#[derive(Deserialize, Default)]
pub struct TestChannelReq {
    /// 给了就真发一次 1 token 的最小补全验这个模型；不给只验凭证与连通性。
    #[serde(default)]
    pub model: Option<String>,
}

pub async fn test_channel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(channel_id): Path<i64>,
    // Option<Json>：老调用方不带 body（也就没有 content-type），必须仍然能测
    body: Option<Json<TestChannelReq>>,
) -> Result<Json<Value>, AppError> {
    let (actor, scope) = guard_scoped(&state, &headers, permissions::CHANNEL_WRITE).await?;
    ensure_channel_owner(&state, channel_id, &actor, scope).await?;
    let req = body.map(|Json(b)| b).unwrap_or_default();
    let model = req
        .model
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty());
    let result = probe_channel(&state, channel_id, model).await?;
    audit(
        &state,
        &actor,
        "channel.test",
        &channel_id.to_string(),
        result.clone(),
    )
    .await;
    Ok(Json(result))
}

/// 渠道探测核心（REST 与 MCP channel_test 共用）。
///
/// `model = None`：只打 `/models`，验的是「凭证认不认、网络通不通」。
/// `model = Some(m)`：真发一次 1 token 的最小补全，验的是「**这个模型**调得通吗」。
///
/// 为什么要分两种：聚合型上游的凭证是全站有效的，但模型按套餐授权——只探 `/models`
/// 会对一个实际返回 403 的模型报 `ok: true`，把运维直接引到错误结论上（实测复现过）。
/// 模型探测会在上游真实产生一次调用（`max_tokens=1`），是管理员显式动作，不计站内账。
pub(crate) async fn probe_channel(
    state: &AppState,
    channel_id: i64,
    model: Option<&str>,
) -> Result<Value, AppError> {
    // 先取启用的 key：停用 / 失效的 key 测出来的 401 会把运维引到「渠道坏了」，其实别的 key 好好的
    let row = sqlx::query!(
        r#"
        SELECT c.provider, c.api_base, c.model_mapping, c.settings,
               NULLIF(c.settings ->> 'api_version', '') AS api_version,
               ck.id AS channel_key_id, ck.credential_ciphertext
        FROM channels c
        JOIN channel_keys ck ON ck.channel_id = c.id
        WHERE c.id = $1 AND c.deleted_at IS NULL
        ORDER BY (ck.status = 1) DESC, ck.id
        LIMIT 1
        "#,
        channel_id
    )
    .fetch_optional(&state.pg)
    .await
    .map_err(okapi_store::StoreError::from)?
    .ok_or_else(|| {
        AppError::new(
            StatusCode::NOT_FOUND,
            okapi_api::codes::NO_AVAILABLE_CHANNEL,
        )
    })?;
    let credential =
        okapi_store::credential::open(state.master_key.as_deref(), &row.credential_ciphertext)?;
    let base = row.api_base.unwrap_or_default();
    let base = base.trim_end_matches('/');
    // 探的是网关真正会发出去的名字：过一遍 model_mapping（azure 下映射值就是部署名，
    // 不映射直接打规范名必 404，其它协议映射改名的场景同理）
    let upstream_model = model.map(|m| {
        row.model_mapping
            .get(m)
            .and_then(Value::as_str)
            .unwrap_or(m)
            .to_owned()
    });
    let proxy_url = super::super::egress::key_proxy(state, row.channel_key_id).await?;
    let result = okapi_engine::channel_probe::probe_channel(
        state,
        ChannelProbeInput {
            provider: &row.provider,
            api_base: base,
            api_version: row.api_version.as_deref(),
            settings: &row.settings,
            credential: &credential,
            channel_key_id: row.channel_key_id,
            requested_model: model,
            upstream_model: upstream_model.as_deref(),
            proxy_url,
        },
    )
    .await?;
    // 留痕供列表页"最近测试"列回填（new-api 的 response_time/test_time 语义）
    state.sched.channel_test_record(channel_id, &result).await;
    Ok(result)
}

/// 渠道上游模型发现（§11.3，new-api #6184 吸收）：拉上游 /models 返回 id 列表，
/// 由管理员确认后经既有渠道更新通道写入（不自动改配置）。
pub async fn fetch_channel_models(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(channel_id): Path<i64>,
) -> Result<Json<Value>, AppError> {
    let (actor, scope) = guard_scoped(&state, &headers, permissions::CHANNEL_WRITE).await?;
    ensure_channel_owner(&state, channel_id, &actor, scope).await?;
    let row = sqlx::query!(
        r#"
        SELECT c.provider, c.api_base, c.settings, ck.id AS channel_key_id,
               ck.credential_ciphertext
        FROM channels c
        JOIN channel_keys ck ON ck.channel_id = c.id
        WHERE c.id = $1 AND c.deleted_at IS NULL
        ORDER BY (ck.status = 1) DESC, ck.id
        LIMIT 1
        "#,
        channel_id
    )
    .fetch_optional(&state.pg)
    .await
    .map_err(okapi_store::StoreError::from)?
    .ok_or_else(|| {
        AppError::new(
            StatusCode::NOT_FOUND,
            okapi_api::codes::NO_AVAILABLE_CHANNEL,
        )
    })?;
    let credential =
        okapi_store::credential::open(state.master_key.as_deref(), &row.credential_ciphertext)?;
    let base = row.api_base.unwrap_or_default();
    let proxy_url = super::super::egress::key_proxy(&state, row.channel_key_id).await?;
    let models = okapi_engine::channel_probe::discover_models(
        &state,
        DiscoverInput {
            provider: &row.provider,
            api_base: base.trim_end_matches('/'),
            settings: &row.settings,
            credential: &credential,
            channel_key_id: row.channel_key_id,
            proxy_url,
        },
    )
    .await?;
    Ok(Json(json!({ "channel_id": channel_id, "models": models })))
}

#[derive(Deserialize)]
pub struct DraftModelsReq {
    pub provider: String,
    #[serde(default)]
    pub api_base: Option<String>,
    pub credential: String,
    #[serde(default)]
    pub settings: Option<Value>,
    #[serde(default)]
    pub egress: Option<okapi_store::egress::Binding>,
}

/// 新建渠道时的上游模型发现：渠道还没落库，用表单里刚填的地址 / 凭证 / 设置 / 出口。
/// 校验与建渠道同一套（地址过 SSRF 闸、设置合法、出口对操作者可见）；凭证只用于这一次请求，
/// 不落库。订阅账号（OAuth）的凭证是登录流程换出来的令牌，没有可拿来试的草稿凭证，要先建渠道。
pub async fn fetch_draft_models(
    State(state): State<AppState>,
    headers: HeaderMap,
    ExtractJson(req): ExtractJson<DraftModelsReq>,
) -> Result<Json<Value>, AppError> {
    let (actor, scope) = guard_scoped(&state, &headers, permissions::CHANNEL_WRITE).await?;
    let provider = req.provider.trim();
    let descriptor = okapi_providers::registry::lookup(provider)
        .ok_or_else(|| AppError::bad_request().with_param("provider"))?;
    if descriptor.is_oauth() {
        return Err(AppError::bad_request().with_param("fetch_models_requires_saved_channel"));
    }
    let credential = req.credential.trim();
    if credential.is_empty() {
        return Err(AppError::bad_request().with_param("credential"));
    }
    validate_channel_settings(&state, provider, req.settings.as_ref()).await?;
    let binding = req.egress.unwrap_or(okapi_store::egress::Binding::Inherit);
    super::super::egress::validate_binding(&state, &binding, &actor, scope).await?;
    let base =
        super::super::channel_creation::endpoint(&state, provider, req.api_base.as_deref()).await?;
    let (resolved, _) =
        okapi_store::egress::pick_for_new_key(&state.pg, &binding, state.master_key.as_deref())
            .await?;
    let settings = req.settings.unwrap_or_else(|| json!({}));
    let models = okapi_engine::channel_probe::discover_models(
        &state,
        DiscoverInput {
            provider,
            api_base: base.trim_end_matches('/'),
            settings: &settings,
            credential,
            channel_key_id: 0,
            proxy_url: resolved.proxy_url()?,
        },
    )
    .await?;
    Ok(Json(json!({ "models": models })))
}
