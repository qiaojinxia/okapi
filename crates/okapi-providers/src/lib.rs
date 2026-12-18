//! okapi-providers：上游 LLM 适配。
//!
//! M1：OpenAI 方向（原生 + 一切 OpenAI 兼容上游）。模块按方向拆分、
//! 不做统一 IR（IMPLEMENTATION §4）；请求 body 原样透传，只动两处：模型名
//! 有映射时重写 `model`，流式请求补 `stream_options.include_usage`（缺它
//! 上游不返 usage，结算被迫走字符估算）。
//! M3：Anthropic 方向（/v1/messages 双向）+ Gemini 方向（generateContent 出向）。
//! Responses 方向：同方言直转（`responses.rs`）与降级链（`convert/responses_to_chat.rs`）并存，
//! 按渠道 `responses_native` 选路。
//! Azure OpenAI（`azure.rs`）：OpenAI 同形态、仅 URL（部署 + api-version）与鉴权头不同，
//! 复用 `openai.rs` 的发送 / 解析。
//! Bedrock（`bedrock.rs`，SigV4 / API key + InvokeModel event-stream）与 Vertex AI（`vertex.rs`，
//! 服务账号 OAuth + rawPredict / generateContent）：Anthropic / Gemini 方言换传输，
//! 协议转换全部复用（IMPLEMENTATION §11.35）。

pub mod account;
pub mod account_fault;
pub mod advanced_routes;
pub mod anthropic;
mod anthropic_usage;
pub mod aws_eventstream;
pub mod aws_sigv4;
pub mod azure;
pub mod batch;
pub mod bedrock;
mod beta_latch;
#[cfg(feature = "mimic-tls")]
mod client_tls;
#[cfg(not(feature = "mimic-tls"))]
#[path = "client_tls_stub.rs"]
mod client_tls;
pub mod convert;
pub mod custom_pass;
pub mod egress_meter;
pub mod egress_probe;
pub mod error;
pub mod error_normalize;
pub mod gemini;
pub mod http;
pub mod image_store;
pub mod image_stream;
pub mod inference;
pub(crate) use okapi_api::json_probe;
pub mod limits;
pub mod model_parameters;
pub mod modifiers;
pub mod oauth;
pub mod openai;
pub mod profiles;
pub mod reasoning;
pub mod registry;
pub mod request_overrides;
pub mod response_lifetime;
pub mod response_relay;
pub mod responses;
pub mod responses_bridge;
pub mod responses_ws;
mod retry_after;
pub mod ssrf;
pub mod stream_failure;
pub mod types;
pub mod unified_limits;
pub mod vertex;

pub use anthropic::AnthropicUpstream;
pub use azure::AzureUpstream;
pub use bedrock::BedrockUpstream;
pub use custom_pass::PassUpstream;
pub use error::UpstreamError;
pub use gemini::GeminiUpstream;
pub use http::{HttpPool, Outbound};
pub use openai::{
    ChatResponse, OpenAiUpstream, StreamHandle, ensure_stream_usage, ensure_stream_usage_value,
    rewrite_model, rewrite_model_value,
};
pub use reasoning::{ReasoningDirective, split_reasoning_suffix};
pub use types::ChatEvent;
pub use vertex::VertexUpstream;
