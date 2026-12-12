use super::{
    AppError, CoreState, Group, Query, load_published_pricing_cached, paging, serve_catalog,
    snapshot,
};
use axum::{
    extract::State,
    http::{HeaderMap, Method},
    response::Response,
};
use okapi_kernel::state::CachedCatalogResponse;
use okapi_store::listing::Slice;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

#[derive(Default, Deserialize)]
pub struct GroupQuery {
    #[serde(default)]
    cached: bool,
    limit: Option<i64>,
    offset: Option<i64>,
    q: Option<String>,
    code: Option<String>,
    model: Option<String>,
}

pub(super) struct Selection {
    pub slice: Slice,
    pub pattern: Option<String>,
    pub code: Option<String>,
    pub model: Option<String>,
}

impl Selection {
    pub(super) fn key_parts(&self) -> (i64, i64, Option<&str>, Option<&str>, Option<&str>) {
        (
            self.slice.capped_limit(),
            self.slice.offset,
            self.pattern.as_deref(),
            self.code.as_deref(),
            self.model.as_deref(),
        )
    }
}

#[derive(sqlx::FromRow)]
struct GroupPageRow {
    code: String,
    name: Option<String>,
    ratio: String,
    pools: Vec<String>,
    self_select: bool,
    is_default: bool,
    total_count: i64,
}

impl GroupPageRow {
    fn into_group(self) -> Group {
        Group {
            code: self.code,
            name: self.name,
            ratio: self.ratio,
            pools: self.pools,
            self_select: self.self_select,
            is_default: self.is_default,
        }
    }
}

const FROM: &str = r"FROM price_groups g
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
        JOIN pool_channels pc ON pc.channel_id = c.id
        WHERE m.model_name = $3 AND m.status = 1 AND c.status = 1 AND c.deleted_at IS NULL
        AND (EXISTS (SELECT 1 FROM price_group_pools gp WHERE gp.group_code = g.group_code AND gp.pool_code = pc.pool_code)
            OR (pc.pool_code = 'default' AND NOT EXISTS (SELECT 1 FROM price_group_pools gp WHERE gp.group_code = g.group_code)))
    ))";

async fn count_only(
    conn: &mut sqlx::PgConnection,
    selection: &Selection,
    user_id: Option<i64>,
    published: &serde_json::Value,
) -> Result<i64, AppError> {
    let mut count_query = sqlx::QueryBuilder::<sqlx::Postgres>::new("SELECT COUNT(*) ");
    count_query.push(FROM);
    Ok(count_query
        .build_query_scalar()
        .bind(&selection.pattern)
        .bind(&selection.code)
        .bind(&selection.model)
        .bind(user_id)
        .bind(published)
        .fetch_one(conn)
        .await
        .map_err(okapi_store::StoreError::from)?)
}

pub(super) async fn read(
    conn: &mut sqlx::PgConnection,
    selection: &Selection,
    user_id: Option<i64>,
    published: &serde_json::Value,
) -> Result<(Vec<Group>, paging::Meta), AppError> {
    let mut data_query = sqlx::QueryBuilder::<sqlx::Postgres>::new(
        "SELECT g.group_code AS code, g.description AS name, (pg.ratio_scaled / 1000000::numeric)::numeric(12,6)::text AS ratio, COALESCE((SELECT array_agg(gp.pool_code::text ORDER BY gp.position) FROM price_group_pools gp WHERE gp.group_code = g.group_code), ARRAY['default']::text[]) AS pools, g.self_select, g.is_default, COUNT(*) OVER() AS total_count ",
    );
    data_query
        .push(FROM)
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
        .await
        .map_err(okapi_store::StoreError::from)?;
    let total = match rows.first() {
        Some(first) => first.total_count,
        None if selection.slice.offset == 0 => 0,
        None => count_only(conn, selection, user_id, published).await?,
    };
    let groups: Vec<Group> = rows.into_iter().map(GroupPageRow::into_group).collect();
    let page = paging::Meta::new(total, selection.slice, groups.len());
    Ok((groups, page))
}

#[derive(Serialize)]
struct Catalog {
    groups: Vec<Group>,
    pricing_epoch: i64,
    #[serde(flatten)]
    page: paging::Meta,
}

/// Searchable public groups, optionally restricted to one configured model's pool chain.
pub async fn public_groups(
    State(state): State<CoreState>,
    Query(query): Query<GroupQuery>,
    headers: HeaderMap,
    method: Method,
) -> Result<Response, AppError> {
    let query_cached = query.cached;
    let selection = Selection {
        slice: paging::bounded(query.limit, query.offset, "limit", "offset")?,
        pattern: paging::pattern(paging::trimmed(query.q, 256, "q")?),
        code: paging::trimmed(query.code, 32, "code")?,
        model: paging::trimmed(query.model, 256, "model")?,
    };
    let user_id = super::viewer(&state, &headers).await?;
    let is_head = method == Method::HEAD;
    let key = serde_json::to_string(&("groups", is_head, user_id, selection.key_parts()))
        .map_err(|_| AppError::internal())?;
    let state_ref = &state;
    serve_catalog(
        state_ref,
        &headers,
        query_cached,
        key,
        is_head,
        async move {
            let mut tx = snapshot(state_ref).await?;
            let publication = load_published_pricing_cached(state_ref, &mut tx).await?;
            let published = publication.published_json.as_ref();
            if is_head {
                let total = count_only(&mut tx, &selection, user_id, published).await?;
                tx.commit().await.map_err(okapi_store::StoreError::from)?;
                return Ok(Arc::new(CachedCatalogResponse {
                    body: axum::body::Bytes::new(),
                    page_headers: Some((
                        total,
                        selection.slice.capped_limit(),
                        selection.slice.offset,
                    )),
                }));
            }
            let (groups, page) = read(&mut tx, &selection, user_id, published).await?;
            tx.commit().await.map_err(okapi_store::StoreError::from)?;
            let headers_meta = (page.total, page.limit, page.offset);
            let body = serde_json::to_vec(&Catalog {
                groups,
                page,
                pricing_epoch: publication.epoch,
            })
            .map(axum::body::Bytes::from)
            .map_err(|_| AppError::internal())?;
            Ok(Arc::new(CachedCatalogResponse {
                body,
                page_headers: Some(headers_meta),
            }))
        },
    )
    .await
}
