//! Outgoing mail plumbing for the offline queue: SMTP account resolution,
//! stable message identity and the follow-up jobs recorded after an SMTP
//! acceptance (Sent copy, source flags).

use std::{
    hash::{DefaultHasher, Hash, Hasher},
    sync::Arc,
};

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use chrono::Utc;
use serde_json::json;
use sqlx::{Row, SqlitePool};

use crate::{
    mail_routes::MailAppState, offline_send_helpers::parse_payload_headers,
    smtp_send::build_rfc822_draft,
};

/// Resolve the effective SMTP secret for a queued send: a fresh OAuth2 access
/// token plus `true` (use XOAUTH2) for OAuth accounts, or the stored password
/// plus `false` otherwise.
pub(crate) async fn resolve_smtp_secret(
    state: &Arc<MailAppState>,
    account_id: i64,
    provider_type: &str,
    password: String,
) -> Result<(String, bool), String> {
    if crate::oauth::uses_xoauth2(provider_type) {
        let pool = state
            ._db
            .require_general_pool()
            .await
            .map_err(|e| format!("{e}"))?;
        let token =
            crate::oauth::access_token_for_account(&pool, account_id, provider_type).await?;
        Ok((token, true))
    } else {
        Ok((password, false))
    }
}

/// The SMTP settings of an account, resolved the same way for every
/// outgoing path (send and forward). The SMTP security mode is independent of
/// the IMAP one: an explicit `smtp_ssl_mode` wins, the legacy shared
/// `ssl_mode` is only a fallback for accounts saved before they were split.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SmtpAccountConfig {
    pub(crate) email: String,
    pub(crate) password: String,
    pub(crate) smtp_host: String,
    pub(crate) smtp_port: u16,
    pub(crate) ssl_mode: String,
    pub(crate) provider_type: String,
}

fn smtp_config_from_row(row: &sqlx::sqlite::SqliteRow) -> SmtpAccountConfig {
    let text = |column: &str| {
        row.try_get::<Option<String>, _>(column)
            .ok()
            .flatten()
            .unwrap_or_default()
    };
    let smtp_port = row
        .try_get::<Option<i64>, _>("smtp_port")
        .ok()
        .flatten()
        .and_then(|port| u16::try_from(port).ok())
        .unwrap_or(465);
    let ssl_mode = crate::imap_client::resolve_smtp_ssl_mode(
        Some(text("smtp_ssl_mode").as_str()),
        Some(text("ssl_mode").as_str()),
        smtp_port,
    );
    SmtpAccountConfig {
        email: text("email_address"),
        password: text("auth_token"),
        smtp_host: text("smtp_host"),
        smtp_port,
        ssl_mode,
        provider_type: text("provider_type"),
    }
}

pub(crate) async fn load_smtp_config(
    pool: &sqlx::SqlitePool,
    account_id: i64,
) -> Result<Option<SmtpAccountConfig>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT email_address, auth_token, smtp_host, smtp_port, ssl_mode, smtp_ssl_mode, provider_type FROM accounts WHERE account_id = ?",
    )
    .bind(account_id)
    .fetch_optional(pool)
    .await?;
    Ok(row.as_ref().map(smtp_config_from_row))
}

/// Minute-scale delays give greylisting time to expire within the queue's
/// existing attempt budget.
pub(crate) fn smtp_rejection_backoff(account_id: i64, queue_id: i64, attempt: i64) -> i64 {
    const MINUTES: [i64; 7] = [1, 2, 5, 10, 20, 40, 60];
    let seconds = 60 * MINUTES[(attempt.clamp(1, MINUTES.len() as i64) - 1) as usize];
    let spread = seconds / 10;
    let mut hash = DefaultHasher::new();
    (account_id, queue_id, attempt).hash(&mut hash);
    seconds - spread + (hash.finish() % (2 * spread + 1) as u64) as i64
}

pub(crate) async fn persist_permanent_smtp_failure(
    pool: &SqlitePool,
    id: i64,
    attempts: i64,
    error: &str,
) -> Result<(), sqlx::Error> {
    // The existing outbox trigger mirrors this failed state. A dead send is
    // reserved for exhausted retries or an uncertain delivery.
    sqlx::query(
        "UPDATE offline_sync_queue
         SET status = 'failed', attempt_count = ?, last_error = ?, next_retry_at = NULL,
             manual_retry = 0, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND status = 'processing'",
    )
    .bind(attempts)
    .bind(error)
    .bind(id)
    .execute(pool)
    .await?;
    Ok(())
}

/// Follow-up job that stores the accepted message in the IMAP Sent folder.
pub(crate) const SENT_APPEND_ACTION: &str = "sent_append";
/// Follow-up job that sets `\Answered` on the message a reply answered.
pub(crate) const POST_SEND_ANSWERED_ACTION: &str = "post_send_answered";
/// Follow-up job that sets `$Forwarded` on the message that was forwarded.
pub(crate) const POST_SEND_FORWARDED_ACTION: &str = "post_send_forwarded";

/// Queue actions the backend creates itself after an SMTP acceptance; the
/// public queue endpoint must never accept them from a client.
pub(crate) fn is_internal_post_send_action(action: &str) -> bool {
    matches!(
        action,
        SENT_APPEND_ACTION | POST_SEND_ANSWERED_ACTION | POST_SEND_FORWARDED_ACTION
    )
}

/// Providers whose SMTP submission already files a copy in the Sent folder.
/// Appending another copy there would show every message twice.
pub(crate) fn provider_auto_saves_sent(provider_type: &str, smtp_host: &str) -> bool {
    if crate::oauth::uses_xoauth2(&provider_type.to_ascii_lowercase()) {
        return true;
    }
    let host = smtp_host.trim().trim_end_matches('.').to_ascii_lowercase();
    [
        "gmail.com",
        "googlemail.com",
        "mail.me.com",
        "icloud.com",
        "office365.com",
        "outlook.com",
    ]
    .iter()
    .any(|domain| host == *domain || host.ends_with(&format!(".{domain}")))
}

pub(crate) fn header_value<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .filter(|(header, _)| header.trim().eq_ignore_ascii_case(name))
        .map(|(_, value)| value.trim())
        .find(|value| !value.is_empty())
}

fn generate_message_id(from: &str) -> String {
    let domain = from
        .rsplit_once('@')
        .map(|(_, domain)| domain.trim().trim_end_matches('>').trim())
        .filter(|domain| {
            !domain.is_empty()
                && domain
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.'))
        })
        .unwrap_or("guvercin.invalid");
    format!(
        "<{:032x}.{}@{}>",
        rand::random::<u128>(),
        Utc::now().timestamp_millis(),
        domain
    )
}

/// Gives a queued message a stable Message-ID stored in its payload. The same
/// identifier is used for every SMTP attempt and for the Sent copy, which is
/// what lets the Sent-folder job recognise a copy it already stored.
/// Returns true when the payload changed and must be persisted.
pub(crate) fn stamp_stable_message_id(payload: &mut serde_json::Value, from: &str) -> bool {
    if header_value(&parse_payload_headers(payload), "Message-ID").is_some() {
        return false;
    }
    let Some(object) = payload.as_object_mut() else {
        return false;
    };
    let header = json!({ "name": "Message-ID", "value": generate_message_id(from) });
    match object
        .get_mut("headers")
        .and_then(|value| value.as_array_mut())
    {
        Some(headers) => headers.push(header),
        None => {
            object.insert("headers".into(), json!([header]));
        }
    }
    true
}

/// The identity headers a send attempt puts on the wire and on the Sent copy:
/// the stable Message-ID from the payload and one Date for this attempt.
pub(crate) fn stable_identity_headers(payload: &serde_json::Value) -> Vec<(String, String)> {
    let headers = parse_payload_headers(payload);
    let mut identity = Vec::new();
    if let Some(message_id) = header_value(&headers, "Message-ID") {
        identity.push(("Message-ID".to_string(), message_id.to_string()));
    }
    let date = header_value(&headers, "Date")
        .map(ToString::to_string)
        .unwrap_or_else(|| Utc::now().to_rfc2822());
    identity.push(("Date".to_string(), date));
    identity
}

/// Ensures `headers` carries the attempt's identity headers exactly once.
pub(crate) fn apply_identity_headers(
    headers: &mut Vec<(String, String)>,
    identity: &[(String, String)],
) {
    for (name, value) in identity {
        headers.retain(|(existing, _)| !existing.trim().eq_ignore_ascii_case(name));
        headers.push((name.clone(), value.clone()));
    }
}

pub(crate) struct SentCopy {
    pub(crate) message_id: String,
    pub(crate) raw: Vec<u8>,
}

pub(crate) struct SourceFlag {
    pub(crate) action: &'static str,
    pub(crate) uid: String,
    pub(crate) mailbox: String,
    pub(crate) uid_validity: Option<u32>,
}

/// Work that follows an SMTP acceptance. It never runs inline with the send:
/// it is queued as separate jobs in the same transaction that records the
/// acceptance, so an IMAP failure can neither undo nor repeat the delivery.
#[derive(Default)]
pub(crate) struct PostSendFollowUps {
    pub(crate) sent_copy: Option<SentCopy>,
    pub(crate) source_flag: Option<SourceFlag>,
}

pub(crate) fn build_sent_copy(
    auto_saves_sent: bool,
    identity: &[(String, String)],
    message: crate::smtp_send::OutgoingMessage<'_>,
) -> Option<SentCopy> {
    if auto_saves_sent {
        return None;
    }
    let message_id = header_value(identity, "Message-ID")?.to_string();
    match build_rfc822_draft(message) {
        Ok(raw) => Some(SentCopy { message_id, raw }),
        Err(error) => {
            tracing::warn!("Could not prepare the Sent copy: {error}");
            None
        }
    }
}

/// Records that the SMTP server accepted queue item `queue_id`. The send is
/// marked done and its follow-up jobs are queued atomically, before any IMAP
/// work runs, so a crash after this point can neither lose the acceptance nor
/// resend the message.
pub(crate) async fn persist_smtp_acceptance(
    pool: &SqlitePool,
    queue_id: i64,
    follow_ups: PostSendFollowUps,
) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let updated = sqlx::query(
        "UPDATE offline_sync_queue SET status = 'done', last_error = NULL, next_retry_at = NULL,
            manual_retry = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'processing'",
    )
    .bind(queue_id)
    .execute(&mut *tx)
    .await?;
    if updated.rows_affected() == 0 {
        return tx.rollback().await;
    }
    if let Some(copy) = follow_ups.sent_copy {
        sqlx::query(
            "INSERT INTO offline_sync_queue (action_type, payload_json, status, created_at, updated_at)
             VALUES (?, ?, 'pending', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
        )
        .bind(SENT_APPEND_ACTION)
        .bind(
            json!({
                "source_queue_id": queue_id,
                "message_id": copy.message_id,
                "raw_base64": BASE64_STANDARD.encode(&copy.raw),
            })
            .to_string(),
        )
        .execute(&mut *tx)
        .await?;
    }
    if let Some(flag) = follow_ups
        .source_flag
        .filter(|flag| flag.uid_validity.is_some_and(|value| value > 0))
    {
        sqlx::query(
            "INSERT INTO offline_sync_queue (action_type, target_uid, target_folder, uid_validity,
                payload_json, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'pending', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
        )
        .bind(flag.action)
        .bind(&flag.uid)
        .bind(&flag.mailbox)
        .bind(flag.uid_validity)
        .bind(json!({ "source_queue_id": queue_id }).to_string())
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_empty_duplicate_header_does_not_hide_the_stable_id() {
        let mut payload = json!({"headers": [{"name": "Message-ID", "value": ""}]});
        assert!(stamp_stable_message_id(&mut payload, "sender@example.test"));
        let first = stable_identity_headers(&payload);
        assert!(header_value(&first, "Message-ID").is_some());
        assert!(!stamp_stable_message_id(
            &mut payload,
            "sender@example.test"
        ));
        assert_eq!(
            header_value(&stable_identity_headers(&payload), "Message-ID"),
            header_value(&first, "Message-ID")
        );
    }

    #[tokio::test]
    async fn recording_acceptance_twice_creates_only_one_sent_job() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        crate::db::init_user_db(&pool).await.unwrap();
        let id = sqlx::query(
            "INSERT INTO offline_sync_queue (action_type, status) VALUES ('send', 'processing')",
        )
        .execute(&pool)
        .await
        .unwrap()
        .last_insert_rowid();
        for _ in 0..2 {
            persist_smtp_acceptance(
                &pool,
                id,
                PostSendFollowUps {
                    sent_copy: Some(SentCopy {
                        message_id: "<x@example.test>".into(),
                        raw: b"message".to_vec(),
                    }),
                    source_flag: None,
                },
            )
            .await
            .unwrap();
        }
        let statuses: Vec<(String, String)> =
            sqlx::query_as("SELECT action_type, status FROM offline_sync_queue ORDER BY id")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(
            statuses,
            [
                ("send".into(), "done".into()),
                (SENT_APPEND_ACTION.into(), "pending".into())
            ]
        );
    }
}
