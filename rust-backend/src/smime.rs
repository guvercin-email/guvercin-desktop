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

use mailparse::ParsedMail;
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
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct SmimeCertificate {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub common_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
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
    detect_with_trust(parsed, from_address, system_trust())
}

/// [`detect`] against the given trusted roots instead of the system's.
fn detect_with_trust(
    parsed: &ParsedMail,
    from_address: Option<&str>,
    trust: Option<&X509StoreRef>,
) -> Option<SmimeStatus> {
    let mut status = find(parsed, 0, trust)?;
    if let (Some(signer), Some(from)) = (&status.signer, from_address) {
        status.matches_sender = signer
            .email
            .as_deref()
            .map(|email| email.eq_ignore_ascii_case(from.trim()));
    }
    Some(status)
}

fn find(part: &ParsedMail, depth: usize, trust: Option<&X509StoreRef>) -> Option<SmimeStatus> {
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
            let signature = part.subparts.get(1).and_then(|p| p.get_body_raw().ok());
            let content = match part.subparts.first() {
                Some(entity) => Content::Detached(signed_entity(entity.raw_bytes)),
                None => Content::Unavailable,
            };
            return Some(inspect(signature.as_deref(), content, trust));
        }
        // Another protocol (PGP/MIME, say): the signed content is the first part.
        return part.subparts.first().and_then(|p| find(p, depth + 1, trust));
    }
    if let Some(status) = leaf(part, &mimetype, trust) {
        return Some(status);
    }
    // The body of multipart/mixed, /alternative and /related comes first.
    part.subparts.first().and_then(|p| find(p, depth + 1, trust))
}

/// The signed entity of `multipart/signed`: the first body part exactly as
/// transmitted, headers included. mailparse ends the part where the next
/// boundary line starts, so the line break before it, which RFC 2046 makes
/// part of the delimiter, is removed here.
fn signed_entity(raw: &[u8]) -> &[u8] {
    raw.strip_suffix(b"\r\n")
        .or_else(|| raw.strip_suffix(b"\n"))
        .unwrap_or(raw)
}

fn is_signature_type(mimetype: &str) -> bool {
    matches!(
        mimetype,
        "application/pkcs7-signature" | "application/x-pkcs7-signature"
    )
}

fn leaf(part: &ParsedMail, mimetype: &str, trust: Option<&X509StoreRef>) -> Option<SmimeStatus> {
    if !part.subparts.is_empty() {
        return None;
    }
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
            part.get_body_raw().ok().as_deref(),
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
    let body = part.get_body_raw().ok();
    match part
        .ctype
        .params
        .get("smime-type")
        .map(|value| value.to_ascii_lowercase())
        .as_deref()
    {
        Some("signed-data") => Some(inspect(body.as_deref(), Content::Embedded, trust)),
        Some("enveloped-data" | "authenveloped-data") => Some(encrypted()),
        // certs-only and compressed-data carry no signature to describe.
        Some(_) => None,
        None => match body.as_deref().and_then(content_type) {
            Some(oid) if oid == OID_SIGNED_DATA => {
                Some(inspect(body.as_deref(), Content::Embedded, trust))
            }
            Some(oid) if oid == OID_ENVELOPED_DATA || oid == OID_AUTH_ENVELOPED_DATA => {
                Some(encrypted())
            }
            _ => None,
        },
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
    }
}

fn inspect(cms: Option<&[u8]>, content: Content, trust: Option<&X509StoreRef>) -> SmimeStatus {
    let (verification, details) = match cms {
        None => (Verification::unchecked("signature not found"), None),
        Some(bytes) if bytes.len() > MAX_CMS_BYTES => {
            (Verification::unchecked("signature too large to verify"), None)
        }
        Some(bytes) => {
            let details = signed_data(bytes);
            let has_signer = details.as_ref().is_some_and(|(signer, _)| signer.is_some());
            (verify(bytes, content, has_signer, trust), details)
        }
    };
    let (signer, signed_at) = details.unwrap_or_default();
    SmimeStatus {
        kind: SmimeKind::Signed,
        signer,
        signed_at,
        matches_sender: None,
        signature_verified: verification.signature_verified,
        chain_trusted: verification.chain_trusted,
        verification_error: verification.error,
    }
}

// ---------------------------------------------------------------------------
// Cryptographic verification
// ---------------------------------------------------------------------------

/// What a signature covers.
#[derive(Clone, Copy)]
enum Content<'a> {
    /// `multipart/signed`: the signed MIME entity, as transmitted.
    Detached(&'a [u8]),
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
fn verify(
    der: &[u8],
    content: Content,
    has_signer_cert: bool,
    trust: Option<&X509StoreRef>,
) -> Verification {
    let candidates: Vec<Option<Cow<[u8]>>> = match content {
        Content::Unavailable => return Verification::unchecked("signed content not available"),
        Content::Detached(entity) if entity.len() > MAX_SIGNED_CONTENT_BYTES => {
            return Verification::unchecked("signed content too large to verify")
        }
        // Signers hash the canonical CRLF form (RFC 5751 3.1.1), but a message
        // read back from a store may have had its line endings rewritten to LF.
        Content::Detached(entity) => std::iter::once(Some(Cow::Borrowed(entity)))
            .chain(canonical_crlf(entity).map(|crlf| Some(Cow::Owned(crlf))))
            .collect(),
        Content::Embedded => vec![None],
    };
    let Ok(mut cms) = CmsContentInfo::from_der(der) else {
        return Verification::invalid("malformed signature".to_owned());
    };

    // BINARY: never translate line endings; the bytes are checked as given.
    let mut failure = None;
    let mut signed = None;
    for data in &candidates {
        let flags = CMSOptions::NO_SIGNER_CERT_VERIFY | CMSOptions::BINARY;
        match cms.verify(None, None, data.as_deref(), None, flags) {
            Ok(()) => {
                signed = Some(data.as_deref());
                break;
            }
            Err(error) => failure = Some(error),
        }
    }
    let Some(data) = signed else {
        if !has_signer_cert {
            return Verification::unchecked("signer certificate not attached");
        }
        return Verification::invalid(
            failure.map_or_else(|| "verification failed".to_owned(), |e| describe(&e)),
        );
    };

    let Some(trust) = trust else {
        return Verification {
            signature_verified: Some(true),
            chain_trusted: None,
            error: Some("no trusted root certificates available".to_owned()),
        };
    };
    // CMS_verify builds the chain from the message's certificates up to a
    // root in `trust`, for the S/MIME signing purpose, at the current time.
    match cms.verify(None, Some(trust), data, None, CMSOptions::BINARY) {
        Ok(()) => Verification {
            signature_verified: Some(true),
            chain_trusted: Some(true),
            error: None,
        },
        Err(error) => Verification {
            signature_verified: Some(true),
            chain_trusted: Some(false),
            error: Some(describe(&error)),
        },
    }
}

/// `bytes` with every bare LF turned into CRLF, if it has any.
fn canonical_crlf(bytes: &[u8]) -> Option<Vec<u8>> {
    let bare = bytes
        .iter()
        .enumerate()
        .any(|(i, &byte)| byte == b'\n' && (i == 0 || bytes[i - 1] != b'\r'));
    if !bare {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() + bytes.len() / 32);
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
            .then(|| std::fs::read(&path).ok())
            .flatten()
            .and_then(|pem| X509::stack_from_pem(&pem).ok())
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
fn signed_data(bytes: &[u8]) -> Option<(Option<SmimeCertificate>, Option<String>)> {
    let mut input = bytes;
    let mut info = expect(&mut input, SEQUENCE)?.contents;
    if expect(&mut info, OBJECT_ID)?.contents != OID_SIGNED_DATA {
        return None;
    }
    let mut explicit = expect(&mut info, CONTEXT_0)?.contents;
    let mut fields = expect(&mut explicit, SEQUENCE)?.contents;
    expect(&mut fields, INTEGER)?; // version
    expect(&mut fields, SET)?; // digestAlgorithms
    expect(&mut fields, SEQUENCE)?; // encapContentInfo
    let mut next = read(&mut fields, 0)?;
    let mut certificates = Vec::new();
    if next.tag == CONTEXT_0 {
        certificates.extend(
            children(next.contents)
                .filter(|cert| cert.tag == SEQUENCE)
                .take(MAX_CERTIFICATES)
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

    let signer = certificates
        .iter()
        .find(|cert| match sid {
            SignerId::IssuerSerial { issuer, serial } => {
                cert.issuer_der == issuer && cert.serial == serial
            }
            SignerId::KeyId(id) => cert.key_id == Some(id),
        })
        .map(Certificate::describe);
    Some((signer, signed_at))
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
                                    clean_text(std::str::from_utf8(name.contents).ok()?)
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
                *slot = directory_string(value);
            }
        }
        name
    }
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
            if !value.contents.len().is_multiple_of(2) {
                return None;
            }
            let units: Vec<u16> = value
                .contents
                .chunks_exact(2)
                .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
                .collect();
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
        detect(&mailparse::parse_mail(raw).unwrap(), from)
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
