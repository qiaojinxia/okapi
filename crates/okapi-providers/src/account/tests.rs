use super::*;
use crate::registry;

#[test]
fn authorization_dispatch_preserves_provider_state_and_pkce_rules() {
    let pkce = Pkce::from_bytes(&[7; 32]);
    let nonce = "independent-nonce";
    for (provider, format) in [
        ("anthropic_max", CodeFormat::CodeState),
        ("codex", CodeFormat::CallbackUrl),
    ] {
        let descriptor = registry::lookup(provider).unwrap();
        let auth = descriptor.account.authorize.unwrap();
        let rules = auth.controls();
        let authorization = auth.authorize(&pkce, nonce);
        let url = reqwest::Url::parse(&authorization.url).unwrap();
        let params: std::collections::HashMap<_, _> = url.query_pairs().collect();
        assert_eq!(params["code_challenge"], pkce.challenge);
        assert_eq!(params["code_challenge_method"], "S256");
        assert_eq!(params["redirect_uri"], authorization.redirect_uri);
        assert_eq!(params["state"], authorization.state);
        assert_eq!(rules.code_format, format);
        match format {
            CodeFormat::CodeState => {
                assert_eq!(authorization.state, pkce.verifier);
                assert_eq!(rules.access_token_prefix, Some("sk-ant-oat"));
                assert!(!rules.account_id_required);
                let session = descriptor.account_capabilities().session_auth.unwrap();
                assert_eq!(session.session_key_prefix, "sk-ant-sid");
                assert!(session.supports_setup_token);
                let profile = rules.import_profile.unwrap();
                let settings = serde_json::json!({"client_profile":profile});
                crate::profiles::validate_extensions(provider, &settings).unwrap();
            }
            CodeFormat::CallbackUrl => {
                assert_eq!(authorization.state, nonce);
                assert_ne!(authorization.state, pkce.verifier);
                assert!(rules.access_token_prefix.is_none());
                assert!(rules.account_id_required);
                assert!(descriptor.account_capabilities().session_auth.is_none());
                assert!(rules.import_profile.is_none());
            }
        }
        // Catalog metadata must contain capabilities, never verifier/token material.
        let metadata = serde_json::to_string(&descriptor.account_capabilities()).unwrap();
        assert!(!metadata.contains(&pkce.verifier));
        assert!(!metadata.contains(nonce));
    }
    assert!(
        registry::lookup("openai")
            .unwrap()
            .account_capabilities()
            .authorization
            .is_none()
    );
}

#[test]
fn quota_only_plugins_do_not_acquire_authorization_or_refresh_behavior() {
    #[derive(Debug)]
    struct QuotaOnly;
    impl QuotaObserver for QuotaOnly {
        fn parse_quota(&self, _data: &Value, _now: i64) -> Option<quota::Snapshot> {
            None
        }

        fn quota<'a>(
            &'a self,
            _context: QuotaContext<'a>,
        ) -> BoxFuture<'a, Result<quota::Snapshot, UpstreamError>> {
            Box::pin(async { Err(UpstreamError::Channel("quota_unknown".into())) })
        }
    }
    let extensions = AccountExtensions {
        quota: Some(&QuotaOnly),
        ..AccountExtensions::NONE
    };
    assert!(extensions.authorize.is_none());
    assert!(extensions.refresh.is_none());
    let caps = extensions.capabilities();
    assert!(caps.quota);
    assert!(!caps.refresh);
    assert!(caps.authorization.is_none());
}
