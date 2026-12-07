/// 账本错误。任何账本错误都必须导致请求 fail-closed 拒绝（宁停不错账）。
#[derive(Debug, thiserror::Error)]
pub enum LedgerError {
    #[error("key_quota_exceeded")]
    KeyQuotaExceeded,
    #[error("ledger_redis_error: {0}")]
    Redis(#[from] fred::error::Error),

    #[error("ledger_db_error: {0}")]
    Sqlx(#[from] sqlx::Error),

    #[error("ledger_user_not_found")]
    UserNotFound,

    /// 入账 / 扣减金额为负：方向由调用的函数决定，负数会让资金反向流动（扣款变充值），一律拒绝。
    #[error("ledger_invalid_amount")]
    InvalidAmount,

    #[error("ledger_unexpected_reply: {0}")]
    UnexpectedReply(&'static str),

    /// 活跃预扣已存在，不能重新准入或以新参数覆盖原记录。
    #[error("ledger_reservation_exists")]
    ReservationExists,

    #[error("ledger_invalid_reservation")]
    InvalidReservation,

    #[error("ledger_admission_state_invalid")]
    AdmissionStateInvalid,

    #[error("ledger_invalid_settlement")]
    InvalidSettlement,

    #[error("ledger_reservation_conflict")]
    ReservationConflict,

    #[error("ledger_settlement_state_invalid")]
    SettlementStateInvalid,

    /// 库里 / 回执里的池编号既不是 0（钱包）也不是 1（订阅池）：账本数据坏了，不能默认某个池。
    #[error("ledger_pool_invalid: {0}")]
    InvalidPool(i16),

    #[error("ledger_hold_invalid: {0}")]
    InvalidHold(&'static str),
    #[error("ledger_hold_conflict")]
    HoldConflict,
    #[error("ledger_hold_capacity")]
    HoldCapacity,
    #[error("ledger_hold_recovery_required")]
    HoldRecoveryRequired,
    /// 同一用户的账本操作排队超时（进程内排队，未占连接、未改账）；稍后重试即可。
    #[error("ledger_user_busy")]
    UserBusy,

    /// 带幂等键（payload 的 `idempotency`）的入账 / 扣减重复提交：这个用户近 7 天已有带同一把键的事件，
    /// 这次没动钱。只有传了幂等键的调用方会见到，由它按「已执行过」回应。
    #[error("ledger_replayed")]
    Replayed,

    #[error("ledger_store_error: {0}")]
    Store(#[from] okapi_store::StoreError),

    /// 激活期内换别的套餐（IMPLEMENTATION §11.28；升降级 backlog）。携带当前套餐码。
    #[error("subscription_active: {0}")]
    SubscriptionActive(String),

    /// 钱包可用余额不足（扣除在途预扣后低于目标金额）。
    #[error("insufficient_quota")]
    InsufficientQuota,
}
