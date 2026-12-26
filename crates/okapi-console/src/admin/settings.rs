//! 站点设置读写与 SMTP 测试。
use super::{audit, guard};
use crate::settings_registry as registry;
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use okapi_api::permissions;
use okapi_engine::state::CacheInvalidator;
use okapi_kernel::error::AppError;
use okapi_kernel::extract::Json as ExtractJson;
use okapi_kernel::extract::Path;
use okapi_kernel::state::CoreState;
use serde::Deserialize;
use serde_json::{Value, json};

pub const MONEY_DECIMAL_PLACES_SETTING: &str = "money_decimal_places";
pub const DEFAULT_MONEY_DECIMAL_PLACES: u8 = 2;
pub const MAX_MONEY_DECIMAL_PLACES: u8 = 6;

#[must_use]
pub fn valid_money_decimal_places(value: &Value) -> bool {
    value.is_null()
        || value
            .as_u64()
            .is_some_and(|n| n <= u64::from(MAX_MONEY_DECIMAL_PLACES))
}

#[must_use]
pub fn parse_money_decimal_places(value: Option<&Value>) -> u8 {
    value
        .and_then(Value::as_u64)
        .filter(|&n| n <= u64::from(MAX_MONEY_DECIMAL_PLACES))
        .and_then(|n| u8::try_from(n).ok())
        .unwrap_or(DEFAULT_MONEY_DECIMAL_PLACES)
}

#[derive(Deserialize)]
pub struct SetSettingReq {
    pub key: String,
    pub value: Value,
}

/// 整键标为 `secret` 但仍需表单回显非敏感字段的结构化设置项：
/// 单键读取时仅对密钥字段打码，写回时对占位串做原值还原；审计日志仍保持整键脱敏。
fn is_structured_secret(key: &str) -> bool {
    matches!(key, okapi_kernel::mail::SETTING_KEY | "notify_channels")
}

/// 全局设置写入（如 site_notices / model_rpm_limits）。校验与密钥标注见 [`crate::settings_registry`]。
pub async fn set_setting(
    State(state): State<CoreState>,
    State(caches): State<CacheInvalidator>,
    headers: HeaderMap,
    ExtractJson(mut req): ExtractJson<SetSettingReq>,
) -> Result<Json<Value>, AppError> {
    let actor = guard(&state, &headers, permissions::SETTINGS_WRITE).await?;
    let spec = registry::lookup(&req.key);
    let secret = registry::is_secret(&req.key);
    let structured_secret = is_structured_secret(&req.key);
    // 列表与单键读取给的都是打码后的值（支付 / OAuth / SMTP 的密钥字段是占位串）：表单没改密钥就把占位串带回来，
    // 这里换回库里的原值；认领不到原值的占位串（新增的 OAuth 提供方）要求重新填写
    let before_redacted = if !secret || structured_secret {
        let stored = state.setting_fresh(&req.key).await?;
        let redacted = stored
            .as_ref()
            .map(super::super::manage::redact_secret_fields);
        req.value = super::super::manage::restore_redacted(req.value, stored.as_ref())
            .map_err(|()| AppError::bad_request().with_param(req.key.clone()))?;
        (!secret).then_some(redacted).flatten()
    } else {
        None
    };
    match spec {
        Some(spec) => validate(&state, spec, &mut req.value).await?,
        None if registry::registered(&req.key) => {}
        // 没登记的键照旧收（库里的旧键会被通用编辑器原样写回），但留痕：拼错的键名写进去不会有任何效果
        None => tracing::warn!(
            key = %req.key,
            "写入未登记的设置键：原样保存，是否密钥按键名推断"
        ),
    }
    let requires_publish = spec.is_some_and(|spec| spec.requires_publish);
    let is_timezone = req.key == okapi_store::timezone::SETTING;
    let stored_value = okapi_store::settings_crypto::seal_setting_value(
        state.master_key.as_deref(),
        &req.key,
        &req.value,
    )?;
    okapi_store::admin::set_setting(&state.pg, &req.key, &stored_value, actor.actor_user_id())
        .await?;
    // 定向失效该 settings 键（命中 request_policy 时同步清策略缓存），并广播 `"setting:<key>"` 到全集群
    caches.invalidate_setting_cache(&req.key).await;
    if is_timezone && okapi_store::timezone::apply_setting(Some(&req.value)) {
        // 本进程立即生效；别的副本由 routing.invalidate 广播 / 15s 轮询跟上
        state.stats_query_cache.invalidate_all();
    } else {
        okapi_engine::sync_setting_runtime(&state, &req.key).await;
    }
    audit(
        &state,
        &actor,
        "settings.set",
        &req.key,
        if secret {
            json!({ "redacted": true, "configured": !req.value.is_null() })
        } else {
            let after = super::super::manage::redact_secret_fields(&req.value);
            json!({
                "before": before_redacted,
                "after": after,
                "value": after,
            })
        },
    )
    .await;
    Ok(Json(
        json!({ "ok": true, "requires_publish": requires_publish }),
    ))
}

/// 按登记的校验检查（必要时归一）要写入的值；不过就 400，`param` 是键名或校验给出的字段。
async fn validate(
    state: &CoreState,
    spec: &registry::SettingSpec,
    value: &mut Value,
) -> Result<(), AppError> {
    let invalid = || AppError::bad_request().with_param(spec.key);
    match spec.check {
        registry::Check::Any => Ok(()),
        registry::Check::Shape(valid) => {
            if valid(value) {
                Ok(())
            } else {
                Err(invalid())
            }
        }
        registry::Check::Normalize(normalize) => normalize(value),
        registry::Check::EgressProbe => {
            let policy = okapi_kernel::policies::ProbePolicy::parse(value).ok_or_else(invalid)?;
            // 探测地址由后台按时请求：与上游地址同一道 SSRF 闸
            if let Some(target) = policy.target.as_deref() {
                okapi_kernel::ssrf::validate_url(&state.pg, target).await?;
            }
            Ok(())
        }
        registry::Check::ReportingTimezone => validate_reporting_timezone(state, value).await,
        registry::Check::Reject => Err(invalid()),
    }
}

/// 统计时区：null / 空串 = 跟随服务器；否则必须是 PG 与 ClickHouse 都认识的 IANA 名字——
/// 两边任一不认识，之后每条统计查询（会话时区）都会失败。名字会拼进 ClickHouse SQL，
/// 格式校验（`parse_setting`：只收 IANA 字符集）在任何查询之前。
async fn validate_reporting_timezone(state: &CoreState, value: &Value) -> Result<(), AppError> {
    let invalid = || AppError::bad_request().with_param(okapi_store::timezone::SETTING);
    let Some(zone) = okapi_store::timezone::parse_setting(value).map_err(|()| invalid())? else {
        return Ok(());
    };
    let known = okapi_store::timezone::pg_timezone_exists(&state.pg, &zone).await?;
    if !known {
        return Err(invalid());
    }
    // 只收与 UTC 差整小时的时区（含夏令时期间）：按小时汇总的历史桶按 UTC 整点切，半小时 / 45 分钟
    // 时差的时区（Asia/Kolkata、Asia/Kathmandu、Australia/Adelaide…）切不出精确的本地日界，
    // 统计查询会按 `statistics_calendar_history_incomplete` 拒绝。前后各一年按周取样，覆盖夏令时。
    let whole_hours = okapi_store::timezone::pg_timezone_is_whole_hours(&state.pg, &zone).await?;
    if !whole_hours {
        return Err(AppError::bad_request().with_param("reporting_timezone_whole_hours"));
    }
    if let Some(ch) = state.ch.as_ref() {
        ch.query_json_each_row(&format!(
            "SELECT toString(toTimeZone(now(), '{zone}')) AS local_now"
        ))
        .await
        .map_err(|_| invalid())?;
    }
    Ok(())
}

/// GET /admin/settings/{key}：单键读取（配置页回显；写权限同门槛，且与列表接口同口径脱敏敏感值）。
pub async fn get_setting(
    State(state): State<CoreState>,
    headers: HeaderMap,
    Path(key): Path<String>,
) -> Result<Json<Value>, AppError> {
    let _ = guard(&state, &headers, permissions::SETTINGS_WRITE).await?;
    let value = state.setting_fresh(&key).await?;
    let secret = registry::is_secret(&key);
    let configured = value.as_ref().is_some_and(|v| !v.is_null());
    let out_value = if secret && !is_structured_secret(&key) {
        Value::Null
    } else {
        value
            .as_ref()
            .map_or(Value::Null, super::super::manage::redact_secret_fields)
    };
    if key == okapi_store::timezone::SETTING {
        // 配置页要显示「跟随服务器」时服务器是哪个时区，以及本进程实际在用的时区
        return Ok(Json(json!({
            "key": key,
            "value": out_value,
            "is_secret": secret,
            "configured": configured,
            "host_timezone": okapi_store::timezone::machine_timezone().ok(),
            "effective_timezone": okapi_store::timezone::reporting_timezone().ok(),
        })));
    }
    Ok(Json(json!({
        "key": key,
        "value": out_value,
        "is_secret": secret,
        "configured": configured,
    })))
}

#[derive(Deserialize)]
pub struct SmtpTestReq {
    pub to: String,
    #[serde(default)]
    pub lang: Option<String>,
}

/// POST /admin/settings/smtp/test：用**已保存**的 settings.smtp 发一封测试信（§11.27）。
/// 未配置 501 `smtp_not_configured`；发送失败 502 `smtp_send_failed` + 参数带上游错误摘要
/// （SMTP 错误码是排障唯一线索，此处不算"自然语言文案"）。
pub async fn smtp_test(
    State(state): State<CoreState>,
    headers: HeaderMap,
    ExtractJson(req): ExtractJson<SmtpTestReq>,
) -> Result<Json<Value>, AppError> {
    let actor = guard(&state, &headers, permissions::SETTINGS_WRITE).await?;
    let to = req.to.trim();
    if !to.contains('@') {
        return Err(AppError::bad_request().with_param("to"));
    }
    // 绕过 60s 设置缓存：配置页"保存→测试"是连贯操作，必须读到刚保存的值；发信前按 ssrf_policy 校验 SMTP 主机。
    let mailer =
        okapi_kernel::mail::Mailer::from_pg_with_key(&state.pg, state.master_key.as_deref())
            .await
            .map_err(|error| match error {
                okapi_kernel::mail::MailError::NotConfigured => {
                    AppError::new(StatusCode::NOT_IMPLEMENTED, "smtp_not_configured")
                }
                other => {
                    tracing::error!(error = %other, "SMTP 配置读取失败");
                    AppError::internal()
                }
            })?;
    okapi_kernel::ssrf::validate_proxy_host(
        &state.pg,
        mailer.config().host.trim(),
        mailer.config().effective_port(),
    )
    .await?;
    let accept = headers
        .get(axum::http::header::ACCEPT_LANGUAGE)
        .and_then(|v| v.to_str().ok());
    let lang = okapi_kernel::mail::templates::Lang::resolve(req.lang.as_deref(), accept);
    let site = state
        .setting_cached("site_name")
        .await
        .as_ref()
        .as_ref()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_else(|| "Okapi".to_owned());
    if let Err(err) = mailer
        .send(okapi_kernel::mail::templates::test_message(lang, &site, to))
        .await
    {
        tracing::warn!(error = %err, "SMTP 测试发送失败");
        let reason = match err {
            okapi_kernel::mail::MailError::Address(_) => "invalid_address",
            okapi_kernel::mail::MailError::Smtp(_) => "transport_error",
            okapi_kernel::mail::MailError::Build(_) => "message_build_error",
            _ => "send_failed",
        };
        return Err(AppError::new(StatusCode::BAD_GATEWAY, "smtp_send_failed").with_param(reason));
    }
    audit(
        &state,
        &actor,
        "settings.smtp_test",
        to,
        json!({ "to": to, "ok": true }),
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct ContentFilterTestReq {
    pub text: String,
    #[serde(default)]
    pub policy: Option<Value>,
}

const MAX_CONTENT_FILTER_TEST_BYTES: usize = 2 * 1024 * 1024;

/// POST /admin/settings/content-filter/test：后台内容合规试测（支持直接试测未保存草稿，
/// 不传 `policy` 时读当前已保存配置；只读演练，不写审计兜底）。
pub async fn test_content_filter(
    State(state): State<CoreState>,
    headers: HeaderMap,
    ExtractJson(req): ExtractJson<ContentFilterTestReq>,
) -> Result<Json<Value>, AppError> {
    let _actor = guard(&state, &headers, permissions::SETTINGS_WRITE).await?;
    super::super::audit_fallback::note_audited();
    if req.text.len() > MAX_CONTENT_FILTER_TEST_BYTES {
        return Err(AppError::bad_request().with_param("text"));
    }
    let compiled = match req.policy {
        Some(value) => okapi_kernel::content_filter::CompiledContentFilter::from_value(&value)
            .map_err(|err| AppError::bad_request().with_param(err.param()))?,
        None => match state
            .setting_fresh(okapi_kernel::content_filter::CONTENT_FILTER_SETTING)
            .await?
        {
            Some(value) => okapi_kernel::content_filter::CompiledContentFilter::from_value(&value)
                .map_err(|err| AppError::bad_request().with_param(err.param()))?,
            None => okapi_kernel::content_filter::CompiledContentFilter::disabled(),
        },
    };
    let report = compiled.test_text(&req.text);
    Ok(Json(
        serde_json::to_value(report).map_err(|_| AppError::internal())?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn money_decimal_places_validation_and_parsing_enforces_range_0_to_6() {
        assert!(valid_money_decimal_places(&Value::Null));
        for n in 0..=6 {
            assert!(valid_money_decimal_places(&json!(n)));
            assert_eq!(parse_money_decimal_places(Some(&json!(n))), n);
        }
        for bad in [
            json!(-1),
            json!(7),
            json!(2.5),
            json!("2"),
            json!(true),
            json!({}),
        ] {
            assert!(!valid_money_decimal_places(&bad), "should reject {bad}");
            assert_eq!(
                parse_money_decimal_places(Some(&bad)),
                DEFAULT_MONEY_DECIMAL_PLACES
            );
        }
        assert_eq!(
            parse_money_decimal_places(None),
            DEFAULT_MONEY_DECIMAL_PLACES
        );
        assert_eq!(
            parse_money_decimal_places(Some(&Value::Null)),
            DEFAULT_MONEY_DECIMAL_PLACES
        );
    }
}
