//! 控制面展示名批量加载（优先命中 `CoreState::console_caches` 60s 缓存，仅回源 PG 缺失 ID）。
//! 不缓存未命中，新写入或已删除实体保持即时语义；全控制台共用单一实现，避免重复手写 SQL。
use moka::future::Cache;
use okapi_kernel::state::CoreState;
use std::collections::HashMap;
use std::future::Future;

async fn load_cached<V, F, Fut>(
    cache: &Cache<i64, V>,
    ids: &[i64],
    fetch: F,
) -> Result<HashMap<i64, V>, sqlx::Error>
where
    V: Clone + Send + Sync + 'static,
    F: FnOnce(Vec<i64>) -> Fut,
    Fut: Future<Output = Result<Vec<(i64, V)>, sqlx::Error>>,
{
    let mut unique: Vec<i64> = ids.iter().copied().filter(|&id| id > 0).collect();
    if unique.is_empty() {
        return Ok(HashMap::new());
    }
    unique.sort_unstable();
    unique.dedup();

    let mut found = HashMap::with_capacity(unique.len());
    let mut missing = Vec::new();
    for id in unique {
        if let Some(hit) = cache.get(&id).await {
            found.insert(id, hit);
        } else {
            missing.push(id);
        }
    }
    if !missing.is_empty() {
        for (id, value) in fetch(missing).await? {
            cache.insert(id, value.clone()).await;
            found.insert(id, value);
        }
    }
    Ok(found)
}

/// 批量加载 `user_id -> username`。
pub(crate) async fn load_users(
    state: &CoreState,
    ids: &[i64],
) -> Result<HashMap<i64, String>, sqlx::Error> {
    load_cached(&state.console_caches.users, ids, |missing| async move {
        okapi_store::names::usernames(&state.pg, &missing).await
    })
    .await
}

/// 批量加载 `api_key_id -> (name, key_prefix, user_id)`。
pub(crate) async fn load_api_keys(
    state: &CoreState,
    ids: &[i64],
) -> Result<HashMap<i64, (String, String, i64)>, sqlx::Error> {
    load_cached(&state.console_caches.api_keys, ids, |missing| async move {
        let rows = okapi_store::names::api_key_labels(&state.pg, &missing).await?;
        Ok(rows
            .into_iter()
            .map(|(id, name, prefix, owner)| (id, (name, prefix, owner)))
            .collect())
    })
    .await
}

/// 批量加载 `channel_id -> (name, provider)`。
pub(crate) async fn load_channels(
    state: &CoreState,
    ids: &[i64],
) -> Result<HashMap<i64, (String, String)>, sqlx::Error> {
    load_cached(&state.console_caches.channels, ids, |missing| async move {
        let rows = okapi_store::names::channel_labels(&state.pg, &missing).await?;
        Ok(rows
            .into_iter()
            .map(|(id, name, provider)| (id, (name, provider)))
            .collect())
    })
    .await
}
