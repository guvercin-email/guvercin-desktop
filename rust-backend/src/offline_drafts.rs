//! Draft helpers for the offline cache: the X-Guvercin-* send-option
//! headers stored inside IMAP drafts, Drafts mailbox detection and the local
//! draft cache.

use std::sync::Arc;

use axum::{
    extract::{Path, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use chrono::{DateTime, Utc};
use mailparse::MailHeaderMap;
use serde::{Deserialize, Serialize};
use sqlx::{Connection, Row, SqlitePool};

use crate::{
    db,
    error::AppError,
    mail_models::DraftSendOptions,
    mail_routes::MailAppState,
    offline_send_helpers::{parse_address_list, parse_send_format},
    smtp_send::OutgoingMailFormat,
};

const DRAFT_SCHEDULED_SEND_HEADER: &str = "X-Guvercin-Scheduled-Send";
const DRAFT_READ_RECEIPT_HEADER: &str = "X-Guvercin-Read-Receipt";
const DRAFT_DELIVERY_RECEIPT_HEADER: &str = "X-Guvercin-Delivery-Receipt";

const RECOVERY_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1_000;
const MAX_RECOVERY_DRAFTS: i64 = 50;

pub(crate) fn recovery_routes() -> Router<Arc<MailAppState>> {
    Router::new().route(
        "/api/offline/{account_id}/draft-recovery/{draft_key}",
        get(get_draft_recovery)
            .put(put_draft_recovery)
            .delete(delete_draft_recovery),
    )
}

/// Use the composer's field names and serialize only the recovery allowlist.
/// Bcc, attachment payloads, and arbitrary nested draft metadata are ignored.
#[derive(Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
struct RecoveryDraft {
    subject: String,
    to: RecoveryRecipients,
    cc: RecoveryRecipients,
    #[serde(alias = "body", alias = "body_text", alias = "plain_body")]
    plain_body: String,
    #[serde(alias = "body_html", alias = "html_body")]
    html_body: String,
    format: RecoveryFormat,
}

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
enum RecoveryRecipients {
    Text(String),
    Addresses(Vec<String>),
}

impl Default for RecoveryRecipients {
    fn default() -> Self {
        Self::Text(String::new())
    }
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum RecoveryFormat {
    #[default]
    Plain,
    Html,
}

#[derive(Deserialize)]
struct RecoveryWrite {
    draft: Option<RecoveryDraft>,
    #[serde(flatten)]
    fields: RecoveryDraft,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RecoverySnapshot {
    draft: RecoveryDraft,
    saved_at: i64,
    expires_at: i64,
}

enum RecoveryAction {
    Read,
    Write(RecoveryDraft),
    Delete,
}

async fn draft_recovery_pool(
    state: &MailAppState,
    account_id: i64,
    key: &str,
) -> Result<SqlitePool, AppError> {
    if key.trim().is_empty()
        || key.len() > 256
        || key
            .chars()
            .any(|c| c.is_control() || matches!(c, '/' | '\\'))
    {
        return Err(AppError::BadRequest("Invalid draft recovery key.".into()));
    }
    let profile = state._db.ensure_ready(false).await?;
    if profile.crypto.is_none() {
        return Err(AppError::KeyringUnavailable(
            "Draft recovery requires an encrypted profile.".into(),
        ));
    }
    db::get_existing_user_db_pool(&state._db, account_id).await
}

async fn draft_recovery(
    pool: &SqlitePool,
    key: &str,
    action: RecoveryAction,
) -> Result<Option<RecoverySnapshot>, AppError> {
    let mut conn = pool.acquire().await?;
    // SQLCipher uses WAL and the pool normally uses NORMAL. Require a WAL
    // sync before acknowledging a recovery commit on this connection.
    sqlx::query("PRAGMA synchronous = FULL")
        .execute(&mut *conn)
        .await?;
    let mut tx = conn.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS local_draft_recovery (
            draft_key TEXT PRIMARY KEY NOT NULL,
            snapshot TEXT NOT NULL,
            updated_at_ms INTEGER NOT NULL,
            expires_at_ms INTEGER NOT NULL
        )",
    )
    .execute(&mut *tx)
    .await?;

    let now = Utc::now().timestamp_millis();
    sqlx::query("DELETE FROM local_draft_recovery WHERE expires_at_ms <= ?")
        .bind(now)
        .execute(&mut *tx)
        .await?;

    let snapshot = match action {
        RecoveryAction::Read => {
            let stored: Option<(String, i64, i64)> = sqlx::query_as(
                "SELECT snapshot, updated_at_ms, expires_at_ms
                 FROM local_draft_recovery WHERE draft_key = ?",
            )
            .bind(key)
            .fetch_optional(&mut *tx)
            .await?;
            stored
                .map(|(payload, saved_at, expires_at)| {
                    let draft = serde_json::from_str(&payload).map_err(|_| {
                        sqlx::Error::Protocol("Invalid stored draft recovery snapshot.".into())
                    })?;
                    Ok::<_, sqlx::Error>(RecoverySnapshot {
                        draft,
                        saved_at,
                        expires_at,
                    })
                })
                .transpose()?
        }
        RecoveryAction::Write(draft) => {
            let count: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM local_draft_recovery WHERE draft_key <> ?",
            )
            .bind(key)
            .fetch_one(&mut *tx)
            .await?;
            if count >= MAX_RECOVERY_DRAFTS {
                return Err(AppError::BadRequest(
                    "Draft recovery storage is full.".into(),
                ));
            }
            let expires_at = now + RECOVERY_TTL_MS;
            let payload = serde_json::to_string(&draft).map_err(|_| {
                sqlx::Error::Protocol("Could not encode draft recovery snapshot.".into())
            })?;
            sqlx::query(
                "INSERT INTO local_draft_recovery (draft_key, snapshot, updated_at_ms, expires_at_ms)
                 VALUES (?, ?, ?, ?)
                 ON CONFLICT(draft_key) DO UPDATE SET snapshot = excluded.snapshot,
                     updated_at_ms = excluded.updated_at_ms, expires_at_ms = excluded.expires_at_ms",
            )
            .bind(key)
            .bind(payload)
            .bind(now)
            .bind(expires_at)
            .execute(&mut *tx)
            .await?;
            None
        }
        RecoveryAction::Delete => {
            sqlx::query("DELETE FROM local_draft_recovery WHERE draft_key = ?")
                .bind(key)
                .execute(&mut *tx)
                .await?;
            None
        }
    };
    tx.commit().await?;
    Ok(snapshot)
}

async fn get_draft_recovery(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, key)): Path<(i64, String)>,
) -> Result<Response, AppError> {
    let pool = draft_recovery_pool(&state, account_id, &key).await?;
    let snapshot = draft_recovery(&pool, &key, RecoveryAction::Read).await?;
    let response = match snapshot {
        Some(snapshot) => Json(snapshot).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    };
    Ok(([(header::CACHE_CONTROL, "no-store")], response).into_response())
}

async fn put_draft_recovery(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, key)): Path<(i64, String)>,
    Json(input): Json<RecoveryWrite>,
) -> Result<StatusCode, AppError> {
    let pool = draft_recovery_pool(&state, account_id, &key).await?;
    let draft = input.draft.unwrap_or(input.fields);
    draft_recovery(&pool, &key, RecoveryAction::Write(draft)).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn delete_draft_recovery(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, key)): Path<(i64, String)>,
) -> Result<StatusCode, AppError> {
    let pool = draft_recovery_pool(&state, account_id, &key).await?;
    draft_recovery(&pool, &key, RecoveryAction::Delete).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Headers that carry a draft's send options inside the IMAP draft itself,
/// so they survive a reopen from the server, another device or a cache reset.
pub(crate) fn draft_send_option_headers(options: &DraftSendOptions) -> Vec<(String, String)> {
    let mut headers = Vec::new();
    if let Some(at) = options
        .scheduled_send_at
        .as_deref()
        .map(str::trim)
        .filter(|value| DateTime::parse_from_rfc3339(value).is_ok())
    {
        headers.push((DRAFT_SCHEDULED_SEND_HEADER.to_string(), at.to_string()));
    }
    if options.request_read_receipt {
        headers.push((DRAFT_READ_RECEIPT_HEADER.to_string(), "yes".to_string()));
    }
    if options.request_delivery_receipt {
        headers.push((DRAFT_DELIVERY_RECEIPT_HEADER.to_string(), "yes".to_string()));
    }
    headers
}

/// Reads the send options written by `draft_send_option_headers`; `None` when
/// the draft carries none of them.
pub(crate) fn draft_send_options_from_raw(raw: &[u8]) -> Option<DraftSendOptions> {
    let (headers, _) = mailparse::parse_headers(raw).ok()?;
    let flag = |name: &str| {
        headers
            .get_first_value(name)
            .is_some_and(|value| value.trim().eq_ignore_ascii_case("yes"))
    };
    let scheduled_send_at = headers
        .get_first_value(DRAFT_SCHEDULED_SEND_HEADER)
        .map(|value| value.trim().to_string())
        .filter(|value| DateTime::parse_from_rfc3339(value).is_ok());
    let options = DraftSendOptions {
        scheduled_send_at,
        request_read_receipt: flag(DRAFT_READ_RECEIPT_HEADER),
        request_delivery_receipt: flag(DRAFT_DELIVERY_RECEIPT_HEADER),
    };
    (options.scheduled_send_at.is_some()
        || options.request_read_receipt
        || options.request_delivery_receipt)
        .then_some(options)
}

pub(crate) const DRAFT_TRACKING_HEADER: &str = "X-Guvercin-Draft-Key";

pub(crate) fn has_draft_tracking_header(raw: &[u8]) -> bool {
    mailparse::parse_headers(raw).is_ok_and(|(headers, _)| {
        headers
            .get_first_value(DRAFT_TRACKING_HEADER)
            .is_some_and(|value| !value.trim().is_empty())
    })
}

pub(crate) fn resolve_drafts_mailbox_name(
    mailboxes: &[crate::mail_models::MailboxEntry],
) -> Option<String> {
    let selectable = || mailboxes.iter().filter(|mailbox| mailbox.selectable);
    selectable()
        .find(|mailbox| mailbox.role.as_deref() == Some("drafts"))
        .or_else(|| selectable().find(|mailbox| mailbox.name.eq_ignore_ascii_case("Drafts")))
        .or_else(|| selectable().find(|mailbox| is_drafts_mailbox_name(&mailbox.name)))
        .map(|mailbox| mailbox.name.clone())
}

pub(crate) fn is_drafts_mailbox_name(mailbox: &str) -> bool {
    let leaf = mailbox.trim().rsplit(['/', '.']).next().unwrap_or_default();
    leaf.eq_ignore_ascii_case("drafts") || leaf.eq_ignore_ascii_case("taslaklar")
}

pub(crate) async fn cache_remote_draft_to_local_cache(
    pool: &SqlitePool,
    mailbox: &str,
    identity: (&str, u32),
    payload: &serde_json::Value,
    default_from: &str,
    raw_rfc822: &[u8],
    send_options: &DraftSendOptions,
) -> Result<(), AppError> {
    let (uid, generation) = identity;
    let now = Utc::now();
    let from_addr = payload
        .get("from")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(default_from)
        .to_string();
    let to_addrs = parse_address_list(payload, "to");
    let cc_addrs = parse_address_list(payload, "cc");
    let bcc_addrs = parse_address_list(payload, "bcc");
    let subject = payload
        .get("subject")
        .and_then(|value| value.as_str())
        .unwrap_or_default()
        .to_string();
    let plain_body = payload
        .get("body_text")
        .or_else(|| payload.get("body"))
        .and_then(|value| value.as_str())
        .unwrap_or_default()
        .to_string();
    let html_body = payload
        .get("body_html")
        .or_else(|| payload.get("html_body"))
        .and_then(|value| value.as_str())
        .unwrap_or_default()
        .to_string();
    let format = parse_send_format(payload);
    let content_type = if matches!(format, OutgoingMailFormat::Html) && !html_body.trim().is_empty()
    {
        "text/html"
    } else {
        "text/plain"
    };

    sqlx::query(
        r#"
        INSERT INTO local_mail_cache (
            uid, folder, uid_validity, sender_name, sender_address, recipient_to, subject, seen, flagged,
            date_value, date_ms, size_bytes, importance_value, content_type, category, labels_json,
            cc_value, bcc_value, plain_body, html_body, raw_rfc822, draft_send_options, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, 0, ?, '', '[]', ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(uid, folder) DO UPDATE SET
            uid_validity = excluded.uid_validity,
            sender_name = excluded.sender_name,
            sender_address = excluded.sender_address,
            recipient_to = excluded.recipient_to,
            subject = excluded.subject,
            seen = excluded.seen,
            flagged = 0,
            date_value = excluded.date_value,
            date_ms = excluded.date_ms,
            size_bytes = excluded.size_bytes,
            content_type = excluded.content_type,
            cc_value = excluded.cc_value,
            bcc_value = excluded.bcc_value,
            plain_body = excluded.plain_body,
            html_body = excluded.html_body,
            raw_rfc822 = excluded.raw_rfc822,
            draft_send_options = excluded.draft_send_options,
            updated_at = CURRENT_TIMESTAMP
        "#,
    )
    .bind(uid)
    .bind(mailbox)
    .bind(generation)
    .bind("")
    .bind(&from_addr)
    .bind(to_addrs.join(", "))
    .bind(&subject)
    .bind(now.to_rfc2822())
    .bind(now.timestamp_millis())
    .bind(raw_rfc822.len() as i64)
    .bind(content_type)
    .bind(cc_addrs.join(", "))
    .bind(bcc_addrs.join(", "))
    .bind(&plain_body)
    .bind(&html_body)
    .bind(raw_rfc822)
    .bind(serde_json::to_string(send_options).map_err(|error| AppError::BadRequest(error.to_string()))?)
    .execute(pool)
    .await?;

    Ok(())
}

pub(crate) async fn delete_cached_local_draft(
    pool: &SqlitePool,
    draft_uid: &str,
) -> Result<(), AppError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query("DELETE FROM draft_attachments WHERE draft_uid = ?")
        .bind(draft_uid)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM local_mail_cache WHERE uid = ? AND folder = 'Drafts'")
        .bind(draft_uid)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

pub(crate) async fn load_draft_attachments(
    pool: &SqlitePool,
    draft_uid: &str,
) -> Result<Vec<crate::mail_models::AttachmentInfo>, AppError> {
    let rows = sqlx::query(
        r#"
        SELECT id, filename, content_type, size_bytes, disposition, data_base64, content_id
        FROM draft_attachments
        WHERE draft_uid = ?
        ORDER BY sort_order ASC, id ASC
        "#,
    )
    .bind(draft_uid)
    .fetch_all(pool)
    .await?;

    Ok(rows
        .into_iter()
        .map(|row| crate::mail_models::AttachmentInfo {
            id: row.try_get::<i64, _>("id").unwrap_or_default().to_string(),
            filename: row.try_get::<String, _>("filename").unwrap_or_default(),
            content_type: row
                .try_get::<String, _>("content_type")
                .unwrap_or_else(|_| "application/octet-stream".to_string()),
            size: row
                .try_get::<i64, _>("size_bytes")
                .unwrap_or_default()
                .max(0) as usize,
            is_inline: row
                .try_get::<String, _>("disposition")
                .map(|value| value.eq_ignore_ascii_case("inline"))
                .unwrap_or(false),
            data_base64: row
                .try_get::<Option<String>, _>("data_base64")
                .ok()
                .flatten(),
            content_id: row
                .try_get::<Option<String>, _>("content_id")
                .ok()
                .flatten(),
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mail_models::MailboxEntry;
    use axum::{
        body::Body,
        http::{Method, Request},
    };
    use serde_json::{json, Value};
    use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions};
    use tower::ServiceExt;

    #[tokio::test]
    async fn recovery_stays_in_the_keyed_account_db_and_expires() {
        let directory = tempfile::tempdir().unwrap();
        let crypto = crate::crypto::CryptoManager::from_raw(vec![0x31; 32]).unwrap();
        let key = crypto.sqlcipher_key_hex().unwrap();
        let options = |account_id: i64| {
            SqliteConnectOptions::new()
                .filename(directory.path().join(format!("{account_id}.db")))
                .create_if_missing(true)
                .pragma("key", format!("\"x'{key}'\""))
                .journal_mode(SqliteJournalMode::Wal)
        };
        let connect = |account_id| {
            SqlitePoolOptions::new()
                .max_connections(1)
                .connect_with(options(account_id))
        };
        let pool = connect(1).await.unwrap();
        db::init_user_db(&pool).await.unwrap();
        let table_exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name = 'local_draft_recovery')",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(!table_exists);

        let input: RecoveryWrite = serde_json::from_value(json!({
            "draft": {
                "subject": "recovery-marker-subject",
                "to": ["to@example.test"],
                "cc": "cc@example.test",
                "bcc": "hidden@example.test",
                "bccRecipients": [{"email": "also-hidden@example.test"}],
                "plainBody": "recovery-marker-body",
                "htmlBody": "<p>Recovery</p>",
                "format": "html",
                "attachments": [{"data_base64": "fixture-attachment-marker"}],
            },
        }))
        .unwrap();
        draft_recovery(
            &pool,
            "composer:window",
            RecoveryAction::Write(input.draft.unwrap()),
        )
        .await
        .unwrap();
        let blob: String = sqlx::query_scalar("SELECT snapshot FROM local_draft_recovery")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert!(!blob.contains("hidden@example.test"));
        assert!(!blob.contains("fixture-attachment-marker"));
        let database_path = directory.path().join("1.db");
        let wal = tokio::fs::read(database_path.with_extension("db-wal"))
            .await
            .unwrap();
        assert!(!wal
            .windows(b"recovery-marker".len())
            .any(|part| part == b"recovery-marker"));
        pool.close().await;

        let bytes = tokio::fs::read(&database_path).await.unwrap();
        assert!(!bytes.starts_with(b"SQLite format 3\0"));
        assert!(!bytes
            .windows(b"recovery-marker".len())
            .any(|part| part == b"recovery-marker"));
        let unkeyed = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(SqliteConnectOptions::new().filename(database_path))
            .await;
        if let Ok(unkeyed) = unkeyed {
            assert!(sqlx::query("SELECT snapshot FROM local_draft_recovery")
                .fetch_one(&unkeyed)
                .await
                .is_err());
            unkeyed.close().await;
        }

        let pool = connect(1).await.unwrap();
        let other_account = connect(2).await.unwrap();
        assert!(
            draft_recovery(&other_account, "composer:window", RecoveryAction::Read)
                .await
                .unwrap()
                .is_none()
        );
        let restored = draft_recovery(&pool, "composer:window", RecoveryAction::Read)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(restored.expires_at - restored.saved_at, RECOVERY_TTL_MS);
        let recovered: Value = serde_json::to_value(&restored.draft).unwrap();
        assert_eq!(
            recovered,
            json!({
                "subject": "recovery-marker-subject",
                "to": ["to@example.test"],
                "cc": "cc@example.test",
                "plainBody": "recovery-marker-body",
                "htmlBody": "<p>Recovery</p>",
                "format": "html",
            })
        );
        let replacement: RecoveryWrite =
            serde_json::from_value(json!({"subject": "Edited"})).unwrap();
        draft_recovery(
            &pool,
            "composer:window",
            RecoveryAction::Write(replacement.fields),
        )
        .await
        .unwrap();
        let edited = draft_recovery(&pool, "composer:window", RecoveryAction::Read)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(edited.draft.subject, "Edited");
        sqlx::query("UPDATE local_draft_recovery SET expires_at_ms = updated_at_ms")
            .execute(&pool)
            .await
            .unwrap();
        assert!(
            draft_recovery(&pool, "composer:window", RecoveryAction::Read)
                .await
                .unwrap()
                .is_none()
        );
        let remaining: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM local_draft_recovery")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(remaining, 0);
        draft_recovery(
            &pool,
            "composer:window",
            RecoveryAction::Write(restored.draft),
        )
        .await
        .unwrap();
        draft_recovery(&pool, "composer:window", RecoveryAction::Delete)
            .await
            .unwrap();
        assert!(
            draft_recovery(&pool, "composer:window", RecoveryAction::Read)
                .await
                .unwrap()
                .is_none()
        );
        pool.close().await;
        other_account.close().await;
    }

    #[tokio::test]
    async fn recovery_routes_require_the_launch_token_and_refuse_plaintext_profiles() {
        let directory = tempfile::tempdir().unwrap();
        std::fs::write(
            directory.path().join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let database = Arc::new(
            db::AppState::initialize(Some(directory.path().to_owned()))
                .await
                .unwrap(),
        );
        let general = database.require_general_pool().await.unwrap();
        sqlx::query(
            "INSERT INTO accounts (account_id, email_address) VALUES (1, 'user@example.test')",
        )
        .execute(&general)
        .await
        .unwrap();
        let mail = Arc::new(MailAppState {
            _db: database.clone(),
            imap: Arc::new(crate::imap_session::ImapState::new()),
            sync_locks: Default::default(),
        });
        let router = crate::api_router(database, mail, "fixture-token".into());
        for method in [Method::GET, Method::PUT, Method::DELETE] {
            for (token, expected) in [
                ("wrong-token", StatusCode::UNAUTHORIZED),
                ("fixture-token", StatusCode::PRECONDITION_REQUIRED),
            ] {
                let request = Request::builder()
                    .method(method.clone())
                    .uri("/api/offline/1/draft-recovery/inline")
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"subject":"Do not persist"}"#))
                    .unwrap();
                let response = router.clone().oneshot(request).await.unwrap();
                assert_eq!(response.status(), expected, "{method}");
            }
        }
        assert!(!directory.path().join("1.db").exists());
        general.close().await;
    }

    #[test]
    fn drafts_resolution_prefers_special_use_and_skips_nonselectable_folders() {
        let entry = |name: &str, role, selectable| MailboxEntry {
            name: name.into(),
            role,
            selectable,
        };
        let ordinary = entry("Old Drafts", None, true);
        let disabled = entry("Drafts", Some("drafts".into()), false);
        let fallback = entry("INBOX/Taslaklar", None, true);
        let special = entry("Custom/Unsent", Some("drafts".into()), true);
        let mut folders = vec![ordinary, disabled];
        assert_eq!(resolve_drafts_mailbox_name(&folders), None);
        folders.push(fallback);
        assert_eq!(
            resolve_drafts_mailbox_name(&folders).as_deref(),
            Some("INBOX/Taslaklar")
        );
        folders.push(special);
        assert_eq!(
            resolve_drafts_mailbox_name(&folders).as_deref(),
            Some("Custom/Unsent")
        );
    }
}
