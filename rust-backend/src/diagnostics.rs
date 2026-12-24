//! Privacy-preserving, telemetry-free local diagnostics bundle builder and
//! text redactor.
//!
//! The diagnostics bundle intentionally omits all personally identifiable
//! information and secrets (no email addresses, usernames, server hostnames,
//! passwords, OAuth tokens, or database keys).

use std::{
    collections::BTreeMap,
    io::ErrorKind,
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions, Connection, SqliteConnection};

use crate::{
    db::{AppState, AppStateInner},
    error::AppError,
    offline_routes::VISIBLE_CACHED_MAIL,
};

pub const DIAGNOSTICS_SCHEMA_VERSION: u32 = 2;
const DOCTOR_BUDGET: Duration = Duration::from_secs(20);
const DOCTOR_BUSY_TIMEOUT: Duration = Duration::from_millis(250);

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
    pub sync_doctor: SyncDoctor,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SyncDoctor {
    pub sqlite_integrity: DatabaseChecks,
    pub fts5_consistency: DatabaseChecks,
    pub stranded_missing_bodies: AccountCounts,
    pub stuck_outbox: AccountCounts,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DatabaseChecks {
    pub passed: usize,
    pub failed: usize,
    pub blocked: usize,
    pub skipped: usize,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AccountCounts {
    pub count: u64,
    pub checked_accounts: usize,
    pub blocked_accounts: usize,
    pub skipped_accounts: usize,
}

#[derive(Clone, Copy)]
enum CheckOutcome {
    Pass,
    Fail,
    Blocked,
    Skipped,
}

impl DatabaseChecks {
    fn record(&mut self, outcome: CheckOutcome) {
        match outcome {
            CheckOutcome::Pass => self.passed += 1,
            CheckOutcome::Fail => self.failed += 1,
            CheckOutcome::Blocked => self.blocked += 1,
            CheckOutcome::Skipped => self.skipped += 1,
        }
    }
}

impl AccountCounts {
    fn record(&mut self, result: sqlx::Result<u64>) {
        match result {
            Ok(count) => {
                self.checked_accounts += 1;
                self.count += count;
            }
            Err(_) => self.blocked_accounts += 1,
        }
    }
}

impl SyncDoctor {
    fn blocked(accounts: usize) -> Self {
        let mut report = Self::default();
        report.sqlite_integrity.blocked = accounts + 1;
        report.block_accounts(accounts);
        report
    }

    fn block_accounts(&mut self, count: usize) {
        self.fts5_consistency.blocked += count;
        self.stranded_missing_bodies.blocked_accounts += count;
        self.stuck_outbox.blocked_accounts += count;
    }

    fn skip_account(&mut self) {
        self.sqlite_integrity.skipped += 1;
        self.fts5_consistency.skipped += 1;
        self.stranded_missing_bodies.skipped_accounts += 1;
        self.stuck_outbox.skipped_accounts += 1;
    }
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

    let (accounts, sync_doctor) = if let Some(inner) = state.ready_or_none().await {
        let rows: Vec<(i64, Option<String>)> =
            sqlx::query_as("SELECT account_id, provider_type FROM accounts ORDER BY account_id")
                .fetch_all(&inner.general_pool)
                .await
                .map_err(|_| diagnostics_unavailable())?;
        let (ids, providers): (Vec<_>, Vec<_>) = rows.into_iter().unzip();
        (
            summarize_providers(providers),
            run_sync_doctor(state, &inner, &ids).await,
        )
    } else {
        let accounts = summarize_providers(read_cached_providers(state).await);
        let doctor = SyncDoctor::blocked(accounts.total);
        (accounts, doctor)
    };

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
        sync_doctor,
    })
}

async fn run_sync_doctor(state: &AppState, inner: &AppStateInner, ids: &[i64]) -> SyncDoctor {
    let gate = state.workspace_sync_lock(0, "sync-doctor").await;
    let Ok(_guard) = gate.try_lock() else {
        return SyncDoctor::blocked(ids.len());
    };
    let deadline = Instant::now() + DOCTOR_BUDGET;
    let mut report = SyncDoctor::default();
    let mut options = SqliteConnectOptions::new()
        .create_if_missing(false)
        .busy_timeout(DOCTOR_BUSY_TIMEOUT)
        .pragma("temp_store", "MEMORY")
        .disable_statement_logging();
    if let Some(crypto) = &inner.crypto {
        let Ok(key) = crypto.sqlcipher_key_hex() else {
            return SyncDoctor::blocked(ids.len());
        };
        options = options.pragma("key", format!("\"x'{key}'\""));
    }

    let profile = options
        .clone()
        .filename(state.databases_dir.join("general.db"))
        .read_only(true);
    let outcome = match doctor_connection(&profile, deadline).await {
        Ok(mut conn) => sqlite_integrity(&mut conn).await,
        Err(_) => CheckOutcome::Blocked,
    };
    report.sqlite_integrity.record(outcome);

    for (index, id) in ids.iter().enumerate() {
        if Instant::now() >= deadline {
            let remaining = ids.len() - index;
            report.sqlite_integrity.blocked += remaining;
            report.block_accounts(remaining);
            break;
        }
        let path = state.databases_dir.join(format!("{id}.db"));
        match tokio::fs::metadata(&path).await {
            Err(err) if err.kind() == ErrorKind::NotFound => {
                report.skip_account();
                continue;
            }
            _ => {}
        }
        let Ok(mut conn) = doctor_connection(&options.clone().filename(path), deadline).await
        else {
            report.sqlite_integrity.blocked += 1;
            report.block_accounts(1);
            continue;
        };
        let integrity = sqlite_integrity(&mut conn).await;
        report.sqlite_integrity.record(integrity);
        report
            .stranded_missing_bodies
            .record(stranded_body_count(&mut conn).await);
        report
            .stuck_outbox
            .record(stuck_outbox_count(&mut conn).await);
        report.fts5_consistency.record(match integrity {
            CheckOutcome::Pass => fts_consistency(&mut conn).await,
            _ => CheckOutcome::Skipped,
        });
    }
    report
}

async fn doctor_connection(
    options: &SqliteConnectOptions,
    deadline: Instant,
) -> sqlx::Result<SqliteConnection> {
    let mut conn = SqliteConnection::connect_with(options).await?;
    conn.lock_handle()
        .await?
        .set_progress_handler(1000, move || Instant::now() < deadline);
    Ok(conn)
}

fn corruption_outcome(error: &sqlx::Error) -> CheckOutcome {
    let code = error.as_database_error().and_then(|err| err.code());
    if code
        .and_then(|code| code.parse::<i32>().ok())
        .is_some_and(|code| (code & 0xff) == libsqlite3_sys::SQLITE_CORRUPT)
    {
        CheckOutcome::Fail
    } else {
        CheckOutcome::Blocked
    }
}

async fn sqlite_integrity(conn: &mut SqliteConnection) -> CheckOutcome {
    match sqlx::query_scalar::<_, String>("PRAGMA integrity_check(1)")
        .fetch_one(conn)
        .await
    {
        Ok(result) if result == "ok" => CheckOutcome::Pass,
        Ok(_) => CheckOutcome::Fail,
        Err(error) => corruption_outcome(&error),
    }
}

async fn fts_consistency(conn: &mut SqliteConnection) -> CheckOutcome {
    let Ok(mut tx) = conn.begin().await else {
        return CheckOutcome::Blocked;
    };
    // Rank 1 compares the index with its external content. SQLite requires
    // the INSERT syntax even for this check. The transaction never commits.
    let check = sqlx::query(
        "INSERT INTO local_mail_fts(local_mail_fts, rank) VALUES ('integrity-check', 1)",
    )
    .execute(&mut *tx)
    .await;
    if tx.rollback().await.is_err() {
        return CheckOutcome::Blocked;
    }
    match check {
        Ok(_) => CheckOutcome::Pass,
        Err(error) => corruption_outcome(&error),
    }
}

async fn stranded_body_count(conn: &mut SqliteConnection) -> sqlx::Result<u64> {
    // This matches the body backfill's legacy candidates below the checkpoint.
    // A legacy header alone cannot distinguish an interrupted download from
    // a body deliberately cleared by storage cleanup.
    sqlx::query_scalar::<_, i64>(&format!(
        "SELECT COUNT(*) FROM local_mail_cache
         JOIN sync_checkpoints AS checkpoint ON checkpoint.folder_path = local_mail_cache.folder
           AND checkpoint.last_uid_validity = local_mail_cache.uid_validity
         WHERE local_mail_cache.uid_validity > 0
           AND local_mail_cache.uid = CAST(CAST(local_mail_cache.uid AS INTEGER) AS TEXT)
           AND CAST(local_mail_cache.uid AS INTEGER) BETWEEN 1 AND checkpoint.last_synced_uid
           AND plain_body IS NULL AND html_body IS NULL AND COALESCE(LENGTH(raw_rfc822), 0) = 0
           AND draft_send_options IS NULL AND {VISIBLE_CACHED_MAIL}"
    ))
    .fetch_one(conn)
    .await
    .map(|count| count as u64)
}

async fn stuck_outbox_count(conn: &mut SqliteConnection) -> sqlx::Result<u64> {
    // Send queue rows are authoritative. Also count outbox entries whose
    // send row is missing. Allow ten minutes for active or overdue work.
    sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM (
             SELECT status, updated_at, next_retry_at, 0 AS orphaned
             FROM offline_sync_queue WHERE action_type = 'send'
             UNION ALL
             SELECT o.status, o.updated_at, o.next_retry_at, 1 AS orphaned FROM outbox_mails AS o
             WHERE NOT EXISTS (SELECT 1 FROM offline_sync_queue AS q
                               WHERE q.id = o.queue_id AND q.action_type = 'send')
         ) WHERE status != 'done' AND (
             orphaned OR status = 'dead'
             OR (status = 'processing' AND unixepoch(updated_at) <= unixepoch('now', '-10 minutes'))
             OR (status IN ('pending', 'failed')
                 AND unixepoch(updated_at) <= unixepoch('now', '-10 minutes')
                 AND (next_retry_at IS NULL OR unixepoch(next_retry_at) <= unixepoch('now', '-10 minutes')))
         )",
    )
    .fetch_one(conn)
    .await
    .map(|count| count as u64)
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

        let pool = crate::db::get_existing_user_db_pool(&state, 1)
            .await
            .unwrap();
        sqlx::raw_sql(
            "INSERT INTO sync_checkpoints (folder_path, last_synced_uid, last_uid_validity)
             VALUES ('Private folder', 6, 7);
             INSERT INTO local_mail_cache (uid, folder, uid_validity, plain_body, subject)
             VALUES ('1', 'Private folder', 7, NULL, 'Private subject'),
                    ('2', 'Private folder', 8, NULL, 'Old generation'),
                    ('3', 'Private folder', 7, '', 'Empty but present'),
                    ('4', 'Private folder', 7, 'Private message body', 'Cached'),
                    ('9', 'Private folder', 7, NULL, 'Beyond checkpoint');
             INSERT INTO offline_sync_queue (action_type, status, updated_at, next_retry_at, last_error)
             VALUES ('send', 'dead', CURRENT_TIMESTAMP, NULL, '/Users/private-user/private-path'),
                    ('send', 'processing', DATETIME('now', '-11 minutes'), NULL, 'Stale'),
                    ('send', 'pending', DATETIME('now', '-1 day'), DATETIME('now', '+1 day'), 'Scheduled'),
                    ('send', 'processing', CURRENT_TIMESTAMP, NULL, 'Active'),
                    ('mark_read', 'dead', CURRENT_TIMESTAMP, NULL, 'Unrelated');
             INSERT INTO outbox_mails (queue_id, status, subject)
             VALUES (1, 'dead', 'Private outbox subject'), (NULL, 'pending', 'Orphaned');
             DROP TRIGGER local_mail_fts_insert;
             INSERT INTO local_mail_cache (uid, folder, uid_validity, plain_body)
             VALUES ('5', 'Private folder', 7, 'Private unindexed text');",
        )
        .execute(&pool)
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
            "Private folder",
            "Private subject",
            "Private outbox subject",
            "Private message body",
            "Private unindexed text",
            "/Users/private-user/private-path",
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
        assert_eq!(bundle.sync_doctor.sqlite_integrity.passed, 2);
        assert_eq!(bundle.sync_doctor.fts5_consistency.failed, 1);
        assert_eq!(bundle.sync_doctor.fts5_consistency.skipped, 2);
        assert_eq!(bundle.sync_doctor.stranded_missing_bodies.count, 1);
        assert_eq!(
            bundle.sync_doctor.stranded_missing_bodies.checked_accounts,
            1
        );
        assert_eq!(bundle.sync_doctor.stuck_outbox.count, 3);
        for id in [2, 3] {
            assert!(!dir.join(format!("{id}.db")).exists());
        }
        let sql = "INSERT INTO local_mail_fts(local_mail_fts, rank) VALUES ('integrity-check', ?)";
        sqlx::query(sql).bind(0).execute(&pool).await.unwrap();
        assert!(sqlx::query(sql).bind(1).execute(&pool).await.is_err());

        sqlx::query("INSERT INTO local_mail_fts(local_mail_fts) VALUES ('rebuild')")
            .execute(&pool)
            .await
            .unwrap();
        let mut conn = pool.acquire().await.unwrap();
        assert!(matches!(
            fts_consistency(&mut conn).await,
            CheckOutcome::Pass
        ));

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
    async fn sync_doctor_opens_encrypted_databases_with_the_active_profile_key() {
        let dir = tempfile::tempdir().unwrap();
        let state = AppState::initialize(Some(dir.path().to_path_buf()))
            .await
            .unwrap();
        let crypto = Arc::new(crate::crypto::CryptoManager::from_raw(vec![7; 32]).unwrap());
        let options = SqliteConnectOptions::new()
            .create_if_missing(true)
            .pragma(
                "key",
                format!("\"x'{}'\"", crypto.sqlcipher_key_hex().unwrap()),
            )
            .disable_statement_logging();
        let general_pool =
            sqlx::SqlitePool::connect_with(options.clone().filename(dir.path().join("general.db")))
                .await
                .unwrap();
        sqlx::query("CREATE TABLE encrypted_profile_fixture (id INTEGER PRIMARY KEY)")
            .execute(&general_pool)
            .await
            .unwrap();
        let account_pool =
            sqlx::SqlitePool::connect_with(options.filename(dir.path().join("1.db")))
                .await
                .unwrap();
        crate::db::init_user_db(&account_pool).await.unwrap();
        let inner = AppStateInner {
            general_pool,
            crypto: Some(crypto),
        };
        let doctor = run_sync_doctor(&state, &inner, &[1]).await;
        assert_eq!(doctor.sqlite_integrity.passed, 2);
        assert_eq!(doctor.fts5_consistency.passed, 1);
        assert_eq!(doctor.stuck_outbox.checked_accounts, 1);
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
        assert_eq!(bundle.sync_doctor.sqlite_integrity.blocked, 2);
        assert_eq!(bundle.sync_doctor.stuck_outbox.blocked_accounts, 1);
        assert!(!serialized.contains("hidden@example.com"));
        assert!(!serialized.contains("Hidden"));
        assert!(!serialized.contains("general.db"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
