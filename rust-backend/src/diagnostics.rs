//! Privacy-preserving, telemetry-free local diagnostics bundle builder and
//! text redactor.
//!
//! The diagnostics bundle intentionally omits all personally identifiable
//! information and secrets (no email addresses, usernames, server hostnames,
//! passwords, OAuth tokens, or database keys).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::{db::AppState, error::AppError};

pub const DIAGNOSTICS_SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PlatformInfo {
    pub os: String,
    pub arch: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EncryptionSummary {
    pub enabled: bool,
    pub data_encrypted: bool,
    pub pending_migration_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AccountsSummary {
    pub total: usize,
    pub by_provider: BTreeMap<String, usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DiagnosticsBundle {
    pub schema_version: u32,
    pub generated_at: String,
    pub app_version: String,
    pub platform: PlatformInfo,
    pub encryption: EncryptionSummary,
    pub accounts: AccountsSummary,
}

#[derive(Deserialize)]
struct CachedProviderOnly {
    #[serde(alias = "provider_type")]
    provider: Option<String>,
}

fn normalize_provider(raw: Option<&str>) -> String {
    match raw.unwrap_or("").trim().to_ascii_lowercase().as_str() {
        "" | "imap" => "imap",
        "google" | crate::oauth::PROVIDER_GMAIL => "gmail",
        crate::oauth::PROVIDER_MICROSOFT => "microsoft",
        _ => "unknown",
    }
    .to_owned()
}

fn summarize_providers<I, S>(providers: I) -> AccountsSummary
where
    I: IntoIterator<Item = Option<S>>,
    S: AsRef<str>,
{
    let mut by_provider = BTreeMap::new();
    let mut total = 0usize;
    for provider in providers {
        let key = normalize_provider(provider.as_ref().map(AsRef::as_ref));
        *by_provider.entry(key).or_insert(0) += 1;
        total += 1;
    }
    AccountsSummary { total, by_provider }
}

async fn read_cached_providers(state: &AppState) -> Vec<Option<String>> {
    let path = state.databases_dir.join("accounts_cache.json");
    let Ok(bytes) = tokio::fs::read(path).await else {
        return Vec::new();
    };
    let Ok(entries) = serde_json::from_slice::<Vec<CachedProviderOnly>>(&bytes) else {
        return Vec::new();
    };
    entries.into_iter().map(|entry| entry.provider).collect()
}

fn diagnostics_unavailable() -> AppError {
    AppError::db(
        sqlx::Error::Protocol("Could not collect diagnostics.".into()),
        "unavailable",
    )
}

pub async fn collect_diagnostics(state: &AppState) -> Result<DiagnosticsBundle, AppError> {
    let plaintext = state
        .plaintext_databases()
        .await
        .map_err(|_| diagnostics_unavailable())?;

    let pending_migration_count = if state.encryption_enabled {
        plaintext.len()
    } else {
        0
    };
    let encryption = EncryptionSummary {
        enabled: state.encryption_enabled,
        data_encrypted: state.encryption_enabled && pending_migration_count == 0,
        pending_migration_count,
    };

    let providers: Vec<Option<String>> = if let Some(inner) = state.ready_or_none().await {
        sqlx::query_scalar::<_, Option<String>>("SELECT provider_type FROM accounts")
            .fetch_all(&inner.general_pool)
            .await
            .map_err(|_| diagnostics_unavailable())?
    } else {
        read_cached_providers(state).await
    };

    let accounts = summarize_providers(providers);

    Ok(DiagnosticsBundle {
        schema_version: DIAGNOSTICS_SCHEMA_VERSION,
        generated_at: chrono::Utc::now().to_rfc3339(),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        platform: PlatformInfo {
            os: std::env::consts::OS.to_string(),
            arch: std::env::consts::ARCH.to_string(),
        },
        encryption,
        accounts,
    })
}

/// Scrubs emails, Bearer/OAuth tokens, Basic auth headers, PRAGMA key/rekey
/// directives, URL credentials, and password fields from arbitrary text or log
/// snippets.
pub fn redact_sensitive_text(input: &str) -> String {
    let step1 = redact_pragma_keys(input);
    let step2 = redact_auth_headers(&step1);
    let step3 = redact_url_credentials(&step2);
    let step4 = redact_sensitive_kv_fields(&step3);
    let step5 = redact_prefixed_oauth_tokens(&step4);
    redact_emails(&step5)
}

fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'+' | b'/' | b'-' | b'=')
}

fn is_base64_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=' | b'-' | b'_')
}

fn is_word_boundary_before(bytes: &[u8], idx: usize) -> bool {
    idx == 0 || !(bytes[idx - 1].is_ascii_alphanumeric() || bytes[idx - 1] == b'_')
}

fn starts_with_ignore_ascii_case(haystack: &[u8], offset: usize, needle: &[u8]) -> bool {
    haystack
        .get(offset..offset + needle.len())
        .is_some_and(|slice| slice.eq_ignore_ascii_case(needle))
}

fn redact_pragma_keys(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        if is_word_boundary_before(bytes, i) && starts_with_ignore_ascii_case(bytes, i, b"pragma") {
            let mut cursor = i + 6;
            while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
                cursor += 1;
            }
            // SQLite also accepts an optional schema and the PRAGMA key(...)
            // spelling. SQL strings escape a quote by doubling it.
            let name_end = |start: usize| {
                bytes[start..]
                    .iter()
                    .take_while(|&&byte| is_key_char(byte))
                    .count()
                    + start
            };
            let mut end = name_end(cursor);
            if bytes.get(end) == Some(&b'.') {
                cursor = end + 1;
                end = name_end(cursor);
            }
            if [b"key".as_slice(), b"rekey", b"hexkey", b"hexrekey"]
                .iter()
                .any(|key| bytes[cursor..end].eq_ignore_ascii_case(key))
            {
                let sep = end
                    + bytes[end..]
                        .iter()
                        .take_while(|byte| byte.is_ascii_whitespace())
                        .count();
                if matches!(bytes.get(sep), Some(b'=' | b'(')) {
                    let val_start = sep
                        + 1
                        + bytes[sep + 1..]
                            .iter()
                            .take_while(|byte| byte.is_ascii_whitespace())
                            .count();
                    let mut val_end = val_start;
                    if matches!(bytes.get(val_end..val_end + 2), Some(b"x'" | b"X'")) {
                        val_end += 1;
                    }
                    if let Some(&quote @ (b'\'' | b'"')) = bytes.get(val_end) {
                        val_end += 1;
                        while val_end < bytes.len() {
                            if bytes[val_end] == quote {
                                val_end += 1;
                                if bytes.get(val_end) != Some(&quote) {
                                    break;
                                }
                            }
                            val_end += 1;
                        }
                    } else {
                        while val_end < bytes.len()
                            && !matches!(bytes[val_end], b';' | b')' | b'\r' | b'\n')
                        {
                            val_end += 1;
                        }
                    }
                    out.push_str(&input[i..val_start]);
                    out.push_str("[REDACTED]");
                    i = val_end;
                    continue;
                }
            }
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn looks_like_basic_credential(token: &str) -> bool {
    if token.len() < 4 || !token.bytes().all(is_base64_char) {
        return false;
    }
    let has_upper = token.bytes().any(|b| b.is_ascii_uppercase());
    let has_lower = token.bytes().any(|b| b.is_ascii_lowercase());
    let has_digit = token.bytes().any(|b| b.is_ascii_digit());
    let has_symbol = token.bytes().any(|b| matches!(b, b'+' | b'/' | b'='));
    token.len() >= 8 && ((has_upper && has_lower) || has_digit || has_symbol)
}

fn preceded_by_authorization_header(input: &str, idx: usize) -> bool {
    let prefix = input[..idx].trim_end_matches([' ', '\t', '"', '\'']);
    let Some(before_colon) = prefix.strip_suffix(':') else {
        return false;
    };
    let header_name = before_colon.trim_end_matches([' ', '\t', '"', '\'']);
    header_name.len() >= 13
        && header_name.as_bytes()[header_name.len() - 13..].eq_ignore_ascii_case(b"authorization")
}

fn redact_auth_headers(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        if is_word_boundary_before(bytes, i) {
            let scheme = if starts_with_ignore_ascii_case(bytes, i, b"bearer") {
                Some(("Bearer", 6usize, true))
            } else if starts_with_ignore_ascii_case(bytes, i, b"basic") {
                Some(("Basic", 5usize, false))
            } else {
                None
            };

            if let Some((label, slen, always_redact)) = scheme {
                let mut cursor = i + slen;
                if cursor < bytes.len() && matches!(bytes[cursor], b' ' | b'\t') {
                    while cursor < bytes.len() && matches!(bytes[cursor], b' ' | b'\t') {
                        cursor += 1;
                    }
                    let token_start = cursor;
                    while cursor < bytes.len() && is_token_char(bytes[cursor]) {
                        cursor += 1;
                    }
                    let token = &input[token_start..cursor];
                    let should_redact = if always_redact {
                        !token.is_empty() && token != "[REDACTED]"
                    } else {
                        !token.is_empty()
                            && token != "[REDACTED]"
                            && (preceded_by_authorization_header(input, i)
                                || looks_like_basic_credential(token))
                    };
                    if should_redact {
                        out.push_str(label);
                        out.push_str(" [REDACTED]");
                        i = cursor;
                        continue;
                    }
                }
            }
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn redact_url_credentials(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        if bytes.get(i..i + 3) == Some(b"://") {
            out.push_str("://");
            i += 3;
            let auth_start = i;
            let mut cursor = i;
            let mut at_pos = None;
            while cursor < bytes.len()
                && !bytes[cursor].is_ascii_whitespace()
                && !matches!(
                    bytes[cursor],
                    b'/' | b'?' | b'#' | b'"' | b'\'' | b'>' | b')'
                )
            {
                if bytes[cursor] == b'@' {
                    at_pos = Some(cursor);
                    break;
                }
                cursor += 1;
            }
            if let Some(at) = at_pos {
                let userinfo = &input[auth_start..at];
                if !userinfo.is_empty() {
                    out.push_str("[REDACTED]@");
                    i = at + 1;
                    continue;
                }
            }
            continue;
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn is_sensitive_key(key: &str) -> bool {
    let normalized: String = key
        .bytes()
        .filter(u8::is_ascii_alphanumeric)
        .map(|byte| byte.to_ascii_lowercase() as char)
        .collect();
    matches!(
        normalized.as_str(),
        "pwd"
            | "codeverifier"
            | "authorizationcode"
            | "apikey"
            | "xapikey"
            | "authorization"
            | "proxyauthorization"
            | "username"
            | "hostname"
            | "email"
            | "clientassertion"
    ) || ["password", "passwd", "passphrase", "secret", "token"]
        .iter()
        .any(|suffix| normalized.ends_with(suffix))
}

fn is_key_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')
}

fn scan_quoted_value(bytes: &[u8], start: usize, quote: u8) -> usize {
    let mut i = start + 1;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            i += 2;
            continue;
        }
        if bytes[i] == quote {
            return i + 1;
        }
        i += 1;
    }
    bytes.len()
}

fn redact_sensitive_kv_fields(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        if is_word_boundary_before(bytes, i) && bytes[i].is_ascii_alphabetic() {
            let key_start = i;
            let mut cursor = i;
            while cursor < bytes.len() && is_key_char(bytes[cursor]) {
                cursor += 1;
            }
            let key = &input[key_start..cursor];

            if is_sensitive_key(key) {
                let mut sep = cursor;
                // Optional closing quote for JSON keys like "password": "..."
                let key_quote = if key_start > 0
                    && matches!(bytes[key_start - 1], b'"' | b'\'')
                    && sep < bytes.len()
                    && bytes[sep] == bytes[key_start - 1]
                {
                    let q = bytes[sep];
                    sep += 1;
                    Some(q)
                } else {
                    None
                };

                while sep < bytes.len() && matches!(bytes[sep], b' ' | b'\t') {
                    sep += 1;
                }

                if sep < bytes.len() && matches!(bytes[sep], b'=' | b':') {
                    let mut val_start = sep + 1;
                    while val_start < bytes.len() && matches!(bytes[val_start], b' ' | b'\t') {
                        val_start += 1;
                    }

                    if val_start < bytes.len() {
                        if matches!(bytes[val_start], b'"' | b'\'') {
                            let quote = bytes[val_start];
                            let val_end = scan_quoted_value(bytes, val_start, quote);
                            out.push_str(&input[key_start..val_start]);
                            out.push(quote as char);
                            out.push_str("[REDACTED]");
                            out.push(quote as char);
                            i = val_end;
                            continue;
                        } else if key_quote.is_none()
                            || !matches!(bytes[val_start], b'{' | b'[' | b',' | b'}' | b']')
                        {
                            let mut val_end = val_start;
                            while val_end < bytes.len()
                                && !bytes[val_end].is_ascii_whitespace()
                                && !matches!(
                                    bytes[val_end],
                                    b'&' | b';' | b',' | b'}' | b']' | b')' | b'"' | b'\''
                                )
                            {
                                val_end += 1;
                            }
                            if val_end > val_start {
                                let existing = &input[val_start..val_end];
                                let already_redacted_auth = matches!(existing, "Basic" | "Bearer")
                                    && input[val_end..].starts_with(" [REDACTED]");
                                if !already_redacted_auth
                                    && !matches!(existing, "null" | "true" | "false" | "[REDACTED]")
                                {
                                    out.push_str(&input[key_start..val_start]);
                                    out.push_str("[REDACTED]");
                                    i = val_end;
                                    continue;
                                }
                            }
                        }
                    }
                }
            }
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn redact_prefixed_oauth_tokens(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        if is_word_boundary_before(bytes, i) && bytes.get(i..i + 5) == Some(b"ya29.") {
            let mut cursor = i + 5;
            while cursor < bytes.len() && is_token_char(bytes[cursor]) {
                cursor += 1;
            }
            if cursor > i + 8 {
                out.push_str("[REDACTED_TOKEN]");
                i = cursor;
                continue;
            }
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn is_email_local_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'%' | b'+' | b'-')
}

fn is_domain_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-')
}

fn is_valid_domain(domain: &str) -> bool {
    if domain.is_empty() || domain.starts_with('.') || domain.ends_with('.') {
        return false;
    }
    let labels: Vec<&str> = domain.split('.').collect();
    if labels.len() < 2 {
        return false;
    }
    let Some(tld) = labels.last() else {
        return false;
    };
    if tld.len() < 2 || !tld.bytes().all(|b| b.is_ascii_alphabetic()) {
        return false;
    }
    labels.iter().all(|label| {
        !label.is_empty()
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

fn redact_emails(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut last_copied = 0usize;
    let mut i = 0usize;

    while i < bytes.len() {
        if bytes[i] == b'@' {
            let mut local_start = i;
            while local_start > last_copied && is_email_local_char(bytes[local_start - 1]) {
                local_start -= 1;
            }
            while local_start < i && bytes[local_start] == b'.' {
                local_start += 1;
            }

            let mut domain_end = i + 1;
            while domain_end < bytes.len() && is_domain_char(bytes[domain_end]) {
                domain_end += 1;
            }
            while domain_end > i + 1 && bytes[domain_end - 1] == b'.' {
                domain_end -= 1;
            }

            let local = &input[local_start..i];
            let domain = &input[i + 1..domain_end];
            if !local.is_empty() && !local.ends_with('.') && is_valid_domain(domain) {
                out.push_str(&input[last_copied..local_start]);
                out.push_str("[REDACTED_EMAIL]");
                last_copied = domain_end;
                i = domain_end;
                continue;
            }
        }
        i += 1;
    }

    out.push_str(&input[last_copied..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::{to_bytes, Body},
        http::{header, Request, StatusCode},
    };
    use std::sync::Arc;
    use tower::ServiceExt;

    #[test]
    fn redacts_emails_in_text_and_headers() {
        let raw = "Sync failed for Alice <alice.smith+work@example.com> and bob@corp.co.uk.";
        let sanitized = redact_sensitive_text(raw);
        assert_eq!(
            sanitized,
            "Sync failed for Alice <[REDACTED_EMAIL]> and [REDACTED_EMAIL]."
        );
        assert!(!sanitized.contains("alice"));
        assert!(!sanitized.contains("example.com"));
        assert!(!sanitized.contains("bob@corp.co.uk"));
    }

    #[test]
    fn redacts_bearer_and_oauth_tokens() {
        let raw = concat!(
            "Authorization: Bearer eyJhbGciOiJSUzI1NiJ9.secret.sig\n",
            "google token ya29.a0AfB_byC1234567890_secret\n",
            "{\"access_token\": \"tok_abc123\", \"refresh_token\": \"ref_xyz789\"}"
        );
        let sanitized = redact_sensitive_text(raw);
        assert!(sanitized.contains("Authorization: Bearer [REDACTED]"));
        assert!(sanitized.contains("google token [REDACTED_TOKEN]"));
        assert!(sanitized.contains("\"access_token\": \"[REDACTED]\""));
        assert!(sanitized.contains("\"refresh_token\": \"[REDACTED]\""));
        assert!(!sanitized.contains("eyJhbGciOiJSUzI1NiJ9"));
        assert!(!sanitized.contains("ya29.a0AfB_byC1234567890_secret"));
        assert!(!sanitized.contains("tok_abc123"));
        assert!(!sanitized.contains("ref_xyz789"));
    }

    #[test]
    fn basic_auth_redaction_accepts_unicode_before_the_separator() {
        assert_eq!(
            redact_sensitive_text("🕊xxxxxxxxxxxx: Basic word"),
            "🕊xxxxxxxxxxxx: Basic word"
        );
        assert_eq!(
            redact_sensitive_text("🕊 Authorization: Basic aaaa"),
            "🕊 Authorization: Basic [REDACTED]"
        );
    }

    #[test]
    fn redacts_basic_auth_headers_without_mangling_prose() {
        let raw =
            "Authorization: Basic dXNlcjpzdXBlcnNlY3JldA==; Basic auth failed for Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ==";
        let sanitized = redact_sensitive_text(raw);
        assert!(sanitized.contains("Authorization: Basic [REDACTED]"));
        assert!(sanitized.contains("Basic auth failed"));
        assert!(!sanitized.contains("dXNlcjpzdXBlcnNlY3JldA=="));
        assert!(!sanitized.contains("QWxhZGRpbjpvcGVuIHNlc2FtZQ=="));
    }

    #[test]
    fn redacts_pragma_key_and_rekey_lines() {
        let raw = concat!(
            "sql error near PRAGMA key = \"x'0123456789abcdef0123456789abcdef'\";\n",
            "pragma rekey = 'super-secret-passphrase';\n",
            "PRAGMA hexkey=deadbeef01020304"
        );
        let sanitized = redact_sensitive_text(raw);
        assert!(!sanitized.contains("0123456789abcdef"));
        assert!(!sanitized.contains("super-secret-passphrase"));
        assert!(!sanitized.contains("deadbeef01020304"));
        assert!(sanitized.contains("PRAGMA key = [REDACTED];"));
        assert!(sanitized.contains("pragma rekey = [REDACTED];"));
        assert!(sanitized.contains("PRAGMA hexkey=[REDACTED]"));
    }

    #[test]
    fn redacts_pragma_values_with_quoted_delimiters() {
        let raw = "PRAGMA main.key('first;second''third\nfourth'); PRAGMA hexrekey = X'abcdef';";
        assert_eq!(
            redact_sensitive_text(raw),
            "PRAGMA main.key([REDACTED]); PRAGMA hexrekey = [REDACTED];"
        );
    }

    #[test]
    fn redacts_password_fields_and_url_credentials() {
        let raw = concat!(
            "{\"password\": \"s3cr3t!\", \"imap_password\": \"mail\\\"pass\"}\n",
            "form: passwd=hunter2&smtp_password=topsecret&user=ok\n",
            "connect imaps://alice:my-secret-pw@imap.example.com:993/INBOX"
        );
        let sanitized = redact_sensitive_text(raw);
        assert!(!sanitized.contains("s3cr3t!"));
        assert!(!sanitized.contains("mail\\\"pass"));
        assert!(!sanitized.contains("hunter2"));
        assert!(!sanitized.contains("topsecret"));
        assert!(!sanitized.contains("my-secret-pw"));
        assert!(sanitized.contains("\"password\": \"[REDACTED]\""));
        assert!(sanitized.contains("\"imap_password\": \"[REDACTED]\""));
        assert!(sanitized.contains("passwd=[REDACTED]&smtp_password=[REDACTED]"));
        assert!(sanitized.contains("imaps://[REDACTED]@imap.example.com:993/INBOX"));
    }

    #[test]
    fn redacts_microsoft_oauth_field_spellings() {
        let raw = r#"{"accessToken":"opaque-access","refreshToken":"opaque-refresh","clientSecret":"opaque-secret","code_verifier":"opaque-verifier","authorizationCode":"opaque-code"}"#;
        let output = redact_sensitive_text(raw);
        assert!(!output.contains("opaque-"));
        assert_eq!(output.matches("[REDACTED]").count(), 5);
    }

    #[test]
    fn provider_normalization_rejects_pii_or_arbitrary_strings() {
        let summary = summarize_providers([
            Some("gmail"),
            Some("IMAP"),
            Some("imap"),
            Some("alice@example.com"),
            Some("credentialfixture"),
            Some("Microsoft"),
            None,
        ]);
        assert_eq!(summary.total, 7);
        assert_eq!(summary.by_provider.get("gmail"), Some(&1));
        assert_eq!(summary.by_provider.get("imap"), Some(&3));
        assert_eq!(summary.by_provider.get("unknown"), Some(&2));
        assert_eq!(summary.by_provider.get("microsoft"), Some(&1));
        assert!(!summary.by_provider.contains_key("credentialfixture"));
        assert!(!summary.by_provider.contains_key("alice@example.com"));
    }

    fn temp_db_dir(label: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "guvercin-diag-test-{label}-{}",
            rand::random::<u64>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn diagnostics_route_returns_clean_bundle_with_zero_pii_or_secrets() {
        let dir = temp_db_dir("route");
        std::fs::write(
            dir.join("security_settings.json"),
            r#"{"data_encrypted":false,"external_avatar_lookup":false}"#,
        )
        .unwrap();

        let state = Arc::new(AppState::initialize(Some(dir.clone())).await.unwrap());
        let inner = state.ready_or_none().await.expect("plaintext db is ready");

        sqlx::query(
            "INSERT INTO accounts (email_address, display_name, provider_type, imap_host, smtp_host, auth_token)
             VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind("alice@secret-domain.example")
        .bind("Alice Secret")
        .bind("gmail")
        .bind("imap.gmail.com")
        .bind("smtp.gmail.com")
        .bind("ya29.super-secret-oauth-token")
        .execute(&inner.general_pool)
        .await
        .unwrap();

        sqlx::query(
            "INSERT INTO accounts (email_address, display_name, provider_type, imap_host, smtp_host, auth_token)
             VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind("bob@private-mail.example")
        .bind("Bob Private")
        .bind("imap")
        .bind("mail.private-mail.example")
        .bind("smtp.private-mail.example")
        .bind("hunter2-imap-password")
        .execute(&inner.general_pool)
        .await
        .unwrap();

        sqlx::query(
            "INSERT INTO accounts (email_address, display_name, provider_type, imap_host, smtp_host, auth_token)
             VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind("carol@private-mail.example")
        .bind("Carol Private")
        .bind("imap")
        .bind("mail.private-mail.example")
        .bind("smtp.private-mail.example")
        .bind("another-secret-password")
        .execute(&inner.general_pool)
        .await
        .unwrap();

        let app = crate::security_routes::routes().with_state(state);
        let response = app
            .oneshot(
                Request::builder()
                    .uri("/api/security/diagnostics")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();

        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response
                .headers()
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );

        let body_bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        let body_text = String::from_utf8(body_bytes.to_vec()).unwrap();

        // Zero PII or secrets anywhere in the serialized JSON
        for forbidden in [
            "alice@secret-domain.example",
            "Alice Secret",
            "bob@private-mail.example",
            "Bob Private",
            "carol@private-mail.example",
            "imap.gmail.com",
            "smtp.gmail.com",
            "mail.private-mail.example",
            "ya29.super-secret-oauth-token",
            "hunter2-imap-password",
            "another-secret-password",
            "PRAGMA",
        ] {
            assert!(
                !body_text.contains(forbidden),
                "diagnostics bundle leaked sensitive string `{forbidden}`: {body_text}"
            );
        }

        let bundle: DiagnosticsBundle = serde_json::from_str(&body_text).unwrap();
        assert_eq!(bundle.schema_version, DIAGNOSTICS_SCHEMA_VERSION);
        assert_eq!(bundle.app_version, env!("CARGO_PKG_VERSION"));
        assert_eq!(bundle.platform.os, std::env::consts::OS);
        assert_eq!(bundle.platform.arch, std::env::consts::ARCH);
        assert!(!bundle.encryption.enabled);
        assert!(!bundle.encryption.data_encrypted);
        assert_eq!(bundle.encryption.pending_migration_count, 0);
        assert_eq!(bundle.accounts.total, 3);
        assert_eq!(bundle.accounts.by_provider.get("gmail"), Some(&1));
        assert_eq!(bundle.accounts.by_provider.get("imap"), Some(&2));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn diagnostics_failure_omits_database_details() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("private-profile");
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(
            dir.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let state = AppState::initialize(Some(dir)).await.unwrap();
        let inner = state.ready_or_none().await.unwrap();
        sqlx::query("ALTER TABLE accounts RENAME TO private_profile_accounts")
            .execute(&inner.general_pool)
            .await
            .unwrap();
        let error = collect_diagnostics(&state).await.unwrap_err().to_string();
        assert!(error.contains("Could not collect diagnostics"));
        assert!(!error.contains("accounts"));
        assert!(!error.contains("private-profile"));
    }

    #[tokio::test]
    async fn diagnostics_bundle_reports_pending_encryption_migrations_without_keys() {
        let dir = temp_db_dir("encrypted-pending");
        // Write a plaintext SQLite header file so plaintext_databases() detects 1 pending migration
        let mut fake_sqlite = b"SQLite format 3\0".to_vec();
        fake_sqlite.resize(100, 0);
        std::fs::write(dir.join("general.db"), &fake_sqlite).unwrap();
        std::fs::write(
            dir.join("accounts_cache.json"),
            r#"[{"id":1,"email":"hidden@example.com","display_name":"Hidden","provider":"gmail"}]"#,
        )
        .unwrap();

        let state = AppState::initialize(Some(dir.clone())).await.unwrap();
        let bundle = collect_diagnostics(&state).await.unwrap();
        let serialized = serde_json::to_string(&bundle).unwrap();

        assert!(bundle.encryption.enabled);
        assert!(!bundle.encryption.data_encrypted);
        assert_eq!(bundle.encryption.pending_migration_count, 1);
        assert_eq!(bundle.accounts.total, 1);
        assert_eq!(bundle.accounts.by_provider.get("gmail"), Some(&1));
        assert!(!serialized.contains("hidden@example.com"));
        assert!(!serialized.contains("Hidden"));
        assert!(!serialized.contains("general.db"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
