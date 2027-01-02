//! Offline sender impersonation signals and a restricted BIMI logo input filter.
//! A clean report does not authenticate a sender. A valid logo still needs
//! independent brand verification and isolated rasterization.

use mailparse::MailAddr;
use serde::Serialize;
use std::collections::HashMap;
use thiserror::Error;
use url::quirks::{domain_to_ascii, domain_to_unicode};

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct SenderTrustReport {
    /// Missing for ambiguous, malformed or unsupported sender addresses.
    pub from_domain: Option<DomainEvidence>,
    pub reply_to_domain: Option<DomainEvidence>,
    /// A Reply-To was supplied but did not identify a single usable mailbox.
    pub reply_to_unresolved: bool,
    pub display_name_spoof: bool,
    pub reply_to_mismatch: bool,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct DomainEvidence {
    pub ascii: String,
    pub unicode: String,
    /// An xn-- label in the input is information only. Ordinary IDNs use it too.
    pub punycode: bool,
    pub mixed_script: bool,
    /// ASCII organization domain of a similar contact, if any.
    pub lookalike_of: Option<String>,
}

/// Analyze decoded header values without returning local parts or display names.
/// Compare actual IDNA names for identity. Visual similarity must never make
/// two different organizations count as the same reply destination.
pub fn analyze_sender_trust(
    from_display: &str,
    from_addr: &str,
    reply_to: Option<&str>,
    known_domains: &[String],
) -> SenderTrustReport {
    let from = mailbox(from_addr);
    let reply = reply_to.and_then(mailbox);
    let display_name_spoof = from.as_ref().is_some_and(|(local, domain)| {
        different_address_in_display(from_display, local, &domain.ascii)
    });
    let from_domain = from.map(|(_, domain)| domain.evidence(known_domains));
    let reply_to_domain = reply.map(|(_, domain)| domain.evidence(known_domains));
    let reply_to_mismatch = from_domain
        .as_ref()
        .zip(reply_to_domain.as_ref())
        .is_some_and(|(from, reply)| organization(&from.ascii) != organization(&reply.ascii));

    SenderTrustReport {
        from_domain,
        reply_to_unresolved: reply_to.is_some() && reply_to_domain.is_none(),
        reply_to_domain,
        display_name_spoof,
        reply_to_mismatch,
    }
}

fn mailbox(value: &str) -> Option<(String, Domain)> {
    if value.len() > 8192 || value.contains(['\r', '\n', '\0']) {
        return None;
    }
    let addresses = mailparse::addrparse(value.trim()).ok()?;
    let [MailAddr::Single(single)] = addresses.as_slice() else {
        return None;
    };
    let (local, host) = single.addr.split_once('@')?;
    if local.is_empty() || local.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    Some((local.to_lowercase(), Domain::parse(host)?))
}

struct Domain {
    ascii: String,
    punycode: bool,
}

impl Domain {
    fn parse(raw: &str) -> Option<Self> {
        // URL host parsing would otherwise percent-decode mailbox domains.
        if raw.len() > 1024 || raw.contains('%') || raw.chars().any(char::is_whitespace) {
            return None;
        }
        let mut ascii = domain_to_ascii(raw);
        if ascii.ends_with('.') {
            ascii.pop();
        }
        if ascii.len() > 253
            || !ascii.contains('.')
            || !ascii.split('.').all(|label| {
                (1..=63).contains(&label.len())
                    && !label.starts_with('-')
                    && !label.ends_with('-')
                    && label
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            })
        {
            return None;
        }
        let punycode = raw.split(['.', '。', '．', '｡']).any(|label| {
            label
                .get(..4)
                .is_some_and(|p| p.eq_ignore_ascii_case("xn--"))
        });
        Some(Self { ascii, punycode })
    }

    fn evidence(self, known_domains: &[String]) -> DomainEvidence {
        let unicode = domain_to_unicode(&self.ascii);
        DomainEvidence {
            mixed_script: unicode.split('.').any(mixed_script),
            lookalike_of: lookalike(organization(&self.ascii), known_domains),
            unicode,
            ascii: self.ascii,
            punycode: self.punycode,
        }
    }
}

// Match mail_auth's country-code heuristic and isolate common hosted tenants.
// This is an approximation of registrable domains without a bundled PSL.
fn organization(domain: &str) -> &str {
    let Some((prefix, top)) = domain.rsplit_once('.') else {
        return domain;
    };
    let Some((rest, second)) = prefix.rsplit_once('.') else {
        return domain;
    };
    let suffix = &domain[rest.len() + 1..];
    let shared = matches!(
        suffix,
        "github.io"
            | "gitlab.io"
            | "pages.dev"
            | "appspot.com"
            | "blogspot.com"
            | "wordpress.com"
            | "vercel.app"
            | "netlify.app"
            | "onmicrosoft.com"
    );
    if shared
        || (top.len() == 2
            && matches!(
                second,
                "ac" | "co"
                    | "com"
                    | "edu"
                    | "gen"
                    | "gov"
                    | "k12"
                    | "net"
                    | "org"
                    | "ne"
                    | "or"
                    | "go"
            ))
    {
        &domain[rest.rfind('.').map_or(0, |i| i + 1)..]
    } else {
        suffix
    }
}

fn different_address_in_display(display: &str, local: &str, domain: &str) -> bool {
    let clean: String = display
        .chars()
        .filter_map(|c| match c {
            '\u{ad}'
            | '\u{200b}'..='\u{200f}'
            | '\u{202a}'..='\u{202e}'
            | '\u{2060}'..='\u{206f}'
            | '\u{feff}' => None,
            '＠' => Some('@'),
            '。' | '．' | '｡' => Some('.'),
            _ => Some(c),
        })
        .collect();
    clean.match_indices('@').any(|(at, _)| {
        let user = clean[..at]
            .trim_end()
            .rsplit(|c: char| !c.is_alphanumeric() && !".!#$%&'*+-/=?^_`{|}~".contains(c))
            .next()
            .unwrap_or_default()
            .trim_matches('.');
        let host = clean[at + 1..]
            .trim_start()
            .split(|c: char| {
                !c.is_alphanumeric() && !matches!(c, '.' | '-' | '\u{0300}'..='\u{036f}')
            })
            .next()
            .unwrap_or_default();
        !user.is_empty()
            && Domain::parse(host)
                .is_some_and(|claimed| claimed.ascii != domain || user.to_lowercase() != local)
    })
}

// Check individual decoded labels, so a Cyrillic name with a Latin TLD or
// ordinary Japanese text with both kana and kanji does not trigger a warning.
fn mixed_script(label: &str) -> bool {
    let mut first = None;
    for c in label.chars().filter(|c| c.is_alphabetic()) {
        let script = match c as u32 {
            0x0041..=0x024f | 0x1e00..=0x1eff => "Latin",
            0x0370..=0x03ff | 0x1f00..=0x1fff => "Greek",
            0x0400..=0x052f | 0xa640..=0xa69f => "Cyrillic",
            0x0530..=0x058f => "Armenian",
            0x0590..=0x05ff => "Hebrew",
            0x0600..=0x06ff | 0x0750..=0x077f => "Arabic",
            0x0900..=0x097f => "Devanagari",
            0x0e00..=0x0e7f => "Thai",
            0x3040..=0x30ff | 0x3400..=0x9fff | 0xac00..=0xd7af => "CJK",
            _ => continue,
        };
        if first.is_some_and(|other| other != script) {
            return true;
        }
        first = Some(script);
    }
    false
}

// A targeted subset of visual confusables, not a full UTS #39 data table.
fn skeleton(unicode: &str) -> String {
    unicode
        .chars()
        .filter_map(|c| {
            Some(match c {
                'а' | 'α' => 'a',
                'в' | 'β' => 'b',
                'с' | 'ϲ' => 'c',
                'ԁ' => 'd',
                'е' | 'ε' | 'ё' => 'e',
                'һ' | 'н' => 'h',
                'і' | 'ι' | 'ı' | '1' | 'l' | 'ӏ' => 'i',
                'ј' => 'j',
                'κ' | 'к' => 'k',
                'м' | 'μ' => 'm',
                'о' | 'ο' | '0' => 'o',
                'р' | 'ρ' => 'p',
                'ѕ' | '5' => 's',
                'т' | 'τ' => 't',
                'υ' | 'ս' => 'u',
                'ν' | 'ѵ' => 'v',
                'ԝ' => 'w',
                'х' | 'χ' => 'x',
                'у' | 'γ' => 'y',
                'ᴢ' | 'ζ' => 'z',
                '\u{0300}'..='\u{036f}' => return None,
                _ => c,
            })
        })
        .collect::<String>()
        .replace("rn", "m")
        .replace("vv", "w")
}

fn lookalike(sender: &str, known_domains: &[String]) -> Option<String> {
    if known_domains.is_empty() {
        return None;
    }
    let unicode = domain_to_unicode(sender);
    let target = skeleton(&unicode);
    let mut best = None;
    let mut exact_skeleton = false;
    for known in known_domains {
        let Some(domain) = Domain::parse(known.trim()) else {
            continue;
        };
        let contact = organization(&domain.ascii);
        if contact == sender {
            return None;
        }
        if exact_skeleton {
            continue;
        }
        let contact_unicode = domain_to_unicode(contact);
        let candidate = skeleton(&contact_unicode);
        exact_skeleton = candidate == target;
        if exact_skeleton
            || (best.is_none()
                && (one_edit(&unicode, &contact_unicode) || one_edit(&target, &candidate)))
        {
            best = Some(contact.to_owned());
        }
    }
    best
}

/// After the first difference, only one insertion, deletion, substitution
/// or adjacent transposition is permitted. No edit-distance matrix needed.
fn one_edit(a: &str, b: &str) -> bool {
    let (mut a, mut b) = (a.chars(), b.chars());
    loop {
        match (a.next(), b.next()) {
            (Some(x), Some(y)) if x == y => continue,
            (Some(x), Some(y)) => {
                let (left, right) = (a.as_str(), b.as_str());
                return left == right
                    || left.strip_prefix(y) == Some(right)
                    || right.strip_prefix(x) == Some(left)
                    || (a.next() == Some(y) && b.next() == Some(x) && a.as_str() == b.as_str());
            }
            (None, None) => return false,
            _ => return a.as_str().is_empty() && b.as_str().is_empty(),
        }
    }
}

const MAX_SVG_BYTES: usize = 32 * 1024;
const MAX_DEPTH: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum BimiSvgError {
    #[error("BIMI SVG exceeds 32 KiB")]
    TooLarge,
    #[error("expected well-formed UTF-8 XML")]
    InvalidXml,
    #[error("expected an SVG Tiny PS 1.2 root and a nonempty title")]
    InvalidProfile,
    #[error("unsupported or unsafe SVG content")]
    UnsafeContent,
}

/// Accept a deliberately restricted static subset of SVG Tiny PS. This is a
/// security filter, not a general XML parser or a check of rendering quality.
/// No DTD, custom entities, CSS, arbitrary namespaces or external resources.
/// Only validated UTF-8 bytes should be passed on, without reinterpreting them
/// as HTML or inserting them into another document.
pub fn validate_bimi_svg_tiny_ps(svg: &[u8]) -> Result<(), BimiSvgError> {
    use BimiSvgError::*;

    if svg.len() > MAX_SVG_BYTES {
        return Err(TooLarge);
    }
    let text = std::str::from_utf8(svg).map_err(|_| InvalidXml)?;
    if text
        .chars()
        .any(|c| matches!(c, '\u{fffe}' | '\u{ffff}') || (c < ' ' && !xml_space(c)))
    {
        return Err(InvalidXml);
    }
    if text.to_ascii_lowercase().contains("javascript:") {
        return Err(UnsafeContent);
    }
    let mut input = text.strip_prefix('\u{feff}').unwrap_or(text);
    if let Some(declaration) = input.strip_prefix("<?xml") {
        let (body, rest) = declaration.split_once("?>").ok_or(InvalidXml)?;
        let attrs = attributes(body)?;
        let Some((("version", "1.0"), mut tail)) = attrs.split_first() else {
            return Err(InvalidXml);
        };
        if let Some((("encoding", encoding), rest)) = tail.split_first() {
            if !encoding.eq_ignore_ascii_case("utf-8") {
                return Err(InvalidXml);
            }
            tail = rest;
        }
        if !matches!(tail, [] | [("standalone", "yes" | "no")]) {
            return Err(InvalidXml);
        }
        input = rest;
    }

    let mut logo = Logo::default();
    let mut stack = Vec::new();
    while !input.is_empty() {
        if let Some(comment) = input.strip_prefix("<!--") {
            let (body, rest) = comment.split_once("-->").ok_or(InvalidXml)?;
            if body.contains("--") || body.ends_with('-') {
                return Err(InvalidXml);
            }
            input = rest;
        } else if let Some(markup) = input.strip_prefix('<') {
            if markup.starts_with(['!', '?']) {
                // Includes DOCTYPE, ENTITY, CDATA and xml-stylesheet.
                return Err(UnsafeContent);
            }
            // '>' is outside the accepted attribute alphabet, even in quotes.
            let (tag, rest) = markup.split_once('>').ok_or(InvalidXml)?;
            if let Some(close) = tag.strip_prefix('/') {
                if stack.pop() != Some(close.trim_end_matches(xml_space)) {
                    return Err(InvalidXml);
                }
            } else {
                let body = tag.strip_suffix('/').unwrap_or(tag);
                let (name, raw) = body.split_at(body.find(xml_space).unwrap_or(body.len()));
                if name.is_empty() || stack.len() >= MAX_DEPTH {
                    return Err(InvalidXml);
                }
                logo.start(name, stack.last().copied(), &attributes(raw)?)?;
                if !tag.ends_with('/') {
                    stack.push(name);
                }
            }
            input = rest;
        } else {
            let (body, rest) = input.split_at(input.find('<').unwrap_or(input.len()));
            if !body.trim_matches(xml_space).is_empty() {
                let parent = stack.last().copied();
                if !matches!(parent, Some("title" | "desc")) || !safe_text(body) {
                    return Err(InvalidXml);
                }
                if parent == Some("title") && !body.trim().is_empty() {
                    logo.title_text = true;
                }
            }
            input = rest;
        }
    }
    if !stack.is_empty() {
        return Err(InvalidXml);
    }
    if !logo.title_text {
        return Err(InvalidProfile);
    }
    Ok(())
}

fn xml_space(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\r' | '\n')
}

// Only the five built-in XML references are allowed, and only in text nodes.
fn safe_text(text: &str) -> bool {
    !text.contains("]]>")
        && text.split('&').skip(1).all(|part| {
            ["amp;", "lt;", "gt;", "quot;", "apos;"]
                .iter()
                .any(|s| part.starts_with(*s))
        })
}

// Attribute names are checked against exact allowlists by the caller. Requiring
// literal values rules out character-reference and entity-based obfuscation.
fn attributes(mut input: &str) -> Result<Vec<(&str, &str)>, BimiSvgError> {
    use BimiSvgError::InvalidXml;
    let mut attrs = Vec::new();
    while !input.is_empty() {
        let raw = input.trim_start_matches(xml_space);
        if raw.is_empty() {
            break;
        }
        if raw.len() == input.len() || attrs.len() >= 48 {
            return Err(InvalidXml);
        }
        let (key, tail) = raw.split_once('=').ok_or(InvalidXml)?;
        let key = key.trim_end_matches(xml_space);
        if key.is_empty() || attrs.iter().any(|&(k, _)| k == key) {
            return Err(InvalidXml);
        }
        let tail = tail.trim_start_matches(xml_space);
        let quote = tail
            .chars()
            .next()
            .filter(|c| matches!(c, '\'' | '"'))
            .ok_or(InvalidXml)?;
        let (value, rest) = tail[1..].split_once(quote).ok_or(InvalidXml)?;
        if value.contains(['<', '&']) {
            return Err(InvalidXml);
        }
        attrs.push((key, value));
        input = rest;
    }
    Ok(attrs)
}

#[derive(Default)]
struct Logo<'a> {
    root: bool,
    title: bool,
    title_text: bool,
    xlink: bool,
    ids: HashMap<&'a str, &'a str>,
}

fn shape(name: &str) -> bool {
    matches!(
        name,
        "path" | "rect" | "circle" | "ellipse" | "line" | "polyline" | "polygon"
    )
}

impl<'a> Logo<'a> {
    fn start(
        &mut self,
        name: &'a str,
        parent: Option<&str>,
        attrs: &[(&'a str, &'a str)],
    ) -> Result<(), BimiSvgError> {
        use BimiSvgError::*;
        match parent {
            None => {
                if self.root
                    || name != "svg"
                    || !attrs.contains(&("xmlns", "http://www.w3.org/2000/svg"))
                    || !attrs.contains(&("baseProfile", "tiny-ps"))
                    || !attrs.contains(&("version", "1.2"))
                {
                    return Err(InvalidProfile);
                }
                self.root = true;
            }
            Some("svg") if name == "title" && !self.title => self.title = true,
            Some("svg") if name == "desc" => {}
            Some("svg" | "g" | "defs")
                if shape(name)
                    || matches!(
                        name,
                        "g" | "defs" | "use" | "linearGradient" | "radialGradient" | "solidColor"
                    ) => {}
            Some("linearGradient" | "radialGradient") if name == "stop" => {}
            _ => return Err(UnsafeContent),
        }

        let mut linked = false;
        for &(key, value) in attrs {
            let allowed = match key {
                "xmlns" | "version" | "baseProfile" => name == "svg",
                "viewBox" | "preserveAspectRatio" => name == "svg" && plain_value(value),
                "xmlns:xlink" => {
                    self.xlink = name == "svg" && value == "http://www.w3.org/1999/xlink";
                    self.xlink
                }
                "id" => valid_id(value) && self.ids.insert(value, name).is_none(),
                "href" | "xlink:href" => {
                    // Only a previously declared primitive can be reused. No
                    // cycles or exponential trees of nested use references.
                    if name != "use" || linked || (key == "xlink:href" && !self.xlink) {
                        return Err(UnsafeContent);
                    }
                    linked = true;
                    value
                        .strip_prefix('#')
                        .and_then(|id| self.ids.get(id))
                        .is_some_and(|n| shape(n))
                }
                "fill" | "stroke" | "color" | "stop-color" | "solid-color" => safe_paint(value),
                "x" | "y" => name != "svg" && plain_value(value),
                "d" | "points" | "width" | "height" | "r" | "rx" | "ry" | "cx" | "cy" | "x1"
                | "y1" | "x2" | "y2" | "fx" | "fy" | "offset" | "gradientUnits"
                | "spreadMethod" | "fill-rule" | "fill-opacity" | "stroke-opacity" | "opacity"
                | "stop-opacity" | "solid-opacity" | "stroke-width" | "stroke-linecap"
                | "stroke-linejoin" | "stroke-miterlimit" | "stroke-dasharray"
                | "stroke-dashoffset" | "vector-effect" | "display" | "visibility" => {
                    plain_value(value)
                }
                "transform" | "gradientTransform" => {
                    value.split(['(', ')']).all(plain_value)
                        && !value.to_ascii_lowercase().contains("url")
                }
                _ => false,
            };
            if !allowed {
                return Err(UnsafeContent);
            }
        }
        if name == "use" && !linked {
            return Err(UnsafeContent);
        }
        Ok(())
    }
}

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}

fn plain_value(value: &str) -> bool {
    value.chars().all(|c| {
        c.is_ascii_alphanumeric() || xml_space(c) || matches!(c, '.' | ',' | '+' | '-' | '%')
    })
}

fn safe_paint(value: &str) -> bool {
    let value = value.trim_matches(xml_space);
    if let Some(id) = value
        .strip_prefix("url(#")
        .and_then(|s| s.strip_suffix(')'))
    {
        return valid_id(id);
    }
    if let Some(hex) = value.strip_prefix('#') {
        return matches!(hex.len(), 3 | 6) && hex.bytes().all(|b| b.is_ascii_hexdigit());
    }
    if let Some(rgb) = value.strip_prefix("rgb(").and_then(|s| s.strip_suffix(')')) {
        return rgb
            .chars()
            .all(|c| c.is_ascii_digit() || xml_space(c) || matches!(c, ',' | '.' | '%'));
    }
    !value.is_empty() && value.bytes().all(|b| b.is_ascii_alphabetic())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sender(domain: &str, known: &[&str]) -> DomainEvidence {
        let domains: Vec<_> = known.iter().map(|s| s.to_string()).collect();
        analyze_sender_trust("", &format!("ali@{domain}"), None, &domains)
            .from_domain
            .unwrap()
    }

    #[test]
    fn idna_equivalence_is_not_a_spoof() {
        let report = analyze_sender_trust(
            "Destek <ali@şirket.com.tr>",
            "Ali@XN--IRKET-IDB.COM.TR.",
            Some("Yanıt <ayse@mail.şirket.com.tr>"),
            &["şirket.com.tr".into()],
        );
        assert!(!report.display_name_spoof && !report.reply_to_mismatch);
        assert!(!report.reply_to_unresolved);
        let from = report.from_domain.unwrap();
        assert_eq!(from.ascii, "xn--irket-idb.com.tr");
        assert_eq!(from.unicode, "şirket.com.tr");
        assert!(from.punycode);
        assert!(!from.mixed_script);
        assert_eq!(from.lookalike_of, None);
        assert!(sender("mail.xn--bcher-kva.de", &[]).punycode);
        assert!(!sender("textxn--label.org", &[]).punycode);
    }

    #[test]
    fn detects_script_mixing_after_decoding_each_label() {
        for domain in [
            "раypal.com",
            "XN--YPAL-43D9G.COM",
            "раураl.com",
            "gοοgle.com",
        ] {
            let evidence = sender(domain, &["paypal.com", "google.com"]);
            assert!(evidence.mixed_script, "{domain}");
            assert!(evidence.lookalike_of.is_some(), "{domain}");
        }
        for domain in ["şirket.com.tr", "пример.com", "日本かな.jp", "bücher.de"] {
            assert!(!sender(domain, &[]).mixed_script, "{domain}");
        }
        let cyrillic = sender("xn--80ak6aa92e.com", &["apple.com"]);
        assert_eq!(cyrillic.unicode, "аррӏе.com");
        assert!(!cyrillic.mixed_script);
        assert_eq!(cyrillic.lookalike_of.as_deref(), Some("apple.com"));
    }

    #[test]
    fn matches_substitutions_insertions_deletions_transpositions_and_confusables() {
        let known = ["not a domain", "Mail.Example.COM."];
        for domain in [
            "examqle.com",
            "exampple.com",
            "exmple.com",
            "exampel.com",
            "billing.examp1e.com",
            "example.co",
            "examples.com",
        ] {
            assert_eq!(
                sender(domain, &known).lookalike_of.as_deref(),
                Some("example.com"),
                "{domain}"
            );
        }
        for domain in [
            "exzrple.com",
            "example.net",
            "example.com",
            "other.example.com",
        ] {
            assert_eq!(sender(domain, &known).lookalike_of, None, "{domain}");
        }
        assert_eq!(
            sender("g00gle.com", &["google.com"])
                .lookalike_of
                .as_deref(),
            Some("google.com")
        );
        assert_eq!(
            sender("rnicrosoft.com", &["microsoft.com"])
                .lookalike_of
                .as_deref(),
            Some("microsoft.com")
        );
        assert_eq!(
            sender("example.com", &["examp1e.com", "example.com"]).lookalike_of,
            None
        );
        assert!(!one_edit("abc", "abc"));
        assert!(one_edit("şube", "şub"));
        assert!(!one_edit("a", "abc"));
    }

    #[test]
    fn checks_every_address_in_a_display_name_without_exposing_it() {
        for display in [
            "Bank (admin@bank.test)",
            "Private <other@sender.test>",
            "private@sender.test • ceo@bank.test",
            "Support <ad\u{200b}min＠ba\u{2066}nk。test>",
            "Finance: bills+urgent @ bank.test.",
        ] {
            let report = analyze_sender_trust(display, "private@sender.test", None, &[]);
            assert!(report.display_name_spoof, "{display}");
            let json = serde_json::to_string(&report).unwrap();
            assert!(!json.contains("private") && !json.contains('@'));
        }
        for display in [
            "Ali Yılmaz",
            "Team @ HQ",
            "Ali (PRIVATE@Sender.test)",
            "@bank.test",
        ] {
            assert!(
                !analyze_sender_trust(display, "private@sender.test", None, &[]).display_name_spoof
            );
        }
    }

    #[test]
    fn reply_organization_uses_dns_boundaries_and_actual_names() {
        for (from, reply, mismatch) in [
            ("a@news.bank.com.tr", "Help <b@bank.com.tr>", false),
            ("a@bank.com.tr", "b@other.com.tr", true),
            ("a@news.bank.co.uk", "b@help.bank.co.uk", false),
            ("a@bank.co.uk", "b@other.co.uk", true),
            ("a@bank.com", "b@bank.com.evil.test", true),
            ("a@one.github.io", "b@two.github.io", true),
            ("a@bank.test", "b@BANK.test.", false),
        ] {
            let report = analyze_sender_trust("", from, Some(reply), &[]);
            assert!(!report.reply_to_unresolved);
            assert_eq!(report.reply_to_mismatch, mismatch, "{from} / {reply}");
        }
        let report = analyze_sender_trust(
            "ceo@paypal.com",
            "staff@paypal.com",
            Some("a@xn--ypal-43d9g.com"),
            &["paypal.com".into()],
        );
        assert!(report.display_name_spoof && report.reply_to_mismatch);
        let reply = report.reply_to_domain.unwrap();
        assert!(reply.punycode && reply.mixed_script);
        assert_eq!(reply.lookalike_of.as_deref(), Some("paypal.com"));
    }

    #[test]
    fn missing_or_ambiguous_addresses_never_select_a_target() {
        let no_reply = analyze_sender_trust("", "ali@example.org", None, &[]);
        assert!(!no_reply.reply_to_unresolved && !no_reply.reply_to_mismatch);
        for raw in [
            "",
            "bad",
            "a@x.test, b@y.test",
            "group: a@x.test;",
            "a@a..test",
            "a@%65xample.test",
            "a@x.test\r\nBcc: a@y.test",
            "a@-x.org",
            "@x.org",
        ] {
            let report = analyze_sender_trust("", raw, Some(raw), &[]);
            assert!(
                report.from_domain.is_none() && report.reply_to_domain.is_none(),
                "{raw}"
            );
            assert!(report.reply_to_unresolved && !report.reply_to_mismatch);
        }
    }

    const ROOT: &str = r#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" version="1.2" baseProfile="tiny-ps" viewBox="0 0 100 100">"#;

    fn logo(content: &str) -> String {
        format!("{ROOT}<title>guvercin</title>{content}</svg>")
    }

    fn reject(input: &str) {
        assert!(
            validate_bimi_svg_tiny_ps(input.as_bytes()).is_err(),
            "accepted {input}"
        );
    }

    #[test]
    fn accepts_static_logos_and_local_paint_and_shape_references() {
        let art = r##"<desc>Şirket &amp; Co.</desc>
            <!-- mark -->
            <defs>
              <linearGradient id="ink"><stop offset="0%" stop-color="#00f"/>
                <stop offset="100%" stop-color="rgb(0,128,255)"/></linearGradient>
              <path id="bird" d="M1,4 L8,2 5,9Z"/>
            </defs>
            <rect width="100" height="100" fill="#ffffff"/>
            <g transform="scale(3)" fill="url(#ink)"><use xlink:href="#bird"/></g>"##;
        let xml = format!(
            "\u{feff}<?xml version='1.0' encoding='UTF-8' standalone='yes'?>\n{}",
            logo(art)
        );
        assert_eq!(validate_bimi_svg_tiny_ps(xml.as_bytes()), Ok(()));
        let simple = r#"<svg version='1.2' baseProfile='tiny-ps' xmlns='http://www.w3.org/2000/svg'>
            <title>Example</title><circle cx='12' cy='12' r='10' fill='red'/></svg>"#;
        assert_eq!(validate_bimi_svg_tiny_ps(simple.as_bytes()), Ok(()));
    }

    #[test]
    fn enforces_byte_limit_before_decoding() {
        let mut bytes = logo("<path d='M0 0Z'/>").into_bytes();
        bytes.resize(MAX_SVG_BYTES, b' ');
        assert_eq!(validate_bimi_svg_tiny_ps(&bytes), Ok(()));
        bytes.push(0xff);
        assert_eq!(
            validate_bimi_svg_tiny_ps(&bytes),
            Err(BimiSvgError::TooLarge)
        );
        assert_eq!(
            validate_bimi_svg_tiny_ps(&[0xff, 0xfe]),
            Err(BimiSvgError::InvalidXml)
        );
    }

    #[test]
    fn rejects_active_content_and_event_handlers() {
        for payload in [
            "<script>alert(1)</script>",
            "<ScRiPt/>",
            "<svg:script/>",
            "<foreignObject><p/></foreignObject>",
            "<FOREIGNOBJECT/>",
            "<path ONCLICK = 'evil()'/>",
            "<g onload\n=\t'evil()'/>",
            "<path oncustom='x'/>",
            "<animate/>",
            "<animateMotion/>",
            "<animateTransform/>",
            "<set/>",
            "<a href='javascript:alert(1)'/>",
            "<desc>JaVaScRiPt:evil()</desc>",
            "<use href='java&#x73;cript:alert(1)'/>",
            "<use href='java\nscript:alert(1)'/>",
            "<style>@import 'https://example.test';</style>",
            "<g style='fill:red'/>",
        ] {
            reject(&logo(payload));
        }
        reject(&logo("").replace("<svg ", "<svg onload='run()' "));
    }

    #[test]
    fn rejects_external_resources_and_recursive_references() {
        for payload in [
            "<use href='http://127.0.0.1/'/>",
            "<use xlink:href = ' HTTPS://example.test/a#b'/>",
            "<image href='https://example.test'/>",
            "<use href='//example.test'/>",
            "<use href='file:///etc/passwd'/>",
            "<use href='data:image/svg+xml,bad'/>",
            "<use href='&#104;ttps://example.test'/>",
            "<use href='other.svg#shape'/>",
            "<path fill='url(https://example.test)'/>",
            "<rect stroke='URL(//example.test)'/>",
            r"<path fill='u\72l(//example.test)'/>",
            "<g xml:base='https://example.test/'/>",
            "<g id='loop'><use href='#loop'/></g>",
            "<use href='#missing'/>",
            "<rect id='a'/><path id='a'/>",
        ] {
            reject(&logo(payload));
        }
        reject(&format!(
            "<?xml-stylesheet href='https://example.test'?>{}",
            logo("")
        ));
    }

    #[test]
    fn rejects_dtd_entities_and_alternate_encodings() {
        for prefix in [
            "<!DOCTYPE svg SYSTEM 'https://example.test'>",
            "<!ENTITY a 'expansion'>",
            "<!DOCTYPE svg [<!ENTITY a SYSTEM 'file:///etc/passwd'>]>",
            "<!DOCTYPE svg [<!ENTITY a 'x'><!ENTITY b '&a;&a;'>]>",
            "<?xml version='1.0' encoding='UTF-7'?>",
        ] {
            reject(&format!("{prefix}{}", logo("")));
        }
        for payload in [
            "<desc>&unknown;</desc>",
            "<desc><![CDATA[bad]]></desc>",
            "<desc>\0</desc>",
        ] {
            reject(&logo(payload));
        }
    }

    #[test]
    fn requires_one_well_formed_tiny_ps_root_and_title() {
        for markup in [
            "",
            "not SVG",
            "<svg/>",
            "<html/>",
            "<svg><title>A</title></svg>",
        ] {
            reject(markup);
        }
        let valid = logo("");
        for invalid in [
            valid.replace("tiny-ps", "tiny"),
            valid.replace("1.2", "1.1"),
            valid.replace("www.w3.org", "example.test"),
            valid.replace("guvercin", "  "),
            valid.replace("<svg ", "<svg x='0' "),
            format!("{ROOT}</svg>"),
            format!("{valid}{valid}"),
            format!("{valid}garbage"),
            format!("{ROOT}<g><title>Nested</title></g></svg>"),
            logo(&format!(
                "{}{}",
                "<g>".repeat(MAX_DEPTH),
                "</g>".repeat(MAX_DEPTH)
            )),
        ] {
            reject(&invalid);
        }
        for payload in [
            "<title>Duplicate</title>",
            "<g></path>",
            "<path>",
            "<g xmlns='other'/>",
            "<path fill=red/>",
            "<path id='a'id='b'/>",
            "<path id='open/>",
            "<path fill='red' fill='blue'/>",
            "<!-- unclosed",
            "</svg><svg>",
        ] {
            reject(&logo(payload));
        }
    }
}
