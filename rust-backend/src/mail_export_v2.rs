//! In-memory guvercin archive export. Callers supply decoded, unfolded fields,
//! plain text and optional attachment bytes. No HTML rendering, remote fetches,
//! account identifiers or implicit filesystem writes. The privacy boundary is
//! message metadata. User-authored text and opaque files may contain secrets.
//! JSON v1 hashes compact serde_json records in declaration order. The manifest
//! detects corruption; it is unsigned and cannot authenticate the sender.

use crate::mbox::{write_mbox, MboxFormat, MAX_MBOX_MESSAGE_BYTES};
use base64::{engine::general_purpose::STANDARD, Engine};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Address fields use comma-separated ASCII addr-specs. Supply decoded subject
/// text. Rejected inputs never appear in error messages.
pub struct Message {
    pub sent: DateTime<Utc>,
    pub headers: Vec<(String, String)>,
    pub text: String,
    pub attachments: Vec<Attachment>,
}

pub struct Attachment {
    pub filename: String,
    pub data: Vec<u8>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ExportError {
    InvalidHeader,
    MissingSender,
    InvalidFilename,
    ArchiveLimit,
    Serialization,
}

type Result<T> = std::result::Result<T, ExportError>;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct File {
    filename: String,
    base64: String,
}

// Never serialize the input header collection, even for the integrity digest.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    sent: i64,
    from: String,
    to: String,
    cc: String,
    subject: String,
    message_id: String,
    in_reply_to: String,
    references: String,
    text: String,
    attachments: Vec<File>,
}

fn unsafe_char(c: char) -> bool {
    c.is_control()
        || matches!(c, '\u{061c}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{feff}')
}

fn valid_address(value: &str) -> bool {
    let Some((local, domain)) = value.split_once('@') else {
        return false;
    };
    value.len() <= 254
        && !local.is_empty()
        && local.len() <= 64
        && local.split('.').all(|atom| {
            !atom.is_empty()
                && atom
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-/=?^_`{|}~".contains(&b))
        })
        && domain.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

fn valid_id(value: &str) -> bool {
    value
        .strip_prefix('<')
        .and_then(|s| s.strip_suffix('>'))
        .is_some_and(valid_address)
}

fn public_fields(message: &Message) -> Result<Record> {
    use chrono::Datelike;
    if !(1900..=9999).contains(&message.sent.year()) {
        return Err(ExportError::InvalidHeader);
    }
    let mut r = Record {
        sent: message.sent.timestamp(),
        from: String::new(),
        to: String::new(),
        cc: String::new(),
        subject: String::new(),
        message_id: String::new(),
        in_reply_to: String::new(),
        references: String::new(),
        text: message.text.replace("\r\n", "\n").replace('\r', "\n"),
        attachments: Vec::new(),
    };
    let mut seen = std::collections::HashSet::new();
    for (name, value) in &message.headers {
        let key = name.to_ascii_lowercase();
        let field = match key.as_str() {
            "from" => &mut r.from,
            "to" => &mut r.to,
            "cc" => &mut r.cc,
            "subject" => &mut r.subject,
            "message-id" => &mut r.message_id,
            "in-reply-to" => &mut r.in_reply_to,
            "references" => &mut r.references,
            _ => continue,
        };
        if value.chars().any(unsafe_char) || !seen.insert(key.clone()) {
            return Err(ExportError::InvalidHeader);
        }
        let value = value.trim();
        *field = match key.as_str() {
            "subject" => value.to_owned(),
            "from" if valid_address(value) => value.to_owned(),
            "to" | "cc" if value.split(',').all(|a| valid_address(a.trim())) => value
                .split(',')
                .map(str::trim)
                .collect::<Vec<_>>()
                .join(", "),
            "message-id" if valid_id(value) => value.to_owned(),
            "references" | "in-reply-to"
                if !value.is_empty() && value.split_ascii_whitespace().all(valid_id) =>
            {
                value.split_ascii_whitespace().collect::<Vec<_>>().join(" ")
            }
            _ => return Err(ExportError::InvalidHeader),
        };
    }
    if r.from.is_empty() {
        return Err(ExportError::MissingSender);
    }
    for file in &message.attachments {
        let name = &file.filename;
        if name.trim().is_empty()
            || name.len() > 255
            || matches!(name.as_str(), "." | "..")
            || name.contains(['/', '\\'])
            || name.chars().any(unsafe_char)
        {
            return Err(ExportError::InvalidFilename);
        }
    }
    Ok(r)
}

fn record(message: &Message) -> Result<Record> {
    let mut r = public_fields(message)?;
    for file in &message.attachments {
        r.attachments.push(File {
            filename: file.filename.clone(),
            base64: STANDARD.encode(&file.data),
        });
    }
    Ok(r)
}

fn chronological(messages: &[Message]) -> Vec<&Message> {
    let mut ordered: Vec<_> = messages.iter().collect();
    ordered.sort_by_key(|m| m.sent);
    ordered
}

// RFC 2047 encoded words can be folded between words without inserting
// whitespace into a long subject. Never split a UTF-8 code point.
fn subject(mut s: &str) -> String {
    if s.is_ascii() && s.len() <= 69 && !s.contains("=?") {
        return s.to_owned();
    }
    let mut words = Vec::new();
    while !s.is_empty() {
        let mut end = s.len().min(42);
        while !s.is_char_boundary(end) {
            end -= 1;
        }
        words.push(format!(
            "=?UTF-8?B?{}?=",
            STANDARD.encode(&s.as_bytes()[..end])
        ));
        s = &s[end..];
    }
    words.join(" ")
}

fn header(out: &mut String, name: &str, value: &str) {
    if value.is_empty() {
        return;
    }
    out.push_str(name);
    out.push(':');
    let mut col = name.len() + 1;
    for word in value.split(' ') {
        if col + 1 + word.len() > 78 {
            out.push_str("\r\n");
            col = 0;
        }
        out.push(' ');
        out.push_str(word);
        col += 1 + word.len();
    }
    out.push_str("\r\n");
}

fn encoded(out: &mut String, data: &str) {
    out.push_str("Content-Transfer-Encoding: base64\r\n\r\n");
    for line in data.as_bytes().chunks(76) {
        out.push_str(std::str::from_utf8(line).expect("ASCII base64"));
        out.push_str("\r\n");
    }
}

fn plain(out: &mut String, text: &str) {
    out.push_str("Content-Type: text/plain; charset=UTF-8\r\n");
    let canonical = text.replace('\n', "\r\n");
    if text.bytes().all(|b| matches!(b, b'\n' | b'\t' | 32..=126))
        && text.split('\n').all(|line| line.len() <= 998)
    {
        out.push_str("Content-Transfer-Encoding: 7bit\r\n\r\n");
        out.push_str(&canonical);
        if !canonical.is_empty() && !canonical.ends_with("\r\n") {
            out.push_str("\r\n");
        }
    } else {
        encoded(out, &STANDARD.encode(canonical));
    }
}

/// Return a complete RFC 5322 message, including MIME attachments.
pub fn export_eml(message: &Message) -> Result<String> {
    let r = record(message)?;
    let mut out = String::new();
    header(
        &mut out,
        "Date",
        &message
            .sent
            .format("%a, %d %b %Y %H:%M:%S +0000")
            .to_string(),
    );
    header(&mut out, "From", &r.from);
    header(&mut out, "To", &r.to);
    header(&mut out, "Cc", &r.cc);
    header(&mut out, "Subject", &subject(&r.subject));
    header(&mut out, "Message-ID", &r.message_id);
    header(&mut out, "In-Reply-To", &r.in_reply_to);
    header(&mut out, "References", &r.references);
    out.push_str("MIME-Version: 1.0\r\n");
    if r.attachments.is_empty() {
        plain(&mut out, &r.text);
    } else {
        // Base64 cannot collide with a delimiter. Check the plain part too.
        let mut boundary = "guvercin-v1".to_owned();
        let prefixes: std::collections::HashSet<_> = r
            .text
            .lines()
            .filter_map(|line| line.strip_prefix("--guvercin-v1-"))
            .map(|suffix| {
                suffix
                    .split(|c: char| !c.is_ascii_digit())
                    .next()
                    .unwrap_or_default()
            })
            .collect();
        if r.text.lines().any(|line| line.starts_with("--guvercin-v1")) {
            for n in 0usize.. {
                if !prefixes.contains(n.to_string().as_str()) {
                    boundary = format!("guvercin-v1-{n}-");
                    break;
                }
            }
        }
        out.push_str(&format!(
            "Content-Type: multipart/mixed; boundary=\"{boundary}\"\r\n\r\n--{boundary}\r\n"
        ));
        plain(&mut out, &r.text);
        for file in r.attachments {
            out.push_str(&format!("\r\n--{boundary}\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment"));
            // RFC 2231 continuations never split a percent escape.
            for (i, chunk) in file.filename.as_bytes().chunks(18).enumerate() {
                out.push_str(";\r\n filename");
                if file.filename.len() > 18 {
                    out.push_str(&format!("*{i}"));
                }
                out.push_str("*=");
                if i == 0 {
                    out.push_str("UTF-8''");
                }
                for b in chunk {
                    out.push_str(&format!("%{b:02X}"));
                }
            }
            out.push_str("\r\n");
            encoded(&mut out, &file.base64);
        }
        out.push_str(&format!("\r\n--{boundary}--\r\n"));
    }
    Ok(out)
}

/// One .eml per message. Equal timestamps retain caller order.
pub fn export_thread_eml(messages: &[Message]) -> Result<Vec<String>> {
    chronological(messages)
        .into_iter()
        .map(export_eml)
        .collect()
}

pub fn export_mboxrd(messages: &[Message]) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    for message in chronological(messages) {
        let eml = export_eml(message)?;
        if eml.len() > MAX_MBOX_MESSAGE_BYTES {
            return Err(ExportError::ArchiveLimit);
        }
        write_mbox(&mut out, [eml.as_bytes()], MboxFormat::MboxRd)
            .map_err(|_| ExportError::ArchiveLimit)?;
    }
    Ok(out)
}

// Escape punctuation in inline metadata. Indented code blocks keep untrusted
// body lines literal, including raw HTML, links and arbitrary fence lengths.
fn inline(value: &str) -> String {
    let mut out = String::new();
    for c in value.chars() {
        if c.is_ascii_punctuation() {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

pub fn export_markdown(messages: &[Message], inventory: bool) -> Result<String> {
    let mut out = String::from("# Conversation\n");
    for message in chronological(messages) {
        let r = public_fields(message)?;
        let title = if r.subject.is_empty() {
            "(no subject)"
        } else {
            &r.subject
        };
        out.push_str(&format!(
            "\n## {}\n\n**Sent** {}\n",
            inline(title),
            message.sent.to_rfc3339()
        ));
        for (label, value) in [("From", &r.from), ("To", &r.to), ("Cc", &r.cc)] {
            if !value.is_empty() {
                out.push_str(&format!("\n**{label}** {}\n", inline(value)));
            }
        }
        out.push('\n');
        for line in r.text.split('\n') {
            out.push_str("    ");
            out.extend(line.chars().filter(|&c| c == '\t' || !unsafe_char(c)));
            out.push('\n');
        }
        if inventory && !message.attachments.is_empty() {
            out.push_str("\n### Attachments\n\n");
            for file in &message.attachments {
                out.push_str(&format!(
                    "- {} ({} bytes)\n",
                    inline(&file.filename),
                    file.data.len()
                ));
            }
        }
    }
    Ok(out)
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Bundle {
    version: u8,
    messages: Vec<Record>,
    manifest: Manifest,
}

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Manifest {
    message_sha256: Vec<String>,
    thread_sha256: String,
}

fn digest(value: &impl Serialize) -> Result<String> {
    let bytes = serde_json::to_vec(value).map_err(|_| ExportError::Serialization)?;
    Ok(hex::encode(Sha256::digest(bytes)))
}

fn manifest(messages: &[Record]) -> Result<Manifest> {
    Ok(Manifest {
        message_sha256: messages.iter().map(digest).collect::<Result<_>>()?,
        thread_sha256: digest(&messages)?,
    })
}

pub fn export_json(messages: &[Message]) -> Result<Vec<u8>> {
    let messages = chronological(messages)
        .into_iter()
        .map(record)
        .collect::<Result<Vec<_>>>()?;
    let bundle = Bundle {
        version: 1,
        manifest: manifest(&messages)?,
        messages,
    };
    serde_json::to_vec(&bundle).map_err(|_| ExportError::Serialization)
}

/// Verify decoded record contents and order. JSON formatting is insignificant.
pub fn verify_json(bytes: &[u8]) -> bool {
    let Ok(bundle) = serde_json::from_slice::<Bundle>(bytes) else {
        return false;
    };
    bundle.version == 1 && manifest(&bundle.messages).is_ok_and(|m| m == bundle.manifest)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mbox::MboxReader;
    use mailparse::MailHeaderMap;

    fn mail(body: &str) -> Message {
        Message {
            sent: DateTime::from_timestamp(0, 0).unwrap(),
            headers: vec![
                ("From".into(), "a@example.org".into()),
                ("Subject".into(), "Hello".into()),
            ],
            text: body.into(),
            attachments: vec![],
        }
    }

    fn add(m: &mut Message, key: &str, value: &str) {
        m.headers.push((key.into(), value.into()));
    }

    fn attached(name: &str) -> Message {
        let mut m = mail("body");
        m.attachments.push(Attachment {
            filename: name.into(),
            data: vec![0, 255, 1],
        });
        m
    }

    fn read(bytes: &[u8]) -> Vec<Vec<u8>> {
        MboxReader::new(bytes, MboxFormat::MboxRd)
            .collect::<std::io::Result<_>>()
            .unwrap()
    }

    fn roundtrip(body: &str, expected: &str) {
        let m = mail(body);
        let eml = export_eml(&m).unwrap();
        let archive = export_mboxrd(&[m]).unwrap();
        assert!(std::str::from_utf8(&archive)
            .unwrap()
            .ends_with(&format!("\r\n\r\n{expected}\n")));
        assert_eq!(read(&archive), vec![eml.into_bytes()]);
    }

    #[test]
    fn bare_from() {
        roundtrip("From x", ">From x\r\n");
    }
    #[test]
    fn quoted_from() {
        roundtrip(">From x", ">>From x\r\n");
    }
    #[test]
    fn multiple_quotes() {
        roundtrip(">>>From x", ">>>>From x\r\n");
    }
    #[test]
    fn false_prefixes() {
        roundtrip(
            " From x\n>from x\nFrom\tA\nFrom",
            " From x\r\n>from x\r\nFrom\tA\r\nFrom\r\n",
        );
    }
    #[test]
    fn consecutive_lines() {
        roundtrip(
            "From a\r>From b\r\nFrom c\n",
            ">From a\r\n>>From b\r\n>From c\r\n",
        );
    }
    #[test]
    fn trailing_blanks() {
        roundtrip("From x\n\n\n", ">From x\r\n\r\n\r\n");
    }
    #[test]
    fn empty_body() {
        roundtrip("", "");
    }
    #[test]
    fn many_depths() {
        for depth in 0..128 {
            let body = format!("{}From ", ">".repeat(depth));
            roundtrip(&body, &format!(">{body}\r\n"));
        }
    }
    #[test]
    fn envelope_inside_body() {
        let messages = [
            mail("From a@b Thu Jan  1 00:00:00 1970"),
            mail(""),
            attached("data"),
        ];
        let expected: Vec<_> = export_thread_eml(&messages)
            .unwrap()
            .into_iter()
            .map(String::into_bytes)
            .collect();
        assert_eq!(read(&export_mboxrd(&messages).unwrap()), expected);
    }
    #[test]
    fn empty_archive() {
        assert!(export_mboxrd(&[]).unwrap().is_empty());
    }

    fn private_header(key: &str) {
        let mut m = mail("public");
        add(&mut m, key, "hidden@example.org\r\n secret");
        let messages = [m];
        assert_eq!(
            export_thread_eml(&messages).unwrap(),
            export_thread_eml(&[mail("public")]).unwrap()
        );
        assert_eq!(
            export_mboxrd(&messages).unwrap(),
            export_mboxrd(&[mail("public")]).unwrap()
        );
        assert_eq!(
            export_markdown(&messages, true).unwrap(),
            export_markdown(&[mail("public")], true).unwrap()
        );
        assert_eq!(
            export_json(&messages).unwrap(),
            export_json(&[mail("public")]).unwrap()
        );
    }
    #[test]
    fn blind_copy() {
        for name in ["Bcc", "bCC", "Bcc ", "Resent-Bcc", "X-Original-Bcc"] {
            private_header(name);
        }
    }
    #[test]
    fn auth_headers() {
        for name in [
            "Authentication-Results",
            "ARC-Authentication-Results",
            "DKIM-Signature",
            "Authorization",
            "X-guvercin-Auth",
            "Received-SPF",
        ] {
            private_header(name);
        }
    }
    #[test]
    fn delivery_metadata() {
        for name in [
            "Delivered-To",
            "Received",
            "Return-Path",
            "X-Envelope-To",
            "X-Unknown",
        ] {
            private_header(name);
        }
    }
    #[test]
    fn malicious_name() {
        private_header("To\r\nBcc");
    }
    #[test]
    fn body_is_content() {
        assert!(export_eml(&mail("Bcc: quoted"))
            .unwrap()
            .ends_with("\r\n\r\nBcc: quoted\r\n"));
    }

    fn rejected(m: Message) {
        let messages = [mail("safe"), m];
        assert!(export_thread_eml(&messages).is_err());
        assert!(export_mboxrd(&messages).is_err());
        assert!(export_markdown(&messages, false).is_err());
        assert!(export_json(&messages).is_err());
    }
    #[test]
    fn injected_subject() {
        for sep in ["\r", "\n", "\r\n", "\0", "\u{2028}", "\u{0085}"] {
            let mut m = mail("");
            m.headers[1].1 = format!("ok{sep}Bcc: hidden");
            rejected(m);
        }
    }
    #[test]
    fn injected_recipient() {
        let mut m = mail("");
        add(&mut m, "To", "a@b\r\n Bcc: c@d");
        rejected(m);
    }
    #[test]
    fn injected_filename() {
        rejected(attached("x\nBcc: a@b"));
    }
    #[test]
    fn invalid_paths() {
        for name in ["../x", "a\\b", "..", ""] {
            rejected(attached(name));
        }
    }
    #[test]
    fn duplicate_sender() {
        let mut m = mail("");
        add(&mut m, "FROM", "b@c");
        rejected(m);
    }
    #[test]
    fn missing_sender() {
        let mut m = mail("");
        m.headers.clear();
        rejected(m);
    }
    #[test]
    fn invalid_reference() {
        let mut m = mail("");
        add(&mut m, "References", "<a@b> Bcc:");
        rejected(m);
    }
    #[test]
    fn invalid_addresses() {
        for address in ["a..b@c", "a@-b", "a@b@c", "a@b,", "a@b; Bcc: c@d"] {
            let mut m = mail("");
            add(&mut m, "cc", address);
            rejected(m);
        }
    }
    #[test]
    fn canonical_crlf() {
        let eml = export_eml(&mail("x\ry\nz\r\nw")).unwrap();
        assert!(eml.ends_with("x\r\ny\r\nz\r\nw\r\n"));
        assert!(!eml.replace("\r\n", "").contains(['\r', '\n']));
        assert!(eml.starts_with("Date: Thu, 01 Jan 1970 00:00:00 +0000\r\n"));
    }
    #[test]
    fn folded_unicode_subject() {
        let mut m = mail("");
        m.headers[1].1 = "ş🕊 hello ".repeat(100).trim().to_owned();
        let eml = export_eml(&m).unwrap();
        assert!(eml.lines().all(|line| line.len() <= 78));
        let parsed = mailparse::parse_mail(eml.as_bytes()).unwrap();
        assert_eq!(
            parsed.headers.get_first_value("Subject").unwrap(),
            m.headers[1].1
        );
    }
    #[test]
    fn folded_recipients() {
        let mut m = mail("");
        let addresses = (0..50)
            .map(|n| format!("user{n}@example.org"))
            .collect::<Vec<_>>()
            .join(", ");
        add(&mut m, "TO", &addresses);
        let eml = export_eml(&m).unwrap();
        assert!(eml.lines().all(|line| line.len() <= 78));
        assert!(eml.replace("\r\n ", " ").contains(&addresses));
    }
    #[test]
    fn preserves_thread_headers() {
        let mut m = mail("");
        add(&mut m, "References", "<a@b> <b@c>");
        add(&mut m, "Message-ID", "<c@d>");
        add(&mut m, "In-Reply-To", "<b@c>");
        let eml = export_eml(&m).unwrap();
        assert!(
            eml.contains("Message-ID: <c@d>\r\nIn-Reply-To: <b@c>\r\nReferences: <a@b> <b@c>\r\n")
        );
    }
    #[test]
    fn binary_and_long_text() {
        for body in ["çığ\0".to_string(), "a".repeat(999)] {
            let eml = export_eml(&mail(&body)).unwrap();
            assert!(eml.lines().all(|line| line.len() <= 78));
            assert_eq!(
                mailparse::parse_mail(eml.as_bytes())
                    .unwrap()
                    .get_body_raw()
                    .unwrap(),
                body.as_bytes()
            );
        }
    }
    #[test]
    fn long_filename_continuations() {
        let eml = export_eml(&attached(&"a".repeat(255))).unwrap();
        assert!(eml.lines().all(|line| line.len() <= 78));
        assert!(eml.contains(" filename*0*=UTF-8''"));
        assert!(eml.contains(" filename*14*=%61%61%61\r\n"));
    }
    #[test]
    fn multipart_collision() {
        let mut m = attached("ç.txt");
        m.text = "--guvercin-v1\n--guvercin-v1-0--".into();
        let eml = export_eml(&m).unwrap();
        let p = mailparse::parse_mail(eml.as_bytes()).unwrap();
        assert_eq!(p.subparts.len(), 2);
        assert_eq!(p.subparts[1].get_body_raw().unwrap(), vec![0, 255, 1]);
        assert!(eml.contains("filename*=UTF-8''%C3%A7"));
    }
    #[test]
    fn markdown_literal_body() {
        let md = export_markdown(
            &[mail("<img src=x>\n~~~\n![x](url)\n# title\u{202e}")],
            false,
        )
        .unwrap();
        assert!(md.contains("\n    <img src=x>\n    ~~~\n    ![x](url)\n    # title\n"));
    }
    #[test]
    fn markdown_metadata() {
        let mut m = mail("");
        m.headers[1].1 = "<b>[link](x)".into();
        assert!(export_markdown(&[m], false)
            .unwrap()
            .contains(r"\<b\>\[link\]\(x\)"));
    }
    #[test]
    fn optional_inventory() {
        let messages = [attached("test.txt")];
        assert!(!export_markdown(&messages, false).unwrap().contains("test"));
        let md = export_markdown(&messages, true).unwrap();
        assert!(md.contains(r"test\.txt (3 bytes)"));
        assert!(!md.contains("AP8B"));
    }
    #[test]
    fn chronological_across_formats() {
        let mut late = mail("second");
        late.sent = DateTime::from_timestamp(42, 0).unwrap();
        let mut messages = [late, mail("first")];
        let md = export_markdown(&messages, false).unwrap();
        assert!(md.find("first").unwrap() < md.find("second").unwrap());
        assert!(export_thread_eml(&messages).unwrap()[0].ends_with("first\r\n"));
        assert!(read(&export_mboxrd(&messages).unwrap())[0].ends_with(b"first\r\n"));
        let bytes = export_json(&messages).unwrap();
        messages.reverse();
        assert_eq!(bytes, export_json(&messages).unwrap());
    }
    #[test]
    fn stable_ties() {
        let bytes = export_json(&[mail("z"), mail("a")]).unwrap();
        let b: Bundle = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(b.messages[0].text, "z");
    }
    #[test]
    fn empty_digest_known_vector() {
        let bytes = export_json(&[]).unwrap();
        assert!(verify_json(&bytes));
        let b: Bundle = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(
            b.manifest.thread_sha256,
            "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945"
        );
    }
    #[test]
    fn deterministic_bundle() {
        let messages = [mail("你好"), attached("file")];
        let bytes = export_json(&messages).unwrap();
        assert_eq!(bytes, export_json(&messages).unwrap());
        assert!(verify_json(&bytes));
    }
    fn tamper(change: impl FnOnce(&mut Bundle)) {
        let bytes = export_json(&[attached("file"), mail("second")]).unwrap();
        let mut b: Bundle = serde_json::from_slice(&bytes).unwrap();
        change(&mut b);
        assert!(!verify_json(&serde_json::to_vec(&b).unwrap()));
    }
    #[test]
    fn changed_text() {
        tamper(|b| b.messages[1].text.push('!'));
    }
    #[test]
    fn changed_file() {
        tamper(|b| b.messages[0].attachments[0].base64.clear());
    }
    #[test]
    fn changed_metadata() {
        tamper(|b| b.messages[0].sent += 1);
    }
    #[test]
    fn changed_order() {
        tamper(|b| {
            b.messages.reverse();
            b.manifest.message_sha256.reverse();
        });
    }
    #[test]
    fn deleted_message() {
        tamper(|b| {
            b.messages.pop();
            b.manifest.message_sha256.pop();
        });
    }
    #[test]
    fn changed_hash() {
        tamper(|b| b.manifest.message_sha256[0].clear());
    }
    #[test]
    fn unknown_version() {
        tamper(|b| b.version = 2);
    }
    #[test]
    fn malformed_bundle() {
        for invalid in ["", "null", "{}", "{"] {
            assert!(!verify_json(invalid.as_bytes()));
        }
    }
    #[test]
    fn unknown_private_field() {
        let json = String::from_utf8(export_json(&[mail("")]).unwrap()).unwrap();
        assert!(!verify_json(
            json.replace("\"from\":", "\"bcc\":\"hidden\",\"from\":")
                .as_bytes()
        ));
    }
}
