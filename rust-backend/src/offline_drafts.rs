//! Draft helpers for the offline cache: the X-Guvercin-* send-option
//! headers stored inside IMAP drafts, Drafts mailbox detection and the local
//! draft cache.

use chrono::{DateTime, Utc};
use mailparse::MailHeaderMap;
use sqlx::{Row, SqlitePool};

use crate::{
    error::AppError,
    mail_models::DraftSendOptions,
    offline_send_helpers::{parse_address_list, parse_send_format},
    smtp_send::OutgoingMailFormat,
};

const DRAFT_SCHEDULED_SEND_HEADER: &str = "X-Guvercin-Scheduled-Send";
const DRAFT_READ_RECEIPT_HEADER: &str = "X-Guvercin-Read-Receipt";
const DRAFT_DELIVERY_RECEIPT_HEADER: &str = "X-Guvercin-Delivery-Receipt";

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
