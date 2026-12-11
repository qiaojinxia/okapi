//! Each built-in owns only its transport/protocol behavior.
use super::{Capabilities, Factory, Request, Resources, Response, Surface, Transport};
use crate::UpstreamError;
use futures::future::BoxFuture;
use std::sync::Arc;
fn unsupported() -> UpstreamError {
    UpstreamError::Channel("unsupported_endpoint".into())
}
fn required_base<'a>(request: &Request<'a>) -> Result<&'a str, UpstreamError> {
    (!request.base.trim().is_empty())
        .then_some(request.base)
        .ok_or_else(|| UpstreamError::Channel("api_base_missing".into()))
}
macro_rules! plugin {
    ($factory:ident, $name:ident, $client:ty, $caps:expr, $make:expr, $this:ident, $request:ident, $body:block) => {
        struct $name($client);
        impl Transport for $name {
            fn capabilities(&self) -> Capabilities {
                $caps
            }
            fn infer<'a>(&'a self, $request: Request<'a>) -> BoxFuture<'a,Result<Response,UpstreamError>> {
                let $this = &self.0;
                Box::pin(async move $body)
            }
        }
        pub fn $factory(resources: &Resources) -> Arc<dyn Transport> { Arc::new($name(($make)(resources))) }
    }
}
plugin!(
    openai,
    OpenAi,
    crate::OpenAiUpstream,
    Capabilities {
        surfaces: &[
            Surface::Chat,
            Surface::Responses { compact: false },
            Surface::Responses { compact: true },
        ],
        requires_api_base: false,
    },
    |r: &Resources| r.openai.clone(),
    client,
    r,
    {
        let response = match r.surface {
            Surface::Chat => {
                client
                    .chat(r.base, r.credential, r.body, r.stream, r.outbound)
                    .await?
            }
            Surface::Responses { compact: true } => {
                client
                    .responses_compact(r.base, r.credential, r.body, r.outbound)
                    .await?
            }
            Surface::Responses { compact: false } => {
                client
                    .responses(r.base, r.credential, r.body, r.stream, r.outbound)
                    .await?
            }
            _ => return Err(unsupported()),
        };
        Ok(Response::OpenAi(response))
    }
);
plugin!(
    azure,
    Azure,
    crate::AzureUpstream,
    Capabilities {
        surfaces: &[Surface::Chat],
        requires_api_base: true,
    },
    |r: &Resources| crate::AzureUpstream::new(r.openai.clone()),
    client,
    r,
    {
        if !matches!(r.surface, Surface::Chat) {
            return Err(unsupported());
        }
        let response = client
            .chat(
                crate::azure::AzureTarget {
                    endpoint: required_base(&r)?,
                    api_version: r.api_version.unwrap_or(crate::azure::DEFAULT_API_VERSION),
                    deployment: r.model,
                    credential: r.credential,
                },
                r.body,
                r.stream,
                r.outbound,
            )
            .await?;
        Ok(Response::OpenAi(response))
    }
);
plugin!(
    anthropic,
    Anthropic,
    crate::AnthropicUpstream,
    Capabilities {
        surfaces: &[Surface::Messages],
        requires_api_base: false,
    },
    |r: &Resources| r.anthropic.clone(),
    client,
    r,
    {
        if !matches!(r.surface, Surface::Messages) {
            return Err(unsupported());
        }
        Ok(Response::Messages(
            client
                .messages(r.base, r.credential, r.body, r.stream, r.outbound)
                .await?,
        ))
    }
);
plugin!(
    gemini,
    Gemini,
    crate::GeminiUpstream,
    Capabilities {
        surfaces: &[Surface::Generate],
        requires_api_base: false,
    },
    |r: &Resources| r.gemini.clone(),
    client,
    r,
    {
        if !matches!(r.surface, Surface::Generate) {
            return Err(unsupported());
        }
        Ok(Response::Gemini(
            client
                .generate(r.base, r.credential, r.model, r.body, r.stream, r.outbound)
                .await?,
        ))
    }
);
plugin!(
    bedrock,
    Bedrock,
    crate::BedrockUpstream,
    Capabilities {
        surfaces: &[Surface::Messages],
        requires_api_base: true,
    },
    |r: &Resources| r.bedrock.clone(),
    client,
    r,
    {
        if !matches!(r.surface, Surface::Messages) {
            return Err(unsupported());
        }
        Ok(Response::Messages(
            client
                .messages(
                    crate::bedrock::BedrockTarget {
                        api_base: required_base(&r)?,
                        region: r.region,
                        credential: r.credential,
                        model_id: r.model,
                    },
                    r.body,
                    r.stream,
                    r.outbound,
                )
                .await?,
        ))
    }
);
plugin!(
    vertex,
    Vertex,
    crate::VertexUpstream,
    Capabilities {
        surfaces: &[Surface::Messages, Surface::Generate],
        requires_api_base: true,
    },
    |r: &Resources| r.vertex.clone(),
    client,
    r,
    {
        let base = required_base(&r)?;
        match r.surface {
            Surface::Messages => Ok(Response::Messages(
                client
                    .messages(base, r.credential, r.model, r.body, r.stream, r.outbound)
                    .await?,
            )),
            Surface::Generate => Ok(Response::Gemini(
                client
                    .generate(base, r.credential, r.model, r.body, r.stream, r.outbound)
                    .await?,
            )),
            _ => Err(unsupported()),
        }
    }
);
plugin!(
    claude,
    Claude,
    crate::HttpPool,
    Capabilities {
        surfaces: &[Surface::Messages],
        requires_api_base: false,
    },
    |r: &Resources| r.http.clone(),
    http,
    r,
    {
        if !matches!(r.surface, Surface::Messages) {
            return Err(unsupported());
        }
        Ok(Response::Messages(
            crate::oauth::anthropic_max::messages(
                http,
                r.base,
                r.credential,
                r.body,
                r.stream,
                r.outbound,
                r.account_id,
            )
            .await?,
        ))
    }
);
plugin!(
    codex,
    Codex,
    crate::HttpPool,
    Capabilities {
        surfaces: &[
            Surface::Responses { compact: false },
            Surface::Responses { compact: true },
        ],
        requires_api_base: false,
    },
    |r: &Resources| r.http.clone(),
    http,
    r,
    {
        let response = match r.surface {
            Surface::Responses { compact: true } => {
                crate::oauth::codex::responses_compact(
                    http,
                    r.base,
                    r.credential,
                    r.account_id,
                    r.body,
                    r.outbound,
                )
                .await?
            }
            Surface::Responses { compact: false } => {
                crate::oauth::codex::responses(
                    http,
                    r.base,
                    r.credential,
                    r.account_id,
                    r.body,
                    r.stream,
                    r.outbound,
                )
                .await?
            }
            _ => return Err(unsupported()),
        };
        Ok(Response::OpenAi(response))
    }
);
// Assert factory signatures stay uniform without requiring changes to the gateway.
const _: Factory = vertex;
