//! Fixed inference flow: credential resolution, common admission, registered transport.
//! Adapter objects own URL/auth/wire behavior; converters depend only on the dialect.
use super::credentials;
use super::state::AppState;
use bytes::Bytes;
use okapi_providers::inference::{Request, Response, Surface};
use okapi_providers::registry;
use okapi_providers::{Outbound, UpstreamError};
use okapi_store::ChannelCandidate;

pub fn upstream_dialect(provider: &str, model: &str) -> registry::Dialect {
    registry::lookup(provider).map_or(registry::Dialect::Opaque, |adapter| adapter.dialect(model))
}
pub struct InferCall<'a> {
    pub cand: &'a ChannelCandidate,
    pub endpoint: &'a str,
    pub base: &'a str,
    pub model: &'a str,
    pub body: Bytes,
    pub stream: bool,
    pub outbound: &'a Outbound,
}

impl AppState {
    /// `endpoint` 是这次尝试的执行计划给出的上游端点（`ExecutionPlan::endpoint`），诊断里按它记，
    /// 与账单上的 `upstream_endpoint` 是同一个标签。
    pub async fn infer_via(
        &self,
        surface: Surface,
        call: InferCall<'_>,
    ) -> Result<Response, UpstreamError> {
        let InferCall {
            cand,
            endpoint,
            base,
            model,
            body,
            stream,
            outbound,
        } = call;
        super::account_control::execute(self, cand, model, endpoint, async {
            let credential = credentials::resolve(self, cand).await?;
            let account_id = credential
                .oauth()
                .and_then(|credential| credential.account_id.as_deref());
            let inference = self.upstreams.inference.infer(
                &cand.provider,
                Request {
                    surface,
                    base,
                    model,
                    credential: credential.material(),
                    account_id,
                    region: cand.aws_region.as_deref(),
                    api_version: cand.api_version.as_deref(),
                    body,
                    stream,
                    outbound,
                },
            );
            // 订阅账号：上游响应（成功与失败都算）带回的额度窗口头记进本次尝试的诊断，
            // 并在后台喂给额度预判。别的 provider 没有这类头，不挂钩子。
            if super::oauth_cred::is_oauth_provider(&cand.provider) {
                okapi_providers::unified_limits::observe_responses(
                    super::account_control::forecast::header_sink(self, cand),
                    inference,
                )
                .await
            } else {
                inference.await
            }
        })
        .await
    }

    /// 按已编译的 [`super::execution_plan::ExecutionPlan`] 执行上游调用：
    /// 命中渠道声明式 `advanced_routes` 时直走自定义路径/鉴权传输，否则走注册的内置适配器。
    pub async fn infer_plan(
        &self,
        plan: super::execution_plan::ExecutionPlan,
        call: InferCall<'_>,
    ) -> Result<Response, UpstreamError> {
        let Some(route_idx) = plan.advanced_route_index else {
            return self.infer_via(plan.operation.surface(), call).await;
        };
        let route =
            okapi_providers::advanced_routes::route_at(&call.cand.advanced_routes, route_idx)
                .ok_or_else(|| UpstreamError::Channel("advanced_route_missing".into()))?;
        let InferCall {
            cand,
            endpoint,
            base,
            model,
            body,
            stream,
            outbound,
        } = call;
        super::account_control::execute(self, cand, model, endpoint, async {
            let credential = credentials::resolve(self, cand).await?;
            okapi_providers::advanced_routes::execute(
                &self.upstreams.http,
                okapi_providers::advanced_routes::ExecuteRequest {
                    route: &route,
                    target: plan.operation.api_format(),
                    base,
                    upstream_model: model,
                    credential: credential.material(),
                    body,
                    stream,
                    outbound,
                },
            )
            .await
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dialect_by_provider_and_model() {
        assert_eq!(
            upstream_dialect("openai", "gpt-4o"),
            registry::Dialect::OpenAi
        );
        assert_eq!(
            upstream_dialect("openai_compat", "x"),
            registry::Dialect::OpenAi
        );
        assert_eq!(upstream_dialect("azure", "x"), registry::Dialect::OpenAi);
        assert_eq!(
            upstream_dialect("anthropic", "claude-3"),
            registry::Dialect::Anthropic
        );
        assert_eq!(
            upstream_dialect("bedrock", "us.anthropic.claude-v1:0"),
            registry::Dialect::Anthropic
        );
        assert_eq!(
            upstream_dialect("gemini", "gemini-2.5-pro"),
            registry::Dialect::Gemini
        );
        assert_eq!(
            upstream_dialect("vertex", "claude-sonnet-4-5@20250929"),
            registry::Dialect::Anthropic
        );
        assert_eq!(
            upstream_dialect("vertex", "gemini-2.5-flash"),
            registry::Dialect::Gemini
        );
    }
}
