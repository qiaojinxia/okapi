//! 展示真实消费水位与积压，查询时刻不充当数据更新时间。
use chrono::{DateTime, Utc};
use okapi_kernel::error::AppError;
use okapi_kernel::state::CoreState;
use okapi_store::ChClient;
use serde_json::{Value, json};
use std::sync::Arc;

/// 优先查最近 24h 分区/granule，仅在站点静默超 24h 时逐级放宽窗口，避免每次请求全历史扫 `mv_analysis_5min`。
async fn read_ch_watermarks(ch: &ChClient) -> Result<(i64, i64), AppError> {
    const WINDOWS: [&str; 3] = [
        "SELECT toUnixTimestamp64Milli(maxMerge(last_event)) AS event_ms, toUnixTimestamp64Milli(maxMerge(last_ingested)) AS ingest_ms FROM mv_analysis_5min WHERE ts5 >= now() - INTERVAL 1 DAY",
        "SELECT toUnixTimestamp64Milli(maxMerge(last_event)) AS event_ms, toUnixTimestamp64Milli(maxMerge(last_ingested)) AS ingest_ms FROM mv_analysis_5min WHERE ts5 >= now() - INTERVAL 30 DAY",
        "SELECT toUnixTimestamp64Milli(maxMerge(last_event)) AS event_ms, toUnixTimestamp64Milli(maxMerge(last_ingested)) AS ingest_ms FROM mv_analysis_5min",
    ];
    let mut last = (0, 0);
    for sql in WINDOWS {
        let rows = ch.query_json_each_row(sql).await?;
        let event_ms = rows
            .first()
            .map_or(0, |r| crate::ch_access::ch_i64(r, "event_ms"));
        let ingest_ms = rows
            .first()
            .map_or(0, |r| crate::ch_access::ch_i64(r, "ingest_ms"));
        last = (event_ms, ingest_ms);
        if event_ms > 0 || ingest_ms > 0 {
            break;
        }
    }
    Ok(last)
}

async fn fetch_freshness(state: &CoreState, ch: &ChClient) -> Result<Value, AppError> {
    let latest_outbox = async {
        sqlx::query_scalar::<_, DateTime<Utc>>(
            "SELECT created_at FROM billing_outbox ORDER BY id DESC LIMIT 1",
        )
        .fetch_optional(&state.pg)
        .await
        .map_err(|e| AppError::from(okapi_store::StoreError::from(e)))
    };
    let backlog_fut = async {
        okapi_store::delivery::backlog(&state.pg)
            .await
            .map_err(AppError::from)
    };
    let ((event_ms, ingest_ms), backlog, latest) =
        tokio::try_join!(read_ch_watermarks(ch), backlog_fut, latest_outbox)?;

    let (pending, oldest, failed) = (
        backlog.pending_events,
        backlog.oldest_pending_at,
        backlog.failed_events,
    );
    let now = Utc::now();
    let age = oldest.map(|ts| (now - ts).num_seconds().max(0));
    let gap = latest.map(|ts| {
        if event_ms > 0 {
            ((ts.timestamp_millis() - event_ms) / 1000).max(0)
        } else {
            (now - ts).num_seconds().max(0)
        }
    });
    Ok(json!({
        "last_event_at": (event_ms > 0).then(|| DateTime::<Utc>::from_timestamp_millis(event_ms)).flatten(),
        "last_ingested_at": (ingest_ms > 0).then(|| DateTime::<Utc>::from_timestamp_millis(ingest_ms)).flatten(),
        "pending_events": pending, "failed_events": failed,
        "ch_pending_events": backlog.ch_pending_events,
        "oldest_pending_at": oldest, "queue_age_seconds": age, "event_gap_seconds": gap,
        "stale": is_stale(age, gap, failed),
        "checked_at": now
    }))
}

pub async fn read(state: &CoreState) -> Result<Value, AppError> {
    read_cached(state, true).await
}

/// 读取新鲜度快照：默认复用 5s 单飞内存缓存（远小于 60s 过期阈值），显式 `no-cache` 时强制回源。
pub async fn read_cached(state: &CoreState, allow_cache: bool) -> Result<Value, AppError> {
    let Some(ch) = &state.ch else {
        return Ok(Value::Null);
    };
    if !allow_cache {
        let fresh = fetch_freshness(state, ch).await?;
        state
            .console_caches
            .analysis_freshness
            .insert(0, Arc::new(fresh.clone()))
            .await;
        return Ok(fresh);
    }
    let cached = state
        .console_caches
        .analysis_freshness
        .try_get_with(0, async { fetch_freshness(state, ch).await.map(Arc::new) })
        .await
        .map_err(|err| (*err).clone())?;
    Ok((*cached).clone())
}

fn is_stale(queue_age: Option<i64>, event_gap: Option<i64>, failed: i64) -> bool {
    queue_age.is_some_and(|n| n >= 60) || event_gap.is_some_and(|n| n >= 60) || failed > 0
}
#[cfg(test)]
mod tests {
    #[test]
    fn idle_is_not_stale_but_backlog_or_failed_delivery_is() {
        assert!(!super::is_stale(None, None, 0));
        assert!(!super::is_stale(None, Some(0), 0));
        assert!(!super::is_stale(Some(30), Some(30), 0));
        assert!(super::is_stale(Some(60), None, 0));
        assert!(super::is_stale(None, Some(60), 0));
        assert!(super::is_stale(None, None, 1));
    }
}
