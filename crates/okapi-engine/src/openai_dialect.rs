//! OpenAI 方言出向的统一入口：按渠道 provider 分派到官方 / 兼容（Bearer）或 Azure
//! （部署 URL + `api-key` + `api-version`）客户端。
//!
//! 七个 OpenAI 形态端点（chat / embeddings / images / speech / transcriptions /
//! translations / rerank 等中继）此前各自直接调 `state.upstream.*`；Azure 的差异只在
//! URL 与鉴权头，与各端点的计费 / 重试 / 转换逻辑无关，所以收口在这里分派一次，
//! 端点代码只换调用名，不感知 provider。
//!
//! Azure 渠道必须配置 api_base（资源端点因资源而异，没有可猜的缺省；管理面建 / 改渠道
//! 时已校验），运行期缺失按构造错误处理而非回退到 api.openai.com——那会把 Azure 的
//! `api-key` 头打到 OpenAI 上，返回 401 后触发 key 失效冷却，比直接失败更糟。

use super::state::AppState;
use bytes::Bytes;
use okapi_providers::UpstreamError;
use okapi_providers::openai::EmbeddingsResponse;
use okapi_providers::{Outbound, azure};
use okapi_store::channels::ChannelCandidate;

/// 渠道出站修饰（代理 + 额外头）。热路径每次克隆小 vec，避免 store 依赖 providers。
#[must_use]
pub fn outbound(cand: &ChannelCandidate) -> Outbound {
    Outbound {
        proxy_url: cand.proxy_url.clone(),
        extra_headers: cand.extra_headers.clone(),
        context: okapi_providers::profiles::RequestContext {
            extensions: cand.extensions.clone(),
            identity_seed: Some(cand.channel_key_id.to_string()),
            ..Default::default()
        },
    }
}

/// 官方 OpenAI 缺省地址（渠道未配置 api_base 时）。
pub const DEFAULT_OPENAI_BASE: &str = "https://api.openai.com/v1";

/// 渠道是否走 Azure 分派。
pub fn is_azure(cand: &ChannelCandidate) -> bool {
    okapi_providers::registry::lookup(&cand.provider)
        .is_some_and(|adapter| adapter.kind == okapi_providers::registry::AdapterKind::Azure)
}

/// 非 Azure 渠道的 api_base（缺省官方地址）。
pub fn openai_base(cand: &ChannelCandidate) -> String {
    cand.api_base
        .clone()
        .unwrap_or_else(|| DEFAULT_OPENAI_BASE.to_owned())
}

/// 构造 Azure 部署目标；端点缺失即构造错误。
fn azure_target<'a>(
    cand: &'a ChannelCandidate,
    deployment: &'a str,
) -> Result<azure::AzureTarget<'a>, UpstreamError> {
    let endpoint = cand
        .api_base
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| UpstreamError::Channel("azure_api_base_missing".to_owned()))?;
    let api_version = cand
        .api_version
        .as_deref()
        .unwrap_or(azure::DEFAULT_API_VERSION);
    Ok(azure::AzureTarget {
        endpoint,
        api_version,
        deployment,
        credential: &cand.credential,
    })
}

impl AppState {
    pub async fn openai_image_stream(
        &self,
        cand: &ChannelCandidate,
        model: &str,
        path: &str,
        body: okapi_providers::image_stream::ImageBody,
    ) -> Result<okapi_providers::image_stream::ImageResponse, UpstreamError> {
        super::account_control::execute(self, cand, model, path, async {
            if is_azure(cand) {
                let target = azure_target(cand, model)?;
                self.upstreams
                    .azure
                    .image_stream(target, path, body, &outbound(cand))
                    .await
            } else {
                self.upstreams
                    .openai
                    .image_stream(
                        &openai_base(cand),
                        path,
                        &cand.credential,
                        body,
                        &outbound(cand),
                    )
                    .await
            }
        })
        .await
    }

    /// 非流式 JSON 端点（`path` 形如 `/embeddings`、`/images/generations`、`/rerank`）。
    pub async fn openai_json(
        &self,
        cand: &ChannelCandidate,
        upstream_model: &str,
        path: &str,
        body: Bytes,
    ) -> Result<EmbeddingsResponse, UpstreamError> {
        if path.contains("images")
            && let Some(trace) = super::diagnostics::Trace::current()
        {
            trace.media(&body, false);
        }
        super::account_control::execute(self, cand, upstream_model, path, async {
            if is_azure(cand) {
                let target = azure_target(cand, upstream_model)?;
                self.upstreams
                    .azure
                    .json_relay(target, path, body, &outbound(cand))
                    .await
            } else {
                self.upstreams
                    .openai
                    .json_relay(
                        &openai_base(cand),
                        path,
                        &cand.credential,
                        body,
                        &outbound(cand),
                    )
                    .await
            }
        })
        .await
    }

    /// ChatGPT 订阅号画图 / 改图（`path` 为 `/images/generations` 或 `/images/edits`）：凭证与账号头
    /// 同订阅号的对话请求（OAuth access token 到点先刷新），地址是渠道 api_base（缺省 Codex 后端）。
    /// `body` 已经 `oauth::codex::images::image_body` 整形；请求号充当 Codex 的画图轮次 id。
    pub async fn codex_images(
        &self,
        cand: &ChannelCandidate,
        upstream_model: &str,
        path: &str,
        body: Bytes,
        request_id: uuid::Uuid,
    ) -> Result<EmbeddingsResponse, UpstreamError> {
        if let Some(trace) = super::diagnostics::Trace::current() {
            trace.media(&body, false);
        }
        super::account_control::execute(self, cand, upstream_model, path, async {
            let credential = super::credentials::resolve(self, cand).await?;
            let account_id = credential
                .oauth()
                .and_then(|credential| credential.account_id.as_deref());
            let api_base = cand
                .api_base
                .as_deref()
                .filter(|base| !base.trim().is_empty())
                .unwrap_or(okapi_providers::oauth::codex::DEFAULT_API_BASE);
            let turn_id = request_id.to_string();
            okapi_providers::oauth::codex::images::images(
                &self.upstreams.http,
                okapi_providers::oauth::codex::images::ImageCall {
                    api_base,
                    path,
                    access_token: credential.material(),
                    account_id,
                    turn_id: &turn_id,
                    body,
                },
                &outbound(cand),
            )
            .await
        })
        .await
    }

    /// audio/speech：二进制音频出。
    pub async fn openai_speech(
        &self,
        cand: &ChannelCandidate,
        upstream_model: &str,
        body: Bytes,
    ) -> Result<(u16, String, Bytes), UpstreamError> {
        super::account_control::execute(self, cand, upstream_model, "/v1/audio/speech", async {
            if is_azure(cand) {
                let target = azure_target(cand, upstream_model)?;
                self.upstreams
                    .azure
                    .speech(target, body, &outbound(cand))
                    .await
            } else {
                self.upstreams
                    .openai
                    .speech(&openai_base(cand), &cand.credential, body, &outbound(cand))
                    .await
            }
        })
        .await
    }

    /// audio/transcriptions | translations：multipart 入。
    pub async fn openai_audio_multipart(
        &self,
        cand: &ChannelCandidate,
        upstream_model: &str,
        path: &str,
        parts: Vec<(String, Option<String>, Option<String>, Bytes)>,
    ) -> Result<EmbeddingsResponse, UpstreamError> {
        super::account_control::execute(self, cand, upstream_model, path, async {
            if is_azure(cand) {
                let target = azure_target(cand, upstream_model)?;
                self.upstreams
                    .azure
                    .audio_multipart(target, path, parts, &outbound(cand))
                    .await
            } else {
                self.upstreams
                    .openai
                    .audio_multipart(
                        &openai_base(cand),
                        path,
                        &cand.credential,
                        parts,
                        &outbound(cand),
                    )
                    .await
            }
        })
        .await
    }
}
