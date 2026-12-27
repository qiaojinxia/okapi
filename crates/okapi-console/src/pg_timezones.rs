//! 浏览器传来的 IANA 时区 → 当地「今天」（取 PG 的现在，不用浏览器时钟，也不依赖 ClickHouse）。
//!
//! 时区名要逐字对得上 PG 的 `pg_timezone_names`：日志页会把它内联进按日分组的表达式，
//! 只认这份名单才保证安全。但这张视图每查一次都要把系统时区库整个枚举一遍（线上每次约 100 ms，
//! 门户日志、密钥用量折线每次打开都要查）。名单随 PG 版本固定，这里进程内只加载一次，
//! 之后只做内存比对，再用参数绑定的 `AT TIME ZONE $1` 取当地日期（亚毫秒）。

use chrono::NaiveDate;
use okapi_kernel::error::AppError;
use sqlx::PgPool;
use std::collections::{HashMap, HashSet};
use std::sync::{OnceLock, RwLock};
use std::time::{Duration, Instant};
use tokio::sync::OnceCell;

static NAMES: OnceCell<HashSet<String>> = OnceCell::const_new();
static TODAY_CACHE: OnceLock<RwLock<HashMap<String, (Instant, NaiveDate)>>> = OnceLock::new();
const TODAY_CACHE_TTL: Duration = Duration::from_secs(10);
const TODAY_CACHE_MAX_ENTRIES: usize = 256;

async fn names(pg: &PgPool) -> Result<&'static HashSet<String>, AppError> {
    NAMES
        .get_or_try_init(|| async {
            let rows = okapi_store::timezone::pg_timezone_names(pg).await?;
            Ok::<_, AppError>(rows.into_iter().collect())
        })
        .await
}

/// `timezone` 不在 PG 的时区名单里（含超长）→ `bad_request(timezone)`。加载名单失败不缓存，下次重试。
/// 合法时区的当地「今天」做 10s 进程短缓存，消除日志页并发查列表 / 汇总 / 折线时的重复 PG 往返。
pub(crate) async fn local_today(pg: &PgPool, timezone: &str) -> Result<NaiveDate, AppError> {
    if timezone.len() > 128 || !names(pg).await?.contains(timezone) {
        return Err(AppError::bad_request().with_param("timezone"));
    }
    let cache = TODAY_CACHE.get_or_init(|| RwLock::new(HashMap::new()));
    let now = Instant::now();
    {
        let guard = cache
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((expires_at, today)) = guard.get(timezone)
            && now < *expires_at
        {
            return Ok(*today);
        }
    }
    let today = okapi_store::timezone::pg_local_today(pg, timezone).await?;
    {
        let mut guard = cache
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.len() >= TODAY_CACHE_MAX_ENTRIES && !guard.contains_key(timezone) {
            guard.retain(|_, (expires_at, _)| now < *expires_at);
            if guard.len() >= TODAY_CACHE_MAX_ENTRIES {
                guard.clear();
            }
        }
        guard.insert(timezone.to_owned(), (now + TODAY_CACHE_TTL, today));
    }
    Ok(today)
}
