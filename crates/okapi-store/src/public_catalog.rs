//! 公开模型与定价目录只读快照查询（供门户 `/api/pricing`、`/api/models`、`/api/groups` 复用）。

use crate::error::StoreError;
use crate::listing::Slice;
use serde::Serialize;
use serde_json::Value;
use sqlx::{PgConnection, PgPool, Postgres, QueryBuilder, Transaction};

const MODELS_FROM: &str = include_str!("public_catalog/filter.sql");

const GROUPS_FROM: &str = r"FROM price_groups g
    JOIN jsonb_to_recordset($5::jsonb -> 'groups') AS pg(group_code text, ratio_scaled bigint)
        ON pg.group_code = g.group_code
    WHERE ($1::text IS NULL OR g.group_code ILIKE $1 ESCAPE E'\\' OR g.description ILIKE $1 ESCAPE E'\\')
    AND ($2::text IS NULL OR g.group_code = $2)
    AND (g.self_select OR EXISTS (
        SELECT 1 FROM user_groups ug WHERE ug.group_code = g.group_code AND ug.user_id = $4
    ) OR (g.is_default AND NOT EXISTS (
        SELECT 1 FROM user_groups ug WHERE ug.user_id = $4 AND NOT EXISTS (
            SELECT 1 FROM user_subscriptions s WHERE s.user_id = ug.user_id AND s.status = 1
                AND s.granted_group AND s.group_code_snapshot = ug.group_code)
    )))
    AND ($3::text IS NULL OR EXISTS (
        SELECT 1 FROM models m
        JOIN jsonb_to_recordset($5::jsonb -> 'models') AS mp(model_name text)
            ON mp.model_name = m.model_name
        JOIN channels c ON c.models ? m.model_name
        JOIN pool_channels pc ON pc.channel_id = c.id AND pc.enabled = true
        WHERE m.model_name = $3 AND m.status = 1 AND c.status = 1 AND c.deleted_at IS NULL
        AND (EXISTS (SELECT 1 FROM price_group_pools gp WHERE gp.group_code = g.group_code AND gp.pool_code = pc.pool_code)
            OR (pc.pool_code = 'default' AND NOT EXISTS (SELECT 1 FROM price_group_pools gp WHERE gp.group_code = g.group_code)))
    ))";

#[derive(Default, Serialize)]
pub enum CatalogSort {
    #[default]
    Configured,
    Name,
    Input,
    Output,
    Context,
}

#[derive(Default, Serialize)]
pub struct CatalogFilter {
    pub user_id: Option<i64>,
    pub pattern: Option<String>,
    pub vendor: Option<String>,
    pub capability: Option<String>,
    pub model: Option<String>,
    pub group: Option<String>,
    pub endpoint: Option<&'static str>,
    pub mode: Option<String>,
    pub available: bool,
    pub vendors: Option<Vec<String>>,
    pub price_group: Option<String>,
}

pub struct CatalogGroupFilter {
    pub slice: Slice,
    pub pattern: Option<String>,
    pub code: Option<String>,
    pub model: Option<String>,
}

#[derive(sqlx::FromRow, Serialize)]
pub struct PricingModelRow {
    #[serde(rename = "model")]
    pub model_name: String,
    pub display_name: Option<String>,
    pub vendor: Option<String>,
    pub capabilities: Value,
    pub context_window: Option<i32>,
    pub max_output: Option<i32>,
    pub catalog_config: Value,
    #[serde(rename = "mode")]
    pub pricing_mode: String,
    pub model_ratio: Option<String>,
    pub completion_ratio: Option<String>,
    pub cache_ratio: Option<String>,
    pub cache_write_ratio: Option<String>,
    pub audio_ratio: Option<String>,
    pub audio_completion_ratio: Option<String>,
    pub image_ratio: Option<String>,
    pub modality_ratios: Option<Value>,
    pub server_tool_prices: Option<Value>,
    pub per_call_price_micro: Option<i64>,
    #[serde(skip)]
    pub total_count: i64,
}

#[derive(sqlx::FromRow)]
pub struct ServedRouteRow {
    pub model_name: String,
    pub pool_code: String,
    pub provider: String,
    pub upstream_model: String,
    pub responses_native: Option<bool>,
    pub capabilities: Value,
}

#[derive(sqlx::FromRow)]
pub struct GroupPageRow {
    pub code: String,
    pub name: Option<String>,
    pub ratio: String,
    pub pools: Vec<String>,
    pub self_select: bool,
    pub is_default: bool,
    pub total_count: i64,
}

#[derive(Serialize, sqlx::FromRow)]
pub struct VendorCountRow {
    pub vendor: Option<String>,
    pub count: i64,
    #[serde(skip)]
    pub total_count: i64,
}

#[derive(Serialize, sqlx::FromRow)]
pub struct CatalogStatisticsRow {
    pub total: i64,
    pub has_context: bool,
    pub capabilities: Vec<String>,
}

/// 启动 `REPEATABLE READ, READ ONLY` 快照事务，保证目录各分片读到一致版本。
pub async fn begin_read_only_snapshot(
    pg: &PgPool,
) -> Result<Transaction<'static, Postgres>, StoreError> {
    let mut tx = pg.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await?;
    Ok(tx)
}

pub async fn latest_pricing_epoch(conn: &mut PgConnection) -> Result<Option<i64>, StoreError> {
    Ok(
        sqlx::query_scalar("SELECT epoch FROM pricing_epochs ORDER BY epoch DESC LIMIT 1")
            .fetch_optional(conn)
            .await?,
    )
}

pub async fn pricing_epoch_snapshot(
    conn: &mut PgConnection,
    epoch: i64,
) -> Result<Value, StoreError> {
    Ok(
        sqlx::query_scalar("SELECT snapshot FROM pricing_epochs WHERE epoch = $1")
            .bind(epoch)
            .fetch_one(conn)
            .await?,
    )
}

pub async fn list_served_routes(
    conn: &mut PgConnection,
    models: Option<&[String]>,
    pools: Option<&[String]>,
) -> Result<Vec<ServedRouteRow>, StoreError> {
    Ok(sqlx::query_as(
        r"SELECT DISTINCT mn.name AS model_name, pc.pool_code,
                  c.provider, COALESCE(c.model_mapping ->> mn.name, mn.name) AS upstream_model,
                  CASE WHEN jsonb_typeof(c.settings -> 'responses_native') = 'boolean'
                       THEN (c.settings ->> 'responses_native')::boolean END AS responses_native,
                  c.capabilities
           FROM channels c
           CROSS JOIN LATERAL jsonb_array_elements_text(c.models) AS mn(name)
           JOIN pool_channels pc ON pc.channel_id = c.id AND pc.enabled = true
           WHERE c.status = 1 AND c.deleted_at IS NULL
             AND ($1::text[] IS NULL OR (c.models ?| $1 AND mn.name = ANY($1)))
             AND ($2::text[] IS NULL OR pc.pool_code = ANY($2))",
    )
    .bind(models)
    .bind(pools)
    .fetch_all(conn)
    .await?)
}

fn order_clause(sort: &CatalogSort) -> &'static str {
    match sort {
        CatalogSort::Configured => " ORDER BY m.sort_order, m.model_name",
        CatalogSort::Name => {
            " ORDER BY lower(COALESCE(NULLIF(m.display_name, ''), m.model_name)), m.model_name"
        }
        CatalogSort::Context => {
            " ORDER BY NULLIF(GREATEST(m.context_window, 0), 0) DESC NULLS LAST, lower(COALESCE(NULLIF(m.display_name, ''), m.model_name)), m.model_name"
        }
        CatalogSort::Input => include_str!("public_catalog/sort-input.sql"),
        CatalogSort::Output => include_str!("public_catalog/sort-output.sql"),
    }
}

pub async fn list_catalog_models(
    conn: &mut PgConnection,
    filter: &CatalogFilter,
    slice: Slice,
    sort: &CatalogSort,
    published: &Value,
) -> Result<Vec<PricingModelRow>, StoreError> {
    let mut sql = QueryBuilder::<Postgres>::new(
        r"SELECT m.model_name, m.display_name, m.vendor, p.pricing_mode,
        m.capabilities, m.context_window, m.max_output, m.catalog_config,
        (p.model_ratio_scaled / 1000000::numeric)::numeric(12,6)::text AS model_ratio,
        (p.completion_ratio_scaled / 1000000::numeric)::numeric(12,6)::text AS completion_ratio,
        (p.cache_ratio_scaled / 1000000::numeric)::numeric(12,6)::text AS cache_ratio,
        (p.cache_write_ratio_scaled / 1000000::numeric)::numeric(12,6)::text AS cache_write_ratio,
        (p.audio_ratio_scaled / 1000000::numeric)::numeric(12,6)::text AS audio_ratio,
        (p.audio_completion_ratio_scaled / 1000000::numeric)::numeric(12,6)::text AS audio_completion_ratio,
        (p.image_ratio_scaled / 1000000::numeric)::numeric(12,6)::text AS image_ratio,
        p.modality_ratios, p.server_tool_prices, p.per_call_price_micro,
        COUNT(*) OVER() AS total_count
        ",
    );
    sql.push(MODELS_FROM)
        .push(order_clause(sort))
        .push(" LIMIT $13 OFFSET $14");
    Ok(sql
        .build_query_as()
        .bind(&filter.pattern)
        .bind(&filter.vendor)
        .bind(&filter.capability)
        .bind(&filter.model)
        .bind(&filter.group)
        .bind(filter.endpoint)
        .bind(filter.user_id)
        .bind(published)
        .bind(&filter.mode)
        .bind(filter.available)
        .bind(&filter.vendors)
        .bind(&filter.price_group)
        .bind(slice.capped_limit())
        .bind(slice.offset)
        .fetch_all(conn)
        .await?)
}

pub async fn count_catalog_models(
    conn: &mut PgConnection,
    filter: &CatalogFilter,
    published: &Value,
) -> Result<i64, StoreError> {
    let mut count_query = QueryBuilder::<Postgres>::new("SELECT COUNT(*) ");
    count_query.push(MODELS_FROM);
    Ok(count_query
        .build_query_scalar()
        .bind(&filter.pattern)
        .bind(&filter.vendor)
        .bind(&filter.capability)
        .bind(&filter.model)
        .bind(&filter.group)
        .bind(filter.endpoint)
        .bind(filter.user_id)
        .bind(published)
        .bind(&filter.mode)
        .bind(filter.available)
        .bind(&filter.vendors)
        .bind(&filter.price_group)
        .fetch_one(conn)
        .await?)
}

fn vendor_sql(count: bool) -> QueryBuilder<Postgres> {
    let mut sql = QueryBuilder::new(if count { "SELECT COUNT(*) FROM (" } else { "" });
    sql.push(if count {
        "SELECT NULLIF(lower(btrim(m.vendor)), '') AS vendor, COUNT(*) AS count "
    } else {
        "SELECT NULLIF(lower(btrim(m.vendor)), '') AS vendor, COUNT(*) AS count, COUNT(*) OVER() AS total_count "
    })
    .push(MODELS_FROM)
    .push(r" AND ($13::text IS NULL OR m.vendor ILIKE $13 ESCAPE E'\\') GROUP BY 1");
    sql.push(if count {
        ") facets"
    } else {
        " ORDER BY 1 NULLS LAST LIMIT $14 OFFSET $15"
    });
    sql
}

pub async fn list_catalog_vendors(
    conn: &mut PgConnection,
    filter: &CatalogFilter,
    vendor_pattern: Option<&str>,
    vendor_slice: Slice,
    published: &Value,
) -> Result<(Vec<VendorCountRow>, i64), StoreError> {
    let mut data_query = vendor_sql(false);
    let vendors: Vec<VendorCountRow> = data_query
        .build_query_as()
        .bind(&filter.pattern)
        .bind(Option::<&str>::None)
        .bind(&filter.capability)
        .bind(&filter.model)
        .bind(&filter.group)
        .bind(filter.endpoint)
        .bind(filter.user_id)
        .bind(published)
        .bind(&filter.mode)
        .bind(filter.available)
        .bind(Option::<Vec<String>>::None)
        .bind(&filter.price_group)
        .bind(vendor_pattern)
        .bind(vendor_slice.capped_limit())
        .bind(vendor_slice.offset)
        .fetch_all(&mut *conn)
        .await?;
    let total = match vendors.first() {
        Some(first) => first.total_count,
        None if vendor_slice.offset == 0 => 0,
        None => {
            let mut count_query = vendor_sql(true);
            count_query
                .build_query_scalar()
                .bind(&filter.pattern)
                .bind(Option::<&str>::None)
                .bind(&filter.capability)
                .bind(&filter.model)
                .bind(&filter.group)
                .bind(filter.endpoint)
                .bind(filter.user_id)
                .bind(published)
                .bind(&filter.mode)
                .bind(filter.available)
                .bind(Option::<Vec<String>>::None)
                .bind(&filter.price_group)
                .bind(vendor_pattern)
                .fetch_one(conn)
                .await?
        }
    };
    Ok((vendors, total))
}

pub async fn catalog_statistics(
    conn: &mut PgConnection,
    filter: &CatalogFilter,
    published: &Value,
) -> Result<CatalogStatisticsRow, StoreError> {
    let mut sql =
        QueryBuilder::<Postgres>::new("WITH visible AS (SELECT m.context_window, m.capabilities ");
    sql.push(MODELS_FROM).push(
        ") SELECT COUNT(*) AS total, COALESCE(BOOL_OR(context_window > 0), false) AS has_context,
         ARRAY(SELECT DISTINCT c.key FROM visible v CROSS JOIN LATERAL jsonb_each(v.capabilities) c
             WHERE c.value = 'true'::jsonb AND c.key = ANY($13::text[]) ORDER BY c.key) AS capabilities FROM visible",
    );
    Ok(sql
        .build_query_as()
        .bind(&filter.pattern)
        .bind(&filter.vendor)
        .bind(&filter.capability)
        .bind(&filter.model)
        .bind(&filter.group)
        .bind(filter.endpoint)
        .bind(filter.user_id)
        .bind(published)
        .bind(&filter.mode)
        .bind(filter.available)
        .bind(&filter.vendors)
        .bind(&filter.price_group)
        .bind(crate::model_config::CAPABILITIES)
        .fetch_one(conn)
        .await?)
}

pub async fn count_catalog_groups(
    conn: &mut PgConnection,
    selection: &CatalogGroupFilter,
    user_id: Option<i64>,
    published: &Value,
) -> Result<i64, StoreError> {
    let mut count_query = QueryBuilder::<Postgres>::new("SELECT COUNT(*) ");
    count_query.push(GROUPS_FROM);
    Ok(count_query
        .build_query_scalar()
        .bind(&selection.pattern)
        .bind(&selection.code)
        .bind(&selection.model)
        .bind(user_id)
        .bind(published)
        .fetch_one(conn)
        .await?)
}

pub async fn list_catalog_groups(
    conn: &mut PgConnection,
    selection: &CatalogGroupFilter,
    user_id: Option<i64>,
    published: &Value,
) -> Result<(Vec<GroupPageRow>, i64), StoreError> {
    let mut data_query = QueryBuilder::<Postgres>::new(
        "SELECT g.group_code AS code, g.description AS name, (pg.ratio_scaled / 1000000::numeric)::numeric(12,6)::text AS ratio, COALESCE((SELECT array_agg(gp.pool_code::text ORDER BY gp.position) FROM price_group_pools gp WHERE gp.group_code = g.group_code), ARRAY['default']::text[]) AS pools, g.self_select, g.is_default, COUNT(*) OVER() AS total_count ",
    );
    data_query
        .push(GROUPS_FROM)
        .push(" ORDER BY g.sort_order, g.group_code LIMIT $6 OFFSET $7");
    let rows: Vec<GroupPageRow> = data_query
        .build_query_as()
        .bind(&selection.pattern)
        .bind(&selection.code)
        .bind(&selection.model)
        .bind(user_id)
        .bind(published)
        .bind(selection.slice.capped_limit())
        .bind(selection.slice.offset)
        .fetch_all(&mut *conn)
        .await?;
    let total = match rows.first() {
        Some(first) => first.total_count,
        None if selection.slice.offset == 0 => 0,
        None => count_catalog_groups(conn, selection, user_id, published).await?,
    };
    Ok((rows, total))
}
