//! Opt-in dashboard query cache. Guards run before this helper; errors aren't cached.
//! 缓存本体挂在 `CoreState` 上，类型与构造在 `kernel::state`（网关构造状态时不引用 console）。
use axum::http::HeaderMap;
use okapi_kernel::error::AppError;
#[cfg(test)]
use okapi_kernel::state::build_query_cache as build;
use okapi_kernel::state::{CachedQueryRows, CoreState, QueryCache};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::future::Future;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

/// 新鲜窗口：30s 内直接命中；30–180s 走 Stale-While-Revalidate（秒回旧值 + 后台单飞刷新）。
const FRESH_TTL: Duration = Duration::from_secs(30);

/// 后台 SWR 刷新去重集合：同键同一时刻最多放行 1 个后台刷新任务。
static SWR_INFLIGHT: LazyLock<Mutex<HashSet<String>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

struct SwrGuard(String);
impl Drop for SwrGuard {
    fn drop(&mut self) {
        if let Ok(mut set) = SWR_INFLIGHT.lock() {
            set.remove(&self.0);
        }
    }
}

fn try_claim_swr(key: &str) -> Option<SwrGuard> {
    let mut set = SWR_INFLIGHT.lock().ok()?;
    set.insert(key.to_owned()).then(|| SwrGuard(key.to_owned()))
}

pub(super) fn allowed(headers: &HeaderMap) -> bool {
    !headers
        .get(axum::http::header::CACHE_CONTROL)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| {
            v.split(',').any(|part| {
                matches!(
                    part.trim().to_ascii_lowercase().as_str(),
                    "no-cache" | "no-store" | "max-age=0"
                )
            })
        })
}

/// 请求显式要求短缓存（`?cached=true` 或 `X-Okapi-Prefer-Cached: 1`）且未带 `Cache-Control: no-cache`。
/// 让首页待办 / 渠道状态条保持原 URL 契约的同时按需命中服务端缓存，手动刷新带 `no-cache` 时强制回源。
pub(super) fn prefer_cached(headers: &HeaderMap, query_cached: bool) -> bool {
    let header_opt_in = headers
        .get("x-okapi-prefer-cached")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.trim() == "1");
    (query_cached || header_opt_in) && allowed(headers)
}

/// 同一条 SQL 在不同统计时区下切出的日 / 小时桶不同：时区是键的一部分，改时区后不会命中旧结果。
/// 对 `(zone, sql, params)` 做长度前缀 SHA-256 摘要作为定长 64B 键，避免在 moka 与 SWR 表里常驻数 KB 原始 SQL。
fn key(sql: &str, params: &[(&str, &str)]) -> String {
    fn feed(hasher: &mut Sha256, part: &str) {
        hasher.update(u64::try_from(part.len()).unwrap_or(u64::MAX).to_le_bytes());
        hasher.update(part.as_bytes());
    }
    let zone = okapi_store::timezone::reporting_timezone().unwrap_or_default();
    let mut hasher = Sha256::new();
    feed(&mut hasher, zone);
    feed(&mut hasher, sql);
    hasher.update(
        u64::try_from(params.len())
            .unwrap_or(u64::MAX)
            .to_le_bytes(),
    );
    for (name, val) in params {
        feed(&mut hasher, name);
        feed(&mut hasher, val);
    }
    hex::encode(hasher.finalize())
}

async fn load(
    cache: &QueryCache,
    key: String,
    fresh_ttl: Duration,
    fetch: impl Future<Output = Result<Vec<Value>, AppError>>,
) -> Result<Arc<Vec<Value>>, AppError> {
    let entry = cache
        .try_get_with(key, async {
            fetch
                .await
                .map(|rows| CachedQueryRows::fresh(Arc::new(rows), fresh_ttl))
        })
        .await
        .map_err(|err| (*err).clone())?;
    Ok(entry.rows)
}

/// 规划成本高的大 SQL（完整分析源、测量覆盖）：ClickHouse 24.8 光分析规划就要单核 ~2s，
/// 与读多少行无关。一次刷新并发 6 条时，4 核机器上每条都拖过 15s 的执行上限被掐断。
/// 进 ClickHouse 前在这里排队，排队不计入它的执行时限，几条按序各自 ~2s 跑完。
const HEAVY_SQL_BYTES: usize = 16 * 1024;
static HEAVY_QUERIES: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

async fn execute_ch(
    ch: &okapi_store::ChClient,
    sql: &str,
    params: &[(&str, &str)],
) -> Result<Vec<Value>, AppError> {
    let _permit = if sql.len() >= HEAVY_SQL_BYTES {
        HEAVY_QUERIES.acquire().await.ok()
    } else {
        None
    };
    ch.query_with_params(sql, params)
        .await
        .map_err(AppError::from)
}

pub(super) async fn query(
    state: &CoreState,
    sql: &str,
    params: &[(&str, &str)],
    cached: bool,
) -> Result<Arc<Vec<Value>>, AppError> {
    let ch = state.ch.as_ref().ok_or_else(|| {
        AppError::new(
            axum::http::StatusCode::NOT_IMPLEMENTED,
            okapi_api::codes::STATS_DISABLED,
        )
    })?;
    let cache_key = key(sql, params);
    if cached {
        if let Some(entry) = state.stats_query_cache.get(&cache_key).await {
            let swr_key = format!("{}|{cache_key}", ch.base_url());
            if !entry.is_fresh()
                && let Some(guard) = try_claim_swr(&swr_key)
                && let Ok(handle) = tokio::runtime::Handle::try_current()
            {
                // Stale-While-Revalidate：秒回旧值，后台单飞刷新热缓存条目（按 CH 实例隔离去重，
                // 且若期间已有显式刷新写入更新鲜条目则不以旧结果倒灌覆盖）。
                let ch = ch.clone();
                let cache = state.stats_query_cache.clone();
                let refresh_key = cache_key.clone();
                let owned_sql = sql.to_owned();
                let owned_params: Vec<(String, String)> = params
                    .iter()
                    .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
                    .collect();
                handle.spawn(async move {
                    let _guard = guard;
                    let borrowed: Vec<(&str, &str)> = owned_params
                        .iter()
                        .map(|(k, v)| (k.as_str(), v.as_str()))
                        .collect();
                    if let Ok(rows) = execute_ch(&ch, &owned_sql, &borrowed).await {
                        if cache
                            .get(&refresh_key)
                            .await
                            .is_some_and(|cur| cur.is_fresh())
                        {
                            return;
                        }
                        cache
                            .insert(
                                refresh_key,
                                CachedQueryRows::fresh(Arc::new(rows), FRESH_TTL),
                            )
                            .await;
                    }
                });
            }
            return Ok(entry.rows);
        }
        load(
            &state.stats_query_cache,
            cache_key,
            FRESH_TTL,
            execute_ch(ch, sql, params),
        )
        .await
    } else {
        // Explicit refresh must also discard an older dashboard entry so navigating
        // back immediately cannot resurrect data that the user just refreshed.
        state.stats_query_cache.invalidate(&cache_key).await;
        execute_ch(ch, sql, params).await.map(Arc::new)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn identical_in_flight_queries_are_coalesced() {
        let cache = build();
        let calls = AtomicUsize::new(0);
        let request = || {
            load(&cache, "same".to_owned(), FRESH_TTL, async {
                calls.fetch_add(1, Ordering::Relaxed);
                tokio::task::yield_now().await;
                Ok(vec![json!({"requests": 12})])
            })
        };
        let (a, b, c) = tokio::join!(request(), request(), request());
        let (a, b, c) = (a.unwrap(), b.unwrap(), c.unwrap());
        assert!(Arc::ptr_eq(&a, &b));
        assert!(Arc::ptr_eq(&a, &c));
        assert_eq!(c.as_slice(), &[json!({"requests": 12})]);
        assert_eq!(calls.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn failures_are_not_retained() {
        let cache = build();
        assert!(
            load(&cache, "failed".to_owned(), FRESH_TTL, async {
                Err(AppError::internal())
            })
            .await
            .is_err()
        );
        assert_eq!(
            load(&cache, "failed".to_owned(), FRESH_TTL, async {
                Ok(vec![json!(1)])
            })
            .await
            .unwrap()
            .as_slice(),
            &[json!(1)]
        );
    }

    #[test]
    fn swr_inflight_guard_deduplicates_concurrent_refreshes() {
        let key = "swr_test_key_unique";
        let g1 = try_claim_swr(key);
        assert!(g1.is_some());
        assert!(try_claim_swr(key).is_none());
        drop(g1);
        assert!(try_claim_swr(key).is_some());
    }

    #[test]
    fn query_identity_includes_scope_parameters_and_refresh_bypasses_cache() {
        assert_ne!(
            key("SELECT {user:String}", &[("user", "1")]),
            key("SELECT {user:String}", &[("user", "2")])
        );
        let mut headers = HeaderMap::new();
        assert!(allowed(&headers));
        assert!(!prefer_cached(&headers, false));
        assert!(prefer_cached(&headers, true));
        headers.insert("x-okapi-prefer-cached", "1".parse().unwrap());
        assert!(prefer_cached(&headers, false));
        headers.insert("cache-control", "private, no-cache".parse().unwrap());
        assert!(!allowed(&headers));
        assert!(!prefer_cached(&headers, true));
        assert!(!prefer_cached(&headers, false));
    }
}
