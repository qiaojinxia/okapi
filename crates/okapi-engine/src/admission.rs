//! 计费端点共用的准入片段：计价上下文、预扣限额、预扣结果到 HTTP 错误的映射，以及落账时
//! 每条记录都相同的身份字段。
//!
//! chat / embeddings / audio / images / videos / realtime / custom_pass 七个入口原本各写一遍，
//! 漏改一处只有那条路径看得见（例：时区换算、限额字段）。准入顺序（成员月限、分组限流、
//! 渠道选择、失败退款）仍由各入口自己编排，这里只收它们逐字相同的那几步。

use super::rule_inputs::RuleInputs;
use super::state::AppState;
use axum::http::{HeaderMap, StatusCode};
use okapi_api::codes;
use okapi_domain::{BillingState, GroupCode, ModelCode, Money, TokenUsage, UserId};
use okapi_kernel::clients::{detect_client_ip, detect_client_type};
use okapi_kernel::error::AppError;
use okapi_ledger::pg::UsageDimensions;
use okapi_ledger::{LimitCaps, Pool, ReserveOutcome, ReserveRequest, SettlementInput};
use okapi_pricing::{CalcContext, RatioFp};
use okapi_store::AuthedKey;
use uuid::Uuid;

/// 缓存本机时区偏移（每 60 秒刷新一次，DST 仅在整分/整点切换），避免每请求调用 `chrono::Local`
/// 触发 Linux glibc `localtime_r` 全局 TZ 互斥锁争用。
fn cached_local_utc_offset(now: chrono::DateTime<chrono::Utc>) -> i32 {
    use std::sync::atomic::{AtomicI64, Ordering};
    // 高 32 位存 unix 分钟桶（i64::MIN 表示未初始化），低 32 位存 i32 偏移量位模式。
    static CACHED: AtomicI64 = AtomicI64::new(i64::MIN);
    let minute = now.timestamp().div_euclid(60);
    let packed = CACHED.load(Ordering::Relaxed);
    if packed != i64::MIN && (packed >> 32) == minute {
        #[allow(clippy::cast_possible_truncation)]
        return packed as i32;
    }
    let offset = now.with_timezone(&chrono::Local).offset().local_minus_utc();
    #[allow(clippy::cast_sign_loss)]
    let next = (minute << 32) | i64::from(offset as u32);
    CACHED.store(next, Ordering::Relaxed);
    offset
}

/// 本次请求的计价上下文。`model` 是计价名（chat 的变体可能与路由名不同），
/// `service_tier` 只有 chat 会带（预扣按请求声明档估）。
pub fn calc_context(
    key: &AuthedKey,
    model: &str,
    rules_in: RuleInputs,
    now: chrono::DateTime<chrono::Utc>,
    service_tier: Option<String>,
) -> CalcContext {
    let utc_offset_seconds = cached_local_utc_offset(now);
    CalcContext {
        user: UserId::new(key.user_id),
        model: ModelCode::from(model),
        group: GroupCode::from(key.group_code.as_str()),
        user_multiplier: RatioFp::from_scaled(key.multiplier_scaled).unwrap_or(RatioFp::ONE),
        monthly_tokens: rules_in.monthly_tokens,
        monthly_spend_micro: rules_in.monthly_spend_micro,
        local_minute_of_day: local_minute_of_day(now, utc_offset_seconds),
        now_unix: now.timestamp(),
        utc_offset_seconds,
        surge_active: rules_in.surge_active,
        service_tier,
    }
}

/// 站点本地时区的当日分钟数 0..1440（time_based 规则输入）。
fn local_minute_of_day(now: chrono::DateTime<chrono::Utc>, utc_offset_seconds: i32) -> u16 {
    u16::try_from(
        (now.timestamp()
            .saturating_add(i64::from(utc_offset_seconds))
            .div_euclid(60))
        .rem_euclid(1440),
    )
    .unwrap_or(0)
}

/// key 的 RPM / TPM / RPD / TPD / 并发上限（未配 = 0 = 不限）。
pub fn limit_caps(key: &AuthedKey) -> LimitCaps {
    let cap = |v: Option<i32>| v.map_or(0, i64::from);
    LimitCaps {
        rpm: cap(key.rpm_limit),
        tpm: cap(key.tpm_limit),
        rpd: cap(key.rpd_limit),
        tpd: key.daily_token_limit.unwrap_or(0),
        concurrency: cap(key.max_concurrency),
    }
}

/// 用户×模型 RPM（`settings.model_rpm_limits`，全局按用户；§11.1）：没配或配了 0 就不限。
/// 对话、Responses 的 `input_tokens`、各媒体端点与图片批量记在同一个计数上（同一用户、同一模型、
/// 每分钟），放在预扣之前查，被拒的请求什么都不预扣。Anthropic 的 `count_tokens` 不记：Claude Code
/// 几乎每轮都先数一次，记进去等于把用户的模型 RPM 减半；它另有分组窗限速与 `CountPermit`。
pub async fn check_model_rpm(
    state: &AppState,
    key: &AuthedKey,
    model: &str,
) -> Result<(), AppError> {
    let limits = state.setting_cached("model_rpm_limits").await;
    if let Some(limit) = limits
        .as_ref()
        .as_ref()
        .and_then(|v| v.get(model))
        .and_then(serde_json::Value::as_i64)
        .filter(|v| *v > 0)
        && !state.sched.model_rate_ok(key.user_id, model, limit).await
    {
        return Err(
            AppError::new(StatusCode::TOO_MANY_REQUESTS, codes::RATE_LIMITED)
                .with_param("model_rpm"),
        );
    }
    Ok(())
}

/// 合并检查分组级 `[group_rpm, group_rph]` 与用户×模型 `model_rpm`：
/// 三轴同属 `{user_id}` Cluster hash-tag，单次原子 Redis Lua 往返完成；任一超限均不扣减其他轴配额。
/// 全部未配置时零 Redis 往返。
pub async fn check_group_and_model_rates(
    state: &AppState,
    key: &AuthedKey,
    model: &str,
) -> Result<(), AppError> {
    let cap = |v: Option<i32>| v.filter(|n| *n > 0).map(i64::from);
    let (rpm, rph) = (cap(key.group_rpm_limit), cap(key.group_rph_limit));
    let limits = state.setting_cached("model_rpm_limits").await;
    let model_limit = limits
        .as_ref()
        .as_ref()
        .and_then(|v| v.get(model))
        .and_then(serde_json::Value::as_i64)
        .filter(|v| *v > 0);
    if rpm.is_none() && rph.is_none() && model_limit.is_none() {
        return Ok(());
    }
    if let Some(which) = state
        .sched
        .group_and_model_rate_check(
            key.user_id,
            &key.group_code,
            rpm,
            rph,
            model_limit.map(|l| (model, l)),
        )
        .await
    {
        return Err(
            AppError::new(StatusCode::TOO_MANY_REQUESTS, codes::RATE_LIMITED).with_param(which),
        );
    }
    Ok(())
}

/// 预扣成功后的落点：所在池与订阅窗口（结算回到同一池）。
pub struct Reserved {
    pub pool: Pool,
    pub source_window: Option<String>,
}

/// 按 key 的限额预扣 `est`；余额不足与限流转成 429（`insufficient_quota` / `rate_limited`）。
pub async fn reserve(
    state: &AppState,
    key: &AuthedKey,
    request_id: Uuid,
    est: Money,
    est_tokens: u64,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<Reserved, AppError> {
    let outcome = state
        .reserve_for_key(
            key.quota_limited,
            ReserveRequest {
                user_id: key.user_id,
                api_key_id: key.key_id,
                request_id,
                est,
                caps: limit_caps(key),
                est_tokens,
            },
            now,
        )
        .await?;
    match outcome {
        ReserveOutcome::Reserved {
            pool,
            source_window,
            ..
        } => Ok(Reserved {
            pool,
            source_window,
        }),
        ReserveOutcome::Insufficient { .. } => Err(AppError::new(
            StatusCode::TOO_MANY_REQUESTS,
            codes::INSUFFICIENT_QUOTA,
        )),
        ReserveOutcome::RateLimited { which } => {
            Err(AppError::new(StatusCode::TOO_MANY_REQUESTS, codes::RATE_LIMITED).with_param(which))
        }
    }
}

/// 解析规范模型名并校验 key 的模型白名单（404 `model_not_found` / 403 `model_not_allowed`）。
/// 所有非推理变体端点共用同一口径，避免漏检权限或错误码漂移。
pub async fn resolve_allowed_model(
    state: &AppState,
    key: &AuthedKey,
    requested_model: &str,
) -> Result<okapi_store::channels::ResolvedModel, AppError> {
    let Some(meta) = super::candidates::resolve_model(state, requested_model).await? else {
        return Err(AppError::new(StatusCode::NOT_FOUND, codes::MODEL_NOT_FOUND));
    };
    if !key.allows_model(&meta.canonical) {
        return Err(AppError::new(
            StatusCode::FORBIDDEN,
            codes::MODEL_NOT_ALLOWED,
        ));
    }
    Ok(meta.clone())
}

/// 公共准入与预扣参数：按「成员月限 → 分组/模型限速 → 余额预扣 → RAII 失败守护」固定次序执行。
pub struct ReserveSpec<'a> {
    pub request_id: Uuid,
    pub canonical: &'a str,
    pub requested_model: &'a str,
    pub endpoint: &'a str,
    pub started: std::time::Instant,
    pub amount: Money,
    pub est_tokens: u64,
    pub now: chrono::DateTime<chrono::Utc>,
}

/// 准入并建立预扣后的完整上下文：自带 RAII [`crate::failure::Guard`]，任何早退或取消都不会漏退款与失败账。
pub struct AdmittedReservation {
    pub pool: Pool,
    pub source_window: Option<String>,
    pub origin: Origin,
    pub failure: super::failure::Guard,
}

impl AdmittedReservation {
    #[must_use]
    pub fn payer<'a>(
        &'a self,
        state: &'a AppState,
        key: &'a AuthedKey,
        request_id: Uuid,
    ) -> Payer<'a> {
        Payer::new(
            state,
            key,
            request_id,
            &self.origin,
            self.pool,
            self.source_window.as_deref(),
        )
    }
}

/// 统一执行「成员月限 → 分组与模型限速 → 余额预扣 → 武装失败/退款守护」，供各媒体与非 chat 端点复用。
pub async fn admit_and_reserve(
    state: &AppState,
    key: &AuthedKey,
    headers: &HeaderMap,
    spec: ReserveSpec<'_>,
) -> Result<AdmittedReservation, AppError> {
    super::auth::check_member_limit(state, key).await?;
    check_group_and_model_rates(state, key, spec.canonical).await?;
    let Reserved {
        pool,
        source_window,
    } = reserve(
        state,
        key,
        spec.request_id,
        spec.amount,
        spec.est_tokens,
        spec.now,
    )
    .await?;
    let origin = Origin::of(headers);
    let failure = super::failure::Guard::new(
        state,
        key,
        super::failure::GuardSpec {
            request_id: spec.request_id,
            model: spec.canonical,
            requested_model: spec.requested_model,
            endpoint: spec.endpoint,
            started: spec.started,
            pool,
            source_window: source_window.as_deref(),
            origin: &origin,
        },
    );
    Ok(AdmittedReservation {
        pool,
        source_window,
        origin,
        failure,
    })
}

/// 请求来源：客户端类型与来源 IP（§14.2）。同一请求的每条账——成功、失败、补写——都带它。
#[derive(Clone, Debug)]
pub struct Origin {
    pub client_type: &'static str,
    pub client_ip: Option<String>,
}

impl Origin {
    /// 按 UA 认客户端类型。
    pub fn of(headers: &HeaderMap) -> Self {
        Self::labeled(detect_client_type(headers), headers)
    }

    /// 入口自己定客户端类型（realtime、custom_pass 不按 UA 认）。
    pub fn labeled(client_type: &'static str, headers: &HeaderMap) -> Self {
        Self {
            client_type,
            client_ip: detect_client_ip(headers),
        }
    }
}

/// 一笔请求落账时每条记录都相同的部分：哪次请求、谁的 key、从哪来、哪个节点处理、哪个池付。
///
/// 各入口原本逐字段拼 `SettlementInput`，漏填过好几次（images / videos 的 request_id、媒体失败账的
/// 来源 IP 与客户端类型）。这几项只在这里填，入口写 `SettlementInput { 结果字段…, ..payer.settlement(…) }`。
#[derive(Clone, Copy)]
pub struct Payer<'a> {
    pub request_id: Uuid,
    pub user_id: i64,
    pub api_key_id: i64,
    /// 团队 key 上实际发起请求的成员：落账后的成员消费计数要用。
    pub member_user_id: Option<i64>,
    pub group_code: &'a str,
    pub node: &'a str,
    pub client_type: &'a str,
    pub client_ip: Option<&'a str>,
    pub pool: Pool,
    pub source_window: Option<&'a str>,
}

impl<'a> Payer<'a> {
    pub fn new(
        state: &'a AppState,
        key: &'a AuthedKey,
        request_id: Uuid,
        origin: &'a Origin,
        pool: Pool,
        source_window: Option<&'a str>,
    ) -> Self {
        Self {
            request_id,
            user_id: key.user_id,
            api_key_id: key.key_id,
            member_user_id: key.member_user_id,
            group_code: &key.group_code,
            node: state.node.as_ref(),
            client_type: origin.client_type,
            client_ip: origin.client_ip.as_deref(),
            pool,
            source_window,
        }
    }

    /// 这笔请求的一条账：身份字段已填；结果字段是「失败、没扣钱、没选上游」的零值，由入口按结果覆盖。
    pub fn settlement(
        self,
        model_name: &'a str,
        dimensions: UsageDimensions,
    ) -> SettlementInput<'a> {
        SettlementInput {
            dimensions,
            request_id: self.request_id,
            log_type: 5,
            user_id: self.user_id,
            api_key_id: self.api_key_id,
            member_user_id: self.member_user_id,
            group_code: self.group_code,
            model_name,
            channel_id: None,
            channel_key_id: None,
            state: BillingState::Failed,
            usage: TokenUsage::default(),
            amount: Money::ZERO,
            original: Money::ZERO,
            discount: Money::ZERO,
            list_price: Money::ZERO,
            upstream_cost: None,
            pricing_epoch: None,
            pricing_snapshot: None,
            latency_ms: 0,
            ttft_ms: None,
            is_stream: false,
            retry_count: 0,
            failover_count: 0,
            upstream_status: None,
            error_code: None,
            upstream_request_id: None,
            node: self.node,
            sticky_layer: 0,
            client_type: self.client_type,
            client_ip: self.client_ip,
            delta_micro: 0,
            balance_after: None,
            event_type: "refund",
            pool: self.pool,
            source_window: self.source_window.map(str::to_owned),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn minute_of_day_wraps_with_the_offset() {
        let at = chrono::Utc.with_ymd_and_hms(2026, 1, 1, 23, 30, 0).unwrap();
        assert_eq!(local_minute_of_day(at, 0), 23 * 60 + 30);
        // UTC+8：次日 07:30
        assert_eq!(local_minute_of_day(at, 8 * 3600), 7 * 60 + 30);
        // UTC-5：当日 18:30
        assert_eq!(local_minute_of_day(at, -5 * 3600), 18 * 60 + 30);
    }
}
