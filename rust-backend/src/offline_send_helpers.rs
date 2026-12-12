use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;

use crate::imap_session;
use crate::smtp_send::{OutgoingAttachment, OutgoingAttachmentDisposition, OutgoingMailFormat};

pub(crate) fn parse_send_format(payload: &serde_json::Value) -> OutgoingMailFormat {
    match payload
        .get("format")
        .and_then(|value| value.as_str())
        .unwrap_or("plain")
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "html" => OutgoingMailFormat::Html,
        _ => OutgoingMailFormat::Plain,
    }
}

pub(crate) fn parse_send_attachments(payload: &serde_json::Value) -> Vec<OutgoingAttachment> {
    payload
        .get("attachments")
        .cloned()
        .and_then(|value| serde_json::from_value::<Vec<OutgoingAttachment>>(value).ok())
        .unwrap_or_default()
}

pub(crate) fn parse_address_list(payload: &serde_json::Value, key: &str) -> Vec<String> {
    payload
        .get(key)
        .and_then(|value| value.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|value| value.as_str())
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn parse_subject_prefix(payload: &serde_json::Value) -> String {
    payload
        .get("subject_prefix")
        .or_else(|| payload.get("subjectPrefix"))
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("Fwd:")
        .to_string()
}

pub(crate) fn parse_forward_style(payload: &serde_json::Value) -> String {
    payload
        .get("forward_style")
        .or_else(|| payload.get("forwardStyle"))
        .and_then(|value| value.as_str())
        .map(str::trim)
        .map(|value| value.to_ascii_lowercase())
        .filter(|value| value == "copy" || value == "eml")
        .unwrap_or_else(|| "copy".to_string())
}

pub(crate) fn parse_optional_subject_override(payload: &serde_json::Value) -> Option<String> {
    payload
        .get("subject")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string)
}

pub(crate) fn parse_payload_headers(payload: &serde_json::Value) -> Vec<(String, String)> {
    payload
        .get("headers")
        .and_then(|value| value.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let name = item.get("name")?.as_str()?.trim();
                    let value = item.get("value")?.as_str()?.trim();
                    if name.is_empty() || value.is_empty() {
                        return None;
                    }
                    Some((name.to_string(), value.to_string()))
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default()
}

pub(crate) fn parse_post_send_mark_answered(
    payload: &serde_json::Value,
) -> Option<(String, String)> {
    let reply = payload.get("post_send")?.get("mark_answered")?;
    let uid = reply.get("uid")?.as_str()?.trim();
    let mailbox = reply.get("mailbox")?.as_str()?.trim();
    if uid.is_empty() || mailbox.is_empty() {
        return None;
    }
    Some((uid.to_string(), mailbox.to_string()))
}

pub(crate) fn apply_subject_prefix(prefix: &str, subject: &str) -> String {
    let prefix = prefix.trim();
    let subject = subject.trim();
    if prefix.is_empty() {
        return subject.to_string();
    }
    if subject.is_empty() {
        return prefix.to_string();
    }

    // Avoid double-prefixing (case-insensitive).
    if subject
        .get(..prefix.len())
        .map(|slice| slice.eq_ignore_ascii_case(prefix))
        .unwrap_or(false)
    {
        return subject.to_string();
    }

    format!("{prefix} {subject}").trim().to_string()
}

pub(crate) fn sanitize_filename_component(raw: &str, max_len: usize) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-' | ' ') {
            out.push(ch);
        } else {
            out.push('_');
        }
        if out.len() >= max_len {
            break;
        }
    }
    out.trim().trim_matches('.').trim_matches('_').to_string()
}

pub(crate) fn build_forward_separator_plain() -> &'static str {
    "\n\n---- Forwarded message ----\n\n"
}

pub(crate) fn build_forward_separator_html() -> &'static str {
    "<hr>"
}

pub(crate) fn escape_html_basic(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

pub(crate) struct PreparedForwardContent {
    pub(crate) subject: String,
    pub(crate) format: OutgoingMailFormat,
    pub(crate) html_body: String,
    pub(crate) plain_body: String,
    pub(crate) attachments: Vec<OutgoingAttachment>,
}

pub(crate) fn prepare_forward_from_raw(
    uid_hint: &str,
    raw: &[u8],
    subject_prefix: &str,
) -> PreparedForwardContent {
    let parsed_ok = mailparse::parse_mail(raw).is_ok();
    if parsed_ok {
        let content =
            imap_session::parse_mail_content_with_attachment_data(uid_hint.to_string(), raw);
        let mut attachments = Vec::new();
        for attachment in content.attachments.iter() {
            let data_base64 = match attachment.data_base64.as_deref() {
                Some(value) if !value.trim().is_empty() => value.trim().to_string(),
                _ => continue,
            };
            let mut disposition = if attachment.is_inline {
                OutgoingAttachmentDisposition::Inline
            } else {
                OutgoingAttachmentDisposition::Attachment
            };
            let mut content_id = attachment.content_id.clone();
            if matches!(disposition, OutgoingAttachmentDisposition::Inline)
                && content_id
                    .as_deref()
                    .map(str::trim)
                    .unwrap_or_default()
                    .is_empty()
            {
                // Don't fail the entire forward if the source part is missing Content-ID.
                disposition = OutgoingAttachmentDisposition::Attachment;
                content_id = None;
            }

            attachments.push(OutgoingAttachment {
                filename: attachment.filename.clone(),
                content_type: if attachment.content_type.trim().is_empty() {
                    "application/octet-stream".to_string()
                } else {
                    attachment.content_type.clone()
                },
                data_base64,
                disposition,
                content_id,
            });
        }

        let has_any_body =
            !content.html_body.trim().is_empty() || !content.plain_body.trim().is_empty();
        let has_any_attachment = !attachments.is_empty();
        if has_any_body || has_any_attachment {
            let format = if !content.html_body.trim().is_empty() {
                OutgoingMailFormat::Html
            } else {
                OutgoingMailFormat::Plain
            };
            return PreparedForwardContent {
                subject: apply_subject_prefix(subject_prefix, &content.subject),
                format,
                html_body: content.html_body,
                plain_body: content.plain_body,
                attachments,
            };
        }
    }

    // Fallback: send the original raw message as an .eml attachment.
    PreparedForwardContent {
        subject: apply_subject_prefix(subject_prefix, ""),
        format: OutgoingMailFormat::Plain,
        html_body: String::new(),
        plain_body: "Forwarded message attached.".to_string(),
        attachments: vec![OutgoingAttachment {
            filename: "forwarded.eml".to_string(),
            content_type: "message/rfc822".to_string(),
            data_base64: BASE64_STANDARD.encode(raw),
            disposition: OutgoingAttachmentDisposition::Attachment,
            content_id: None,
        }],
    }
}
