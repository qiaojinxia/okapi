//! 对话存档异步微批落盘器：有界队列、懒启动、背压丢弃与独立优雅排空。

use super::capture::CapturedResponse;
use super::sanitize::ArchiveCapture;
use crate::state::AppState;
use chrono::Utc;
use okapi_store::ChClient;
use okapi_store::conversation_archive::ArchiveRecord;
use sqlx::PgPool;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

/// 有界异步批写队列上限：CH/PG 抖动时快速丢弃并告警，永不拖垮网关内存或财务结算。
const ARCHIVE_QUEUE_CAPACITY: usize = 2048;
/// 单批最大条数与近似字节预算：小对话尽量合并减少 ClickHouse MergeTree part，大对话按字节提前落盘。
const ARCHIVE_BATCH_MAX_ITEMS: usize = 64;
const ARCHIVE_BATCH_MAX_BYTES: usize = 2 * 1024 * 1024;
/// 批聚合等待窗：低流量下最多延迟 200ms 落盘，高流量下按条数/字节立即触发。
const ARCHIVE_COALESCE_WINDOW: Duration = Duration::from_millis(200);
/// 队列满丢弃日志节流间隔，避免背压期间刷屏。
const ARCHIVE_DROP_WARN_INTERVAL_SECS: u64 = 10;

/// 下线时等待对话存档微批刷盘的上限：独立于财务结算 `SETTLE_DRAIN_CAP`，
/// 避免慢速存档存储拖住财务结算或超过容器停机宽限期。
pub const ARCHIVE_DRAIN_CAP: Duration = Duration::from_secs(5);

/// 组装完整归档记录并投入有界微批落盘队列（独立于财务结算 `settlements`，永不阻塞客户端返回）。
pub struct ArchiveMeta {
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
}

type BatchFlusher =
    Arc<dyn Fn(Vec<ArchiveRecord>) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

enum ArchiveCommand {
    Record(Box<ArchiveRecord>),
    Flush(oneshot::Sender<()>),
}

enum BatcherState {
    Idle,
    Running {
        tx: mpsc::Sender<ArchiveCommand>,
        handle: tokio::task::JoinHandle<()>,
    },
    Drained,
}

#[derive(Clone, Copy)]
struct BatcherConfig {
    queue_capacity: usize,
    max_items: usize,
    max_bytes: usize,
    coalesce_window: Duration,
}

impl Default for BatcherConfig {
    fn default() -> Self {
        Self {
            queue_capacity: ARCHIVE_QUEUE_CAPACITY,
            max_items: ARCHIVE_BATCH_MAX_ITEMS,
            max_bytes: ARCHIVE_BATCH_MAX_BYTES,
            coalesce_window: ARCHIVE_COALESCE_WINDOW,
        }
    }
}

/// 对话存档的进程内有界微批落盘器：
/// - 懒启动：存档关闭时零后台协程、零内存占用；
/// - 有界背压：队列满时立即丢弃并节流告警，不拖垮内存也不挤占财务结算 `settlements`；
/// - 攒批落盘：按条数（64）、近似字节上限（2 MiB）或 200ms 窗口批量写入 ClickHouse / PG；
/// - 独立优雅下线：`drain(cap)` 关闭通道并冲刷余批，超时自动中止。
pub struct ArchiveBatcher {
    config: BatcherConfig,
    state: Mutex<BatcherState>,
    dropped: AtomicU64,
    last_drop_warn_secs: AtomicU64,
}

impl Default for ArchiveBatcher {
    fn default() -> Self {
        Self::new()
    }
}

impl ArchiveBatcher {
    #[must_use]
    pub fn new() -> Self {
        Self::with_config(BatcherConfig::default())
    }

    fn with_config(config: BatcherConfig) -> Self {
        Self {
            config,
            state: Mutex::new(BatcherState::Idle),
            dropped: AtomicU64::new(0),
            last_drop_warn_secs: AtomicU64::new(0),
        }
    }

    /// 将单条存档投递到后台批写队列；返回 `false` 表示队列已满或正在下线（已丢弃并计数）。
    pub fn enqueue(&self, pg: &PgPool, ch: Option<&ChClient>, record: ArchiveRecord) -> bool {
        self.enqueue_with(record, || default_flusher(pg.clone(), ch.cloned()))
    }

    fn enqueue_with(
        &self,
        record: ArchiveRecord,
        make_flusher: impl FnOnce() -> BatchFlusher,
    ) -> bool {
        let tx = {
            let mut guard = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            match &*guard {
                BatcherState::Running { tx, .. } => tx.clone(),
                BatcherState::Drained => {
                    self.dropped.fetch_add(1, Ordering::Relaxed);
                    return false;
                }
                BatcherState::Idle => {
                    let (tx, rx) = mpsc::channel(self.config.queue_capacity);
                    let flusher = make_flusher();
                    let handle = tokio::spawn(run_archive_batcher(rx, flusher, self.config));
                    *guard = BatcherState::Running {
                        tx: tx.clone(),
                        handle,
                    };
                    tx
                }
            }
        };

        match tx.try_send(ArchiveCommand::Record(Box::new(record))) {
            Ok(()) => true,
            Err(mpsc::error::TrySendError::Full(_)) => {
                let total_dropped = self.dropped.fetch_add(1, Ordering::Relaxed) + 1;
                self.warn_dropped_throttled(total_dropped);
                false
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {
                self.dropped.fetch_add(1, Ordering::Relaxed);
                false
            }
        }
    }

    /// 主动冲刷当前已入队的全部存档并等待落盘（主要供测试与诊断使用；不关闭批写器）。
    pub async fn flush(&self, cap: Duration) -> bool {
        let tx = {
            let guard = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            match &*guard {
                BatcherState::Running { tx, .. } => tx.clone(),
                BatcherState::Idle | BatcherState::Drained => return true,
            }
        };
        let (done_tx, done_rx) = oneshot::channel();
        if tx.send(ArchiveCommand::Flush(done_tx)).await.is_err() {
            return false;
        }
        tokio::time::timeout(cap, done_rx).await.is_ok()
    }

    /// 优雅停机冲刷：停止接收新存档、等待队列余批落盘（最多 `cap`），超时中止并告警。
    pub async fn drain(&self, cap: Duration) {
        let running = {
            let mut guard = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            match std::mem::replace(&mut *guard, BatcherState::Drained) {
                BatcherState::Running { tx, handle } => Some((tx, handle)),
                BatcherState::Idle | BatcherState::Drained => None,
            }
        };
        let Some((tx, mut handle)) = running else {
            return;
        };
        drop(tx);
        if tokio::time::timeout(cap, &mut handle).await.is_err() {
            tracing::warn!(
                timeout_secs = cap.as_secs(),
                "对话存档批写器未在下线窗口内完成余批落盘，已中止等待"
            );
            handle.abort();
        }
    }

    /// 自进程启动以来因背压或下线丢弃的存档条数。
    #[must_use]
    pub fn dropped_count(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }

    fn warn_dropped_throttled(&self, total_dropped: u64) {
        let now = monotonic_secs();
        let prev = self.last_drop_warn_secs.load(Ordering::Relaxed);
        if (prev == 0 || now.saturating_sub(prev) >= ARCHIVE_DROP_WARN_INTERVAL_SECS)
            && self
                .last_drop_warn_secs
                .compare_exchange(prev, now.max(1), Ordering::Relaxed, Ordering::Relaxed)
                .is_ok()
        {
            tracing::warn!(
                dropped = total_dropped,
                queue_capacity = self.config.queue_capacity,
                "对话存档批写队列已满，已丢弃新存档以保护主链路"
            );
        }
    }
}

fn monotonic_secs() -> u64 {
    static EPOCH: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    EPOCH.get_or_init(Instant::now).elapsed().as_secs()
}

fn default_flusher(pg: PgPool, ch: Option<ChClient>) -> BatchFlusher {
    Arc::new(move |batch: Vec<ArchiveRecord>| {
        let pg = pg.clone();
        let ch = ch.clone();
        Box::pin(async move {
            let count = batch.len();
            if let Err(err) =
                okapi_store::conversation_archive::insert_batch(&pg, ch.as_ref(), &batch).await
            {
                tracing::warn!(
                    count,
                    error = %err,
                    "对话存档批量落盘失败（不影响请求结算）"
                );
            }
        })
    })
}

fn record_approx_bytes(r: &ArchiveRecord) -> usize {
    r.request_body
        .len()
        .saturating_add(r.response_body.len())
        .saturating_add(r.response_text.len())
        .saturating_add(r.reasoning_text.len())
        .saturating_add(r.tool_calls.len())
        .saturating_add(256)
}

async fn run_archive_batcher(
    mut rx: mpsc::Receiver<ArchiveCommand>,
    flusher: BatchFlusher,
    config: BatcherConfig,
) {
    let mut pending: Vec<ArchiveRecord> = Vec::with_capacity(config.max_items);
    let mut pending_bytes: usize = 0;
    let mut flush_waiters: Vec<oneshot::Sender<()>> = Vec::new();

    while let Some(first) = rx.recv().await {
        match first {
            ArchiveCommand::Flush(tx) => {
                let _ = tx.send(());
                continue;
            }
            ArchiveCommand::Record(rec) => {
                pending_bytes = pending_bytes.saturating_add(record_approx_bytes(&rec));
                pending.push(*rec);
            }
        }

        let mut flush_now = false;
        while !flush_now && pending.len() < config.max_items && pending_bytes < config.max_bytes {
            match rx.try_recv() {
                Ok(ArchiveCommand::Record(rec)) => {
                    pending_bytes = pending_bytes.saturating_add(record_approx_bytes(&rec));
                    pending.push(*rec);
                }
                Ok(ArchiveCommand::Flush(tx)) => {
                    flush_waiters.push(tx);
                    flush_now = true;
                }
                Err(mpsc::error::TryRecvError::Disconnected) => {
                    flush_now = true;
                }
                Err(mpsc::error::TryRecvError::Empty) => break,
            }
        }

        if !flush_now && pending.len() < config.max_items && pending_bytes < config.max_bytes {
            let deadline = tokio::time::Instant::now() + config.coalesce_window;
            while !flush_now && pending.len() < config.max_items && pending_bytes < config.max_bytes
            {
                match tokio::time::timeout_at(deadline, rx.recv()).await {
                    Ok(Some(ArchiveCommand::Record(rec))) => {
                        pending_bytes = pending_bytes.saturating_add(record_approx_bytes(&rec));
                        pending.push(*rec);
                    }
                    Ok(Some(ArchiveCommand::Flush(tx))) => {
                        flush_waiters.push(tx);
                        flush_now = true;
                    }
                    Ok(None) | Err(_) => break,
                }
            }
        }

        let batch = std::mem::take(&mut pending);
        pending_bytes = 0;
        let batch_len = batch.len();
        if futures::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(flusher(batch)))
            .await
            .is_err()
        {
            tracing::error!(
                batch_len,
                "conversation archive batcher panicked; continuing with subsequent batches"
            );
        }
        for waiter in flush_waiters.drain(..) {
            let _ = waiter.send(());
        }
    }
}

pub fn spawn_persist(
    state: &AppState,
    meta: ArchiveMeta,
    capture: ArchiveCapture,
    response: CapturedResponse,
) {
    let record = ArchiveRecord {
        request_id: meta.request_id,
        user_id: meta.user_id,
        api_key_id: meta.api_key_id,
        channel_id: meta.channel_id,
        model: meta.model,
        requested_model: meta.requested_model,
        endpoint: meta.endpoint,
        is_stream: meta.is_stream,
        status_code: meta.status_code,
        error_code: meta.error_code,
        request_body: capture.request_body,
        response_body: response.response_body,
        response_text: response.response_text,
        reasoning_text: response.reasoning_text,
        tool_calls: response.tool_calls,
        truncated: capture.request_truncated || response.truncated,
        created_at: Utc::now(),
        storage: String::new(),
    };
    state
        .flow
        .archive_batcher
        .enqueue(&state.pg, state.ch.as_ref(), record);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_record(body_len: usize) -> ArchiveRecord {
        ArchiveRecord {
            request_id: Uuid::new_v4(),
            user_id: 1,
            api_key_id: 2,
            channel_id: 3,
            model: "gpt-5".into(),
            requested_model: "gpt-5".into(),
            endpoint: "/v1/chat/completions".into(),
            is_stream: false,
            status_code: 200,
            error_code: String::new(),
            request_body: "x".repeat(body_len),
            response_body: String::new(),
            response_text: "ok".into(),
            reasoning_text: String::new(),
            tool_calls: String::new(),
            truncated: false,
            created_at: Utc::now(),
            storage: String::new(),
        }
    }

    #[tokio::test]
    async fn archive_batcher_coalesces_splits_and_drains_cleanly() {
        let sizes: Arc<Mutex<Vec<usize>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&sizes);
        let flusher: BatchFlusher = Arc::new(move |batch: Vec<ArchiveRecord>| {
            let sink = Arc::clone(&sink);
            Box::pin(async move {
                sink.lock().unwrap().push(batch.len());
            })
        });
        let batcher = ArchiveBatcher::with_config(BatcherConfig {
            queue_capacity: 32,
            max_items: 4,
            max_bytes: 1024 * 1024,
            coalesce_window: Duration::from_secs(5),
        });

        for _ in 0..10 {
            assert!(batcher.enqueue_with(sample_record(16), || Arc::clone(&flusher)));
        }
        batcher.drain(Duration::from_secs(2)).await;

        let recorded = sizes.lock().unwrap().clone();
        assert_eq!(recorded.iter().sum::<usize>(), 10);
        assert!(recorded.iter().all(|&n| n <= 4));
        assert_eq!(batcher.dropped_count(), 0);
        // Post-drain enqueues are dropped without panicking.
        assert!(!batcher.enqueue_with(sample_record(16), || Arc::clone(&flusher)));
        assert_eq!(batcher.dropped_count(), 1);
    }

    #[tokio::test]
    async fn archive_batcher_respects_backpressure_and_survives_flusher_panic() {
        let gate = Arc::new(tokio::sync::Notify::new());
        let started = Arc::new(tokio::sync::Notify::new());
        let calls = Arc::new(AtomicU64::new(0));
        let delivered = Arc::new(AtomicU64::new(0));

        let gate_ref = Arc::clone(&gate);
        let started_ref = Arc::clone(&started);
        let calls_ref = Arc::clone(&calls);
        let delivered_ref = Arc::clone(&delivered);
        let flusher: BatchFlusher = Arc::new(move |batch: Vec<ArchiveRecord>| {
            let gate_ref = Arc::clone(&gate_ref);
            let started_ref = Arc::clone(&started_ref);
            let calls_ref = Arc::clone(&calls_ref);
            let delivered_ref = Arc::clone(&delivered_ref);
            Box::pin(async move {
                let call_idx = calls_ref.fetch_add(1, Ordering::SeqCst);
                if call_idx == 0 {
                    started_ref.notify_one();
                    gate_ref.notified().await;
                    panic!("synthetic archive sink panic");
                }
                delivered_ref.fetch_add(batch.len() as u64, Ordering::SeqCst);
            })
        });

        let batcher = ArchiveBatcher::with_config(BatcherConfig {
            queue_capacity: 2,
            max_items: 1,
            max_bytes: 1024,
            coalesce_window: Duration::from_millis(20),
        });

        // First record enters flusher and blocks inside it.
        assert!(batcher.enqueue_with(sample_record(8), || Arc::clone(&flusher)));
        started.notified().await;

        // Fill bounded queue (cap = 2); next enqueue must be dropped non-blockingly.
        assert!(batcher.enqueue_with(sample_record(8), || Arc::clone(&flusher)));
        assert!(batcher.enqueue_with(sample_record(8), || Arc::clone(&flusher)));
        assert!(!batcher.enqueue_with(sample_record(8), || Arc::clone(&flusher)));
        assert_eq!(batcher.dropped_count(), 1);

        // Unblock the panicking first batch; worker must recover and flush the remaining 2 records.
        gate.notify_one();
        assert!(batcher.flush(Duration::from_secs(2)).await);
        assert_eq!(delivered.load(Ordering::SeqCst), 2);
        batcher.drain(Duration::from_secs(2)).await;
    }
}
