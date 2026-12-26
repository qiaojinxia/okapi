//! 渠道 `settings` 的写入校验（API 版本、出口、模拟、额外字段、账号控制、OAuth 地址、Azure / Vertex 地址形状）。
use okapi_kernel::error::AppError;
use okapi_kernel::state::CoreState;
use serde_json::Value;

/// `settings.api_version`（azure 数据面版本）形状校验：`YYYY-MM-DD` 或 `YYYY-MM-DD-preview`。
/// 它会原样进每个请求的查询串，错一个字符整条渠道 404，所以在写入时就拦。
pub(super) fn ensure_settings_api_version(settings: Option<&Value>) -> Result<(), AppError> {
    let Some(v) = settings.and_then(|s| s.get("api_version")) else {
        return Ok(());
    };
    let ok = v.as_str().is_some_and(|s| {
        if !s.is_ascii() || s.len() < 10 {
            return false;
        }
        let (date, suffix) = s.split_at(10);
        date.len() == 10
            && date.bytes().enumerate().all(|(i, b)| {
                if i == 4 || i == 7 {
                    b == b'-'
                } else {
                    b.is_ascii_digit()
                }
            })
            && (suffix.is_empty() || suffix == "-preview")
    });
    if ok {
        Ok(())
    } else {
        Err(AppError::bad_request().with_param("api_version"))
    }
}

/// `settings.extra_headers` 等出站修饰的写入校验（IMPLEMENTATION §11.30）；出口代理改由
/// 出口绑定表达（§11.41），settings 里不再接受 `proxy_url`。
pub(super) fn ensure_settings_outbound(settings: Option<&Value>) -> Result<(), AppError> {
    let Some(s) = settings else {
        return Ok(());
    };
    if let Some(value) = s.get("image_stream_usage")
        && !matches!(value.as_str(), Some("cumulative" | "per_image"))
    {
        return Err(AppError::bad_request().with_param("image_stream_usage"));
    }
    // 已退役（§11.41 出口绑定取代 §11.30 的 settings.proxy_url）：旧客户端写进来只会被静默
    // 忽略、请求悄悄直连，所以直接拒绝
    if s.get("proxy_url").is_some() {
        return Err(AppError::bad_request().with_param("proxy_url"));
    }
    if let Some(v) = s.get("extra_headers")
        && !okapi_providers::http::extra_headers_ok(v)
    {
        return Err(AppError::bad_request().with_param("extra_headers"));
    }
    if let Some(v) = s.get("inject_request_fields")
        && !inject_request_fields_ok(v)
    {
        return Err(AppError::bad_request().with_param("inject_request_fields"));
    }
    if let Some(v) = s.get("request_overrides") {
        okapi_providers::request_overrides::validate_rules_value(v)
            .map_err(|param| AppError::bad_request().with_param(param))?;
    }
    if let Some(v) = s.get("status_code_mapping")
        && !status_code_mapping_ok(v)
    {
        return Err(AppError::bad_request().with_param("status_code_mapping"));
    }
    // aws_region（bedrock SigV4 区域覆写）：`us-east-1` 这类小写字母 / 数字 / 连字符
    if let Some(v) = s.get("aws_region")
        && !v.as_str().is_some_and(|r| {
            !r.is_empty()
                && r.len() <= 32
                && r.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
    {
        return Err(AppError::bad_request().with_param("aws_region"));
    }
    Ok(())
}

/// `settings.low_balance`（余额低于阈值的处置，形状见 `okapi_kernel::policies::LowBalance`）与
/// `settings.balance_refresh`（`"off"` = 退出定时余额刷新，`"on"` = 缺省）的写入校验。
pub(super) fn ensure_settings_balance(settings: Option<&Value>) -> Result<(), AppError> {
    let Some(settings) = settings else {
        return Ok(());
    };
    okapi_kernel::policies::LowBalance::from_channel_settings(settings)
        .map_err(|param| AppError::bad_request().with_param(param))?;
    if let Some(value) = settings.get("balance_refresh")
        && !matches!(value.as_str(), Some("off" | "on"))
    {
        return Err(AppError::bad_request().with_param("balance_refresh"));
    }
    Ok(())
}

/// `settings.health_probe`（被动探测开关）：`"off"` / `"on"`，避免拼错静默失效。
pub(super) fn ensure_settings_health_probe(settings: Option<&Value>) -> Result<(), AppError> {
    let Some(value) = settings
        .and_then(|s| s.get("health_probe"))
        .filter(|v| !v.is_null())
    else {
        return Ok(());
    };
    if matches!(value.as_str(), Some("off" | "on")) {
        Ok(())
    } else {
        Err(AppError::bad_request().with_param("health_probe"))
    }
}

/// 已退役的 Claude Code 伪装开关（2026-10-05 起由 `extensions.client_profile` 取代）：
/// 旧前端写进来只会被静默忽略，所以直接拒绝。
pub(super) fn ensure_settings_mimic(settings: Option<&Value>) -> Result<(), AppError> {
    let Some(s) = settings else {
        return Ok(());
    };
    for key in ["mimic_cc", "mimic_cc_version"] {
        if s.get(key).is_some() {
            return Err(AppError::bad_request().with_param(key));
        }
    }
    Ok(())
}

/// `tool_loss_policy`：跨方言转换会丢工具时怎么办，只认 safe / strict / allow（缺省 safe）。
pub(super) fn ensure_settings_tool_loss_policy(settings: Option<&Value>) -> Result<(), AppError> {
    match settings.and_then(|s| s.get("tool_loss_policy")) {
        None | Some(Value::Null) => Ok(()),
        Some(Value::String(value))
            if okapi_providers::convert::tool_loss::ToolLossPolicy::VALUES
                .contains(&value.as_str()) =>
        {
            Ok(())
        }
        Some(_) => Err(AppError::bad_request().with_param("tool_loss_policy")),
    }
}

pub(super) fn ensure_request_extensions(
    provider: &str,
    settings: Option<&Value>,
) -> Result<(), AppError> {
    let extensions = settings
        .and_then(|settings| settings.get("extensions"))
        .unwrap_or(&Value::Null);
    okapi_providers::profiles::validate_extensions(provider, extensions)
        .map_err(|_| AppError::bad_request().with_param("extensions"))
}

pub(crate) fn ensure_account_control(settings: Option<&Value>) -> Result<(), AppError> {
    if let Some(settings) = settings {
        okapi_engine::account_control::policy::Policy::parse(settings)
            .map_err(|param| AppError::bad_request().with_param(param))?;
    }
    Ok(())
}

pub(crate) async fn validate_channel_settings(
    state: &CoreState,
    provider: &str,
    settings: Option<&Value>,
) -> Result<(), AppError> {
    if settings.is_some_and(|s| !s.is_object()) {
        return Err(AppError::bad_request().with_param("settings"));
    }
    if settings
        .and_then(|s| s.get("responses_native"))
        .is_some_and(|v| !v.is_null() && !v.is_boolean())
    {
        return Err(AppError::bad_request().with_param("settings.responses_native"));
    }
    ensure_settings_api_version(settings)?;
    ensure_settings_outbound(settings)?;
    ensure_settings_allowed_clients(settings)?;
    ensure_settings_oauth_token_url(state, settings).await?;
    ensure_settings_mimic(settings)?;
    ensure_settings_tool_loss_policy(settings)?;
    ensure_settings_balance(settings)?;
    ensure_settings_health_probe(settings)?;
    ensure_settings_advanced_routes(provider, settings)?;
    ensure_request_extensions(provider, settings)?;
    ensure_account_control(settings)
}

/// `settings.allowed_clients`（渠道允许接入的客户端白名单）：缺省 / null / 空数组表示不限制；
/// 非空时最多 32 项，每项须为合法的小写 ASCII 客户端标识（见 `okapi_kernel::clients::is_valid_client_id`）。
pub(super) fn ensure_settings_allowed_clients(settings: Option<&Value>) -> Result<(), AppError> {
    let Some(value) = settings
        .and_then(|s| s.get("allowed_clients"))
        .filter(|v| !v.is_null())
    else {
        return Ok(());
    };
    let ok = value.as_array().is_some_and(|arr| {
        arr.len() <= 32
            && arr.iter().all(|item| {
                item.as_str()
                    .is_some_and(okapi_kernel::clients::is_valid_client_id)
            })
    });
    if ok {
        Ok(())
    } else {
        Err(AppError::bad_request().with_param("allowed_clients"))
    }
}

/// `settings.advanced_routes`（声明式路由映射）写入校验：路径安全、转换器存在且与入口匹配、仅允许静态密钥渠道。
pub(super) fn ensure_settings_advanced_routes(
    provider: &str,
    settings: Option<&Value>,
) -> Result<(), AppError> {
    let Some(v) = settings.and_then(|s| s.get("advanced_routes")) else {
        return Ok(());
    };
    okapi_providers::advanced_routes::validate_routes_value(provider, v)
        .map_err(|param| AppError::bad_request().with_param(param))
}

/// `settings.oauth_token_url`（订阅 OAuth 的 token 端点覆写）与 api_base 过同一道 SSRF 闸：
/// 网关刷新 token 时会把 refresh token POST 到这个地址，OAuth 登录端点写它时已校验，
/// 但渠道设置的通用写入口此前没有——改一下 JSON 就能把刷新请求指向私网 / 元数据地址。
pub(super) async fn ensure_settings_oauth_token_url(
    state: &CoreState,
    settings: Option<&Value>,
) -> Result<(), AppError> {
    let Some(v) = settings.and_then(|s| s.get("oauth_token_url")) else {
        return Ok(());
    };
    if v.is_null() {
        return Ok(());
    }
    let url = v
        .as_str()
        .map(str::trim)
        .filter(|u| !u.is_empty())
        .ok_or_else(|| AppError::bad_request().with_param("oauth_token_url"))?;
    okapi_kernel::ssrf::validate_url(&state.pg, url).await
}

/// `inject_request_fields`：对象、最多 32 键 / 4KB，受保护键不可写。
pub(super) fn inject_request_fields_ok(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    if obj.len() > 32 {
        return false;
    }
    if serde_json::to_vec(value)
        .ok()
        .is_none_or(|b| b.len() > 4096)
    {
        return false;
    }
    obj.iter().all(|(k, v)| {
        if k.is_empty()
            || okapi_providers::request_overrides::PROTECTED_INJECT_FIELDS.contains(&k.as_str())
        {
            return false;
        }
        if matches!(k.as_str(), "generationConfig" | "generation_config")
            && v.as_object().is_some_and(|nested| {
                nested.contains_key("candidateCount") || nested.contains_key("candidate_count")
            })
        {
            return false;
        }
        true
    })
}

/// `status_code_mapping`：缺省/null 放行；对象、最多 32 项，键值均为 400..=599 合法 HTTP 错误状态码。
pub(super) fn status_code_mapping_ok(value: &Value) -> bool {
    if value.is_null() {
        return true;
    }
    let Some(obj) = value.as_object() else {
        return false;
    };
    if obj.len() > 32 {
        return false;
    }
    obj.iter().all(|(k, v)| {
        let key_ok = k
            .parse::<u16>()
            .is_ok_and(|code| (400..=599).contains(&code) && code.to_string() == *k);
        let val_ok = v
            .as_u64()
            .and_then(|n| u16::try_from(n).ok())
            .is_some_and(|code| (400..=599).contains(&code));
        key_ok && val_ok
    })
}

/// 渠道地址合法性校验，规则由 `okapi_providers::registry` 统一持有
/// （无缺省地址的云厂商 / Azure 必填；Vertex 还要求 `/projects/{p}/locations/{l}`）。
pub(crate) fn ensure_provider_api_base(
    provider: &str,
    api_base: Option<&str>,
) -> Result<(), AppError> {
    let valid = okapi_providers::registry::lookup(provider)
        .is_none_or(|adapter| adapter.api_base_valid(api_base));
    if valid {
        Ok(())
    } else {
        Err(AppError::bad_request().with_param("api_base"))
    }
}

#[cfg(test)]
mod request_extension_tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn channel_configuration_checks_registered_extension_support() {
        let settings =
            json!({"extensions":{"client_profile":{"name":"claude-code","mode":"auto"}}});
        assert!(ensure_request_extensions("anthropic", Some(&settings)).is_ok());
        assert!(ensure_request_extensions("anthropic_max", Some(&settings)).is_ok());
        assert!(ensure_request_extensions("codex", Some(&settings)).is_err());
        assert!(ensure_request_extensions("openai", Some(&settings)).is_err());
        assert!(ensure_request_extensions("openai", None).is_ok());
    }

    #[test]
    fn status_code_mapping_validates_error_status_bounds() {
        assert!(status_code_mapping_ok(&Value::Null));
        assert!(status_code_mapping_ok(&json!({"400": 429, "503": 502})));
        assert!(!status_code_mapping_ok(&json!({"200": 429})));
        assert!(!status_code_mapping_ok(&json!({"400": 200})));
        assert!(!status_code_mapping_ok(&json!({"0400": 429})));
        assert!(!status_code_mapping_ok(&json!({"400": "429"})));
    }

    #[test]
    fn advanced_routes_settings_validation_enforces_provider_and_converter() {
        let valid = json!({
            "advanced_routes": [{
                "incoming_path": "/v1/chat/completions",
                "upstream_path": "/custom/v1/messages",
                "converter": "openai_to_anthropic"
            }]
        });
        assert!(ensure_settings_advanced_routes("openai_compat", Some(&valid)).is_ok());
        assert!(ensure_settings_advanced_routes("bedrock", Some(&valid)).is_err());

        let invalid = json!({
            "advanced_routes": [{
                "incoming_path": "/v1/messages",
                "upstream_path": "/custom/v1/messages",
                "converter": "openai_to_anthropic"
            }]
        });
        assert!(ensure_settings_advanced_routes("openai_compat", Some(&invalid)).is_err());
    }

    #[test]
    fn allowed_clients_validation_checks_shape_bounds_and_slugs() {
        assert!(ensure_settings_allowed_clients(None).is_ok());
        assert!(ensure_settings_allowed_clients(Some(&json!({"allowed_clients": null}))).is_ok());
        assert!(ensure_settings_allowed_clients(Some(&json!({"allowed_clients": []}))).is_ok());
        assert!(
            ensure_settings_allowed_clients(Some(
                &json!({"allowed_clients": ["claude-code", "zcode", "codex-cli"]})
            ))
            .is_ok()
        );
        for bad in [
            json!({"allowed_clients": "claude-code"}),
            json!({"allowed_clients": [""]}),
            json!({"allowed_clients": ["Claude-Code"]}),
            json!({"allowed_clients": ["z code"]}),
            json!({"allowed_clients": ["-bad"]}),
            json!({"allowed_clients": [123]}),
            json!({"allowed_clients": (0..33).map(|i| format!("c{i}")).collect::<Vec<_>>()}),
        ] {
            assert!(
                ensure_settings_allowed_clients(Some(&bad)).is_err(),
                "expected invalid allowed_clients: {bad}"
            );
        }
    }
}

#[cfg(test)]
mod unicode_settings_tests {
    #[test]
    fn malformed_unicode_api_version_is_rejected_without_panicking() {
        for value in ["aaaaaaaaaé", "2026-10-03é", "界界界界"] {
            assert!(
                super::ensure_settings_api_version(Some(&serde_json::json!({"api_version":value})))
                    .is_err()
            );
        }
    }
}
