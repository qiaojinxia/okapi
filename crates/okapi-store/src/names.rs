//! 展示名与轻量元信息的有界批量点查（供控制面 `display_names` 缓存层与引擎补偿路径复用）。
use sqlx::PgPool;

/// 批量按用户 ID 查询用户名（空切片直接返回，零往返）。
pub async fn usernames(pool: &PgPool, ids: &[i64]) -> Result<Vec<(i64, String)>, sqlx::Error> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    sqlx::query_as("SELECT id, username FROM users WHERE id = ANY($1)")
        .bind(ids)
        .fetch_all(pool)
        .await
}

/// 批量按 API key ID 查询 `(name, key_prefix, user_id)`（空切片直接返回，零往返）。
pub async fn api_key_labels(
    pool: &PgPool,
    ids: &[i64],
) -> Result<Vec<(i64, String, String, i64)>, sqlx::Error> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    sqlx::query_as("SELECT id, name, key_prefix, user_id FROM api_keys WHERE id = ANY($1)")
        .bind(ids)
        .fetch_all(pool)
        .await
}

/// 批量按渠道 ID 查询 `(name, provider)`（空切片直接返回，零往返）。
pub async fn channel_labels(
    pool: &PgPool,
    ids: &[i64],
) -> Result<Vec<(i64, String, String)>, sqlx::Error> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    sqlx::query_as("SELECT id, name, provider FROM channels WHERE id = ANY($1)")
        .bind(ids)
        .fetch_all(pool)
        .await
}

/// 查询 API key 归属的团队成员 ID（旧版结算补偿日志补全用）。
pub async fn api_key_member_user_id(pool: &PgPool, key_id: i64) -> Result<Option<i64>, sqlx::Error> {
    let row: Option<Option<i64>> =
        sqlx::query_scalar("SELECT member_user_id FROM api_keys WHERE id = $1")
            .bind(key_id)
            .fetch_optional(pool)
            .await?;
    Ok(row.flatten())
}
