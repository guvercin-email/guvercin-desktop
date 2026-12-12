//! Header values built from message data, which can hold anything: quotes,
//! semicolons, non-ASCII names or stray line breaks.

use axum::http::HeaderValue;

/// `Content-Disposition` for a download, with an ASCII `filename` for old
/// clients and the exact name in `filename*` (RFC 6266, RFC 8187).
pub fn attachment_disposition(filename: &str) -> String {
    let name = filename.trim();
    let name = if name.is_empty() { "attachment" } else { name };
    let fallback: String = name
        .chars()
        .map(|c| match c {
            '"' | '\\' => '_',
            c if c.is_ascii_graphic() || c == ' ' => c,
            _ => '_',
        })
        .collect();
    format!(
        "attachment; filename=\"{fallback}\"; filename*=UTF-8''{}",
        encode_ext_value(name)
    )
}

/// Percent-encodes everything outside RFC 8187's attr-char set.
fn encode_ext_value(input: &str) -> String {
    input
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'!'
            | b'#'
            | b'$'
            | b'&'
            | b'+'
            | b'-'
            | b'.'
            | b'^'
            | b'_'
            | b'`'
            | b'|'
            | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// The attachment's declared type when it is a usable header value, else
/// `application/octet-stream`.
pub fn safe_content_type(content_type: &str) -> String {
    let trimmed = content_type.trim();
    if trimmed.contains('/') && HeaderValue::from_str(trimmed).is_ok() {
        trimmed.to_string()
    } else {
        "application/octet-stream".to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disposition_keeps_ascii_names_readable() {
        assert_eq!(
            attachment_disposition("report.pdf"),
            "attachment; filename=\"report.pdf\"; filename*=UTF-8''report.pdf"
        );
    }

    #[test]
    fn disposition_encodes_unicode_and_separators() {
        let value = attachment_disposition("Fatura; Şubat \"son\".pdf");
        assert!(value.starts_with("attachment; filename=\"Fatura; _ubat _son_.pdf\";"));
        assert!(value.ends_with("filename*=UTF-8''Fatura%3B%20%C5%9Eubat%20%22son%22.pdf"));
        assert!(HeaderValue::from_str(&value).is_ok());
    }

    #[test]
    fn disposition_survives_line_breaks_and_empty_names() {
        assert!(HeaderValue::from_str(&attachment_disposition("a\r\nSet-Cookie: x")).is_ok());
        assert!(attachment_disposition("  ").contains("filename=\"attachment\""));
    }

    #[test]
    fn content_type_falls_back_when_unusable() {
        assert_eq!(safe_content_type("image/png"), "image/png");
        assert_eq!(
            safe_content_type("text/plain\r\nX: y"),
            "application/octet-stream"
        );
        assert_eq!(safe_content_type("garbage"), "application/octet-stream");
    }
}
