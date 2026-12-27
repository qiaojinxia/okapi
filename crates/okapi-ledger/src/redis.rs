//! Redis 热账本：Lua 契约的强类型封装（预哈希 `EVALSHA` + `NOSCRIPT` 自动回退 `EVAL`）。
//!
//! 限速为固定分钟窗计数，键形状见 docs/database.md §2.1。

use crate::error::LedgerError;
use chrono::{DateTime, Utc};
use fred::clients::Client;
use fred::interfaces::{HashesInterface, KeysInterface};
use fred::types::Value;
use okapi_domain::Money;
use okapi_store::CachedScript;
use uuid::Uuid;

static RESERVE_SCRIPT: CachedScript = CachedScript::new(concat!(
    include_str!("lua/reservation_state.lua"),
    "\n",
    include_str!("lua/key_lease.lua"),
    "\n",
    include_str!("lua/hold_concurrency.lua"),
    "\n",
    include_str!("lua/reserve.lua")
));
static COMMIT_SCRIPT: CachedScript = CachedScript::new(concat!(
    include_str!("lua/reservation_state.lua"),
    "\n",
    include_str!("lua/key_lease.lua"),
    "\n",
    include_str!("lua/close_reservation.lua"),
    "\n",
    include_str!("lua/commit.lua")
));
static REFUND_SCRIPT: CachedScript = CachedScript::new(concat!(
    include_str!("lua/reservation_state.lua"),
    "\n",
    include_str!("lua/key_lease.lua"),
    "\n",
    include_str!("lua/close_reservation.lua"),
    "\n",
    include_str!("lua/refund.lua")
));
static REPAIR_SCRIPT: CachedScript = CachedScript::new(concat!(
    include_str!("lua/reservation_state.lua"),
    "\n",
    include_str!("lua/repair.lua")
));
static CREDIT_POOL_SCRIPT: CachedScript = CachedScript::new(concat!(
    include_str!("lua/reservation_state.lua"),
    "\n",
    include_str!("lua/credit_pool.lua")
));
static DRAIN_SCRIPT: CachedScript = CachedScript::new(concat!(
    include_str!("lua/reservation_state.lua"),
    "\n",
    include_str!("lua/drain.lua")
));
static SUB_SET_SCRIPT: CachedScript = CachedScript::new(concat!(
    include_str!("lua/reservation_state.lua"),
    "\n",
    include_str!("lua/sub_set.lua")
));
static KEY_RESERVED_SUM_SCRIPT: CachedScript = CachedScript::new(concat!(
    include_str!("lua/reservation_state.lua"),
    "\n",
    include_str!("lua/key_lease.lua"),
    "\n",
    include_str!("lua/key_reserved_sum.lua")
));
static TIME_SCRIPT: CachedScript = CachedScript::new("return redis.call('TIME')");

/// 预扣悬置时限：超时未结算的预扣由对账任务懒清理（M2 reconciler）。
const RESERVATION_TTL_MS: i64 = 600_000;

/// 结算来源池（IMPLEMENTATION §11.28）：一笔请求的预扣 / 结算 / 退款只动一个池。
/// `billing_events.pool` / `billing_records.pool` 存 `as_i16()`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, serde::Serialize, serde::Deserialize)]
pub enum Pool {
    /// 钱包 `bal.avail`（fail-closed：余额 ≥ 预估才放行）。
    #[default]
    Wallet,
    /// 订阅池 `bal.sub`（窗口内有余即用，允许最后一笔越界）。
    Subscription,
}

impl Pool {
    #[must_use]
    pub const fn as_i16(self) -> i16 {
        match self {
            Self::Wallet => 0,
            Self::Subscription => 1,
        }
    }

    /// `bal:{uid}` 里的字段名（repair.lua 的 `pool_field` 参数）。
    #[must_use]
    pub const fn field(self) -> &'static str {
        match self {
            Self::Wallet => "avail",
            Self::Subscription => "sub",
        }
    }
}

/// 库里 / 回执里的池编号 → 池。认不得的值（既不是 0 也不是 1）是账本数据坏了：
/// 默认成钱包会把一笔订阅池的钱悄悄记到钱包上，且没有任何信号，所以报错。
impl TryFrom<i16> for Pool {
    type Error = LedgerError;

    fn try_from(value: i16) -> Result<Self, LedgerError> {
        match value {
            0 => Ok(Self::Wallet),
            1 => Ok(Self::Subscription),
            other => Err(LedgerError::InvalidPool(other)),
        }
    }
}

fn pool_at(items: &[Value], idx: usize) -> Result<Pool, LedgerError> {
    // Lua 回的是整数 0/1；缺位（老脚本）按钱包。认不得的值不默认成钱包：和 `TryFrom<i16>` 一样拒掉，
    // 免得把订阅池的钱记回钱包
    let Some(item) = items.get(idx) else {
        return Ok(Pool::Wallet);
    };
    let raw = value_i64(item).ok_or(LedgerError::UnexpectedReply("pool"))?;
    let raw = i16::try_from(raw).map_err(|_| LedgerError::UnexpectedReply("pool"))?;
    Pool::try_from(raw)
}

/// key 级限额（<=0 表示不限）。
#[derive(Debug, Clone, Copy, Default)]
pub struct LimitCaps {
    pub rpm: i64,
    pub tpm: i64,
    pub rpd: i64,
    /// 每日 Token 上限（对应 `api_keys.daily_token_limit`）。
    pub tpd: i64,
    pub concurrency: i64,
}

/// 预扣请求参数（具名字段防相邻 i64 错位）。
#[derive(Debug, Clone, Copy)]
pub struct ReserveRequest {
    pub user_id: i64,
    pub api_key_id: i64,
    pub request_id: Uuid,
    pub est: Money,
    pub caps: LimitCaps,
    pub est_tokens: u64,
}

#[derive(Debug, Clone)]
pub enum ReserveOutcome {
    /// `balance_after` 为**所选池**的余额。
    Reserved {
        balance_after: Money,
        pool: Pool,
        source_window: Option<String>,
    },
    /// 钱包余额不足（订阅池不可用或已耗尽时才到这一步）。
    Insufficient {
        balance: Money,
    },
    RateLimited {
        which: String,
    },
}

/// 批量结账的一笔：字段与 [`BalanceLedger::commit_in_source`] 的参数一一对应。
#[derive(Debug, Clone, Copy)]
pub struct SourceCommit<'a> {
    pub user_id: i64,
    pub api_key_id: i64,
    pub request_id: Uuid,
    pub actual: Money,
    pub pool: Pool,
    pub source_window: Option<&'a str>,
}

#[derive(Debug, Clone)]
pub enum CommitOutcome {
    /// refund_delta = 预扣 − 实际（正=退，负=补扣）；`pool` = 预扣所在池（结算回到同一池）。
    Committed {
        refund_delta: Money,
        balance_after: Money,
        pool: Pool,
    },
    /// 预扣不存在（重复结算/对账竞争）：调用方不得直接改余额。
    NoReservation,
}

/// refund 结果：释放金额（幂等重复调用为 0）、所在池余额、池。
/// 无凭证时返回钱包池；零释放或错误的失败账单应使用请求保留的预扣池。
#[derive(Debug, Clone, Copy)]
pub struct RefundOutcome {
    /// Distinguishes closing an expired/zero receipt from an idempotent no-op.
    pub closed: bool,
    pub released: Money,
    pub balance_after: Money,
    pub pool: Pool,
}

/// `sub_set` 结果：置额前后的订阅池值（调用方据 `after − before` 记 pool=1 事件）。
#[derive(Debug, Clone, Copy)]
pub struct SubSetOutcome {
    pub before: Money,
    pub after: Money,
}

/// Redis 余额账本客户端。
/// `repair` 的结果：修复前后的 avail 与被保留的在途合计。
#[derive(Debug, Clone, Copy)]
pub struct RepairOutcome {
    pub before: Money,
    pub after: Money,
    pub inflight: Money,
}

/// 预扣走哪条准入路径（`reserve.lua` 的 mode / key 预算两组参数）。
#[derive(Clone, Copy)]
enum ReserveMode {
    /// 只认租约：`clean:{uid}` 有效，限额 key 另要 `kb:{uid}` 里余额够；否则退回慢路径。
    Fast { limited: bool },
    /// 调用方已按 PG 现值核对过。`lease_until` 有值就写入租约；`key_budget` 是限额 key 的
    /// 「限额 − 已结算 − 持久冻结」，脚本再减去在途后校验。
    Verified {
        lease_until: Option<i64>,
        key_budget: Option<Money>,
    },
}

#[derive(Clone)]
pub struct BalanceLedger {
    client: Client,
}

impl BalanceLedger {
    /// 借用底层 Redis 客户端（供同库对账快照等轻量复用）。
    #[must_use]
    pub fn client(&self) -> &Client {
        &self.client
    }
    #[must_use]
    pub fn new(client: Client) -> Self {
        Self { client }
    }

    fn bal_key(user_id: i64) -> String {
        format!("bal:{{{user_id}}}")
    }

    /// 零 PG 准入快路径租约键（与 `bal:{uid}` 同 `{uid}` hash-tag，Cluster 单槽原子）。
    fn clean_key(user_id: i64) -> String {
        format!("clean:{{{user_id}}}")
    }

    /// 限额 key 的预算租约（见 `lua/key_lease.lua`），与 `clean:{uid}` 同写同废。
    fn key_lease_key(user_id: i64) -> String {
        format!("kb:{{{user_id}}}")
    }

    /// key 级并发槽（限额配置在 api_keys 行 → 键按 key 维度，docs/database.md §2.1）。
    fn conc_key(user_id: i64, api_key_id: i64) -> String {
        format!("conc:{{{user_id}}}:k:{api_key_id}")
    }

    /// 失效该用户的零 PG 准入快路径租约（`clean:{uid}` 与限额 key 的 `kb:{uid}`，同一条 DEL）。
    /// 任何在 `UserGuard` 下改变余额 / 订阅窗口 / 有效期 / 恢复队列的写操作在动 PG 前调用，
    /// 使并发请求立即回退慢路径排队等 `UserGuard`。
    pub async fn invalidate_admission_fast_path(&self, user_id: i64) -> Result<(), LedgerError> {
        let _: i64 = self
            .client
            .del(vec![Self::clean_key(user_id), Self::key_lease_key(user_id)])
            .await?;
        Ok(())
    }

    /// 在 Redis 侧汇总指定 `api_key_id` 的普通在途预扣总额，避免全量拉取 `bal:{uid}`。
    pub async fn reserved_for_key(
        &self,
        user_id: i64,
        api_key_id: i64,
    ) -> Result<Money, LedgerError> {
        let reply: Value = KEY_RESERVED_SUM_SCRIPT
            .eval(
                &self.client,
                vec![Self::bal_key(user_id)],
                vec![api_key_id.to_string()],
            )
            .await?;
        let items = as_array(&reply)?;
        match (first_i64(items), second_str(items)) {
            (Some(1), _) => money_at(items, 1),
            (Some(0), Some("INVALID_RESERVATION")) => Err(LedgerError::InvalidReservation),
            (Some(0), Some("ADMISSION_STATE_INVALID")) => Err(LedgerError::AdmissionStateInvalid),
            _ => Err(LedgerError::UnexpectedReply("key_reserved_sum")),
        }
    }

    /// 零 PG 准入快路径：仅当同槽 `clean:{uid}` 有效、热余额键存在且未越过订阅截止时，
    /// 单次 Redis Lua 原子完成预扣；限额 key（`limited`）还要预算租约装得下这笔。
    /// 否则不动任何状态返回 `Ok(None)` 交回慢路径。
    pub async fn try_reserve_fast(
        &self,
        limited: bool,
        req: ReserveRequest,
        now: DateTime<Utc>,
    ) -> Result<Option<ReserveOutcome>, LedgerError> {
        self.reserve_with_mode(req, now, ReserveMode::Fast { limited })
            .await
    }

    /// 慢路径持 `UserGuard` 按 PG 核对完后调用：预算校验、预扣、写租约在同一条 Lua 里原子完成。
    pub(crate) async fn reserve_verified(
        &self,
        req: ReserveRequest,
        now: DateTime<Utc>,
        lease_until: Option<i64>,
        key_budget: Option<Money>,
    ) -> Result<ReserveOutcome, LedgerError> {
        let mode = ReserveMode::Verified {
            lease_until: lease_until.filter(|until| *until > now.timestamp()),
            key_budget,
        };
        self.reserve_with_mode(req, now, mode)
            .await?
            .ok_or(LedgerError::UnexpectedReply("reserve"))
    }

    /// 预扣 + 限速/并发准入（单 Lua 原子）。限额四件套均为 key 级
    /// （同一用户多把 key 各自独立计数，互不挤兑）。
    /// 相同 request_id 的活跃记录一律拒绝，不能把重放当作新的上游调用许可。
    /// 终结后调用方仍须保证 request_id 不复用；此处不是永久幂等键存储。
    /// 预估金额、Token 必须非负且在 Lua 安全整数范围内。不限额的计数器也先验证，
    /// 避免 Redis 脚本中途报错时留下部分资金或计数写入。
    pub async fn reserve(
        &self,
        req: ReserveRequest,
        now: DateTime<Utc>,
    ) -> Result<ReserveOutcome, LedgerError> {
        self.reserve_verified(req, now, None, None).await
    }

    async fn reserve_with_mode(
        &self,
        req: ReserveRequest,
        now: DateTime<Utc>,
        mode: ReserveMode,
    ) -> Result<Option<ReserveOutcome>, LedgerError> {
        let ReserveRequest {
            user_id,
            api_key_id,
            request_id,
            est,
            caps,
            est_tokens,
        } = req;
        let minute_bucket = now.timestamp().div_euclid(60);
        let day_bucket = now.format("%Y%m%d").to_string();

        let keys = vec![
            Self::bal_key(user_id),
            format!("rl:{{{user_id}}}:k:{api_key_id}:rpm:{minute_bucket}"),
            format!("rl:{{{user_id}}}:k:{api_key_id}:tpm:{minute_bucket}"),
            format!("rl:{{{user_id}}}:k:{api_key_id}:rpd:{day_bucket}"),
            Self::conc_key(user_id, api_key_id),
            format!("rl:{{{user_id}}}:k:{api_key_id}:tpd:{day_bucket}"),
            Self::clean_key(user_id),
            Self::key_lease_key(user_id),
        ];
        let mut args = vec![
            request_id.to_string(),
            est.as_micros().to_string(),
            // 截止时间由脚本按 Redis TIME 计算（与 sweep 同一时钟），这里只传时长
            RESERVATION_TTL_MS.to_string(),
            caps.rpm.to_string(),
            caps.tpm.to_string(),
            caps.rpd.to_string(),
            caps.concurrency.to_string(),
            caps.tpd.to_string(),
            est_tokens.to_string(),
            api_key_id.to_string(),
            now.timestamp().to_string(),
        ];
        // ARGV[12..15]：mode、租约截止、租约时长、key 预算
        args.extend(match mode {
            ReserveMode::Fast { limited } => [
                "fast".to_owned(),
                String::new(),
                String::new(),
                if limited { "lease" } else { "" }.to_owned(),
            ],
            ReserveMode::Verified {
                lease_until,
                key_budget,
            } => {
                let budget = key_budget.map_or_else(String::new, |b| b.as_micros().to_string());
                lease_until.map_or_else(
                    || [String::new(), String::new(), String::new(), budget.clone()],
                    |until| {
                        [
                            "stamp".to_owned(),
                            until.to_string(),
                            until.saturating_sub(now.timestamp()).to_string(),
                            budget.clone(),
                        ]
                    },
                )
            }
        });

        let reply: Value = RESERVE_SCRIPT.eval(&self.client, keys, args).await?;
        let items = as_array(&reply)?;
        match (first_i64(items), second_str(items)) {
            (Some(1), _) => Ok(Some(ReserveOutcome::Reserved {
                balance_after: money_at(items, 1)?,
                pool: pool_at(items, 2)?,
                source_window: items
                    .get(3)
                    .and_then(value_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned),
            })),
            (Some(0), Some("SLOW_PATH")) => Ok(None),
            (Some(0), Some("INSUFFICIENT")) => Ok(Some(ReserveOutcome::Insufficient {
                balance: money_at(items, 2)?,
            })),
            (Some(0), Some("RATE_LIMITED")) => Ok(Some(ReserveOutcome::RateLimited {
                which: str_at(items, 2)?.to_owned(),
            })),
            (Some(0), Some("KEY_QUOTA")) => Err(LedgerError::KeyQuotaExceeded),
            (Some(0), Some("RESERVATION_EXISTS")) => Err(LedgerError::ReservationExists),
            (Some(0), Some("INVALID_RESERVATION")) => Err(LedgerError::InvalidReservation),
            (Some(0), Some("ADMISSION_STATE_INVALID")) => Err(LedgerError::AdmissionStateInvalid),
            (Some(0), Some("HOLD_RECOVERY_REQUIRED")) => Err(LedgerError::HoldRecoveryRequired),
            _ => Err(LedgerError::UnexpectedReply("reserve")),
        }
    }

    /// 结算（多退少补）。
    pub async fn commit(
        &self,
        user_id: i64,
        api_key_id: i64,
        request_id: Uuid,
        actual: Money,
    ) -> Result<CommitOutcome, LedgerError> {
        self.commit_expected(user_id, api_key_id, request_id, actual, None, None)
            .await
    }

    /// Durable PG completion must not change a different pool from its receipt.
    pub async fn commit_in_pool(
        &self,
        user_id: i64,
        api_key_id: i64,
        request_id: Uuid,
        actual: Money,
        pool: Pool,
    ) -> Result<CommitOutcome, LedgerError> {
        self.commit_expected(user_id, api_key_id, request_id, actual, Some(pool), None)
            .await
    }

    /// Verify the immutable admitted period against the durable completion.
    pub async fn commit_in_source(
        &self,
        user_id: i64,
        api_key_id: i64,
        request_id: Uuid,
        actual: Money,
        pool: Pool,
        source_window: Option<&str>,
    ) -> Result<CommitOutcome, LedgerError> {
        self.commit_expected(
            user_id,
            api_key_id,
            request_id,
            actual,
            Some(pool),
            source_window,
        )
        .await
    }

    /// 批量并发结账（零 `tokio::spawn`、同任务多路复用 `COMMIT_SCRIPT.eval_batch`），结果与输入严格同序。
    pub async fn commit_in_source_batch(
        &self,
        items: &[SourceCommit<'_>],
    ) -> Vec<Result<CommitOutcome, LedgerError>> {
        let calls: Vec<(Vec<String>, Vec<String>)> = items
            .iter()
            .map(|item| {
                let keys = vec![
                    Self::bal_key(item.user_id),
                    Self::conc_key(item.user_id, item.api_key_id),
                    Self::key_lease_key(item.user_id),
                ];
                let mut args = vec![
                    item.request_id.to_string(),
                    item.actual.as_micros().to_string(),
                    item.api_key_id.to_string(),
                    item.pool.as_i16().to_string(),
                ];
                if let Some(source) = item.source_window {
                    args.push(source.to_owned());
                }
                (keys, args)
            })
            .collect();
        COMMIT_SCRIPT
            .eval_batch::<Value, _, _>(&self.client, calls)
            .await
            .into_iter()
            .map(|res| Self::decode_commit_reply(&res?))
            .collect()
    }

    fn decode_commit_reply(reply: &Value) -> Result<CommitOutcome, LedgerError> {
        let items = as_array(reply)?;
        match (first_i64(items), second_str(items)) {
            (Some(1), _) => Ok(CommitOutcome::Committed {
                refund_delta: money_at(items, 1)?,
                balance_after: money_at(items, 2)?,
                pool: pool_at(items, 3)?,
            }),
            (Some(0), Some("NO_RESERVATION")) => Ok(CommitOutcome::NoReservation),
            (Some(0), Some("INVALID_SETTLEMENT")) => Err(LedgerError::InvalidSettlement),
            (Some(0), Some("RESERVATION_CONFLICT")) => Err(LedgerError::ReservationConflict),
            (Some(0), Some("SETTLEMENT_STATE_INVALID")) => Err(LedgerError::SettlementStateInvalid),
            _ => Err(LedgerError::UnexpectedReply("commit")),
        }
    }

    async fn commit_expected(
        &self,
        user_id: i64,
        api_key_id: i64,
        request_id: Uuid,
        actual: Money,
        pool: Option<Pool>,
        source_window: Option<&str>,
    ) -> Result<CommitOutcome, LedgerError> {
        let keys = vec![
            Self::bal_key(user_id),
            Self::conc_key(user_id, api_key_id),
            Self::key_lease_key(user_id),
        ];
        let mut args = vec![
            request_id.to_string(),
            actual.as_micros().to_string(),
            api_key_id.to_string(),
        ];
        if let Some(pool) = pool {
            args.push(pool.as_i16().to_string());
        }
        if let Some(source) = source_window {
            args.push(source.to_owned());
        }
        let reply: Value = COMMIT_SCRIPT.eval(&self.client, keys, args).await?;
        Self::decode_commit_reply(&reply)
    }

    /// 全额释放（不计费路径）；幂等。返回释放金额、所在池余额与池。
    pub async fn refund(
        &self,
        user_id: i64,
        api_key_id: i64,
        request_id: Uuid,
    ) -> Result<RefundOutcome, LedgerError> {
        let result = self
            .refund_reservation(user_id, api_key_id, request_id)
            .await;
        // 调用方大多 fire-and-forget（失败守卫、各端点的错误分支）：在这里统一留痕。
        // 释放失败时预扣会悬置、占着用户余额，直到 worker 的过期清理收回。
        if let Err(error) = &result {
            tracing::warn!(user_id, api_key_id, %request_id, %error, "reservation release failed; expiry sweep will reclaim it");
        }
        result
    }

    async fn refund_reservation(
        &self,
        user_id: i64,
        api_key_id: i64,
        request_id: Uuid,
    ) -> Result<RefundOutcome, LedgerError> {
        let keys = vec![
            Self::bal_key(user_id),
            Self::conc_key(user_id, api_key_id),
            Self::key_lease_key(user_id),
        ];
        let args = vec![request_id.to_string(), api_key_id.to_string()];
        let reply: Value = REFUND_SCRIPT.eval(&self.client, keys, args).await?;
        let items = as_array(&reply)?;
        match (first_i64(items), second_str(items)) {
            (Some(1), _) => Ok(RefundOutcome {
                closed: items.get(4).and_then(value_i64) == Some(1),
                released: money_at(items, 1)?,
                balance_after: money_at(items, 2)?,
                pool: pool_at(items, 3)?,
            }),
            (Some(0), Some("RESERVATION_CONFLICT")) => Err(LedgerError::ReservationConflict),
            (Some(0), Some("SETTLEMENT_STATE_INVALID")) => Err(LedgerError::SettlementStateInvalid),
            _ => Err(LedgerError::UnexpectedReply("refund")),
        }
    }

    /// 入账（充值/调整/种子）：钱包热账本侧；PG 事件由调用方另记。
    pub async fn credit(&self, user_id: i64, amount: Money) -> Result<Money, LedgerError> {
        self.credit_pool(user_id, amount, Pool::Wallet).await
    }

    /// 指定池入账（管理员按日志退款要回到原池）。
    pub async fn credit_pool(
        &self,
        user_id: i64,
        amount: Money,
        pool: Pool,
    ) -> Result<Money, LedgerError> {
        // 与其余资金脚本同一不变式：|余额| ≤ 2^53−1，越界整笔拒绝，不留下 reserve 读不了的余额
        let after: String = CREDIT_POOL_SCRIPT
            .eval(
                &self.client,
                vec![Self::bal_key(user_id)],
                vec![pool.field().to_owned(), amount.as_micros().to_string()],
            )
            .await?;
        // 脚本自己的拒绝走 error_reply（上面的 `?`）；这里解析不了是回执本身坏了，不是账单数据非法
        after.parse().map(Money::from_micros).map_err(|_| {
            tracing::error!(user_id, reply = %after, "credit_pool returned an unreadable balance");
            LedgerError::UnexpectedReply("credit_pool")
        })
    }

    /// 订阅池置额（激活 / 滚窗 / 到期；`lua/sub_set.lua`）。`quota` 为新窗额度（到期传 0），
    /// `sub_until` 为池可用截止 unix 秒（到期传 0）。在途订阅预扣自动加回，见脚本注释。
    /// 旧低层接口，生产代码不调用（激活 / 滚窗走 PG + UserGuard 与 `hold_repair`），只给测试与兼容路径用。
    pub async fn sub_set(
        &self,
        user_id: i64,
        quota: Money,
        sub_until: i64,
    ) -> Result<SubSetOutcome, LedgerError> {
        self.sub_set_window(user_id, quota, sub_until, "").await
    }

    /// Stable subscription id/window-start token; renewal keeps the same window token.
    pub async fn sub_set_window(
        &self,
        user_id: i64,
        quota: Money,
        sub_until: i64,
        epoch: &str,
    ) -> Result<SubSetOutcome, LedgerError> {
        let reply: Value = SUB_SET_SCRIPT
            .eval(
                &self.client,
                vec![Self::bal_key(user_id)],
                vec![
                    quota.as_micros().to_string(),
                    sub_until.to_string(),
                    epoch.to_owned(),
                ],
            )
            .await?;
        let items = as_array(&reply)?;
        let parse = |i: usize| -> Result<Money, LedgerError> {
            str_at(items, i)?
                .parse::<i64>()
                .map(Money::from_micros)
                .map_err(|_| LedgerError::UnexpectedReply("sub_set"))
        };
        Ok(SubSetOutcome {
            before: parse(0)?,
            after: parse(1)?,
        })
    }

    /// 只刷新订阅池可用截止（续期：`expires_at` 后移但窗口与池余额不动）。
    pub async fn sub_touch_until(&self, user_id: i64, sub_until: i64) -> Result<(), LedgerError> {
        let _: () = self
            .client
            .hset(Self::bal_key(user_id), ("sub_until", sub_until))
            .await?;
        Ok(())
    }

    /// 读订阅池：`(剩余, 可用截止 unix 秒)`；无订阅为 `(0, 0)`。
    pub async fn sub_balance(&self, user_id: i64) -> Result<(Money, i64), LedgerError> {
        let (_, sub, until) = self.balance_and_sub(user_id).await?;
        Ok((sub, until))
    }

    /// 单次 `HMGET` 同时读取钱包热余额与订阅池 `(avail, sub, sub_until)`，省去 `/api/me` 二次往返。
    pub async fn balance_and_sub(&self, user_id: i64) -> Result<(Money, Money, i64), LedgerError> {
        let raw: Vec<Option<String>> = self
            .client
            .hmget(Self::bal_key(user_id), vec!["avail", "sub", "sub_until"])
            .await?;
        let num = |i: usize| -> Result<i64, LedgerError> {
            raw.get(i)
                .and_then(Option::as_deref)
                .map(str::parse::<i64>)
                .transpose()
                .map_err(|_| LedgerError::UnexpectedReply("balance_and_sub"))
                .map(|v| v.unwrap_or(0))
        };
        Ok((
            Money::from_micros(num(0)?),
            Money::from_micros(num(1)?),
            num(2)?,
        ))
    }

    /// 余额有效期到期清零：原子取出全部可用余额并返回（在途预扣不动，
    /// 各自按结算/退款路径终结）。avail ≤ 0 时不动返回 0。
    pub async fn drain(&self, user_id: i64) -> Result<Money, LedgerError> {
        // 返回十进制字符串：大额经 Lua double 回传会被取整
        let drained: String = DRAIN_SCRIPT
            .eval(
                &self.client,
                vec![Self::bal_key(user_id)],
                Vec::<String>::new(),
            )
            .await?;
        drained.parse().map(Money::from_micros).map_err(|_| {
            tracing::error!(user_id, reply = %drained, "drain returned an unreadable amount");
            LedgerError::UnexpectedReply("drain")
        })
    }

    /// Redis 服务器时钟。预扣截止时间按它写入，sweep 也按它判过期：
    /// 各副本本机时钟漂移不影响在途保护窗。
    pub async fn server_now(&self) -> Result<chrono::DateTime<chrono::Utc>, LedgerError> {
        let (secs, micros): (String, String) = TIME_SCRIPT
            .eval(&self.client, Vec::<String>::new(), Vec::<String>::new())
            .await?;
        let secs: i64 = secs
            .parse()
            .map_err(|_| LedgerError::UnexpectedReply("time"))?;
        let micros: i64 = micros
            .parse()
            .map_err(|_| LedgerError::UnexpectedReply("time"))?;
        chrono::DateTime::from_timestamp(
            secs,
            u32::try_from(micros.clamp(0, 999_999)).unwrap_or(0) * 1000,
        )
        .ok_or(LedgerError::UnexpectedReply("time"))
    }

    /// 热余额键是否存在。`reserve.lua` 把缺失的键当余额 0：返回 false 说明热账本丢了
    /// （Redis 重启未持久化、被淘汰、FLUSHDB），而不是用户真的没钱。
    pub async fn balance_present(&self, user_id: i64) -> Result<bool, LedgerError> {
        let exists: i64 = self.client.exists(Self::bal_key(user_id)).await?;
        Ok(exists > 0)
    }

    /// 按账本权威值重建热余额（对账修复）。
    ///
    /// 为什么需要：Redis 是**唯一**热账本，而 `reserve.lua` 对不存在的键按余额 0 处理、
    /// 不回源 PG。实例没开持久化重启一次、故障切到空副本、maxmemory 把 `bal:{}` 淘汰掉、
    /// 或者谁手滑 FLUSHDB——余额就集体归零，全站付费请求静默拒服务
    /// （429 insufficient_quota），且**不会自愈**：对账任务此前只报不修，
    /// 全仓也没有第二个入口能把余额写回去。
    ///
    /// 权威源是 `billing_events` **同池**求和，重建幂等：同一个 target 重跑结果相同。
    /// 在途预扣保持不动，详见 `lua/repair.lua`。
    pub async fn repair(
        &self,
        user_id: i64,
        target: Money,
        pool: Pool,
    ) -> Result<RepairOutcome, LedgerError> {
        let reply: Value = REPAIR_SCRIPT
            .eval(
                &self.client,
                vec![Self::bal_key(user_id)],
                vec![target.as_micros().to_string(), pool.field().to_owned()],
            )
            .await?;
        let items = as_array(&reply)?;
        let parse = |i: usize| -> Result<Money, LedgerError> {
            str_at(items, i)?
                .parse::<i64>()
                .map(Money::from_micros)
                .map_err(|_| LedgerError::UnexpectedReply("repair"))
        };
        Ok(RepairOutcome {
            before: parse(0)?,
            after: parse(1)?,
            inflight: parse(2)?,
        })
    }

    /// 读当前热余额（诊断/测试）。
    pub async fn balance(&self, user_id: i64) -> Result<Money, LedgerError> {
        let raw: Option<String> = self.client.hget(Self::bal_key(user_id), "avail").await?;
        let micros = raw
            .map(|s| s.parse::<i64>())
            .transpose()
            .map_err(|_| LedgerError::UnexpectedReply("balance"))?
            .unwrap_or(0);
        Ok(Money::from_micros(micros))
    }

    /// 批量读取多个钱包的热余额（单次 Redis 流水线，消除团队列表 N+1）。
    pub async fn balances_many(&self, user_ids: &[i64]) -> Result<Vec<Money>, LedgerError> {
        if user_ids.is_empty() {
            return Ok(Vec::new());
        }
        let pipe = self.client.pipeline();
        for &user_id in user_ids {
            let _: () = pipe.hget(Self::bal_key(user_id), "avail").await?;
        }
        let raw: Vec<Option<String>> = pipe.all().await?;
        if raw.len() != user_ids.len() {
            return Err(LedgerError::UnexpectedReply("balances_many"));
        }
        raw.into_iter()
            .map(|entry| {
                let micros = entry
                    .map(|s| s.parse::<i64>())
                    .transpose()
                    .map_err(|_| LedgerError::UnexpectedReply("balances_many"))?
                    .unwrap_or(0);
                Ok(Money::from_micros(micros))
            })
            .collect()
    }

    pub async fn subscription_window(&self, user_id: i64) -> Result<Option<String>, LedgerError> {
        let epoch: Option<String> = self
            .client
            .hget(Self::bal_key(user_id), "sub_epoch")
            .await?;
        Ok(epoch.filter(|s| !s.is_empty()))
    }

    /// 列出用户全部在途预扣（对账/悬置清理输入）。
    pub async fn list_reservations(&self, user_id: i64) -> Result<Vec<Reservation>, LedgerError> {
        let map: std::collections::HashMap<String, String> =
            self.client.hgetall(Self::bal_key(user_id)).await?;
        parse_reservations(map)
    }

    /// 一批用户的在途预扣，流水线一次往返读完：悬置清扫每分钟要扫全部用户，逐个 `HGETALL`
    /// 是用户数那么多次往返。返回与 `user_ids` 等长、同序；某个用户的键读不出或回执坏了，
    /// 错误只落在它自己那一格，不连累同批其他用户。
    pub async fn list_reservations_many(
        &self,
        user_ids: &[i64],
    ) -> Result<Vec<Result<Vec<Reservation>, LedgerError>>, LedgerError> {
        if user_ids.is_empty() {
            return Ok(Vec::new());
        }
        let pipe = self.client.pipeline();
        for user_id in user_ids {
            let _: () = pipe.hgetall(Self::bal_key(*user_id)).await?;
        }
        let replies = pipe
            .try_all::<std::collections::HashMap<String, String>>()
            .await;
        if replies.len() != user_ids.len() {
            return Err(LedgerError::UnexpectedReply("reservation_batch"));
        }
        Ok(replies
            .into_iter()
            .map(|reply| parse_reservations(reply?))
            .collect())
    }

    /// 单用户三方对账专用：单次 `HGETALL bal:{uid}` 原子读取 `(avail + 钱包在途, sub + 订阅在途)`，
    /// 替代原先 5 次串行 Redis 往返，且消除跨命令读取撕裂。
    pub async fn effective_balance(&self, user_id: i64) -> Result<(i64, i64), LedgerError> {
        let map: std::collections::HashMap<String, String> =
            self.client.hgetall(Self::bal_key(user_id)).await?;
        parse_effective_balance(&map)
    }

    /// 一批用户三方对账专用：单次 Redis 流水线 `HGETALL bal:{uid}` 读完一整页（最多 1,000 用户），
    /// 将 5×N 次串行 RTT 坍缩为 1 次流水线 RTT。单个用户解析失败只落在该格，不连累同页其余用户。
    pub async fn effective_balances_many(
        &self,
        user_ids: &[i64],
    ) -> Result<Vec<Result<(i64, i64), LedgerError>>, LedgerError> {
        if user_ids.is_empty() {
            return Ok(Vec::new());
        }
        let pipe = self.client.pipeline();
        for user_id in user_ids {
            let _: () = pipe.hgetall(Self::bal_key(*user_id)).await?;
        }
        let replies = pipe
            .try_all::<std::collections::HashMap<String, String>>()
            .await;
        if replies.len() != user_ids.len() {
            return Err(LedgerError::UnexpectedReply("effective_balance_batch"));
        }
        Ok(replies
            .into_iter()
            .map(|reply| parse_effective_balance(&reply?))
            .collect())
    }
}

/// 从单份 `HGETALL bal:{uid}` 哈希解析两池有效值：`(avail + 钱包在途, sub + 订阅在途)`。
fn parse_effective_balance(
    map: &std::collections::HashMap<String, String>,
) -> Result<(i64, i64), LedgerError> {
    let avail = map
        .get("avail")
        .map(|s| s.parse::<i64>())
        .transpose()
        .map_err(|_| LedgerError::UnexpectedReply("balance"))?
        .unwrap_or(0);
    let sub = map
        .get("sub")
        .map(|s| s.parse::<i64>())
        .transpose()
        .map_err(|_| LedgerError::UnexpectedReply("balance_and_sub"))?
        .unwrap_or(0);
    let epoch = map
        .get("sub_epoch")
        .filter(|s| !s.is_empty())
        .map(String::as_str);

    let mut wallet_inflight = 0_i64;
    let mut sub_inflight = 0_i64;
    for (field, value) in map {
        if let Some(id_str) = field.strip_prefix("r:") {
            let Some(res) = parse_reservation_entry(id_str, value)? else {
                continue;
            };
            match res.pool {
                Pool::Wallet => {
                    wallet_inflight = wallet_inflight.saturating_add(res.amount.as_micros());
                }
                Pool::Subscription => {
                    if res.source_window.is_none() || res.source_window.as_deref() == epoch {
                        sub_inflight = sub_inflight.saturating_add(res.amount.as_micros());
                    }
                }
            }
        } else if let Some(id_str) = field.strip_prefix("h:") {
            let (_, hold) = crate::holds::hot::parse_active_hold(id_str, value)?;
            let amount = hold.amount()?.as_micros();
            match hold.pool {
                0 => wallet_inflight = wallet_inflight.saturating_add(amount),
                1 => sub_inflight = sub_inflight.saturating_add(amount),
                _ => return Err(LedgerError::InvalidHold("pool")),
            }
        }
    }
    Ok((
        avail.saturating_add(wallet_inflight),
        sub.saturating_add(sub_inflight),
    ))
}

fn parse_reservation_entry(id_str: &str, value: &str) -> Result<Option<Reservation>, LedgerError> {
    let Ok(request_id) = Uuid::parse_str(id_str) else {
        return Ok(None);
    };
    // 字段格式 "<amount>|<deadline_ms>|<api_key_id>|<pool>"（旧格式缺 kid 取 0、缺 pool 取钱包）
    let mut parts = value.split('|');
    let amount = parts
        .next()
        .and_then(|s| s.parse::<i64>().ok())
        .ok_or(LedgerError::UnexpectedReply("reservation_amount"))?;
    let deadline_ms = parts
        .next()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);
    let api_key_id = parts
        .next()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);
    // 缺位（没有池段的老回执）按钱包；有但不是 0 / 1 的不猜
    let pool = match parts.next() {
        None => Pool::Wallet,
        Some(raw) => raw
            .parse::<i16>()
            .map_err(|_| LedgerError::UnexpectedReply("reservation_pool"))
            .and_then(Pool::try_from)?,
    };
    let source_window = parts
        .next()
        .map(|raw| {
            raw.strip_prefix("w:")
                .filter(|v| !v.is_empty())
                .map(str::to_owned)
                .ok_or(LedgerError::UnexpectedReply("reservation_window"))
        })
        .transpose()?;
    if parts.next().is_some() {
        return Err(LedgerError::UnexpectedReply("reservation_fields"));
    }
    Ok(Some(Reservation {
        request_id,
        amount: Money::from_micros(amount),
        deadline_ms,
        api_key_id,
        pool,
        source_window,
    }))
}

/// 余额哈希里的 `r:<request_id>` 字段 → 在途预扣。
fn parse_reservations(
    map: std::collections::HashMap<String, String>,
) -> Result<Vec<Reservation>, LedgerError> {
    let mut out = Vec::new();
    for (field, value) in map {
        let Some(id_str) = field.strip_prefix("r:") else {
            continue;
        };
        if let Some(res) = parse_reservation_entry(id_str, &value)? {
            out.push(res);
        }
    }
    Ok(out)
}

/// 一笔在途预扣。
#[derive(Debug, Clone)]
pub struct Reservation {
    pub request_id: Uuid,
    pub amount: Money,
    pub deadline_ms: i64,
    pub api_key_id: i64,
    /// 预扣所在池（对账按池累计在途）。
    pub pool: Pool,
    pub source_window: Option<String>,
}

// ---- Lua 回复解析（Lua 数字回 RESP integer，tostring 回 bulk string）----

fn as_array(value: &Value) -> Result<&[Value], LedgerError> {
    match value {
        Value::Array(items) => Ok(items),
        _ => Err(LedgerError::UnexpectedReply("not_array")),
    }
}

fn value_i64(value: &Value) -> Option<i64> {
    match value {
        Value::Integer(i) => Some(*i),
        Value::String(s) => s.parse::<i64>().ok(),
        Value::Bytes(b) => std::str::from_utf8(b).ok()?.parse::<i64>().ok(),
        _ => None,
    }
}

fn value_str(value: &Value) -> Option<&str> {
    match value {
        Value::String(s) => Some(s),
        Value::Bytes(b) => std::str::from_utf8(b).ok(),
        _ => None,
    }
}

fn first_i64(items: &[Value]) -> Option<i64> {
    items.first().and_then(value_i64)
}

fn second_str(items: &[Value]) -> Option<&str> {
    items.get(1).and_then(value_str)
}

fn str_at(items: &[Value], idx: usize) -> Result<&str, LedgerError> {
    items
        .get(idx)
        .and_then(value_str)
        .ok_or(LedgerError::UnexpectedReply("missing_str"))
}

fn money_at(items: &[Value], idx: usize) -> Result<Money, LedgerError> {
    items
        .get(idx)
        .and_then(value_i64)
        .map(Money::from_micros)
        .ok_or(LedgerError::UnexpectedReply("missing_int"))
}

#[cfg(test)]
mod pool_tests {
    use super::*;

    #[test]
    fn only_zero_and_one_are_pools() {
        assert_eq!(Pool::try_from(0).unwrap(), Pool::Wallet);
        assert_eq!(Pool::try_from(1).unwrap(), Pool::Subscription);
        for bad in [-1, 2, 7, i16::MAX] {
            assert!(
                matches!(Pool::try_from(bad), Err(LedgerError::InvalidPool(v)) if v == bad),
                "{bad} 不能被悄悄当成钱包"
            );
        }
    }
}

#[cfg(test)]
mod pool_reply_tests {
    use super::*;

    #[test]
    fn unknown_pool_values_are_rejected_instead_of_read_as_wallet() {
        let items = [Value::Integer(1), Value::Integer(0), Value::Integer(1)];
        assert_eq!(pool_at(&items, 2).unwrap(), Pool::Subscription);
        assert_eq!(pool_at(&items, 1).unwrap(), Pool::Wallet);
        assert_eq!(pool_at(&items, 3).unwrap(), Pool::Wallet);
        assert!(matches!(
            pool_at(&[Value::Integer(7)], 0),
            Err(LedgerError::InvalidPool(7))
        ));
        assert!(pool_at(&[Value::String("x".into())], 0).is_err());
    }
}
