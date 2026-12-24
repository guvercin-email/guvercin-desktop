use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use lettre::{
    address::Envelope,
    message::{header, header::ContentType, Attachment, Mailbox, MultiPart, SinglePart},
    transport::smtp::authentication::{Credentials, Mechanism, DEFAULT_MECHANISMS},
    transport::smtp::{
        client::{AsyncSmtpConnection, TlsParameters},
        commands::{Auth, Data, Ehlo, Mail, Rcpt},
        extension::{ClientId, Extension, MailBodyParameter, MailParameter, RcptParameter},
    },
    Message,
};
use serde::{Deserialize, Serialize};
use std::net::IpAddr;
use tracing::{error, info};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum OutgoingMailFormat {
    #[default]
    Plain,
    Html,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum OutgoingAttachmentDisposition {
    #[default]
    Attachment,
    Inline,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct OutgoingAttachment {
    pub filename: String,
    pub content_type: String,
    pub data_base64: String,
    #[serde(default)]
    pub disposition: OutgoingAttachmentDisposition,
    #[serde(default)]
    pub content_id: Option<String>,
}

enum MessageBody {
    Single(SinglePart),
    Multi(MultiPart),
}

fn is_loopback_smtp_host(host: &str) -> bool {
    let host = host.trim();
    host.eq_ignore_ascii_case("localhost")
        || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

/// XOAUTH2 sends a bearer token that grants mailbox access, so it is only
/// offered over TLS whose certificate and hostname are verified: never in
/// cleartext and never over the unverified TLS used for loopback servers.
fn check_xoauth2_transport(
    mode: crate::imap_client::SecurityMode,
    host: &str,
) -> Result<(), String> {
    match mode {
        crate::imap_client::SecurityMode::None => {
            Err("XOAUTH2 requires SSL or STARTTLS; refusing to send the token in cleartext".into())
        }
        _ if is_loopback_smtp_host(host) => {
            Err("XOAUTH2 requires a verified TLS certificate; refusing a loopback server".into())
        }
        _ => Ok(()),
    }
}

fn build_local_tls_parameters() -> Result<TlsParameters, String> {
    TlsParameters::builder("localhost".to_string())
        .dangerous_accept_invalid_hostnames(true)
        .dangerous_accept_invalid_certs(true)
        .build()
        .map_err(|e| format!("Failed to build local TLS parameters: {}", e))
}

fn parse_content_type(content_type: &str) -> Result<ContentType, String> {
    ContentType::parse(content_type.trim())
        .map_err(|e| format!("Invalid content type '{}': {}", content_type, e))
}

fn build_plain_part(plain_body: &str) -> SinglePart {
    SinglePart::builder()
        .header(ContentType::TEXT_PLAIN)
        .body(plain_body.to_string())
}

fn build_html_part(html_body: &str) -> SinglePart {
    SinglePart::builder()
        .header(ContentType::TEXT_HTML)
        .body(html_body.to_string())
}

fn decode_attachment_bytes(attachment: &OutgoingAttachment) -> Result<Vec<u8>, String> {
    BASE64_STANDARD
        .decode(attachment.data_base64.trim())
        .map_err(|e| {
            format!(
                "Attachment '{}' is not valid base64: {}",
                attachment.filename, e
            )
        })
}

fn build_attachment_part(
    attachment: &OutgoingAttachment,
    force_regular_attachment: bool,
) -> Result<SinglePart, String> {
    let body = decode_attachment_bytes(attachment)?;
    let content_type = parse_content_type(&attachment.content_type)?;
    let filename = if attachment.filename.trim().is_empty() {
        "attachment".to_string()
    } else {
        attachment.filename.trim().to_string()
    };

    if !force_regular_attachment
        && matches!(
            attachment.disposition,
            OutgoingAttachmentDisposition::Inline
        )
    {
        let content_id = attachment
            .content_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| format!("Inline attachment '{}' is missing content_id", filename))?;
        Ok(
            Attachment::new_inline_with_name(content_id.to_string(), filename)
                .body(body, content_type),
        )
    } else {
        Ok(Attachment::new(filename).body(body, content_type))
    }
}

fn build_message_body(
    format: OutgoingMailFormat,
    plain_body: &str,
    html_body: &str,
    attachments: &[OutgoingAttachment],
) -> Result<MessageBody, String> {
    let plain_part = build_plain_part(plain_body);

    if matches!(format, OutgoingMailFormat::Plain) || html_body.trim().is_empty() {
        if attachments.is_empty() {
            return Ok(MessageBody::Single(plain_part));
        }

        let mut mixed = MultiPart::mixed().singlepart(plain_part);
        for attachment in attachments {
            mixed = mixed.singlepart(build_attachment_part(attachment, true)?);
        }
        return Ok(MessageBody::Multi(mixed));
    }

    let mut inline_attachments = Vec::new();
    let mut regular_attachments = Vec::new();
    for attachment in attachments {
        if matches!(
            attachment.disposition,
            OutgoingAttachmentDisposition::Inline
        ) {
            inline_attachments.push(attachment);
        } else {
            regular_attachments.push(attachment);
        }
    }

    let alternative = if inline_attachments.is_empty() {
        MultiPart::alternative()
            .singlepart(plain_part)
            .singlepart(build_html_part(html_body))
    } else {
        let mut related = MultiPart::related().singlepart(build_html_part(html_body));
        for attachment in inline_attachments {
            related = related.singlepart(build_attachment_part(attachment, false)?);
        }
        MultiPart::alternative()
            .singlepart(plain_part)
            .multipart(related)
    };

    if regular_attachments.is_empty() {
        return Ok(MessageBody::Multi(alternative));
    }

    let mut mixed = MultiPart::mixed().multipart(alternative);
    for attachment in regular_attachments {
        mixed = mixed.singlepart(build_attachment_part(attachment, false)?);
    }
    Ok(MessageBody::Multi(mixed))
}

/// Everything that makes up the outgoing message itself, kept apart from the
/// server it is handed to so both builders and the sender take one argument.
pub struct OutgoingMessage<'a> {
    pub from: &'a str,
    pub to: Vec<String>,
    pub cc: Vec<String>,
    pub bcc: Vec<String>,
    pub subject: &'a str,
    pub format: OutgoingMailFormat,
    pub html_body: &'a str,
    pub plain_body: &'a str,
    pub attachments: &'a [OutgoingAttachment],
    /// Extra headers written verbatim, e.g. the draft tracking key.
    pub raw_headers: &'a [(String, String)],
}

/// The SMTP endpoint and the credentials used to authenticate against it.
pub struct SmtpServer<'a> {
    pub host: &'a str,
    pub port: u16,
    pub ssl_mode: &'a str,
    pub email: &'a str,
    /// An OAuth2 access token when `xoauth2` is set, a password otherwise.
    pub password: &'a str,
    pub xoauth2: bool,
}

fn build_message(msg: OutgoingMessage<'_>) -> Result<Message, String> {
    build_message_with_bcc(msg, false)
}

fn build_message_with_bcc(msg: OutgoingMessage<'_>, draft: bool) -> Result<Message, String> {
    let from: Mailbox = msg
        .from
        .parse()
        .map_err(|e| format!("Invalid 'from' address: {}", e))?;
    let mut builder = Message::builder().subject(msg.subject);
    if draft {
        builder = builder.keep_bcc();
        if msg.to.is_empty() && msg.cc.is_empty() && msg.bcc.is_empty() {
            // Lettre requires an envelope even when only the draft bytes are needed.
            let envelope = Envelope::new(None, vec![from.email.clone()])
                .map_err(|e| format!("Failed to build draft: {}", e))?;
            builder = builder.envelope(envelope);
        }
    }
    builder = builder.from(from);

    for addr_str in msg.to {
        let addr = addr_str
            .parse()
            .map_err(|e| format!("Invalid 'to' address: {}", e))?;
        builder = builder.to(addr);
    }
    for addr_str in msg.cc {
        let addr = addr_str
            .parse()
            .map_err(|e| format!("Invalid 'cc' address: {}", e))?;
        builder = builder.cc(addr);
    }
    for addr_str in msg.bcc {
        let addr = addr_str
            .parse()
            .map_err(|e| format!("Invalid 'bcc' address: {}", e))?;
        builder = builder.bcc(addr);
    }
    for (name, value) in msg.raw_headers {
        let header_name = header::HeaderName::new_from_ascii(name.trim().to_string())
            .map_err(|e| format!("Invalid header name '{}': {}", name, e))?;
        builder = builder.raw_header(header::HeaderValue::new(
            header_name,
            value.trim().to_string(),
        ));
    }

    match build_message_body(msg.format, msg.plain_body, msg.html_body, msg.attachments)? {
        MessageBody::Single(part) => builder
            .singlepart(part)
            .map_err(|e| format!("Failed to build message: {}", e)),
        MessageBody::Multi(part) => builder
            .multipart(part)
            .map_err(|e| format!("Failed to build message: {}", e)),
    }
}

pub fn build_rfc822_draft(msg: OutgoingMessage<'_>) -> Result<Vec<u8>, String> {
    Ok(build_message_with_bcc(msg, true)?.formatted())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SmtpReplyPhase {
    Envelope,
    AfterData,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SmtpRejection {
    pub phase: SmtpReplyPhase,
    pub code: u16,
}

pub struct SmtpSendError {
    pub message: String,
    pub delivery_uncertain: bool,
    pub connection_unavailable: bool,
    pub rejection: Option<SmtpRejection>,
}

impl SmtpSendError {
    pub fn is_permanent_rejection(&self) -> bool {
        self.rejection
            .is_some_and(|reply| (500..600).contains(&reply.code))
    }
}

fn smtp_rejection(
    phase: SmtpReplyPhase,
    error: &lettre::transport::smtp::Error,
) -> Option<SmtpRejection> {
    error.status().map(|code| SmtpRejection {
        phase,
        code: code.into(),
    })
}

impl From<String> for SmtpSendError {
    fn from(message: String) -> Self {
        Self {
            message,
            delivery_uncertain: false,
            connection_unavailable: false,
            rejection: None,
        }
    }
}

impl From<&str> for SmtpSendError {
    fn from(message: &str) -> Self {
        message.to_string().into()
    }
}

fn smtp_auth_error(error: lettre::transport::smtp::Error) -> SmtpSendError {
    SmtpSendError {
        message: format!("SMTP connection or authentication failed: {error}"),
        delivery_uncertain: false,
        connection_unavailable: error.is_timeout()
            || (error.status().is_none() && !error.is_client() && !error.is_tls()),
        rejection: None,
    }
}

async fn authenticate_xoauth2(
    connection: &mut AsyncSmtpConnection,
    credentials: Credentials,
) -> Result<(), SmtpSendError> {
    let mechanism = Mechanism::Xoauth2;
    if !connection.server_info().supports_auth_mechanism(mechanism) {
        return Err("SMTP server does not advertise XOAUTH2".into());
    }
    let auth = Auth::new(mechanism, credentials, None).map_err(smtp_auth_error)?;
    let response = connection.command(auth).await.map_err(smtp_auth_error)?;
    if response.has_code(334) {
        // Gmail sends an error challenge after the initial response. An empty
        // reply lets the server finish the exchange with its actual SMTP error.
        connection.command("\r\n").await.map_err(smtp_auth_error)?;
        return Err("SMTP XOAUTH2 authentication was rejected".into());
    }
    if !response.has_code(235) {
        return Err("SMTP server did not confirm XOAUTH2 authentication".into());
    }
    Ok(())
}

/// Sends `msg` through `server`. When `server.xoauth2` is set the SMTP
/// `XOAUTH2` mechanism is used and `server.password` is an access token
/// for mail OAuth accounts. Password accounts use the usual SMTP mechanisms.
pub async fn send_mail(
    server: SmtpServer<'_>,
    msg: OutgoingMessage<'_>,
) -> Result<(), SmtpSendError> {
    send_mail_with_delivery_receipt(server, msg, false).await
}

pub async fn send_mail_with_delivery_receipt(
    server: SmtpServer<'_>,
    msg: OutgoingMessage<'_>,
    request_delivery_receipt: bool,
) -> Result<(), SmtpSendError> {
    let SmtpServer {
        host: smtp_host,
        port: smtp_port,
        ssl_mode,
        email,
        password,
        xoauth2,
    } = server;

    info!(
        "Preparing to send email to {} recipients via {}:{} ({})",
        msg.to.len() + msg.cc.len() + msg.bcc.len(),
        smtp_host,
        smtp_port,
        ssl_mode
    );

    if msg.to.is_empty() && msg.cc.is_empty() && msg.bcc.is_empty() {
        return Err("No recipients specified".into());
    }

    let mode = crate::imap_client::parse_security_mode(ssl_mode)?;
    if xoauth2 {
        check_xoauth2_transport(mode, smtp_host)?;
    }
    if matches!(
        mode,
        crate::imap_client::SecurityMode::Ssl | crate::imap_client::SecurityMode::StartTls
    ) && smtp_host.parse::<IpAddr>().is_ok()
        && !is_loopback_smtp_host(smtp_host)
    {
        return Err(format!(
            "SMTP mode {} requires a hostname, not an IP address ({}). Use a real hostname like smtp.example.com. Loopback hosts are supported separately.",
            ssl_mode, smtp_host
        )
        .into());
    }

    let email_message = build_message(msg)?;

    let tls = match mode {
        crate::imap_client::SecurityMode::Ssl | crate::imap_client::SecurityMode::StartTls => {
            Some(if is_loopback_smtp_host(smtp_host) {
                build_local_tls_parameters()?
            } else {
                TlsParameters::new(smtp_host.to_owned()).map_err(|error| error.to_string())?
            })
        }
        crate::imap_client::SecurityMode::None => None,
    };

    let timeout = std::time::Duration::from_secs(30);
    let hello = ClientId::default();
    let (implicit_tls, upgrade_tls) = match mode {
        crate::imap_client::SecurityMode::Ssl => (tls, None),
        crate::imap_client::SecurityMode::StartTls => (None, tls),
        crate::imap_client::SecurityMode::None => (None, None),
    };
    let mut connection = tokio::time::timeout(timeout, async {
        let mut connection = AsyncSmtpConnection::connect_tokio1(
            (smtp_host, smtp_port),
            Some(timeout),
            &hello,
            implicit_tls,
            None,
        )
        .await
        .map_err(smtp_auth_error)?;
        if let Some(tls) = upgrade_tls {
            connection
                .starttls(tls, &hello)
                .await
                .map_err(smtp_auth_error)?;
        }
        let credentials = Credentials::new(email.to_owned(), password.to_owned());
        if xoauth2 {
            authenticate_xoauth2(&mut connection, credentials).await?;
        } else {
            connection
                .auth(DEFAULT_MECHANISMS, &credentials)
                .await
                .map_err(smtp_auth_error)?;
        }
        Ok::<_, SmtpSendError>(connection)
    })
    .await
    .map_err(|_| SmtpSendError {
        message: "SMTP connection or authentication timed out".into(),
        delivery_uncertain: false,
        connection_unavailable: true,
        rejection: None,
    })??;

    let formatted = email_message.formatted();
    let envelope = email_message.envelope();
    let mut mail_options = Vec::new();
    if request_delivery_receipt {
        let response = tokio::time::timeout(timeout, connection.command(Ehlo::new(hello)))
            .await
            .map_err(|_| "SMTP capability check timed out".to_string())?
            .map_err(|error| format!("SMTP capability check failed: {error}"))?;
        if !response.message().any(|line| {
            line.split_ascii_whitespace()
                .next()
                .is_some_and(|extension| extension.eq_ignore_ascii_case("DSN"))
        }) {
            return Err("SMTP server does not support delivery receipts (DSN)".into());
        }
        mail_options.push(MailParameter::Other {
            keyword: "RET".into(),
            value: Some("HDRS".into()),
        });
    }
    if envelope
        .from()
        .into_iter()
        .chain(envelope.to())
        .any(|address| !AsRef::<str>::as_ref(address).is_ascii())
    {
        if !connection
            .server_info()
            .supports_feature(Extension::SmtpUtfEight)
        {
            return Err("SMTP server does not support SMTPUTF8".into());
        }
        mail_options.push(MailParameter::SmtpUtfEight);
    }
    if !formatted.is_ascii() {
        if !connection
            .server_info()
            .supports_feature(Extension::EightBitMime)
        {
            return Err("SMTP server does not support 8BITMIME".into());
        }
        mail_options.push(MailParameter::Body(MailBodyParameter::EightBitMime));
    }

    let data_ready = tokio::time::timeout(timeout, async {
        connection
            .command(Mail::new(envelope.from().cloned(), mail_options))
            .await?;
        for recipient in envelope.to() {
            let options = if request_delivery_receipt {
                vec![RcptParameter::Other {
                    keyword: "NOTIFY".into(),
                    value: Some("SUCCESS,FAILURE,DELAY".into()),
                }]
            } else {
                Vec::new()
            };
            connection
                .command(Rcpt::new(recipient.clone(), options))
                .await?;
        }
        connection.command(Data).await
    })
    .await
    .map_err(|_| "SMTP envelope or DATA command timed out".to_string())?
    .map_err(|error| SmtpSendError {
        message: format!("SMTP rejected the envelope or DATA command: {error}"),
        delivery_uncertain: false,
        connection_unavailable: false,
        rejection: smtp_rejection(SmtpReplyPhase::Envelope, &error),
    })?;
    if u16::from(data_ready.code()) != 354 {
        return Err(format!("SMTP did not accept message data: {}", data_ready.code()).into());
    }

    match tokio::time::timeout(
        timeout,
        connection.message_iter(formatted.chunks(64 * 1024)),
    )
    .await
    {
        Ok(Ok(response)) if u16::from(response.code()) == 250 => {
            info!("Email sent successfully");
            Ok(())
        }
        Ok(Ok(response)) => Err(SmtpSendError {
            message: format!(
                "SMTP delivery could not be confirmed: unexpected reply {}",
                response.code()
            ),
            delivery_uncertain: true,
            connection_unavailable: false,
            rejection: None,
        }),
        Ok(Err(error)) => {
            let delivery_uncertain = error.status().is_none() && !error.is_client();
            error!("SMTP send failed: {error}");
            Err(SmtpSendError {
                message: if delivery_uncertain {
                    format!("SMTP delivery could not be confirmed: {error}")
                } else {
                    format!("SMTP send failed: {error}")
                },
                delivery_uncertain,
                connection_unavailable: false,
                rejection: smtp_rejection(SmtpReplyPhase::AfterData, &error),
            })
        }
        Err(_) => Err(SmtpSendError {
            message: "SMTP delivery could not be confirmed before the timeout".into(),
            delivery_uncertain: true,
            connection_unavailable: false,
            rejection: None,
        }),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn only_localhost_and_loopback_addresses_count_as_loopback() {
        for host in ["localhost", " LocalHost ", "127.0.0.1", "127.9.8.7", "::1"] {
            assert!(super::is_loopback_smtp_host(host), "{host}");
        }
        for host in [
            "127.evil.com",
            "127.0.0.1.example.com",
            "10.0.0.1",
            "::2",
            "",
        ] {
            assert!(!super::is_loopback_smtp_host(host), "{host}");
        }
    }

    use super::{
        build_message, build_rfc822_draft, OutgoingAttachment, OutgoingAttachmentDisposition,
        OutgoingMailFormat, OutgoingMessage,
    };

    #[tokio::test]
    async fn smtp_distinguishes_rejection_from_lost_delivery_confirmation() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        use tokio::net::TcpListener;

        #[derive(Clone, Copy)]
        enum SmtpOutcome {
            RejectAuthentication,
            RejectRecipient,
            DropBeforeData,
            AfterData(Option<&'static str>),
        }

        for (outcome, expected_uncertainty, expected_messages, request_receipt) in [
            (SmtpOutcome::RejectAuthentication, false, 0, false),
            (SmtpOutcome::DropBeforeData, false, 0, false),
            (SmtpOutcome::RejectRecipient, false, 0, false),
            (
                SmtpOutcome::AfterData(Some("451 try again later\r\n")),
                false,
                1,
                false,
            ),
            (
                SmtpOutcome::AfterData(Some("550 message rejected\r\n")),
                false,
                1,
                true,
            ),
            (SmtpOutcome::AfterData(None), true, 1, false),
            (
                SmtpOutcome::AfterData(Some("354 unexpected continuation\r\n")),
                true,
                1,
                false,
            ),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = tokio::spawn(async move {
                let (socket, _) = listener.accept().await.unwrap();
                let (reader, mut writer) = socket.into_split();
                let mut lines = BufReader::new(reader).lines();
                writer.write_all(b"220 localhost SMTP\r\n").await.unwrap();
                while let Some(line) = lines.next_line().await.unwrap() {
                    let response = if line.starts_with("EHLO ") {
                        "250-localhost\r\n250-DSN\r\n250 AUTH PLAIN\r\n"
                    } else if line.starts_with("AUTH PLAIN ") {
                        if matches!(outcome, SmtpOutcome::RejectAuthentication) {
                            writer
                                .write_all(b"535 invalid credentials\r\n")
                                .await
                                .unwrap();
                            return 0;
                        }
                        "235 authenticated\r\n"
                    } else if line.starts_with("MAIL FROM:") || line.starts_with("RCPT TO:") {
                        if request_receipt {
                            let expected = if line.starts_with("MAIL FROM:") {
                                "RET=HDRS"
                            } else {
                                "NOTIFY=SUCCESS,FAILURE,DELAY"
                            };
                            assert!(line.ends_with(expected), "{line}");
                        }
                        if matches!(outcome, SmtpOutcome::RejectRecipient)
                            && line.starts_with("RCPT TO:")
                        {
                            writer.write_all(b"550 User unknown\r\n").await.unwrap();
                            return 0;
                        }
                        if matches!(outcome, SmtpOutcome::DropBeforeData) {
                            return 0;
                        }
                        "250 OK\r\n"
                    } else if line == "DATA" {
                        writer.write_all(b"354 send data\r\n").await.unwrap();
                        loop {
                            let line = lines
                                .next_line()
                                .await
                                .unwrap()
                                .expect("SMTP message ended early");
                            if line == "." {
                                break;
                            }
                        }
                        if let SmtpOutcome::AfterData(Some(reply)) = outcome {
                            writer.write_all(reply.as_bytes()).await.unwrap();
                        }
                        return 1;
                    } else {
                        panic!("Unexpected SMTP command");
                    };
                    writer.write_all(response.as_bytes()).await.unwrap();
                }
                panic!("Client closed before sending the message");
            });
            let result = tokio::time::timeout(
                std::time::Duration::from_secs(5),
                super::send_mail_with_delivery_receipt(
                    super::SmtpServer {
                        host: "127.0.0.1",
                        port,
                        ssl_mode: "NONE",
                        email: "sender@example.test",
                        password: "fixture",
                        xoauth2: false,
                    },
                    OutgoingMessage {
                        from: "sender@example.test",
                        to: vec!["recipient@example.test".into()],
                        cc: vec![],
                        bcc: vec![],
                        subject: "Fixture",
                        format: OutgoingMailFormat::Plain,
                        html_body: "",
                        plain_body: "Fixture body",
                        attachments: &[],
                        raw_headers: &[],
                    },
                    request_receipt,
                ),
            )
            .await
            .expect("SMTP test timeout");
            use super::{SmtpRejection, SmtpReplyPhase};
            let error = result.expect_err("delivery error");
            assert_eq!(error.delivery_uncertain, expected_uncertainty);
            let reply = match outcome {
                SmtpOutcome::RejectRecipient => Some(SmtpRejection {
                    phase: SmtpReplyPhase::Envelope,
                    code: 550,
                }),
                SmtpOutcome::AfterData(Some(reply)) if reply.starts_with("451") => {
                    Some(SmtpRejection {
                        phase: SmtpReplyPhase::AfterData,
                        code: 451,
                    })
                }
                SmtpOutcome::AfterData(Some(reply)) if reply.starts_with("550") => {
                    Some(SmtpRejection {
                        phase: SmtpReplyPhase::AfterData,
                        code: 550,
                    })
                }
                _ => None,
            };
            assert_eq!(error.rejection, reply);
            assert_eq!(
                error.is_permanent_rejection(),
                reply.is_some_and(|reply| reply.code == 550)
            );
            assert_eq!(server.await.unwrap(), expected_messages);
        }
    }

    #[test]
    fn outlook_imap_and_lettre_smtp_use_the_same_xoauth2_payload() {
        use imap::Authenticator;
        use lettre::transport::smtp::authentication::{Credentials, Mechanism};

        let email = "outlook-user@example.test";
        let access_token = "outlook-access-token";
        let imap = crate::imap_client::XOAuth2::new(email, access_token);
        let smtp = Mechanism::Xoauth2;
        assert_eq!(smtp.to_string(), "XOAUTH2");
        assert!(smtp.supports_initial_response());
        let payload = "user=outlook-user@example.test\x01auth=Bearer outlook-access-token\x01\x01";
        assert_eq!(imap.process(b""), payload);
        assert_eq!(imap.process(b"authentication rejected"), "");
        assert_eq!(imap.process(b""), "");
        assert_eq!(
            smtp.response(&Credentials::new(email.into(), access_token.into()), None)
                .unwrap(),
            payload
        );
        assert!(super::check_xoauth2_transport(
            crate::imap_client::SecurityMode::StartTls,
            "smtp.office365.com"
        )
        .is_ok());
    }

    #[tokio::test]
    async fn xoauth2_finishes_gmail_error_challenge_and_accepts_outlook_success() {
        use super::{authenticate_xoauth2, AsyncSmtpConnection, ClientId, Credentials};
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        for accepted in [false, true] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let server = tokio::spawn(async move {
                let (socket, _) = listener.accept().await.unwrap();
                let (reader, mut writer) = socket.into_split();
                let mut lines = BufReader::new(reader).lines();
                writer.write_all(b"220 localhost SMTP\r\n").await.unwrap();
                assert!(lines
                    .next_line()
                    .await
                    .unwrap()
                    .unwrap()
                    .starts_with("EHLO "));
                writer
                    .write_all(b"250-localhost\r\n250 AUTH XOAUTH2\r\n")
                    .await
                    .unwrap();
                let command = lines.next_line().await.unwrap().unwrap();
                assert!(command.starts_with("AUTH XOAUTH2 "));
                if accepted {
                    writer.write_all(b"235 2.7.0 Accepted\r\n").await.unwrap();
                } else {
                    writer
                        .write_all(b"334 eyJzdGF0dXMiOiI0MDEifQ==\r\n")
                        .await
                        .unwrap();
                    assert_eq!(lines.next_line().await.unwrap().as_deref(), Some(""));
                    writer.write_all(b"535 5.7.8 Rejected\r\n").await.unwrap();
                }
            });
            let mut connection = AsyncSmtpConnection::connect_tokio1(
                address,
                None,
                &ClientId::default(),
                None,
                None,
            )
            .await
            .unwrap();
            let result = tokio::time::timeout(
                std::time::Duration::from_secs(2),
                authenticate_xoauth2(
                    &mut connection,
                    Credentials::new("fixture@example.test".into(), "fixture-token".into()),
                ),
            )
            .await
            .unwrap();
            if accepted {
                assert!(result.is_ok());
            } else {
                let error = result.unwrap_err();
                assert!(!error.delivery_uncertain && !error.connection_unavailable);
                assert!(error.message.contains("535"));
            }
            server.await.unwrap();
        }
    }

    #[tokio::test]
    async fn xoauth2_is_never_sent_in_cleartext() {
        use crate::imap_client::SecurityMode;
        assert!(super::check_xoauth2_transport(SecurityMode::None, "smtp.gmail.com").is_err());
        assert!(super::check_xoauth2_transport(SecurityMode::Ssl, "localhost").is_err());
        assert!(super::check_xoauth2_transport(SecurityMode::Ssl, "smtp.gmail.com").is_ok());
        assert!(super::check_xoauth2_transport(SecurityMode::StartTls, "smtp.gmail.com").is_ok());

        // The server must not even be contacted.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let result = super::send_mail(
            super::SmtpServer {
                host: "127.0.0.1",
                port,
                ssl_mode: "NONE",
                email: "sender@example.test",
                password: "access-token",
                xoauth2: true,
            },
            OutgoingMessage {
                from: "sender@example.test",
                to: vec!["recipient@example.test".into()],
                cc: vec![],
                bcc: vec![],
                subject: "Fixture",
                format: OutgoingMailFormat::Plain,
                html_body: "",
                plain_body: "Fixture body",
                attachments: &[],
                raw_headers: &[],
            },
        )
        .await;
        assert!(result
            .expect_err("cleartext XOAUTH2")
            .message
            .contains("cleartext"));
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(100), listener.accept())
                .await
                .is_err(),
            "the SMTP server was contacted"
        );
    }

    fn sample_attachment(disposition: OutgoingAttachmentDisposition) -> OutgoingAttachment {
        OutgoingAttachment {
            filename: "sample.txt".to_string(),
            content_type: "text/plain".to_string(),
            data_base64: "SGVsbG8=".to_string(),
            disposition,
            content_id: Some("cid-123".to_string()),
        }
    }

    #[test]
    fn builds_plain_only_message() {
        let message = build_message(OutgoingMessage {
            from: "sender@example.com",
            to: vec!["to@example.com".to_string()],
            cc: vec![],
            bcc: vec![],
            subject: "Plain",
            format: OutgoingMailFormat::Plain,
            html_body: "",
            plain_body: "Hello plain",
            attachments: &[],
            raw_headers: &[],
        })
        .expect("plain message");

        let bytes = message.formatted();
        let formatted = String::from_utf8_lossy(&bytes);
        assert!(formatted.contains("Content-Type: text/plain"));
        assert!(!formatted.contains("multipart/alternative"));
        assert!(!formatted.contains("text/html"));
    }

    #[test]
    fn builds_html_alternative_message() {
        let message = build_message(OutgoingMessage {
            from: "sender@example.com",
            to: vec!["to@example.com".to_string()],
            cc: vec![],
            bcc: vec![],
            subject: "HTML",
            format: OutgoingMailFormat::Html,
            html_body: "<p>Hello html</p>",
            plain_body: "Hello html",
            attachments: &[],
            raw_headers: &[],
        })
        .expect("html message");

        let bytes = message.formatted();
        let formatted = String::from_utf8_lossy(&bytes);
        assert!(formatted.contains("multipart/alternative"));
        assert!(formatted.contains("Content-Type: text/html"));
        assert!(formatted.contains("<p>Hello html</p>"));
    }

    #[test]
    fn builds_html_message_with_inline_attachment() {
        let message = build_message(OutgoingMessage {
            from: "sender@example.com",
            to: vec!["to@example.com".to_string()],
            cc: vec![],
            bcc: vec![],
            subject: "Inline",
            format: OutgoingMailFormat::Html,
            html_body: "<p><img src=\"cid:cid-123\"></p>",
            plain_body: "Inline",
            attachments: &[sample_attachment(OutgoingAttachmentDisposition::Inline)],
            raw_headers: &[],
        })
        .expect("inline html message");

        let bytes = message.formatted();
        let formatted = String::from_utf8_lossy(&bytes);
        let related_index = formatted
            .find("multipart/related")
            .expect("related multipart");
        let html_index = formatted
            .find("Content-Type: text/html")
            .expect("html part");
        let cid_index = formatted.find("Content-ID: <cid-123>").expect("cid part");
        assert!(formatted.contains("multipart/related"));
        assert!(formatted.contains("Content-ID: <cid-123>"));
        assert!(formatted.contains("Content-Disposition: inline; filename=\"sample.txt\""));
        assert!(html_index < cid_index);
        assert!(related_index < cid_index);
    }

    #[test]
    fn builds_html_message_with_inline_and_regular_attachments() {
        let message = build_message(OutgoingMessage {
            from: "sender@example.com",
            to: vec!["to@example.com".to_string()],
            cc: vec![],
            bcc: vec![],
            subject: "Mixed",
            format: OutgoingMailFormat::Html,
            html_body: "<p><img src=\"cid:cid-123\"></p>",
            plain_body: "Inline",
            attachments: &[
                sample_attachment(OutgoingAttachmentDisposition::Inline),
                OutgoingAttachment {
                    filename: "doc.pdf".to_string(),
                    content_type: "application/pdf".to_string(),
                    data_base64: "SGVsbG8=".to_string(),
                    disposition: OutgoingAttachmentDisposition::Attachment,
                    content_id: None,
                },
            ],
            raw_headers: &[],
        })
        .expect("mixed message");

        let bytes = message.formatted();
        let formatted = String::from_utf8_lossy(&bytes);
        assert!(formatted.contains("multipart/mixed"));
        assert!(formatted.contains("multipart/related"));
        assert!(formatted.contains("filename=\"doc.pdf\""));
    }

    #[test]
    fn recipient_is_kept_only_in_the_draft_bcc_header() {
        use mailparse::MailHeaderMap;

        let make_message = |bcc: Vec<String>| OutgoingMessage {
            from: "sender@example.com",
            to: vec![],
            cc: vec![],
            bcc,
            subject: "Draft",
            format: OutgoingMailFormat::Plain,
            html_body: "",
            plain_body: "Body",
            attachments: &[],
            raw_headers: &[],
        };
        let empty_draft = build_rfc822_draft(make_message(vec![])).unwrap();
        let empty_headers = mailparse::parse_mail(&empty_draft).unwrap();
        assert!(empty_headers.headers.get_first_value("To").is_none());
        assert!(empty_headers.headers.get_first_value("Bcc").is_none());

        let address = "blind@example.com".to_string();
        let draft = build_rfc822_draft(make_message(vec![address.clone()])).unwrap();
        let parsed = mailparse::parse_mail(&draft).unwrap();
        assert_eq!(
            parsed.headers.get_first_value("Bcc").as_deref(),
            Some(address.as_str())
        );

        let outbound = build_message(make_message(vec![address.clone()])).unwrap();
        let outbound_bytes = outbound.formatted();
        let parsed = mailparse::parse_mail(&outbound_bytes).unwrap();
        assert!(parsed.headers.get_first_value("Bcc").is_none());
        assert_eq!(outbound.envelope().to()[0].to_string(), address);
    }

    #[test]
    fn builds_message_with_raw_headers() {
        let message = build_message(OutgoingMessage {
            from: "sender@example.com",
            to: vec!["to@example.com".to_string()],
            cc: vec![],
            bcc: vec![],
            subject: "Headers",
            format: OutgoingMailFormat::Plain,
            html_body: "",
            plain_body: "Body",
            attachments: &[],
            raw_headers: &[("In-Reply-To".to_string(), "<msg-1@example.com>".to_string())],
        })
        .expect("message with raw headers");

        let bytes = message.formatted();
        let formatted = String::from_utf8_lossy(&bytes);
        assert!(formatted.contains("In-Reply-To: <msg-1@example.com>"));
    }
}
