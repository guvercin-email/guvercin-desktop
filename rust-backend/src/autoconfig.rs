//! Mozilla ISPDB config-v1.1 discovery and validation, without network I/O.
//! Fetch candidates through `safe_fetch::get` and `read_limited` with
//! [`MAX_CONFIG_BYTES`]. Mail transports must also check resolved addresses
//! at connection time. A syntactically public DNS name can resolve privately.

use std::collections::BTreeMap;

use url::{Host, Url};

pub const MAX_CONFIG_BYTES: usize = 256 * 1024;

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum AutoconfigError {
    #[error("invalid discovery domain")]
    InvalidDomain,
    #[error("autoconfig exceeds 256 KiB")]
    TooLarge,
    #[error("invalid or unsupported autoconfig XML")]
    InvalidXml,
    #[error("no usable TLS incoming and outgoing server pair")]
    NoSecureServers,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Protocol {
    Imap,
    Jmap,
    Smtp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SocketType {
    Ssl,
    /// The connection must upgrade successfully before authentication.
    StartTls,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Server {
    pub protocol: Protocol,
    pub hostname: String,
    pub port: u16,
    pub socket_type: SocketType,
    /// ISPDB can advertise multiple mechanisms in preference order.
    pub authentication: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Autoconfig {
    pub incoming: Vec<Server>,
    pub outgoing: Vec<Server>,
}

/// Accept bare ASCII DNS names (including IDNA A-labels). Check the raw
/// spelling before URL parsing can strip controls or interpret escapes.
fn hostname(value: &str) -> Option<String> {
    if value.len() > 253
        || value.split('.').any(|label| {
            label.is_empty()
                || label.len() > 63
                || label.starts_with('-')
                || label.ends_with('-')
                || !label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
    {
        return None;
    }
    // The URL parser also recognizes shortened, octal and hex IPv4 forms.
    let Host::Domain(domain) = Host::parse(value).ok()? else {
        return None;
    };
    let (_, tld) = domain.rsplit_once('.')?;
    if tld.len() < 2
        || !(tld.starts_with("xn--") || tld.bytes().all(|b| b.is_ascii_alphabetic()))
        || matches!(
            tld,
            "localhost"
                | "local"
                | "localdomain"
                | "lan"
                | "home"
                | "internal"
                | "intranet"
                | "private"
                | "corp"
                | "arpa"
                | "onion"
                | "invalid"
        )
    {
        return None;
    }
    Some(domain)
}

/// Ordered HTTPS targets for a domain, without disclosing the email address.
pub fn candidate_urls(domain: &str) -> Result<[Url; 2], AutoconfigError> {
    use AutoconfigError::InvalidDomain;

    let domain = hostname(domain).ok_or(InvalidDomain)?;
    if "autoconfig.".len() + domain.len() > 253 {
        return Err(InvalidDomain);
    }
    Ok([
        Url::parse(&format!("https://autoconfig.{domain}/mail/config-v1.1.xml"))
            .map_err(|_| InvalidDomain)?,
        Url::parse(&format!(
            "https://{domain}/.well-known/autoconfig/mail/config-v1.1.xml"
        ))
        .map_err(|_| InvalidDomain)?,
    ])
}

/// Keep usable alternatives for one provider. Prefer implicit TLS (RFC 8314)
/// and retain provider order within each transport security level.
pub fn parse_autoconfig(bytes: impl AsRef<[u8]>) -> Result<Autoconfig, AutoconfigError> {
    use AutoconfigError::*;

    let bytes = bytes.as_ref();
    if bytes.len() > MAX_CONFIG_BYTES {
        return Err(TooLarge);
    }
    let xml = std::str::from_utf8(bytes).map_err(|_| InvalidXml)?;
    if xml.contains("<!ENTITY") || xml.contains("<!DOCTYPE") || !xml.chars().all(xml_char) {
        return Err(InvalidXml);
    }
    let root = Xml(xml).document().ok_or(InvalidXml)?;
    if root.name != "clientConfig" || root.attr("version") != Some("1.1") {
        return Err(InvalidXml);
    }
    let provider = root.unique("emailProvider").ok_or(InvalidXml)?;
    let mut incoming = Vec::new();
    let mut outgoing = Vec::new();
    for server in provider.children.iter().filter_map(parse_server) {
        match server.protocol {
            Protocol::Imap | Protocol::Jmap => incoming.push(server),
            Protocol::Smtp => outgoing.push(server),
        }
    }
    if incoming.is_empty() || outgoing.is_empty() {
        return Err(NoSecureServers);
    }
    incoming.sort_by_key(|s| s.socket_type == SocketType::StartTls);
    outgoing.sort_by_key(|s| s.socket_type == SocketType::StartTls);
    Ok(Autoconfig { incoming, outgoing })
}

fn parse_server(node: &Element<'_>) -> Option<Server> {
    let protocol = match (node.name, node.attr("type")?) {
        ("incomingServer", "imap") => Protocol::Imap,
        ("incomingServer", "jmap") => Protocol::Jmap,
        ("outgoingServer", "smtp") => Protocol::Smtp,
        _ => return None,
    };
    let hostname = hostname(node.unique("hostname")?.leaf()?)?;
    let port = node.unique("port")?.leaf()?;
    if !port.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let port = port.parse::<u16>().ok().filter(|&p| p != 0)?;
    let socket_type = match node.unique("socketType")?.leaf()? {
        "SSL" => SocketType::Ssl,
        "STARTTLS" if protocol != Protocol::Jmap => SocketType::StartTls,
        _ => return None,
    };
    let mut authentication = Vec::new();
    for method in node.children.iter().filter(|n| n.name == "authentication") {
        let token = method.leaf()?;
        if !token.bytes().all(|b| b.is_ascii_graphic()) {
            return None;
        }
        authentication.push(token.to_owned());
    }
    if authentication.is_empty() {
        return None;
    }
    Some(Server {
        protocol,
        hostname,
        port,
        socket_type,
        authentication,
    })
}

// Small XML subset for ISPDB. Only direct children count, and a duplicate
// scalar or a nested element in a scalar invalidates that server.
struct Element<'a> {
    name: &'a str,
    attrs: BTreeMap<&'a str, String>,
    children: Vec<Self>,
    text: String,
}

impl Element<'_> {
    fn attr(&self, name: &str) -> Option<&str> {
        self.attrs.get(name).map(String::as_str)
    }

    fn unique(&self, name: &str) -> Option<&Self> {
        let mut nodes = self.children.iter().filter(|n| n.name == name);
        let first = nodes.next()?;
        nodes.next().is_none().then_some(first)
    }

    fn leaf(&self) -> Option<&str> {
        let text = self.text.trim_ascii();
        (self.children.is_empty() && !text.is_empty()).then_some(text)
    }
}

struct Xml<'a>(&'a str);

impl<'a> Xml<'a> {
    fn document(mut self) -> Option<Element<'a>> {
        self.take("\u{feff}");
        self.space();
        if self.take("<?xml") {
            let attrs = self.attributes()?;
            if !self.take("?>")
                || attrs.get("version")?.as_str() != "1.0"
                || attrs
                    .get("encoding")
                    .is_some_and(|s| !s.eq_ignore_ascii_case("UTF-8"))
            {
                return None;
            }
        }
        self.skip_comments()?;
        let root = self.element(0)?;
        self.skip_comments()?;
        self.0.is_empty().then_some(root)
    }

    fn take(&mut self, prefix: &str) -> bool {
        if let Some(rest) = self.0.strip_prefix(prefix) {
            self.0 = rest;
            true
        } else {
            false
        }
    }

    fn until(&mut self, delimiter: &str) -> Option<&'a str> {
        let (value, rest) = self.0.split_once(delimiter)?;
        self.0 = rest;
        Some(value)
    }

    fn space(&mut self) {
        self.0 = self.0.trim_ascii_start();
    }

    fn skip_comments(&mut self) -> Option<()> {
        self.space();
        while self.take("<!--") {
            self.comment()?;
            self.space();
        }
        Some(())
    }

    fn comment(&mut self) -> Option<()> {
        self.until("--")?;
        self.take(">").then_some(())
    }

    fn name(&mut self) -> Option<&'a str> {
        let first = *self.0.as_bytes().first()?;
        if !first.is_ascii_alphabetic() && first != b'_' {
            return None;
        }
        let end = self
            .0
            .find(|c: char| !(c.is_ascii_alphanumeric() || "_:.-".contains(c)))?;
        let (name, rest) = self.0.split_at(end);
        self.0 = rest;
        Some(name)
    }

    fn attributes(&mut self) -> Option<BTreeMap<&'a str, String>> {
        let mut attrs = BTreeMap::new();
        loop {
            let before = self.0.len();
            self.space();
            if self.0.starts_with(['/', '>', '?']) {
                return Some(attrs);
            }
            if self.0.len() == before {
                return None;
            }
            let name = self.name()?;
            self.space();
            self.0 = self.0.strip_prefix('=')?;
            self.space();
            let quote = if self.take("\"") {
                "\""
            } else {
                self.0 = self.0.strip_prefix('\'')?;
                "'"
            };
            let value = self.until(quote)?;
            let mut decoded = String::new();
            if value.contains('<') {
                return None;
            }
            append_text(&mut decoded, value)?;
            if attrs.insert(name, decoded).is_some() {
                return None;
            }
        }
    }

    fn element(&mut self, depth: usize) -> Option<Element<'a>> {
        if depth >= 16 || !self.take("<") {
            return None;
        }
        let name = self.name()?;
        let mut node = Element {
            name,
            attrs: self.attributes()?,
            children: Vec::new(),
            text: String::new(),
        };
        if self.take("/>") {
            return Some(node);
        }
        self.0 = self.0.strip_prefix('>')?;
        loop {
            if self.take("</") {
                if self.name()? != name {
                    return None;
                }
                self.space();
                self.0 = self.0.strip_prefix('>')?;
                return Some(node);
            } else if self.take("<!--") {
                self.comment()?;
            } else if self.take("<![CDATA[") {
                node.text.push_str(self.until("]]>")?);
            } else if self.0.starts_with('<') {
                node.children.push(self.element(depth + 1)?);
            } else {
                let end = self.0.find('<')?;
                let (text, rest) = self.0.split_at(end);
                if text.contains("]]>") {
                    return None;
                }
                append_text(&mut node.text, text)?;
                self.0 = rest;
            }
        }
    }
}

fn xml_char(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\r' | ' '..='\u{d7ff}' | '\u{e000}'..='\u{fffd}' | '\u{10000}'..)
}

// Decode only predefined and numeric references, exactly once. No DTD,
// user-defined entities, external resources or recursive expansion.
fn append_text(out: &mut String, mut text: &str) -> Option<()> {
    while let Some((literal, tail)) = text.split_once('&') {
        out.push_str(literal);
        let (entity, rest) = tail.split_once(';')?;
        out.push(match entity {
            "amp" => '&',
            "lt" => '<',
            "gt" => '>',
            "quot" => '"',
            "apos" => '\'',
            _ => {
                let digits = entity.strip_prefix('#')?;
                let (digits, radix) = digits.strip_prefix('x').map_or((digits, 10), |s| (s, 16));
                if digits.starts_with('+') {
                    return None;
                }
                let c = char::from_u32(u32::from_str_radix(digits, radix).ok()?)?;
                xml_char(c).then_some(c)?
            }
        });
        text = rest;
    }
    out.push_str(text);
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Reduced from https://autoconfig.thunderbird.net/v1.1/gmail.com
    const GMAIL: &str = r#"<clientConfig version="1.1">
      <emailProvider id="googlemail.com">
        <domain>gmail.com</domain>
        <domain>googlemail.com</domain>
        <displayName>Google Mail</displayName>
        <incomingServer type="imap">
          <hostname>imap.gmail.com</hostname>
          <port>993</port>
          <socketType>SSL</socketType>
          <username>%EMAILADDRESS%</username>
          <authentication>OAuth2</authentication>
          <authentication>password-cleartext</authentication>
        </incomingServer>
        <incomingServer type="pop3">
          <hostname>pop.gmail.com</hostname>
          <port>995</port>
          <socketType>SSL</socketType>
          <authentication>OAuth2</authentication>
          <pop3><leaveMessagesOnServer>true</leaveMessagesOnServer></pop3>
        </incomingServer>
        <outgoingServer type="smtp">
          <hostname>smtp.gmail.com</hostname>
          <port>465</port>
          <socketType>SSL</socketType>
          <username>%EMAILADDRESS%</username>
          <authentication>OAuth2</authentication>
          <authentication>password-cleartext</authentication>
        </outgoingServer>
      </emailProvider>
      <oAuth2><issuer>accounts.google.com</issuer></oAuth2>
      <webMail><loginPage url="https://accounts.google.com/?a=1&amp;b=2"/></webMail>
    </clientConfig>"#;

    const IMAP: &str = r#"<incomingServer type="imap">
        <hostname>imap.example.org</hostname><port>143</port>
        <socketType>STARTTLS</socketType><authentication>password-cleartext</authentication>
    </incomingServer>"#;
    const SMTP: &str = r#"<outgoingServer type="smtp">
        <hostname>smtp.example.org</hostname><port>587</port>
        <socketType>STARTTLS</socketType><authentication>password-cleartext</authentication>
    </outgoingServer>"#;

    fn config(servers: &str) -> String {
        format!(
            "<clientConfig version='1.1'><emailProvider>{servers}</emailProvider></clientConfig>"
        )
    }

    #[test]
    fn gmail_preserves_authentication_order_and_skips_pop3() {
        let cfg = parse_autoconfig(GMAIL).unwrap();
        assert_eq!(cfg.incoming.len(), 1);
        assert_eq!(cfg.outgoing.len(), 1);
        let incoming = &cfg.incoming[0];
        assert_eq!(incoming.protocol, Protocol::Imap);
        assert_eq!(incoming.hostname, "imap.gmail.com");
        assert_eq!(incoming.port, 993);
        assert_eq!(incoming.socket_type, SocketType::Ssl);
        assert_eq!(incoming.authentication, ["OAuth2", "password-cleartext"]);
        let outgoing = &cfg.outgoing[0];
        assert_eq!(outgoing.protocol, Protocol::Smtp);
        assert_eq!(outgoing.hostname, "smtp.gmail.com");
        assert_eq!(outgoing.port, 465);
        assert_eq!(outgoing.socket_type, SocketType::Ssl);
        assert_eq!(outgoing.authentication, incoming.authentication);
    }

    #[test]
    fn starttls_is_usable_and_implicit_tls_is_preferred_in_both_directions() {
        let cfg = parse_autoconfig(config(&format!("{IMAP}{SMTP}"))).unwrap();
        assert_eq!(cfg.incoming[0].socket_type, SocketType::StartTls);
        assert_eq!(cfg.outgoing[0].socket_type, SocketType::StartTls);

        let alt = IMAP.replace("imap.example", "alt.example");
        let xml = GMAIL.replace(
            "</displayName>",
            &format!("</displayName>{IMAP}{SMTP}{alt}"),
        );
        let cfg = parse_autoconfig(xml).unwrap();
        assert_eq!(cfg.incoming.len(), 3);
        assert_eq!(cfg.incoming[0].port, 993);
        assert_eq!(cfg.incoming[1].hostname, "imap.example.org");
        assert_eq!(cfg.incoming[2].hostname, "alt.example.org");
        assert_eq!(cfg.outgoing.len(), 2);
        assert_eq!(cfg.outgoing[0].port, 465);
        assert_eq!(cfg.outgoing[1].port, 587);
    }

    #[test]
    fn reads_jmap_with_xml_declaration_comments_and_cdata() {
        let jmap = r#"<incomingServer type = 'jmap' note='a > b'>
            <hostname> <![CDATA[Mail.Example.ORG]]> </hostname>
            <port>4<!-- comment -->43</port>
            <socketType>SSL</socketType>
            <authentication>OAuth&#x32;</authentication>
        </incomingServer>"#;
        let body = config(&format!("<!-- {IMAP} -->{jmap}{SMTP}"));
        let xml = format!("\u{feff}<?xml version='1.0' encoding='utf-8'?>\n{body}<!-- end -->");
        let cfg = parse_autoconfig(xml.as_bytes()).unwrap();
        assert_eq!(cfg.incoming.len(), 1);
        assert_eq!(cfg.incoming[0].protocol, Protocol::Jmap);
        assert_eq!(cfg.incoming[0].hostname, "mail.example.org");
        assert_eq!(cfg.incoming[0].port, 443);
        assert_eq!(cfg.incoming[0].authentication, ["OAuth2"]);
    }

    #[test]
    fn never_returns_plaintext_or_unknown_transports() {
        for mode in [
            "plain",
            "PLAIN",
            "none",
            "",
            "TLS",
            "STARTTLS?",
            "SSL plain",
        ] {
            for servers in [
                format!("{}{SMTP}", IMAP.replace("STARTTLS", mode)),
                format!("{IMAP}{}", SMTP.replace("STARTTLS", mode)),
            ] {
                assert_eq!(
                    parse_autoconfig(config(&servers)),
                    Err(AutoconfigError::NoSecureServers)
                );
            }
        }
        let plain = IMAP.replace("STARTTLS", "plain");
        let private = SMTP.replace("smtp.example.org", "10.0.0.1");
        let cfg = parse_autoconfig(config(&format!("{plain}{IMAP}{private}{SMTP}"))).unwrap();
        assert_eq!(cfg.incoming.len(), 1);
        assert_eq!(cfg.incoming[0].socket_type, SocketType::StartTls);
        assert_eq!(cfg.outgoing.len(), 1);
        assert_eq!(cfg.outgoing[0].hostname, "smtp.example.org");
    }

    #[test]
    fn rejects_ambiguous_incomplete_or_misplaced_fields() {
        for invalid in [
            IMAP.replace("143", "0"),
            IMAP.replace("143", "+143"),
            IMAP.replace("143", "65536"),
            IMAP.replace("143", "1.43"),
            IMAP.replace("143", "<x>143</x>"),
            IMAP.replace("143", "143</port><port>993"),
            IMAP.replace("STARTTLS", "SSL</socketType><socketType>plain"),
            IMAP.replace("password-cleartext", " "),
            IMAP.replace("authentication", "username"),
            IMAP.replace("hostname", "hostnameExtra"),
            IMAP.replace("type=\"imap\"", "type=\"smtp\""),
            format!("<documentation>{IMAP}</documentation>"),
            format!("<![CDATA[{IMAP}]]>"),
        ] {
            assert_eq!(
                parse_autoconfig(config(&format!("{invalid}{SMTP}"))),
                Err(AutoconfigError::NoSecureServers),
                "{invalid}"
            );
        }
        let split = format!("{IMAP}</emailProvider><emailProvider>{SMTP}");
        assert_eq!(
            parse_autoconfig(config(&split)),
            Err(AutoconfigError::InvalidXml)
        );
    }

    #[test]
    fn rejects_local_names_ip_literals_and_url_syntax_in_both_directions() {
        for bad in [
            "localhost",
            "imap.LocalHost",
            "mail.local",
            "host.localdomain",
            "server.LAN",
            "home.arpa",
            "a.home.arpa",
            "metadata.google.internal",
            "127.0.0.1",
            "127.1",
            "127.0.0.1.",
            "0177.0.0.1",
            "0x7f.0x1",
            "2130706433",
            "0x7f000001",
            "169.254.169.254",
            "10.0.0.1",
            "172.16.0.1",
            "192.168.0.1",
            "8.8.8.8",
            "::1",
            "[::1]",
            "fd00::1",
            "::ffff:127.0.0.1",
            "[2606:4700:4700::1111]",
            "127&#46;0.0.1",
            "mail&#x2e;local",
            "imap.example.org@localhost",
            "example.org:25",
            "https://example.org",
            "mail.example.org/path",
            "%EMAILDOMAIN%",
        ] {
            assert!(candidate_urls(bad).is_err(), "{bad}");
            for host in ["imap.gmail.com", "smtp.gmail.com"] {
                assert!(parse_autoconfig(GMAIL.replace(host, bad)).is_err(), "{bad}");
            }
        }
    }

    #[test]
    fn rejects_dtd_entities_and_invalid_xml_even_after_valid_servers() {
        for xml in [
            format!(
                r#"<!DOCTYPE clientConfig [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>{GMAIL}"#
            ),
            format!(r#"<!DOCTYPE clientConfig SYSTEM "https://example.org/dtd">{GMAIL}"#),
            format!("<!ENTITY a '&a;&a;'>{GMAIL}"),
            format!("<!-- <!ENTITY dummy 'test'> -->{GMAIL}"),
            GMAIL.replace("Google Mail", "&xxe;"),
            GMAIL.replace("Google Mail", "&#0;"),
            GMAIL.replace("Google Mail", "&#xD800;"),
            GMAIL.replace("Google Mail", "\0"),
            GMAIL.replace("version=\"1.1\"", "version='1.0'"),
            GMAIL.replace("type=\"imap\"", "type='imap' type='imap'"),
            GMAIL.replace("</webMail>", "</mail>"),
            GMAIL.replace(
                "</webMail>",
                &format!("{}{}</webMail>", "<x>".repeat(32), "</x>".repeat(32)),
            ),
            format!("{GMAIL}<!--"),
            format!("{GMAIL}{GMAIL}"),
        ] {
            assert_eq!(parse_autoconfig(xml), Err(AutoconfigError::InvalidXml));
        }
        assert_eq!(parse_autoconfig([0xff]), Err(AutoconfigError::InvalidXml));
    }

    #[test]
    fn checks_byte_limit_before_parsing() {
        let mut body = GMAIL.as_bytes().to_vec();
        body.resize(MAX_CONFIG_BYTES, b' ');
        assert!(parse_autoconfig(&body).is_ok());
        body.push(0xff);
        assert_eq!(parse_autoconfig(body), Err(AutoconfigError::TooLarge));
    }

    #[test]
    fn builds_ordered_https_urls_from_bare_domains_only() {
        let urls = candidate_urls("Mail-2.Example.ORG").unwrap();
        assert_eq!(
            urls[0].as_str(),
            "https://autoconfig.mail-2.example.org/mail/config-v1.1.xml"
        );
        assert_eq!(
            urls[1].as_str(),
            "https://mail-2.example.org/.well-known/autoconfig/mail/config-v1.1.xml"
        );
        assert!(candidate_urls("xn--bcher-kva.de").is_ok());
        for bad in [
            "",
            " ",
            "example",
            "a.b",
            "host.123",
            ".example.org",
            "example.org.",
            "a..org",
            "-bad.org",
            "bad-.org",
            "a_b.org",
            "例.example.org",
            " example.org",
            "example.org ",
            "example.\torg",
            "example.org\n",
            "example.org\0",
            "user@example.org",
            "example.org:443",
            "example.org?",
            "example.org#x",
            "example.org\\evil",
            "example%2eorg",
            "example.org/../",
        ] {
            assert_eq!(
                candidate_urls(bad),
                Err(AutoconfigError::InvalidDomain),
                "{bad:?}"
            );
        }
        assert!(candidate_urls(&format!("{}.org", "a".repeat(64))).is_err());
        let max = format!(
            "{}{}",
            "a".repeat(53),
            format!(".{}", "b".repeat(62)).repeat(3)
        );
        assert_eq!(max.len() + "autoconfig.".len(), 253);
        assert!(candidate_urls(&max).is_ok());
        assert!(candidate_urls(&format!("a{max}")).is_err());
    }
}
