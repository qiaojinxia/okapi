use super::state::AppState;
use axum::http::HeaderMap;
use okapi_api::codes;
use okapi_kernel::auth::authenticate;
use okapi_kernel::error::AppError;
use okapi_store::AuthedKey;
use std::sync::Arc;

/// 数据面鉴权 = 过载准入 + `authenticate` + key 级 IP 白名单（§11.17）。
///
/// 过载准入在最前面：本进程后台结算积压超过上界时直接 503 `overloaded`（§12.2），
/// 不预扣、不碰上游，也不再产生新的结算——这是积压的唯一减法。
///
/// 白名单只约束 `/v1/*` 数据面：门户用同一把 key 登录，若把"只许我服务器的 IP 调用"
/// 也套到门户上，用户在自己笔记本上就再也进不了门户查账——那是把 new-api 令牌
/// IP 白名单（只作用于中继请求）的语义做错。来源 IP 由 `clients::client_ip` 按 §14.2
/// 信任闸判定（不可信来源不认转发头，只认 socket 对端）；配了名单却拿不到 IP 按不在
/// 名单上处理（fail-closed）。
pub async fn authenticate_data_plane(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<Arc<AuthedKey>, AppError> {
    state.check_settle_backlog()?;
    if let Some(authed) = okapi_kernel::auth::cached_data_plane_auth(headers) {
        return Ok(authed);
    }
    let authed = authenticate(state, headers).await?;
    if let Some(required) = okapi_kernel::auth::current_required_scope()
        && !authed.allows_scope(required)
    {
        return Err(
            AppError::new(axum::http::StatusCode::FORBIDDEN, codes::PERMISSION_DENIED)
                .with_param(format!("scope:{required}")),
        );
    }
    if authed
        .ip_allowlist
        .as_deref()
        .is_some_and(|l| !l.is_empty())
    {
        let ip = okapi_kernel::clients::client_ip(headers);
        if !authed.allows_ip(ip) {
            return Err(
                AppError::new(axum::http::StatusCode::FORBIDDEN, codes::IP_NOT_ALLOWED)
                    .with_param(ip.map(|i| i.to_string()).unwrap_or_default()),
            );
        }
    }
    Ok(authed)
}

/// 团成员月度限额 + 令牌日/月周期消费上限检查（软实时：结算后计数、预扣前比较）。
/// 各计费端点在 reserve 前调用；仅对已配上限的维度合并为单次管道 Redis 读，未配限额时零往返。
pub async fn check_member_limit(state: &AppState, key: &AuthedKey) -> Result<(), AppError> {
    let member_limit = key.member_user_id.zip(key.member_monthly_limit_micro);
    let member = member_limit.map(|(m, _)| m);
    let need_day = key.daily_quota_micro.is_some();
    let need_month = key.monthly_quota_micro.is_some();
    if member.is_none() && !need_day && !need_month {
        return Ok(());
    }
    let (member_spent, day_spent, month_spent) = state
        .sched
        .key_limits_spend_get(key.user_id, key.key_id, member, need_day, need_month)
        .await;
    if let Some((_, limit)) = member_limit
        && member_spent >= limit
    {
        return Err(AppError::new(
            axum::http::StatusCode::TOO_MANY_REQUESTS,
            codes::MEMBER_LIMIT_EXCEEDED,
        ));
    }
    if let Some(daily_cap) = key.daily_quota_micro
        && day_spent >= daily_cap
    {
        return Err(AppError::new(
            axum::http::StatusCode::TOO_MANY_REQUESTS,
            codes::KEY_QUOTA_EXCEEDED,
        )
        .with_param("daily_quota"));
    }
    if let Some(monthly_cap) = key.monthly_quota_micro
        && month_spent >= monthly_cap
    {
        return Err(AppError::new(
            axum::http::StatusCode::TOO_MANY_REQUESTS,
            codes::KEY_QUOTA_EXCEEDED,
        )
        .with_param("monthly_quota"));
    }
    Ok(())
}

/// 分组级限流（§11.32）：生效分组的每用户分钟 / 小时上限，随鉴权缓存下发。
/// 各计费端点紧接 `check_member_limit` 调用；分组未配限额时零 Redis 往返。
pub async fn check_group_rate(state: &AppState, key: &AuthedKey) -> Result<(), AppError> {
    let cap = |v: Option<i32>| v.filter(|n| *n > 0).map(i64::from);
    let (rpm, rph) = (cap(key.group_rpm_limit), cap(key.group_rph_limit));
    if rpm.is_none() && rph.is_none() {
        return Ok(());
    }
    if let Some(which) = state
        .sched
        .group_rate_check(key.user_id, &key.group_code, rpm, rph)
        .await
    {
        return Err(AppError::new(
            axum::http::StatusCode::TOO_MANY_REQUESTS,
            codes::RATE_LIMITED,
        )
        .with_param(which));
    }
    Ok(())
}

/// 结算后累计软实时计数：团成员消费（团 key 才计）、令牌日/月消费（周期预算）
/// 与用户本月 token/消费（volume 规则的两个阈值轴输入，各自仅在价簿含对应规则时才写）。
pub async fn record_settlement_counters(
    state: &AppState,
    key_user_id: i64,
    api_key_id: i64,
    member: Option<i64>,
    amount_micro: i64,
    tokens: u64,
) {
    // Box::pin 防止 tokio::join! 把三个 fred Future 并排展开进每个上游调用方的状态机栈帧（>16KB）。
    Box::pin(async move {
        let member_fut = async {
            if let Some(member) = member {
                state
                    .sched
                    .member_spend_add(key_user_id, member, amount_micro)
                    .await;
            }
        };
        let key_fut = async {
            if api_key_id > 0 && amount_micro > 0 {
                state
                    .sched
                    .key_spend_add(key_user_id, api_key_id, amount_micro)
                    .await;
            }
        };
        let volume_fut =
            super::rule_inputs::record_tokens(state, key_user_id, tokens, amount_micro);
        tokio::join!(member_fut, key_fut, volume_fut);
    })
    .await;
}

/// 渠道 key 的时延反馈（least_latency 池排序输入）。
///
/// 只在结算后调用，故只有成功请求进入时延样本——失败请求的耗时多半是超时或握手失败，
/// 混进去会把一个刚恢复的 key 长时间压在队尾。当日消费在落账成功处统一累加
/// （`AppState::record_key_spend`），不在这里。只有对话类请求调它：媒体请求的耗时
/// （出图、转写）与对话不可比，混进同一把 key 的样本会扭曲排序。
pub async fn record_channel_key_latency(state: &AppState, channel_key_id: i64, latency_ms: i32) {
    if let Ok(sample) = u32::try_from(latency_ms) {
        state
            .sched
            .channel_key_latency_record(channel_key_id, sample)
            .await;
    }
}
