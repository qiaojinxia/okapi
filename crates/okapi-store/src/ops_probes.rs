//! PostgreSQL 运行期目录探针查询（供 `okapi-kernel::ops::probes` 调用，将全部 SQL 收口在 `okapi-store` 内）。

use crate::error::StoreError;
use sqlx::PgPool;

#[derive(Debug, sqlx::FromRow)]
pub struct PgSampleRow {
    pub connections: i64,
    pub active: i64,
    pub database_bytes: i64,
}

#[derive(Debug, sqlx::FromRow)]
pub struct PgOverviewRow {
    pub version: String,
    pub max_conn: i32,
    pub conns: i64,
    pub active: i64,
    pub idle_tx: i64,
    pub db_bytes: i64,
    pub longest: Option<f64>,
    pub uptime: f64,
    pub hit: i64,
    pub read: i64,
    pub commit: i64,
    pub rollback: i64,
    pub deadlocks: i64,
}

pub async fn postgres_sample(pg: &PgPool) -> Result<PgSampleRow, StoreError> {
    Ok(sqlx::query_as::<_, PgSampleRow>(
        "SELECT count(*) FILTER (WHERE backend_type = 'client backend') AS connections,
                count(*) FILTER (WHERE backend_type = 'client backend' AND state = 'active') AS active,
                pg_database_size(current_database()) AS database_bytes
           FROM pg_stat_activity",
    )
    .fetch_one(pg)
    .await?)
}

pub async fn postgres_overview(pg: &PgPool) -> Result<PgOverviewRow, StoreError> {
    Ok(sqlx::query_as::<_, PgOverviewRow>(
        "SELECT current_setting('server_version') AS version,
                current_setting('max_connections')::int AS max_conn,
                a.conns,
                a.active,
                a.idle_tx,
                pg_database_size(current_database()) AS db_bytes,
                a.longest,
                extract(epoch FROM now() - pg_postmaster_start_time())::float8 AS uptime,
                d.blks_hit AS hit,
                d.blks_read AS read,
                d.xact_commit AS commit,
                d.xact_rollback AS rollback,
                d.deadlocks
           FROM (
             SELECT count(*) FILTER (WHERE backend_type = 'client backend') AS conns,
                    count(*) FILTER (WHERE backend_type = 'client backend' AND state = 'active') AS active,
                    count(*) FILTER (WHERE backend_type = 'client backend' AND state LIKE 'idle in transaction%') AS idle_tx,
                    extract(epoch FROM max(now() - query_start) FILTER (
                      WHERE state = 'active' AND pid <> pg_backend_pid()
                        AND backend_type = 'client backend'
                    ))::float8 AS longest
               FROM pg_stat_activity
           ) a
           CROSS JOIN (
             SELECT blks_hit, blks_read, xact_commit, xact_rollback, deadlocks
               FROM pg_stat_database
              WHERE datname = current_database()
           ) d",
    )
    .fetch_one(pg)
    .await?)
}

pub async fn largest_base_tables(pg: &PgPool) -> Result<Vec<(String, i64, i64)>, StoreError> {
    Ok(sqlx::query_as::<_, (String, i64, i64)>(
        "SELECT c.relname::text, pg_total_relation_size(c.oid), c.reltuples::bigint
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'm') AND NOT c.relispartition
          ORDER BY 2 DESC LIMIT 8",
    )
    .fetch_all(pg)
    .await?)
}

pub async fn partitioned_table_sizes(pg: &PgPool) -> Result<Vec<(String, i64, i64)>, StoreError> {
    Ok(sqlx::query_as::<_, (String, i64, i64)>(
        "SELECT p.relname::text, sum(pg_total_relation_size(c.oid))::bigint,
                sum(greatest(c.reltuples, 0))::bigint
           FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
           JOIN pg_class p ON p.oid = i.inhparent
           JOIN pg_namespace n ON n.oid = p.relnamespace
          WHERE n.nspname = 'public' GROUP BY p.relname",
    )
    .fetch_all(pg)
    .await?)
}
