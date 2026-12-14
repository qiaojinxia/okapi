//! Normalize administrator credential imports once; forwarding keeps the shared manager.
use okapi_kernel::error::AppError;
use okapi_providers::registry::{self, CredentialKind, OAuthKind};
use okapi_store::credential::OAuthCredential;
use serde::Deserialize;

pub fn normalize(provider: &str, plaintext: &str) -> Result<String, AppError> {
    let adapter =
        registry::lookup(provider).ok_or_else(|| AppError::bad_request().with_param("provider"))?;
    let CredentialKind::OAuth(kind) = adapter.credential else {
        return Ok(plaintext.to_owned());
    };
    let rules = adapter
        .account_capabilities()
        .authorization
        .ok_or_else(|| AppError::bad_request().with_param("provider"))?;
    let input = plaintext.trim();
    let credential = if let Some(credential) = OAuthCredential::parse(input) {
        credential
    } else if let Some(credential) = (kind == OAuthKind::Anthropic)
        .then(|| claude_code_login(input))
        .flatten()
    {
        credential
    } else if let Some(token) = rules
        .access_token_prefix
        .and_then(|prefix| bare_token(input, prefix))
    {
        OAuthCredential {
            access_token: token.into(),
            refresh_token: String::new(),
            expires_at: 0,
            account_id: None,
            account_label: None,
            scope: None,
        }
    } else {
        return Err(AppError::bad_request().with_param("credential"));
    };
    if !valid_token(&credential.access_token)
        || credential.can_refresh() && !valid_token(&credential.refresh_token)
        || credential.expires_at < 0
        || credential.can_refresh() && credential.expires_at == 0
        || rules.account_id_required
            && credential
                .account_id
                .as_deref()
                .is_none_or(|id| id.trim().is_empty())
    {
        return Err(AppError::bad_request().with_param("credential"));
    }
    Ok(credential.to_plaintext())
}

/// An access token copied out of an `Authorization` header still carries its scheme.
fn bare_token<'a>(input: &'a str, prefix: &str) -> Option<&'a str> {
    let token = match input.get(..7) {
        Some(scheme) if scheme.eq_ignore_ascii_case("bearer ") => input[7..].trim_start(),
        _ => input,
    };
    token.starts_with(prefix).then_some(token)
}

/// Claude Code's own login record, as administrators find it: `~/.claude/.credentials.json` on
/// Linux and Windows, the "Claude Code-credentials" keychain item on macOS. Accepted whole
/// (`{"claudeAiOauth": {...}}`) or as the inner object. It carries the refresh token, so the
/// channel keeps itself signed in; `expiresAt` is in milliseconds.
fn claude_code_login(input: &str) -> Option<OAuthCredential> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Login {
        access_token: String,
        #[serde(default)]
        refresh_token: String,
        #[serde(default)]
        expires_at: i64,
        #[serde(default)]
        scopes: Vec<String>,
    }
    if !input.starts_with('{') {
        return None;
    }
    let value: serde_json::Value = serde_json::from_str(input).ok()?;
    let login = Login::deserialize(value.get("claudeAiOauth").unwrap_or(&value)).ok()?;
    // Milliseconds as written by the CLI; a value already in seconds (other exporters) is kept.
    let expires_at = if login.expires_at >= 100_000_000_000 {
        login.expires_at / 1000
    } else {
        login.expires_at
    };
    Some(OAuthCredential {
        access_token: login.access_token,
        refresh_token: login.refresh_token,
        expires_at,
        account_id: None,
        account_label: None,
        scope: (!login.scopes.is_empty()).then(|| login.scopes.join(" ")),
    })
}

fn valid_token(token: &str) -> bool {
    !token.is_empty() && token.bytes().all(|byte| byte.is_ascii_graphic())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn imports_access_token_without_inventing_refresh_or_expiry() {
        let text = normalize("anthropic_max", "  sk-ant-oat01-example  ").unwrap();
        let credential = OAuthCredential::parse(&text).unwrap();
        assert_eq!(credential.access_token, "sk-ant-oat01-example");
        assert!(!credential.can_refresh());
        assert_eq!(credential.expires_at, 0);
        let exported = r#"{"kind":"oauth","access_token":"sk-ant-oat01-example"}"#;
        assert_eq!(normalize("anthropic_max", exported).unwrap(), text);
        assert_eq!(
            normalize("anthropic", "sk-ant-api03-key").unwrap(),
            "sk-ant-api03-key"
        );
    }

    #[test]
    fn rejects_wrong_token_type_and_incomplete_refreshable_credentials() {
        for input in [
            "",
            "sk-ant-api03-key",
            "sk-ant-ort01-refresh",
            "sk-ant-oat01-with space",
            r#"{"kind":"oauth","access_token":""}"#,
            r#"{"kind":"oauth","access_token":"access","refresh_token":"refresh"}"#,
            r#"{"kind":"oauth","access_token":"access","expires_at":-1}"#,
        ] {
            assert!(normalize("anthropic_max", input).is_err(), "{input}");
        }
        assert!(normalize("codex", "sk-ant-oat01-example").is_err());
        assert!(normalize("codex", r#"{"kind":"oauth","access_token":"access"}"#).is_err());
        let complete = r#"{"kind":"oauth","access_token":"access","refresh_token":"refresh","expires_at":2000000000,"account_id":"account"}"#;
        assert!(normalize("codex", complete).is_ok());
        assert!(normalize("anthropic_max", complete).is_ok());
    }

    #[test]
    fn accepts_claude_code_login_file_and_header_copies() {
        let file = r#"{
  "claudeAiOauth": {
    "accessToken": "sk-ant-oat01-from-cli",
    "refreshToken": "sk-ant-ort01-from-cli",
    "expiresAt": 1765900800123,
    "scopes": ["user:inference", "user:profile", "user:sessions:claude_code"],
    "subscriptionType": "max",
    "rateLimitTier": "default_claude_max_20x"
  }
}"#;
        let credential =
            OAuthCredential::parse(&normalize("anthropic_max", file).unwrap()).unwrap();
        assert_eq!(credential.access_token, "sk-ant-oat01-from-cli");
        assert_eq!(credential.refresh_token, "sk-ant-ort01-from-cli");
        assert_eq!(credential.expires_at, 1_765_900_800);
        assert_eq!(
            credential.scope.as_deref(),
            Some("user:inference user:profile user:sessions:claude_code")
        );
        assert!(credential.account_id.is_none());
        let inner = r#"{"accessToken":"sk-ant-oat01-inner","refreshToken":"sk-ant-ort01-inner","expiresAt":1765900800}"#;
        let credential =
            OAuthCredential::parse(&normalize("anthropic_max", inner).unwrap()).unwrap();
        assert_eq!(credential.expires_at, 1_765_900_800);
        assert!(credential.scope.is_none());
        let access_only = r#"{"claudeAiOauth":{"accessToken":"sk-ant-oat01-only"}}"#;
        let credential =
            OAuthCredential::parse(&normalize("anthropic_max", access_only).unwrap()).unwrap();
        assert!(!credential.can_refresh());
        for header in ["Bearer sk-ant-oat01-header", "bearer   sk-ant-oat01-header"] {
            let credential =
                OAuthCredential::parse(&normalize("anthropic_max", header).unwrap()).unwrap();
            assert_eq!(credential.access_token, "sk-ant-oat01-header");
        }
    }

    #[test]
    fn claude_code_login_still_meets_the_import_rules() {
        for input in [
            // a refresh token is never usable as the access token
            r#"{"claudeAiOauth":{"accessToken":"","refreshToken":"sk-ant-ort01-x","expiresAt":1765900800123}}"#,
            // refreshable without a known expiry
            r#"{"claudeAiOauth":{"accessToken":"sk-ant-oat01-x","refreshToken":"sk-ant-ort01-x"}}"#,
            r#"{"claudeAiOauth":{"accessToken":"sk-ant-oat01-x y"}}"#,
            r#"{"claudeAiOauth":{"refreshToken":"sk-ant-ort01-x"}}"#,
            r#"{"claudeAiOauth":"#,
            "Bearer sk-ant-ort01-refresh",
            "Bearer",
        ] {
            assert!(normalize("anthropic_max", input).is_err(), "{input}");
        }
        // Codex accounts are not Claude Code logins.
        let file = r#"{"claudeAiOauth":{"accessToken":"sk-ant-oat01-x","refreshToken":"r","expiresAt":1765900800123}}"#;
        assert!(normalize("codex", file).is_err());
        // Static-key providers keep whatever was pasted.
        assert_eq!(normalize("anthropic", file).unwrap(), file);
    }
}
