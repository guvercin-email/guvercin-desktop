//! Local inspection only. All trace and authentication fields are unverified
//! claims, including those prepended by an apparent receiving server.

use std::sync::{Arc, LazyLock};

use axum::{routing::post, Json, Router};
use mailparse::{MailAddr, MailHeader};
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::{error::AppError, mail_routes::MailAppState};

pub fn routes() -> Router<Arc<MailAppState>> {
    Router::new().route("/api/security/headers/analyze", post(analyze))
}

#[derive(Deserialize)]
struct Request {
    #[serde(alias = "rawHeaders")]
    raw_headers: String,
}

async fn analyze(Json(input): Json<Request>) -> Result<Json<Report>, AppError> {
    inspect(&input.raw_headers).map(Json)
}

#[derive(Default, Serialize)]
struct Report {
    hops: Vec<Hop>,
    authentication_results: Vec<AuthRecord>,
    arc_authentication_results: Vec<AuthRecord>,
    dkim_signing_domains: Vec<String>,
    from_domains: Vec<String>,
    reply_to_domains: Vec<String>,
    return_path_domains: Vec<String>,
    reply_to_mismatch: bool,
    return_path_mismatch: bool,
}

#[derive(Default, Serialize)]
struct Hop {
    from: Option<String>,
    by: Option<String>,
    protocol: Option<String>,
    tls: bool,
    unencrypted: bool,
    timestamp_unix: Option<i64>,
    latency_seconds: Option<i64>,
    clock_skew: bool,
}

#[derive(Serialize)]
struct AuthRecord {
    instance: Option<u32>,
    authserv_id: String,
    checks: Vec<Check>,
}

#[derive(Serialize)]
struct Check {
    method: String,
    result: String,
    signing_domain: Option<String>,
}

fn inspect(raw: &str) -> Result<Report, AppError> {
    let (headers, _) = mailparse::parse_headers(raw.as_bytes())
        .map_err(|_| AppError::BadRequest("Malformed message headers".into()))?;
    if headers.is_empty() {
        return Err(AppError::BadRequest("Missing message headers".into()));
    }
    let mut report = Report::default();
    for header in &headers {
        // Unfold without decoding encoded words into structured delimiters.
        let value = String::from_utf8_lossy(header.get_value_raw()).replace(['\r', '\n'], "");
        match header.get_key().to_ascii_lowercase().as_str() {
            "received" => report.hops.push(received(&value)),
            "authentication-results" => report.authentication_results.extend(auth(&value, false)),
            "arc-authentication-results" => {
                report.arc_authentication_results.extend(auth(&value, true))
            }
            "dkim-signature" => {
                for tag in value.split(';') {
                    if let Some((key, domain)) = tag.split_once('=') {
                        if key.trim() == "d" {
                            report.dkim_signing_domains.extend(normalize(domain));
                            break;
                        }
                    }
                }
            }
            "from" => collect_domains(header, &mut report.from_domains),
            "reply-to" => collect_domains(header, &mut report.reply_to_domains),
            "return-path" if value.trim() != "<>" => {
                collect_domains(header, &mut report.return_path_domains)
            }
            _ => {}
        }
    }
    // Trace fields are prepended. Sorting by date would hide clock skew.
    report.hops.reverse();
    let mut previous = None;
    for hop in &mut report.hops {
        if let (Some(start), Some(end)) = (previous, hop.timestamp_unix) {
            let delta: i64 = end - start;
            hop.clock_skew = delta < 0;
            hop.latency_seconds = Some(delta.max(0));
        }
        previous = hop.timestamp_unix;
    }
    // Compare exact domains. This is not an organizational-domain or DMARC test.
    let senders: std::collections::HashSet<_> = report.from_domains.iter().collect();
    let mismatch =
        |domains: &[String]| !senders.is_empty() && domains.iter().any(|d| !senders.contains(d));
    report.reply_to_mismatch = mismatch(&report.reply_to_domains);
    report.return_path_mismatch = mismatch(&report.return_path_domains);
    Ok(report)
}

fn normalize(domain: &str) -> Option<String> {
    let domain = domain.trim().trim_end_matches('.');
    (!domain.is_empty()).then(|| domain.to_ascii_lowercase())
}

fn collect_domains(header: &MailHeader<'_>, out: &mut Vec<String>) {
    let Ok(list) = mailparse::addrparse_header(header) else {
        return;
    };
    for address in list.iter() {
        let entries = match address {
            MailAddr::Single(single) => std::slice::from_ref(single),
            MailAddr::Group(group) => group.addrs.as_slice(),
        };
        for entry in entries {
            if let Some((_, domain)) = entry.addr.rsplit_once('@') {
                out.extend(normalize(domain));
            }
        }
    }
}

// Remove nested comments and protect quoted delimiters and apparent methods.
// Quoted property values remain a single token even with embedded whitespace.
fn tokens(value: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut word = String::new();
    let mut depth = 0usize;
    let mut quoted = false;
    let mut escaped = false;
    for c in value.chars() {
        if escaped {
            escaped = false;
            if quoted {
                word.push(c);
            }
        } else if (quoted || depth > 0) && c == '\\' {
            escaped = true;
        } else if quoted {
            word.push(c);
            quoted = c != '"';
        } else if depth > 0 {
            match c {
                '(' => depth += 1,
                ')' => depth -= 1,
                _ => {}
            }
        } else if c.is_ascii_whitespace() || matches!(c, '(' | ';' | '=') {
            if !word.is_empty() {
                words.push(std::mem::take(&mut word));
            }
            match c {
                '(' => depth = 1,
                ';' | '=' => words.push(c.to_string()),
                _ => {}
            }
        } else {
            quoted = c == '"';
            word.push(c);
        }
    }
    if !word.is_empty() {
        words.push(word);
    }
    words
}

fn received(value: &str) -> Hop {
    static TLS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\b(?:using\s+tls|version\s*=\s*tls|tlsv?\s*1(?:[._]\d)?|starttls)\b")
            .unwrap()
    });
    static NO_TLS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)\b(?:no|without|non)[- ]*(?:start)?tls\b").unwrap());
    let words = tokens(value);
    let mut parts = words.split(|s| s == ";");
    let trace = parts.next().unwrap_or_default();
    let field = |name: &str| {
        trace
            .windows(2)
            .find(|pair| pair[0].eq_ignore_ascii_case(name))
            .map(|pair| pair[1].clone())
    };
    let protocol = field("with").map(|s| s.to_ascii_uppercase());
    let tls = matches!(
        protocol.as_deref(),
        Some("SMTPS" | "ESMTPS" | "ESMTPSA" | "LMTPS" | "LMTPSA" | "HTTPS")
    ) || (TLS.is_match(value) && !NO_TLS.is_match(value));
    let unencrypted = !tls
        && matches!(
            protocol.as_deref(),
            Some("SMTP" | "ESMTP" | "ESMTPA" | "LMTP" | "LMTPA" | "HTTP")
        );
    let timestamp_unix = parts
        .next()
        .and_then(|date| chrono::DateTime::parse_from_rfc2822(&date.join(" ")).ok())
        .map(|dt| dt.timestamp());
    Hop {
        from: field("from"),
        by: field("by"),
        protocol,
        tls,
        unencrypted,
        timestamp_unix,
        ..Hop::default()
    }
}

fn auth(value: &str, arc: bool) -> Option<AuthRecord> {
    let words = tokens(&value.to_ascii_lowercase());
    let mut clauses = words.split(|s| s == ";");
    let instance = if arc {
        let [key, eq, number] = clauses.next()? else {
            return None;
        };
        if key != "i" || eq != "=" {
            return None;
        }
        Some(number.parse().ok()?)
    } else {
        None
    };
    let authserv_id = clauses.next()?.first()?.trim_matches('"').to_owned();
    let checks = clauses
        .filter_map(|clause| {
            let [name, eq, result, properties @ ..] = clause else {
                return None;
            };
            let method = name.split('/').next()?;
            if eq != "="
                || !matches!(method, "spf" | "dkim" | "dmarc" | "arc")
                || !result
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            {
                return None;
            }
            let mut signing_domain = None;
            if method == "dkim" {
                for prop in properties.chunks_exact(3) {
                    if prop[1] != "=" {
                        continue;
                    }
                    let val = prop[2].trim_matches('"');
                    match prop[0].as_str() {
                        "header.d" => {
                            signing_domain = normalize(val);
                            break;
                        }
                        "header.i" => {
                            signing_domain = val.rsplit_once('@').and_then(|(_, d)| normalize(d))
                        }
                        _ => {}
                    }
                }
            }
            Some(Check {
                method: method.to_owned(),
                result: result.clone(),
                signing_domain,
            })
        })
        .collect();
    Some(AuthRecord {
        instance,
        authserv_id,
        checks,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folded_trace_uses_prepend_order_and_offsets() {
        let report = inspect(concat!(
            "rEcEiVeD: from relay (by fake; (nested))\r\n",
            "\tby final with ESMTP; 15 Jun 2026 10:00:03 +0000\r\n",
            "Received: from first by relay with ESMTPSA;\r\n",
            " Mon, 15 Jun 2026 12:00:00 +0200 (local)\r\n",
            "\r\nReceived: from body by fake with SMTP\r\n",
        ))
        .unwrap();
        let [first, last] = report.hops.as_slice() else {
            panic!("expected two hops")
        };
        assert_eq!(first.from.as_deref(), Some("first"));
        assert_eq!(first.protocol.as_deref(), Some("ESMTPSA"));
        assert!(first.tls && !first.unencrypted);
        assert_eq!(first.latency_seconds, None);
        assert_eq!(last.by.as_deref(), Some("final"));
        assert_eq!(last.latency_seconds, Some(3));
        assert!(last.unencrypted && !last.clock_skew);
    }

    #[test]
    fn clock_skew_and_missing_times_do_not_invent_delays() {
        let r = inspect(concat!(
            "Received: by fourth; 15 Jun 2026 10:00:09 +0000\n",
            "Received: by third; invalid\n",
            "Received: by second; 15 Jun 2026 10:00:01 +0000\n",
            "Received: by first; 15 Jun 2026 10:00:05 +0000\n",
        ))
        .unwrap();
        assert!(r.hops[1].clock_skew);
        assert_eq!(r.hops[1].latency_seconds, Some(0));
        assert_eq!(r.hops[2].timestamp_unix, None);
        assert_eq!(r.hops[3].latency_seconds, None);
    }

    #[test]
    fn distinguishes_transport_evidence() {
        for trace in [
            "with esmtps",
            "with SMTP (using TLSv1.3)",
            "with ESMTP (version=TLS1_3)",
        ] {
            assert!(received(trace).tls);
            assert!(!received(trace).unencrypted);
        }
        assert!(received("with SMTP (without TLS)").unencrypted);
        let unknown = received("by localhost");
        assert!(!unknown.unencrypted && !unknown.tls);
    }

    #[test]
    fn preserves_auth_servers_multiple_signatures_and_arc_instances() {
        let r = inspect(concat!(
            "Authentication-Results: MX.example 1; SPF = softfail (x; (arc=fail));\n",
            " dkim/1=pass header.i=@sub.example header.d=EXAMPLE;\n",
            " dkim=fail header.i=user@other.example; dmarc=none; arc=pass\n",
            "Authentication-Results: older.example; none\n",
            "ARC-Authentication-Results: i = 2; relay; spf=pass\n",
            "ARC-Authentication-Results: i=1; origin; dkim=neutral header.d=origin\n",
            "DKIM-Signature: v=1;\n d=Example; b=abc==\n",
        ))
        .unwrap();
        assert_eq!(r.authentication_results.len(), 2);
        let primary = &r.authentication_results[0];
        assert_eq!(primary.authserv_id, "mx.example");
        assert_eq!(primary.checks.len(), 5);
        assert_eq!(primary.checks[0].result, "softfail");
        assert_eq!(primary.checks[1].signing_domain.as_deref(), Some("example"));
        assert_eq!(
            primary.checks[2].signing_domain.as_deref(),
            Some("other.example")
        );
        assert_eq!(primary.checks[3].method, "dmarc");
        assert_eq!(primary.checks[4].method, "arc");
        assert!(r.authentication_results[1].checks.is_empty());
        assert_eq!(r.arc_authentication_results[0].instance, Some(2));
        assert_eq!(r.arc_authentication_results[1].checks[0].result, "neutral");
        assert_eq!(r.dkim_signing_domains, ["example"]);
    }

    #[test]
    fn quoted_reasons_cannot_supply_checks_or_signers() {
        let record = auth(
            r#"mx; dkim=fail reason="x; spf=pass header.d=fake" header.d="real"; unknown=pass"#,
            false,
        )
        .unwrap();
        assert_eq!(record.checks.len(), 1);
        assert_eq!(record.checks[0].signing_domain.as_deref(), Some("real"));
        assert!(auth("i=invalid; mx; arc=fail", true).is_none());
    }

    #[test]
    fn compares_mailboxes_ignoring_display_names_and_case() {
        let r = inspect(concat!(
            "From: \"other@fake\" <alice@EXAMPLE.org>\n",
            "Reply-To: bob@example.org, eve@elsewhere.org\n",
            "Return-Path: <bounce@mail.example.org>\n"
        ))
        .unwrap();
        assert_eq!(r.from_domains, ["example.org"]);
        assert!(r.reply_to_mismatch && r.return_path_mismatch);
        let same =
            inspect("From: a@example.org\nReply-To: B@EXAMPLE.org\nReturn-Path: <>\n").unwrap();
        assert!(same.return_path_domains.is_empty());
        assert!(!same.reply_to_mismatch && !same.return_path_mismatch);
    }

    #[test]
    fn absent_fields_are_unknown_and_empty_input_is_rejected() {
        assert!(inspect("").is_err());
        let r = inspect("Reply-To: a@example.org\n").unwrap();
        assert!(!r.reply_to_mismatch);
        assert!(r.hops.is_empty() && r.authentication_results.is_empty());
    }
}
