//! Redis journal bridges PG outages; request_id remains the PG idempotency key.
//! Capacity includes quarantined records: old bills are never evicted.
use super::state::AppState;
#[cfg(test)]
use fred::interfaces::LuaInterface;
use fred::interfaces::{HashesInterface, SortedSetsInterface};
use futures::{StreamExt, stream};
use okapi_ledger::SettlementInput;
use okapi_store::CachedScript;

const PAYLOADS: &str = "settlement:{retry}:payloads";
const ORDER: &str = "settlement:{retry}:order";
const ATTEMPTS: &str = "settlement:{retry}:attempts";
pub const QUARANTINE: &str = "settlement:{retry}:quarantine";

fn keys(state: &AppState) -> [std::borrow::Cow<'static, str>; 4] {
    #[cfg(not(test))]
    let _ = state;
    #[cfg(test)]
    if !state.flow.settlement_journal_tag.is_empty() {
        return ["payloads", "order", "attempts", "quarantine"].map(|suffix| {
            std::borrow::Cow::Owned(format!(
                "settlement:{{{}}}:{suffix}",
                state.flow.settlement_journal_tag
            ))
        });
    }
    [PAYLOADS, ORDER, ATTEMPTS, QUARANTINE].map(std::borrow::Cow::Borrowed)
}
const MAX_PAYLOAD_BYTES: usize = 262_144;
const SAVE: &str = "
local order_type=redis.call('TYPE',KEYS[2]).ok
if order_type~='none' and order_type~='zset' then return redis.error_reply('invalid settlement journal order type') end
local existing=redis.call('HEXISTS',KEYS[1],ARGV[1])
local retained=redis.call('HLEN',KEYS[1])+redis.call('HLEN',KEYS[3])
if existing==0 and (retained>=tonumber(ARGV[4]) or redis.call('HEXISTS',KEYS[3],ARGV[1])==1) then return 0 end
redis.call('HSET',KEYS[1],ARGV[1],ARGV[2])
redis.call('ZADD',KEYS[2],'NX',ARGV[3],ARGV[1])
return 1";
static SAVE_SCRIPT: CachedScript = CachedScript::new(SAVE);
static DUE_NOW_SCRIPT: CachedScript =
    CachedScript::new("return redis.call('ZADD',KEYS[1],'XX',ARGV[1],ARGV[2])");
static REMOVE_SCRIPT: CachedScript = CachedScript::new(
    "for _,id in ipairs(ARGV) do redis.call('HDEL',KEYS[1],id); redis.call('ZREM',KEYS[2],id); redis.call('HDEL',KEYS[3],id) end return 1",
);
static CLEAN_ORPHAN_SCRIPT: CachedScript = CachedScript::new(
    "if redis.call('HEXISTS',KEYS[1],ARGV[1])==0 then redis.call('ZREM',KEYS[2],ARGV[1]);redis.call('HDEL',KEYS[3],ARGV[1]) end return 1",
);
static DEFER_SCRIPT: CachedScript = CachedScript::new(
    "local n=redis.call('HINCRBY',KEYS[2],ARGV[1],1); local wait=math.min(300000,1000*2^math.min(n,9)); redis.call('ZADD',KEYS[1],tonumber(ARGV[2])+wait,ARGV[1]); return 1",
);
static QUARANTINE_SCRIPT: CachedScript = CachedScript::new(
    "local p=redis.call('HGET',KEYS[1],ARGV[1]); if p==ARGV[2] then redis.call('HSET',KEYS[3],ARGV[1],p);redis.call('HDEL',KEYS[1],ARGV[1]);redis.call('ZREM',KEYS[2],ARGV[1]);redis.call('HDEL',KEYS[4],ARGV[1]) end return 1",
);
static QUARANTINE_DIRECT_SCRIPT: CachedScript = CachedScript::new(
    "redis.call('HSET',KEYS[3],ARGV[1],ARGV[2]);redis.call('HDEL',KEYS[1],ARGV[1]);redis.call('ZREM',KEYS[2],ARGV[1]);redis.call('HDEL',KEYS[4],ARGV[1]);return 1",
);
static IS_RETAINED_SCRIPT: CachedScript = CachedScript::new(
    "if redis.call('HEXISTS',KEYS[1],ARGV[1])==1 or redis.call('HEXISTS',KEYS[2],ARGV[1])==1 then return 1 end return 0",
);

fn configured_limit(name: &str, default: i64, max: i64) -> i64 {
    okapi_store::env_config::number(name, default, |v| *v > 0 && *v <= max)
}

/// 缓存 `OKAPI_SETTLEMENT_JOURNAL_MAX` 的字符串形式，避免每笔结算都重复读取环境变量并格式化。
fn journal_max_str() -> &'static str {
    static LIMIT: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    LIMIT
        .get_or_init(|| {
            configured_limit("OKAPI_SETTLEMENT_JOURNAL_MAX", 100_000, 1_000_000).to_string()
        })
        .as_str()
}

/// 结算开始前留底的宽限期：正常落账会在此之前把它删掉，worker 只接手真正卡住或进程
/// 已退出的那些。没有宽限时 worker 每秒都会和仍在进行的结算抢同一用户锁、重复做 PG 工作，
/// 赢了还会让网关跳过渠道 key 的消费反馈（日消费上限因此少计）。
const IN_FLIGHT_GRACE_MS: i64 = 120_000;

/// 留底并立即交给 worker（网关自己的重试已失败，或调用方明确要立刻重放）。
pub async fn save(state: &AppState, input: &SettlementInput<'_>) -> anyhow::Result<()> {
    save_at(state, input, chrono::Utc::now().timestamp_millis()).await
}

/// 结算进行中的留底：宽限期过后才对 worker 可见。
pub async fn save_in_flight(state: &AppState, input: &SettlementInput<'_>) -> anyhow::Result<()> {
    let due = chrono::Utc::now()
        .timestamp_millis()
        .saturating_add(IN_FLIGHT_GRACE_MS);
    save_at(state, input, due).await
}

/// 网关自己的重试都失败了：把在途留底改为立即可接手（条目不存在时不新建）。
pub async fn due_now(state: &AppState, id: uuid::Uuid) -> anyhow::Result<()> {
    let [_, order, _, _] = keys(state);
    let _: i64 = DUE_NOW_SCRIPT
        .eval(
            state.sched.client(),
            vec![order.as_ref()],
            vec![
                chrono::Utc::now().timestamp_millis().to_string(),
                id.to_string(),
            ],
        )
        .await?;
    Ok(())
}

async fn save_at(state: &AppState, input: &SettlementInput<'_>, due_ms: i64) -> anyhow::Result<()> {
    let [payloads, order, _, quarantine] = keys(state);
    let mut payload = serde_json::to_string(input)?;
    // 诊断 trace 只用于观测、不影响金额，却是载荷里最容易膨胀的部分（长上下文、多次重试）。
    // 超限时去掉它再存：留底的目的是保住这笔账，不是保住诊断。
    if payload.len() > MAX_PAYLOAD_BYTES && input.dimensions.diagnostics.is_some() {
        let mut slim = input.clone();
        slim.dimensions.diagnostics = None;
        payload = serde_json::to_string(&slim)?;
        tracing::warn!(request_id=%input.request_id, "settlement journal dropped diagnostics to fit the payload limit");
    }
    anyhow::ensure!(
        payload.len() <= MAX_PAYLOAD_BYTES,
        "settlement journal payload too large"
    );
    let accepted: i64 = SAVE_SCRIPT
        .eval(
            state.sched.client(),
            vec![payloads.as_ref(), order.as_ref(), quarantine.as_ref()],
            vec![
                input.request_id.to_string(),
                payload,
                due_ms.to_string(),
                journal_max_str().to_owned(),
            ],
        )
        .await?;
    anyhow::ensure!(
        accepted == 1,
        "settlement journal capacity exhausted or entry quarantined"
    );
    Ok(())
}

pub async fn remove(state: &AppState, id: uuid::Uuid) -> anyhow::Result<()> {
    remove_ids(state, vec![id.to_string()]).await
}

/// 检查 `request_id` 是否仍在重试队列或隔离区中保留：供悬置预扣清扫跳过，
/// 避免 PG 故障恢复期重试退避尚未到期时提前退回预扣、打开双花与负余额窗口。
pub async fn is_retained_in_redis(
    client: &fred::clients::Client,
    id: uuid::Uuid,
) -> Result<bool, fred::error::Error> {
    let retained: i64 = IS_RETAINED_SCRIPT
        .eval(client, vec![PAYLOADS, QUARANTINE], vec![id.to_string()])
        .await?;
    Ok(retained == 1)
}

/// 遇到永久性落账错误时直接将账单载荷写入隔离区（并清理活动重试队列），禁止静默退款丢账。
pub async fn quarantine_direct(
    state: &AppState,
    input: &SettlementInput<'_>,
) -> anyhow::Result<()> {
    let [payloads, order, attempts, quarantine] = keys(state);
    let mut payload = serde_json::to_string(input)?;
    if payload.len() > MAX_PAYLOAD_BYTES && input.dimensions.diagnostics.is_some() {
        let mut slim = input.clone();
        slim.dimensions.diagnostics = None;
        payload = serde_json::to_string(&slim)?;
    }
    let _: i64 = QUARANTINE_DIRECT_SCRIPT
        .eval(
            state.sched.client(),
            vec![
                payloads.as_ref(),
                order.as_ref(),
                quarantine.as_ref(),
                attempts.as_ref(),
            ],
            vec![input.request_id.to_string(), payload],
        )
        .await?;
    Ok(())
}

async fn remove_ids(state: &AppState, ids: Vec<String>) -> anyhow::Result<()> {
    let [payloads, order, attempts, _] = keys(state);
    if ids.is_empty() {
        return Ok(());
    }
    let _: i64 = REMOVE_SCRIPT
        .eval(
            state.sched.client(),
            vec![payloads.as_ref(), order.as_ref(), attempts.as_ref()],
            ids,
        )
        .await?;
    Ok(())
}

pub async fn recover(state: &AppState) -> anyhow::Result<usize> {
    let [_, order, _, _] = keys(state);
    let batch = configured_limit("OKAPI_SETTLEMENT_RECOVERY_BATCH", 500, 10_000);
    let ids: Vec<String> = state
        .sched
        .client()
        .zrangebyscore(
            order.as_ref(),
            "-inf",
            chrono::Utc::now().timestamp_millis(),
            false,
            Some((0, batch)),
        )
        .await?;
    let results = stream::iter(ids)
        .map(|id| async move { recover_one(state, id).await })
        .buffer_unordered(8)
        .collect::<Vec<_>>()
        .await;
    let mut accepted = Vec::new();
    for result in results {
        match result {
            Ok(Some(id)) => accepted.push(id),
            Ok(None) => {}
            Err(error) => tracing::error!(%error,"settlement journal recovery deferred"),
        }
    }
    let recovered = accepted.len();
    remove_ids(state, accepted).await?;
    Ok(recovered)
}

async fn recover_one(state: &AppState, id: String) -> anyhow::Result<Option<String>> {
    let [payloads, order, attempts, _] = keys(state);
    let Some(payload): Option<String> = state.sched.client().hget(payloads.as_ref(), &id).await?
    else {
        // A concurrent save may have populated it since HGET. Check again atomically.
        let _: i64 = CLEAN_ORPHAN_SCRIPT
            .eval(
                state.sched.client(),
                vec![payloads.as_ref(), order.as_ref(), attempts.as_ref()],
                vec![id],
            )
            .await?;
        return Ok(None);
    };
    let owned: okapi_ledger::pg::OwnedSettlementInput = match serde_json::from_str::<
        okapi_ledger::pg::OwnedSettlementInput,
    >(&payload)
    {
        Ok(input) if uuid::Uuid::parse_str(&id).ok() == Some(input.request_id) => input,
        result => {
            tracing::error!(%id,error=?result.err(),"invalid settlement journal entry quarantined for repair");
            quarantine(state, &id, &payload).await?;
            return Ok(None);
        }
    };
    let input = owned.as_input();
    let result = if input.log_type == 2 {
        // 用户轮次与结算闸由 persist_success 按序获取
        state.persist_success(input.clone()).await
    } else {
        let _permit = state.flow.settle_gate.acquire().await?;
        okapi_ledger::record_settlement(&state.pg, input.clone())
            .await
            .map(|()| false)
    };
    match result {
        Ok(inserted) => {
            // 网关在这笔落账前就放弃了：各项计数照样要计入，与在线落账同一个出口。
            // 旧版本写进日志的负载没有成员 id：重放时查一次库补上
            if inserted && input.log_type == 2 {
                let mut input = input;
                if input.member_user_id.is_none() {
                    input.member_user_id =
                        okapi_store::names::api_key_member_user_id(&state.pg, input.api_key_id)
                            .await
                            .ok()
                            .flatten();
                }
                Box::pin(state.after_persisted(&input, inserted)).await;
            }
            Ok(Some(id))
        }
        Err(error) => {
            if permanent_failure(&error) {
                tracing::error!(%id,%error,"settlement journal entry requires repair; quarantined without deletion");
                quarantine(state, &id, &payload).await?;
                return Ok(None);
            }
            tracing::warn!(%id,%error,"settlement journal retry scheduled");
            defer(state, &id).await?;
            Ok(None)
        }
    }
}

pub(crate) fn permanent_failure(error: &okapi_ledger::LedgerError) -> bool {
    use okapi_ledger::LedgerError;
    match error {
        LedgerError::InvalidSettlement
        | LedgerError::ReservationConflict
        | LedgerError::InvalidHold(_)
        | LedgerError::HoldConflict => true,
        LedgerError::Sqlx(sqlx::Error::Database(error)) => error
            .code()
            .is_some_and(|code| code.starts_with("22") || code.starts_with("23")),
        _ => false,
    }
}

async fn defer(state: &AppState, id: &str) -> anyhow::Result<()> {
    let [_, order, attempts, _] = keys(state);
    let _: i64 = DEFER_SCRIPT
        .eval(
            state.sched.client(),
            vec![order.as_ref(), attempts.as_ref()],
            vec![
                id.to_owned(),
                chrono::Utc::now().timestamp_millis().to_string(),
            ],
        )
        .await?;
    Ok(())
}

async fn quarantine(state: &AppState, id: &str, payload: &str) -> anyhow::Result<()> {
    let [payloads, order, attempts, quarantine] = keys(state);
    let _: i64 = QUARANTINE_SCRIPT
        .eval(
            state.sched.client(),
            vec![
                payloads.as_ref(),
                order.as_ref(),
                quarantine.as_ref(),
                attempts.as_ref(),
            ],
            vec![id.to_owned(), payload.to_owned()],
        )
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use okapi_domain::{BillingState, Money, TokenUsage};
    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn pg_outage_journals_usage_and_replay_charges_once() {
        okapi_store::test_support::assert_isolated();
        let state = crate::build_state(
            &std::env::var("DATABASE_URL").unwrap(),
            &std::env::var("OKAPI_REDIS_URL").unwrap(),
            "journal-test",
            None,
            None,
        )
        .await
        .unwrap();
        let [payload_key, order, _, quarantine] = keys(&state);
        assert_ne!(payload_key.as_ref(), PAYLOADS);
        let suffix = uuid::Uuid::new_v4().to_string();
        let user = okapi_store::provision::create_user(&state.pg, &format!("journal-{suffix}"))
            .await
            .unwrap();
        let kid = okapi_store::provision::create_api_key(&state.pg, user, &suffix, "journal")
            .await
            .unwrap();
        okapi_ledger::operations::credit(
            &state.pg,
            &state.ledger,
            user,
            Money::from_micros(10_000),
            "adjust",
            "test",
            serde_json::json!({}),
        )
        .await
        .unwrap();
        let (channel, channel_key) = okapi_store::provision::create_channel(
            &state.pg,
            &format!("journal-channel-{suffix}"),
            "openai",
            "http://127.0.0.1:9/v1",
            "test-credential",
            &["test"],
            false,
            None,
        )
        .await
        .unwrap();
        let mut cost_snapshot = serde_json::json!({});
        crate::upstream_cost::pin(&mut cost_snapshot, channel, 1250, Money::from_micros(500));
        let id = uuid::Uuid::new_v4();
        state
            .ledger
            .reserve_for_key(
                &state.pg,
                false,
                okapi_ledger::ReserveRequest {
                    user_id: user,
                    api_key_id: kid,
                    request_id: id,
                    est: Money::from_micros(1000),
                    caps: okapi_ledger::LimitCaps::default(),
                    est_tokens: 0,
                },
                chrono::Utc::now(),
            )
            .await
            .unwrap();
        let input = SettlementInput {
            source_window: None,
            dimensions: okapi_ledger::pg::UsageDimensions::new(
                "test",
                "test",
                "/v1/chat/completions",
                "/v1/chat/completions",
            ),
            request_id: id,
            log_type: 2,
            user_id: user,
            api_key_id: kid,
            member_user_id: None,
            group_code: "default",
            model_name: "test",
            channel_id: Some(channel),
            channel_key_id: Some(channel_key),
            state: BillingState::Committed,
            usage: TokenUsage {
                prompt_tokens: 20,
                completion_tokens: 5,
                cached_tokens: 2,
                cache_write_tokens: 3,
                reasoning_tokens: 1,
                cache_read_reported: true,
                cache_write_reported: true,
                ..TokenUsage::default()
            },
            amount: Money::from_micros(500),
            original: Money::from_micros(500),
            discount: Money::ZERO,
            list_price: Money::from_micros(500),
            upstream_cost: None,
            pricing_epoch: None,
            pricing_snapshot: Some(cost_snapshot.clone()),
            latency_ms: 1,
            ttft_ms: None,
            is_stream: false,
            retry_count: 0,
            failover_count: 0,
            upstream_status: Some(200),
            error_code: None,
            upstream_request_id: None,
            node: "test\"quoted\nnode",
            sticky_layer: 0,
            client_type: "test",
            client_ip: None,
            delta_micro: -500,
            balance_after: None,
            event_type: "commit",
            pool: okapi_ledger::Pool::Wallet,
        };
        let mut unavailable = state.clone();
        unavailable.pg = sqlx::postgres::PgPoolOptions::new()
            .acquire_timeout(std::time::Duration::from_millis(100))
            .connect_lazy("postgres://test:test@127.0.0.1:9/unavailable")
            .unwrap();
        assert!(!unavailable.settle_success(input.clone()).await.unwrap());
        assert_eq!(state.ledger.balance(user).await.unwrap().as_micros(), 9000);
        let journal: String = state
            .sched
            .client()
            .hget(payload_key.as_ref(), id.to_string())
            .await
            .unwrap();
        let journal: serde_json::Value = serde_json::from_str(&journal).unwrap();
        assert_eq!(journal["usage"]["prompt_tokens"], 20);
        assert_eq!(journal["usage"]["completion_tokens"], 5);
        assert_eq!(journal["usage"]["cache_write_tokens"], 3);
        assert_eq!(journal["upstream_cost"], 625);
        assert_eq!(journal["pricing_snapshot"], cost_snapshot);
        sqlx::query("UPDATE channels SET upstream_unit_cost=$2 WHERE id=$1")
            .bind(channel)
            .bind(serde_json::json!({"relative_cost_milli":2500}))
            .execute(&state.pg)
            .await
            .unwrap();
        recover(&state).await.unwrap();
        let persisted: (Option<i64>, serde_json::Value) = sqlx::query_as(
            "SELECT upstream_cost_micro,pricing_snapshot FROM billing_records WHERE request_id=$1",
        )
        .bind(id)
        .fetch_one(&state.pg)
        .await
        .unwrap();
        assert_eq!(persisted, (Some(625), cost_snapshot));
        assert_eq!(state.ledger.balance(user).await.unwrap().as_micros(), 9500);
        save(&state, &input).await.unwrap();
        recover(&state).await.unwrap();
        assert_eq!(state.ledger.balance(user).await.unwrap().as_micros(), 9500);
        let bills: i64 =
            sqlx::query_scalar("SELECT count(*) FROM billing_records WHERE request_id=$1")
                .bind(id)
                .fetch_one(&state.pg)
                .await
                .unwrap();
        assert_eq!(bills, 1);
        let bill: (i32, i32, i32, i32, i64) = sqlx::query_as("SELECT prompt_tokens,cached_tokens,completion_tokens,reasoning_tokens,amount_micro FROM billing_records WHERE request_id=$1")
            .bind(id).fetch_one(&state.pg).await.unwrap();
        assert_eq!(bill, (20, 2, 5, 1, 500));
        let payloads: Vec<serde_json::Value> = sqlx::query_scalar(
            "SELECT payload FROM billing_outbox WHERE payload->>'request_id'=$1",
        )
        .bind(id.to_string())
        .fetch_all(&state.pg)
        .await
        .unwrap();
        assert_eq!(payloads.len(), 1);
        assert_eq!(payloads[0]["cache_write_tokens"], 3);
        assert_eq!(payloads[0]["amount_micro"], 500);
        let remaining: Option<String> = state
            .sched
            .client()
            .hget(payload_key.as_ref(), id.to_string())
            .await
            .unwrap();
        assert!(remaining.is_none());
        let poison = uuid::Uuid::new_v4().to_string();
        let _:i64=state.sched.client().eval("redis.call('HSET',KEYS[1],ARGV[1],'invalid-json');redis.call('ZADD',KEYS[2],0,ARGV[1]);return 1",vec![payload_key.as_ref(),order.as_ref()],vec![poison.clone()]).await.unwrap();
        recover(&state).await.unwrap();
        let quarantined: Option<String> = state
            .sched
            .client()
            .hget(quarantine.as_ref(), &poison)
            .await
            .unwrap();
        assert_eq!(quarantined.as_deref(), Some("invalid-json"));
        let active: Option<String> = state
            .sched
            .client()
            .hget(payload_key.as_ref(), &poison)
            .await
            .unwrap();
        assert!(active.is_none());
        let _: i64 = state
            .sched
            .client()
            .hdel(quarantine.as_ref(), &poison)
            .await
            .unwrap();

        // Valid JSON with an invalid amount must not retry forever either.
        let mut invalid = input.clone();
        invalid.request_id = uuid::Uuid::new_v4();
        invalid.amount = Money::from_micros(-1);
        save(&state, &invalid).await.unwrap();
        recover(&state).await.unwrap();
        let invalid_payload: Option<String> = state
            .sched
            .client()
            .hget(quarantine.as_ref(), invalid.request_id.to_string())
            .await
            .unwrap();
        assert!(invalid_payload.is_some());
        let _: i64 = state
            .sched
            .client()
            .hdel(quarantine.as_ref(), invalid.request_id.to_string())
            .await
            .unwrap();

        let config = fred::types::config::Config::from_url("redis://127.0.0.1:9").unwrap();
        let client = fred::prelude::Builder::from_config(config)
            .with_performance_config(|config| {
                config.default_command_timeout = std::time::Duration::from_millis(100);
            })
            .build()
            .unwrap();
        unavailable.sched = okapi_kernel::sched_redis::SchedulerRedis::new(client);
        unavailable.flow.settle_gate = std::sync::Arc::new(tokio::sync::Semaphore::new(1));
        unavailable.flow.settle_backlog =
            std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        unavailable.settlements = okapi_kernel::shutdown::Pending::default();
        let mut failed = input.clone();
        failed.request_id = uuid::Uuid::new_v4();
        failed.log_type = 5;
        failed.state = BillingState::Failed;
        failed.amount = Money::ZERO;
        failed.original = Money::ZERO;
        failed.list_price = Money::ZERO;
        failed.delta_micro = 0;
        failed.error_code = Some(okapi_api::codes::UPSTREAM_TIMEOUT);
        tokio::time::timeout(
            std::time::Duration::from_secs(3),
            unavailable.settle_write(failed),
        )
        .await
        .unwrap();
        assert_eq!(unavailable.flow.settle_gate.available_permits(), 1);
        assert_eq!(unavailable.settlements.in_flight(), 1);
        assert_eq!(
            unavailable
                .flow
                .settle_backlog
                .load(std::sync::atomic::Ordering::Relaxed),
            1
        );
    }
    /// 结算进行中的留底在宽限期内对 worker 不可见（不再与在途结算抢锁）；网关放弃后立即可接手，
    /// worker 落账时补记渠道 key 的日消费（网关已不会再做这一步）。
    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn in_flight_entries_wait_for_the_gateway_and_recovery_feeds_channel_spend() {
        okapi_store::test_support::assert_isolated();
        let state = crate::build_state(
            &std::env::var("DATABASE_URL").unwrap(),
            &std::env::var("OKAPI_REDIS_URL").unwrap(),
            "journal-grace-test",
            None,
            None,
        )
        .await
        .unwrap();
        let suffix = uuid::Uuid::new_v4().to_string();
        let user = okapi_store::provision::create_user(&state.pg, &format!("grace-{suffix}"))
            .await
            .unwrap();
        let kid = okapi_store::provision::create_api_key(&state.pg, user, &suffix, "grace")
            .await
            .unwrap();
        okapi_ledger::operations::credit(
            &state.pg,
            &state.ledger,
            user,
            Money::from_micros(10_000),
            "adjust",
            "test",
            serde_json::json!({}),
        )
        .await
        .unwrap();
        let (channel, channel_key) = okapi_store::provision::create_channel(
            &state.pg,
            &format!("grace-channel-{suffix}"),
            "openai",
            "http://127.0.0.1:9/v1",
            "test-credential",
            &["test"],
            false,
            None,
        )
        .await
        .unwrap();
        let id = uuid::Uuid::new_v4();
        state
            .ledger
            .reserve_for_key(
                &state.pg,
                false,
                okapi_ledger::ReserveRequest {
                    user_id: user,
                    api_key_id: kid,
                    request_id: id,
                    est: Money::from_micros(1000),
                    caps: okapi_ledger::LimitCaps::default(),
                    est_tokens: 0,
                },
                chrono::Utc::now(),
            )
            .await
            .unwrap();
        let input = SettlementInput {
            source_window: None,
            dimensions: okapi_ledger::pg::UsageDimensions::new(
                "test",
                "test",
                "/v1/chat/completions",
                "/v1/chat/completions",
            ),
            request_id: id,
            log_type: 2,
            user_id: user,
            api_key_id: kid,
            member_user_id: None,
            group_code: "default",
            model_name: "test",
            channel_id: Some(channel),
            channel_key_id: Some(channel_key),
            state: BillingState::Committed,
            usage: TokenUsage {
                prompt_tokens: 20,
                completion_tokens: 5,
                ..TokenUsage::default()
            },
            amount: Money::from_micros(500),
            original: Money::from_micros(500),
            discount: Money::ZERO,
            list_price: Money::from_micros(500),
            upstream_cost: None,
            pricing_epoch: None,
            pricing_snapshot: None,
            latency_ms: 1,
            ttft_ms: None,
            is_stream: false,
            retry_count: 0,
            failover_count: 0,
            upstream_status: Some(200),
            error_code: None,
            upstream_request_id: None,
            node: "test",
            sticky_layer: 0,
            client_type: "test",
            client_ip: None,
            delta_micro: -500,
            balance_after: None,
            event_type: "commit",
            pool: okapi_ledger::Pool::Wallet,
        };
        save_in_flight(&state, &input).await.unwrap();
        assert_eq!(
            recover(&state).await.unwrap(),
            0,
            "still owned by the gateway"
        );
        let bills: i64 =
            sqlx::query_scalar("SELECT count(*) FROM billing_records WHERE request_id=$1")
                .bind(id)
                .fetch_one(&state.pg)
                .await
                .unwrap();
        assert_eq!(bills, 0);

        due_now(&state, id).await.unwrap();
        assert_eq!(recover(&state).await.unwrap(), 1);
        assert_eq!(state.ledger.balance(user).await.unwrap().as_micros(), 9500);
        assert_eq!(state.sched.channel_key_spend_get(channel_key).await, 500);
    }

    #[tokio::test]
    async fn journal_capacity_keeps_existing_payloads() {
        okapi_store::test_support::assert_isolated();
        let client = okapi_store::connect_redis(&std::env::var("OKAPI_REDIS_URL").unwrap())
            .await
            .unwrap();
        let suffix = uuid::Uuid::new_v4();
        let keys = vec![
            format!("settlement:{{test-{suffix}}}:payloads"),
            format!("settlement:{{test-{suffix}}}:order"),
            format!("settlement:{{test-{suffix}}}:quarantine"),
        ];
        for (id, expected) in [("a", 1), ("b", 0), ("a", 1)] {
            let result: i64 = client
                .eval(SAVE, keys.clone(), vec![id, "payload", "0", "1"])
                .await
                .unwrap();
            assert_eq!(result, expected);
        }
        let payload: Option<String> = client.hget(&keys[0], "a").await.unwrap();
        assert_eq!(payload.as_deref(), Some("payload"));
        let _: i64 = fred::interfaces::KeysInterface::del(&client, keys)
            .await
            .unwrap();
    }
}
