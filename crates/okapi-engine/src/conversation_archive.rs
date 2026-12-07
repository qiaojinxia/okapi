//! 对话内容存档采集器：按单一职责拆为三层子模块：
//! - `sanitize`：请求/响应体 Base64 剥离与安全 UTF-8 截断（纯函数）
//! - `capture`：四协议非流式提取与流式增量拼装（纯状态机）
//! - `batcher`：有界异步微批落盘与优雅排空

mod batcher;
mod capture;
mod sanitize;

pub use batcher::{ARCHIVE_DRAIN_CAP, ArchiveBatcher, ArchiveMeta, spawn_persist};
pub use capture::{CapturedResponse, StreamCollector, extract_non_stream};
pub use sanitize::{
    ArchiveCapture, prepare_request, prepare_request_value, sanitize_and_truncate_json,
    sanitize_json_value, truncate_utf8,
};
