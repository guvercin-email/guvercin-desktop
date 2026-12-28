use std::collections::HashMap;

use serde::{Deserialize, Serialize};

pub(crate) fn mailbox_identity(mailbox: &str) -> &str {
    if mailbox.eq_ignore_ascii_case("INBOX") {
        "INBOX"
    } else {
        mailbox
    }
}

/// A mailbox as reported by the IMAP `LIST` command, enriched with its
/// SPECIAL-USE role (RFC 6154) and whether it can actually be selected.
///
/// The role lets the UI recognise folders like Sent/Trash/All Mail regardless
/// of their (possibly localised) name, and `selectable == false` marks pure
/// container folders such as Gmail's `[Gmail]` parent.
#[derive(Serialize, Deserialize, Clone)]
pub struct MailboxEntry {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    pub selectable: bool,
}

#[derive(Serialize, Clone)]
pub struct MailPreview {
    pub uid_validity: Option<u32>,
    pub id: String,
    pub message_id: String,
    pub in_reply_to: String,
    pub references: String,
    pub name: String,
    pub address: String,
    pub subject: String,
    pub date: String,
    pub seen: bool,
    pub flagged: bool,
    pub recipient_to: String,
    pub size: usize,
    pub importance: i32,
    pub content_type: String,
    pub category: String,
    pub labels: Vec<String>,
    /// Clean one-line body preview, present once the body has been cached.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_snippet: Option<String>,
}

/// A stored preview as the API exposes it: an empty one means the body has
/// no visible text, which the list shows the same as no preview.
pub fn visible_preview_snippet(stored: Option<String>) -> Option<String> {
    stored.filter(|snippet| !snippet.trim().is_empty())
}

#[derive(Serialize)]
pub struct MailListResponse {
    pub total_count: usize,
    pub mails: Vec<MailPreview>,
}

#[derive(Serialize)]
pub struct MailboxListResponse {
    pub mailboxes: Vec<String>,
    pub folders: Vec<String>,
    pub labels: Vec<String>,
    /// Mailbox name -> SPECIAL-USE role (e.g. "sent", "trash", "all").
    pub roles: HashMap<String, String>,
    /// Names of non-selectable container mailboxes (e.g. "[Gmail]").
    pub noselect: Vec<String>,
}

pub fn is_label_mailbox(mailbox: &str) -> bool {
    let lower = mailbox.trim().to_lowercase();
    lower.starts_with("labels/")
        || lower.starts_with("etiketler/")
        || lower.starts_with("[labels]/")
}

pub fn label_key_from_mailbox(mailbox: &str) -> Option<String> {
    let trimmed = mailbox.trim();
    let lower = trimmed.to_lowercase();

    let key = if lower.starts_with("labels/") {
        &trimmed["Labels/".len()..]
    } else if lower.starts_with("etiketler/") {
        &trimmed["Etiketler/".len()..]
    } else if lower.starts_with("[labels]/") {
        &trimmed["[Labels]/".len()..]
    } else {
        return None;
    };

    let key = key.trim_matches('/').trim();
    if key.is_empty() {
        None
    } else {
        Some(key.to_string())
    }
}

pub fn merge_mailbox_label_into_preview(mail: &mut MailPreview, mailbox: &str) {
    let Some(label_key) = label_key_from_mailbox(mailbox) else {
        return;
    };

    let exists = mail
        .labels
        .iter()
        .any(|existing| existing.eq_ignore_ascii_case(&label_key));
    if !exists {
        mail.labels.push(label_key.clone());
    }

    if mail.category.trim().is_empty() {
        mail.category = label_key;
    }
}

pub fn split_mailboxes(mailboxes: &[String]) -> (Vec<String>, Vec<String>) {
    let mut folders = Vec::new();
    let mut labels = Vec::new();

    for mailbox in mailboxes {
        if is_label_mailbox(mailbox) {
            labels.push(mailbox.clone());
        } else {
            folders.push(mailbox.clone());
        }
    }

    (folders, labels)
}

impl MailboxListResponse {
    pub fn from_mailboxes(mailboxes: Vec<String>) -> Self {
        let (folders, labels) = split_mailboxes(&mailboxes);
        Self {
            mailboxes,
            folders,
            labels,
            roles: HashMap::new(),
            noselect: Vec::new(),
        }
    }

    pub fn from_entries(entries: Vec<MailboxEntry>) -> Self {
        let mailboxes: Vec<String> = entries.iter().map(|e| e.name.clone()).collect();
        let (folders, labels) = split_mailboxes(&mailboxes);
        let roles = entries
            .iter()
            .filter_map(|e| e.role.clone().map(|role| (e.name.clone(), role)))
            .collect();
        let noselect = entries
            .iter()
            .filter(|e| !e.selectable)
            .map(|e| e.name.clone())
            .collect();
        Self {
            mailboxes,
            folders,
            labels,
            roles,
            noselect,
        }
    }
}

#[derive(Deserialize)]
pub struct ConnectImapBody {
    pub account_id: i64,
    pub email: String,
    pub password: String,
    pub imap_host: String,
    #[serde(deserialize_with = "crate::models::resilient_i64", default)]
    pub imap_port: Option<i64>,
    pub ssl_mode: String,
}

#[derive(Serialize)]
pub struct MailContent {
    pub id: String,
    pub subject: String,
    pub from_name: String,
    pub from_address: String,
    pub cc: String,
    pub bcc: String,
    pub date: String,
    pub html_body: String,
    pub plain_body: String,
    pub attachments: Vec<AttachmentInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub list_unsubscribe: Option<crate::list_unsubscribe::ListUnsubscribe>,
    #[serde(flatten, serialize_with = "serialize_mail_auth")]
    pub auth_status: Option<crate::mail_auth::MailAuthReport>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub draft_send_options: Option<DraftSendOptions>,
}

// Keep one parsed report for both fields. A body-only cache entry has neither.
fn serialize_mail_auth<S: serde::Serializer>(
    report: &Option<crate::mail_auth::MailAuthReport>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    #[derive(Serialize)]
    struct MailAuthFields<'a> {
        auth_status: &'a crate::mail_auth::MailAuthReport,
        auth_evidence: &'a crate::mail_auth::AuthEvidence,
    }

    report
        .as_ref()
        .map(|status| MailAuthFields {
            auth_status: status,
            auth_evidence: &status.auth_evidence,
        })
        .serialize(serializer)
}

#[derive(Debug, Default, Deserialize, Serialize)]
pub struct DraftSendOptions {
    #[serde(default)]
    pub scheduled_send_at: Option<String>,
    #[serde(default)]
    pub request_read_receipt: bool,
    #[serde(default)]
    pub request_delivery_receipt: bool,
}

#[derive(Serialize, Clone)]
pub struct AttachmentInfo {
    pub id: String,
    pub filename: String,
    pub content_type: String,
    pub size: usize,
    pub is_inline: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_id: Option<String>,
}

#[derive(Debug, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
#[derive(Default)]
pub enum SearchScope {
    #[default]
    All,
    Mailboxes,
}

#[derive(Debug, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
#[derive(Default)]
pub enum ReadStatus {
    #[default]
    All,
    Read,
    Unread,
}

#[derive(Debug, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct AdvancedSearchRequest {
    #[serde(default)]
    pub scope: SearchScope,
    #[serde(default)]
    pub mailboxes: Vec<String>,
    #[serde(default)]
    pub from: Option<String>,
    #[serde(default)]
    pub to: Option<String>,
    #[serde(default)]
    pub cc: Option<String>,
    #[serde(default)]
    pub subject: Option<String>,
    #[serde(default)]
    pub keywords: Option<String>,
    #[serde(default)]
    pub date_start: Option<String>,
    #[serde(default)]
    pub date_end: Option<String>,
    #[serde(default)]
    pub read_status: Option<ReadStatus>,
    #[serde(default)]
    pub has_attachments: bool,
}

#[derive(Serialize, Clone)]
pub struct MailSearchPreview {
    pub mailbox: String,
    #[serde(flatten)]
    pub mail: MailPreview,
}

#[derive(Serialize)]
pub struct AdvancedSearchResponse {
    pub total_count: usize,
    pub mails: Vec<MailSearchPreview>,
}

#[cfg(test)]
mod tests {
    use super::{
        is_label_mailbox, label_key_from_mailbox, merge_mailbox_label_into_preview,
        split_mailboxes, MailPreview, MailboxEntry, MailboxListResponse,
    };

    #[test]
    fn from_entries_collects_roles_and_noselect() {
        let entries = vec![
            MailboxEntry {
                name: "INBOX".to_string(),
                role: Some("inbox".to_string()),
                selectable: true,
            },
            MailboxEntry {
                name: "[Gmail]".to_string(),
                role: None,
                selectable: false,
            },
            MailboxEntry {
                name: "[Gmail]/Çöp kutusu".to_string(),
                role: Some("trash".to_string()),
                selectable: true,
            },
        ];
        let response = MailboxListResponse::from_entries(entries);
        assert_eq!(response.mailboxes.len(), 3);
        assert_eq!(
            response.roles.get("INBOX").map(String::as_str),
            Some("inbox")
        );
        assert_eq!(
            response.roles.get("[Gmail]/Çöp kutusu").map(String::as_str),
            Some("trash")
        );
        assert_eq!(response.noselect, vec!["[Gmail]".to_string()]);
    }

    #[test]
    fn label_classifier_matches_labels_namespace() {
        assert!(is_label_mailbox("Labels/Work"));
    }

    #[test]
    fn label_classifier_matches_turkish_labels_namespace() {
        assert!(is_label_mailbox("Etiketler/Projeler"));
        assert_eq!(
            label_key_from_mailbox("Etiketler/Projeler").as_deref(),
            Some("Projeler")
        );
    }

    #[test]
    fn label_classifier_keeps_regular_mailboxes_as_folders() {
        let mailboxes = vec!["INBOX".to_string(), "Sent".to_string()];
        let (folders, labels) = split_mailboxes(&mailboxes);
        assert_eq!(folders, mailboxes);
        assert!(labels.is_empty());
    }

    #[test]
    fn mailbox_response_preserves_raw_mailboxes() {
        let mailboxes = vec!["INBOX".to_string(), "Labels/Work".to_string()];
        let response = MailboxListResponse::from_mailboxes(mailboxes.clone());
        assert_eq!(response.mailboxes, mailboxes);
        assert_eq!(response.folders, vec!["INBOX".to_string()]);
        assert_eq!(response.labels, vec!["Labels/Work".to_string()]);
    }

    #[test]
    fn label_key_is_extracted_from_label_mailbox() {
        assert_eq!(
            label_key_from_mailbox("Labels/Work/Urgent").as_deref(),
            Some("Work/Urgent")
        );
    }

    #[test]
    fn merge_mailbox_label_adds_missing_label_to_preview() {
        let mut preview = MailPreview {
            uid_validity: None,
            id: "1".to_string(),
            message_id: String::new(),
            in_reply_to: String::new(),
            references: String::new(),
            name: String::new(),
            address: String::new(),
            subject: String::new(),
            date: String::new(),
            seen: false,
            flagged: false,
            recipient_to: String::new(),
            size: 0,
            importance: 0,
            content_type: String::new(),
            category: String::new(),
            labels: Vec::new(),
            preview_snippet: None,
        };

        merge_mailbox_label_into_preview(&mut preview, "Labels/Work");
        assert_eq!(preview.labels, vec!["Work".to_string()]);
        assert_eq!(preview.category, "Work".to_string());
    }
}
