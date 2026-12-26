//! 管理面只读列表查询（IMPLEMENTATION §11.6 接口面清单）。
//!
//! 与 `admin` 模块分工：`admin` 放写操作与既有单点查询；本模块集中放**分页列表**，
//! 这些查询共性强（limit/offset + 总数 + 关键词 + 占用计数），集中便于统一护栏。
//!
//! 护栏（PG 只做点查与账本，看板聚合走 CH——见 00-project 红线）：
//! - 切片一律经 `Slice` 钳制上限，防管理端误传超大 limit 拖垮 PG；大表（令牌 / 兑换码）
//!   走 `Slice::capped_limit`，不存在"回全量"；
//! - 数据与 COUNT 两条查询 `try_join!` 并行；配置类列表全量取（`Slice::is_all`）时
//!   干脆不发 COUNT，`total = data.len()`（见 `count_unless_all`）；
//! - 只回配置与账本事实，不做跨表聚合统计（统计一律走 `ch` 模块 + 物化视图）；
//! - 列表附带"占用计数"，供删除前的引用检查（见 `mutate` 的 Conflict 语义）。

use crate::error::StoreError;
use chrono::{DateTime, Utc};
use serde::Serialize;
use sqlx::PgPool;

/// 单页上限。
pub const MAX_PAGE: i64 = 200;

/// 列表切片（limit ∈ [1, MAX_PAGE]，offset ≥ 0）。
///
/// 配置类列表：`limit = None` 回全量——下拉选项、全量校验这类调用方不分页，
/// 列表页才传 limit。大表（令牌 / 兑换码 / 用户）取 [`Slice::capped_limit`]：
/// 不传 limit 也封顶到 `MAX_PAGE`。无论切不切，`Page::total` 都是过滤后的真实总数，
/// 前端翻页器据此画页码。
#[derive(Debug, Clone, Copy, Default)]
pub struct Slice {
    pub limit: Option<i64>,
    pub offset: i64,
    /// Keyset 游标（`id < before_id`）：大表深度翻页走 O(1) 索引范围扫描，非空时忽略 `offset`。
    pub before_id: Option<i64>,
}

impl Slice {
    /// 全量（不分页）。
    pub const ALL: Self = Self {
        limit: None,
        offset: 0,
        before_id: None,
    };

    #[must_use]
    pub fn new(limit: Option<i64>, offset: i64) -> Self {
        Self {
            limit: limit.map(|l| l.clamp(1, MAX_PAGE)),
            offset: offset.max(0),
            before_id: None,
        }
    }

    #[must_use]
    pub fn with_before_id(mut self, before_id: Option<i64>) -> Self {
        self.before_id = before_id.filter(|id| *id > 0);
        if self.before_id.is_some() {
            self.offset = 0;
        }
        self
    }

    /// 大表专用的 limit：调用方没传也封顶到 `MAX_PAGE`，令牌 / 兑换码这类表不存在"回全量"。
    #[must_use]
    pub fn capped_limit(self) -> i64 {
        self.limit.unwrap_or(MAX_PAGE)
    }

    /// 全量且从头取：此时 `data.len()` 就是 total，COUNT 那一遍可以省掉。
    #[must_use]
    pub fn is_all(self) -> bool {
        self.limit.is_none() && self.offset == 0 && self.before_id.is_none()
    }
}

/// 计数查询按需执行：全量切片回 `None`（调用方用 `data.len()` 补 total），
/// 否则跑 `count`。与数据查询放进同一个 `try_join!` 即可并行——两条各占一个连接，
/// 管理面列表的规模下换掉一次串行 RTT 是划算的。
pub async fn count_unless_all<F, T>(slice: Slice, count: F) -> Result<Option<T>, sqlx::Error>
where
    F: Future<Output = Result<T, sqlx::Error>>,
{
    if slice.is_all() {
        Ok(None)
    } else {
        count.await.map(Some)
    }
}

/// 行数 → `total`。列表长度不可能超过 i64，转换失败只在不变量被破坏时出现，饱和处理即可。
#[must_use]
pub fn len_as_total(len: usize) -> i64 {
    i64::try_from(len).unwrap_or(i64::MAX)
}

/// LIKE / ILIKE 模式里的字面量转义。PG 默认以 `\` 为转义符（本仓查询都不写 `ESCAPE`），
/// 所以先转义 `\` 自身，再转义 `%` `_`：漏了 `\` 时搜 `C:\Users` 会变成 `C:Users`（`\U` 被吞成 `U`）。
#[must_use]
pub fn escape_like(text: &str) -> String {
    text.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

/// 关键词 → ILIKE 模式（`%关键词%`），关键词按字面匹配（见 [`escape_like`]）。
/// 所有走 `ILIKE $n` 的列表（含 console 层直写 SQL 的用户列表）都应经它，避免搜索词里的
/// 下划线被当成单字符通配。
#[must_use]
pub fn like_pattern(query: Option<&str>) -> Option<String> {
    query
        .map(str::trim)
        .filter(|q| !q.is_empty())
        .map(|q| format!("%{}%", escape_like(q)))
}

/// 分页信封（`total` 供前端翻页器）。
#[derive(Debug, Serialize)]
pub struct Page<T> {
    pub data: Vec<T>,
    pub total: i64,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct ModelListRow {
    pub model_name: String,
    pub display_name: Option<String>,
    pub vendor: Option<String>,
    pub status: i16,
    pub sort_order: i32,
    pub capabilities: serde_json::Value,
    pub context_window: Option<i32>,
    pub max_output: Option<i32>,
    pub catalog_config: serde_json::Value,
    /// 无定价行时为 None——模型已建但未定价属配置错误，管理端应高亮。
    pub pricing_mode: Option<String>,
    pub model_ratio: Option<String>,
    pub completion_ratio: Option<String>,
    pub cache_ratio: Option<String>,
    pub cache_write_ratio: Option<String>,
    pub audio_ratio: Option<String>,
    pub audio_completion_ratio: Option<String>,
    pub image_ratio: Option<String>,
    pub modality_ratios: Option<serde_json::Value>,
    pub server_tool_prices: Option<serde_json::Value>,
    pub per_call_price_micro: Option<i64>,
    pub tier_expr: Option<String>,
    pub tier_ratios: Option<serde_json::Value>,
    /// 模型级降级链（零候选时按序改投，DESIGN §3.4.1）。
    #[sqlx(json)]
    pub fallback_models: Vec<String>,
}

/// 模型列表切片 + 过滤集内的未定价数（模型页"只看未定价 (N)"按钮不必再拉全量数）。
#[derive(Debug)]
pub struct ModelList {
    pub page: Page<ModelListRow>,
    pub unpriced: i64,
}

/// 模型配置列表（含定价四轴）。倍率以 `::text` 出库保精度，展示层不做浮点运算。
/// LEFT JOIN 以暴露"未定价模型"；`unpriced` 只看这些配了一半的；`query` 匹配模型名 / 展示名。
pub async fn list_models(
    pool: &PgPool,
    query: Option<&str>,
    unpriced: bool,
    slice: Slice,
) -> Result<ModelList, StoreError> {
    let pattern = like_pattern(query);
    let (rows, counts) = tokio::try_join!(
        sqlx::query_as::<_, ModelListRow>(
            r"
        SELECT m.model_name, m.display_name, m.vendor, m.status, m.sort_order,
               m.capabilities, m.context_window, m.max_output, m.catalog_config, m.fallback_models,
               p.pricing_mode,
               p.model_ratio::text       AS model_ratio,
               p.completion_ratio::text  AS completion_ratio,
               p.cache_ratio::text       AS cache_ratio,
               p.cache_write_ratio::text AS cache_write_ratio,
               p.audio_ratio::text            AS audio_ratio,
               p.audio_completion_ratio::text AS audio_completion_ratio,
               p.image_ratio::text            AS image_ratio,
               p.modality_ratios,
               p.server_tool_prices,
               p.per_call_price_micro, p.tier_expr, p.tier_ratios
        FROM models m
        LEFT JOIN model_pricing p ON p.model_id = m.id
        WHERE ($1::text IS NULL OR m.model_name ILIKE $1 OR m.display_name ILIKE $1)
          AND (NOT $2::boolean OR p.pricing_mode IS NULL)
        ORDER BY m.sort_order, m.model_name
        LIMIT $3 OFFSET $4
        "
        )
        .bind(pattern.as_deref())
        .bind(unpriced)
        .bind(slice.limit)
        .bind(slice.offset)
        .fetch_all(pool),
        count_unless_all(
            slice,
            sqlx::query!(
                r#"SELECT COUNT(*) AS "total!",
                  COUNT(*) FILTER (WHERE p.pricing_mode IS NULL) AS "unpriced!"
           FROM models m LEFT JOIN model_pricing p ON p.model_id = m.id
           WHERE ($1::text IS NULL OR m.model_name ILIKE $1 OR m.display_name ILIKE $1)
             AND (NOT $2::boolean OR p.pricing_mode IS NULL)"#,
                pattern.as_deref(),
                unpriced
            )
            .fetch_one(pool)
        ),
    )?;
    // 全量时两个计数直接数手里的行
    let (total, unpriced) = counts.map_or_else(
        || {
            (
                len_as_total(rows.len()),
                len_as_total(rows.iter().filter(|r| r.pricing_mode.is_none()).count()),
            )
        },
        |c| (c.total, c.unpriced),
    );
    let data = rows;
    Ok(ModelList {
        page: Page { data, total },
        unpriced,
    })
}

#[derive(Debug, Serialize)]
pub struct GroupListRow {
    pub group_code: String,
    pub group_ratio: Option<String>,
    pub description: Option<String>,
    pub is_default: bool,
    pub sort_order: i32,
    /// 绑定该分组的用户数（删除前占用检查）。
    pub user_count: i64,
    /// 该分组的有序池列表（没配过就是只有 default）。
    pub pools: Vec<String>,
    /// 这些池里的渠道数（去重）。
    pub channel_count: i64,
    /// 用户可否在门户为自己的 key 自选此分组。
    pub self_select: bool,
    /// 分组内每用户分钟 / 小时请求上限（§11.32）；None = 不限。
    pub rpm_limit: Option<i32>,
    pub rph_limit: Option<i32>,
}

/// 渠道池列表行。
pub struct PoolListRow {
    pub pool_code: String,
    pub description: Option<String>,
    pub routing_strategy: String,
    /// 声明式调度策略文档（`channel_pools.policy`）。
    pub policy: serde_json::Value,
    /// 策略版本号（每次修改 `policy` 递增）。
    pub policy_version: i64,
    /// 池内渠道数。
    pub channel_count: i64,
    /// 池列表里有它的分组数 + 钉住它的令牌数（>0 时删除会被拒）。
    pub group_count: i64,
    pub key_count: i64,
}

/// 池详情的一个成员渠道。
#[derive(Debug, Serialize)]
pub struct PoolMemberRow {
    pub channel_id: i64,
    pub name: String,
    pub provider: String,
    pub status: i16,
    pub priority: i32,
    pub priority_override: Option<i32>,
    pub weight_override: Option<i32>,
    pub role: String,
    pub enabled: bool,
    pub tags: Vec<String>,
    pub model_filter: Option<Vec<String>>,
    pub models: Vec<String>,
    /// 该渠道当前可用 key 数（status=1 且不在冷却）。
    pub active_keys: i64,
}

/// 池详情：成员、能服务的模型并集、引用它的分组。
/// 分组抽屉与池抽屉都用它把"分组 → 池 → 渠道 → 模型"三跳在一处看全。
#[derive(Debug, Serialize)]
pub struct PoolDetail {
    pub pool_code: String,
    pub description: Option<String>,
    pub routing_strategy: String,
    pub policy: serde_json::Value,
    pub policy_version: i64,
    pub members: Vec<PoolMemberRow>,
    pub models: Vec<String>,
    pub groups: Vec<String>,
}

#[derive(sqlx::FromRow)]
struct PoolHeadDb {
    pool_code: String,
    description: Option<String>,
    routing_strategy: String,
    policy: serde_json::Value,
    policy_version: i64,
}

#[derive(sqlx::FromRow)]
struct PoolMemberDb {
    channel_id: i64,
    name: String,
    provider: String,
    status: i16,
    priority: i32,
    models: serde_json::Value,
    priority_override: Option<i32>,
    weight_override: Option<i32>,
    role: String,
    enabled: bool,
    tags: serde_json::Value,
    model_filter: Option<serde_json::Value>,
    active_keys: i64,
}

pub async fn pool_detail(pool: &PgPool, pool_code: &str) -> Result<Option<PoolDetail>, StoreError> {
    let head = sqlx::query_as::<_, PoolHeadDb>(
        r"SELECT pool_code, description, routing_strategy,
                 policy, policy_version
          FROM channel_pools WHERE pool_code = $1",
    )
    .bind(pool_code)
    .fetch_optional(pool)
    .await?;
    let Some(head) = head else {
        return Ok(None);
    };
    let members = sqlx::query_as::<_, PoolMemberDb>(
        r"
        SELECT c.id AS channel_id, c.name, c.provider, c.status, c.priority, c.models,
               pc.priority_override, pc.weight_override,
               pc.role, pc.enabled, pc.tags, pc.model_filter,
               COALESCE(ak.active_keys, 0)::bigint AS active_keys
        FROM pool_channels pc
        JOIN channels c ON c.id = pc.channel_id
        LEFT JOIN (
            SELECT channel_id, COUNT(*)::bigint AS active_keys
            FROM channel_keys
            WHERE status = 1 AND (cooldown_until IS NULL OR cooldown_until < now())
            GROUP BY channel_id
        ) ak ON ak.channel_id = c.id
        WHERE pc.pool_code = $1 AND c.deleted_at IS NULL
        ORDER BY COALESCE(pc.priority_override, c.priority) DESC, c.id
        ",
    )
    .bind(pool_code)
    .fetch_all(pool)
    .await?;
    let groups = sqlx::query_scalar!(
        r#"SELECT g.group_code FROM price_groups g
           JOIN price_group_pools gp ON gp.group_code = g.group_code
           WHERE gp.pool_code = $1 ORDER BY g.sort_order, g.group_code"#,
        pool_code
    )
    .fetch_all(pool)
    .await?;

    let mut models: Vec<String> = Vec::new();
    let members: Vec<PoolMemberRow> = members
        .into_iter()
        .map(|r| {
            let served: Vec<String> = serde_json::from_value(r.models).unwrap_or_default();
            let tags: Vec<String> = serde_json::from_value(r.tags).unwrap_or_default();
            let model_filter: Option<Vec<String>> =
                r.model_filter.and_then(|v| serde_json::from_value(v).ok());
            if r.status == 1 && r.enabled {
                for m in &served {
                    if !models.contains(m) {
                        models.push(m.clone());
                    }
                }
            }
            PoolMemberRow {
                channel_id: r.channel_id,
                name: r.name,
                provider: r.provider,
                status: r.status,
                priority: r.priority,
                priority_override: r.priority_override,
                weight_override: r.weight_override,
                role: r.role,
                enabled: r.enabled,
                tags,
                model_filter,
                models: served,
                active_keys: r.active_keys,
            }
        })
        .collect();
    models.sort();
    Ok(Some(PoolDetail {
        pool_code: head.pool_code,
        description: head.description,
        routing_strategy: head.routing_strategy,
        policy: head.policy,
        policy_version: head.policy_version,
        members,
        models,
        groups,
    }))
}

#[derive(sqlx::FromRow)]
struct PoolListRowDb {
    pool_code: String,
    description: Option<String>,
    routing_strategy: String,
    policy: serde_json::Value,
    policy_version: i64,
    channel_count: i64,
    group_count: i64,
    key_count: i64,
}

pub async fn list_pools(pool: &PgPool, slice: Slice) -> Result<Page<PoolListRow>, StoreError> {
    let (rows, total) = tokio::try_join!(
        sqlx::query_as::<_, PoolListRowDb>(
            r"
        SELECT p.pool_code, p.description, p.routing_strategy,
               p.policy, p.policy_version,
               COALESCE(pc.cnt, 0)::bigint AS channel_count,
               COALESCE(pg.cnt, 0)::bigint AS group_count,
               COALESCE(ak.cnt, 0)::bigint AS key_count
        FROM channel_pools p
        LEFT JOIN (
            SELECT pc.pool_code, COUNT(*) AS cnt
            FROM pool_channels pc
            JOIN channels c ON c.id = pc.channel_id
            WHERE c.deleted_at IS NULL
            GROUP BY pc.pool_code
        ) pc ON pc.pool_code = p.pool_code
        LEFT JOIN (
            SELECT pool_code, COUNT(*) AS cnt
            FROM price_group_pools
            GROUP BY pool_code
        ) pg ON pg.pool_code = p.pool_code
        LEFT JOIN (
            SELECT pool_override AS pool_code, COUNT(*) AS cnt
            FROM api_keys
            WHERE deleted_at IS NULL AND pool_override IS NOT NULL
            GROUP BY pool_override
        ) ak ON ak.pool_code = p.pool_code
        ORDER BY (p.pool_code <> 'default'), p.pool_code
        LIMIT $1 OFFSET $2
        ",
        )
        .bind(slice.limit)
        .bind(slice.offset)
        .fetch_all(pool),
        count_unless_all(
            slice,
            sqlx::query_scalar!(r#"SELECT COUNT(*)::bigint AS "c!" FROM channel_pools"#)
                .fetch_one(pool)
        ),
    )?;
    let total = total.unwrap_or_else(|| len_as_total(rows.len()));
    let data = rows
        .into_iter()
        .map(|r| PoolListRow {
            pool_code: r.pool_code,
            description: r.description,
            routing_strategy: r.routing_strategy,
            policy: r.policy,
            policy_version: r.policy_version,
            channel_count: r.channel_count,
            group_count: r.group_count,
            key_count: r.key_count,
        })
        .collect();
    Ok(Page { data, total })
}

#[derive(sqlx::FromRow)]
struct GroupListRowDb {
    group_code: String,
    group_ratio: Option<String>,
    description: Option<String>,
    is_default: bool,
    sort_order: i32,
    pools: Vec<String>,
    self_select: bool,
    rpm_limit: Option<i32>,
    rph_limit: Option<i32>,
    user_count: i64,
    channel_count: i64,
}

pub async fn list_groups(pool: &PgPool, slice: Slice) -> Result<Page<GroupListRow>, StoreError> {
    let (rows, total) = tokio::try_join!(
        sqlx::query_as::<_, GroupListRowDb>(
            r"
        SELECT g.group_code, g.group_ratio::text AS group_ratio, g.description,
               g.is_default, g.sort_order,
               COALESCE(gp.pools, ARRAY['default']::text[]) AS pools, g.self_select,
               g.rpm_limit, g.rph_limit,
               COALESCE(ug.cnt, 0)::bigint AS user_count,
               COALESCE(pc.cnt, 0)::bigint AS channel_count
        FROM price_groups g
        LEFT JOIN (
            SELECT group_code, COUNT(*) AS cnt
            FROM user_groups
            GROUP BY group_code
        ) ug ON ug.group_code = g.group_code
        LEFT JOIN (
            SELECT group_code, array_agg(pool_code::text ORDER BY position) AS pools
            FROM price_group_pools
            GROUP BY group_code
        ) gp ON gp.group_code = g.group_code
        LEFT JOIN LATERAL (
            SELECT COUNT(DISTINCT pc.channel_id) AS cnt
            FROM pool_channels pc
            JOIN channels c ON c.id = pc.channel_id
            WHERE c.deleted_at IS NULL
              AND pc.pool_code = ANY(COALESCE(gp.pools, ARRAY['default']::text[]))
        ) pc ON true
        ORDER BY g.sort_order, g.group_code
        LIMIT $1 OFFSET $2
        ",
        )
        .bind(slice.limit)
        .bind(slice.offset)
        .fetch_all(pool),
        count_unless_all(
            slice,
            sqlx::query_scalar!(r#"SELECT COUNT(*)::bigint AS "c!" FROM price_groups"#)
                .fetch_one(pool)
        ),
    )?;
    let total = total.unwrap_or_else(|| len_as_total(rows.len()));
    let data = rows
        .into_iter()
        .map(|r| GroupListRow {
            group_code: r.group_code,
            group_ratio: r.group_ratio,
            description: r.description,
            is_default: r.is_default,
            sort_order: r.sort_order,
            user_count: r.user_count,
            pools: r.pools,
            channel_count: r.channel_count,
            self_select: r.self_select,
            rpm_limit: r.rpm_limit,
            rph_limit: r.rph_limit,
        })
        .collect();
    Ok(Page { data, total })
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct ApiKeyListRow {
    pub id: i64,
    pub user_id: i64,
    pub username: String,
    pub team_id: Option<i64>,
    pub name: String,
    /// 只回前缀——密钥明文从不落库（仅存 SHA-256）。
    pub key_prefix: String,
    pub status: i16,
    pub quota_mode: i16,
    pub quota_micro: Option<i64>,
    pub daily_quota_micro: Option<i64>,
    pub monthly_quota_micro: Option<i64>,
    pub used_micro: i64,
    pub model_allowlist: Option<serde_json::Value>,
    pub group_override: Option<String>,
    pub pool_override: Option<String>,
    pub ip_allowlist: Option<serde_json::Value>,
    pub scopes: Option<serde_json::Value>,
    pub rpm_limit: Option<i32>,
    pub tpm_limit: Option<i32>,
    pub rpd_limit: Option<i32>,
    pub daily_token_limit: Option<i64>,
    pub max_concurrency: Option<i32>,
    pub expires_at: Option<DateTime<Utc>>,
    pub last_used_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
}

/// 令牌列表（管理员可跨用户；`user` = Some(uid) 限定单用户，供门户复用）。
/// 大表：`slice` 不带 limit 也封顶到 `MAX_PAGE`。
pub async fn list_api_keys(
    pool: &PgPool,
    user: Option<i64>,
    query: Option<&str>,
    slice: Slice,
) -> Result<Page<ApiKeyListRow>, StoreError> {
    let limit = slice.capped_limit();
    let offset = if slice.before_id.is_some() {
        0
    } else {
        slice.offset
    };
    let pattern = like_pattern(query);
    // 大表 limit 永远被封顶，data.len() 不等于 total，COUNT 不能省——只并行；带 before_id 时走 O(1) Keyset 扫描
    let (data, total) = tokio::try_join!(
        sqlx::query_as::<_, ApiKeyListRow>(
            r"
        SELECT k.id, k.user_id, u.username, k.team_id, k.name, k.key_prefix, k.status,
               k.quota_mode, k.quota_micro, k.daily_quota_micro, k.monthly_quota_micro,
               k.used_micro, k.model_allowlist,
               k.group_override, k.pool_override, k.ip_allowlist, k.scopes, k.rpm_limit, k.tpm_limit,
               k.rpd_limit, k.daily_token_limit, k.max_concurrency,
               k.expires_at, k.last_used_at, k.created_at
        FROM api_keys k JOIN users u ON u.id = k.user_id
        WHERE k.deleted_at IS NULL
          AND ($1::bigint IS NULL OR k.user_id = $1)
          AND ($2::text IS NULL OR k.name ILIKE $2 OR u.username ILIKE $2)
          AND ($5::bigint IS NULL OR k.id < $5)
        ORDER BY k.id DESC
        LIMIT $3 OFFSET $4
        ",
        )
        .bind(user)
        .bind(pattern.as_deref())
        .bind(limit)
        .bind(offset)
        .bind(slice.before_id)
        .fetch_all(pool),
        sqlx::query_scalar!(
            r#"SELECT COUNT(*)::bigint AS "c!"
           FROM api_keys k JOIN users u ON u.id = k.user_id
           WHERE k.deleted_at IS NULL
             AND ($1::bigint IS NULL OR k.user_id = $1)
             AND ($2::text IS NULL OR k.name ILIKE $2 OR u.username ILIKE $2)"#,
            user,
            pattern.as_deref()
        )
        .fetch_one(pool),
    )?;
    Ok(Page { data, total })
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct RedemptionListRow {
    pub id: i64,
    pub batch_id: uuid::Uuid,
    pub amount_micro: i64,
    pub status: i16,
    pub plan_code: Option<String>,
    pub bind_user_id: Option<i64>,
    pub max_per_ip: Option<i32>,
    pub redeemed_by: Option<i64>,
    pub redeemed_at: Option<DateTime<Utc>>,
    pub expires_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
}

/// 兑换码列表（**不含码明文**：只存 SHA-256，生成时一次性返回）。
/// 大表：`slice` 不带 limit 也封顶到 `MAX_PAGE`。
pub async fn list_redemptions(
    pool: &PgPool,
    batch: Option<uuid::Uuid>,
    status: Option<i16>,
    slice: Slice,
) -> Result<Page<RedemptionListRow>, StoreError> {
    let limit = slice.capped_limit();
    let offset = if slice.before_id.is_some() {
        0
    } else {
        slice.offset
    };
    let (data, total) = tokio::try_join!(
        sqlx::query_as::<_, RedemptionListRow>(
            r"
        SELECT r.id, r.batch_id, r.amount_micro, r.status, p.plan_code,
               r.bind_user_id, r.max_per_ip, r.redeemed_by, r.redeemed_at,
               r.expires_at, r.created_at
        FROM redemption_codes r
        LEFT JOIN plans p ON p.id = r.plan_id
        WHERE ($1::uuid IS NULL OR r.batch_id = $1)
          AND ($2::smallint IS NULL OR r.status = $2)
          AND ($5::bigint IS NULL OR r.id < $5)
        ORDER BY r.id DESC
        LIMIT $3 OFFSET $4
        ",
        )
        .bind(batch)
        .bind(status)
        .bind(limit)
        .bind(offset)
        .bind(slice.before_id)
        .fetch_all(pool),
        sqlx::query_scalar!(
            r#"SELECT COUNT(*)::bigint AS "c!" FROM redemption_codes
           WHERE ($1::uuid IS NULL OR batch_id = $1)
             AND ($2::smallint IS NULL OR status = $2)"#,
            batch,
            status
        )
        .fetch_one(pool),
    )?;
    Ok(Page { data, total })
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct PlanListRow {
    pub id: i64,
    pub plan_code: String,
    pub display_name: String,
    /// 0 充值模板 / 1 订阅（IMPLEMENTATION §11.28）。
    pub kind: i16,
    pub grant_micro: i64,
    pub group_code: Option<String>,
    pub balance_valid_days: Option<i32>,
    pub price_micro: i64,
    pub period: Option<i16>,
    pub window_hours: Option<i32>,
    pub weekly_quota_micro: Option<i64>,
    pub duration_days: Option<i32>,
    pub sort_order: i32,
    pub description: Option<String>,
    pub status: i16,
    pub created_at: DateTime<Utc>,
    /// 引用该套餐的兑换码数（删除前占用检查）。
    pub code_count: i64,
    /// 当前激活的订阅数（kind 1）。
    pub active_subscribers: i64,
}

pub async fn list_plans(pool: &PgPool, slice: Slice) -> Result<Page<PlanListRow>, StoreError> {
    let (data, total) = tokio::try_join!(
        sqlx::query_as::<_, PlanListRow>(
            "SELECT p.id, p.plan_code, p.display_name, p.kind, p.grant_micro, p.group_code,
                    p.balance_valid_days, p.price_micro, p.period, p.window_hours,
                    p.weekly_quota_micro, p.duration_days, p.sort_order,
                    p.description, p.status, p.created_at,
                    COALESCE(rc.cnt, 0)::bigint AS code_count,
                    COALESCE(us.cnt, 0)::bigint AS active_subscribers
             FROM plans p
             LEFT JOIN (
                 SELECT plan_id, COUNT(*) AS cnt
                 FROM redemption_codes
                 WHERE plan_id IS NOT NULL
                 GROUP BY plan_id
             ) rc ON rc.plan_id = p.id
             LEFT JOIN (
                 SELECT plan_id, COUNT(*) AS cnt
                 FROM user_subscriptions
                 WHERE status = 1
                 GROUP BY plan_id
             ) us ON us.plan_id = p.id
             ORDER BY p.id DESC
             LIMIT $1 OFFSET $2",
        )
        .bind(slice.limit)
        .bind(slice.offset)
        .fetch_all(pool),
        count_unless_all(
            slice,
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*)::bigint FROM plans").fetch_one(pool)
        ),
    )?;
    let total = total.unwrap_or_else(|| len_as_total(data.len()));
    Ok(Page { data, total })
}

#[derive(Debug, Serialize)]
pub struct SettingListRow {
    pub key: String,
    pub value: serde_json::Value,
    pub updated_by: Option<i64>,
    pub updated_at: DateTime<Utc>,
}

/// 系统设置全量（前端设置页一次拉齐；敏感键脱敏在 console 层做）。
pub async fn list_settings(pool: &PgPool) -> Result<Vec<SettingListRow>, StoreError> {
    let rows =
        sqlx::query!(r#"SELECT key, value, updated_by, updated_at FROM settings ORDER BY key"#)
            .fetch_all(pool)
            .await?;
    Ok(rows
        .into_iter()
        .map(|r| SettingListRow {
            key: r.key,
            value: r.value,
            updated_by: r.updated_by,
            updated_at: r.updated_at,
        })
        .collect())
}

#[derive(Debug, sqlx::FromRow, Serialize)]
pub struct AdminRoleRow {
    pub id: i64,
    pub role_code: String,
    pub display_name: String,
    pub permissions: serde_json::Value,
}

/// 分页列出自定义管理角色及总数。
pub async fn list_admin_roles(
    pool: &PgPool,
    slice: Slice,
) -> Result<Page<AdminRoleRow>, StoreError> {
    let (data, total) = tokio::try_join!(
        sqlx::query_as::<_, AdminRoleRow>(
            "SELECT id, role_code, display_name, permissions FROM admin_roles \
             ORDER BY id LIMIT $1 OFFSET $2",
        )
        .bind(slice.limit)
        .bind(slice.offset)
        .fetch_all(pool),
        count_unless_all(
            slice,
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*)::bigint FROM admin_roles")
                .fetch_one(pool)
        ),
    )?;
    let total = total.unwrap_or_else(|| len_as_total(data.len()));
    Ok(Page { data, total })
}

#[derive(Debug, sqlx::FromRow)]
pub struct BillingRecordSummary {
    pub user_id: i64,
    pub username: Option<String>,
    pub model_name: String,
    pub status: i16,
    pub log_type: i16,
    pub amount_micro: i64,
    pub original_amount_micro: i64,
    pub prompt_tokens: i32,
    pub completion_tokens: i32,
    pub error_code: Option<String>,
    pub created_at: DateTime<Utc>,
}

/// 按 `request_id` 查询最新账单摘要（管理面退款预览用）。
pub async fn lookup_billing_record(
    pool: &PgPool,
    request_id: uuid::Uuid,
) -> Result<Option<BillingRecordSummary>, StoreError> {
    Ok(sqlx::query_as::<_, BillingRecordSummary>(
        "SELECT br.user_id, u.username, br.model_name, br.status, br.log_type,
                br.amount_micro, br.original_amount_micro,
                br.prompt_tokens, br.completion_tokens,
                br.error_code, br.created_at
         FROM billing_records br
         LEFT JOIN users u ON u.id = br.user_id
         WHERE br.request_id = $1
         ORDER BY br.created_at DESC
         LIMIT 1",
    )
    .bind(request_id)
    .fetch_optional(pool)
    .await?)
}

/// 在历史读视图事务中按 `request_id` 查询财务账单状态（区分已退/未扣费/不存在）。
pub async fn billing_financial_status(
    conn: &mut sqlx::PgConnection,
    request_id: uuid::Uuid,
) -> Result<Option<i16>, StoreError> {
    Ok(sqlx::query_scalar::<_, i16>(
        "SELECT status FROM billing_financial_records WHERE request_id = $1 \
         ORDER BY created_at DESC LIMIT 1",
    )
    .bind(request_id)
    .fetch_optional(conn)
    .await?)
}

/// 批量按 `request_id`（及可选时间窗裁剪分区）查询财务账单状态（日志页对账补全用）。
pub async fn billing_financial_states(
    pool: &PgPool,
    ids: &[uuid::Uuid],
    window: Option<(DateTime<Utc>, DateTime<Utc>)>,
) -> Result<Vec<(uuid::Uuid, i64, i16)>, StoreError> {
    let rows = if let Some((from_ts, to_ts)) = window {
        sqlx::query_as::<_, (uuid::Uuid, i64, i16)>(
            "SELECT request_id, user_id, status FROM billing_financial_records \
             WHERE request_id = ANY($1) AND created_at >= $2 AND created_at <= $3",
        )
        .bind(ids)
        .bind(from_ts)
        .bind(to_ts)
        .fetch_all(pool)
        .await?
    } else {
        sqlx::query_as::<_, (uuid::Uuid, i64, i16)>(
            "SELECT request_id, user_id, status FROM billing_financial_records \
             WHERE request_id = ANY($1)",
        )
        .bind(ids)
        .fetch_all(pool)
        .await?
    };
    Ok(rows)
}

#[derive(Debug, sqlx::FromRow)]
pub struct ActiveModelPricingRow {
    pub model_name: String,
    pub pricing_mode: String,
    pub model_ratio: Option<String>,
    pub completion_ratio: Option<String>,
    pub cache_ratio: Option<String>,
    pub per_call_price_micro: Option<i64>,
}

/// 列出全部启用中模型的基线定价行（MCP `list_models_pricing` 用）。
pub async fn list_active_model_pricing(
    pool: &PgPool,
) -> Result<Vec<ActiveModelPricingRow>, StoreError> {
    Ok(sqlx::query_as::<_, ActiveModelPricingRow>(
        "SELECT m.model_name, p.pricing_mode,
                p.model_ratio::text AS model_ratio,
                p.completion_ratio::text AS completion_ratio,
                p.cache_ratio::text AS cache_ratio,
                p.per_call_price_micro
         FROM models m JOIN model_pricing p ON p.model_id = m.id
         WHERE m.status = 1 ORDER BY m.model_name",
    )
    .fetch_all(pool)
    .await?)
}

#[derive(Debug, sqlx::FromRow)]
pub struct BillingRecordDetail {
    pub request_id: uuid::Uuid,
    pub user_id: i64,
    pub api_key_id: Option<i64>,
    pub model_name: String,
    pub status: i16,
    pub log_type: i16,
    pub prompt_tokens: i32,
    pub cached_tokens: i32,
    pub completion_tokens: i32,
    pub reasoning_tokens: i32,
    pub amount_micro: i64,
    pub original_amount_micro: i64,
    pub discount_micro: i64,
    pub pricing_epoch: Option<i64>,
    pub pricing_snapshot: Option<serde_json::Value>,
    pub error_code: Option<String>,
    pub created_at: DateTime<Utc>,
}

/// 按 `request_id` 查询账单详情与定价快照（MCP `explain_bill` 用）。
pub async fn explain_billing_record(
    pool: &PgPool,
    request_id: uuid::Uuid,
) -> Result<Option<BillingRecordDetail>, StoreError> {
    Ok(sqlx::query_as::<_, BillingRecordDetail>(
        "SELECT request_id, user_id, api_key_id, model_name, status, log_type,
                prompt_tokens, cached_tokens, completion_tokens, reasoning_tokens,
                amount_micro, original_amount_micro, discount_micro,
                pricing_epoch, pricing_snapshot, error_code, created_at
         FROM billing_records WHERE request_id = $1",
    )
    .bind(request_id)
    .fetch_optional(pool)
    .await?)
}

pub struct McpLogSearch<'a> {
    pub days: i32,
    pub user_id: Option<i64>,
    pub model: Option<&'a str>,
    pub status: Option<i16>,
    pub limit: i64,
}

pub type McpLogRow = (
    uuid::Uuid,
    i64,
    String,
    i16,
    i64,
    Option<String>,
    DateTime<Utc>,
);

/// MCP `search_logs` 动态条件检索（固定时间下界避免跨全部分区扫描）。
pub async fn search_billing_logs(
    pool: &PgPool,
    filter: McpLogSearch<'_>,
) -> Result<Vec<McpLogRow>, StoreError> {
    let mut query = sqlx::QueryBuilder::<sqlx::Postgres>::new(
        "SELECT request_id, user_id, model_name, status, amount_micro, error_code, created_at \
         FROM billing_records WHERE created_at >= now() - make_interval(days => ",
    );
    query.push_bind(filter.days).push(")");
    if let Some(user_id) = filter.user_id {
        query.push(" AND user_id = ").push_bind(user_id);
    }
    if let Some(model) = filter.model {
        query.push(" AND model_name = ").push_bind(model);
    }
    if let Some(status) = filter.status {
        query.push(" AND status = ").push_bind(status);
    }
    query
        .push(" ORDER BY created_at DESC LIMIT ")
        .push_bind(filter.limit);
    Ok(query.build_query_as().fetch_all(pool).await?)
}

#[derive(Debug, sqlx::FromRow)]
pub struct CashflowRow {
    pub event_type: String,
    pub is_today: bool,
    pub is_credit: bool,
    pub delta: i64,
}

/// 资金流水按类型/当日/借贷方向汇总（管理面资金概况用）。
pub async fn cashflow_summary(pool: &PgPool, days: i32) -> Result<Vec<CashflowRow>, StoreError> {
    Ok(sqlx::query_as::<_, CashflowRow>(
        "SELECT event_type,
                (created_at >= date_trunc('day', now())) AS is_today,
                (delta_micro > 0) AS is_credit,
                SUM(delta_micro)::bigint AS delta
         FROM billing_events
         WHERE event_type IN ('recharge', 'adjust', 'expire')
           AND created_at >= now() - make_interval(days => $1)
           AND delta_micro <> 0
         GROUP BY event_type, 2, 3",
    )
    .bind(days)
    .fetch_all(pool)
    .await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slice_is_unbounded_without_limit_and_clamped_with_it() {
        let all = Slice::new(None, -3);
        assert_eq!(
            (all.limit, all.offset),
            (None, 0),
            "不传 limit 回全量，负 offset 收敛到 0"
        );
        let page = Slice::new(Some(10_000), 40);
        assert_eq!(
            (page.limit, page.offset),
            (Some(MAX_PAGE), 40),
            "给了 limit 才钳上限"
        );
        assert_eq!(
            Slice::new(Some(0), 0).limit,
            Some(1),
            "非法值收敛到合法下界"
        );
        assert_eq!((Slice::ALL.limit, Slice::ALL.offset), (None, 0));
    }

    #[test]
    fn capped_limit_never_returns_the_whole_table() {
        assert_eq!(Slice::ALL.capped_limit(), MAX_PAGE, "大表不传 limit 也封顶");
        assert_eq!(Slice::new(Some(50), 10).capped_limit(), 50);
        assert_eq!(Slice::new(Some(10_000), 0).capped_limit(), MAX_PAGE);
    }

    #[test]
    fn only_a_full_unoffset_slice_skips_the_count() {
        assert!(Slice::ALL.is_all());
        assert!(
            Slice::new(None, -1).is_all(),
            "负 offset 收敛到 0 后仍是全量"
        );
        assert!(
            !Slice::new(None, 5).is_all(),
            "跳过了前几行，data.len() 不再等于 total"
        );
        assert!(
            !Slice::new(Some(MAX_PAGE), 0).is_all(),
            "给了 limit 就可能截断"
        );
    }

    #[tokio::test]
    async fn count_unless_all_only_awaits_the_count_when_paged() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let ran = AtomicBool::new(false);
        let count = || async {
            ran.store(true, Ordering::SeqCst);
            Ok::<i64, sqlx::Error>(7)
        };
        assert_eq!(count_unless_all(Slice::ALL, count()).await.unwrap(), None);
        assert!(!ran.load(Ordering::SeqCst), "全量切片不得发 COUNT");

        let paged = Slice::new(Some(10), 0);
        assert_eq!(count_unless_all(paged, count()).await.unwrap(), Some(7));
        assert!(ran.load(Ordering::SeqCst));
    }

    #[test]
    fn like_pattern_escapes_wildcards() {
        assert_eq!(like_pattern(Some("ab")).as_deref(), Some("%ab%"));
        // 调用方传入的通配符必须被转义，否则 "%" 会退化为全表扫描
        assert_eq!(like_pattern(Some("a%b")).as_deref(), Some("%a\\%b%"));
        assert_eq!(like_pattern(Some("a_b")).as_deref(), Some("%a\\_b%"));
        // 反斜杠本身是 LIKE 转义符，必须先转义，否则 `\U` 会被当成字面 `U`
        assert_eq!(
            like_pattern(Some(r"C:\Users")).as_deref(),
            Some(r"%C:\\Users%")
        );
        assert_eq!(like_pattern(Some(r"a\%")).as_deref(), Some(r"%a\\\%%"));
        assert_eq!(like_pattern(Some("   ")), None, "空白视为不过滤");
        assert_eq!(like_pattern(None), None);
    }

    #[test]
    fn keyset_before_id_resets_offset_and_disables_is_all() {
        let s = Slice::new(Some(20), 40).with_before_id(Some(999));
        assert_eq!(s.before_id, Some(999));
        assert_eq!(s.offset, 0);
        assert!(!s.is_all());

        let zero = Slice::ALL.with_before_id(Some(0));
        assert_eq!(zero.before_id, None);
        assert!(zero.is_all());
    }
}
