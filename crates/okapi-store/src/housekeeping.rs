//! Worker 例行维护持久化操作：月度分区预创建、到期余额用户分页、冷却 key 恢复与配置读取。

use crate::StoreError;
use chrono::{DateTime, Datelike, Utc};
use serde_json::Value;
use sqlx::PgPool;

/// 提前创建下月分区（`billing_records` / `billing_events` / `audit_logs`），返回本次新建的分区名。
pub async fn ensure_next_month_partitions(
    pg: &PgPool,
    now: DateTime<Utc>,
) -> Result<Vec<String>, StoreError> {
    let (y, m) = (now.year(), now.month());
    let (ny, nm) = if m == 12 { (y + 1, 1) } else { (y, m + 1) };
    let (ey, em) = if nm == 12 { (ny + 1, 1) } else { (ny, nm + 1) };

    let mut created = Vec::new();
    for table in ["billing_records", "billing_events", "audit_logs"] {
        let name = format!("{table}_y{ny}m{nm:02}");
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pg_class WHERE relname = $1)")
                .bind(&name)
                .fetch_one(pg)
                .await?;
        if exists {
            continue;
        }
        // DDL 无法参数化；标识符与日期均为内部生成（无注入面），显式声明 SqlSafe
        let ddl = format!(
            "CREATE TABLE IF NOT EXISTS {name} PARTITION OF {table} \
             FOR VALUES FROM ('{ny}-{nm:02}-01 00:00:00+00') TO ('{ey}-{em:02}-01 00:00:00+00')"
        );
        sqlx::query(sqlx::AssertSqlSafe(ddl)).execute(pg).await?;
        created.push(name);
    }
    Ok(created)
}

/// 分页查询余额有效期已到期（`< now`）的活跃用户 ID（按 `id > after_id` 稳定游标推进）。
pub async fn list_expired_balance_user_ids(
    pg: &PgPool,
    now: DateTime<Utc>,
    after_id: i64,
    limit: i64,
) -> Result<Vec<i64>, StoreError> {
    let ids = sqlx::query_scalar::<_, i64>(
        "SELECT id FROM users \
         WHERE balance_expires_at IS NOT NULL AND balance_expires_at < $1 \
           AND deleted_at IS NULL AND id > $2 \
         ORDER BY id LIMIT $3",
    )
    .bind(now)
    .bind(after_id)
    .bind(limit)
    .fetch_all(pg)
    .await?;
    Ok(ids)
}

/// 直接读取 `settings` 表中单个配置键的 JSON 值。
pub async fn load_setting(pg: &PgPool, key: &str) -> Result<Option<Value>, StoreError> {
    crate::admin::get_setting(pg, key).await
}

/// 将冷却期已过的渠道 key（`cooling(2)/rate_limited(3)/quota_exhausted(4)`）恢复为 `active(1)`（§3.4）；
/// banned(5)/invalid(6) 仅人工恢复。`cooling(2)` 保留连续失败计数（半开：恢复后很快再失败才能逐轮翻倍退避，
/// 下一次成功由 `channels::clear_key_failures` 清零），限流与配额冷却清零失败计数。
/// worker 经 `okapi_engine::key_health::recover_cooled` 调用，由它通知选路快照。
pub async fn recover_cooled_keys(pg: &PgPool) -> Result<u64, StoreError> {
    let result = sqlx::query(
        r"
        UPDATE channel_keys
        SET status = 1,
            failed_count = CASE WHEN status = 2 THEN failed_count ELSE 0 END,
            updated_at = now()
        WHERE status IN (2, 3, 4) AND cooldown_until IS NOT NULL AND cooldown_until < now()
        ",
    )
    .execute(pg)
    .await?;
    Ok(result.rows_affected())
}
