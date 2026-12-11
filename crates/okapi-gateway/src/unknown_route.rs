//! 网关没有的路径：回带协议外壳的 404，而不是 axum 缺省的空响应体。
//!
//! 最常见的是接入地址多写了一层 `/v1`：Claude Code 的 `ANTHROPIC_BASE_URL` 设成 `https://站点/v1`，
//! 它自己再拼 `/v1/messages`，请求就成了 `/v1/v1/messages`（Gemini SDK 同理拼出 `/v1/v1beta/…`）。
//! 空的 404 让客户端只能报一句笼统的 404，用户看不出错在哪；这里认出这种形状，param 直接说是
//! 地址多了 `/v1`，并按去掉它之后的接口给对应协议的错误壳（Claude Code 读 Anthropic 壳的 message）。
//! 其余未知路径 param 回显请求路径（不含查询串），客户端不显示 URL 时也能看出打到了哪里。

use axum::http::{StatusCode, Uri};
use axum::response::Response;
use okapi_api::codes;
use okapi_kernel::error::AppError;

/// param：接入地址多了一层 `/v1`，去掉它就是本站的接口。
pub const DUPLICATE_V1: &str = "duplicate_v1_in_base_url";

/// 回显路径的上限（字符数）：扫描器会送来很长的路径，没必要整段回给它。
const MAX_ECHOED_PATH: usize = 200;

pub async fn handler(uri: Uri) -> Response {
    respond(uri.path())
}

fn respond(path: &str) -> Response {
    let intended = path
        .strip_prefix("/v1")
        .filter(|rest| rest.starts_with("/v1/") || rest.starts_with("/v1beta/"));
    // HTTP/1 的 CONNECT 是 authority-form，没有路径可回显：不带 param。
    let param = match intended {
        Some(_) => Some(DUPLICATE_V1.to_owned()),
        None if path.is_empty() => None,
        None => Some(path.chars().take(MAX_ECHOED_PATH).collect()),
    };
    let error = AppError {
        param,
        ..AppError::new(StatusCode::NOT_FOUND, codes::NOT_FOUND)
    };
    let endpoint = intended.unwrap_or(path);
    if endpoint.starts_with("/v1/messages") {
        error.into_anthropic_response_with(None)
    } else if endpoint.starts_with("/v1beta/") {
        error.into_gemini_response_with(None)
    } else {
        error.into_response_with(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    async fn body_of(path: &str) -> (StatusCode, Value) {
        let resp = respond(path);
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), 64 * 1024)
            .await
            .unwrap();
        (status, serde_json::from_slice(&bytes).unwrap())
    }

    #[tokio::test]
    async fn a_doubled_v1_says_so_in_the_shell_of_the_intended_endpoint() {
        let (status, body) = body_of("/v1/v1/messages").await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(body["type"], "error");
        assert_eq!(body["error"]["type"], codes::NOT_FOUND);
        assert_eq!(
            body["error"]["message"],
            format!("{} {DUPLICATE_V1}", codes::NOT_FOUND)
        );

        let (status, body) = body_of("/v1/v1/messages/count_tokens").await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(body["error"]["type"], codes::NOT_FOUND);

        let (_, body) = body_of("/v1/v1/chat/completions").await;
        assert_eq!(body["error"]["code"], codes::NOT_FOUND);
        assert_eq!(body["error"]["type"], "okapi_error");
        assert_eq!(body["error"]["param"], DUPLICATE_V1);

        let (_, body) = body_of("/v1/v1beta/models/gemini-3-flash:generateContent").await;
        assert_eq!(body["error"]["code"], 404);
        assert_eq!(body["error"]["status"], "NOT_FOUND");
        assert_eq!(
            body["error"]["message"],
            format!("{} {DUPLICATE_V1}", codes::NOT_FOUND)
        );
    }

    #[tokio::test]
    async fn other_unknown_paths_echo_the_path_without_the_doubled_v1_hint() {
        let (status, body) = body_of("/v1/nope").await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(body["error"]["code"], codes::NOT_FOUND);
        assert_eq!(body["error"]["param"], "/v1/nope");

        // `/v1` 后面不是接口前缀的不算多写 `/v1`：`/v1/v1x` 只是一个不存在的路径。
        let (_, body) = body_of("/v1/v1x/messages").await;
        assert_eq!(body["error"]["param"], "/v1/v1x/messages");
        assert_eq!(body["error"]["type"], "okapi_error");

        let (_, body) = body_of("/v1beta/nope").await;
        assert_eq!(body["error"]["status"], "NOT_FOUND");
        assert_eq!(body["error"]["message"], "not_found /v1beta/nope");

        let (status, body) = body_of("").await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(body["error"]["code"], codes::NOT_FOUND);
        assert!(body["error"].get("param").is_none(), "{body}");

        let long = format!("/{}", "a".repeat(5000));
        let (_, body) = body_of(&long).await;
        assert_eq!(
            body["error"]["param"].as_str().unwrap().chars().count(),
            MAX_ECHOED_PATH
        );
    }
}
