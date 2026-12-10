use crate::error::StoreError;
use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;
use std::time::Duration;

/// 读主数据面 PG 连接池上限（`OKAPI_PG_POOL`，缺省 16）。
pub fn default_pg_pool_size() -> u32 {
    crate::env_config::number("OKAPI_PG_POOL", 16u32, |v| *v > 0)
}

/// `okapi all` 单机模式下 console / worker 后台池的缺省上限：数据面池的一半且封顶 8（最小 1），
/// 既保留前后台连接池隔离，又避免单机模式把总连接数直接翻倍。
#[must_use]
pub const fn default_background_pg_pool_size(gateway_pool: u32) -> u32 {
    let half = gateway_pool.div_ceil(2);
    if half == 0 {
        1
    } else if half > 8 {
        8
    } else {
        half
    }
}

/// `okapi all` 单机模式下 console / worker 后台 PG 连接池上限（`OKAPI_PG_BACKGROUND_POOL`）。
///
/// - 未设置：取 [`default_background_pg_pool_size`]（`ceil(OKAPI_PG_POOL / 2)` 且上限 8，如 `16 → 8`、`12 → 6`）；
/// - 正整数：为 console / worker 建立独立后台池；
/// - `0`：单池共享模式——gateway / console / worker 共用同一套 `OKAPI_PG_POOL` 与同一道结算闸。
pub fn background_pg_pool_size() -> u32 {
    let default = default_background_pg_pool_size(default_pg_pool_size());
    crate::env_config::number("OKAPI_PG_BACKGROUND_POOL", default, |_| true)
}

/// `okapi all` 后台池（console / worker）的单条语句时限（`OKAPI_PG_BACKGROUND_STATEMENT_TIMEOUT_MS`，
/// 缺省 30 000 ms，`0` = 不限）。后台池只有几条连接：一条慢查询（管理端大范围筛选、误触全表扫描）
/// 没有上限就一直占着连接，几条一叠整个控制台都拿不到连接。worker 里需要更久的批处理本就各自
/// `SET LOCAL` 更短的时限分页跑；网关池与迁移不受影响。
pub fn background_statement_timeout() -> Option<Duration> {
    let ms = crate::env_config::number(
        "OKAPI_PG_BACKGROUND_STATEMENT_TIMEOUT_MS",
        30_000u64,
        |_| true,
    );
    (ms > 0).then(|| Duration::from_millis(ms))
}

/// 建立指定 `max_connections` 上限的 PG 连接池。
pub async fn connect_pg_with_max(database_url: &str, max: u32) -> Result<PgPool, StoreError> {
    connect_pg_with_limits(database_url, max, None).await
}

/// 数据面（网关）用的池：取连接时不先 ping。sqlx 缺省每次取用前发一次 ping，结算一笔要取两次连接，
/// 就是两次额外往返压在结尾帧前面。失效连接（PG 重启、网络闪断）改由出错时丢弃：结算路径本就有重试，
/// 连接也会按空闲时长与最长寿命定期轮换。控制台 / worker 的后台池仍保留 ping。
pub async fn connect_hot_pg(database_url: &str, max: u32) -> Result<PgPool, StoreError> {
    connect(database_url, max, None, false).await
}

/// 同 [`connect_pg_with_max`]，并给池里每条连接设会话缺省的 `statement_timeout`。
/// 用连接启动参数而不是连上后 `SET`：这样它就是会话的缺省值，`RESET` / `reset_val` 回到的也是它
/// （账本的用户锁释放时据此复位，见 `okapi_ledger::holds`）。
pub async fn connect_pg_with_limits(
    database_url: &str,
    max: u32,
    statement_timeout: Option<Duration>,
) -> Result<PgPool, StoreError> {
    connect(database_url, max, statement_timeout, true).await
}

async fn connect(
    database_url: &str,
    max: u32,
    statement_timeout: Option<Duration>,
    ping_on_acquire: bool,
) -> Result<PgPool, StoreError> {
    let max = max.max(1);
    let mut connect = database_url.parse::<sqlx::postgres::PgConnectOptions>()?;
    if let Some(timeout) = statement_timeout {
        connect = connect.options([("statement_timeout", timeout.as_millis().to_string())]);
    }
    let pool = PgPoolOptions::new()
        .max_connections(max)
        .test_before_acquire(ping_on_acquire)
        .acquire_timeout(Duration::from_secs(5))
        // 后台改了统计时区：之前建立的连接会话时区还是旧的，取用时丢掉，池子按新时区重连
        // （没改过时只是一次原子读）。
        .before_acquire(|_, meta| {
            Box::pin(async move { Ok(!crate::timezone::opened_before_change(meta.age)) })
        })
        .after_connect(|connection, _| {
            Box::pin(async move {
                let zone = crate::timezone::reporting_timezone()
                    .map_err(|error| sqlx::Error::Protocol(error.to_string()))?;
                sqlx::query!("SELECT set_config('TimeZone',$1,false)", zone)
                    .fetch_one(connection)
                    .await?;
                Ok(())
            })
        })
        .connect_with(connect)
        .await?;
    tracing::info!(
        max_connections = max,
        statement_timeout_ms = statement_timeout.map(|t| t.as_millis()),
        ping_on_acquire,
        "PG 连接池已建立（多副本部署：总连接数 = Σ 副本数 × 本值；okapi all 拆为 gateway 与 console/worker 两个隔离池）"
    );
    Ok(pool)
}

/// 建立 PG 连接池。
///
/// 连接池大小：`OKAPI_PG_POOL` 覆写（缺省 16；8vCPU 单实例生产建议 32+，
/// 结算写入并发由 gateway 侧信号量钳制为本值一半，见 `AppState::settle_write`）。
pub async fn connect_pg(database_url: &str) -> Result<PgPool, StoreError> {
    connect_pg_with_max(database_url, default_pg_pool_size()).await
}

/// 迁移排队用的会话级咨询锁（"OKMIGRAT"）。
pub const MIGRATION_GATE: i64 = 0x4F4B_4D49_4752_4154;
/// 排队等门锁的上限；超过就报 `migration_gate_timeout`。
const MIGRATION_GATE_MAX_WAIT: Duration = Duration::from_mins(30);
/// 排队期间多久记一条"还在等"。
const MIGRATION_GATE_NOTICE_EVERY: Duration = Duration::from_mins(1);

/// 运行嵌入式迁移（migrations/ 目录随二进制打包，部署零外部工具）。
///
/// 单机模式的三个角色、多副本同时启动时都会一起跑迁移。sqlx 用阻塞的 `pg_advisory_lock`
/// 排队，等过 1 秒就记一条慢语句告警，每次部署都混进运维告警里。这里先用 try-lock
/// 轮询排队，轮到时 sqlx 自己那把锁已无人争用。
pub async fn run_migrations(pool: &PgPool) -> Result<(), StoreError> {
    run_migrations_within(pool, MIGRATION_GATE_MAX_WAIT).await
}

/// 同 [`run_migrations`]，排队等门锁最多 `max_wait`。迁移本身通常几秒；等过一分钟还没轮到，
/// 说明持锁的进程在跑很长的迁移或已经卡死（长事务堵着 DDL 之类），这时每分钟记一条告警说明在等，
/// 超过上限则明确报错——让编排层重启并留下日志，而不是让所有副本无声地永远挂在启动里。
pub async fn run_migrations_within(pool: &PgPool, max_wait: Duration) -> Result<(), StoreError> {
    let mut connection = pool.acquire().await?;
    let started = tokio::time::Instant::now();
    let mut last_notice = started;
    while !sqlx::query_scalar::<_, bool>("SELECT pg_try_advisory_lock($1)")
        .bind(MIGRATION_GATE)
        .fetch_one(&mut *connection)
        .await?
    {
        let waited = started.elapsed();
        if waited >= max_wait {
            return Err(StoreError::MigrationGateTimeout(waited.as_secs()));
        }
        if last_notice.elapsed() >= MIGRATION_GATE_NOTICE_EVERY {
            tracing::warn!(
                waited_secs = waited.as_secs(),
                "正在等另一个进程跑完数据库迁移（门锁一直被占）"
            );
            last_notice = tokio::time::Instant::now();
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let migrated = migrate_in_utc(&mut connection).await;
    let unlocked = sqlx::query_scalar::<_, bool>("SELECT pg_advisory_unlock($1)")
        .bind(MIGRATION_GATE)
        .fetch_one(&mut *connection)
        .await;
    if !matches!(unlocked, Ok(true)) {
        // 会话锁随连接走：放不掉就关掉这条连接，别让持锁的连接回池把别的进程堵住
        connection.close_on_drop();
    }
    migrated?;
    unlocked?;
    Ok(())
}

async fn migrate_in_utc(connection: &mut sqlx::PgConnection) -> Result<(), StoreError> {
    // Partition DDL and storage defaults remain UTC, independently of calendar reporting.
    sqlx::query!("SELECT set_config('TimeZone',$1,false)", "UTC")
        .fetch_one(&mut *connection)
        .await?;
    let migrated = sqlx::migrate!("./migrations").run(&mut *connection).await;
    let zone = crate::timezone::reporting_timezone()?;
    sqlx::query!("SELECT set_config('TimeZone',$1,false)", zone)
        .fetch_one(&mut *connection)
        .await?;
    migrated?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::default_background_pg_pool_size;

    #[test]
    fn default_background_pool_is_bounded_and_proportional() {
        assert_eq!(default_background_pg_pool_size(0), 1);
        assert_eq!(default_background_pg_pool_size(1), 1);
        assert_eq!(default_background_pg_pool_size(2), 1);
        assert_eq!(default_background_pg_pool_size(6), 3);
        assert_eq!(default_background_pg_pool_size(12), 6);
        assert_eq!(default_background_pg_pool_size(16), 8);
        assert_eq!(default_background_pg_pool_size(32), 8);
        assert_eq!(default_background_pg_pool_size(64), 8);
    }
}
