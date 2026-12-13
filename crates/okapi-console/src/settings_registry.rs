//! 设置注册表：`settings` 表里由代码读取的每个键在这里登记一条——整键是不是密钥、写入时怎么校验 /
//! 归一、缺省值是什么、没配置时列表要不要也给一行。写接口（`POST /admin/settings`）、列表脱敏与审计都从
//! 这里取，加一个设置只加一条（前端 `setting-catalog.ts` 另管文案与分组）。
//!
//! 没登记的键照旧能写：库里本来就有零散的旧键，高级设置的通用编辑器会把它们原样写回；运维也可能按
//! 文档手写一个新键。写入时打一条 warn（拼错的键名在这里现形），整键是否密钥按名字兜底推断
//! （[`looks_secret`]，宁可多藏）。`okapi_providers::profiles::RUNTIME_SETTING_KEYS` 里的扩展键由各自的
//! 同步钩子校验，算已登记、不是密钥。

use okapi_kernel::error::AppError;
use okapi_kernel::policies as policy;
use serde_json::{Value, json};

/// 写入时的校验。
#[derive(Clone, Copy)]
pub(crate) enum Check {
    /// 任意 JSON 原样存。
    Any,
    /// 形状校验，不过就 400，`param` 为键名。
    Shape(fn(&Value) -> bool),
    /// 校验并归一（写进库的是归一后的值）；错误自带 `param`。
    Normalize(fn(&mut Value) -> Result<(), AppError>),
    /// 出口探测策略：形状之外，探测地址要过与上游地址同一道 SSRF 闸（要查库，异步）。
    EgressProbe,
    /// 统计时区：PG 与 ClickHouse 都要认识这个名字（要查库，异步）。
    ReportingTimezone,
    /// 通用写接口不收，只能经专用端点写。
    Reject,
}

pub(crate) struct SettingSpec {
    pub key: &'static str,
    /// 整键是密钥：列表只回「已配置」、审计不记值、写回不做占位串还原。
    /// 值是对象、只有个别字段是密钥的（`payment_stripe` 等）不算，由字段级打码处理。
    pub secret: bool,
    pub check: Check,
    /// 没配置时的取值（说明文字，与读取方的缺省一致）。
    pub default: &'static str,
    /// 没配置时列表也给一行，值取这个缺省（前端据此回显默认值）。
    pub listed: Option<fn() -> Value>,
    /// 写入后要重新发布定价才生效。
    pub requires_publish: bool,
}

const fn plain(key: &'static str, default: &'static str) -> SettingSpec {
    SettingSpec {
        key,
        secret: false,
        check: Check::Any,
        default,
        listed: None,
        requires_publish: false,
    }
}

const fn secret(key: &'static str, default: &'static str) -> SettingSpec {
    SettingSpec {
        secret: true,
        ..plain(key, default)
    }
}

const fn shape(key: &'static str, default: &'static str, check: fn(&Value) -> bool) -> SettingSpec {
    SettingSpec {
        check: Check::Shape(check),
        ..plain(key, default)
    }
}

/// 网关按 `as_i64` 且 > 0 读这类上限，读不到就回缺省：字符串 / 小数 / 0 落库等于没设。
fn positive_or_null(value: &Value) -> bool {
    value.is_null() || value.as_i64().is_some_and(|limit| limit > 0)
}

/// 清理任务按 `(value #>> '{}')::bigint` 读：null / 小数 / 字符串会让它每轮报错且永不清理。
fn retention_months(value: &Value) -> bool {
    value.as_u64().is_some_and(|months| months <= 1200)
}

fn content_filter(value: &mut Value) -> Result<(), AppError> {
    let compiled = okapi_kernel::content_filter::CompiledContentFilter::from_value(value)
        .map_err(|err| AppError::bad_request().with_param(err.param()))?;
    if !value.is_null() {
        *value = serde_json::to_value(compiled.policy()).map_err(|_| AppError::internal())?;
    }
    Ok(())
}

pub(crate) static REGISTRY: &[SettingSpec] = &[
    // ---- 计费 ----
    SettingSpec {
        listed: Some(|| json!(okapi_pricing::book::BASE_PRICE_PER_1M_MICRO)),
        requires_publish: true,
        ..shape(
            okapi_kernel::pricing_loader::BASE_PRICE_SETTING,
            "2000000 micro-USD / 1M 输入 tokens（发布后生效）",
            |v| okapi_kernel::pricing_loader::valid_base_price(v).is_some(),
        )
    },
    SettingSpec {
        listed: Some(|| json!(crate::admin::settings::DEFAULT_MONEY_DECIMAL_PLACES)),
        ..shape(
            crate::admin::settings::MONEY_DECIMAL_PLACES_SETTING,
            "2（0–6 位小数）",
            crate::admin::settings::valid_money_decimal_places,
        )
    },
    SettingSpec {
        listed: Some(|| json!(0)),
        ..plain("aff_percent_bp", "0 = 不返利")
    },
    shape(policy::CHECKIN_POLICY_SETTING, "关", |v| {
        policy::CheckinPolicy::parse(v).is_some()
    }),
    SettingSpec {
        listed: Some(|| Value::Null),
        ..plain("payment_epay", "未配置")
    },
    SettingSpec {
        listed: Some(|| Value::Null),
        ..plain("payment_stripe", "未配置")
    },
    SettingSpec {
        listed: Some(|| Value::Null),
        ..plain("payment_alipay", "未配置")
    },
    SettingSpec {
        listed: Some(|| Value::Null),
        ..plain("payment_wechat", "未配置")
    },
    plain("balance_low_threshold_micro", "0 = 不发余额低事件"),
    plain("surge_inflight_threshold", "0 = surge 永不触发"),
    plain(okapi_kernel::margin::SETTING_KEY, "关"),
    // ---- 身份与站点 ----
    plain("site_name", "Okapi"),
    SettingSpec {
        listed: Some(|| json!("")),
        ..plain("site_url", "未配置（找回密码、支付与 OAuth 回调拒绝起跳）")
    },
    plain(crate::registration::SETTING_KEY, "缺省注册策略"),
    shape(crate::notices::SETTING, "无公告", crate::notices::valid),
    plain("oauth_providers", "无第三方登录"),
    SettingSpec {
        listed: Some(|| json!(policy::RefreshPolicy::default())),
        ..shape("oauth_refresh_policy", "RefreshPolicy::default()", |v| {
            policy::RefreshPolicy::parse(v).is_some()
        })
    },
    secret("notify_channels", "无通知渠道"),
    secret(okapi_kernel::mail::SETTING_KEY, "未配置（host 空）"),
    secret("turnstile_secret", "未配置（不校验人机验证）"),
    plain("turnstile_verify_url", "Cloudflare 官方 siteverify"),
    plain("playground_presets", "无预设"),
    plain("web_session_limit", "0 = 不限"),
    plain("record_ip_log", "关"),
    // ---- 流量与上游 ----
    plain("model_rpm_limits", "不限"),
    plain("critical_rate_limits", "内置限流"),
    shape(
        "streaming_policy",
        "缺省流式策略",
        okapi_engine::stream_policy::StreamPolicy::valid,
    ),
    shape(policy::REQUEST_POLICY_SETTING, "内置重试矩阵", |v| {
        policy::RequestPolicy::parse(v).is_some()
    }),
    shape(policy::CHANNEL_PROBE_SETTING, "关", |v| {
        policy::ChannelProbePolicy::parse(v).is_some()
    }),
    shape(policy::CHANNEL_BALANCE_SETTING, "关", |v| {
        policy::ChannelBalancePolicy::parse(v).is_some()
    }),
    SettingSpec {
        check: Check::EgressProbe,
        ..plain(policy::EGRESS_PROBE_SETTING, "缺省探测策略")
    },
    SettingSpec {
        check: Check::Reject,
        ..plain(
            okapi_store::egress::DEFAULT_SETTING,
            "直连（只能经 PUT /admin/egress/default 写）",
        )
    },
    plain("ssrf_policy", "渠道地址收 http，其余只收 https，不许私网"),
    shape("responses_ws_max_conns_per_key", "4", positive_or_null),
    shape("realtime_max_conns_per_key", "4", positive_or_null),
    plain("responses_ws_turn_timeout_secs", "480（只能缩短）"),
    plain("responses_ws_transport", "auto"),
    plain("responses_ws_context_bytes", "128 MiB（只能缩小）"),
    plain("image_tasks_enabled", "false"),
    plain("image_batches_enabled", "false"),
    plain("image_batch_ratio_milli", "缺省批量折扣"),
    plain("image_batch_gcs", "未配置"),
    // ---- 安全与合规 ----
    plain("mcp_write_enabled", "false"),
    shape(policy::CONVERSATION_ARCHIVE_SETTING, "关", |v| {
        policy::ConversationArchivePolicy::parse(v).is_some()
    }),
    SettingSpec {
        check: Check::Normalize(content_filter),
        ..plain(okapi_kernel::content_filter::CONTENT_FILTER_SETTING, "关")
    },
    // ---- 其他 ----
    shape("retention_months", "0 = 永久保留", retention_months),
    SettingSpec {
        check: Check::ReportingTimezone,
        ..plain(okapi_store::timezone::SETTING, "跟随服务器时区")
    },
];

pub(crate) fn lookup(key: &str) -> Option<&'static SettingSpec> {
    REGISTRY.iter().find(|spec| spec.key == key)
}

/// 登记过的键（含 providers 的热加载扩展键）。
pub(crate) fn registered(key: &str) -> bool {
    lookup(key).is_some() || okapi_providers::profiles::RUNTIME_SETTING_KEYS.contains(&key)
}

/// 整键是否密钥：登记过的按登记，没登记的按名字兜底推断。
pub(crate) fn is_secret(key: &str) -> bool {
    match lookup(key) {
        Some(spec) => spec.secret,
        None if registered(key) => false,
        None => looks_secret(key),
    }
}

/// 没登记的键按名字猜（宁可多藏）：含 secret / key / token / password / webhook / credential / smtp。
/// `…_per_key` 结尾是「每个 API key 的上限」，不是密钥。
fn looks_secret(key: &str) -> bool {
    const NEEDLES: [&str; 7] = [
        "secret",
        "key",
        "token",
        "password",
        "webhook",
        "credential",
        "smtp",
    ];
    let lower = key.to_ascii_lowercase();
    let name = lower.strip_suffix("_per_key").unwrap_or(&lower);
    NEEDLES.iter().any(|n| name.contains(n))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_key_is_registered_once() {
        let mut keys: Vec<_> = REGISTRY.iter().map(|spec| spec.key).collect();
        keys.sort_unstable();
        let before = keys.len();
        keys.dedup();
        assert_eq!(keys.len(), before, "设置键重复登记");
    }

    /// 登记过的键整键是否密钥只看登记，不看名字：`…_per_key` 上限不是密钥，`notify_channels` 名字不像也是。
    #[test]
    fn registered_keys_use_their_declared_secrecy() {
        for key in [
            "responses_ws_max_conns_per_key",
            "realtime_max_conns_per_key",
            "payment_stripe",
            "payment_epay",
            "payment_alipay",
            "payment_wechat",
            "oauth_providers",
            "site_name",
        ] {
            assert!(!is_secret(key), "{key}");
        }
        for key in ["notify_channels", "smtp", "turnstile_secret"] {
            assert!(is_secret(key), "{key}");
        }
    }

    /// 没登记的键按名字兜底，宁可多藏。
    #[test]
    fn unregistered_keys_fall_back_to_the_name() {
        for key in [
            "epay_key_fixture",
            "STRIPE_SECRET",
            "notify_webhook_url",
            "oauth.github.client_secret",
            "channel_credential",
            "apikey",
            "webhook_rate_per_key",
            "per_key",
        ] {
            assert!(!registered(key) && is_secret(key), "{key}");
        }
        for key in [
            "audit_diff_probe",
            "api_audit_fixture",
            "some_limit_per_key",
        ] {
            assert!(!registered(key) && !is_secret(key), "{key}");
        }
    }

    #[test]
    fn shape_checks_keep_their_rules() {
        let check = |key: &str, value: Value| match lookup(key).unwrap().check {
            Check::Shape(valid) => valid(&value),
            _ => panic!("{key} 应是形状校验"),
        };
        for key in [
            "responses_ws_max_conns_per_key",
            "realtime_max_conns_per_key",
        ] {
            assert!(check(key, json!(8)), "{key}");
            assert!(check(key, Value::Null), "{key}：null = 用缺省");
            for bad in [json!("8"), json!(2.5), json!(0), json!(-1)] {
                assert!(!check(key, bad.clone()), "{key} 不该收 {bad}");
            }
        }
        assert!(check("retention_months", json!(0)));
        assert!(check("retention_months", json!(1200)));
        for bad in [Value::Null, json!(1201), json!(1.5), json!("3")] {
            assert!(!check("retention_months", bad.clone()), "{bad}");
        }
    }
}
