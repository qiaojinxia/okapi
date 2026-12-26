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

use okapi_store::public_catalog::{
    CatalogGroupFilter, GroupPageRow, count_catalog_groups, list_catalog_groups,
};

fn into_group(row: GroupPageRow) -> Group {
    Group {
        code: row.code,
        name: row.name,
        ratio: row.ratio,
        pools: row.pools,
        self_select: row.self_select,
        is_default: row.is_default,
    }
}

fn to_store_filter(selection: &Selection) -> CatalogGroupFilter {
    CatalogGroupFilter {
        slice: selection.slice,
        pattern: selection.pattern.clone(),
        code: selection.code.clone(),
        model: selection.model.clone(),
    }
}

async fn count_only(
    conn: &mut sqlx::PgConnection,
    selection: &Selection,
    user_id: Option<i64>,
    published: &serde_json::Value,
) -> Result<i64, AppError> {
    let filter = to_store_filter(selection);
    Ok(count_catalog_groups(conn, &filter, user_id, published).await?)
}

pub(super) async fn read(
    conn: &mut sqlx::PgConnection,
    selection: &Selection,
    user_id: Option<i64>,
    published: &serde_json::Value,
) -> Result<(Vec<Group>, paging::Meta), AppError> {
    let filter = to_store_filter(selection);
    let (rows, total) = list_catalog_groups(conn, &filter, user_id, published).await?;
    let groups: Vec<Group> = rows.into_iter().map(into_group).collect();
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
