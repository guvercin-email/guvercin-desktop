//! Email authentication results and phishing signals read from message headers.
//!
//! Nothing here verifies SPF, DKIM or DMARC: it reports what the receiving
//! server recorded in `Authentication-Results` (RFC 8601). Senders can put that
//! header in a message themselves, so only the topmost one, which the receiving
//! server prepends, is read. A server that records none leaves a forged header
//! on top, so a `pass` is a hint and never proof.
//!
//! S/MIME status comes from the message structure (see [`crate::smime`]). It
//! reports signature verification and the result of checking the certificate chain.

use mailparse::{MailAddr, MailHeader, MailHeaderMap, ParsedMail, SingleInfo};
use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Verdict {
    Pass,
    Fail,
    SoftFail,
    None,
    /// neutral, policy, temperror, permerror and anything unrecognised
    Other,
}

/// `Option::None` means the server said nothing about that method, which is not
/// the same as it reporting `none`.
#[derive(Debug, Default, PartialEq, Eq, Serialize)]
pub struct AuthResults {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spf: Option<Verdict>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dkim: Option<Verdict>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dmarc: Option<Verdict>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PhishingSignal {
    /// Replies would go to a different organisation than the sender's.
    ReplyToMismatch {
        from_domain: String,
        reply_to_domain: String,
    },
    /// The display name shows an address, domain or brand the sender is not.
    DisplayNameSpoof {
        claimed: String,
        actual_domain: String,
    },
}

#[derive(Debug, Serialize)]
pub struct MailAuthReport {
    #[serde(flatten)]
    pub auth: AuthResults,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub signals: Vec<PhishingSignal>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub smime: Option<crate::smime::SmimeStatus>,
}

pub use analyze_message_auth as analyze;

pub fn analyze_message_auth(headers: &[MailHeader]) -> MailAuthReport {
    MailAuthReport {
        auth: headers
            .get_first_value("Authentication-Results")
            .map(|value| parse_authentication_results(&value))
            .unwrap_or_default(),
        signals: phishing_signals(headers),
        smime: None,
    }
}

/// [`analyze_message_auth`] plus the S/MIME layer, for a fully parsed message.
pub fn analyze_parsed_message(parsed: &ParsedMail) -> MailAuthReport {
    let mut report = analyze_message_auth(&parsed.headers);
    let senders = addresses(&parsed.headers, "From");
    let from = match senders.as_slice() {
        [sender] if parsed.headers.get_all_headers("From").len() == 1 => Some(sender.addr.as_str()),
        _ => None,
    };
    report.smime = crate::smime::detect(parsed, from);
    report
}

/// Parse the value of one `Authentication-Results` header.
pub fn parse_authentication_results(value: &str) -> AuthResults {
    let mut results = AuthResults::default();
    let mut spf_is_mailfrom = false;
    let value = strip_comments(value).to_ascii_lowercase();
    for part in value.split(';') {
        // RFC 8601 allows spaces around "=".
        let mut words = part.split_whitespace();
        let Some(mut first) = words.next().map(str::to_string) else {
            continue;
        };
        if !first.contains('=') || first.ends_with('=') {
            for word in words.by_ref() {
                first.push_str(word);
                if !first.ends_with('=') {
                    break;
                }
            }
        }
        let Some((method, result)) = first.split_once('=') else {
            continue;
        };
        let verdict = match result {
            "pass" => Verdict::Pass,
            "fail" | "hardfail" => Verdict::Fail,
            "softfail" => Verdict::SoftFail,
            "none" => Verdict::None,
            _ => Verdict::Other,
        };
        match method.split('/').next().unwrap_or_default() {
            "spf" => {
                // A HELO check may be listed too; the envelope sender's counts.
                let mailfrom = part
                    .split_ascii_whitespace()
                    .any(|word| word.split('=').next() == Some("smtp.mailfrom"));
                if results.spf.is_none() || (mailfrom && !spf_is_mailfrom) {
                    results.spf = Some(verdict);
                    spf_is_mailfrom = mailfrom;
                }
            }
            // A message may carry several signatures; one good one is enough.
            "dkim" if results.dkim.is_none() || verdict == Verdict::Pass => {
                results.dkim = Some(verdict);
            }
            "dmarc" if results.dmarc.is_none() => results.dmarc = Some(verdict),
            _ => {}
        }
    }
    results
}

/// Remove `(comments)`, which may nest, and quoted strings, so that neither a
/// free-text reason nor its semicolons can pose as a result.
fn strip_comments(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let (mut depth, mut quoted, mut escaped) = (0usize, false, false);
    for c in value.chars() {
        if escaped {
            escaped = false;
        } else if c == '\\' && (quoted || depth > 0) {
            escaped = true;
        } else if quoted {
            quoted = c != '"';
        } else if c == '(' {
            depth += 1;
        } else if c == ')' && depth > 0 {
            depth -= 1;
            out.push(' ');
        } else if depth == 0 {
            if c == '"' {
                quoted = true;
            } else {
                out.push(c);
            }
        }
    }
    out
}

fn addresses(headers: &[MailHeader], name: &str) -> Vec<SingleInfo> {
    let Some(header) = headers.get_first_header(name) else {
        return Vec::new();
    };
    let Ok(list) = mailparse::addrparse_header(header) else {
        return Vec::new();
    };
    list.iter()
        .flat_map(|address| match address {
            MailAddr::Single(single) => vec![single.clone()],
            MailAddr::Group(group) => group.addrs.clone(),
        })
        .collect()
}

fn domain_of(address: &str) -> Option<String> {
    let (_, domain) = address.rsplit_once('@')?;
    let domain = domain.trim_end_matches('.').to_lowercase();
    (!domain.is_empty()).then_some(domain)
}

/// The part of a domain an organisation registers. This approximates the public
/// suffix list well enough to treat `mail.example.com.tr` as `example.com.tr`.
fn organisation(domain: &str) -> String {
    const SECOND_LEVEL: [&str; 9] = ["ac", "co", "com", "edu", "gen", "gov", "k12", "net", "org"];
    let labels: Vec<&str> = domain.split('.').collect();
    let count = match labels.as_slice() {
        [.., second, top] if top.len() == 2 && SECOND_LEVEL.contains(second) => 3,
        _ => 2,
    };
    labels[labels.len().saturating_sub(count)..].join(".")
}

fn phishing_signals(headers: &[MailHeader]) -> Vec<PhishingSignal> {
    let mut signals = Vec::new();
    let Some(from) = addresses(headers, "From").into_iter().next() else {
        return signals;
    };
    let Some(from_domain) = domain_of(&from.addr) else {
        return signals;
    };
    let sender = organisation(&from_domain);

    let replies: Vec<String> = addresses(headers, "Reply-To")
        .iter()
        .filter_map(|address| domain_of(&address.addr))
        .collect();
    if let Some(reply_to_domain) = replies.iter().find(|domain| organisation(domain) != sender) {
        signals.push(PhishingSignal::ReplyToMismatch {
            from_domain: from_domain.clone(),
            reply_to_domain: reply_to_domain.clone(),
        });
    }

    if let Some(claimed) = from
        .display_name
        .as_deref()
        .and_then(|name| spoofed_claim(name, &sender))
    {
        signals.push(PhishingSignal::DisplayNameSpoof {
            claimed,
            actual_domain: from_domain,
        });
    }
    signals
}

/// Frequently impersonated names and the domains they send from. Deliberately
/// short and limited to names that are unlikely to be a person's.
const BRANDS: [(&str, &[&str]); 5] = [
    (
        "amazon",
        &["amazon.com", "amazon.com.tr", "amazon.co.uk", "amazon.de"],
    ),
    ("google", &["google.com", "googlegroups.com", "youtube.com"]),
    (
        "microsoft",
        &["microsoft.com", "microsoftonline.com", "office.com"],
    ),
    ("netflix", &["netflix.com"]),
    (
        "paypal",
        &["paypal.com", "paypal.com.tr", "paypal.co.uk", "paypal.de"],
    ),
];

/// Endings that make a bare word in a display name read as a web domain, as
/// opposed to "Node.js" or "J.Smith".
const DOMAIN_ENDINGS: [&str; 16] = [
    "ai", "app", "biz", "co", "com", "de", "dev", "edu", "gov", "info", "io", "net", "org", "ru",
    "tr", "uk",
];

fn spoofed_claim(display_name: &str, sender: &str) -> Option<String> {
    // Invisible characters are used to split words that filters look for.
    let name: String = display_name
        .chars()
        .filter(|c| !matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{feff}'))
        .collect::<String>()
        .to_lowercase();

    let is_separator = |c: char| !(c.is_alphanumeric() || matches!(c, '.' | '-' | '_' | '+' | '@'));
    for token in name.split(is_separator) {
        let token = token.trim_matches(['.', '-']);
        let (domain, is_address) = match token.rsplit_once('@') {
            Some((_, domain)) => (domain, true),
            None => (token, false),
        };
        let Some((_, ending)) = domain.rsplit_once('.') else {
            continue;
        };
        if (is_address || DOMAIN_ENDINGS.contains(&ending)) && organisation(domain) != sender {
            return Some(token.to_string());
        }
    }

    name.split(|c: char| !c.is_alphanumeric()).find_map(|word| {
        let (brand, domains) = BRANDS.iter().find(|(brand, _)| *brand == word)?;
        (!domains.contains(&sender)).then(|| brand.to_string())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn report(raw: &str) -> MailAuthReport {
        let (headers, _) = mailparse::parse_headers(raw.as_bytes()).unwrap();
        analyze(&headers)
    }

    fn results(value: &str) -> (Option<Verdict>, Option<Verdict>, Option<Verdict>) {
        let results = parse_authentication_results(value);
        (results.spf, results.dkim, results.dmarc)
    }

    #[test]
    fn reads_every_verdict() {
        for (word, verdict) in [
            ("pass", Verdict::Pass),
            ("fail", Verdict::Fail),
            ("softfail", Verdict::SoftFail),
            ("none", Verdict::None),
            ("temperror", Verdict::Other),
            ("PASS", Verdict::Pass),
        ] {
            let value = format!("mx.test; spf={word}; dkim={word}; dmarc={word}");
            let all = Some(verdict);
            assert_eq!(results(&value), (all, all, all), "{word}");
        }
    }

    #[test]
    fn reads_a_folded_header_with_comments_and_properties() {
        let report = report(
            "Authentication-Results: mx.google.com;\r\n       dkim=pass header.i=@a.com header.s=s1;\r\n       spf=softfail (domain of x@a.com does not designate; dmarc=pass) smtp.mailfrom=x@a.com;\r\n       dmarc=fail (p=REJECT (nested) dis=NONE) header.from=a.com\r\nFrom: x@a.com\r\n\r\n",
        );
        assert_eq!(
            report.auth,
            AuthResults {
                spf: Some(Verdict::SoftFail),
                dkim: Some(Verdict::Pass),
                dmarc: Some(Verdict::Fail),
            }
        );
    }

    #[test]
    fn handles_missing_methods_spacing_and_quoted_reasons() {
        assert_eq!(results("mx.test; none"), (None, None, None));
        assert_eq!(
            results("mx.test 1; spf = pass; dkim/1=fail reason=\"bad; dmarc=pass\""),
            (Some(Verdict::Pass), Some(Verdict::Fail), None)
        );
    }

    #[test]
    fn prefers_any_passing_signature_and_the_envelope_spf_check() {
        assert_eq!(
            results("mx; spf=none smtp.helo=h; spf=fail smtp.mailfrom=a@b; dkim=fail; dkim=pass"),
            (Some(Verdict::Fail), Some(Verdict::Pass), None)
        );
    }

    #[test]
    fn spf_prefers_the_actual_envelope_sender_property() {
        assert_eq!(
            results("mx; spf=none smtp.helo=h; spf=fail smtp.mailfrom_extra=x; spf=pass smtp.mailfrom = a@b").0,
            Some(Verdict::Pass),
        );
    }

    #[test]
    fn only_the_topmost_results_header_is_trusted() {
        let report = report(
            "Authentication-Results: mx.mine; dmarc=fail\r\nAuthentication-Results: forged; dmarc=pass; spf=pass\r\n\r\n",
        );
        assert_eq!(report.auth.dmarc, Some(Verdict::Fail));
        assert_eq!(report.auth.spf, None);
    }

    #[test]
    fn flags_a_reply_address_in_another_organisation() {
        let report = report("From: a@bank.com.tr\r\nReply-To: a@evil.com.tr\r\n\r\n");
        assert_eq!(
            report.signals,
            [PhishingSignal::ReplyToMismatch {
                from_domain: "bank.com.tr".into(),
                reply_to_domain: "evil.com.tr".into(),
            }]
        );
    }

    #[test]
    fn flags_display_names_that_claim_someone_else() {
        for (from, claimed) in [
            ("PayPal <evil@bad.com>", "paypal"),
            (
                "\"service@paypal.com\" <evil@bad.com>",
                "service@paypal.com",
            ),
            (
                "\"Support (www.mybank.com.tr)\" <x@bad.com>",
                "www.mybank.com.tr",
            ),
            (
                "=?utf-8?q?Pay=E2=80=8BPal_Security?= <x@paypal.com.bad.net>",
                "paypal",
            ),
        ] {
            let signals = report(&format!("From: {from}\r\n\r\n")).signals;
            assert!(
                matches!(&signals[..], [PhishingSignal::DisplayNameSpoof { claimed: c, .. }] if c == claimed),
                "{from}: {signals:?}"
            );
        }
    }

    #[test]
    fn the_report_carries_the_smime_signer_for_the_reading_pane() {
        let raw = include_bytes!("testdata/smime/detached.eml");
        let report = analyze_parsed_message(&mailparse::parse_mail(raw).unwrap());
        let json = serde_json::to_value(&report).unwrap();
        assert_eq!(json["smime"]["kind"], "signed");
        assert_eq!(json["smime"]["matches_sender"], true);
        assert_eq!(json["smime"]["signer"]["common_name"], "Alice Example");
        assert_eq!(json["smime"]["signer"]["issuer"], "Example Test CA");
        assert!(json.get("signals").is_none());

        let plain = mailparse::parse_mail(b"From: a@example.test\r\n\r\nhi").unwrap();
        assert!(serde_json::to_value(analyze_parsed_message(&plain))
            .unwrap()
            .get("smime")
            .is_none());
    }

    #[test]
    fn signer_attribution_requires_an_unambiguous_from_header() {
        let fixture = include_str!("testdata/smime/detached.eml");
        let message = format!("From: Second Sender <second@example.test>\n{fixture}");
        let parsed = mailparse::parse_mail(message.as_bytes()).unwrap();
        let smime = analyze_parsed_message(&parsed).smime.unwrap();
        assert_eq!(smime.signature_verified, Some(true));
        assert_eq!(smime.matches_sender, None);
    }

    #[test]
    fn leaves_ordinary_mail_alone() {
        for raw in [
            "From: PayPal <service@mail.paypal.com>\r\nReply-To: help@paypal.com\r\n",
            "From: \"ali@example.com\" <ali@example.com>\r\n",
            "From: example.com team <noreply@news.example.com>\r\n",
            "From: J.Smith and Node.js fans <x@a.com>\r\n",
            "From: Ayse Yilmaz <ayse@a.com>\r\nReply-To: list@lists.a.com\r\n",
            "Subject: no sender\r\n",
        ] {
            assert!(report(&format!("{raw}\r\n")).signals.is_empty(), "{raw}");
        }
    }
}
