//! Quota polling is paced and leased across replicas; observations contain no credentials.
use super::{AppState, policy, policy::RefreshMode};
use crate::credentials::{ResolvedCredential, stored_credential};
use fred::{
    interfaces::KeysInterface,
    types::{Expiration, SetOptions},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Deserialize, Serialize)]
struct Observation {
    identity: String,
    snapshot: okapi_providers::account::quota::Snapshot,
    /// 观测时刻这把 key 的累计烧速计数（API 等价 micro-USD）：额度预判据此外推观测之后又花了多少。
    /// 旧记录与读不到计数时为空。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    burn_micro: Option<i64>,
}

fn identity(provider: &str, credential: &ResolvedCredential<'_>) -> String {
    hex::encode(Sha256::digest(
        format!(
            "{provider}:{}",
            credential
                .oauth()
                .and_then(|oauth| oauth.account_id.as_deref())
                .unwrap_or_else(|| credential.material())
        )
        .as_bytes(),
    ))
}

/// 成功后的探测间隔。上游的用量接口限流严格（官方客户端只在用户查看时调用），
/// 每分钟探测会长期停在 429。
const POLL_INTERVAL_SECS: i64 = 300;
/// 观测有效期须长于探测间隔，否则两次探测之间额度限制会失效。
const OBSERVATION_MAX_AGE_SECS: i64 = okapi_providers::account::quota::MAX_AGE_SECS;
/// 失败退避：2、4、8…分钟，封顶 1 小时；成功即清零。
const BACKOFF_BASE_SECS: i64 = 120;
const BACKOFF_MAX_SECS: i64 = 3600;
/// 账号所在组织对额度端点说 403（`permission_error`，如 `oauth_not_allowed_for_organization`）：这是组织策略、不是抖动，
/// 一小时后重试多半还是同一个答案——六小时试一次就够，免得日志里一天十几条同样的告警。
const PERMISSION_BACKOFF_SECS: i64 = 6 * 3600;
/// 额度探测 401 后强制刷新凭证的最小间隔。
const REAUTH_SECS: i64 = 6 * 3600;

fn permission_denied(error: &okapi_providers::UpstreamError) -> bool {
    matches!(
        error,
        okapi_providers::UpstreamError::Status { status: 403, body, .. }
            if String::from_utf8_lossy(body).contains("permission_error")
                || String::from_utf8_lossy(body).contains("oauth_not_allowed_for_organization")
    )
}

fn backoff_secs(failures: i64, retry_after: Option<i64>) -> i64 {
    let exponent = u32::try_from(failures.saturating_sub(1).clamp(0, 10)).unwrap_or(10);
    let backoff = BACKOFF_BASE_SECS
        .saturating_mul(2_i64.saturating_pow(exponent))
        .min(BACKOFF_MAX_SECS);
    retry_after.map_or(backoff, |secs| {
        secs.clamp(60, BACKOFF_MAX_SECS).max(backoff)
    })
}

async fn observation(state: &okapi_kernel::state::CoreState, key: i64) -> Option<Observation> {
    let payload: Option<String> = state
        .sched
        .client()
        .get(format!("quota:ck:{key}"))
        .await
        .ok()?;
    let observation: Observation = serde_json::from_str(payload.as_deref()?).ok()?;
    (chrono::Utc::now()
        .timestamp()
        .saturating_sub(observation.snapshot.observed_at)
        <= OBSERVATION_MAX_AGE_SECS)
        .then_some(observation)
}

/// Routing already resolved the credential, so quota sorting needs no extra PG reads.
pub async fn read_for(
    state: &AppState,
    candidate: &okapi_store::ChannelCandidate,
) -> Option<okapi_providers::account::quota::Snapshot> {
    read_for_with_burn(state, candidate)
        .await
        .map(|(snapshot, _)| snapshot)
}

/// 同 [`read_for`]，另带观测时刻的烧速计数（额度预判的外推基线）。
pub async fn read_for_with_burn(
    state: &AppState,
    candidate: &okapi_store::ChannelCandidate,
) -> Option<(okapi_providers::account::quota::Snapshot, Option<i64>)> {
    let observer = okapi_providers::registry::lookup(&candidate.provider)?
        .account
        .quota?;
    let mut observation = observation(state, candidate.channel_key_id).await?;
    observer.scope_quota(&mut observation.snapshot);
    let credential = stored_credential(&candidate.provider, &candidate.credential).ok()?;
    (identity(&candidate.provider, &credential) == observation.identity)
        .then_some((observation.snapshot, observation.burn_micro))
}

/// 一次管道读齐所有带额度钩子候选 key 的观测与烧速基线（单键 GET，Cluster 下无 CROSSSLOT）。
pub async fn read_batch_with_burn<'a, I>(
    state: &AppState,
    candidates: I,
) -> std::collections::HashMap<i64, (okapi_providers::account::quota::Snapshot, Option<i64>)>
where
    I: IntoIterator<Item = &'a okapi_store::ChannelCandidate>,
{
    let mut seen = std::collections::HashSet::new();
    let targets: Vec<_> = candidates
        .into_iter()
        .filter_map(|candidate| {
            let observer = okapi_providers::registry::lookup(&candidate.provider)?
                .account
                .quota?;
            seen.insert(candidate.channel_key_id)
                .then_some((candidate, observer))
        })
        .collect();
    if targets.is_empty() {
        return std::collections::HashMap::new();
    }
    let pipe = state.sched.client().pipeline();
    for (candidate, _) in &targets {
        if pipe
            .get::<(), _>(format!("quota:ck:{}", candidate.channel_key_id))
            .await
            .is_err()
        {
            return std::collections::HashMap::new();
        }
    }
    let payloads: Vec<Option<String>> = match pipe.all().await {
        Ok(values) => values,
        Err(_) => return std::collections::HashMap::new(),
    };
    let now = chrono::Utc::now().timestamp();
    targets
        .into_iter()
        .zip(payloads)
        .filter_map(|((candidate, hook), payload)| {
            let mut observation: Observation = serde_json::from_str(payload.as_deref()?).ok()?;
            if now.saturating_sub(observation.snapshot.observed_at) > OBSERVATION_MAX_AGE_SECS {
                return None;
            }
            hook.scope_quota(&mut observation.snapshot);
            let credential = stored_credential(&candidate.provider, &candidate.credential).ok()?;
            (identity(&candidate.provider, &credential) == observation.identity).then_some((
                candidate.channel_key_id,
                (observation.snapshot, observation.burn_micro),
            ))
        })
        .collect()
}

async fn read_observation_and_burn(
    state: &okapi_kernel::state::CoreState,
    key: i64,
    now: i64,
) -> (Option<Observation>, Option<i64>) {
    let pipe = state.sched.client().pipeline();
    if pipe.get::<(), _>(format!("quota:ck:{key}")).await.is_err()
        || pipe
            .get::<(), _>(super::forecast::burn_key(key))
            .await
            .is_err()
    {
        return (None, None);
    }
    let values: Vec<Option<String>> = match pipe.all().await {
        Ok(values) => values,
        Err(error) => {
            tracing::debug!(key, %error, "quota header baseline read unavailable");
            return (None, None);
        }
    };
    let prev = values
        .first()
        .and_then(Option::as_deref)
        .and_then(|payload| serde_json::from_str::<Observation>(payload).ok())
        .filter(|obs| now.saturating_sub(obs.snapshot.observed_at) <= OBSERVATION_MAX_AGE_SECS);
    let burn_micro = match values.get(1) {
        Some(Some(raw)) => raw.parse::<i64>().ok(),
        Some(None) => Some(0),
        None => None,
    };
    (prev, burn_micro)
}

/// 推理响应头带回的额度（见 `QuotaObserver::quota_from_headers`）：成功请求顺手刷新观测，
/// 两次用量接口轮询之间不再是盲的——账号刚用满的那一刻，下一个请求就不再选它。
/// 与轮询写同一份观测；预判基线仍只由轮询记（响应头每个请求都来，基线会被不停地挪）。
pub async fn observe_headers(
    state: &AppState,
    candidate: &okapi_store::ChannelCandidate,
    headers: &[(String, String)],
) {
    if headers.is_empty() {
        return;
    }
    let Some(observer) = okapi_providers::registry::lookup(&candidate.provider)
        .and_then(|adapter| adapter.account.quota)
    else {
        return;
    };
    let now = chrono::Utc::now().timestamp();
    let Some(mut snapshot) = observer.quota_from_headers(headers, now) else {
        return;
    };
    let Ok(credential) = stored_credential(&candidate.provider, &candidate.credential) else {
        return;
    };
    let current_identity = identity(&candidate.provider, &credential);
    // 单次管道同时读上一条观测与当前烧速计数，省掉一次串行往返（Cluster 下逐条 GET 无 CROSSSLOT）
    let (prev_observation, burn_micro) =
        read_observation_and_burn(state, candidate.channel_key_id, now).await;
    // 响应头只携带本次返回的主窗口，保留同身份此前观测里的附加模型桶（如 Fable 周限额）与未出现的窗口。
    if let Some(prev) = prev_observation
        && prev.identity == current_identity
    {
        merge_previous_snapshot(&mut snapshot, prev.snapshot);
    }
    let observation = Observation {
        identity: current_identity,
        snapshot,
        burn_micro,
    };
    let Ok(payload) = serde_json::to_string(&observation) else {
        return;
    };
    let result: Result<(), _> = state
        .sched
        .client()
        .set(
            format!("quota:ck:{}", candidate.channel_key_id),
            payload,
            Some(Expiration::EX(OBSERVATION_MAX_AGE_SECS)),
            None,
            false,
        )
        .await;
    if let Err(error) = result {
        tracing::debug!(key = candidate.channel_key_id, %error, "quota header observation not persisted");
    }
}

/// 合并同身份的上一条未过期观测：
/// - 响应头不含附加模型桶（如 Fable 周限额），保留此前轮询拿到的未过重置点的 `scoped`；
/// - 仅在稀疏 / 拒放响应头（无窗口或 `allowed == Some(false)`）时补回本次未出现且未过重置点的旧窗口，
///   避免 200 放行响应把上次 429 留下的 100% 窗口反复续命锁死账号。
fn merge_previous_snapshot(
    snapshot: &mut okapi_providers::account::quota::Snapshot,
    prev: okapi_providers::account::quota::Snapshot,
) {
    let now = snapshot.observed_at;
    if snapshot.scoped.is_empty() {
        snapshot.scoped = prev
            .scoped
            .into_iter()
            .filter(|w| w.resets_at.is_none_or(|at| at > now))
            .collect();
    }
    if snapshot.windows.is_empty() || snapshot.allowed == Some(false) {
        let allowed = snapshot.allowed == Some(true);
        for window in prev.windows {
            if window.resets_at.is_some_and(|at| at <= now) {
                continue;
            }
            if allowed && window.used_percent >= 100 {
                continue;
            }
            if !snapshot.windows.iter().any(|w| w.name == window.name) {
                snapshot.windows.push(window);
            }
        }
    }
}

pub async fn read(
    state: &okapi_kernel::state::CoreState,
    key: i64,
) -> Option<okapi_providers::account::quota::Snapshot> {
    let mut observation = observation(state, key).await?;
    // A reauthorization to another account must never inherit the old quota state.
    let row = okapi_store::oauth_credentials::snapshot(&state.pg, key, state.master_key.as_deref())
        .await
        .ok()??;
    let provider = okapi_store::channels::provider_for_key(&state.pg, key)
        .await
        .ok()??;
    let credential = stored_credential(&provider, &row.plaintext).ok()?;
    okapi_providers::registry::lookup(&provider)?
        .account
        .quota?
        .scope_quota(&mut observation.snapshot);
    (identity(&provider, &credential) == observation.identity).then_some(observation.snapshot)
}

/// 批量读取同一渠道下多把 key 的额度观测（单次 Redis 管道 + 并发受限 PG 凭证校验，零 `provider_for_key` 重复查询）。
/// 不带额度钩子的协议零 Redis / 零 PG 往返直接返回全 `None`。
pub async fn read_for_channel(
    state: &okapi_kernel::state::CoreState,
    provider: &str,
    keys: &[i64],
) -> Vec<(i64, Option<okapi_providers::account::quota::Snapshot>)> {
    use futures::StreamExt as _;

    if keys.is_empty() {
        return Vec::new();
    }
    let Some(observer) = okapi_providers::registry::lookup(provider).and_then(|a| a.account.quota)
    else {
        return keys.iter().map(|&key| (key, None)).collect();
    };
    let pipe = state.sched.client().pipeline();
    for &key in keys {
        if pipe.get::<(), _>(format!("quota:ck:{key}")).await.is_err() {
            return keys.iter().map(|&key| (key, None)).collect();
        }
    }
    let payloads: Vec<Option<String>> = match pipe.all().await {
        Ok(values) => values,
        Err(_) => return keys.iter().map(|&key| (key, None)).collect(),
    };
    let now = chrono::Utc::now().timestamp();
    futures::stream::iter(keys.iter().copied().zip(payloads))
        .map(|(key, payload)| async move {
            let Some(mut observation) = payload
                .as_deref()
                .and_then(|raw| serde_json::from_str::<Observation>(raw).ok())
                .filter(|obs| {
                    now.saturating_sub(obs.snapshot.observed_at) <= OBSERVATION_MAX_AGE_SECS
                })
            else {
                return (key, None);
            };
            let Ok(Some(row)) = okapi_store::oauth_credentials::snapshot(
                &state.pg,
                key,
                state.master_key.as_deref(),
            )
            .await
            else {
                return (key, None);
            };
            let Ok(credential) = stored_credential(provider, &row.plaintext) else {
                return (key, None);
            };
            observer.scope_quota(&mut observation.snapshot);
            let snap = (identity(provider, &credential) == observation.identity)
                .then_some(observation.snapshot);
            (key, snap)
        })
        .buffered(8)
        .collect()
        .await
}

async fn observation_credential<'a>(
    state: &AppState,
    row: &okapi_store::oauth_credentials::KeyRow,
    plaintext: &'a str,
    refresh: bool,
    proxy_url: Option<&str>,
) -> Option<ResolvedCredential<'a>> {
    let key = super::super::credentials::oauth::OAuthKey {
        channel_key_id: row.id,
        provider: &row.provider,
        token_url: row
            .settings
            .get("oauth_token_url")
            .and_then(serde_json::Value::as_str),
        proxy_url,
    };
    let stored = stored_credential(&row.provider, plaintext).ok()?;
    if stored.oauth().is_some() && refresh {
        super::super::credentials::oauth::fresh_credential_for(state, &key, plaintext)
            .await
            .ok()
            .map(ResolvedCredential::OAuth)
    } else {
        Some(stored)
    }
}

/// 额度探测与推理走同一出口（§11.41）；出口不可用就不探测，绝不改走直连。
/// 外层 None = 本轮不探测（已记日志）；内层是代理地址（None = 直连出口）。
async fn probe_proxy(state: &AppState, key: i64) -> Option<Option<String>> {
    let egress = match okapi_store::egress::resolve_for_key(
        &state.pg,
        key,
        state.master_key.as_deref(),
    )
    .await
    {
        Ok(Some(egress)) => egress,
        Ok(None) => {
            tracing::warn!(key, "quota observation skipped: egress unavailable");
            return None;
        }
        Err(error) => {
            tracing::warn!(key, %error, "quota observation skipped: egress could not be resolved");
            return None;
        }
    };
    if let Ok(url) = egress.proxy_url() {
        Some(url)
    } else {
        tracing::warn!(key, "quota observation skipped: egress proxy URL invalid");
        None
    }
}

/// 本轮探测租约（跨副本只探一次）。
async fn acquire_lease(state: &AppState, key: i64) -> bool {
    let lease: Result<Option<String>, _> = state
        .sched
        .client()
        .set(
            format!("quota:poll:ck:{key}"),
            "1",
            Some(Expiration::EX(POLL_INTERVAL_SECS)),
            Some(SetOptions::NX),
            false,
        )
        .await;
    matches!(lease, Ok(Some(_)))
}

pub async fn poll(state: &AppState, row: &okapi_store::oauth_credentials::KeyRow, plaintext: &str) {
    let policy = match policy(state, row.channel_id).await {
        Ok(policy) => policy,
        Err(error) => {
            tracing::warn!(key = row.id, %error, "quota observation skipped: channel policy unavailable");
            return;
        }
    };
    let Some(adapter) = okapi_providers::registry::lookup(&row.provider) else {
        return;
    };
    let Some(observer) = adapter.account.quota else {
        return;
    };
    if !acquire_lease(state, row.id).await {
        return;
    }
    // 以下早退都发生在拿到本轮探测租约之后：这把 key 本轮观测就此缺席，要留痕
    let Some(proxy_url) = probe_proxy(state, row.id).await else {
        return;
    };
    let managed = policy.refresh_mode == RefreshMode::Managed && adapter.account.refresh.is_some();
    let Some(credential) =
        observation_credential(state, row, plaintext, managed, proxy_url.as_deref()).await
    else {
        tracing::warn!(
            key = row.id,
            "quota observation skipped: credential unavailable"
        );
        return;
    };
    if !observer.can_poll(credential.oauth().and_then(|c| c.scope.as_deref())) {
        return;
    }
    let Some(base) = api_base(state, row).await else {
        tracing::warn!(
            key = row.id,
            "quota observation skipped: channel api_base unavailable"
        );
        return;
    };
    let outbound = okapi_providers::Outbound::from_settings(&row.settings, proxy_url.clone());
    let mut result = observe(state, row, observer, &credential, &base, &outbound).await;
    // 推理遇到 401 会强制刷新一次再试（`refresh_rejected_credential`），额度探测以前只退避：
    // 没有流量的账号 token 被上游作废后，探测每小时 401 一次、key 却一直显示正常。照推理的做法刷新一次；
    // 刷新被 invalid_grant 拒绝时由刷新路径把 key 置为失效，控制台上看得见。
    if managed
        && matches!(
            &result,
            Err(okapi_providers::UpstreamError::Status { status: 401, .. })
        )
        && let Some(used) = credential.oauth()
        && let Some(fresh) = reauthorize(state, row, used, proxy_url.as_deref()).await
    {
        result = observe(
            state,
            row,
            observer,
            &ResolvedCredential::OAuth(fresh),
            &base,
            &outbound,
        )
        .await;
    }
    if let Err(error) = result {
        back_off(state, row.id, &error).await;
    }
}

/// 拿一份凭证探一次额度；成功就落观测、记预判基线、顺带更新档位。
async fn observe(
    state: &AppState,
    row: &okapi_store::oauth_credentials::KeyRow,
    observer: &dyn okapi_providers::account::QuotaObserver,
    credential: &ResolvedCredential<'_>,
    base: &str,
    outbound: &okapi_providers::Outbound,
) -> Result<(), okapi_providers::UpstreamError> {
    let context = || okapi_providers::account::QuotaContext {
        http: &state.upstreams.http,
        api_base: base,
        access_token: credential.material(),
        account_id: credential
            .oauth()
            .and_then(|oauth| oauth.account_id.as_deref()),
        outbound,
    };
    let mut snapshot = observer.quota(context()).await?;
    let reported_plan = snapshot.plan.take();
    // 先读烧速计数再落观测：预判拿「观测之后又花了多少」外推，基线必须不晚于观测
    let burn_micro = super::forecast::current_burn(state, row.id).await;
    let observation = Observation {
        identity: identity(&row.provider, credential),
        snapshot,
        burn_micro,
    };
    // 路由靠额度观测：先落库，档位（只供展示，可能还要再请求一次上游）放在后面
    if let Ok(payload) = serde_json::to_string(&observation) {
        let (result, _): (Result<(), _>, Result<i64, _>) = tokio::join!(
            state.sched.client().set(
                format!("quota:ck:{}", row.id),
                payload,
                Some(Expiration::EX(OBSERVATION_MAX_AGE_SECS)),
                None,
                false,
            ),
            state
                .sched
                .client()
                .del(format!("quota:fail:ck:{}", row.id)),
        );
        if let Err(error) = result {
            tracing::warn!(key=row.id,%error,"quota observation persistence failed");
        }
    }
    super::forecast::record_poll(state, row.id, &observation.snapshot, burn_micro).await;
    refresh_plan(
        state,
        row.id,
        observer,
        observation.identity,
        reported_plan,
        context(),
    )
    .await;
    Ok(())
}

/// 额度探测被 401 拒绝后强制刷新一次凭证。每把 key 每 [`REAUTH_SECS`] 最多一次：
/// 刷新成功、探测仍 401（端点本身不认这个账号）时，不能每次退避到期都再轮换一遍 token。
async fn reauthorize(
    state: &AppState,
    row: &okapi_store::oauth_credentials::KeyRow,
    rejected: &okapi_store::credential::OAuthCredential,
    proxy_url: Option<&str>,
) -> Option<okapi_store::credential::OAuthCredential> {
    let lease: Result<Option<String>, _> = state
        .sched
        .client()
        .set(
            format!("quota:reauth:ck:{}", row.id),
            "1",
            Some(Expiration::EX(REAUTH_SECS)),
            Some(SetOptions::NX),
            false,
        )
        .await;
    if !matches!(lease, Ok(Some(_))) {
        return None;
    }
    let key = super::super::credentials::oauth::OAuthKey {
        channel_key_id: row.id,
        provider: &row.provider,
        token_url: row
            .settings
            .get("oauth_token_url")
            .and_then(serde_json::Value::as_str),
        proxy_url,
    };
    match super::super::credentials::oauth::force_refresh_for(state, &key, &rejected.to_plaintext())
        .await
    {
        Ok(fresh) => Some(fresh),
        Err(error) => {
            tracing::warn!(
                key = row.id,
                code = error.error_code(),
                "quota observation: token refresh after 401 failed"
            );
            None
        }
    }
}

/// 订阅档位很少变：额度探测成功后顺带查，每把 key 每天最多一次（失败或中途退出一小时后再试）。
/// 额度应答里已带档位的（Codex）每次探测直接记下，不另发请求。
const PLAN_POLL_SECS: i64 = 86_400;
const PLAN_RETRY_SECS: i64 = 3_600;
/// 观测保留两个周期，一次失败不会让列表上的档位消失。
const PLAN_MAX_AGE_SECS: i64 = 2 * PLAN_POLL_SECS;

#[derive(Deserialize, Serialize)]
struct PlanObservation {
    identity: String,
    plan: String,
}

async fn refresh_plan(
    state: &AppState,
    key: i64,
    observer: &dyn okapi_providers::account::QuotaObserver,
    identity: String,
    reported: Option<String>,
    context: okapi_providers::account::QuotaContext<'_>,
) {
    let plan = match reported {
        Some(plan) => plan,
        None => match probe_plan(state, key, observer, context).await {
            Some(plan) => plan,
            None => return,
        },
    };
    let observation = PlanObservation { identity, plan };
    if let Ok(payload) = serde_json::to_string(&observation) {
        let _: Result<(), _> = state
            .sched
            .client()
            .set(
                format!("plan:ck:{key}"),
                payload,
                Some(Expiration::EX(PLAN_MAX_AGE_SECS)),
                None,
                false,
            )
            .await;
    }
}

/// 单独查档位（Claude 走 profile），受每天一次的租约约束。
async fn probe_plan(
    state: &AppState,
    key: i64,
    observer: &dyn okapi_providers::account::QuotaObserver,
    context: okapi_providers::account::QuotaContext<'_>,
) -> Option<String> {
    let lease: Result<Option<String>, _> = state
        .sched
        .client()
        .set(
            format!("plan:poll:ck:{key}"),
            "1",
            // 先占短租约：探测到一半进程退出，最多一小时后就会再试，不会整天没有档位
            Some(Expiration::EX(PLAN_RETRY_SECS)),
            Some(SetOptions::NX),
            false,
        )
        .await;
    if !matches!(lease, Ok(Some(_))) {
        return None;
    }
    match observer.plan(context).await {
        Ok(plan) => {
            // 有应答（认得出或认不出档位）才把租约延到一天；失败就留着短租约，一小时后重试
            let _: Result<bool, _> = state
                .sched
                .client()
                .expire(format!("plan:poll:ck:{key}"), PLAN_POLL_SECS, None)
                .await;
            plan
        }
        Err(error) => {
            tracing::debug!(key, %error, "subscription plan probe failed");
            None
        }
    }
}

/// 列表展示用：最近一次查到的档位；换了账号（凭证身份不符）就不显示旧档位。
pub async fn plan(state: &AppState, key: i64, provider: &str, plaintext: &str) -> Option<String> {
    let payload: Option<String> = state
        .sched
        .client()
        .get(format!("plan:ck:{key}"))
        .await
        .ok()?;
    let observation: PlanObservation = serde_json::from_str(payload.as_deref()?).ok()?;
    let credential = stored_credential(provider, plaintext).ok()?;
    (identity(provider, &credential) == observation.identity).then_some(observation.plan)
}

/// 一次管道读齐多把 OAuth key 的订阅档位（Cluster 安全，与 [`plan`] 保持同一身份校验口径）。
pub async fn plan_many(
    state: &okapi_kernel::state::CoreState,
    entries: &[(i64, &str, &str)],
) -> std::collections::HashMap<i64, String> {
    if entries.is_empty() {
        return std::collections::HashMap::new();
    }
    let pipe = state.sched.client().pipeline();
    for &(key, _, _) in entries {
        if pipe.get::<(), _>(format!("plan:ck:{key}")).await.is_err() {
            return std::collections::HashMap::new();
        }
    }
    let payloads: Vec<Option<String>> = match pipe.all().await {
        Ok(values) => values,
        Err(_) => return std::collections::HashMap::new(),
    };
    entries
        .iter()
        .copied()
        .zip(payloads)
        .filter_map(|((key, provider, plaintext), payload)| {
            let observation: PlanObservation = serde_json::from_str(payload.as_deref()?).ok()?;
            let credential = stored_credential(provider, plaintext).ok()?;
            (identity(provider, &credential) == observation.identity)
                .then_some((key, observation.plan))
        })
        .collect()
}

/// Probe failure is not inference failure; keep status intact and back off polling.
async fn back_off(state: &AppState, key: i64, error: &okapi_providers::UpstreamError) {
    // INCR 与 EXPIRE 同一脚本原子完成：分两步时 EXPIRE 失败会留下永不过期的计数，退避从此卡在封顶
    let failures: i64 = state
        .sched
        .incr_by_with_ttl(&format!("quota:fail:ck:{key}"), 1, BACKOFF_MAX_SECS * 2)
        .await
        .unwrap_or(1);
    let delay = if permission_denied(error) {
        PERMISSION_BACKOFF_SECS
    } else {
        backoff_secs(failures, error.retry_after_secs())
    };
    let _: Result<bool, _> = state
        .sched
        .client()
        .expire(format!("quota:poll:ck:{key}"), delay, None)
        .await;
    let status = match error {
        okapi_providers::UpstreamError::Status { status, .. } => Some(*status),
        _ => None,
    };
    tracing::warn!(
        key,
        code = error.error_code(),
        status,
        failures,
        retry_in_secs = delay,
        "quota observation unavailable"
    );
}

async fn api_base(
    state: &AppState,
    row: &okapi_store::oauth_credentials::KeyRow,
) -> Option<String> {
    let base = okapi_store::channels::channel_api_base(&state.pg, row.channel_id)
        .await
        .ok()??;
    Some(
        base.filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| {
                okapi_providers::registry::lookup(&row.provider)
                    .and_then(|adapter| adapter.default_base)
                    .unwrap_or_default()
                    .into()
            }),
    )
}

#[cfg(test)]
mod tests {
    use super::{backoff_secs, merge_previous_snapshot, permission_denied};
    use okapi_providers::UpstreamError;
    use okapi_providers::account::quota::{ScopedWindow, Snapshot, Window};

    fn status(status: u16, body: &str) -> UpstreamError {
        UpstreamError::Status {
            status,
            body: bytes::Bytes::from(body.to_owned()),
            retry_after_secs: None,
        }
    }

    #[test]
    fn an_organization_that_forbids_oauth_is_policy_not_jitter() {
        let denied = r#"{"type":"error","error":{"type":"permission_error","message":"OAuth authentication is currently not allowed for this organization.","details":{"error_code":"oauth_not_allowed_for_organization"}}}"#;
        assert!(permission_denied(&status(403, denied)));
        assert!(!permission_denied(&status(
            403,
            "<html>forbidden by cdn</html>"
        )));
        assert!(!permission_denied(&status(401, denied)));
        assert!(!permission_denied(&status(500, denied)));
        assert!(!permission_denied(&UpstreamError::Timeout));
    }

    #[test]
    fn failures_back_off_exponentially_and_honor_longer_retry_after() {
        assert_eq!(
            [1, 2, 3, 4, 5, 6, 20].map(|n| backoff_secs(n, None)),
            [120, 240, 480, 960, 1920, 3600, 3600]
        );
        assert_eq!(backoff_secs(1, Some(900)), 900, "longer server hint wins");
        assert_eq!(
            backoff_secs(3, Some(30)),
            480,
            "a short hint never shortens backoff"
        );
        assert_eq!(backoff_secs(1, Some(99_999)), 3600);
    }

    #[test]
    fn sparse_header_snapshot_preserves_scoped_and_missing_windows() {
        let prev = Snapshot {
            observed_at: 1_000,
            allowed: Some(true),
            windows: vec![
                Window {
                    name: "five_hour".into(),
                    used_percent: 82,
                    resets_at: Some(2_000),
                    window_secs: Some(18_000),
                },
                Window {
                    name: "seven_day".into(),
                    used_percent: 35,
                    resets_at: Some(9_000),
                    window_secs: Some(604_800),
                },
            ],
            scoped: vec![ScopedWindow {
                model: "Fable".into(),
                used_percent: 50,
                resets_at: Some(9_000),
                window_secs: Some(604_800),
            }],
            threshold_window: Some("five_hour".into()),
            plan: None,
        };
        let mut rejected = Snapshot {
            observed_at: 1_010,
            allowed: Some(false),
            windows: vec![Window {
                name: "five_hour".into(),
                used_percent: 100,
                resets_at: Some(2_000),
                window_secs: Some(18_000),
            }],
            scoped: Vec::new(),
            threshold_window: Some("five_hour".into()),
            plan: None,
        };
        merge_previous_snapshot(&mut rejected, prev);
        assert_eq!(rejected.allowed, Some(false));
        assert_eq!(rejected.windows.len(), 2);
        assert_eq!(rejected.windows[0].name, "five_hour");
        assert_eq!(rejected.windows[0].used_percent, 100);
        assert_eq!(rejected.windows[1].name, "seven_day");
        assert_eq!(rejected.windows[1].used_percent, 35);
        assert_eq!(rejected.scoped.len(), 1);
        assert_eq!(rejected.scoped[0].model, "Fable");
    }

    #[test]
    fn allowed_header_snapshot_never_inherits_stale_exhausted_window_from_previous_429() {
        let prev_429 = Snapshot {
            observed_at: 1_000,
            allowed: Some(false),
            windows: vec![
                Window {
                    name: "five_hour".into(),
                    used_percent: 100,
                    resets_at: Some(2_000),
                    window_secs: Some(18_000),
                },
                Window {
                    name: "seven_day".into(),
                    used_percent: 100,
                    resets_at: Some(9_000),
                    window_secs: Some(604_800),
                },
            ],
            scoped: vec![ScopedWindow {
                model: "Fable".into(),
                used_percent: 100,
                resets_at: Some(1_050),
                window_secs: Some(604_800),
            }],
            threshold_window: Some("five_hour".into()),
            plan: None,
        };

        // 账号恢复后，200 OK 只带 five_hour（不带 seven_day），绝不能把旧 429 的 seven_day 100% 续命带过来
        let mut recovered = Snapshot {
            observed_at: 1_100,
            allowed: Some(true),
            windows: vec![Window {
                name: "five_hour".into(),
                used_percent: 10,
                resets_at: Some(2_000),
                window_secs: Some(18_000),
            }],
            scoped: Vec::new(),
            threshold_window: Some("five_hour".into()),
            plan: None,
        };
        merge_previous_snapshot(&mut recovered, prev_429.clone());
        assert_eq!(recovered.windows.len(), 1);
        assert_eq!(recovered.headroom(1_100), Some(90));
        assert!(
            recovered.scoped.is_empty(),
            "已过重置时刻的 scoped 不再延续"
        );

        // 即使 200 OK 只有 allowed=true 无窗口，也绝不继承旧的 100% 窗口
        let mut bare_allowed = Snapshot {
            observed_at: 1_100,
            allowed: Some(true),
            windows: Vec::new(),
            scoped: Vec::new(),
            threshold_window: Some("five_hour".into()),
            plan: None,
        };
        merge_previous_snapshot(&mut bare_allowed, prev_429);
        assert!(bare_allowed.windows.is_empty());
    }
}
