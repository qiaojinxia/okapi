//! 这个进程跑的是哪次构建。
//!
//! 构建号由二进制入口在编译期取 `OKAPI_BUILD`（发布镜像由部署时的 `--build-arg` 传入提交号），启动时
//! [`set`] 一次；放在入口而不是这里，构建号变了只重编最外层的二进制，不牵动整条 crate 链。
//! 启动日志、`/healthz` 的 `x-okapi-build` 响应头与运维诊断都从这里读：线上看一眼就知道跑的是哪个提交，
//! 不必再去镜像里搜标记字符串。
use std::sync::OnceLock;

static BUILD: OnceLock<&'static str> = OnceLock::new();

/// 没设过（测试、库调用）时的构建号。
pub const UNKNOWN: &str = "dev";

/// 进程启动时设一次；之后再设不生效。
pub fn set(build: &'static str) {
    let _ = BUILD.set(build);
}

#[must_use]
pub fn get() -> &'static str {
    BUILD.get().copied().unwrap_or(UNKNOWN)
}

/// `/healthz` 带上构建号的响应头名。
pub const HEADER: &str = "x-okapi-build";

/// 健康检查：正文照旧是 `ok`（外部探针按它判），构建号放在响应头里。
#[allow(clippy::unused_async)] // axum 处理器要的是 async fn
pub async fn healthz() -> impl axum::response::IntoResponse {
    ([(HEADER, get())], "ok")
}
