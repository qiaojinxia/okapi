//! Registered inference transport plugins. The gateway resolves credentials and
//! admission once, then invokes this interface without matching provider names.
use crate::{Outbound, UpstreamError};
use bytes::Bytes;
use futures::future::BoxFuture;
use std::{collections::HashMap, sync::Arc};
mod builtin;
pub use builtin::{anthropic, azure, bedrock, claude, codex, gemini, openai, vertex};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Surface {
    Chat,
    Messages,
    Generate,
    Responses { compact: bool },
}

/// 传输插件显式声明的支持范围与前置条件（LSP 契约：与 `ProviderDescriptor` 保持一致）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Capabilities {
    pub surfaces: &'static [Surface],
    pub requires_api_base: bool,
}

impl Capabilities {
    #[must_use]
    pub fn supports(&self, surface: Surface) -> bool {
        self.surfaces.contains(&surface)
    }
}

pub struct Request<'a> {
    pub surface: Surface,
    pub base: &'a str,
    pub model: &'a str,
    pub credential: &'a str,
    pub account_id: Option<&'a str>,
    pub region: Option<&'a str>,
    pub api_version: Option<&'a str>,
    pub body: Bytes,
    pub stream: bool,
    pub outbound: &'a Outbound,
}
pub enum Response {
    OpenAi(crate::ChatResponse),
    Messages(crate::anthropic::MessagesResponse),
    Gemini(crate::gemini::GeminiResponse),
}
pub trait Transport: Send + Sync {
    fn capabilities(&self) -> Capabilities;

    fn infer<'a>(&'a self, request: Request<'a>) -> BoxFuture<'a, Result<Response, UpstreamError>>;
}
// Resource construction is owned by the provider package. New transports can
// use the shared HTTP pool or keep private state in their registered object.
pub struct Resources {
    pub http: crate::HttpPool,
    pub openai: crate::OpenAiUpstream,
    pub anthropic: crate::AnthropicUpstream,
    pub gemini: crate::GeminiUpstream,
    pub bedrock: crate::BedrockUpstream,
    pub vertex: crate::VertexUpstream,
}
impl Resources {
    pub fn new() -> Result<Self, UpstreamError> {
        let http = crate::HttpPool::new()?;
        Ok(Self {
            openai: crate::OpenAiUpstream::with_http(http.clone()),
            anthropic: crate::AnthropicUpstream::with_http(http.clone()),
            gemini: crate::GeminiUpstream::with_http(http.clone()),
            bedrock: crate::BedrockUpstream::with_http(http.clone()),
            vertex: crate::VertexUpstream::with_http(http.clone()),
            http,
        })
    }
}
pub type Factory = fn(&Resources) -> Arc<dyn Transport>;
#[derive(Clone)]
pub struct Registry {
    transports: Arc<HashMap<&'static str, Arc<dyn Transport>>>,
}
impl Registry {
    pub fn builtin(resources: &Resources) -> Result<Self, UpstreamError> {
        Self::from_registrations(resources, crate::registry::BUILT_INS)
    }
    pub fn from_registrations(
        resources: &Resources,
        registrations: &[crate::registry::ProviderDescriptor],
    ) -> Result<Self, UpstreamError> {
        let mut transports = HashMap::new();
        for registration in registrations {
            if let Some(factory) = registration.inference
                && transports
                    .insert(registration.id, factory(resources))
                    .is_some()
            {
                return Err(UpstreamError::Build(
                    "duplicate_inference_registration".into(),
                ));
            }
        }
        Ok(Self {
            transports: Arc::new(transports),
        })
    }

    #[must_use]
    pub fn capabilities(&self, provider: &str) -> Option<Capabilities> {
        self.transports.get(provider).map(|t| t.capabilities())
    }

    pub async fn infer(
        &self,
        provider: &str,
        request: Request<'_>,
    ) -> Result<Response, UpstreamError> {
        let transport = self
            .transports
            .get(provider)
            .ok_or_else(|| UpstreamError::Channel("adapter_unregistered".into()))?;
        let caps = transport.capabilities();
        if !caps.supports(request.surface) {
            return Err(UpstreamError::Channel("unsupported_endpoint".into()));
        }
        if caps.requires_api_base && request.base.trim().is_empty() {
            return Err(UpstreamError::Channel("api_base_missing".into()));
        }
        transport.infer(request).await
    }
}

#[cfg(test)]
mod tests {
    use super::{Registry, Request, Resources, Surface};
    use crate::registry::{BUILT_INS, Dialect, NativeResponses, ProviderDescriptor};
    use crate::{Outbound, UpstreamError};
    use bytes::Bytes;

    const ALL_SURFACES: &[Surface] = &[
        Surface::Chat,
        Surface::Messages,
        Surface::Generate,
        Surface::Responses { compact: false },
        Surface::Responses { compact: true },
    ];

    fn expected_surfaces_for(descriptor: &ProviderDescriptor) -> Vec<Surface> {
        // 采样覆盖单方言与云端多方言（Vertex 同时支持 Claude 与 Gemini）
        let mut dialects = Vec::new();
        for sample in ["gpt-5", "claude-sonnet-4-5@20250929", "gemini-2.5-pro"] {
            let d = descriptor.dialect(sample);
            if !dialects.contains(&d) {
                dialects.push(d);
            }
        }
        let mut surfaces = Vec::new();
        for dialect in dialects {
            match dialect {
                Dialect::OpenAi => match descriptor.native_responses {
                    NativeResponses::Unsupported => surfaces.push(Surface::Chat),
                    NativeResponses::Optional { .. } => {
                        surfaces.push(Surface::Chat);
                        surfaces.push(Surface::Responses { compact: false });
                        surfaces.push(Surface::Responses { compact: true });
                    }
                    NativeResponses::Required => {
                        surfaces.push(Surface::Responses { compact: false });
                        surfaces.push(Surface::Responses { compact: true });
                    }
                },
                Dialect::Anthropic => surfaces.push(Surface::Messages),
                Dialect::Gemini => surfaces.push(Surface::Generate),
                Dialect::Opaque => {}
            }
        }
        surfaces
    }

    #[test]
    fn resources_share_one_http_pool_across_all_upstreams() {
        let resources = Resources::new().expect("resources build");
        assert!(resources.http.ptr_eq(resources.openai.http()));
        assert!(resources.http.ptr_eq(resources.anthropic.http()));
        assert!(resources.http.ptr_eq(&resources.gemini.http));
        assert!(resources.http.ptr_eq(&resources.bedrock.http));
        assert!(resources.http.ptr_eq(&resources.vertex.http));
    }

    #[test]
    fn builtin_transports_match_provider_descriptor_contracts() {
        let resources = Resources::new().expect("resources build");
        let registry = Registry::builtin(&resources).expect("builtin registry");
        for descriptor in BUILT_INS {
            let caps = registry.capabilities(descriptor.id);
            if descriptor.inference.is_none() {
                assert!(
                    caps.is_none(),
                    "{} should not register inference",
                    descriptor.id
                );
                continue;
            }
            let caps = caps.unwrap_or_else(|| panic!("missing transport for {}", descriptor.id));
            assert_eq!(
                caps.requires_api_base,
                descriptor.requires_api_base(),
                "requires_api_base mismatch for {}",
                descriptor.id
            );
            let expected = expected_surfaces_for(descriptor);
            assert_eq!(
                caps.surfaces.len(),
                expected.len(),
                "supported surface count mismatch for {}: got {:?}, expected {:?}",
                descriptor.id,
                caps.surfaces,
                expected
            );
            for surface in &expected {
                assert!(
                    caps.supports(*surface),
                    "transport for {} missing descriptor-declared surface {:?}",
                    descriptor.id,
                    surface
                );
            }
        }
    }

    #[tokio::test]
    async fn builtin_transports_enforce_surface_and_api_base_preconditions() {
        let resources = Resources::new().expect("resources build");
        let registry = Registry::builtin(&resources).expect("builtin registry");
        let outbound = Outbound::default();
        for descriptor in BUILT_INS {
            let Some(caps) = registry.capabilities(descriptor.id) else {
                continue;
            };
            for &surface in ALL_SURFACES {
                if caps.supports(surface) {
                    continue;
                }
                let err = registry
                    .infer(
                        descriptor.id,
                        Request {
                            surface,
                            base: "https://example.invalid",
                            model: "test-model",
                            credential: "test-cred",
                            account_id: None,
                            region: None,
                            api_version: None,
                            body: Bytes::from_static(b"{}"),
                            stream: false,
                            outbound: &outbound,
                        },
                    )
                    .await;
                assert!(
                    matches!(err, Err(UpstreamError::Channel(ref code)) if code == "unsupported_endpoint"),
                    "expected unsupported_endpoint for {} on {:?}",
                    descriptor.id,
                    surface
                );
            }
            if caps.requires_api_base {
                let surface = caps.surfaces[0];
                let err = registry
                    .infer(
                        descriptor.id,
                        Request {
                            surface,
                            base: "   ",
                            model: "test-model",
                            credential: "test-cred",
                            account_id: None,
                            region: None,
                            api_version: None,
                            body: Bytes::from_static(b"{}"),
                            stream: false,
                            outbound: &outbound,
                        },
                    )
                    .await;
                assert!(
                    matches!(err, Err(UpstreamError::Channel(ref code)) if code == "api_base_missing"),
                    "expected api_base_missing for {} with blank base",
                    descriptor.id
                );
            }
        }
    }
}
