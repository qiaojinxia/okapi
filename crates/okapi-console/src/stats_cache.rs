//! Opt-in dashboard query cache. Guards run before this helper; errors aren't cached.
//! 缓存本体挂在 `CoreState` 上，类型与构造在 `kernel::state`（网关构造状态时不引用 console）。
use axum::http::HeaderMap;
use okapi_engine::state::AppState;
use okapi_kernel::error::AppError;
use okapi_kernel::state::QueryCache;
#[cfg(test)]
use okapi_kernel::state::build_query_cache as build;
use serde_json::Value;
use std::{future::Future, sync::Arc};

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
fn key(sql: &str, params: &[(&str, &str)]) -> String {
    let zone = okapi_store::timezone::reporting_timezone().unwrap_or_default();
    serde_json::to_string(&(zone, sql, params)).expect("string tuple is JSON serializable")
}

async fn load(
    cache: &QueryCache,
    key: String,
    fetch: impl Future<Output = Result<Vec<Value>, AppError>>,
) -> Result<Arc<Vec<Value>>, AppError> {
    cache
        .try_get_with(key, async { fetch.await.map(Arc::new) })
        .await
        .map_err(|err| (*err).clone())
}

/// 规划成本高的大 SQL（完整分析源、测量覆盖）：ClickHouse 24.8 光分析规划就要单核 ~2s，
/// 与读多少行无关。一次刷新并发 6 条时，4 核机器上每条都拖过 15s 的执行上限被掐断。
/// 进 ClickHouse 前在这里排队，排队不计入它的执行时限，几条按序各自 ~2s 跑完。
const HEAVY_SQL_BYTES: usize = 16 * 1024;
static HEAVY_QUERIES: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

pub(super) async fn query(
    state: &AppState,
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
    let fetch = async {
        let _permit = if sql.len() >= HEAVY_SQL_BYTES {
            HEAVY_QUERIES.acquire().await.ok()
        } else {
            None
        };
        ch.query_with_params(sql, params)
            .await
            .map_err(AppError::from)
    };
    if cached {
        load(&state.stats_query_cache, key(sql, params), fetch).await
    } else {
        // Explicit refresh must also discard an older dashboard entry so navigating
        // back immediately cannot resurrect data that the user just refreshed.
        state.stats_query_cache.invalidate(&key(sql, params)).await;
        fetch.await.map(Arc::new)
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
            load(&cache, "same".to_owned(), async {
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
            load(&cache, "failed".to_owned(), async {
                Err(AppError::internal())
            })
            .await
            .is_err()
        );
        assert_eq!(
            load(&cache, "failed".to_owned(), async { Ok(vec![json!(1)]) })
                .await
                .unwrap()
                .as_slice(),
            &[json!(1)]
        );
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
