use native_tls::TlsConnector;
use std::io::{Read, Write};

use crate::i18n::tr;
use tracing::warn;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SecurityMode {
    Ssl,
    StartTls,
    None,
}

/// Strictly parse a connection security mode. Unknown values (e.g. "TLS", typos, empty)
/// are rejected instead of silently downgrading to unencrypted connections.
pub fn parse_security_mode(mode: &str) -> Result<SecurityMode, String> {
    match mode.trim().to_ascii_uppercase().as_str() {
        "SSL" => Ok(SecurityMode::Ssl),
        "STARTTLS" => Ok(SecurityMode::StartTls),
        "NONE" => Ok(SecurityMode::None),
        other => Err(format!(
            "Unsupported security mode '{}'. Expected SSL, STARTTLS, or NONE.",
            other
        )),
    }
}

/// Resolve the effective SMTP security mode with backward compatibility for legacy accounts
/// that only stored a single `ssl_mode` column. When neither is set, port 465 defaults to
/// implicit SSL and other ports (such as 587) default to STARTTLS.
pub fn resolve_smtp_ssl_mode(
    smtp_ssl_mode: Option<&str>,
    legacy_ssl_mode: Option<&str>,
    smtp_port: u16,
) -> String {
    if let Some(m) = smtp_ssl_mode.map(str::trim).filter(|s| !s.is_empty()) {
        return m.to_ascii_uppercase();
    }
    if let Some(m) = legacy_ssl_mode.map(str::trim).filter(|s| !s.is_empty()) {
        return m.to_ascii_uppercase();
    }
    if smtp_port == 465 {
        "SSL".to_string()
    } else {
        "STARTTLS".to_string()
    }
}

/// Inspect post-authentication CAPABILITY results. A selected mailbox must
/// still be checked for NOMODSEQ before using incremental flag sync.
#[cfg_attr(
    not(test),
    expect(dead_code, reason = "Available for incremental flag sync")
)]
pub(crate) fn supports_condstore(capabilities: &imap::types::Capabilities) -> bool {
    capabilities.iter().any(|capability| {
        matches!(capability, imap_proto::Capability::Atom(name)
            if name.eq_ignore_ascii_case("CONDSTORE") || name.eq_ignore_ascii_case("QRESYNC"))
    })
}

/// SASL XOAUTH2 sends the credentials on the first empty continuation.
/// Gmail's error challenge is acknowledged with an empty response.
pub(crate) struct XOAuth2<'a> {
    user: &'a str,
    access_token: &'a str,
    responded: std::cell::Cell<bool>,
}

impl<'a> XOAuth2<'a> {
    pub(crate) fn new(user: &'a str, access_token: &'a str) -> Self {
        Self {
            user,
            access_token,
            responded: std::cell::Cell::new(false),
        }
    }
}

impl imap::Authenticator for XOAuth2<'_> {
    type Response = String;
    fn process(&self, challenge: &[u8]) -> Self::Response {
        let first = !self.responded.replace(true);
        if first && challenge.is_empty() {
            format!(
                "user={}\x01auth=Bearer {}\x01\x01",
                self.user, self.access_token
            )
        } else {
            String::new()
        }
    }
}

/// Preview the mailbox list for a Gmail account using an OAuth2 access token.
pub async fn preview_mailboxes_xoauth2(
    server: &str,
    email: &str,
    access_token: &str,
    port: u16,
    ssl_mode: &str,
) -> Result<Vec<String>, String> {
    let server = server.to_string();
    let email = email.to_string();
    let access_token = access_token.to_string();
    let ssl_mode = ssl_mode.to_string();

    tokio::task::spawn_blocking(move || {
        inner_preview_mailboxes_xoauth2(&server, &email, &access_token, port, &ssl_mode)
    })
    .await
    .unwrap_or_else(|e| Err(format!("Unexpected error: {e}")))
}

fn inner_preview_mailboxes_xoauth2(
    server: &str,
    email: &str,
    access_token: &str,
    port: u16,
    ssl_mode: &str,
) -> Result<Vec<String>, String> {
    let tls = TlsConnector::new().map_err(|e| format!("Unexpected error: {e}"))?;

    let auth = XOAuth2::new(email, access_token);

    match parse_security_mode(ssl_mode)? {
        SecurityMode::StartTls => {
            let client = crate::imap_session::connect_tls(server, port, &tls, true)
                .map_err(|e| format!("Unexpected error: {e}"))?;
            let mut session = client
                .authenticate("XOAUTH2", &auth)
                .map_err(|(e, _)| format!("{e}"))?;
            let list = session
                .list(Some(""), Some("*"))
                .map_err(|e| format!("list mailbox failed: {e}"))?;
            let mailboxes = list
                .iter()
                .map(|n| crate::imap_utf7::decode(n.name()))
                .collect();
            let _ = session.logout();
            Ok(mailboxes)
        }
        SecurityMode::Ssl => {
            let client = crate::imap_session::connect_tls(server, port, &tls, false)
                .map_err(|e| format!("Unexpected error: {e}"))?;
            let mut session = client
                .authenticate("XOAUTH2", &auth)
                .map_err(|(e, _)| format!("{e}"))?;
            let list = session
                .list(Some(""), Some("*"))
                .map_err(|e| format!("list mailbox failed: {e}"))?;
            let mailboxes = list
                .iter()
                .map(|n| crate::imap_utf7::decode(n.name()))
                .collect();
            let _ = session.logout();
            Ok(mailboxes)
        }
        SecurityMode::None => {
            Err("XOAUTH2 requires SSL or STARTTLS; NONE is not allowed.".to_string())
        }
    }
}

pub async fn authorize(
    server: &str,
    email: &str,
    password: &str,
    port: u16,
    ssl_mode: &str,
) -> (bool, String) {
    let server = server.to_string();
    let email = email.to_string();
    let password = password.to_string();
    let ssl_mode = ssl_mode.to_string();

    tokio::task::spawn_blocking(move || {
        inner_authorize(&server, &email, &password, port, &ssl_mode)
    })
    .await
    .unwrap_or_else(|e| (false, tr(&format!("Unexpected error: {e}"))))
}

pub async fn preview_mailboxes(
    server: &str,
    email: &str,
    password: &str,
    port: u16,
    ssl_mode: &str,
) -> Result<Vec<String>, String> {
    let server = server.to_string();
    let email = email.to_string();
    let password = password.to_string();
    let ssl_mode = ssl_mode.to_string();

    tokio::task::spawn_blocking(move || {
        inner_preview_mailboxes(&server, &email, &password, port, &ssl_mode)
    })
    .await
    .unwrap_or_else(|e| Err(format!("Unexpected error: {e}")))
}

pub async fn probe_server(
    imap_server: &str,
    imap_port: u16,
    smtp_server: Option<&str>,
    smtp_port: Option<u16>,
    ssl_mode: &str,
) -> Result<(), String> {
    let imap_server = imap_server.to_string();
    let smtp_server = smtp_server.map(|s| s.to_string());
    let ssl_mode = ssl_mode.to_string();

    tokio::task::spawn_blocking(move || {
        probe_single_server(&imap_server, imap_port, &ssl_mode)?;
        if let Some(smtp_server) = smtp_server.as_deref() {
            if let Some(smtp_port) = smtp_port {
                probe_tcp_port(smtp_server, smtp_port)?;
            }
        }
        Ok(())
    })
    .await
    .unwrap_or_else(|e| Err(format!("Unexpected error: {e}")))
}

fn probe_single_server(server: &str, port: u16, ssl_mode: &str) -> Result<(), String> {
    let tls = TlsConnector::new().map_err(|e| format!("{e}"))?;

    match parse_security_mode(ssl_mode)? {
        SecurityMode::Ssl => {
            let _ = crate::imap_session::connect_tls(server, port, &tls, false)?;
            Ok(())
        }
        SecurityMode::StartTls => {
            let _ = crate::imap_session::connect_tls(server, port, &tls, true)?;
            Ok(())
        }
        SecurityMode::None => {
            let stream = crate::imap_session::connect_tcp(server, port)?;
            let mut client = imap::Client::new(stream);
            crate::imap_session::read_greeting(&mut client)?;
            Ok(())
        }
    }
}

fn probe_tcp_port(server: &str, port: u16) -> Result<(), String> {
    let stream = crate::imap_session::connect_tcp(server, port)?;
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(std::time::Duration::from_secs(10)));
    Ok(())
}

fn inner_authorize(
    server: &str,
    email: &str,
    password: &str,
    port: u16,
    ssl_mode: &str,
) -> (bool, String) {
    let tls = match TlsConnector::new() {
        Ok(t) => t,
        Err(e) => {
            return (false, tr(&format!("Unexpected error: {e}")));
        }
    };

    let mode = match parse_security_mode(ssl_mode) {
        Ok(m) => m,
        Err(e) => return (false, tr(&e)),
    };

    match mode {
        SecurityMode::Ssl => match crate::imap_session::connect_tls(server, port, &tls, false) {
            Ok(client) => perform_auth(client, email, password),
            Err(e) => {
                warn!("IMAP SSL connect failed for {}:{} - {}", server, port, e);
                (false, tr(&format!("Unexpected error: {e}")))
            }
        },
        SecurityMode::StartTls => {
            match crate::imap_session::connect_tls(server, port, &tls, true) {
                Ok(client) => perform_auth(client, email, password),
                Err(e) => {
                    warn!(
                        "IMAP STARTTLS connect failed for {}:{} - {}",
                        server, port, e
                    );
                    (false, tr(&format!("Unexpected error: {e}")))
                }
            }
        }
        SecurityMode::None => match crate::imap_session::connect_tcp(server, port) {
            Ok(stream) => {
                let mut client = imap::Client::new(stream);
                if let Err(e) = crate::imap_session::read_greeting(&mut client) {
                    warn!("IMAP greeting failed for {}:{} - {}", server, port, e);
                    return (false, tr(&format!("Unexpected error: {e}")));
                }
                perform_auth(client, email, password)
            }
            Err(e) => {
                warn!("TCP connect to IMAP failed for {}:{} - {}", server, port, e);
                (false, tr(&format!("Unexpected error: {e}")))
            }
        },
    }
}

fn perform_auth<T: Read + Write>(
    client: imap::Client<T>,
    email: &str,
    password: &str,
) -> (bool, String) {
    let mut session = match client.login(email, password) {
        Ok(s) => s,
        Err((imap::error::Error::No(resp), _)) => {
            return (false, tr(&format!("Login failed: {}", resp)));
        }
        Err((imap::error::Error::Bad(resp), _)) => {
            return (
                false,
                tr(&format!("Invalid command or protocol error: {}", resp)),
            );
        }
        Err((e, _)) => {
            return (false, tr(&format!("Unexpected error: {e}")));
        }
    };

    let _ = session.logout();

    (true, tr("Authorization successful."))
}

fn inner_preview_mailboxes(
    server: &str,
    email: &str,
    password: &str,
    port: u16,
    ssl_mode: &str,
) -> Result<Vec<String>, String> {
    let tls = TlsConnector::new().map_err(|e| format!("Unexpected error: {e}"))?;

    match parse_security_mode(ssl_mode)? {
        SecurityMode::Ssl => {
            let client =
                crate::imap_session::connect_tls(server, port, &tls, false).map_err(|e| {
                    warn!("IMAP SSL probe failed for {}:{} - {}", server, port, e);
                    format!("Unexpected error: {e}")
                })?;
            perform_preview(client, email, password)
        }
        SecurityMode::StartTls => {
            let client =
                crate::imap_session::connect_tls(server, port, &tls, true).map_err(|e| {
                    warn!("IMAP STARTTLS probe failed for {}:{} - {}", server, port, e);
                    format!("Unexpected error: {e}")
                })?;
            perform_preview(client, email, password)
        }
        SecurityMode::None => {
            let stream = crate::imap_session::connect_tcp(server, port).map_err(|e| {
                warn!("TCP probe to IMAP failed for {}:{} - {}", server, port, e);
                format!("Unexpected error: {e}")
            })?;
            let mut client = imap::Client::new(stream);
            crate::imap_session::read_greeting(&mut client).map_err(|e| {
                warn!("IMAP greeting probe failed for {}:{} - {}", server, port, e);
                format!("Unexpected error: {e}")
            })?;
            perform_preview(client, email, password)
        }
    }
}

fn perform_preview<T: Read + Write>(
    client: imap::Client<T>,
    email: &str,
    password: &str,
) -> Result<Vec<String>, String> {
    let mut session = client
        .login(email, password)
        .map_err(|(e, _)| format!("{e}"))?;
    let list = session
        .list(Some(""), Some("*"))
        .map_err(|e| format!("list mailbox failed: {e}"))?;
    let mailboxes = list
        .iter()
        .map(|n| crate::imap_utf7::decode(n.name()))
        .collect();
    let _ = session.logout();
    Ok(mailboxes)
}

#[cfg(test)]
mod security_mode_tests {
    use super::{parse_security_mode, resolve_smtp_ssl_mode, SecurityMode};

    #[test]
    fn plaintext_probe_requires_a_successful_imap_greeting() {
        use std::io::Write;
        use std::net::TcpListener;

        for (greeting, expected) in [
            (b"* OK server ready\r\n".as_slice(), true),
            (b"* BYE unavailable\r\n", false),
            (b"220 SMTP server\r\n", false),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let server = std::thread::spawn(move || {
                listener.accept().unwrap().0.write_all(greeting).unwrap();
            });
            assert_eq!(
                super::probe_single_server("127.0.0.1", address.port(), "NONE").is_ok(),
                expected
            );
            server.join().unwrap();
        }
    }

    #[test]
    fn condstore_detection_uses_exact_case_insensitive_capability_atoms() {
        use std::io::{BufRead, BufReader, Write};
        use std::net::{TcpListener, TcpStream};

        for (advertised, expected) in [
            ("IMAP4rev1 IDLE cOnDsToRe", true),
            ("IMAP4rev1 ENABLE QRESYNC", true),
            ("IMAP4rev1 X-CONDSTORE AUTH=CONDSTORE", false),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let server = std::thread::spawn(move || {
                let mut stream = BufReader::new(listener.accept().unwrap().0);
                stream.get_mut().write_all(b"* OK ready\r\n").unwrap();
                let mut line = String::new();
                stream.read_line(&mut line).unwrap();
                let tag = line.split_whitespace().next().unwrap();
                assert!(line.contains(" LOGIN "));
                write!(stream.get_mut(), "{tag} OK logged in\r\n").unwrap();
                line.clear();
                stream.read_line(&mut line).unwrap();
                let tag = line.split_whitespace().next().unwrap();
                assert!(line.contains(" CAPABILITY"));
                write!(
                    stream.get_mut(),
                    "* CAPABILITY {advertised}\r\n{tag} OK capabilities\r\n"
                )
                .unwrap();
            });
            let mut client = imap::Client::new(TcpStream::connect(address).unwrap());
            crate::imap_session::read_greeting(&mut client).unwrap();
            let mut session = client.login("test", "password").unwrap();
            assert_eq!(
                super::supports_condstore(&session.capabilities().unwrap()),
                expected
            );
            server.join().unwrap();
        }
    }

    #[test]
    fn accepts_valid_security_modes() {
        assert_eq!(parse_security_mode("SSL"), Ok(SecurityMode::Ssl));
        assert_eq!(parse_security_mode("ssl"), Ok(SecurityMode::Ssl));
        assert_eq!(
            parse_security_mode(" STARTTLS "),
            Ok(SecurityMode::StartTls)
        );
        assert_eq!(parse_security_mode("none"), Ok(SecurityMode::None));
    }

    #[test]
    fn rejects_unknown_security_modes_instead_of_plaintext_downgrade() {
        assert!(parse_security_mode("TLS").is_err());
        assert!(parse_security_mode("STARTLS").is_err());
        assert!(parse_security_mode("").is_err());
        assert!(parse_security_mode("AUTO").is_err());
    }

    #[test]
    fn resolves_independent_smtp_ssl_mode_with_safe_fallbacks() {
        // Explicit SMTP mode wins (e.g. IMAP SSL + SMTP STARTTLS on 587)
        assert_eq!(
            resolve_smtp_ssl_mode(Some("STARTTLS"), Some("SSL"), 587),
            "STARTTLS"
        );
        // Legacy account with only ssl_mode set preserves compatibility
        assert_eq!(resolve_smtp_ssl_mode(None, Some("SSL"), 465), "SSL");
        assert_eq!(
            resolve_smtp_ssl_mode(None, Some("STARTTLS"), 587),
            "STARTTLS"
        );
        // Nothing saved: port 465 defaults to SSL (not broken STARTTLS), 587 defaults to STARTTLS
        assert_eq!(resolve_smtp_ssl_mode(None, None, 465), "SSL");
        assert_eq!(resolve_smtp_ssl_mode(None, None, 587), "STARTTLS");
    }
}
