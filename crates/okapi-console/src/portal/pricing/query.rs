use super::paging::{Meta, bounded, pattern, trimmed};
use super::{AppError, Ingress, PricingRow};
use okapi_store::listing::Slice;
use okapi_store::public_catalog::{
    CatalogFilter as Filter, CatalogSort as Sort, CatalogStatisticsRow as Statistics,
    VendorCountRow as VendorCount, catalog_statistics, count_catalog_models, list_catalog_models,
    list_catalog_vendors,
};
use serde::{Deserialize, Serialize};
use sqlx::PgConnection;

#[derive(Default, Deserialize)]
pub struct CatalogQuery {
    #[serde(default)]
    pub cached: bool,
    #[serde(default)]
    #[serde(rename = "paged")]
    _paged: bool,
    limit: Option<i64>,
    offset: Option<i64>,
    q: Option<String>,
    vendor: Option<String>,
    model: Option<String>,
    capability: Option<String>,
    group: Option<String>,
    endpoint: Option<String>,
    mode: Option<String>,
    available: Option<bool>,
    availability_group: Option<String>,
    vendors: Option<String>,
    sort: Option<String>,
    group_limit: Option<i64>,
    group_offset: Option<i64>,
    group_q: Option<String>,
    vendor_limit: Option<i64>,
    vendor_offset: Option<i64>,
    vendor_q: Option<String>,
}

pub(super) struct Selection {
    pub slice: Slice,
    pub filter: Filter,
    pub groups: super::groups::Selection,
    pub vendor_slice: Slice,
    pub vendor_pattern: Option<String>,
    pub sort: Sort,
}

impl Selection {
    pub(super) fn cache_key(&self, endpoint: &str, is_head: bool) -> String {
        serde_json::to_string(&(
            endpoint,
            is_head,
            self.slice.capped_limit(),
            self.slice.offset,
            &self.filter,
            self.groups.key_parts(),
            self.vendor_slice.capped_limit(),
            self.vendor_slice.offset,
            self.vendor_pattern.as_deref(),
            &self.sort,
        ))
        .expect("selection key tuple is JSON serializable")
    }
}

impl CatalogQuery {
    pub(super) fn validate(self) -> Result<Selection, AppError> {
        let slice = bounded(self.limit, self.offset, "limit", "offset")?;
        let capability = trimmed(self.capability, 32, "capability")?;
        if capability
            .as_deref()
            .is_some_and(|c| !okapi_store::model_config::CAPABILITIES.contains(&c))
        {
            return Err(AppError::bad_request().with_param("capability"));
        }
        let endpoint = self
            .endpoint
            .map(|value| {
                Ingress::ALL
                    .into_iter()
                    .find(|v| v.endpoint() == value.trim())
                    .ok_or_else(|| AppError::bad_request().with_param("endpoint"))
            })
            .transpose()?;
        let group = trimmed(self.group, 32, "group")?;
        let mode = trimmed(self.mode, 32, "mode")?;
        if mode
            .as_deref()
            .is_some_and(|v| !["ratio", "per_call", "tiered"].contains(&v))
        {
            return Err(AppError::bad_request().with_param("mode"));
        }
        let sort = match self.sort.as_deref() {
            None => Sort::Configured,
            Some("name") => Sort::Name,
            Some("input") => Sort::Input,
            Some("output") => Sort::Output,
            Some("context") => Sort::Context,
            _ => return Err(AppError::bad_request().with_param("sort")),
        };
        let vendors = vendor_aliases(self.vendors)?;
        Ok(Selection {
            slice,
            sort,
            groups: super::groups::Selection {
                slice: bounded(
                    self.group_limit,
                    self.group_offset,
                    "group_limit",
                    "group_offset",
                )?,
                pattern: pattern(trimmed(self.group_q, 256, "group_q")?),
                code: group.clone(),
                model: None,
            },
            vendor_slice: bounded(
                self.vendor_limit,
                self.vendor_offset,
                "vendor_limit",
                "vendor_offset",
            )?,
            vendor_pattern: pattern(trimmed(self.vendor_q, 128, "vendor_q")?),
            filter: Filter {
                user_id: None,
                pattern: pattern(trimmed(self.q, 256, "q")?),
                vendor: trimmed(self.vendor, 128, "vendor")?,
                model: trimmed(self.model, 256, "model")?,
                capability,
                group,
                endpoint: endpoint.map(Ingress::endpoint),
                mode,
                available: self.available.unwrap_or(false),
                vendors,
                price_group: trimmed(self.availability_group, 32, "availability_group")?,
            },
        })
    }
}

pub(super) async fn models(
    conn: &mut PgConnection,
    filter: &Filter,
    slice: Slice,
    sort: &Sort,
    published: &serde_json::Value,
) -> Result<(Vec<PricingRow>, Option<i64>), AppError> {
    let rows = list_catalog_models(conn, filter, slice, sort, published).await?;
    let known_total = rows
        .first()
        .map(|row| row.total_count)
        .or_else(|| (slice.offset == 0).then_some(0));
    Ok((rows, known_total))
}

pub(super) async fn models_count(
    conn: &mut PgConnection,
    filter: &Filter,
    published: &serde_json::Value,
) -> Result<i64, AppError> {
    Ok(count_catalog_models(conn, filter, published).await?)
}

#[derive(Serialize)]
pub(super) struct PageMeta {
    #[serde(flatten)]
    pub page: Meta,
    vendors: Vec<VendorCount>,
    vendors_page: Meta,
}

pub(super) async fn metadata(
    conn: &mut PgConnection,
    selection: &Selection,
    count: usize,
    known_total: Option<i64>,
    published: &serde_json::Value,
) -> Result<PageMeta, AppError> {
    let total = match known_total {
        Some(total) => total,
        None => models_count(&mut *conn, &selection.filter, published).await?,
    };
    let (vendors, vendors_page) = vendors(conn, selection, published).await?;
    Ok(PageMeta {
        page: Meta::new(total, selection.slice, count),
        vendors,
        vendors_page,
    })
}

async fn vendors(
    conn: &mut PgConnection,
    selection: &Selection,
    published: &serde_json::Value,
) -> Result<(Vec<VendorCount>, Meta), AppError> {
    let (vendors, total) = list_catalog_vendors(
        conn,
        &selection.filter,
        selection.vendor_pattern.as_deref(),
        selection.vendor_slice,
        published,
    )
    .await?;
    let page = Meta::new(total, selection.vendor_slice, vendors.len());
    Ok((vendors, page))
}

#[derive(Serialize)]
struct StatisticsPage {
    #[serde(flatten)]
    summary: Statistics,
    vendors: Vec<VendorCount>,
    vendors_page: Meta,
    pricing_epoch: i64,
}

/// Counts/facets only: never expand model records or their channel routes.
pub async fn public_statistics(
    axum::extract::State(state): axum::extract::State<super::CoreState>,
    super::Query(query): super::Query<CatalogQuery>,
    headers: axum::http::HeaderMap,
    method: axum::http::Method,
) -> Result<axum::response::Response, AppError> {
    let query_cached = query.cached;
    let mut selection = query.validate()?;
    selection.filter.user_id = super::viewer(&state, &headers).await?;
    let is_head = method == axum::http::Method::HEAD;
    let key = selection.cache_key("stats", is_head);
    let state_ref = &state;
    super::serve_catalog(
        state_ref,
        &headers,
        query_cached,
        key,
        is_head,
        async move {
            let mut tx = super::snapshot(state_ref).await?;
            let publication = super::load_published_pricing_cached(state_ref, &mut tx).await?;
            let published = publication.published_json.as_ref();
            if is_head {
                tx.commit().await.map_err(okapi_store::StoreError::from)?;
                return Ok(std::sync::Arc::new(
                    okapi_kernel::state::CachedCatalogResponse {
                        body: axum::body::Bytes::new(),
                        page_headers: None,
                    },
                ));
            }
            let summary = statistics(&mut tx, &selection.filter, published).await?;
            let (vendors, vendors_page) = vendors(&mut tx, &selection, published).await?;
            tx.commit().await.map_err(okapi_store::StoreError::from)?;
            let body = serde_json::to_vec(&StatisticsPage {
                summary,
                vendors,
                vendors_page,
                pricing_epoch: publication.epoch,
            })
            .map(axum::body::Bytes::from)
            .map_err(|_| AppError::internal())?;
            Ok(std::sync::Arc::new(
                okapi_kernel::state::CachedCatalogResponse {
                    body,
                    page_headers: None,
                },
            ))
        },
    )
    .await
}

async fn statistics(
    conn: &mut PgConnection,
    filter: &Filter,
    published: &serde_json::Value,
) -> Result<Statistics, AppError> {
    Ok(catalog_statistics(conn, filter, published).await?)
}

fn vendor_aliases(value: Option<String>) -> Result<Option<Vec<String>>, AppError> {
    let aliases = value
        .map(|v| {
            serde_json::from_str::<Vec<String>>(&v)
                .map_err(|_| AppError::bad_request().with_param("vendors"))
        })
        .transpose()?;
    if aliases
        .as_ref()
        .is_some_and(|v| v.is_empty() || v.len() > 128 || v.iter().any(|s| s.chars().count() > 128))
    {
        return Err(AppError::bad_request().with_param("vendors"));
    }
    Ok(aliases)
}
