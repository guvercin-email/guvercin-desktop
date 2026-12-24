//! S/MIME detection, signer certificate inspection and signature verification.
//!
//! Two independent things happen here:
//!
//! * A small, bounded BER/DER reader *describes* the CMS (RFC 5652) structure:
//!   whether the message is signed or encrypted, and what the certificate
//!   attached to the signature says about its holder. BER matters because
//!   streaming encoders, OpenSSL among them, write the outer CMS layers with
//!   indefinite lengths. Certificates themselves are always DER.
//! * OpenSSL's CMS code *verifies* the signature cryptographically, over the
//!   exact signed MIME entity of `multipart/signed` or the content embedded in
//!   `application/pkcs7-mime; smime-type=signed-data`, and then separately
//!   checks whether the signer certificate chains to a root this device trusts.
//!
//! Verification is local and offline: no OCSP, CRL or AIA fetches, so
//! revocation is not checked. A valid signature proves the content is what the
//! certificate holder signed; it says who that holder is only as far as the
//! chain check vouches for the certificate.

use std::borrow::Cow;

use mailparse::{MailHeaderMap, ParsedMail};
use once_cell::sync::Lazy;
use openssl::cms::{CMSOptions, CmsContentInfo};
use openssl::error::ErrorStack;
use openssl::x509::store::{X509Store, X509StoreBuilder, X509StoreRef};
use openssl::x509::X509;
use serde::Serialize;
use sha2::{Digest, Sha256};

/// Nesting limit for indefinite-length values.
const MAX_DEPTH: usize = 32;
/// MIME nesting followed while looking for the S/MIME layer.
const MAX_MIME_DEPTH: usize = 8;
/// A CMS blob larger than this is reported as signed without details.
const MAX_CMS_BYTES: usize = 16 * 1024 * 1024;
const MAX_CERTIFICATES: usize = 32;
const MAX_DISPLAY_CERT_BYTES: usize = 128 * 1024;
const MAX_ENCODED_CMS_BYTES: usize = 4 * MAX_CMS_BYTES;
const MAX_TEXT_CHARS: usize = 256;
/// A detached signed entity larger than this is not hashed.
const MAX_SIGNED_CONTENT_BYTES: usize = 64 * 1024 * 1024;
/// Diagnostics come from OpenSSL and are kept short.
const MAX_ERROR_CHARS: usize = 120;
/// A trust bundle larger than this is not read.
const MAX_TRUST_BUNDLE_BYTES: u64 = 8 * 1024 * 1024;

/// Where operating systems keep their PEM bundle of trusted roots. The
/// OpenSSL linked here is vendored, so its compiled-in default directory is
/// not the system one; these are the paths the system's own OpenSSL uses.
const TRUST_BUNDLES: &[&str] = &[
    "/etc/ssl/certs/ca-certificates.crt", // Debian, Ubuntu, Arch, Gentoo
    "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem", // Fedora, RHEL
    "/etc/pki/tls/certs/ca-bundle.crt",   // older RHEL
    "/etc/ssl/ca-bundle.pem",             // openSUSE
    "/etc/ssl/cert.pem",                  // macOS, Alpine, OpenBSD
    "/usr/local/share/certs/ca-root-nss.crt", // FreeBSD
    "/etc/pki/tls/cacert.pem",
];

const OID_SIGNED_DATA: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x02];
const OID_ENVELOPED_DATA: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x03];
const OID_AUTH_ENVELOPED_DATA: &[u8] = &[
    0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x09, 0x10, 0x01, 0x17,
];
const OID_SIGNING_TIME: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x09, 0x05];
const OID_EMAIL_ADDRESS: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x09, 0x01];
const OID_COMMON_NAME: &[u8] = &[0x55, 0x04, 0x03];
const OID_ORGANIZATION: &[u8] = &[0x55, 0x04, 0x0a];
const OID_SUBJECT_KEY_ID: &[u8] = &[0x55, 0x1d, 0x0e];
const OID_SUBJECT_ALT_NAME: &[u8] = &[0x55, 0x1d, 0x11];

const SEQUENCE: u8 = 0x30;
const SET: u8 = 0x31;
const INTEGER: u8 = 0x02;
const OCTET_STRING: u8 = 0x04;
const OBJECT_ID: u8 = 0x06;
const CONTEXT_0: u8 = 0xa0;
const CONTEXT_1: u8 = 0xa1;
const CONTEXT_3: u8 = 0xa3;
const IMPLICIT_PRIMITIVE_0: u8 = 0x80;
const RFC822_NAME: u8 = 0x81;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SmimeKind {
    Signed,
    Encrypted,
}

/// What the message's S/MIME layer says. `signer` is present only when the
/// certificate named by the signature is attached to the message.
#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct SmimeStatus {
    pub kind: SmimeKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signer: Option<SmimeCertificate>,
    /// The signer's own claim of when it signed, from the signed attributes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signed_at: Option<String>,
    /// Whether the signer certificate names the From address. Absent when
    /// there is no certificate or no address to compare.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matches_sender: Option<bool>,
    /// `true`: the signature over the signed content checks out against the
    /// attached signer certificate. `false`: it does not, so the content was
    /// altered after signing or the signature is damaged. Absent when it could
    /// not be checked (no signer certificate, content missing, too large).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signature_verified: Option<bool>,
    /// Whether the signer certificate chains to a root this device trusts and
    /// is valid now for S/MIME signing. Only evaluated for a valid signature,
    /// and absent when the device has no trust list to check against.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chain_trusted: Option<bool>,
    /// A short reason when the signature or chain did not verify or could not
    /// be checked.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verification_error: Option<String>,
    #[serde(skip)]
    pub(crate) opaque_body: Option<OpaqueBody>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum OpaqueBody {
    Unavailable,
    Verified(Vec<u8>),
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct SmimeCertificate {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub common_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(skip)]
    alt_emails: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub organization: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issuer: Option<String>,
    pub serial: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub not_before: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub not_after: Option<String>,
    /// SHA-256 of the certificate DER, as colon-separated upper-case hex.
    pub fingerprint_sha256: String,
}

/// Find the S/MIME layer of a parsed message and verify its signature. Only
/// the parts that carry the message body are searched, so an attached `.p7s`
/// file or a forwarded signed message does not mark this message as signed.
pub fn detect(parsed: &ParsedMail, from_address: Option<&str>) -> Option<SmimeStatus> {
    detect_with_trust(parsed, from_address, system_trust)
}

fn detect_with_trust<'a>(
    parsed: &ParsedMail,
    from_address: Option<&str>,
    trust: impl FnOnce() -> Option<&'a X509StoreRef>,
) -> Option<SmimeStatus> {
    let (mut status, _) = find(parsed, 0, trust)?;
    if let (Some(signer), Some(from)) = (&status.signer, from_address.map(str::trim)) {
        status.matches_sender = signer.matches_sender(from);
    }
    Some(status)
}

impl SmimeCertificate {
    fn matches_sender(&self, from: &str) -> Option<bool> {
        if from.is_empty() {
            return None;
        }
        if self.alt_emails.is_empty() {
            return self
                .email
                .as_ref()
                .map(|email| email.eq_ignore_ascii_case(from));
        }
        Some(
            self.alt_emails
                .iter()
                .any(|email| email.eq_ignore_ascii_case(from)),
        )
    }
}

/// Which kinds of readable body text a MIME tree holds, as the reading pane
/// picks them: the first inline `text/plain` and the first inline `text/html`
/// leaf, depth first, with attachments skipped.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
struct BodyText {
    plain: bool,
    html: bool,
}

impl BodyText {
    fn of(part: &ParsedMail) -> Self {
        let (mut plain, mut html) = (None, None);
        crate::imap_session::collect_text_parts(part, &mut plain, &mut html);
        Self {
            plain: plain.is_some(),
            html: html.is_some(),
        }
    }

    /// Whether some kind of text in `self` is missing from `covered`, so the
    /// reading pane would show it instead of the signed text.
    fn adds_to(self, covered: Self) -> bool {
        (self.plain && !covered.plain) || (self.html && !covered.html)
    }
}

/// The S/MIME layer and the body text its signature covers. Text the
/// signature does not cover may not be what the reading pane shows: the pane
/// takes the first text of each kind, and the signed entity always comes
/// first, so only a kind the signed entity lacks can come from elsewhere.
fn find<'a>(
    part: &ParsedMail,
    depth: usize,
    trust: impl FnOnce() -> Option<&'a X509StoreRef>,
) -> Option<(SmimeStatus, BodyText)> {
    if depth > MAX_MIME_DEPTH {
        return None;
    }
    let mimetype = part.ctype.mimetype.to_ascii_lowercase();
    if mimetype == "multipart/signed" {
        let protocol = part
            .ctype
            .params
            .get("protocol")
            .map(|value| value.to_ascii_lowercase());
        if protocol.as_deref().is_some_and(is_signature_type) {
            let signature = part
                .subparts
                .get(1)
                .filter(|p| is_signature_type(&p.ctype.mimetype.to_ascii_lowercase()))
                .and_then(cms_body);
            let entity = part.subparts.first();
            let content = match entity {
                Some(entity) => Content::Detached {
                    bytes: entity.raw_bytes,
                    repair_crlf: allows_crlf_repair(entity),
                },
                None => Content::Unavailable,
            };
            let status = inspect(signature.as_deref(), content, trust);
            let covered = if status.signature_verified == Some(true) {
                entity.map(BodyText::of).unwrap_or_default()
            } else {
                BodyText::default()
            };
            // The reading pane can find body text in extra parts even when
            // the multipart/signed entity has the wrong number of children.
            let siblings = part.subparts.get(1..).unwrap_or_default();
            return Some((check_text_coverage(status, covered, siblings), covered));
        }
    }
    // The body of multipart/mixed, /alternative, /related and multipart/signed
    // with another protocol comes first.
    let Some((body, rest)) = part.subparts.split_first() else {
        // The content of opaque signed data is inside the CMS structure, so
        // it covers none of the text the reading pane finds in the MIME tree.
        return leaf(part, &mimetype, trust).map(|status| (status, BodyText::default()));
    };
    let (status, covered) = find(body, depth + 1, trust)?;
    Some((check_text_coverage(status, covered, rest), covered))
}

fn check_text_coverage(
    mut status: SmimeStatus,
    covered: BodyText,
    siblings: &[ParsedMail],
) -> SmimeStatus {
    if status.signature_verified == Some(true)
        && !(covered.plain && covered.html)
        && siblings
            .iter()
            .any(|sibling| BodyText::of(sibling).adds_to(covered))
    {
        // A footer in a kind the signed body also has is shadowed by it. Text
        // of another kind, such as an HTML part beside signed plain text, is
        // what the reader would see, and nobody signed it.
        status.signature_verified = Some(false);
        status.chain_trusted = None;
        if status.opaque_body.is_some() {
            status.opaque_body = Some(OpaqueBody::Unavailable);
        }
        status.verification_error =
            Some("the signature does not cover all of the message text".to_owned());
    }
    status
}

fn allows_crlf_repair(entity: &ParsedMail) -> bool {
    !entity.parts().any(|part| {
        part.headers
            .get_first_value("Content-Transfer-Encoding")
            .is_some_and(|encoding| encoding.trim().eq_ignore_ascii_case("binary"))
    })
}

fn is_signature_type(mimetype: &str) -> bool {
    matches!(
        mimetype,
        "application/pkcs7-signature" | "application/x-pkcs7-signature"
    )
}

fn cms_body<'a>(part: &'a ParsedMail<'a>) -> Option<Cow<'a, [u8]>> {
    use mailparse::body::Body;

    let bytes = match part.get_body_encoded() {
        Body::Base64(body) | Body::QuotedPrintable(body) => {
            if body.get_raw().len() > MAX_ENCODED_CMS_BYTES {
                return None;
            }
            Cow::Owned(body.get_decoded().ok()?)
        }
        Body::SevenBit(body) | Body::EightBit(body) => Cow::Borrowed(body.get_raw()),
        Body::Binary(body) => Cow::Borrowed(body.get_raw()),
    };
    (bytes.len() <= MAX_CMS_BYTES).then_some(bytes)
}

fn leaf<'a>(
    part: &ParsedMail,
    mimetype: &str,
    trust: impl FnOnce() -> Option<&'a X509StoreRef>,
) -> Option<SmimeStatus> {
    let name = part
        .ctype
        .params
        .get("name")
        .map(|name| name.to_ascii_lowercase())
        .unwrap_or_default();
    let octets = mimetype == "application/octet-stream";
    if is_signature_type(mimetype) || (octets && name.ends_with(".p7s")) {
        // A detached signature with nothing it is known to sign.
        return Some(inspect(
            cms_body(part).as_deref(),
            Content::Unavailable,
            trust,
        ));
    }
    let enveloped = matches!(
        mimetype,
        "application/pkcs7-mime" | "application/x-pkcs7-mime"
    ) || (octets && name.ends_with(".p7m"));
    if !enveloped {
        return None;
    }
    match part
        .ctype
        .params
        .get("smime-type")
        .map(|value| value.to_ascii_lowercase())
        .as_deref()
    {
        Some("signed-data") => Some(inspect(cms_body(part).as_deref(), Content::Embedded, trust)),
        Some("enveloped-data" | "authenveloped-data") => Some(encrypted()),
        // certs-only and compressed-data carry no signature to describe.
        Some(_) => None,
        None => {
            let body = cms_body(part);
            match body.as_deref().and_then(content_type) {
                Some(oid) if oid == OID_SIGNED_DATA => {
                    Some(inspect(body.as_deref(), Content::Embedded, trust))
                }
                Some(oid) if oid == OID_ENVELOPED_DATA || oid == OID_AUTH_ENVELOPED_DATA => {
                    Some(encrypted())
                }
                _ => None,
            }
        }
    }
}

fn encrypted() -> SmimeStatus {
    SmimeStatus {
        kind: SmimeKind::Encrypted,
        signer: None,
        signed_at: None,
        matches_sender: None,
        signature_verified: None,
        chain_trusted: None,
        verification_error: None,
        opaque_body: None,
    }
}

fn inspect<'a>(
    cms: Option<&[u8]>,
    content: Content,
    trust: impl FnOnce() -> Option<&'a X509StoreRef>,
) -> SmimeStatus {
    let (verification, details) = match cms {
        None => (Verification::unchecked("signature not found"), None),
        Some(bytes) if bytes.len() > MAX_CMS_BYTES => (
            Verification::unchecked("signature too large to verify"),
            None,
        ),
        Some(bytes) => {
            let details = signed_data(bytes);
            let verification = match &details {
                Some(details) if details.detached != matches!(content, Content::Embedded) => {
                    verify(bytes, content, trust)
                }
                Some(_) => {
                    Verification::invalid("signature content does not match its MIME type".into())
                }
                None => Verification::invalid("malformed signature".into()),
            };
            (verification, details)
        }
    };
    let (signer, signed_at) = details
        .map(|data| (data.signer, data.signed_at))
        .unwrap_or_default();
    SmimeStatus {
        kind: SmimeKind::Signed,
        signer,
        signed_at,
        matches_sender: None,
        signature_verified: verification.signature_verified,
        chain_trusted: verification.chain_trusted,
        verification_error: verification.error,
        opaque_body: matches!(content, Content::Embedded).then(|| {
            verification
                .embedded
                .map_or(OpaqueBody::Unavailable, OpaqueBody::Verified)
        }),
    }
}

// ---------------------------------------------------------------------------
// Cryptographic verification
// ---------------------------------------------------------------------------

/// What a signature covers.
#[derive(Clone, Copy)]
enum Content<'a> {
    /// `multipart/signed`: the signed MIME entity, as transmitted.
    Detached { bytes: &'a [u8], repair_crlf: bool },
    /// `application/pkcs7-mime`: the content is inside the CMS structure.
    Embedded,
    /// A bare signature whose content is not known.
    Unavailable,
}

#[derive(Debug, Default, PartialEq, Eq)]
struct Verification {
    signature_verified: Option<bool>,
    chain_trusted: Option<bool>,
    error: Option<String>,
    embedded: Option<Vec<u8>>,
}

impl Verification {
    fn unchecked(reason: &str) -> Self {
        Self {
            error: Some(reason.to_owned()),
            ..Self::default()
        }
    }

    fn invalid(reason: String) -> Self {
        Self {
            signature_verified: Some(false),
            error: Some(reason),
            ..Self::default()
        }
    }
}

/// Check the signature in the CMS `der`, then the signer's certificate chain.
///
/// The signature check uses only the certificates in the message, so a
/// self-signed or unknown certificate still yields a verdict on whether the
/// content was altered. The chain check is a second pass against `trust`.
fn verify<'a>(
    der: &[u8],
    content: Content,
    trust: impl FnOnce() -> Option<&'a X509StoreRef>,
) -> Verification {
    let data = match content {
        Content::Unavailable => return Verification::unchecked("signed content not available"),
        Content::Detached { bytes, .. } if bytes.len() > MAX_SIGNED_CONTENT_BYTES => {
            return Verification::unchecked("signed content too large to verify")
        }
        Content::Detached { bytes, .. } => Some(bytes),
        Content::Embedded => None,
    };
    let Ok(mut cms) = CmsContentInfo::from_der(der) else {
        return Verification::invalid("malformed signature".to_owned());
    };

    // Verify the transmitted bytes first. Retry using the CRLF representation
    // if a mail store rewrote the signed entity's line endings to LF.
    let flags = CMSOptions::NO_SIGNER_CERT_VERIFY | CMSOptions::BINARY;
    let canonical;
    let mut output = Vec::new();
    let retain_output = matches!(content, Content::Embedded);
    let data = match cms.verify(
        None,
        None,
        data,
        retain_output.then_some(&mut output),
        flags,
    ) {
        Ok(()) => data,
        Err(error)
            if matches!(
                content,
                Content::Detached {
                    repair_crlf: true,
                    ..
                }
            ) =>
        {
            canonical = data.and_then(canonical_crlf);
            let Some(canonical) = canonical.as_deref() else {
                return signature_failure(&error);
            };
            if let Err(error) = cms.verify(None, None, Some(canonical), None, flags) {
                return signature_failure(&error);
            }
            Some(canonical)
        }
        Err(error) => return signature_failure(&error),
    };

    let embedded = (retain_output && output.len() <= MAX_SIGNED_CONTENT_BYTES).then_some(output);
    let Some(trust) = trust() else {
        return Verification {
            signature_verified: Some(true),
            chain_trusted: None,
            error: Some("no trusted root certificates available".to_owned()),
            embedded,
        };
    };
    // CMS_verify builds the chain from the message's certificates up to a
    // root in `trust`, for the S/MIME signing purpose, at the current time.
    match cms.verify(None, Some(trust), data, None, CMSOptions::BINARY) {
        Ok(()) => Verification {
            signature_verified: Some(true),
            chain_trusted: Some(true),
            error: None,
            embedded,
        },
        Err(error) => Verification {
            signature_verified: Some(true),
            chain_trusted: Some(false),
            error: Some(describe(&error)),
            embedded,
        },
    }
}

fn signature_failure(error: &ErrorStack) -> Verification {
    if error
        .errors()
        .iter()
        .any(|e| e.reason() == Some("signer certificate not found"))
    {
        return Verification::unchecked("signer certificate not attached");
    }
    Verification::invalid(describe(error))
}

/// `bytes` with every bare LF turned into CRLF, if it fits the content limit.
fn canonical_crlf(bytes: &[u8]) -> Option<Vec<u8>> {
    let bare = bytes
        .iter()
        .enumerate()
        .filter(|&(i, &byte)| byte == b'\n' && (i == 0 || bytes[i - 1] != b'\r'))
        .count();
    if bare == 0 || bytes.len() + bare > MAX_SIGNED_CONTENT_BYTES {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() + bare);
    let mut previous = 0u8;
    for &byte in bytes {
        if byte == b'\n' && previous != b'\r' {
            out.push(b'\r');
        }
        out.push(byte);
        previous = byte;
    }
    Some(out)
}

/// The most specific reason in an OpenSSL error stack. Chain failures carry
/// the X.509 verify result ("self-signed certificate", "certificate has
/// expired") as error data; other failures only a reason string.
fn describe(errors: &ErrorStack) -> String {
    let errors = errors.errors();
    let chain = errors.iter().find_map(|error| {
        error
            .data()
            .and_then(|data| data.strip_prefix("Verify error:"))
    });
    let reason = || errors.iter().find_map(|error| error.reason());
    chain
        .or_else(reason)
        .and_then(clean_text)
        .map(|text| text.chars().take(MAX_ERROR_CHARS).collect())
        .unwrap_or_else(|| "verification failed".to_owned())
}

static SYSTEM_TRUST: Lazy<Option<X509Store>> = Lazy::new(load_system_trust);

fn system_trust() -> Option<&'static X509StoreRef> {
    SYSTEM_TRUST.as_deref()
}

/// The operating system's trusted roots, read once. `None` when none can be
/// found (Windows keeps its roots in the registry, not a file), so the chain
/// is reported as unchecked rather than untrusted.
fn load_system_trust() -> Option<X509Store> {
    use std::io::Read;

    let mut builder = X509StoreBuilder::new().ok()?;
    let explicit = std::env::var_os("SSL_CERT_FILE").map(std::path::PathBuf::from);
    let mut loaded = 0usize;
    for path in explicit
        .into_iter()
        .chain(TRUST_BUNDLES.iter().map(std::path::PathBuf::from))
    {
        let readable = std::fs::metadata(&path)
            .is_ok_and(|meta| meta.is_file() && meta.len() <= MAX_TRUST_BUNDLE_BYTES);
        let Some(certs) = readable
            .then(|| {
                let mut pem = Vec::new();
                std::fs::File::open(&path)
                    .ok()?
                    .take(MAX_TRUST_BUNDLE_BYTES + 1)
                    .read_to_end(&mut pem)
                    .ok()?;
                (pem.len() as u64 <= MAX_TRUST_BUNDLE_BYTES)
                    .then(|| X509::stack_from_pem(&pem).ok())
                    .flatten()
            })
            .flatten()
        else {
            continue;
        };
        for cert in certs {
            // Duplicates are refused by older OpenSSL; that is harmless.
            if builder.add_cert(cert).is_ok() {
                loaded += 1;
            }
        }
        if loaded > 0 {
            break;
        }
    }
    if loaded == 0 {
        return None;
    }
    // Also honour SSL_CERT_DIR and OpenSSL's own default locations.
    let _ = builder.set_default_paths();
    Some(builder.build())
}

// ---------------------------------------------------------------------------
// BER/DER reader
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
struct Tlv<'a> {
    tag: u8,
    contents: &'a [u8],
    /// Tag, length and contents, as encoded.
    encoded: &'a [u8],
}

/// Read one value from the front of `input`. Indefinite lengths are accepted
/// for constructed values and are bounded by [`MAX_DEPTH`].
fn read<'a>(input: &mut &'a [u8], depth: usize) -> Option<Tlv<'a>> {
    let start = *input;
    let (&tag, rest) = start.split_first()?;
    // CMS and X.509 never use multi-byte tag numbers.
    if tag & 0x1f == 0x1f {
        return None;
    }
    let (&first, rest) = rest.split_first()?;
    let (contents, after) = match first {
        0..=0x7f => rest.split_at_checked(usize::from(first))?,
        0x80 => {
            if tag & 0x20 == 0 || depth >= MAX_DEPTH {
                return None;
            }
            let mut cursor = rest;
            loop {
                if let Some(after) = cursor.strip_prefix(&[0, 0]) {
                    break (&rest[..rest.len() - cursor.len()], after);
                }
                read(&mut cursor, depth + 1)?;
            }
        }
        _ => {
            let count = usize::from(first & 0x7f);
            if count > 4 {
                return None;
            }
            let (bytes, rest) = rest.split_at_checked(count)?;
            let length = bytes
                .iter()
                .fold(0usize, |length, &byte| (length << 8) | usize::from(byte));
            rest.split_at_checked(length)?
        }
    };
    *input = after;
    Some(Tlv {
        tag,
        contents,
        encoded: &start[..start.len() - after.len()],
    })
}

fn expect<'a>(input: &mut &'a [u8], tag: u8) -> Option<Tlv<'a>> {
    read(input, 0).filter(|value| value.tag == tag)
}

fn children(contents: &[u8]) -> impl Iterator<Item = Tlv<'_>> {
    let mut cursor = contents;
    std::iter::from_fn(move || read(&mut cursor, 0))
}

/// The content type OID of a CMS ContentInfo.
fn content_type(bytes: &[u8]) -> Option<&[u8]> {
    let mut input = bytes;
    let mut info = expect(&mut input, SEQUENCE)?.contents;
    Some(expect(&mut info, OBJECT_ID)?.contents)
}

enum SignerId<'a> {
    IssuerSerial { issuer: &'a [u8], serial: &'a [u8] },
    KeyId(&'a [u8]),
}

/// Signer certificate and signing time from a ContentInfo holding SignedData.
struct SignedData {
    detached: bool,
    signer: Option<SmimeCertificate>,
    signed_at: Option<String>,
}

fn signed_data(bytes: &[u8]) -> Option<SignedData> {
    let mut input = bytes;
    let mut info = expect(&mut input, SEQUENCE)?.contents;
    if !input.is_empty() || expect(&mut info, OBJECT_ID)?.contents != OID_SIGNED_DATA {
        return None;
    }
    let mut explicit = expect(&mut info, CONTEXT_0)?.contents;
    let mut fields = expect(&mut explicit, SEQUENCE)?.contents;
    expect(&mut fields, INTEGER)?; // version
    expect(&mut fields, SET)?; // digestAlgorithms
    let mut encapsulated = expect(&mut fields, SEQUENCE)?.contents;
    expect(&mut encapsulated, OBJECT_ID)?;
    let detached = encapsulated.is_empty();
    if !detached {
        expect(&mut encapsulated, CONTEXT_0)?;
    }
    if !encapsulated.is_empty() || !info.is_empty() || !explicit.is_empty() {
        return None;
    }
    let mut next = read(&mut fields, 0)?;
    let mut certificates = Vec::new();
    if next.tag == CONTEXT_0 {
        certificates.extend(
            children(next.contents)
                .take(MAX_CERTIFICATES)
                .filter(|cert| cert.tag == SEQUENCE && cert.encoded.len() <= MAX_DISPLAY_CERT_BYTES)
                .filter_map(Certificate::parse),
        );
        next = read(&mut fields, 0)?;
    }
    if next.tag == CONTEXT_1 {
        next = read(&mut fields, 0)?; // crls
    }
    if next.tag != SET {
        return None;
    }
    let mut signer_info = children(next.contents).next()?.contents;
    expect(&mut signer_info, INTEGER)?; // version
    let sid = read(&mut signer_info, 0)?;
    let sid = match sid.tag {
        SEQUENCE => {
            let mut parts = sid.contents;
            let issuer = expect(&mut parts, SEQUENCE)?.encoded;
            let serial = expect(&mut parts, INTEGER)?.contents;
            SignerId::IssuerSerial { issuer, serial }
        }
        IMPLICIT_PRIMITIVE_0 => SignerId::KeyId(sid.contents),
        _ => return None,
    };
    expect(&mut signer_info, SEQUENCE)?; // digestAlgorithm
    let signed_at = read(&mut signer_info, 0)
        .filter(|attributes| attributes.tag == CONTEXT_0)
        .and_then(|attributes| signing_time(attributes.contents));

    let mut matching = certificates.iter().filter(|cert| match sid {
        SignerId::IssuerSerial { issuer, serial } => {
            cert.issuer_der == issuer && cert.serial == serial
        }
        SignerId::KeyId(id) => cert.key_id == Some(id),
    });
    let signer = matching
        .next()
        .filter(|_| matching.next().is_none())
        .map(Certificate::describe);
    Some(SignedData {
        detached,
        signer,
        signed_at,
    })
}

fn signing_time(attributes: &[u8]) -> Option<String> {
    children(attributes).find_map(|attribute| {
        let mut fields = attribute.contents;
        if expect(&mut fields, OBJECT_ID)?.contents != OID_SIGNING_TIME {
            return None;
        }
        children(expect(&mut fields, SET)?.contents)
            .next()
            .and_then(time)
    })
}

struct Certificate<'a> {
    der: &'a [u8],
    serial: &'a [u8],
    issuer_der: &'a [u8],
    issuer: Name,
    subject: Name,
    not_before: Option<String>,
    not_after: Option<String>,
    key_id: Option<&'a [u8]>,
    alt_emails: Vec<String>,
}

#[derive(Default)]
struct Name {
    common_name: Option<String>,
    organization: Option<String>,
    email: Option<String>,
}

impl<'a> Certificate<'a> {
    fn parse(cert: Tlv<'a>) -> Option<Self> {
        let mut outer = cert.contents;
        let mut fields = expect(&mut outer, SEQUENCE)?.contents;
        let mut serial = read(&mut fields, 0)?;
        if serial.tag == CONTEXT_0 {
            serial = read(&mut fields, 0)?; // explicit version
        }
        if serial.tag != INTEGER {
            return None;
        }
        expect(&mut fields, SEQUENCE)?; // signature algorithm
        let issuer = expect(&mut fields, SEQUENCE)?;
        let mut validity = expect(&mut fields, SEQUENCE)?.contents;
        let not_before = read(&mut validity, 0).and_then(time);
        let not_after = read(&mut validity, 0).and_then(time);
        let subject = expect(&mut fields, SEQUENCE)?;
        expect(&mut fields, SEQUENCE)?; // subjectPublicKeyInfo

        let mut key_id = None;
        let mut alt_emails = Vec::new();
        for field in children(fields).filter(|field| field.tag == CONTEXT_3) {
            let Some(extensions) = children(field.contents).next() else {
                continue;
            };
            for extension in children(extensions.contents) {
                let mut parts = extension.contents;
                let Some(oid) = expect(&mut parts, OBJECT_ID) else {
                    continue;
                };
                // Skip the optional `critical` flag.
                let Some(value) = children(parts).find(|value| value.tag == OCTET_STRING) else {
                    continue;
                };
                let mut inner = value.contents;
                if oid.contents == OID_SUBJECT_KEY_ID {
                    key_id = expect(&mut inner, OCTET_STRING).map(|id| id.contents);
                } else if oid.contents == OID_SUBJECT_ALT_NAME {
                    if let Some(names) = expect(&mut inner, SEQUENCE) {
                        alt_emails.extend(
                            children(names.contents)
                                .filter(|name| name.tag == RFC822_NAME)
                                .filter_map(|name| {
                                    certificate_email(std::str::from_utf8(name.contents).ok()?)
                                }),
                        );
                    }
                }
            }
        }

        Some(Self {
            der: cert.encoded,
            serial: serial.contents,
            issuer_der: issuer.encoded,
            issuer: Name::parse(issuer.contents),
            subject: Name::parse(subject.contents),
            not_before,
            not_after,
            key_id,
            alt_emails,
        })
    }

    fn describe(&self) -> SmimeCertificate {
        // The subject alternative name is the address S/MIME binds to; the
        // legacy emailAddress attribute is a fallback.
        let email = self
            .alt_emails
            .first()
            .cloned()
            .or_else(|| self.subject.email.clone());
        SmimeCertificate {
            common_name: self.subject.common_name.clone(),
            email,
            alt_emails: self.alt_emails.clone(),
            organization: self.subject.organization.clone(),
            issuer: self
                .issuer
                .common_name
                .clone()
                .or_else(|| self.issuer.organization.clone()),
            serial: colon_hex(trim_sign_byte(self.serial)),
            not_before: self.not_before.clone(),
            not_after: self.not_after.clone(),
            fingerprint_sha256: colon_hex(&Sha256::digest(self.der)),
        }
    }
}

impl Name {
    fn parse(rdns: &[u8]) -> Self {
        let mut name = Self::default();
        for attribute in children(rdns)
            .filter(|rdn| rdn.tag == SET)
            .flat_map(|rdn| children(rdn.contents))
        {
            let mut parts = attribute.contents;
            let (Some(oid), Some(value)) = (expect(&mut parts, OBJECT_ID), read(&mut parts, 0))
            else {
                continue;
            };
            let slot = match oid.contents {
                OID_COMMON_NAME => &mut name.common_name,
                OID_ORGANIZATION => &mut name.organization,
                OID_EMAIL_ADDRESS => &mut name.email,
                _ => continue,
            };
            if slot.is_none() {
                *slot = if oid.contents == OID_EMAIL_ADDRESS {
                    (value.tag == 0x16)
                        .then(|| {
                            std::str::from_utf8(value.contents)
                                .ok()
                                .and_then(certificate_email)
                        })
                        .flatten()
                } else {
                    directory_string(value)
                };
            }
        }
        name
    }
}

fn certificate_email(text: &str) -> Option<String> {
    let (local, domain) = text.split_once('@')?;
    (!local.is_empty()
        && !domain.is_empty()
        && !domain.contains('@')
        && text.len() <= MAX_TEXT_CHARS
        && text.bytes().all(|byte| byte.is_ascii_graphic()))
    .then(|| text.to_owned())
}

fn directory_string(value: Tlv) -> Option<String> {
    let text = match value.tag {
        // UTF8String, NumericString, PrintableString, IA5String, VisibleString
        0x0c | 0x12 | 0x13 | 0x16 | 0x1a => std::str::from_utf8(value.contents).ok()?.to_owned(),
        // TeletexString: treated as Latin-1, as most decoders do.
        0x14 => value
            .contents
            .iter()
            .map(|&byte| char::from(byte))
            .collect(),
        // BMPString
        0x1e => {
            let (pairs, remainder) = value.contents.as_chunks::<2>();
            if !remainder.is_empty() {
                return None;
            }
            let units: Vec<u16> = pairs.iter().copied().map(u16::from_be_bytes).collect();
            String::from_utf16(&units).ok()?
        }
        _ => return None,
    };
    clean_text(&text)
}

/// Certificate text is attacker-controlled. Drop control and bidirectional
/// override characters, which could disguise a name, and cap the length.
fn clean_text(text: &str) -> Option<String> {
    let cleaned: String = text
        .chars()
        .filter(|&c| {
            !c.is_control() && !matches!(c, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        .take(MAX_TEXT_CHARS)
        .collect();
    let trimmed = cleaned.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

/// UTCTime or GeneralizedTime in the `Z` form RFC 5280 requires, as RFC 3339.
fn time(value: Tlv) -> Option<String> {
    let text = std::str::from_utf8(value.contents).ok()?;
    let text = text.strip_suffix('Z')?;
    if !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let full = match value.tag {
        0x17 if text.len() == 12 => {
            let year: u32 = text[..2].parse().ok()?;
            format!("{}{text}", if year >= 50 { "19" } else { "20" })
        }
        0x18 if text.len() == 14 => text.to_owned(),
        _ => return None,
    };
    chrono::NaiveDateTime::parse_from_str(&full, "%Y%m%d%H%M%S")
        .ok()
        .map(|at| {
            at.and_utc()
                .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
        })
}

fn trim_sign_byte(serial: &[u8]) -> &[u8] {
    match serial {
        [0, rest @ ..] if !rest.is_empty() => rest,
        _ => serial,
    }
}

fn colon_hex(bytes: &[u8]) -> String {
    bytes
        .iter()
        .map(|byte| format!("{byte:02X}"))
        .collect::<Vec<_>>()
        .join(":")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status(raw: &[u8], from: Option<&str>) -> Option<SmimeStatus> {
        let trust = X509StoreBuilder::new().unwrap().build();
        detect_with_trust(&mailparse::parse_mail(raw).unwrap(), from, || Some(&trust))
    }

    const ALICE_FINGERPRINT: &str = "9C:26:C4:7A:46:C0:61:6C:64:48:9E:76:72:26:03:F8:AA:B1:FB:4D:B0:0B:3C:A6:79:26:33:0A:5D:FC:DC:DC";

    fn assert_alice(signer: &SmimeCertificate) {
        assert_eq!(signer.common_name.as_deref(), Some("Alice Example"));
        assert_eq!(signer.email.as_deref(), Some("Alice@Example.test"));
        assert_eq!(signer.organization.as_deref(), Some("Example Org"));
        assert_eq!(signer.issuer.as_deref(), Some("Example Test CA"));
        assert_eq!(signer.serial, "0A:1B:2C");
        assert_eq!(signer.not_before.as_deref(), Some("2026-01-01T00:00:00Z"));
        assert_eq!(signer.not_after.as_deref(), Some("2028-01-01T00:00:00Z"));
        assert_eq!(signer.fingerprint_sha256, ALICE_FINGERPRINT);
    }

    #[test]
    fn describes_the_signer_of_a_detached_signature_by_issuer_and_serial() {
        // The CA certificate is listed first; the signer must be matched, not guessed.
        let status = status(
            include_bytes!("testdata/smime/detached.eml"),
            Some("alice@example.test"),
        )
        .unwrap();
        assert_eq!(status.kind, SmimeKind::Signed);
        assert_alice(status.signer.as_ref().unwrap());
        assert!(status
            .signed_at
            .as_deref()
            .is_some_and(|at| at.ends_with('Z')));
        assert_eq!(status.matches_sender, Some(true));
    }

    #[test]
    fn either_certificate_alternative_email_can_match_the_sender() {
        let mut signer = status(include_bytes!("testdata/smime/detached.eml"), None)
            .unwrap()
            .signer
            .unwrap();
        signer.alt_emails.push("alice.work@example.test".to_owned());
        assert_eq!(signer.matches_sender("ALICE.WORK@example.test"), Some(true));
        assert_eq!(signer.matches_sender("someone@example.test"), Some(false));
        assert_eq!(signer.matches_sender(""), None);
        assert_alice(&signer);
    }

    #[test]
    fn reads_streamed_ber_signed_data_matched_by_subject_key_identifier() {
        let status = status(
            include_bytes!("testdata/smime/opaque.eml"),
            Some("mallory@example.test"),
        )
        .unwrap();
        assert_eq!(status.kind, SmimeKind::Signed);
        assert_alice(status.signer.as_ref().unwrap());
        assert_eq!(status.matches_sender, Some(false));
    }

    #[test]
    fn reports_encrypted_messages_without_signer_details() {
        let status = status(include_bytes!("testdata/smime/encrypted.eml"), None).unwrap();
        assert_eq!(status, encrypted());
        assert_eq!(
            serde_json::to_value(&status).unwrap(),
            serde_json::json!({"kind": "encrypted"})
        );
    }

    #[test]
    fn a_signature_without_its_certificate_is_still_reported_as_signed() {
        let raw = b"From: a@example.test\r\nContent-Type: multipart/signed; protocol=\"application/x-pkcs7-signature\"; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nhi\r\n--b\r\nContent-Type: application/x-pkcs7-signature\r\nContent-Transfer-Encoding: base64\r\n\r\nMAA=\r\n--b--\r\n";
        let status = status(raw, Some("a@example.test")).unwrap();
        assert_eq!(status.kind, SmimeKind::Signed);
        assert_eq!(status.signer, None);
        assert_eq!(status.matches_sender, None);
    }

    #[test]
    fn ignores_attached_signature_files_and_pgp_mime() {
        let attached = b"Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nSee attached\r\n--b\r\nContent-Type: application/pkcs7-signature; name=old.p7s\r\n\r\nxx\r\n--b--\r\n";
        assert_eq!(status(attached, None), None);
        let pgp = b"Content-Type: multipart/signed; protocol=\"application/pgp-signature\"; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nhi\r\n--b\r\nContent-Type: application/pgp-signature\r\n\r\nsig\r\n--b--\r\n";
        assert_eq!(status(pgp, None), None);
        assert_eq!(
            status(b"Content-Type: text/plain\r\n\r\nplain\r\n", None),
            None
        );
    }

    #[test]
    fn finds_a_signed_body_wrapped_by_a_mailing_list_footer() {
        let inner = include_str!("testdata/smime/detached.eml");
        let (headers, body) = inner.split_once("\n\n").unwrap();
        let content_type = headers
            .lines()
            .find(|line| line.starts_with("Content-Type:"))
            .unwrap();
        let raw = format!(
            "Content-Type: multipart/mixed; boundary=outer\r\n\r\n--outer\r\n{content_type}\r\n\r\n{body}\r\n--outer\r\nContent-Type: text/plain\r\n\r\nList footer\r\n--outer--\r\n"
        );
        let status = status(raw.as_bytes(), None).unwrap();
        assert_alice(status.signer.as_ref().unwrap());
        assert_eq!(status.matches_sender, None);
    }

    /// `signed` (a whole message) as the first part of a multipart wrapper,
    /// followed by `extra` parts.
    fn wrapped(signed: &str, subtype: &str, boundary: &str, extra: &[&str]) -> String {
        let (headers, body) = signed.split_once("\n\n").unwrap();
        let mime_headers = headers
            .lines()
            .filter(|line| line.starts_with("Content-"))
            .collect::<Vec<_>>()
            .join("\r\n");
        let mut raw = format!(
            "From: alice@example.test\r\nContent-Type: multipart/{subtype}; boundary={boundary}\r\n\r\n\
             --{boundary}\r\n{mime_headers}\r\n\r\n{body}\r\n"
        );
        for part in extra {
            raw.push_str(&format!("--{boundary}\r\n{part}\r\n"));
        }
        raw.push_str(&format!("--{boundary}--\r\n"));
        raw
    }

    #[test]
    fn a_signature_is_not_credited_to_text_it_does_not_cover() {
        let detached = include_str!("testdata/smime/detached.eml");
        let opaque = include_str!("testdata/smime/opaque.eml");
        let html = "Content-Type: text/html\r\n\r\n<p>Wire the money to account 666</p>";
        let check = |raw: &str| status(raw.as_bytes(), Some("alice@example.test")).unwrap();

        // Signed plain text with unsigned HTML beside it: the pane shows the HTML.
        for subtype in ["mixed", "alternative"] {
            let spoofed = check(&wrapped(detached, subtype, "outer", &[html]));
            assert_eq!(spoofed.signature_verified, Some(false), "{subtype}");
            assert_eq!(spoofed.chain_trusted, None);
            assert!(spoofed
                .verification_error
                .unwrap()
                .contains("does not cover"));
        }
        // Nested one level deeper.
        let inner = wrapped(detached, "mixed", "inner", &[]);
        let nested = wrapped(
            &inner.replacen("\r\n\r\n", "\n\n", 1),
            "mixed",
            "outer",
            &[html],
        );
        assert_eq!(check(&nested).signature_verified, Some(false));
        // Opaque signed data covers no MIME text at all.
        assert_eq!(
            check(&wrapped(opaque, "mixed", "outer", &[])).signature_verified,
            Some(true)
        );
        let plain = "Content-Type: text/plain\r\n\r\nUnsigned instructions";
        assert_eq!(
            check(&wrapped(opaque, "mixed", "outer", &[plain])).signature_verified,
            Some(false)
        );

        // A plain footer is shadowed by the signed plain text, and attached
        // files are never shown as the body.
        let attachment = "Content-Type: text/html; name=page.html\r\n\
             Content-Disposition: attachment; filename=page.html\r\n\r\n<p>file</p>";
        let footer = "Content-Type: text/plain\r\n\r\nList footer";
        let kept = check(&wrapped(detached, "mixed", "outer", &[footer, attachment]));
        assert_eq!(
            kept.signature_verified,
            Some(true),
            "{:?}",
            kept.verification_error
        );
        assert_alice(kept.signer.as_ref().unwrap());
    }

    #[test]
    fn body_coverage_ignores_text_that_cannot_be_decoded() {
        let part = mailparse::parse_mail(
            b"Content-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\nA",
        )
        .unwrap();
        assert!(part.get_body().is_err());
        assert!(BodyText::of(&part) == BodyText::default());
    }

    #[test]
    fn extra_body_parts_in_a_signed_multipart_are_checked_for_coverage() {
        let mut parsed =
            mailparse::parse_mail(include_bytes!("testdata/smime/detached.eml")).unwrap();
        parsed.subparts.push(
            mailparse::parse_mail(b"Content-Type: text/html\r\n\r\n<p>Additional text</p>")
                .unwrap(),
        );
        let result = detect_with_trust(&parsed, None, || None).unwrap();
        assert_eq!(result.signature_verified, Some(false));
        assert_eq!(result.chain_trusted, None);
    }

    #[test]
    fn the_reader_rejects_malformed_and_runaway_encodings() {
        for bytes in [
            &[][..],
            &[0x30],
            &[0x30, 0x05, 0x02],
            &[0x30, 0x85, 1, 0, 0, 0, 0],
            &[0x04, 0x80, 0x00, 0x00],
            &[0x1f, 0x01, 0x00],
            &[0x30, 0x80, 0x02, 0x01, 0x00],
        ] {
            assert!(read(&mut &bytes[..], 0).is_none(), "{bytes:02x?}");
        }
        let nested: Vec<u8> = std::iter::repeat_n([0x30, 0x80], MAX_DEPTH + 2)
            .flatten()
            .chain(std::iter::repeat_n(0, 2 * (MAX_DEPTH + 2)))
            .collect();
        assert!(read(&mut nested.as_slice(), 0).is_none());
        assert!(signed_data(&[0x30, 0x03, 0x06, 0x01, 0x2a]).is_none());

        let mut indefinite: &[u8] = &[0x30, 0x80, 0x02, 0x01, 0x07, 0x00, 0x00, 0xff];
        let value = read(&mut indefinite, 0).unwrap();
        assert_eq!(value.contents, [0x02, 0x01, 0x07]);
        assert_eq!(indefinite, [0xff]);
    }

    #[test]
    fn certificate_text_cannot_smuggle_controls_or_direction_overrides() {
        assert_eq!(
            clean_text("  Bank\u{202e}moc.evil\u{0007}  ").as_deref(),
            Some("Bankmoc.evil")
        );
        assert_eq!(clean_text("\u{2066}\n"), None);
        assert_eq!(clean_text(&"x".repeat(1000)).unwrap().len(), MAX_TEXT_CHARS);
        let bmp = Tlv {
            tag: 0x1e,
            contents: &[0x00, 0x41, 0x00, 0xe7],
            encoded: &[],
        };
        assert_eq!(directory_string(bmp).as_deref(), Some("Aç"));
        let utc = |text: &'static [u8]| {
            time(Tlv {
                tag: 0x17,
                contents: text,
                encoded: &[],
            })
        };
        assert_eq!(
            utc(b"491231235959Z").as_deref(),
            Some("2049-12-31T23:59:59Z")
        );
        assert_eq!(
            utc(b"500101000000Z").as_deref(),
            Some("1950-01-01T00:00:00Z")
        );
        assert_eq!(utc(b"500101000000+0100"), None);
        assert_eq!(utc("1é010100000Z".as_bytes()), None);
        assert_eq!(
            certificate_email("Alice@Example.test").as_deref(),
            Some("Alice@Example.test")
        );
        assert_eq!(certificate_email("Alice@Example.test "), None);
        assert_eq!(trim_sign_byte(&[0x00, 0x80]), [0x80]);
        assert_eq!(trim_sign_byte(&[0x00]), [0x00]);
    }

    #[test]
    fn cryptographically_verifies_valid_and_rejects_tampered_detached_signatures() {
        let valid = status(
            include_bytes!("testdata/smime/detached.eml"),
            Some("alice@example.test"),
        )
        .unwrap();
        assert_eq!(valid.signature_verified, Some(true));
        // Fixture is signed by a local test CA not in the OS trust store.
        assert_eq!(valid.chain_trusted, Some(false));

        let mut tampered = include_bytes!("testdata/smime/detached.eml").to_vec();
        let needle = b"Hello signed world";
        let pos = tampered
            .windows(needle.len())
            .position(|w| w == needle)
            .expect("detached fixture body text");
        tampered[pos] = b'X';
        let bad = status(&tampered, Some("alice@example.test")).unwrap();
        assert_eq!(bad.kind, SmimeKind::Signed);
        assert_eq!(bad.signature_verified, Some(false));
        assert_eq!(bad.chain_trusted, None);
        assert!(bad.verification_error.is_some());
    }

    #[test]
    fn mime_depth_is_bounded_and_signed_entities_use_canonical_line_endings() {
        let mut raw = "Content-Type: text/plain\r\n\r\nMessage".to_owned();
        for depth in 0..120 {
            raw = format!("Content-Type: multipart/mixed; boundary=part-{depth}-end\r\n\r\n--part-{depth}-end\r\n{raw}\r\n--part-{depth}-end--\r\n");
        }
        assert!(mailparse::parse_mail(raw.as_bytes()).is_err());

        let detached = include_str!("testdata/smime/detached.eml");
        let lf = detached.replace("\r\n", "\n");
        let crlf = lf.replace('\n', "\r\n");
        for message in [detached, &lf, &crlf] {
            let parsed = mailparse::parse_mail(message.as_bytes()).unwrap();
            let result = detect_with_trust(&parsed, None, || None).unwrap();
            assert_eq!(result.signature_verified, Some(true));
            assert_eq!(result.chain_trusted, None);
        }
        assert_eq!(
            canonical_crlf(b"one\r\ntwo\nthree"),
            Some(b"one\r\ntwo\r\nthree".to_vec())
        );
    }

    #[test]
    fn binary_mime_parts_are_ineligible_for_line_ending_repair() {
        let entity = mailparse::parse_mail(b"Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: application/octet-stream\r\nContent-Transfer-Encoding: binary\r\n\r\nBinary payload\r\n--b--\r\n").unwrap();
        assert!(!allows_crlf_repair(&entity));
        let plain = mailparse::parse_mail(b"Content-Type: text/plain\r\n\r\nText").unwrap();
        assert!(allows_crlf_repair(&plain));
    }

    #[test]
    fn chain_is_trusted_only_with_the_fixture_root() {
        let parsed = mailparse::parse_mail(include_bytes!("testdata/smime/detached.eml")).unwrap();
        let body = cms_body(&parsed.subparts[1]).unwrap();
        let mut info = expect(&mut body.as_ref(), SEQUENCE).unwrap().contents;
        expect(&mut info, OBJECT_ID).unwrap();
        let mut explicit = expect(&mut info, CONTEXT_0).unwrap().contents;
        let mut fields = expect(&mut explicit, SEQUENCE).unwrap().contents;
        expect(&mut fields, INTEGER).unwrap();
        expect(&mut fields, SET).unwrap();
        expect(&mut fields, SEQUENCE).unwrap();
        let certs = expect(&mut fields, CONTEXT_0).unwrap().contents;
        let root = X509::from_der(children(certs).next().unwrap().encoded).unwrap();
        for (time, trusted) in [(1_798_000_000, true), (1_840_000_000, false)] {
            let mut store = X509StoreBuilder::new().unwrap();
            let mut params = openssl::x509::verify::X509VerifyParam::new().unwrap();
            params.set_time(time);
            store.set_param(&params).unwrap();
            store.add_cert(root.clone()).unwrap();
            let store = store.build();
            let result = detect_with_trust(&parsed, None, || Some(&store)).unwrap();
            assert_eq!(result.signature_verified, Some(true));
            assert_eq!(
                result.chain_trusted,
                Some(trusted),
                "{:?}",
                result.verification_error
            );
        }
    }

    #[test]
    fn embedded_and_detached_signatures_require_their_own_content_form() {
        let opaque = mailparse::parse_mail(include_bytes!("testdata/smime/opaque.eml")).unwrap();
        let cms = cms_body(&opaque).unwrap();
        let result = inspect(
            Some(&cms),
            Content::Detached {
                bytes: b"An unrelated MIME entity",
                repair_crlf: true,
            },
            || None,
        );
        assert_eq!(result.signature_verified, Some(false));
        assert_eq!(result.chain_trusted, None);

        let detached =
            mailparse::parse_mail(include_bytes!("testdata/smime/detached.eml")).unwrap();
        let cms = cms_body(&detached.subparts[1]).unwrap();
        let result = inspect(Some(&cms), Content::Embedded, || None);
        assert_eq!(result.signature_verified, Some(false));
        assert_eq!(result.chain_trusted, None);

        let mut with_trailing_bytes = cms.into_owned();
        with_trailing_bytes.extend_from_slice(b"trailing bytes");
        assert!(signed_data(&with_trailing_bytes).is_none());
    }

    #[test]
    fn cryptographically_verifies_opaque_signed_data() {
        let valid = status(
            include_bytes!("testdata/smime/opaque.eml"),
            Some("alice@example.test"),
        )
        .unwrap();
        assert_eq!(valid.signature_verified, Some(true));
        assert_eq!(valid.chain_trusted, Some(false));
    }
}
