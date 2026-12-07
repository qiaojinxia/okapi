//! 站点资产清点仓储（PG 实体计数，6 路并行拉齐，不依赖 ClickHouse）。

use crate::error::StoreError;
use serde::Serialize;
use sqlx::PgPool;

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct UserInventoryCounts {
    pub total: i64,
    pub active: i64,
    pub new_today: i64,
    pub new_7d: i64,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct ApiKeyInventoryCounts {
    pub total: i64,
    pub active: i64,
    pub used_7d: i64,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct ChannelInventoryCounts {
    pub total: i64,
    pub healthy: i64,
    pub no_key: i64,
    pub auto_disabled: i64,
    pub disabled: i64,
    pub orphan: i64,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct ModelInventoryCounts {
    pub total: i64,
    pub priced: i64,
    pub served: i64,
}

#[derive(Debug, Serialize)]
pub struct ChannelKeyStatusCounts {
    pub active: i64,
    pub cooling: i64,
    pub rate_limited: i64,
    pub quota_exhausted: i64,
    pub banned: i64,
    pub invalid: i64,
}

#[derive(Debug, Serialize)]
pub struct SiteInventory {
    pub users: UserInventoryCounts,
    pub api_keys: ApiKeyInventoryCounts,
    pub channels: ChannelInventoryCounts,
    pub channel_keys: ChannelKeyStatusCounts,
    pub models: ModelInventoryCounts,
    pub groups: i64,
}

/// 统计渠道 key 六态分布（1 可用 / 2 冷却 / 3 限速 / 4 额度耗尽 / 5 封禁 / 6 凭证无效）。
pub async fn channel_key_status_counts(pg: &PgPool) -> Result<ChannelKeyStatusCounts, StoreError> {
    let rows = sqlx::query_as::<_, (i16, i64)>(
        "SELECT k.status, count(*)::bigint \
         FROM channel_keys k JOIN channels c ON c.id = k.channel_id \
         WHERE c.deleted_at IS NULL GROUP BY k.status",
    )
    .fetch_all(pg)
    .await?;
    let count = |status: i16| {
        rows.iter()
            .find(|(s, _)| *s == status)
            .map_or(0, |(_, n)| *n)
    };
    Ok(ChannelKeyStatusCounts {
        active: count(1),
        cooling: count(2),
        rate_limited: count(3),
        quota_exhausted: count(4),
        banned: count(5),
        invalid: count(6),
    })
}

/// 并行汇总站点实体规模（用户、密钥、渠道健康、渠道密钥状态、模型覆盖、定价分组）。
pub async fn load_site_inventory(pg: &PgPool) -> Result<SiteInventory, StoreError> {
    let (users, api_keys, channels, channel_keys, models, groups) = tokio::try_join!(
        async {
            sqlx::query_as::<_, UserInventoryCounts>(
                r"SELECT count(*)::bigint AS total,
                         count(*) FILTER (WHERE status = 1)::bigint AS active,
                         count(*) FILTER (WHERE created_at >= date_trunc('day', now()))::bigint AS new_today,
                         count(*) FILTER (WHERE created_at >= now() - interval '7 days')::bigint AS new_7d
                  FROM users WHERE deleted_at IS NULL AND kind = 'user'",
            )
            .fetch_one(pg)
            .await
            .map_err(StoreError::from)
        },
        async {
            sqlx::query_as::<_, ApiKeyInventoryCounts>(
                r"SELECT count(*)::bigint AS total,
                         count(*) FILTER (WHERE status = 1 AND (expires_at IS NULL OR expires_at > now()))::bigint AS active,
                         count(*) FILTER (WHERE last_used_at >= now() - interval '7 days')::bigint AS used_7d
                  FROM api_keys WHERE deleted_at IS NULL",
            )
            .fetch_one(pg)
            .await
            .map_err(StoreError::from)
        },
        async {
            sqlx::query_as::<_, ChannelInventoryCounts>(
                r"SELECT count(*)::bigint AS total,
                         count(*) FILTER (WHERE c.status = 1 AND EXISTS (
                             SELECT 1 FROM channel_keys k WHERE k.channel_id = c.id AND k.status = 1
                         ))::bigint AS healthy,
                         count(*) FILTER (WHERE c.status = 1 AND NOT EXISTS (
                             SELECT 1 FROM channel_keys k WHERE k.channel_id = c.id AND k.status = 1
                         ))::bigint AS no_key,
                         count(*) FILTER (WHERE c.status = 3)::bigint AS auto_disabled,
                         count(*) FILTER (WHERE c.status = 2)::bigint AS disabled,
                         count(*) FILTER (WHERE NOT EXISTS (
                             SELECT 1 FROM pool_channels pc WHERE pc.channel_id = c.id
                         ))::bigint AS orphan
                  FROM channels c WHERE c.deleted_at IS NULL",
            )
            .fetch_one(pg)
            .await
            .map_err(StoreError::from)
        },
        channel_key_status_counts(pg),
        async {
            sqlx::query_as::<_, ModelInventoryCounts>(
                r"SELECT count(*)::bigint AS total,
                         count(p.model_id)::bigint AS priced,
                         count(*) FILTER (WHERE EXISTS (
                             SELECT 1 FROM channels c
                             WHERE c.deleted_at IS NULL AND c.status = 1 AND c.models ? m.model_name
                         ))::bigint AS served
                  FROM models m LEFT JOIN model_pricing p ON p.model_id = m.id
                  WHERE m.status = 1",
            )
            .fetch_one(pg)
            .await
            .map_err(StoreError::from)
        },
        async {
            sqlx::query_scalar::<_, i64>("SELECT count(*)::bigint FROM price_groups")
                .fetch_one(pg)
                .await
                .map_err(StoreError::from)
        },
    )?;

    Ok(SiteInventory {
        users,
        api_keys,
        channels,
        channel_keys,
        models,
        groups,
    })
}
