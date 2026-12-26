//! 对话内容存档的双后端存储层：ClickHouse 启用时优先落 ClickHouse（ZSTD 压缩 + 独立表），
//! 未启用 ClickHouse（或 ClickHouse 临时不可用）时自动落 PostgreSQL（TOAST 压缩）。
//!
//! 按后端拆分为 `ch`（ClickHouse）与 `pg`（PostgreSQL）；本模块承载公共数据结构与双后端路由、降级与合并编排。

mod ch;
mod pg;

use crate::{ChClient, StoreError};
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use uuid::Uuid;

const PREVIEW_CHARS: usize = 160;
const MAX_PAGE: u32 = 200;
const MAX_OFFSET: u32 = 10_000;

/// 完整的单笔对话存档记录。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArchiveRecord {
    pub request_id: Uuid,
    pub user_id: i64,
    pub api_key_id: i64,
    pub channel_id: i64,
    pub model: String,
    pub requested_model: String,
    pub endpoint: String,
    pub is_stream: bool,
    pub status_code: i16,
    pub error_code: String,
    pub request_body: String,
    pub response_body: String,
    pub response_text: String,
    pub reasoning_text: String,
    pub tool_calls: String,
    pub truncated: bool,
    pub created_at: DateTime<Utc>,
    #[serde(default)]
    pub storage: String,
}

/// 列表页用的轻量摘要（避免把几百 KB 原文一次性拉给列表页）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArchiveSummary {
    pub request_id: Uuid,
    pub user_id: i64,
    pub api_key_id: i64,
    pub channel_id: i64,
    pub model: String,
    pub requested_model: String,
    pub endpoint: String,
    pub is_stream: bool,
    pub status_code: i16,
    pub error_code: String,
    pub request_preview: String,
    pub response_preview: String,
    pub truncated: bool,
    pub created_at: DateTime<Utc>,
    pub storage: String,
}

/// 列表检索过滤条件。
#[derive(Debug, Clone, Default)]
pub struct ArchiveFilter {
    pub user_id: Option<i64>,
    pub api_key_id: Option<i64>,
    pub model: Option<String>,
    pub request_id: Option<Uuid>,
    pub search: Option<String>,
    pub hours: Option<u32>,
    pub limit: u32,
    pub offset: u32,
}

/// 存档存储状态统计。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArchiveStats {
    pub backend: String,
    pub clickhouse_enabled: bool,
    pub total_count: u64,
    pub pg_count: u64,
    pub ch_count: Option<u64>,
    pub oldest_at: Option<DateTime<Utc>>,
    pub newest_at: Option<DateTime<Utc>>,
}

/// 一次清理任务的执行结果。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PruneReport {
    pub pg_deleted: u64,
    pub ch_deleted_requested: bool,
    pub cutoff: Option<DateTime<Utc>>,
}

/// 一页存档摘要，连同实际读的是哪个后端（`"clickhouse"` / `"postgres"`）。
#[derive(Debug, Clone)]
pub struct ArchivePage {
    pub rows: Vec<ArchiveSummary>,
    pub backend: &'static str,
}

/// 幂等确保 ClickHouse `conversation_archives` 表存在（按 `ChClient` 单飞缓存，避免并发 DDL 风暴）。
pub async fn ensure_ch_table(ch: &ChClient) -> Result<(), StoreError> {
    ch.ensure_archive_table(ch::CH_CREATE_TABLE_SQL).await
}

fn preview_text(input: &str) -> String {
    let collapsed = input.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut out = String::new();
    for (idx, ch) in collapsed.chars().enumerate() {
        if idx >= PREVIEW_CHARS {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

/// 写入一条对话存档：ClickHouse 启用时优先写 ClickHouse，失败时自动降级到 PostgreSQL；
/// 未启用 ClickHouse 时直接写 PostgreSQL。返回实际落盘后端名（`"clickhouse"` 或 `"postgres"`）。
pub async fn insert(
    pg_pool: &PgPool,
    ch_client: Option<&ChClient>,
    record: &ArchiveRecord,
) -> Result<&'static str, StoreError> {
    insert_batch(pg_pool, ch_client, std::slice::from_ref(record)).await
}

/// 批量写入对话存档：ClickHouse 启用时以单次多行 `JSONEachRow` 写入（避免高频单行写入引发
/// MergeTree part 碎片化与合并放大），失败时自动整批降级为 PostgreSQL `UNNEST` 批量写。
pub async fn insert_batch(
    pg_pool: &PgPool,
    ch_client: Option<&ChClient>,
    records: &[ArchiveRecord],
) -> Result<&'static str, StoreError> {
    if records.is_empty() {
        return Ok(if ch_client.is_some() {
            "clickhouse"
        } else {
            "postgres"
        });
    }
    if let Some(ch_client) = ch_client {
        match ch::insert_batch(ch_client, records).await {
            Ok(()) => return Ok("clickhouse"),
            Err(err) => {
                ch_client.invalidate_archive_table();
                tracing::warn!(
                    count = records.len(),
                    first_request_id = %records[0].request_id,
                    error = %err,
                    "ClickHouse 对话存档批量写入失败，降级写入 PostgreSQL"
                );
            }
        }
    }
    pg::insert_batch(pg_pool, records).await?;
    Ok("postgres")
}

/// 按 `request_id` 读取完整对话存档；启用 CH 时先查 CH 再兜底 PG（兼容切换与降级落盘）。
pub async fn get_by_request_id(
    pg_pool: &PgPool,
    ch_client: Option<&ChClient>,
    request_id: Uuid,
    owner_user_id: Option<i64>,
) -> Result<Option<ArchiveRecord>, StoreError> {
    get_by_request_id_scoped(pg_pool, ch_client, request_id, owner_user_id, None).await
}

/// 按 `request_id` 读取完整对话存档，并支持按 `owner_user_id` 与 `owner_api_key_id` 同时隔离。
pub async fn get_by_request_id_scoped(
    pg_pool: &PgPool,
    ch_client: Option<&ChClient>,
    request_id: Uuid,
    owner_user_id: Option<i64>,
    owner_api_key_id: Option<i64>,
) -> Result<Option<ArchiveRecord>, StoreError> {
    if let Some(ch_client) = ch_client {
        match ch::get(ch_client, request_id, owner_user_id, owner_api_key_id).await {
            Ok(Some(rec)) => return Ok(Some(rec)),
            // 不在 ClickHouse：可能是 ClickHouse 写失败时落进 PG 的那几条
            Ok(None) => {}
            Err(err) if err.is_ch_unavailable() => {
                tracing::warn!(error = %err, "ClickHouse 不可用，对话存档详情改查 PostgreSQL");
            }
            Err(err) => return Err(err),
        }
    }
    pg::get(pg_pool, request_id, owner_user_id, owner_api_key_id).await
}

/// 分页检索对话存档列表。
///
/// ClickHouse 启用时读 ClickHouse；ClickHouse 写失败的那几条落在 PG（见 [`insert`]），这时两边按时间合并，
/// 详情与统计一直认它们，列表也要列得出来。只有 ClickHouse 不可用（[`StoreError::is_ch_unavailable`]）才整页
/// 改读 PG；查询本身出错照实报错，不伪装成「暂无数据」。
pub async fn list(
    pg_pool: &PgPool,
    ch_client: Option<&ChClient>,
    filter: &ArchiveFilter,
) -> Result<ArchivePage, StoreError> {
    let limit = filter.limit.clamp(1, MAX_PAGE);
    let offset = filter.offset.min(MAX_OFFSET);
    if let Some(ch_client) = ch_client {
        let spilled = pg::has_rows(pg_pool).await?;
        let (fetch, skip) = if spilled {
            (offset + limit, 0)
        } else {
            (limit, offset)
        };
        match ch::list(ch_client, filter, fetch, skip).await {
            Ok(rows) if !spilled => {
                return Ok(ArchivePage {
                    rows,
                    backend: "clickhouse",
                });
            }
            Ok(rows) => {
                let spill = pg::list(pg_pool, filter, fetch, 0).await?;
                return Ok(ArchivePage {
                    rows: merge_newest_first(rows, spill, offset, limit),
                    backend: "clickhouse",
                });
            }
            Err(err) if err.is_ch_unavailable() => {
                tracing::warn!(error = %err, "ClickHouse 不可用，对话存档列表改查 PostgreSQL");
            }
            Err(err) => return Err(err),
        }
    }
    Ok(ArchivePage {
        rows: pg::list(pg_pool, filter, limit, offset).await?,
        backend: "postgres",
    })
}

/// 两段各自按时间倒序的摘要合并成一页；同一请求两边都有时留 ClickHouse 那条。
fn merge_newest_first(
    ch_rows: Vec<ArchiveSummary>,
    pg_rows: Vec<ArchiveSummary>,
    offset: u32,
    limit: u32,
) -> Vec<ArchiveSummary> {
    let seen: std::collections::HashSet<Uuid> = ch_rows.iter().map(|r| r.request_id).collect();
    let mut rows = ch_rows;
    rows.extend(
        pg_rows
            .into_iter()
            .filter(|r| !seen.contains(&r.request_id)),
    );
    rows.sort_by_key(|r| std::cmp::Reverse(r.created_at));
    rows.into_iter()
        .skip(usize::try_from(offset).unwrap_or(usize::MAX))
        .take(usize::try_from(limit).unwrap_or(usize::MAX))
        .collect()
}

/// 删除单条存档（同时清理 PG 与 CH，满足合规删除需求）。
pub async fn delete_by_request_id(
    pg_pool: &PgPool,
    ch_client: Option<&ChClient>,
    request_id: Uuid,
) -> Result<bool, StoreError> {
    let mut deleted = pg::delete_by_request_id(pg_pool, request_id).await?;
    if let Some(ch_client) = ch_client {
        ch::delete_by_request_id(ch_client, request_id).await?;
        deleted = true;
    }
    Ok(deleted)
}

/// 按保留天数定时清理过期存档：`retention_days == 0` 永久保留直接跳过。
pub async fn prune(
    pg_pool: &PgPool,
    ch_client: Option<&ChClient>,
    retention_days: u32,
    now: DateTime<Utc>,
) -> Result<PruneReport, StoreError> {
    if retention_days == 0 {
        return Ok(PruneReport::default());
    }
    let cutoff = now - Duration::days(i64::from(retention_days));
    let pg_deleted = pg::prune_before(pg_pool, cutoff).await?;
    let mut ch_deleted_requested = false;
    if let Some(ch_client) = ch_client {
        ch::prune_before(ch_client, cutoff).await?;
        ch_deleted_requested = true;
    }
    Ok(PruneReport {
        pg_deleted,
        ch_deleted_requested,
        cutoff: Some(cutoff),
    })
}

/// 查询当前生效存储后端与存档数量/时间跨度。
pub async fn stats(
    pg_pool: &PgPool,
    ch_client: Option<&ChClient>,
) -> Result<ArchiveStats, StoreError> {
    let (pg_count, mut oldest, mut newest) = pg::stats(pg_pool).await?;

    let ch_stat = match ch_client {
        Some(ch_client) => match ch::stats(ch_client).await {
            Ok(stat) => stat,
            Err(err) if err.is_ch_unavailable() => {
                tracing::warn!(error = %err, "ClickHouse 不可用，对话存档统计只计 PostgreSQL");
                None
            }
            Err(err) => return Err(err),
        },
        None => None,
    };

    let ch_count = ch_stat.map(|(c, ch_old, ch_new)| {
        if let Some(co) = ch_old {
            oldest = Some(oldest.map_or(co, |o| o.min(co)));
        }
        if let Some(cn) = ch_new {
            newest = Some(newest.map_or(cn, |n| n.max(cn)));
        }
        c
    });

    let clickhouse_enabled = ch_client.is_some();
    let total_count = pg_count.saturating_add(ch_count.unwrap_or(0));
    Ok(ArchiveStats {
        // ClickHouse 不可用时新存档写进 PG：报实际在用的
        backend: if ch_count.is_some() {
            "clickhouse".into()
        } else {
            "postgres".into()
        },
        clickhouse_enabled,
        total_count,
        pg_count,
        ch_count,
        oldest_at: oldest,
        newest_at: newest,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escapes_pg_like_wildcards_and_truncates_previews() {
        assert_eq!(pg::escape_like("gpt_4%\\x"), r"%gpt\_4\%\\x%");
        let long = "你好世界 ".repeat(60);
        let prev = preview_text(&long);
        assert!(prev.ends_with('…'));
        assert!(prev.chars().count() <= PREVIEW_CHARS + 1);
    }

    #[test]
    fn parses_clickhouse_timestamps() {
        let dt = ch::parse_ch_ts("2026-11-22 10:15:30.456");
        assert_eq!(ch::fmt_ch_ts(dt), "2026-11-22 10:15:30.456");
    }

    #[test]
    fn batch_dedup_token_keeps_single_compat_and_is_deterministic_for_batches() {
        let make = |id| ArchiveRecord {
            request_id: id,
            user_id: 1,
            api_key_id: 2,
            channel_id: 3,
            model: "m".into(),
            requested_model: "m".into(),
            endpoint: "/v1/chat/completions".into(),
            is_stream: false,
            status_code: 200,
            error_code: String::new(),
            request_body: String::new(),
            response_body: String::new(),
            response_text: String::new(),
            reasoning_text: String::new(),
            tool_calls: String::new(),
            truncated: false,
            created_at: Utc::now(),
            storage: String::new(),
        };
        let a = Uuid::new_v4();
        let b = Uuid::new_v4();
        let single = [make(a)];
        assert_eq!(ch::batch_dedup_token(&single), format!("conv:{a}"));

        let batch1 = [make(a), make(b)];
        let batch2 = [make(a), make(b)];
        let batch3 = [make(b), make(a)];
        assert_eq!(
            ch::batch_dedup_token(&batch1),
            ch::batch_dedup_token(&batch2)
        );
        assert_ne!(
            ch::batch_dedup_token(&batch1),
            ch::batch_dedup_token(&batch3)
        );
        assert!(ch::batch_dedup_token(&batch1).starts_with(&format!("conv-batch:{a}:2:")));
    }

    #[tokio::test]
    async fn ensure_ch_table_coalesces_concurrent_ddl_and_rechecks_after_invalidation() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

        let ddl_hits = Arc::new(AtomicUsize::new(0));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = Arc::clone(&ddl_hits);
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let hits = Arc::clone(&hits);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let _ = stream.read(&mut buf).await;
                    hits.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(std::time::Duration::from_millis(15)).await;
                    let _ = stream
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        )
                        .await;
                });
            }
        });

        let ch_client = ChClient::new(&format!("http://{addr}"), "okapi").unwrap();
        let barrier = Arc::new(tokio::sync::Barrier::new(8));
        let mut tasks = Vec::new();
        for _ in 0..8 {
            let ch_client = ch_client.clone();
            let barrier = Arc::clone(&barrier);
            tasks.push(tokio::spawn(async move {
                barrier.wait().await;
                ensure_ch_table(&ch_client).await
            }));
        }
        for task in tasks {
            task.await.unwrap().unwrap();
        }
        assert_eq!(
            ddl_hits.load(Ordering::SeqCst),
            1,
            "concurrent ensure_ch_table calls must singleflight into one DDL"
        );

        // Subsequent calls hit the lock-free fast path without touching ClickHouse.
        ensure_ch_table(&ch_client).await.unwrap();
        assert_eq!(ddl_hits.load(Ordering::SeqCst), 1);

        // After invalidation, another concurrent wave again issues exactly one DDL.
        ch_client.invalidate_archive_table();
        let barrier2 = Arc::new(tokio::sync::Barrier::new(4));
        let mut tasks2 = Vec::new();
        for _ in 0..4 {
            let ch_client = ch_client.clone();
            let barrier = Arc::clone(&barrier2);
            tasks2.push(tokio::spawn(async move {
                barrier.wait().await;
                ensure_ch_table(&ch_client).await
            }));
        }
        for task in tasks2 {
            task.await.unwrap().unwrap();
        }
        assert_eq!(ddl_hits.load(Ordering::SeqCst), 2);
        server.abort();
    }
}
