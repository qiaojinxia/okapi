//! PG 记账：billing_records + billing_events + 余额快照 + outbox，单事务。

use crate::error::LedgerError;
use crate::redis::Pool;
use okapi_domain::{BillingState, Money, TokenUsage};
use sqlx::PgPool;
use uuid::Uuid;

/// 统计维度独立于计费模型；空值表示未采集，禁止用计费名冒充请求或上游名。
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct UsageDimensions {
    pub requested_model: String,
    pub upstream_model: String,
    pub endpoint: String,
    pub upstream_endpoint: String,
    /// Bounded request diagnostics; absent on historical/replayed legacy records.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diagnostics: Option<serde_json::Value>,
}

impl UsageDimensions {
    pub fn new(requested: &str, upstream: &str, endpoint: &str, upstream_endpoint: &str) -> Self {
        Self {
            requested_model: requested.into(),
            upstream_model: upstream.into(),
            endpoint: endpoint.into(),
            upstream_endpoint: upstream_endpoint.into(),
            diagnostics: None,
        }
    }

    #[must_use]
    pub fn with_diagnostics(mut self, diagnostics: Option<serde_json::Value>) -> Self {
        self.diagnostics = diagnostics;
        self
    }
}

/// 一笔请求的结算输入（终态写入）。
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct SettlementInput<'a> {
    pub dimensions: UsageDimensions,
    pub request_id: Uuid,
    /// 1充值 2消费 3管理 4系统 5错误 6退款 7登录。
    pub log_type: i16,
    pub user_id: i64,
    pub api_key_id: i64,
    /// 团队 key 上实际发起请求的成员（`api_keys.member_user_id`）；不入库，只给落账后的成员消费计数用。
    pub member_user_id: Option<i64>,
    pub group_code: &'a str,
    pub model_name: &'a str,
    pub channel_id: Option<i64>,
    pub channel_key_id: Option<i64>,
    pub state: BillingState,
    pub usage: TokenUsage,
    pub amount: Money,
    pub original: Money,
    pub discount: Money,
    /// 官方价（乘分组倍率前；`Quote::list_price`）——上游成本 = 官方价 × 渠道相对成本系数。
    /// 失败 / 退款记录为零。
    pub list_price: Money,
    /// 上游成本（§11.18）：由 `settle_write` 按渠道 `relative_cost_milli` 折算后填入；
    /// None = 无渠道（未选路即失败）或无法折算，CH 侧记 0 且不计入毛利分母。
    pub upstream_cost: Option<Money>,
    pub pricing_epoch: Option<i64>,
    pub pricing_snapshot: Option<serde_json::Value>,
    pub latency_ms: i32,
    pub ttft_ms: Option<i32>,
    pub is_stream: bool,
    pub retry_count: i16,
    pub failover_count: i16,
    pub upstream_status: Option<i16>,
    #[serde(borrow)]
    pub error_code: Option<&'a str>,
    #[serde(borrow)]
    pub upstream_request_id: Option<&'a str>,
    /// 处理节点（gateway 实例名）。
    pub node: &'a str,
    /// 粘性命中层：0 无 / 1 response_id / 2 session / 3 打分（docs/database.md §1.5）。
    pub sticky_layer: i16,
    /// UA 识别的客户端类型（#5277）。
    pub client_type: &'a str,
    /// 客户端 IP（CDN 头按序解析，§14.2；统计列）。
    /// 来源 IP（§14.2 信任闸判定后的值）。**PG 与 CH 两处都要落**：此前只进了 outbox
    /// 载荷（→ CH），`billing_records.client_ip` 这一列建了却从没写过，永远是 NULL——
    /// 没接 ClickHouse 的部署因此完全查不到来源 IP，而 docs/database.md 写的是「PG + CH」。
    #[serde(borrow)]
    pub client_ip: Option<&'a str>,
    /// 余额净变动（消费 = −amount；退款/失败 = 0），billing_events 锚点。
    pub delta_micro: i64,
    pub balance_after: Option<Money>,
    /// commit | refund。
    pub event_type: &'a str,
    /// 这笔由哪个池付（IMPLEMENTATION §11.28）：records / events / outbox 三处同写；
    /// `users.balance_micro` 快照只随钱包池动。
    pub pool: Pool,
    /// Immutable subscription window selected at admission; None for wallet/legacy.
    pub source_window: Option<String>,
}

/// Owned journal payload; quoted/escaped metadata must survive JSON replay.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct OwnedSettlementInput {
    pub dimensions: UsageDimensions,
    pub request_id: Uuid,
    /// 1充值 2消费 3管理 4系统 5错误 6退款 7登录。
    pub log_type: i16,
    pub user_id: i64,
    pub api_key_id: i64,
    /// 旧版本写进重试日志的负载没有这个字段：按 None 读（重放时再查一次库）。
    #[serde(default)]
    /// 团队 key 上实际发起请求的成员（`api_keys.member_user_id`）；不入库，只给落账后的成员消费计数用。
    pub member_user_id: Option<i64>,
    pub group_code: String,
    pub model_name: String,
    pub channel_id: Option<i64>,
    pub channel_key_id: Option<i64>,
    pub state: BillingState,
    pub usage: TokenUsage,
    pub amount: Money,
    pub original: Money,
    pub discount: Money,
    /// 官方价（乘分组倍率前；`Quote::list_price`）——上游成本 = 官方价 × 渠道相对成本系数。
    /// 失败 / 退款记录为零。
    pub list_price: Money,
    /// 上游成本（§11.18）：由 `settle_write` 按渠道 `relative_cost_milli` 折算后填入；
    /// None = 无渠道（未选路即失败）或无法折算，CH 侧记 0 且不计入毛利分母。
    pub upstream_cost: Option<Money>,
    pub pricing_epoch: Option<i64>,
    pub pricing_snapshot: Option<serde_json::Value>,
    pub latency_ms: i32,
    pub ttft_ms: Option<i32>,
    pub is_stream: bool,
    pub retry_count: i16,
    pub failover_count: i16,
    pub upstream_status: Option<i16>,
    pub error_code: Option<String>,
    pub upstream_request_id: Option<String>,
    /// 处理节点（gateway 实例名）。
    pub node: String,
    /// 粘性命中层：0 无 / 1 response_id / 2 session / 3 打分（docs/database.md §1.5）。
    pub sticky_layer: i16,
    /// UA 识别的客户端类型（#5277）。
    pub client_type: String,
    /// 客户端 IP（CDN 头按序解析，§14.2；统计列）。
    /// 来源 IP（§14.2 信任闸判定后的值）。**PG 与 CH 两处都要落**：此前只进了 outbox
    /// 载荷（→ CH），`billing_records.client_ip` 这一列建了却从没写过，永远是 NULL——
    /// 没接 ClickHouse 的部署因此完全查不到来源 IP，而 docs/database.md 写的是「PG + CH」。
    pub client_ip: Option<String>,
    /// 余额净变动（消费 = −amount；退款/失败 = 0），billing_events 锚点。
    pub delta_micro: i64,
    pub balance_after: Option<Money>,
    /// commit | refund。
    pub event_type: String,
    /// 这笔由哪个池付（IMPLEMENTATION §11.28）：records / events / outbox 三处同写；
    /// `users.balance_micro` 快照只随钱包池动。
    pub pool: Pool,
    /// Immutable subscription window selected at admission; None for wallet/legacy.
    pub source_window: Option<String>,
}

impl From<SettlementInput<'_>> for OwnedSettlementInput {
    fn from(input: SettlementInput<'_>) -> Self {
        Self {
            dimensions: input.dimensions,
            request_id: input.request_id,
            log_type: input.log_type,
            user_id: input.user_id,
            api_key_id: input.api_key_id,
            member_user_id: input.member_user_id,
            group_code: input.group_code.to_owned(),
            model_name: input.model_name.to_owned(),
            channel_id: input.channel_id,
            channel_key_id: input.channel_key_id,
            state: input.state,
            usage: input.usage,
            amount: input.amount,
            original: input.original,
            discount: input.discount,
            list_price: input.list_price,
            upstream_cost: input.upstream_cost,
            pricing_epoch: input.pricing_epoch,
            pricing_snapshot: input.pricing_snapshot,
            latency_ms: input.latency_ms,
            ttft_ms: input.ttft_ms,
            is_stream: input.is_stream,
            retry_count: input.retry_count,
            failover_count: input.failover_count,
            upstream_status: input.upstream_status,
            error_code: input.error_code.map(str::to_owned),
            upstream_request_id: input.upstream_request_id.map(str::to_owned),
            node: input.node.to_owned(),
            sticky_layer: input.sticky_layer,
            client_type: input.client_type.to_owned(),
            client_ip: input.client_ip.map(str::to_owned),
            delta_micro: input.delta_micro,
            balance_after: input.balance_after,
            event_type: input.event_type.to_owned(),
            pool: input.pool,
            source_window: input.source_window,
        }
    }
}

impl OwnedSettlementInput {
    pub fn as_input(&self) -> SettlementInput<'_> {
        SettlementInput {
            dimensions: self.dimensions.clone(),
            request_id: self.request_id,
            log_type: self.log_type,
            user_id: self.user_id,
            api_key_id: self.api_key_id,
            member_user_id: self.member_user_id,
            group_code: self.group_code.as_str(),
            model_name: self.model_name.as_str(),
            channel_id: self.channel_id,
            channel_key_id: self.channel_key_id,
            state: self.state,
            usage: self.usage,
            amount: self.amount,
            original: self.original,
            discount: self.discount,
            list_price: self.list_price,
            upstream_cost: self.upstream_cost,
            pricing_epoch: self.pricing_epoch,
            pricing_snapshot: self.pricing_snapshot.clone(),
            latency_ms: self.latency_ms,
            ttft_ms: self.ttft_ms,
            is_stream: self.is_stream,
            retry_count: self.retry_count,
            failover_count: self.failover_count,
            upstream_status: self.upstream_status,
            error_code: self.error_code.as_deref(),
            upstream_request_id: self.upstream_request_id.as_deref(),
            node: self.node.as_str(),
            sticky_layer: self.sticky_layer,
            client_type: self.client_type.as_str(),
            client_ip: self.client_ip.as_deref(),
            delta_micro: self.delta_micro,
            balance_after: self.balance_after,
            event_type: self.event_type.as_str(),
            pool: self.pool,
            source_window: self.source_window.clone(),
        }
    }
}

/// `record_settlement` 的 advisory lock 命名空间（"SETL"）。
pub(crate) const SETTLEMENT_LOCK_NS: i32 = 0x5345_544C;

pub(crate) fn token_i32(v: u32) -> Result<i32, LedgerError> {
    // Never persist a clamped count while outbox and usage_details keep the original.
    i32::try_from(v).map_err(|_| LedgerError::InvalidSettlement)
}

/// 单事务落账（IMPLEMENTATION §2.2 步骤 13：记录 + 事件 + 快照列 + outbox）。
///
/// 幂等：同一 request_id 已有记录即整笔跳过（docs/database.md §1.5）。分区表给不了
/// request_id 唯一约束，而调用方 `settle_write` 会在失败后重试——COMMIT 已成功但回包
/// 丢失的那一次重试若真写进去，事件流就多一笔 −amount，对账修复还会照着它把 Redis 也
/// 改成双扣。
///
/// 光有 EXISTS 不够：READ COMMITTED 下两个并发事务会同时看到"不存在"、各写一遍。
/// 所以先拿以 request_id 为键的事务级 advisory lock，同一笔的并发结算在 PG 内串行，
/// 后到的一方必然看见前者已提交的记录。此前 PG 自己不设防，只靠"Redis commit 闸只放行
/// 一次"——而超时重试可能与服务端仍在执行的上一次并发，溢出重放（`settle_write`）也会与
/// 网关自己的重试并发。
// 五条 SQL 的直线事务，拆分会破坏事务边界的可读性
#[allow(clippy::too_many_lines)]
pub async fn record_settlement(
    pool: &PgPool,
    input: SettlementInput<'_>,
) -> Result<(), LedgerError> {
    let mut tx = pool.begin().await?;
    record_settlement_in_tx(&mut tx, input).await?;
    tx.commit().await?;
    Ok(())
}

/// 上游请求 id 来自上游响应头 / 任务 id，长度不受我们控制，而列是 `varchar(128)`：超长会让 INSERT 报
/// 22001、整笔结算被当永久失败隔离——一个超长响应头就能让成功请求的账单丢失。按字符截到 128。
pub(crate) fn bounded_upstream_id(id: &str) -> &str {
    id.char_indices().nth(128).map_or(id, |(cut, _)| &id[..cut])
}

/// 构造 `usage_details`、`event_payload`、`outbox_payload` 三份 JSON，供单笔落账与微批落账共享，保证零口径漂移。
#[allow(clippy::too_many_lines)]
pub(crate) fn build_settlement_payloads(
    input: &SettlementInput<'_>,
) -> Result<(serde_json::Value, serde_json::Value, serde_json::Value), LedgerError> {
    let (input_unit, input_characters) = input_units(input.usage, input.pricing_snapshot.as_ref())?;
    let usage_details = serde_json::json!({
        "tokens": input.usage,
        "input_unit": input_unit,
        "input_characters": input_characters,
        "prompt_source": input.usage.prompt_source(),
        "completion_source": input.usage.completion_source(),
        "requested_model": input.dimensions.requested_model,
        "endpoint": input.dimensions.endpoint,
        "diagnostics": input.dimensions.diagnostics,
    });
    let event_payload = serde_json::json!({
        "model": input.model_name,
        "requested_model": input.dimensions.requested_model,
        "upstream_model": input.dimensions.upstream_model,
        "endpoint": input.dimensions.endpoint,
        "upstream_endpoint": input.dimensions.upstream_endpoint,
        "billing_type": input.pricing_snapshot.as_ref().and_then(|s| s.get("mode")).and_then(serde_json::Value::as_str),
        "upstream_cost_known": input.upstream_cost.is_some(),
        "amount_micro": input.amount.as_micros(),
        "source_window": input.source_window,
        "error_code": input.error_code,
    });
    let outbox_payload = with_request_diagnostics(
        with_usage_source(
            serde_json::json!({
                "request_id": input.request_id,
                "user_id": input.user_id,
                "api_key_id": input.api_key_id,
                "group": input.group_code,
                "model": input.model_name,
                "requested_model": input.dimensions.requested_model,
                "upstream_model": input.dimensions.upstream_model,
                "endpoint": input.dimensions.endpoint,
                "upstream_endpoint": input.dimensions.upstream_endpoint,
                "billing_type": input.pricing_snapshot.as_ref().and_then(|s| s.get("mode")).and_then(serde_json::Value::as_str),
                "upstream_cost_known": input.upstream_cost.is_some(),
                "channel_id": input.channel_id,
                "channel_key_id": input.channel_key_id,
                "log_type": input.log_type,
                "status": input.state.as_i16(),
                "prompt_tokens": input.usage.prompt_tokens,
                "cached_tokens": input.usage.cached_tokens,
                "cache_write_tokens": input.usage.cache_write_tokens,
                "cache_read_reported": input.usage.cache_read_reported,
                "cache_write_reported": input.usage.cache_write_reported,
                "completion_tokens": input.usage.completion_tokens,
                "reasoning_tokens": input.usage.reasoning_tokens,
                "amount_micro": input.amount.as_micros(),
                "original_amount_micro": input.original.as_micros(),
                "discount_micro": input.discount.as_micros(),
                "upstream_cost_micro": input.upstream_cost.map_or(0, Money::as_micros),
                "pricing_epoch": input.pricing_epoch,
                "ratio_snapshot": input.pricing_snapshot.as_ref().map(std::string::ToString::to_string).unwrap_or_default(),
                "latency_ms": input.latency_ms,
                "ttft_ms": input.ttft_ms,
                "is_stream": input.is_stream,
                "retry_count": input.retry_count,
                "failover_count": input.failover_count,
                "error_code": input.error_code,
                "upstream_status": input.upstream_status,
                "upstream_request_id": input.upstream_request_id.map(bounded_upstream_id),
                "node": input.node,
                "sticky_layer": input.sticky_layer,
                "client_type": input.client_type,
                "client_ip": input.client_ip,
                "pool": input.pool.as_i16(),
            }),
            input.usage,
            input_unit,
            input_characters,
        ),
        input.dimensions.diagnostics.as_ref(),
    );
    Ok((usage_details, event_payload, outbox_payload))
}

/// Result of the single-CTE settlement write inside a transaction.
pub(crate) struct SettlementWrite {
    pub inserted: bool,
    pub has_other_pending: bool,
}

/// Allows a durable task result and its ledger entry to share one commit.
/// The caller must commit/rollback; false means the request was already recorded.
pub async fn record_settlement_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    input: SettlementInput<'_>,
) -> Result<bool, LedgerError> {
    Ok(record_settlement_with_sync_in_tx(tx, input, false)
        .await?
        .inserted)
}

/// 从一批请求 ID 中提取保守的 `billing_records.created_at` 下界（仅当全部 ID 均为合理时间窗内的 UUIDv7）。
/// 向前回退 1 天覆盖跨节点时钟偏移与跨零点重试；只要存在任意非 UUIDv7（如旧测试 UUIDv4）即返回 `None` 保持全分区扫描。
pub(crate) fn uuid_v7_created_since(ids: &[Uuid]) -> Option<chrono::DateTime<chrono::Utc>> {
    const MIN_UNIX_SECS: i64 = 1_577_836_800; // 2020-01-01T00:00:00Z
    if ids.is_empty() {
        return None;
    }
    let max_unix_secs = chrono::Utc::now().timestamp().saturating_add(3_600);
    let mut min_ts: Option<chrono::DateTime<chrono::Utc>> = None;
    for id in ids {
        if id.get_version() != Some(uuid::Version::SortRand) {
            return None;
        }
        let (secs, nanos) = id.get_timestamp()?.to_unix();
        let secs = i64::try_from(secs).ok()?;
        if !(MIN_UNIX_SECS..=max_unix_secs).contains(&secs) {
            return None;
        }
        let dt = chrono::DateTime::from_timestamp(secs, nanos)?;
        min_ts = Some(min_ts.map_or(dt, |cur| cur.min(dt)));
    }
    min_ts.map(|ts| ts - chrono::Duration::days(1))
}

macro_rules! settlement_cte_sql {
    ($existing_predicate:literal) => {
        concat!(
            r"
        WITH existing AS (
            SELECT EXISTS(
                ",
            $existing_predicate,
            r"
            ) AS present
        ),
        ins_record AS (
            INSERT INTO billing_records (
                request_id, upstream_request_id, log_type, user_id, api_key_id,
                group_code, model_name, channel_id, channel_key_id, status,
                prompt_tokens, cached_tokens, completion_tokens, reasoning_tokens,
                amount_micro, original_amount_micro, discount_micro,
                pricing_epoch, pricing_snapshot,
                latency_ms, ttft_ms, is_stream, retry_count, failover_count,
                upstream_status, error_code, node, sticky_layer, client_type,
                upstream_cost_micro, client_ip, pool, usage_details, source_window
            )
            SELECT
                $1, $2, $3, $4, $5,
                $6, $7, $8, $9, $10,
                $11, $12, $13, $14,
                $15, $16, $17,
                $18, $19,
                $20, $21, $22, $23, $24,
                $25, $26, $27, $28, $29,
                -- client_ip 是 INET。写成 $31::text::inet 而非 $31::inet：后者会让 PG 把入参
                -- 类型报成 inet，sqlx 就要求打开 ipnetwork feature——为一列拉一整套网络类型
                -- 不值当。先按 text 绑定再转，值只可能来自 `clients::client_ip`（已 parse 过）。
                $30, $31::text::inet, $32, $33, $34
            FROM existing
            WHERE NOT existing.present
            RETURNING 1
        ),
        ins_event AS (
            INSERT INTO billing_events (
                user_id, request_id, event_type, delta_micro, balance_after_micro, payload, actor, pool
            )
            SELECT $4, $1, $35, $36, $37, $38, 'system:gateway', $32
            FROM existing
            WHERE NOT existing.present
            RETURNING 1
        ),
        upd_user AS (
            UPDATE users
               SET balance_micro = balance_micro + $36,
                   updated_at = now()
              FROM existing
             WHERE users.id = $4
               AND NOT existing.present
               AND $32 = 0::smallint
            RETURNING 1
        ),
        upd_key AS (
            UPDATE api_keys
               SET used_micro = used_micro + $15,
                   last_used_at = now()
              FROM existing
             WHERE api_keys.id = $5
               AND NOT existing.present
            RETURNING 1
        ),
        ins_outbox AS (
            INSERT INTO billing_outbox (topic, payload)
            SELECT 'billing.completed', $39
              FROM existing
             WHERE NOT existing.present
            RETURNING 1
        ),
        ins_sync AS (
            INSERT INTO billing_sync (request_id, user_id, api_key_id, amount_micro, pool, source_window)
            SELECT $1, $4, $5, $15, $32, $34
              FROM existing
             WHERE NOT existing.present
               AND $40::boolean
            RETURNING 1
        )
        SELECT existing.present,
               (SELECT count(*) FROM upd_user) AS user_rows,
               (SELECT count(*) FROM upd_key) AS key_rows,
               CASE WHEN $40::boolean AND NOT existing.present THEN
                   EXISTS(SELECT 1 FROM billing_sync WHERE user_id = $4 AND request_id <> $1)
                   OR EXISTS(SELECT 1 FROM balance_holds WHERE user_id = $4 AND state = 'closing')
                   OR EXISTS(SELECT 1 FROM fund_transfers WHERE user_id = $4 AND cleaned_at IS NULL)
                   OR EXISTS(SELECT 1 FROM subscription_sync WHERE user_id = $4)
               ELSE true END AS has_other_pending
          FROM existing
        "
        )
    };
}

const SETTLEMENT_SQL_PRUNED: &str = settlement_cte_sql!(
    "SELECT 1 FROM billing_financial_records WHERE request_id = $1 AND created_at >= $41"
);
const SETTLEMENT_SQL_UNBOUNDED: &str =
    settlement_cte_sql!("SELECT 1 FROM billing_financial_records WHERE request_id = $1");

/// Same single-CTE write as [`record_settlement_in_tx`], optionally folding the
/// `billing_sync` intent row and pending-queue probe into the same round trip so
/// `sync::record` holds row locks for one fewer RTT and can skip redundant probes.
#[allow(clippy::too_many_lines)]
pub(crate) async fn record_settlement_with_sync_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    input: SettlementInput<'_>,
    insert_billing_sync: bool,
) -> Result<SettlementWrite, LedgerError> {
    let (usage_details, event_payload, outbox_payload) = build_settlement_payloads(&input)?;
    // 两参形式与单参 bigint 形式的锁互不相撞（sqlx 迁移锁用的是单参）；
    // 不同 request_id 撞上同一个 hashtext 只是短暂串行，不影响正确性
    okapi_store::history::read_and_xact_lock(tx, SETTLEMENT_LOCK_NS, &input.request_id.to_string())
        .await?;

    let pruned_since = uuid_v7_created_since(&[input.request_id]);
    let sql = if pruned_since.is_some() {
        SETTLEMENT_SQL_PRUNED
    } else {
        SETTLEMENT_SQL_UNBOUNDED
    };
    let mut query = sqlx::query_as::<_, (bool, i64, i64, bool)>(sql)
        .bind(input.request_id)
        .bind(input.upstream_request_id.map(bounded_upstream_id))
        .bind(input.log_type)
        .bind(input.user_id)
        .bind(input.api_key_id)
        .bind(input.group_code)
        .bind(input.model_name)
        .bind(input.channel_id)
        .bind(input.channel_key_id)
        .bind(input.state.as_i16())
        .bind(token_i32(input.usage.prompt_tokens)?)
        .bind(token_i32(input.usage.cached_tokens)?)
        .bind(token_i32(input.usage.completion_tokens)?)
        .bind(token_i32(input.usage.reasoning_tokens)?)
        .bind(input.amount.as_micros())
        .bind(input.original.as_micros())
        .bind(input.discount.as_micros())
        .bind(input.pricing_epoch)
        .bind(&input.pricing_snapshot)
        .bind(input.latency_ms)
        .bind(input.ttft_ms)
        .bind(input.is_stream)
        .bind(input.retry_count)
        .bind(input.failover_count)
        .bind(input.upstream_status)
        .bind(input.error_code)
        .bind(input.node)
        .bind(input.sticky_layer)
        .bind(input.client_type)
        .bind(input.upstream_cost.map(Money::as_micros))
        .bind(input.client_ip)
        .bind(input.pool.as_i16())
        .bind(usage_details)
        .bind(&input.source_window)
        .bind(input.event_type)
        .bind(input.delta_micro)
        .bind(input.balance_after.map(Money::as_micros))
        .bind(event_payload)
        .bind(outbox_payload)
        .bind(insert_billing_sync);
    if let Some(since) = pruned_since {
        query = query.bind(since);
    }
    let (already_recorded, user_rows, key_rows, has_other_pending) =
        query.fetch_one(&mut **tx).await?;

    if already_recorded {
        tracing::warn!(request_id = %input.request_id, "结算重放：request_id 已落账，跳过");
        return Ok(SettlementWrite {
            inserted: false,
            has_other_pending: true,
        });
    }
    // 钱包余额快照列（展示用；真理源 = 事件流，M2 reconciler 校准）。订阅池不落 PG 快照。
    // 两条快照 UPDATE 都必须命中一行：应用不硬删用户与 key，命中 0 行只能是库被绕过应用改过。
    // 整笔回滚并报 InvalidSettlement（重试日志按永久失败隔离待修），不留下事件与快照对不上的账。
    if input.pool == Pool::Wallet && user_rows != 1 {
        tracing::error!(user_id = input.user_id, request_id = %input.request_id, "settlement user row missing");
        return Err(LedgerError::InvalidSettlement);
    }
    if key_rows != 1 {
        tracing::error!(api_key_id = input.api_key_id, request_id = %input.request_id, "settlement api key row missing");
        return Err(LedgerError::InvalidSettlement);
    }

    Ok(SettlementWrite {
        inserted: true,
        has_other_pending,
    })
}

mod refunds;
pub use refunds::{AdminRefund, admin_refund, admin_refund_in_tx};

/// 订阅池事件（`sub_grant` / `sub_reset` / `sub_expire`，pool=1）：只记事件，**不动**
/// `users.balance_micro`（那是钱包快照）。`delta` = `sub_set` 前后差；Redis 侧由调用方先做。
pub async fn record_sub_event<'e, E>(
    executor: E,
    user_id: i64,
    delta: Money,
    balance_after: Money,
    event_type: &str,
    actor: &str,
    payload: serde_json::Value,
) -> Result<(), LedgerError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    sqlx::query!(
        r#"
        INSERT INTO billing_events (user_id, request_id, event_type, delta_micro, balance_after_micro, payload, actor, pool)
        VALUES ($1, NULL, $2, $3, $4, $5, $6, 1)
        "#,
        user_id,
        event_type,
        delta.as_micros(),
        balance_after.as_micros(),
        payload,
        actor
    )
    .execute(executor)
    .await?;
    Ok(())
}

/// 充值/调整入账（PG 侧：事件 + 快照列；Redis 侧由调用方走 BalanceLedger::credit）。
pub async fn record_credit(
    pool: &PgPool,
    user_id: i64,
    amount: Money,
    event_type: &str,
    actor: &str,
    payload: serde_json::Value,
) -> Result<(), LedgerError> {
    let mut tx = pool.begin().await?;
    record_credit_in_tx(&mut tx, user_id, amount, event_type, actor, payload).await?;
    tx.commit().await?;
    Ok(())
}

/// Event and snapshot participate in the caller's transaction on its locked connection.
pub async fn record_credit_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user_id: i64,
    amount: Money,
    event_type: &str,
    actor: &str,
    payload: serde_json::Value,
) -> Result<(), LedgerError> {
    sqlx::query!(
        r#"
        INSERT INTO billing_events (user_id, request_id, event_type, delta_micro, balance_after_micro, payload, actor)
        VALUES ($1, NULL, $2, $3, NULL, $4, $5)
        "#,
        user_id,
        event_type,
        amount.as_micros(),
        payload,
        actor
    )
    .execute(&mut **tx)
    .await?;
    let updated = sqlx::query!(
        r#"UPDATE users SET balance_micro = balance_micro + $2, updated_at = now() WHERE id = $1"#,
        user_id,
        amount.as_micros()
    )
    .execute(&mut **tx)
    .await?;
    if updated.rows_affected() != 1 {
        return Err(LedgerError::UserNotFound);
    }
    Ok(())
}

fn input_units(
    usage: TokenUsage,
    snapshot: Option<&serde_json::Value>,
) -> Result<(&'static str, Option<u32>), LedgerError> {
    let unit = snapshot.and_then(|s| s.get("input_unit"));
    let characters = snapshot.and_then(|s| s.get("input_characters"));
    match unit.and_then(serde_json::Value::as_str) {
        Some("characters") => {
            let count = characters
                .and_then(serde_json::Value::as_u64)
                .and_then(|n| u32::try_from(n).ok())
                .ok_or(LedgerError::InvalidSettlement)?;
            if usage != TokenUsage::default() {
                return Err(LedgerError::InvalidSettlement);
            }
            Ok(("characters", Some(count)))
        }
        None | Some("tokens")
            if unit.is_none_or(|v| v.is_null() || v.is_string())
                && characters.is_none_or(serde_json::Value::is_null) =>
        {
            // Empty usage on a per-call or media response is not evidence of a Token unit.
            // Explicit Token metadata or any observed Token axis retains the unit.
            let known = unit.and_then(serde_json::Value::as_str) == Some("tokens")
                || usage.upstream_usage.is_some_and(|u| {
                    u.prompt_tokens.is_some()
                        || u.completion_tokens.is_some()
                        || usage.total_raw() > 0
                })
                || usage.cache_read_reported
                || usage.cache_write_reported
                || usage.cache_write_5m_tokens.is_some()
                || usage.cache_write_1h_tokens.is_some()
                || usage
                    .reported_details
                    .is_some_and(|d| d != okapi_domain::TokenDetailsReported::default());
            Ok((if known { "tokens" } else { "" }, None))
        }
        _ => Err(LedgerError::InvalidSettlement),
    }
}

fn with_request_diagnostics(
    mut payload: serde_json::Value,
    diagnostics: Option<&serde_json::Value>,
) -> serde_json::Value {
    if let Some(diagnostics) = diagnostics {
        payload["diagnostics"] = diagnostics.clone();
    }
    payload
}

fn with_usage_source(
    mut payload: serde_json::Value,
    usage: TokenUsage,
    input_unit: &str,
    input_characters: Option<u32>,
) -> serde_json::Value {
    payload["input_unit"] = input_unit.into();
    payload["input_characters"] = serde_json::json!(input_characters);
    payload["reported_details"] = serde_json::json!(usage.reported_details);
    payload["server_tool_usage"] = serde_json::json!(usage.server_tool_usage);
    payload["cache_read_modalities"] = serde_json::json!(usage.cache_read_modalities);
    payload["cache_write_modalities"] = serde_json::json!(usage.cache_write_modalities);
    payload["audio_prompt_tokens"] = usage.audio_prompt_tokens.into();
    payload["image_prompt_tokens"] = usage.image_prompt_tokens.into();
    payload["audio_completion_tokens"] = usage.audio_completion_tokens.into();
    payload["image_completion_tokens"] = usage.image_completion_tokens.into();
    payload["cache_write_5m_tokens"] = serde_json::json!(usage.cache_write_5m_tokens);
    payload["cache_write_1h_tokens"] = serde_json::json!(usage.cache_write_1h_tokens);
    payload["upstream_usage"] = serde_json::json!(usage.upstream_usage);
    payload["prompt_source"] = usage.prompt_source().into();
    payload["completion_source"] = usage.completion_source().into();
    payload
}

#[cfg(test)]
mod unit_tests {
    use super::input_units;
    use okapi_domain::{TokenUsage, UpstreamTokenCounts};
    use serde_json::json;

    #[test]
    fn legacy_dimensions_replay_without_diagnostics_and_new_metadata_roundtrips() {
        let legacy = json!({"requested_model":"alias","upstream_model":"provider-model","endpoint":"/v1/chat/completions","upstream_endpoint":"/v1/chat/completions"});
        let dimensions: super::UsageDimensions = serde_json::from_value(legacy.clone()).unwrap();
        assert!(dimensions.diagnostics.is_none());
        assert_eq!(serde_json::to_value(&dimensions).unwrap(), legacy);
        let metadata = json!({"error_message":"quoted \"value\"","request_failed":true});
        let dimensions = dimensions.with_diagnostics(Some(metadata.clone()));
        let replayed: super::UsageDimensions =
            serde_json::from_value(serde_json::to_value(dimensions).unwrap()).unwrap();
        assert_eq!(replayed.diagnostics, Some(metadata));
        assert_eq!(replayed.requested_model, "alias");
    }

    #[test]
    fn character_units_keep_known_zero_and_u32_boundary() {
        for count in [0, 11, u32::MAX] {
            let snapshot = json!({"input_unit":"characters", "input_characters":count});
            assert_eq!(
                input_units(TokenUsage::default(), Some(&snapshot)).unwrap(),
                ("characters", Some(count))
            );
        }
        assert_eq!(
            input_units(TokenUsage::default(), None).unwrap(),
            ("", None)
        );
        let zero = TokenUsage {
            upstream_usage: Some(UpstreamTokenCounts {
                prompt_tokens: Some(0),
                completion_tokens: Some(0),
            }),
            ..Default::default()
        };
        assert_eq!(input_units(zero, None).unwrap(), ("tokens", None));
        let missing = TokenUsage {
            upstream_usage: Some(UpstreamTokenCounts::default()),
            ..Default::default()
        };
        assert_eq!(input_units(missing, None).unwrap(), ("", None));
        let legacy = TokenUsage {
            prompt_tokens: 11,
            ..Default::default()
        };
        assert_eq!(
            input_units(legacy, None).unwrap(),
            ("", None),
            "a legacy count may contain characters; quantity alone proves no unit"
        );
        let estimated = TokenUsage {
            prompt_tokens: 11,
            upstream_usage: Some(UpstreamTokenCounts::default()),
            ..Default::default()
        };
        assert_eq!(input_units(estimated, None).unwrap(), ("tokens", None));
        assert_eq!(
            input_units(TokenUsage::default(), Some(&json!({"input_unit":"tokens"}))).unwrap(),
            ("tokens", None)
        );
    }

    #[test]
    fn inconsistent_or_invalid_character_settlements_are_rejected() {
        for snapshot in [
            json!({"input_unit":"characters"}),
            json!({"input_unit":"characters", "input_characters":null}),
            json!({"input_unit":"characters", "input_characters":-1}),
            json!({"input_unit":"characters", "input_characters":"11"}),
            json!({"input_unit":"characters", "input_characters":true}),
            json!({"input_unit":"characters", "input_characters":u64::from(u32::MAX)+1}),
            json!({"input_unit":"tokens", "input_characters":11}),
            json!({"input_characters":11}),
            json!({"input_unit":"unknown"}),
            json!({"input_unit":false}),
        ] {
            assert!(
                input_units(TokenUsage::default(), Some(&snapshot)).is_err(),
                "{snapshot}"
            );
        }
        let snapshot = json!({"input_unit":"characters", "input_characters":11});
        for usage in [
            TokenUsage {
                prompt_tokens: 11,
                ..Default::default()
            },
            TokenUsage {
                completion_tokens: 1,
                ..Default::default()
            },
            TokenUsage {
                audio_prompt_tokens: 1,
                ..Default::default()
            },
        ] {
            assert!(input_units(usage, Some(&snapshot)).is_err());
        }
    }
}

#[cfg(test)]
mod upstream_id_tests {
    #[test]
    fn upstream_ids_are_cut_to_the_column_width_on_char_boundaries() {
        assert_eq!(super::bounded_upstream_id("req_123"), "req_123");
        let long = "界".repeat(200);
        let cut = super::bounded_upstream_id(&long);
        assert_eq!(cut.chars().count(), 128);
        assert!(long.starts_with(cut));
        assert_eq!(super::bounded_upstream_id(&"a".repeat(128)).len(), 128);
    }

    #[test]
    fn uuid_v7_created_since_prunes_only_when_every_id_is_valid_v7() {
        use chrono::TimeZone as _;
        use uuid::{Timestamp, Uuid};

        assert_eq!(super::uuid_v7_created_since(&[]), None);
        let v4 = Uuid::new_v4();
        assert_eq!(super::uuid_v7_created_since(&[v4]), None);

        let t1 = chrono::Utc.with_ymd_and_hms(2025, 6, 15, 12, 0, 0).unwrap();
        let t2 = chrono::Utc.with_ymd_and_hms(2025, 6, 18, 9, 30, 0).unwrap();
        let u1 = Uuid::new_v7(Timestamp::from_unix_time(
            u64::try_from(t1.timestamp()).unwrap(),
            0,
            0,
            0,
        ));
        let u2 = Uuid::new_v7(Timestamp::from_unix_time(
            u64::try_from(t2.timestamp()).unwrap(),
            0,
            0,
            0,
        ));
        assert_eq!(
            super::uuid_v7_created_since(&[u2, u1]),
            Some(t1 - chrono::Duration::days(1)),
            "should take earliest timestamp minus 1 day skew buffer"
        );
        assert_eq!(
            super::uuid_v7_created_since(&[u1, v4]),
            None,
            "mixed v7 + v4 must disable pruning"
        );

        let ancient = Uuid::new_v7(Timestamp::from_unix_time(1_500_000_000, 0, 0, 0));
        assert_eq!(
            super::uuid_v7_created_since(&[ancient]),
            None,
            "pre-2020 timestamp must disable pruning"
        );
        let far_future = Uuid::new_v7(Timestamp::from_unix_time(
            u64::try_from((chrono::Utc::now() + chrono::Duration::days(30)).timestamp()).unwrap(),
            0,
            0,
            0,
        ));
        assert_eq!(
            super::uuid_v7_created_since(&[far_future]),
            None,
            "far-future timestamp must disable pruning"
        );
    }
}
