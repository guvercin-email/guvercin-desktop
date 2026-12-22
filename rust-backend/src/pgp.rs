//! OpenPGP public keys, parsed in pure Rust, and a narrow bridge to an
//! installed GnuPG for the operations that need real cryptography.
//!
//! The parser follows RFC 4880: it removes the ASCII armor (section 6),
//! checks the CRC-24 armor checksum, walks the packet stream (section 4.2)
//! and reads version 4 Public-Key packets (section 5.5.2) and User ID
//! packets (section 5.11). The v4 fingerprint is the SHA-1 of the octet
//! 0x99, the two-octet packet length and the packet body (section 12.2); the
//! long key ID is its low 64 bits. Self-signatures are not checked here: GnuPG
//! checks them when it imports a key for encryption or verification.
//!
//! A block that holds secret key material is refused, so a private key can
//! never land in the public key table by mistake.
//!
//! The GnuPG bridge never starts a shell and never puts a secret on the
//! command line: payloads go through stdin and come back on stdout. Status
//! lines (`--status-fd`) go to stdout when the command has no other output,
//! and to stderr when stdout carries the payload, so the two never mix.
//! Encryption and verification run against a throwaway home directory that
//! holds only the stored public keys, never the user's own keyring.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use base64::Engine;
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

/// Largest armored text the parser accepts.
pub const MAX_ARMOR_BYTES: usize = 1024 * 1024;
const ARMOR_LINE: usize = 64;
const GPG_TIMEOUT: Duration = Duration::from_secs(60);
const GPG_PROBE_TIMEOUT: Duration = Duration::from_secs(5);

const TAG_SECRET_KEY: u8 = 5;
const TAG_PUBLIC_KEY: u8 = 6;
const TAG_SECRET_SUBKEY: u8 = 7;
const TAG_PUBLIC_SUBKEY: u8 = 14;
const TAG_USER_ID: u8 = 13;
const TAG_USER_ATTRIBUTE: u8 = 17;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum PgpError {
    #[error("No ASCII-armored OpenPGP block was found.")]
    NoArmor,
    #[error("This is a private key. Only public keys can be imported.")]
    PrivateKey,
    #[error("Expected a PGP public key block, found a {0}.")]
    WrongBlock(String),
    #[error("The armored key is malformed: {0}.")]
    Malformed(&'static str),
    #[error("The armor checksum (CRC-24) does not match: the key was damaged in transit.")]
    Checksum,
    #[error("Only OpenPGP version 4 keys are supported (this key is version {0}).")]
    UnsupportedVersion(u8),
    #[error("The key block is too large.")]
    TooLarge,
}

/* ─── CRC-24 and armor ───────────────────────────────────────────── */

/// The RFC 4880 section 6.1 armor checksum.
pub fn crc24(data: &[u8]) -> u32 {
    let mut crc: u32 = 0x00B7_04CE;
    for &byte in data {
        crc ^= u32::from(byte) << 16;
        for _ in 0..8 {
            crc <<= 1;
            if crc & 0x0100_0000 != 0 {
                crc ^= 0x0186_4CFB;
            }
        }
    }
    crc & 0x00FF_FFFF
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Armor {
    /// The text between `BEGIN PGP` and the closing dashes, e.g. `PUBLIC KEY BLOCK`.
    pub kind: String,
    pub data: Vec<u8>,
}

fn armor_kind<'a>(line: &'a str, marker: &str) -> Option<&'a str> {
    line.strip_prefix(marker)?
        .strip_suffix("-----")
        .map(str::trim)
        .filter(|kind| !kind.is_empty())
}

/// Decodes the first armored block in `text`. A checksum line is optional
/// (RFC 9580 drops it), but when present it must match.
pub fn dearmor(text: &str) -> Result<Armor, PgpError> {
    if text.len() > MAX_ARMOR_BYTES {
        return Err(PgpError::TooLarge);
    }
    let mut lines = text.lines().map(str::trim);
    let kind = lines
        .by_ref()
        .find_map(|line| armor_kind(line, "-----BEGIN PGP "))
        .ok_or(PgpError::NoArmor)?
        .to_owned();

    let mut body = String::new();
    let mut checksum = None;
    let mut in_headers = true;
    let mut ended = false;
    for line in lines {
        if let Some(end) = armor_kind(line, "-----END PGP ") {
            if end != kind {
                return Err(PgpError::Malformed("the armor end line does not match"));
            }
            ended = true;
            break;
        }
        if in_headers {
            if line.is_empty() {
                in_headers = false;
                continue;
            }
            if line.contains(": ") {
                continue;
            }
            in_headers = false;
        }
        if line.is_empty() {
            continue;
        }
        if checksum.is_some() {
            return Err(PgpError::Malformed("data follows the armor checksum"));
        }
        match line.strip_prefix('=') {
            Some(sum) if sum.len() == 4 => checksum = Some(sum.to_owned()),
            _ => body.push_str(line),
        }
    }
    if !ended {
        return Err(PgpError::Malformed("the armor end line is missing"));
    }

    let engine = base64::engine::general_purpose::STANDARD;
    let data = engine
        .decode(body.as_bytes())
        .map_err(|_| PgpError::Malformed("the armor is not valid base64"))?;
    if data.is_empty() {
        return Err(PgpError::Malformed("the armor is empty"));
    }
    if let Some(sum) = checksum {
        let sum = engine.decode(sum).map_err(|_| PgpError::Checksum)?;
        let [a, b, c] = <[u8; 3]>::try_from(sum).map_err(|_| PgpError::Checksum)?;
        let expected = u32::from_be_bytes([0, a, b, c]);
        if expected != crc24(&data) {
            return Err(PgpError::Checksum);
        }
    }
    Ok(Armor { kind, data })
}

/// Encodes `data` as an armored block with a CRC-24 checksum line.
pub fn armor(kind: &str, data: &[u8]) -> String {
    let engine = base64::engine::general_purpose::STANDARD;
    let encoded = engine.encode(data);
    let mut out = format!("-----BEGIN PGP {kind}-----\n\n");
    for chunk in encoded.as_bytes().chunks(ARMOR_LINE) {
        out.push_str(std::str::from_utf8(chunk).unwrap_or_default());
        out.push('\n');
    }
    let crc = crc24(data).to_be_bytes();
    out.push('=');
    out.push_str(&engine.encode(&crc[1..]));
    out.push_str(&format!("\n-----END PGP {kind}-----\n"));
    out
}

/* ─── Packets ────────────────────────────────────────────────────── */

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Packet<'a> {
    pub tag: u8,
    pub body: &'a [u8],
    /// The whole packet, header included.
    pub raw: &'a [u8],
}

fn take(data: &[u8], at: usize, len: usize) -> Result<&[u8], PgpError> {
    at.checked_add(len)
        .and_then(|end| data.get(at..end))
        .ok_or(PgpError::Malformed("a packet is truncated"))
}

/// Splits a binary OpenPGP stream into packets (RFC 4880 section 4.2).
pub fn packets(data: &[u8]) -> Result<Vec<Packet<'_>>, PgpError> {
    let mut out = Vec::new();
    let mut at = 0;
    while at < data.len() {
        let start = at;
        let header = data[at];
        at += 1;
        if header & 0x80 == 0 {
            return Err(PgpError::Malformed("a packet header is invalid"));
        }
        let (tag, len) = if header & 0x40 == 0 {
            let tag = (header >> 2) & 0x0F;
            let len = match header & 0x03 {
                0 => usize::from(take(data, at, 1)?[0]),
                1 => usize::from(u16::from_be_bytes(take(data, at, 2)?.try_into().unwrap())),
                2 => u32::from_be_bytes(take(data, at, 4)?.try_into().unwrap()) as usize,
                _ => {
                    return Err(PgpError::Malformed(
                        "indeterminate packet lengths are not allowed in keys",
                    ))
                }
            };
            at += [1, 2, 4][usize::from(header & 0x03)];
            (tag, len)
        } else {
            let tag = header & 0x3F;
            let first = take(data, at, 1)?[0];
            let len = match first {
                0..=191 => {
                    at += 1;
                    usize::from(first)
                }
                192..=223 => {
                    let second = take(data, at + 1, 1)?[0];
                    at += 2;
                    ((usize::from(first) - 192) << 8) + usize::from(second) + 192
                }
                255 => {
                    let len = u32::from_be_bytes(take(data, at + 1, 4)?.try_into().unwrap());
                    at += 5;
                    len as usize
                }
                _ => {
                    return Err(PgpError::Malformed(
                        "partial packet lengths are not allowed in keys",
                    ))
                }
            };
            (tag, len)
        };
        let body = take(data, at, len)?;
        at += len;
        out.push(Packet {
            tag,
            body,
            raw: &data[start..at],
        });
    }
    Ok(out)
}

/* ─── Public keys ────────────────────────────────────────────────── */

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserId {
    pub raw: String,
    pub name: Option<String>,
    pub email: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PublicKey {
    /// 40 uppercase hex digits.
    pub fingerprint: String,
    /// The long key ID: 16 uppercase hex digits.
    pub key_id: String,
    pub algorithm: String,
    /// Key creation time, seconds since the Unix epoch.
    pub created_at: i64,
    pub user_ids: Vec<UserId>,
    /// This certificate alone (primary key, user IDs, subkeys, signatures), re-armored.
    #[serde(skip)]
    pub armored: String,
}

impl PublicKey {
    /// The first user ID that carries an email address, else the first one.
    pub fn primary_user_id(&self) -> Option<&UserId> {
        self.user_ids
            .iter()
            .find(|uid| uid.email.is_some())
            .or_else(|| self.user_ids.first())
    }
}

fn curve_name(oid: &[u8]) -> &'static str {
    match oid {
        [0x2B, 0x06, 0x01, 0x04, 0x01, 0xDA, 0x47, 0x0F, 0x01] => "Ed25519",
        [0x2B, 0x06, 0x01, 0x04, 0x01, 0x97, 0x55, 0x01, 0x05, 0x01] => "Curve25519",
        [0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x03, 0x01, 0x07] => "NIST P-256",
        [0x2B, 0x81, 0x04, 0x00, 0x22] => "NIST P-384",
        [0x2B, 0x81, 0x04, 0x00, 0x23] => "NIST P-521",
        [0x2B, 0x24, 0x03, 0x03, 0x02, 0x08, 0x01, 0x01, 0x07] => "brainpoolP256r1",
        [0x2B, 0x24, 0x03, 0x03, 0x02, 0x08, 0x01, 0x01, 0x0B] => "brainpoolP384r1",
        [0x2B, 0x24, 0x03, 0x03, 0x02, 0x08, 0x01, 0x01, 0x0D] => "brainpoolP512r1",
        [0x2B, 0x81, 0x04, 0x00, 0x0A] => "secp256k1",
        _ => "unknown curve",
    }
}

/// A readable algorithm name for the key material that follows the
/// algorithm octet of a v4 key packet.
fn algorithm_label(algorithm: u8, material: &[u8]) -> Result<String, PgpError> {
    let short = PgpError::Malformed("the key material is truncated");
    let bits = |count| -> Result<u16, PgpError> {
        let mut rest = material;
        let mut first = None;
        for _ in 0..count {
            let (length, bytes) = rest.split_first_chunk::<2>().ok_or(short.clone())?;
            let length = u16::from_be_bytes(*length);
            first.get_or_insert(length);
            rest = bytes
                .get(usize::from(length).div_ceil(8)..)
                .ok_or(short.clone())?;
        }
        if !rest.is_empty() {
            return Err(PgpError::Malformed(
                "unexpected data after the public key material",
            ));
        }
        first.ok_or(short.clone())
    };
    let curve = || -> Result<&'static str, PgpError> {
        let (&length, material) = material.split_first().ok_or(short.clone())?;
        let (oid, material) = material
            .split_at_checked(usize::from(length))
            .ok_or(short.clone())?;
        let (bits, material) = material.split_first_chunk::<2>().ok_or(short.clone())?;
        let material = material
            .get(usize::from(u16::from_be_bytes(*bits)).div_ceil(8)..)
            .ok_or(short.clone())?;
        let trailing = if algorithm == 18 {
            let (&length, parameters) = material.split_first().ok_or(short.clone())?;
            parameters.get(usize::from(length)..).ok_or(short.clone())?
        } else {
            material
        };
        if !trailing.is_empty() {
            return Err(PgpError::Malformed(
                "unexpected data after the public key material",
            ));
        }
        Ok(curve_name(oid))
    };
    Ok(match algorithm {
        1..=3 => format!("RSA {}", bits(2)?),
        16 | 20 => format!("ElGamal {}", bits(3)?),
        17 => format!("DSA {}", bits(4)?),
        18 => format!("ECDH ({})", curve()?),
        19 => format!("ECDSA ({})", curve()?),
        22 => format!("EdDSA ({})", curve()?),
        25 => "X25519".into(),
        26 => "X448".into(),
        27 => "Ed25519".into(),
        28 => "Ed448".into(),
        other => format!("Unknown ({other})"),
    })
}

fn parse_key_packet(body: &[u8]) -> Result<(String, String, String, i64), PgpError> {
    let version = *body
        .first()
        .ok_or(PgpError::Malformed("a key packet is empty"))?;
    if version != 4 {
        return Err(PgpError::UnsupportedVersion(version));
    }
    if body.len() < 7 {
        return Err(PgpError::Malformed("the key material is truncated"));
    }
    let length = u16::try_from(body.len()).map_err(|_| PgpError::TooLarge)?;
    let created_at = i64::from(u32::from_be_bytes([body[1], body[2], body[3], body[4]]));
    let algorithm = algorithm_label(body[5], &body[6..])?;

    let mut hasher = Sha1::new();
    hasher.update([0x99]);
    hasher.update(length.to_be_bytes());
    hasher.update(body);
    let fingerprint = hex::encode_upper(hasher.finalize());
    let key_id = fingerprint[24..].to_owned();
    Ok((fingerprint, key_id, algorithm, created_at))
}

fn clean_text(value: &str) -> String {
    value
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .to_owned()
}

/// Lowercased address if `value` looks like `local@domain`.
pub fn normalize_email(value: &str) -> Option<String> {
    let value = value.trim();
    let (local, domain) = value.split_once('@')?;
    let valid = !local.is_empty()
        && !domain.is_empty()
        && !domain.contains('@')
        && value.len() <= 320
        && !value
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || "<>\"(),;".contains(c));
    valid.then(|| value.to_lowercase())
}

/// Splits `Name (comment) <email>` into its name and address.
pub fn parse_user_id(raw: &str) -> UserId {
    let raw = clean_text(raw);
    let (name, email) = match raw.rfind('<') {
        Some(start) if raw[start..].contains('>') => {
            let end = start + raw[start..].find('>').unwrap_or_default();
            (raw[..start].trim(), normalize_email(&raw[start + 1..end]))
        }
        _ => match normalize_email(&raw) {
            Some(email) => ("", Some(email)),
            None => (raw.as_str(), None),
        },
    };
    let mut name = name.trim();
    if name.ends_with(')') {
        if let Some(open) = name.rfind('(') {
            name = name[..open].trim();
        }
    }
    let name = name.trim_matches('"').trim();
    UserId {
        name: (!name.is_empty()).then(|| name.to_owned()),
        email,
        raw,
    }
}

/// Parses every certificate in a binary OpenPGP packet stream. Fails on
/// secret key material or anything other than v4 public keys.
pub fn parse_public_keys_binary(data: &[u8]) -> Result<Vec<PublicKey>, PgpError> {
    if data.len() > MAX_ARMOR_BYTES {
        return Err(PgpError::TooLarge);
    }
    if data.is_empty() {
        return Err(PgpError::Malformed("the key block is empty"));
    }
    let packets = packets(data)?;
    if packets
        .iter()
        .any(|p| p.tag == TAG_SECRET_KEY || p.tag == TAG_SECRET_SUBKEY)
    {
        return Err(PgpError::PrivateKey);
    }

    let mut keys: Vec<(PublicKey, Vec<u8>)> = Vec::new();
    for packet in packets {
        if packet.tag == TAG_PUBLIC_KEY {
            let (fingerprint, key_id, algorithm, created_at) = parse_key_packet(packet.body)?;
            keys.push((
                PublicKey {
                    fingerprint,
                    key_id,
                    algorithm,
                    created_at,
                    user_ids: Vec::new(),
                    armored: String::new(),
                },
                Vec::new(),
            ));
        }
        let Some((key, raw)) = keys.last_mut() else {
            return Err(PgpError::Malformed(
                "the block does not start with a public key packet",
            ));
        };
        match packet.tag {
            TAG_USER_ID => key
                .user_ids
                .push(parse_user_id(&String::from_utf8_lossy(packet.body))),
            TAG_PUBLIC_SUBKEY => {
                parse_key_packet(packet.body)?;
            }
            2 | TAG_PUBLIC_KEY | 12 | TAG_USER_ATTRIBUTE => {}
            _ => {
                return Err(PgpError::Malformed(
                    "unexpected packet in a public key block",
                ))
            }
        }
        raw.extend_from_slice(packet.raw);
    }
    if keys.is_empty() {
        return Err(PgpError::Malformed("the block holds no public key"));
    }
    Ok(keys
        .into_iter()
        .map(|(mut key, raw)| {
            key.armored = armor("PUBLIC KEY BLOCK", &raw);
            key
        })
        .collect())
}

/// Parses every certificate in an armored public key block. Fails on secret
/// key material, a bad checksum, or anything other than v4 public keys.
pub fn parse_public_keys(text: &str) -> Result<Vec<PublicKey>, PgpError> {
    if text.len() > MAX_ARMOR_BYTES {
        return Err(PgpError::TooLarge);
    }
    // Judge the block by its header first: a clearsigned message or a
    // private key should be named as such, not reported as damaged armor.
    let mut kinds = text
        .lines()
        .map(str::trim)
        .filter_map(|line| armor_kind(line, "-----BEGIN PGP "));
    let kind = kinds.next().ok_or(PgpError::NoArmor)?;
    if kinds.any(|kind| matches!(kind, "PRIVATE KEY BLOCK" | "SECRET KEY BLOCK")) {
        return Err(PgpError::PrivateKey);
    }
    match kind {
        "PUBLIC KEY BLOCK" => {}
        "PRIVATE KEY BLOCK" | "SECRET KEY BLOCK" => return Err(PgpError::PrivateKey),
        other => return Err(PgpError::WrongBlock(other.to_lowercase())),
    }
    let block = dearmor(text)?;
    parse_public_keys_binary(&block.data)
}

/// A copy of the certificate `key` that keeps only the user IDs `keep`
/// accepts, each with the signatures that follow it. User attributes (photo
/// IDs) are dropped; the primary key, its direct signatures and the subkeys
/// with their bindings stay. Fails when no user ID is left.
pub fn retain_user_ids(
    key: &PublicKey,
    keep: impl Fn(&UserId) -> bool,
) -> Result<PublicKey, PgpError> {
    let data = dearmor(&key.armored)?.data;
    let mut kept = Vec::with_capacity(data.len());
    let mut keeping = true;
    for packet in packets(&data)? {
        match packet.tag {
            TAG_PUBLIC_KEY | TAG_PUBLIC_SUBKEY => keeping = true,
            TAG_USER_ID => keeping = keep(&parse_user_id(&String::from_utf8_lossy(packet.body))),
            TAG_USER_ATTRIBUTE => keeping = false,
            _ => {}
        }
        if keeping {
            kept.extend_from_slice(packet.raw);
        }
    }
    match <[PublicKey; 1]>::try_from(parse_public_keys_binary(&kept)?) {
        Ok([filtered]) if !filtered.user_ids.is_empty() => Ok(filtered),
        _ => Err(PgpError::Malformed("no matching user ID")),
    }
}

/// Parses public keys from either ASCII-armored text or raw binary OpenPGP
/// packets (as returned by WKD `application/octet-stream` endpoints),
/// re-armoring each certificate into `PublicKey::armored`.
pub fn parse_public_keys_auto(bytes: &[u8]) -> Result<Vec<PublicKey>, PgpError> {
    if bytes.len() > MAX_ARMOR_BYTES {
        return Err(PgpError::TooLarge);
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        if text.contains("-----BEGIN PGP ") {
            return parse_public_keys(text);
        }
    }
    parse_public_keys_binary(bytes)
}

/* ─── Web Key Directory (draft-koch-openpgp-webkey-service) ──────── */

const ZBASE32_ALPHABET: &[u8; 32] = b"ybndrfg8ejkmcpqxot1uwisza345h769";

fn encode_zbase32(bytes: &[u8]) -> String {
    let mut out = String::with_capacity((bytes.len() * 8).div_ceil(5));
    let mut buffer: u32 = 0;
    let mut bits: u32 = 0;
    for &byte in bytes {
        buffer = (buffer << 8) | u32::from(byte);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            let idx = ((buffer >> bits) & 0x1F) as usize;
            out.push(char::from(ZBASE32_ALPHABET[idx]));
        }
    }
    if bits > 0 {
        let idx = ((buffer << (5 - bits)) & 0x1F) as usize;
        out.push(char::from(ZBASE32_ALPHABET[idx]));
    }
    out
}

/// Computes the OpenPGP Web Key Directory (WKD) z-base-32 SHA-1 hash of an
/// email local-part per `draft-koch-openpgp-webkey-service`.
pub fn wkd_hash(local_part: &str) -> String {
    let digest = Sha1::digest(local_part.to_lowercase().as_bytes());
    encode_zbase32(&digest)
}

/// Builds the `(advanced_url, direct_url)` Web Key Directory HTTPS URLs for
/// `email`, or `None` if `email` is not a valid `local@domain` address.
pub fn wkd_urls(email: &str) -> Option<(String, String)> {
    let trimmed = email.trim();
    let normalized = normalize_email(trimmed)?;
    let (local_raw, _) = trimmed.split_once('@')?;
    let (_, domain) = normalized.split_once('@')?;
    if !domain.contains('.') || domain.starts_with('.') || domain.ends_with('.') {
        return None;
    }
    let hash = wkd_hash(local_raw);

    let advanced_host = format!("openpgpkey.{domain}");
    let mut advanced = reqwest::Url::parse(&format!(
        "https://{advanced_host}/.well-known/openpgpkey/{domain}/hu/{hash}"
    ))
    .ok()?;
    advanced.query_pairs_mut().append_pair("l", local_raw);

    let mut direct = reqwest::Url::parse(&format!(
        "https://{domain}/.well-known/openpgpkey/hu/{hash}"
    ))
    .ok()?;
    direct.query_pairs_mut().append_pair("l", local_raw);

    Some((advanced.to_string(), direct.to_string()))
}

/// Uppercase 40-hex fingerprint with spaces removed, or `None`.
pub fn normalize_fingerprint(value: &str) -> Option<String> {
    let compact: String = value.chars().filter(|c| !c.is_whitespace()).collect();
    (compact.len() == 40 && compact.chars().all(|c| c.is_ascii_hexdigit()))
        .then(|| compact.to_ascii_uppercase())
}

/* ─── GnuPG bridge ───────────────────────────────────────────────── */

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum GpgError {
    #[error("GnuPG could not be started: {0}")]
    Spawn(String),
    #[error("GnuPG did not finish in time.")]
    Timeout,
    #[error("GnuPG cannot use the key {0} for this operation.")]
    InvalidRecipient(String),
    #[error("GnuPG failed: {0}")]
    Failed(String),
}

#[derive(Debug, Clone, Default)]
pub struct GpgOutput {
    pub success: bool,
    /// The payload, when status lines were sent to stderr.
    pub stdout: Vec<u8>,
    /// `[GNUPG:]` lines with the prefix removed.
    pub status: Vec<String>,
}

impl GpgOutput {
    fn verification(&self) -> Verification {
        let verification = Verification::from_status(&self.status);
        if self.success || verification.result != SignatureStatus::Good {
            return verification;
        }
        Verification {
            result: SignatureStatus::Error,
            key_id: None,
            fingerprint: None,
            primary_fingerprint: None,
            signer_user_id: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StatusFd {
    /// The command writes no payload, so status lines take stdout.
    Stdout,
    /// Stdout carries the payload; status lines go to stderr.
    Stderr,
}

/// Which key database a command uses.
#[derive(Debug, Clone, Copy)]
pub enum GpgHome<'a> {
    /// The user's own keyring, for operations that need their secret keys.
    /// Passphrases are asked by gpg-agent's pinentry, never passed by us.
    User,
    /// A private, temporary directory.
    Isolated(&'a Path),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Gpg {
    program: PathBuf,
    pub version: String,
}

fn gpg_candidates() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(path) = std::env::var_os("GUVERCIN_GPG") {
        candidates.push(PathBuf::from(path));
    }
    if cfg!(windows) {
        candidates.push("gpg.exe".into());
        for root in ["ProgramFiles(x86)", "ProgramFiles"] {
            if let Some(dir) = std::env::var_os(root) {
                candidates.push(PathBuf::from(dir).join("GnuPG").join("bin").join("gpg.exe"));
            }
        }
    } else {
        candidates.push("gpg".into());
        // Apps started from a desktop launcher often have a minimal PATH.
        for path in [
            "/opt/homebrew/bin/gpg",
            "/usr/local/bin/gpg",
            "/usr/local/MacGPG2/bin/gpg",
            "/usr/bin/gpg",
            "/opt/local/bin/gpg",
        ] {
            candidates.push(path.into());
        }
    }
    candidates
}

fn parse_version(output: &str) -> Option<String> {
    let first = output.lines().next()?;
    if !first.contains("GnuPG") {
        return None;
    }
    first.split_whitespace().last().map(str::to_owned)
}

fn status_lines(text: &str) -> Vec<String> {
    text.lines()
        .filter_map(|line| line.strip_prefix("[GNUPG:] "))
        .map(str::to_owned)
        .collect()
}

const MAX_GPG_PAYLOAD: u64 = 32 * 1024 * 1024;
const MAX_GPG_STATUS: u64 = 1024 * 1024;

async fn read_gpg_output(reader: impl AsyncRead + Unpin, max: u64) -> std::io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader.take(max + 1).read_to_end(&mut bytes).await?;
    if bytes.len() as u64 > max {
        return Err(std::io::Error::other(
            "GnuPG output exceeded its size limit",
        ));
    }
    Ok(bytes)
}

impl Gpg {
    /// Finds an installed GnuPG, or `None`.
    pub async fn detect() -> Option<Gpg> {
        for candidate in gpg_candidates() {
            if candidate.is_absolute() && !candidate.is_file() {
                continue;
            }
            if let Some(gpg) = Self::probe(candidate).await {
                return Some(gpg);
            }
        }
        None
    }

    async fn probe(program: PathBuf) -> Option<Gpg> {
        let mut command = tokio::process::Command::new(&program);
        command
            .arg("--version")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        no_window(&mut command);
        let mut child = command.spawn().ok()?;
        let stdout = child.stdout.take()?;
        let (status, output) = tokio::time::timeout(GPG_PROBE_TIMEOUT, async {
            tokio::try_join!(child.wait(), read_gpg_output(stdout, MAX_GPG_STATUS))
        })
        .await
        .ok()?
        .ok()?;
        let version = parse_version(&String::from_utf8_lossy(&output))?;
        status.success().then_some(Gpg { program, version })
    }

    async fn run(
        &self,
        home: GpgHome<'_>,
        args: &[&str],
        input: &[u8],
        status_fd: StatusFd,
    ) -> Result<GpgOutput, GpgError> {
        let mut command = tokio::process::Command::new(&self.program);
        if matches!(home, GpgHome::Isolated(_)) {
            command.arg("--no-options");
        }
        command.args(["--batch", "--yes", "--no-tty"]);
        if let GpgHome::Isolated(dir) = home {
            command
                .arg("--homedir")
                .arg(dir)
                .args(["--no-autostart", "--no-permission-warning"]);
        }
        command
            .arg("--status-fd")
            .arg(match status_fd {
                StatusFd::Stdout => "1",
                StatusFd::Stderr => "2",
            })
            .args(args)
            .arg("--")
            .env("LC_ALL", "C")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        no_window(&mut command);

        let mut child = command
            .spawn()
            .map_err(|error| GpgError::Spawn(error.to_string()))?;
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| GpgError::Spawn("stdin is unavailable".into()))?;
        // Drain output and write stdin together. The deadline covers both,
        // and cancellation drops the writer and child in the same scope.
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| GpgError::Spawn("stdout is unavailable".into()))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| GpgError::Spawn("stderr is unavailable".into()))?;
        let stdout_limit = match status_fd {
            StatusFd::Stdout => MAX_GPG_STATUS,
            StatusFd::Stderr => MAX_GPG_PAYLOAD,
        };
        let (status, stdout, stderr, ()) = tokio::time::timeout(GPG_TIMEOUT, async {
            tokio::try_join!(
                child.wait(),
                read_gpg_output(stdout, stdout_limit),
                read_gpg_output(stderr, MAX_GPG_STATUS),
                async move {
                    let _ = stdin.write_all(input).await;
                    let _ = stdin.shutdown().await;
                    Ok(())
                },
            )
        })
        .await
        .map_err(|_| GpgError::Timeout)?
        .map_err(|error| GpgError::Failed(error.to_string()))?;

        Ok(match status_fd {
            StatusFd::Stdout => GpgOutput {
                success: status.success(),
                status: status_lines(&String::from_utf8_lossy(&stdout)),
                stdout: Vec::new(),
            },
            StatusFd::Stderr => GpgOutput {
                success: status.success(),
                status: status_lines(&String::from_utf8_lossy(&stderr)),
                stdout,
            },
        })
    }

    async fn import(&self, home: &Path, keys: &[String]) -> Result<(), GpgError> {
        if keys.is_empty() {
            return Ok(());
        }
        let output = self
            .run(
                GpgHome::Isolated(home),
                &["--import"],
                keys.join("\n").as_bytes(),
                StatusFd::Stdout,
            )
            .await?;
        if output
            .status
            .iter()
            .any(|line| line.starts_with("IMPORT_OK"))
        {
            Ok(())
        } else {
            Err(GpgError::Failed(
                "the public keys could not be imported".into(),
            ))
        }
    }

    /// Encrypts `plaintext` to `recipients` (fingerprints) using only
    /// `public_keys`. Returns an armored PGP message.
    pub async fn encrypt(
        &self,
        public_keys: &[String],
        recipients: &[String],
        plaintext: &[u8],
    ) -> Result<String, GpgError> {
        let recipients = recipients
            .iter()
            .map(|recipient| {
                normalize_fingerprint(recipient)
                    .ok_or_else(|| GpgError::InvalidRecipient(recipient.clone()))
            })
            .collect::<Result<Vec<_>, _>>()?;
        let home = IsolatedHome::create().map_err(|e| GpgError::Spawn(e.to_string()))?;
        self.import(home.path(), public_keys).await?;
        // Trust comes from the user having imported the key in Guvercin.
        let mut args = vec!["--trust-model", "always", "--armor", "--encrypt"];
        for recipient in &recipients {
            args.extend(["--recipient", recipient.as_str()]);
        }
        let output = self
            .run(
                GpgHome::Isolated(home.path()),
                &args,
                plaintext,
                StatusFd::Stderr,
            )
            .await?;
        if let Some(line) = output.status.iter().find(|l| l.starts_with("INV_RECP")) {
            let key = line.split_whitespace().nth(2).unwrap_or_default();
            return Err(GpgError::InvalidRecipient(key.to_owned()));
        }
        if !output.success || output.stdout.is_empty() {
            return Err(GpgError::Failed("encryption failed".into()));
        }
        String::from_utf8(output.stdout).map_err(|_| GpgError::Failed("invalid output".into()))
    }

    /// Verifies a clearsigned or inline-signed armored message against
    /// `public_keys` only.
    pub async fn verify(
        &self,
        public_keys: &[String],
        signed_message: &[u8],
    ) -> Result<Verification, GpgError> {
        let home = IsolatedHome::create().map_err(|e| GpgError::Spawn(e.to_string()))?;
        self.import(home.path(), public_keys).await?;
        let output = self
            .run(
                GpgHome::Isolated(home.path()),
                &["--verify"],
                signed_message,
                StatusFd::Stdout,
            )
            .await?;
        Ok(output.verification())
    }

    /// Clearsigns `text` with one of the user's own secret keys. gpg-agent
    /// asks for the passphrase itself.
    #[allow(dead_code)] // Bridge surface for compose; covered by tests.
    pub async fn clearsign(
        &self,
        home: GpgHome<'_>,
        signer_fingerprint: &str,
        text: &[u8],
    ) -> Result<String, GpgError> {
        let signer = normalize_fingerprint(signer_fingerprint)
            .ok_or_else(|| GpgError::InvalidRecipient(signer_fingerprint.to_owned()))?;
        let output = self
            .run(
                home,
                &["--armor", "--clearsign", "--local-user", &signer],
                text,
                StatusFd::Stderr,
            )
            .await?;
        if !output.success || !output.status.iter().any(|l| l.starts_with("SIG_CREATED")) {
            return Err(GpgError::Failed("signing failed".into()));
        }
        String::from_utf8(output.stdout).map_err(|_| GpgError::Failed("invalid output".into()))
    }

    /// Decrypts an armored message with the user's own secret keys and returns
    /// both the plaintext bytes and any embedded signature verification status.
    pub async fn decrypt_with_status(
        &self,
        home: GpgHome<'_>,
        message: &[u8],
    ) -> Result<DecryptOutput, GpgError> {
        let output = self
            .run(home, &["--decrypt"], message, StatusFd::Stderr)
            .await?;
        if !decryption_succeeded(&output.status) {
            if output.status.iter().any(|l| l.starts_with("NO_SECKEY")) {
                return Err(GpgError::Failed(
                    "no matching secret key was found in your local GnuPG keyring".into(),
                ));
            }
            return Err(GpgError::Failed("decryption failed".into()));
        }
        if !integrity_protected(&output.status) {
            // EFAIL: without an MDC or AEAD the ciphertext can be altered
            // undetected, so its plaintext is never handed out.
            return Err(GpgError::Failed(
                "the message is not integrity protected and may have been altered".into(),
            ));
        }
        let verification = output.verification();
        Ok(DecryptOutput {
            plaintext: output.stdout,
            verification,
        })
    }

    /// Decrypts an armored message with the user's own secret keys.
    #[allow(dead_code)]
    pub async fn decrypt(&self, home: GpgHome<'_>, message: &[u8]) -> Result<Vec<u8>, GpgError> {
        Ok(self.decrypt_with_status(home, message).await?.plaintext)
    }
}

/// `DECRYPTION_OKAY` without a later `DECRYPTION_FAILED`. GnuPG streams the
/// plaintext before it reaches the end of the message, so a failure reported
/// after the okay line (a second encrypted packet, a damaged tail) still
/// means the output cannot be trusted.
fn decryption_succeeded(status: &[String]) -> bool {
    status.iter().any(|l| l.starts_with("DECRYPTION_OKAY"))
        && !status.iter().any(|l| l.starts_with("DECRYPTION_FAILED"))
}

/// False when GnuPG reports that the message had neither a modification
/// detection code nor AEAD (`DECRYPTION_INFO <mdc> <sym> [<aead>]`). Such
/// output is only accepted by GnuPG under `ignore-mdc-error`, which a user's
/// own gpg.conf may set.
fn integrity_protected(status: &[String]) -> bool {
    !status.iter().any(|line| {
        let mut words = line.split_whitespace();
        words.next() == Some("DECRYPTION_INFO")
            && words.next() == Some("0")
            && words.nth(1).is_none_or(|aead| aead == "0")
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecryptOutput {
    pub plaintext: Vec<u8>,
    pub verification: Verification,
}

#[cfg(windows)]
fn no_window(command: &mut tokio::process::Command) {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    command.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn no_window(_command: &mut tokio::process::Command) {}

/// A private temporary GnuPG home that is deleted when dropped.
pub struct IsolatedHome {
    path: PathBuf,
}

impl IsolatedHome {
    pub fn create() -> std::io::Result<Self> {
        use rand::{rngs::OsRng, RngCore};
        let mut suffix = [0_u8; 12];
        OsRng.fill_bytes(&mut suffix);
        let path = std::env::temp_dir().join(format!("guv-gpg-{}", hex::encode(suffix)));
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            std::fs::DirBuilder::new().mode(0o700).create(&path)?;
        }
        #[cfg(not(unix))]
        std::fs::create_dir(&path)?;
        Ok(Self { path })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for IsolatedHome {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SignatureStatus {
    Good,
    Bad,
    ExpiredSignature,
    ExpiredKey,
    RevokedKey,
    UnknownKey,
    NoSignature,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Verification {
    pub result: SignatureStatus,
    pub key_id: Option<String>,
    pub fingerprint: Option<String>,
    #[serde(skip)]
    pub(crate) primary_fingerprint: Option<String>,
    pub signer_user_id: Option<String>,
}

impl Verification {
    /// Reads gpg `--verify` status lines. When a message carries several
    /// signatures the worst outcome wins.
    pub fn from_status(status: &[String]) -> Self {
        let mut verification = Verification {
            result: SignatureStatus::NoSignature,
            key_id: None,
            fingerprint: None,
            primary_fingerprint: None,
            signer_user_id: None,
        };
        let rank = |status: &SignatureStatus| match status {
            SignatureStatus::NoSignature => 0,
            SignatureStatus::Good => 1,
            SignatureStatus::ExpiredSignature | SignatureStatus::ExpiredKey => 2,
            SignatureStatus::UnknownKey | SignatureStatus::Error => 3,
            SignatureStatus::RevokedKey => 4,
            SignatureStatus::Bad => 5,
        };
        let mut selected_signature = false;
        for line in status {
            let mut words = line.splitn(3, ' ');
            let keyword = words.next().unwrap_or_default();
            let key_id = words.next().map(str::to_owned);
            let rest = words.next().map(str::to_owned);
            let result = match keyword {
                "GOODSIG" => SignatureStatus::Good,
                "BADSIG" => SignatureStatus::Bad,
                "EXPSIG" => SignatureStatus::ExpiredSignature,
                "EXPKEYSIG" => SignatureStatus::ExpiredKey,
                "REVKEYSIG" => SignatureStatus::RevokedKey,
                "ERRSIG" => {
                    let missing = status.iter().any(|line| {
                        line.strip_prefix("NO_PUBKEY ")
                            .is_some_and(|missing_id| Some(missing_id) == key_id.as_deref())
                    });
                    if missing {
                        SignatureStatus::UnknownKey
                    } else {
                        SignatureStatus::Error
                    }
                }
                "NEWSIG" => {
                    selected_signature = false;
                    continue;
                }
                "VALIDSIG" => {
                    if let Some(fingerprint) = key_id.as_deref().and_then(normalize_fingerprint) {
                        if selected_signature
                            && verification
                                .key_id
                                .as_deref()
                                .is_some_and(|id| fingerprint.ends_with(id))
                        {
                            verification.fingerprint = Some(fingerprint);
                            // VALIDSIG has nine mandatory fields before the optional
                            // primary fingerprint, which identifies the stored certificate.
                            verification.primary_fingerprint = line
                                .split_whitespace()
                                .nth(10)
                                .and_then(normalize_fingerprint);
                        }
                    }
                    continue;
                }
                _ => continue,
            };
            selected_signature = rank(&result) >= rank(&verification.result);
            if selected_signature {
                verification.primary_fingerprint = None;
                verification.result = result.clone();
                verification.key_id = key_id;
                verification.signer_user_id = match result {
                    SignatureStatus::UnknownKey | SignatureStatus::Error => None,
                    _ => rest.map(|uid| clean_text(&uid)),
                };
                // ERRSIG: <keyid> <algo> <hash> <class> <time> <rc> <fpr>
                verification.fingerprint =
                    if matches!(result, SignatureStatus::UnknownKey | SignatureStatus::Error) {
                        line.split_whitespace()
                            .nth(7)
                            .and_then(normalize_fingerprint)
                    } else {
                        None
                    };
            }
        }
        verification
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[tokio::test]
    async fn gpg_pipes_enforce_their_read_limit() {
        assert_eq!(read_gpg_output(&b"1234"[..], 4).await.unwrap(), b"1234");
        assert!(read_gpg_output(&b"12345"[..], 4).await.is_err());
    }

    #[test]
    fn decryption_requires_integrity_protection_and_no_late_failure() {
        let lines = |text: &str| -> Vec<String> { text.lines().map(str::to_owned).collect() };
        let mdc = lines("BEGIN_DECRYPTION\nDECRYPTION_INFO 2 9\nDECRYPTION_OKAY\nEND_DECRYPTION");
        assert!(decryption_succeeded(&mdc) && integrity_protected(&mdc));
        let aead = lines("DECRYPTION_INFO 0 9 2\nDECRYPTION_OKAY");
        assert!(decryption_succeeded(&aead) && integrity_protected(&aead));
        // Old GnuPG that prints no DECRYPTION_INFO is not penalised.
        assert!(integrity_protected(&lines("DECRYPTION_OKAY")));

        // ignore-mdc-error in gpg.conf lets an unprotected message through.
        for unprotected in [
            "DECRYPTION_INFO 0 9\nDECRYPTION_OKAY",
            "DECRYPTION_INFO 0 7 0",
        ] {
            assert!(!integrity_protected(&lines(unprotected)), "{unprotected}");
        }
        assert!(!decryption_succeeded(&lines(
            "DECRYPTION_INFO 2 9\nDECRYPTION_OKAY\nDECRYPTION_FAILED"
        )));
        assert!(!decryption_succeeded(&lines("DECRYPTION_FAILED")));
    }

    #[tokio::test]
    async fn decrypt_refuses_output_gpg_marks_as_unprotected() {
        // A stand-in gpg that streams plaintext and reports a message without
        // an MDC, as GnuPG does when gpg.conf sets ignore-mdc-error.
        if cfg!(windows) {
            return;
        }
        let dir = IsolatedHome::create().unwrap();
        let script = dir.path().join("fake-gpg");
        std::fs::write(
            &script,
            "#!/bin/sh\ncat >/dev/null\nprintf 'tampered plaintext'\n\
             printf '[GNUPG:] DECRYPTION_INFO 0 9\\n[GNUPG:] DECRYPTION_OKAY\\n' >&2\n",
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let gpg = Gpg {
            program: script,
            version: String::new(),
        };
        let result = gpg
            .decrypt_with_status(GpgHome::Isolated(dir.path()), b"message")
            .await;
        assert!(
            matches!(&result, Err(GpgError::Failed(message)) if message.contains("integrity")),
            "{result:?}"
        );
    }

    #[test]
    fn verification_does_not_report_success_when_gpg_fails() {
        let mut output = GpgOutput {
            status: vec!["GOODSIG AABBCCDDEEFF0011 Test Signer".into()],
            ..GpgOutput::default()
        };
        let failed = output.verification();
        assert_eq!(failed.result, SignatureStatus::Error);
        assert!(failed.signer_user_id.is_none());
        output.success = true;
        assert_eq!(output.verification().result, SignatureStatus::Good);
    }

    pub const ADA_PUBLIC: &str = include_str!("testdata/pgp/ada_public.asc");
    pub const BOB_PUBLIC: &str = include_str!("testdata/pgp/bob_public.asc");
    pub const ADA_CLEARSIGNED: &str = include_str!("testdata/pgp/ada_clearsigned.asc");
    pub const ADA_FINGERPRINT: &str = "51E84FBFBCD4AF80090386D52AD72CCA2C39F415";
    pub const BOB_FINGERPRINT: &str = "7A75146E269D13D54A37E1CA999F4F3E7EDD174A";

    /// GnuPG for tests that need it. Windows runners only carry the MSYS
    /// build that ships with Git, which mishandles native temp paths, so the
    /// real round trips run on macOS and Linux.
    pub async fn test_gpg() -> Option<Gpg> {
        if cfg!(windows) {
            return None;
        }
        Gpg::detect().await
    }

    fn mpi(bits: u16, bytes: &[u8]) -> Vec<u8> {
        let mut out = bits.to_be_bytes().to_vec();
        out.extend_from_slice(bytes);
        out
    }

    fn packet(tag: u8, body: &[u8]) -> Vec<u8> {
        let mut out = vec![0xC0 | tag];
        if body.len() < 192 {
            out.push(body.len() as u8);
        } else {
            let len = body.len() - 192;
            out.extend([((len >> 8) + 192) as u8, (len & 0xFF) as u8]);
        }
        out.extend_from_slice(body);
        out
    }

    /// A v4 RSA key body with placeholder MPIs. No real key material is
    /// needed: the fingerprint only hashes the packet bytes.
    fn synthetic_rsa_body() -> Vec<u8> {
        let mut body = vec![4, 0x5F, 0x5E, 0x10, 0x00, 1];
        body.extend(mpi(1024, &[0xC3; 128]));
        body.extend(mpi(17, &[0x01, 0x00, 0x01]));
        body
    }

    fn synthetic_block(kind: &str, tag: u8) -> String {
        let body = synthetic_rsa_body();
        let mut data = packet(tag, &body);
        data.extend(packet(
            TAG_USER_ID,
            "Grace Hopper (navy) <Grace@Example.TEST>".as_bytes(),
        ));
        data.extend(packet(TAG_USER_ID, b"grace.alt@example.test"));
        armor(kind, &data)
    }

    #[test]
    fn crc24_matches_the_rfc_reference_values() {
        assert_eq!(crc24(b""), 0xB704CE);
        // The CRC-24/OPENPGP check value.
        assert_eq!(crc24(b"123456789"), 0x21CF02);
        let block = dearmor(ADA_PUBLIC).unwrap();
        assert_eq!(block.kind, "PUBLIC KEY BLOCK");
        let checksum_line = ADA_PUBLIC.lines().find(|l| l.starts_with('=')).unwrap();
        let expected = base64::engine::general_purpose::STANDARD
            .decode(&checksum_line[1..])
            .unwrap();
        assert_eq!(crc24(&block.data).to_be_bytes()[1..], expected[..]);
    }

    #[test]
    fn computes_v4_fingerprint_and_user_ids_of_a_synthetic_key() {
        let keys = parse_public_keys(&synthetic_block("PUBLIC KEY BLOCK", TAG_PUBLIC_KEY)).unwrap();
        assert_eq!(keys.len(), 1);
        let key = &keys[0];

        let body = synthetic_rsa_body();
        let mut hasher = Sha1::new();
        hasher.update([0x99, (body.len() >> 8) as u8, body.len() as u8]);
        hasher.update(&body);
        let expected = hex::encode_upper(hasher.finalize());
        assert_eq!(key.fingerprint, expected);
        assert_eq!(key.fingerprint.len(), 40);
        assert_eq!(key.key_id, expected[24..]);
        assert_eq!(key.algorithm, "RSA 1024");
        assert_eq!(key.created_at, 0x5F5E1000);
        assert_eq!(
            key.user_ids,
            [
                UserId {
                    raw: "Grace Hopper (navy) <Grace@Example.TEST>".into(),
                    name: Some("Grace Hopper".into()),
                    email: Some("grace@example.test".into()),
                },
                UserId {
                    raw: "grace.alt@example.test".into(),
                    name: None,
                    email: Some("grace.alt@example.test".into()),
                },
            ]
        );
        // The stored armor round-trips to the same certificate.
        assert_eq!(parse_public_keys(&key.armored).unwrap(), keys);
    }

    #[test]
    fn matches_gnupg_for_real_keys() {
        let ada = &parse_public_keys(ADA_PUBLIC).unwrap()[0];
        assert_eq!(ada.fingerprint, ADA_FINGERPRINT);
        assert_eq!(ada.key_id, "2AD72CCA2C39F415");
        assert_eq!(ada.algorithm, "EdDSA (Ed25519)");
        assert_eq!(ada.created_at, 1_797_523_283);
        let uid = ada.primary_user_id().unwrap();
        assert_eq!(uid.name.as_deref(), Some("Ada Lovelace"));
        assert_eq!(uid.email.as_deref(), Some("ada@example.test"));

        let bob = &parse_public_keys(BOB_PUBLIC).unwrap()[0];
        assert_eq!(bob.fingerprint, BOB_FINGERPRINT);
        assert_eq!(bob.key_id, "999F4F3E7EDD174A");
        assert_eq!(bob.algorithm, "RSA 2048");
        assert_eq!(bob.created_at, 1_797_523_284);

        // Two certificates in one block come back separately.
        let joined = {
            let mut data = dearmor(ADA_PUBLIC).unwrap().data;
            data.extend(dearmor(BOB_PUBLIC).unwrap().data);
            armor("PUBLIC KEY BLOCK", &data)
        };
        let keys = parse_public_keys(&joined).unwrap();
        let fingerprints: Vec<_> = keys.iter().map(|k| k.fingerprint.as_str()).collect();
        assert_eq!(fingerprints, [ADA_FINGERPRINT, BOB_FINGERPRINT]);
        assert_eq!(parse_public_keys(&keys[1].armored).unwrap()[0], keys[1]);
    }

    #[test]
    fn tolerates_armor_headers_crlf_and_a_missing_checksum() {
        let with_headers = ADA_PUBLIC
            .replacen(
                "BLOCK-----\n",
                "BLOCK-----\nVersion: GnuPG v2\nComment: https://example.test\n",
                1,
            )
            .replace('\n', "\r\n");
        assert_eq!(
            parse_public_keys(&with_headers).unwrap()[0].fingerprint,
            ADA_FINGERPRINT
        );
        let no_checksum: String = ADA_PUBLIC
            .lines()
            .filter(|line| !line.starts_with('='))
            .map(|line| format!("{line}\n"))
            .collect();
        let pasted = format!("Here is my key:\n\n{no_checksum}\nThanks!");
        assert_eq!(
            parse_public_keys(&pasted).unwrap()[0].fingerprint,
            ADA_FINGERPRINT
        );
    }

    #[test]
    fn rejects_short_decoded_checksums_and_truncated_rsa_material() {
        for checksum in ["AA==", "AAA="] {
            let armored = format!("-----BEGIN PGP PUBLIC KEY BLOCK-----\n\nYQ==\n={checksum}\n-----END PGP PUBLIC KEY BLOCK-----");
            assert_eq!(parse_public_keys(&armored), Err(PgpError::Checksum));
        }
        let body = synthetic_rsa_body();
        for length in 6..body.len() {
            let data = packet(TAG_PUBLIC_KEY, &body[..length]);
            assert!(matches!(
                parse_public_keys(&armor("PUBLIC KEY BLOCK", &data)),
                Err(PgpError::Malformed(_))
            ));
        }
    }

    #[test]
    fn rejects_truncated_ec_points_and_non_certificate_packets() {
        let mut data = dearmor(ADA_PUBLIC).unwrap().data;
        let invalid_subkey = vec![4, 0, 0, 0, 0, 19, 1, 0x2b, 0, 8];
        let extra = packet(TAG_PUBLIC_SUBKEY, &invalid_subkey);
        let mut with_subkey = data.clone();
        with_subkey.extend(extra);
        assert!(matches!(
            parse_public_keys(&armor("PUBLIC KEY BLOCK", &with_subkey)),
            Err(PgpError::Malformed(_))
        ));
        data.extend(packet(8, &[]));
        assert!(matches!(
            parse_public_keys(&armor("PUBLIC KEY BLOCK", &data)),
            Err(PgpError::Malformed(_))
        ));
    }

    #[tokio::test]
    async fn encrypt_validates_recipient_before_invoking_gpg() {
        let gpg = Gpg {
            program: "nonexistent-gpg-for-test".into(),
            version: String::new(),
        };
        assert!(matches!(
            gpg.encrypt(&[], &["invalid fingerprint".into()], b"message")
                .await,
            Err(GpgError::InvalidRecipient(_))
        ));
    }

    #[test]
    fn rejects_private_keys() {
        assert_eq!(
            parse_public_keys(&synthetic_block("PRIVATE KEY BLOCK", TAG_SECRET_KEY)),
            Err(PgpError::PrivateKey)
        );
        let mixed = format!(
            "{ADA_PUBLIC}\n{}",
            synthetic_block("PRIVATE KEY BLOCK", TAG_SECRET_KEY)
        );
        assert_eq!(parse_public_keys(&mixed), Err(PgpError::PrivateKey));
        // Secret packets are refused even under a public header.
        assert_eq!(
            parse_public_keys(&synthetic_block("PUBLIC KEY BLOCK", TAG_SECRET_KEY)),
            Err(PgpError::PrivateKey)
        );
        let mut data = dearmor(ADA_PUBLIC).unwrap().data;
        data.extend(packet(TAG_SECRET_SUBKEY, &synthetic_rsa_body()));
        assert_eq!(
            parse_public_keys(&armor("PUBLIC KEY BLOCK", &data)),
            Err(PgpError::PrivateKey)
        );
    }

    #[test]
    fn rejects_corrupted_or_unsupported_armor() {
        // One flipped base64 character: the checksum catches it.
        let line = ADA_PUBLIC.lines().nth(3).unwrap();
        let mut flipped = line.to_owned();
        let replacement = if flipped.starts_with('A') { "B" } else { "A" };
        flipped.replace_range(0..1, replacement);
        assert_eq!(
            parse_public_keys(&ADA_PUBLIC.replace(line, &flipped)),
            Err(PgpError::Checksum)
        );
        assert_eq!(parse_public_keys("not a key"), Err(PgpError::NoArmor));
        assert!(matches!(
            parse_public_keys(
                ADA_PUBLIC
                    .trim_end()
                    .trim_end_matches("-----END PGP PUBLIC KEY BLOCK-----")
            ),
            Err(PgpError::Malformed(_))
        ));
        assert!(matches!(
            parse_public_keys(&ADA_PUBLIC.replace("=SfXX", "=!!!!")),
            Err(PgpError::Checksum)
        ));
        assert_eq!(
            parse_public_keys(ADA_CLEARSIGNED),
            Err(PgpError::WrongBlock("signed message".into()))
        );
        assert!(matches!(
            parse_public_keys(&armor("PUBLIC KEY BLOCK", &[0xC6, 0x10, 4, 0])),
            Err(PgpError::Malformed(_))
        ));
        // Version 3 and 5 keys are refused rather than misread.
        let mut v5 = synthetic_rsa_body();
        v5[0] = 5;
        assert_eq!(
            parse_public_keys(&armor("PUBLIC KEY BLOCK", &packet(TAG_PUBLIC_KEY, &v5))),
            Err(PgpError::UnsupportedVersion(5))
        );
        // A block that opens with a user ID is not a certificate.
        assert!(matches!(
            parse_public_keys(&armor("PUBLIC KEY BLOCK", &packet(TAG_USER_ID, b"x"))),
            Err(PgpError::Malformed(_))
        ));
        assert_eq!(
            parse_public_keys(&"A".repeat(MAX_ARMOR_BYTES + 1)),
            Err(PgpError::TooLarge)
        );
    }

    #[test]
    fn retain_user_ids_rebuilds_the_certificate_with_only_the_kept_identities() {
        let mut data = dearmor(&synthetic_block("PUBLIC KEY BLOCK", TAG_PUBLIC_KEY))
            .unwrap()
            .data;
        data.extend(packet(TAG_USER_ATTRIBUTE, b"\x01photo"));
        data.extend(packet(TAG_PUBLIC_SUBKEY, &synthetic_rsa_body()));
        let key = &parse_public_keys(&armor("PUBLIC KEY BLOCK", &data)).unwrap()[0];
        assert_eq!(key.user_ids.len(), 2);

        let alt = |uid: &UserId| uid.email.as_deref() == Some("grace.alt@example.test");
        let filtered = retain_user_ids(key, alt).unwrap();
        assert_eq!(filtered.fingerprint, key.fingerprint);
        assert_eq!(filtered.user_ids, [key.user_ids[1].clone()]);
        // The armored block itself no longer carries the other identities.
        let reparsed = &parse_public_keys(&filtered.armored).unwrap()[0];
        assert_eq!(reparsed, &filtered);
        let packets = dearmor(&filtered.armored).unwrap().data;
        let tags: Vec<u8> = super::packets(&packets)
            .unwrap()
            .iter()
            .map(|p| p.tag)
            .collect();
        assert_eq!(tags, [TAG_PUBLIC_KEY, TAG_USER_ID, TAG_PUBLIC_SUBKEY]);

        assert!(retain_user_ids(key, |_| false).is_err());
    }

    #[test]
    fn parses_old_format_packet_headers() {
        let body = synthetic_rsa_body();
        let mut old = vec![0x99, 0, body.len() as u8];
        old.extend(&body);
        old.extend([0xB4, 3]);
        old.extend(b"Bob");
        let key = &parse_public_keys(&armor("PUBLIC KEY BLOCK", &old)).unwrap()[0];
        let new =
            &parse_public_keys(&synthetic_block("PUBLIC KEY BLOCK", TAG_PUBLIC_KEY)).unwrap()[0];
        assert_eq!(key.fingerprint, new.fingerprint);
        assert_eq!(key.user_ids[0].name.as_deref(), Some("Bob"));
        assert_eq!(key.user_ids[0].email, None);
    }

    #[test]
    fn normalizes_fingerprints_and_user_ids() {
        assert_eq!(
            normalize_fingerprint("51e8 4fbf bcd4 af80 0903  86d5 2ad7 2cca 2c39 f415").as_deref(),
            Some(ADA_FINGERPRINT)
        );
        assert_eq!(normalize_fingerprint("2AD72CCA2C39F415"), None);
        assert_eq!(normalize_fingerprint(&"G".repeat(40)), None);
        let uid = parse_user_id("\"Doe, Jane\" <jane@EXAMPLE.test>\u{7}");
        assert_eq!(uid.name.as_deref(), Some("Doe, Jane"));
        assert_eq!(uid.email.as_deref(), Some("jane@example.test"));
        assert_eq!(parse_user_id("Just A Name").email, None);
        assert_eq!(parse_user_id("Bad <not an email>").email, None);
    }

    #[test]
    fn reads_gpg_verify_status_lines() {
        let lines = |text: &str| status_lines(text);
        let good = Verification::from_status(&lines(
            "[GNUPG:] NEWSIG ada@example.test\n\
             [GNUPG:] GOODSIG 2AD72CCA2C39F415 Ada Lovelace <ada@example.test>\n\
             [GNUPG:] VALIDSIG 51E84FBFBCD4AF80090386D52AD72CCA2C39F415 2026-12-17 1 0 4 0 22 10 01 51E84FBFBCD4AF80090386D52AD72CCA2C39F415\n\
             gpg: Good signature",
        ));
        assert_eq!(good.result, SignatureStatus::Good);
        assert_eq!(good.key_id.as_deref(), Some("2AD72CCA2C39F415"));
        assert_eq!(good.fingerprint.as_deref(), Some(ADA_FINGERPRINT));
        assert_eq!(
            good.signer_user_id.as_deref(),
            Some("Ada Lovelace <ada@example.test>")
        );

        let unknown = Verification::from_status(&lines(
            "[GNUPG:] ERRSIG 2AD72CCA2C39F415 22 10 01 1797523289 9 51E84FBFBCD4AF80090386D52AD72CCA2C39F415\n\
             [GNUPG:] NO_PUBKEY 2AD72CCA2C39F415",
        ));
        assert_eq!(unknown.result, SignatureStatus::UnknownKey);
        assert_eq!(unknown.fingerprint.as_deref(), Some(ADA_FINGERPRINT));

        let mixed = Verification::from_status(&lines(
            "[GNUPG:] GOODSIG 1111111111111111 A\n[GNUPG:] BADSIG 2222222222222222 B",
        ));
        assert_eq!(mixed.result, SignatureStatus::Bad);
        assert_eq!(mixed.key_id.as_deref(), Some("2222222222222222"));

        let none = Verification::from_status(&lines("[GNUPG:] NODATA 1"));
        assert_eq!(none.result, SignatureStatus::NoSignature);
        assert_eq!(
            parse_version("gpg (GnuPG) 2.5.22\nlibgcrypt 1.12.3").as_deref(),
            Some("2.5.22")
        );
        assert_eq!(parse_version("something else 1.0"), None);
    }

    #[test]
    fn signature_metadata_belongs_to_the_selected_signature() {
        let valid = format!("VALIDSIG {ADA_FINGERPRINT}");
        let bad = "BADSIG 2222222222222222 Other signer".to_owned();
        let good = "GOODSIG 2AD72CCA2C39F415 Ada".to_owned();
        for status in [
            vec![good.clone(), valid.clone(), bad.clone()],
            vec![bad.clone(), good.clone(), valid.clone()],
        ] {
            let result = Verification::from_status(&status);
            assert_eq!(result.result, SignatureStatus::Bad);
            assert_eq!(result.key_id.as_deref(), Some("2222222222222222"));
            assert_eq!(result.fingerprint, None);
        }
        let result = Verification::from_status(&[
            "ERRSIG 1111111111111111".into(),
            "NO_PUBKEY 2222222222222222".into(),
        ]);
        assert_eq!(result.result, SignatureStatus::Error);
    }

    #[test]
    fn wkd_hash_and_urls_match_rfc_vectors() {
        // RFC draft-koch-openpgp-webkey-service section 3.1 test vector.
        assert_eq!(wkd_hash("Joe.Doe"), "iy9q119eutrkn8s1mk4r39qejnbu3n5q");
        assert_eq!(wkd_hash("joe.doe"), "iy9q119eutrkn8s1mk4r39qejnbu3n5q");
        assert_eq!(wkd_hash("JOE.DOE"), "iy9q119eutrkn8s1mk4r39qejnbu3n5q");

        let (advanced, direct) = wkd_urls("Joe.Doe@Example.ORG").unwrap();
        assert_eq!(
            advanced,
            "https://openpgpkey.example.org/.well-known/openpgpkey/example.org/hu/iy9q119eutrkn8s1mk4r39qejnbu3n5q?l=Joe.Doe"
        );
        assert_eq!(
            direct,
            "https://example.org/.well-known/openpgpkey/hu/iy9q119eutrkn8s1mk4r39qejnbu3n5q?l=Joe.Doe"
        );

        let (plus_adv, _) = wkd_urls("alice+pgp@example.org").unwrap();
        assert!(plus_adv.ends_with("?l=alice%2Bpgp"));

        assert_eq!(wkd_urls("not-an-email"), None);
        assert_eq!(wkd_urls("alice@localhost"), None);
        assert_eq!(wkd_urls("@example.org"), None);
    }

    #[test]
    fn parse_public_keys_auto_handles_binary_and_armored_and_rejects_secret() {
        let binary = dearmor(ADA_PUBLIC).unwrap().data;
        let from_binary = parse_public_keys_auto(&binary).unwrap();
        assert_eq!(from_binary.len(), 1);
        assert_eq!(from_binary[0].fingerprint, ADA_FINGERPRINT);
        assert!(from_binary[0]
            .armored
            .starts_with("-----BEGIN PGP PUBLIC KEY BLOCK-----"));
        assert_eq!(
            parse_public_keys(&from_binary[0].armored).unwrap()[0].fingerprint,
            ADA_FINGERPRINT
        );

        let from_armored = parse_public_keys_auto(ADA_PUBLIC.as_bytes()).unwrap();
        assert_eq!(from_armored[0].fingerprint, ADA_FINGERPRINT);

        let secret_binary = packet(TAG_SECRET_KEY, &synthetic_rsa_body());
        assert_eq!(
            parse_public_keys_auto(&secret_binary),
            Err(PgpError::PrivateKey)
        );
    }

    #[test]
    fn isolated_home_is_private_and_removed_on_drop() {
        let home = IsolatedHome::create().unwrap();
        let path = home.path().to_owned();
        assert!(path.is_dir());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o700);
        }
        drop(home);
        assert!(!path.exists());
    }

    /// Runs only where GnuPG is installed; CI without it skips.
    #[tokio::test]
    async fn gpg_bridge_verifies_encrypts_signs_and_decrypts() {
        let Some(gpg) = test_gpg().await else {
            eprintln!("gpg not installed; skipping the bridge round trip");
            return;
        };
        let keys = vec![ADA_PUBLIC.to_owned()];
        let good = gpg.verify(&keys, ADA_CLEARSIGNED.as_bytes()).await.unwrap();
        assert_eq!(good.result, SignatureStatus::Good);
        assert_eq!(good.fingerprint.as_deref(), Some(ADA_FINGERPRINT));
        let tampered = ADA_CLEARSIGNED.replace("Hello from Ada.", "Hello from Eve.");
        let bad = gpg.verify(&keys, tampered.as_bytes()).await.unwrap();
        assert_eq!(bad.result, SignatureStatus::Bad);
        let unknown = gpg.verify(&[], ADA_CLEARSIGNED.as_bytes()).await.unwrap();
        assert_eq!(unknown.result, SignatureStatus::UnknownKey);

        let message = gpg
            .encrypt(
                &[ADA_PUBLIC.to_owned(), BOB_PUBLIC.to_owned()],
                &[ADA_FINGERPRINT.to_owned(), BOB_FINGERPRINT.to_owned()],
                b"secret plans",
            )
            .await
            .unwrap();
        assert!(message.starts_with("-----BEGIN PGP MESSAGE-----"));
        assert!(!message.contains("secret plans"));
        assert_eq!(
            gpg.encrypt(&keys, &[BOB_FINGERPRINT.to_owned()], b"x")
                .await,
            Err(GpgError::InvalidRecipient(BOB_FINGERPRINT.to_owned()))
        );

        // Sign and decrypt need a secret key, which needs gpg-agent. A
        // throwaway key in an isolated home keeps the user's keyring untouched.
        let home = IsolatedHome::create().unwrap();
        let mut keygen = tokio::process::Command::new(&gpg.program);
        keygen
            .arg("--homedir")
            .arg(home.path())
            .args(["--batch", "--passphrase", "", "--quick-gen-key"])
            .args([
                "Test <test@example.test>",
                "future-default",
                "default",
                "never",
            ])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let generated = keygen.status().await.is_ok_and(|status| status.success());
        if generated {
            let listing = tokio::process::Command::new(&gpg.program)
                .arg("--homedir")
                .arg(home.path())
                .args(["--batch", "--with-colons", "--list-secret-keys"])
                .output()
                .await
                .unwrap();
            let listing = String::from_utf8_lossy(&listing.stdout);
            let fingerprint = listing
                .lines()
                .find_map(|line| line.strip_prefix("fpr:"))
                .and_then(|line| line.split(':').find(|field| field.len() == 40))
                .unwrap()
                .to_owned();
            let export = tokio::process::Command::new(&gpg.program)
                .arg("--homedir")
                .arg(home.path())
                .args(["--batch", "--armor", "--export", &fingerprint])
                .output()
                .await
                .unwrap();
            let public = String::from_utf8(export.stdout).unwrap();
            assert_eq!(
                parse_public_keys(&public).unwrap()[0].fingerprint,
                fingerprint
            );

            let own = GpgHome::Isolated(home.path());
            let signed = gpg
                .clearsign(own, &fingerprint, b"signed text\n")
                .await
                .unwrap();
            let checked = gpg
                .verify(std::slice::from_ref(&public), signed.as_bytes())
                .await
                .unwrap();
            assert_eq!(checked.result, SignatureStatus::Good);
            assert_eq!(checked.fingerprint.as_deref(), Some(fingerprint.as_str()));

            let sealed = gpg
                .encrypt(&[public], &[fingerprint], b"for my eyes")
                .await
                .unwrap();
            let opened = gpg.decrypt(own, sealed.as_bytes()).await.unwrap();
            assert_eq!(opened, b"for my eyes");
        } else {
            eprintln!("gpg could not generate a test key; skipping sign/decrypt");
        }
        let _ = tokio::process::Command::new("gpgconf")
            .arg("--homedir")
            .arg(home.path())
            .args(["--kill", "all"])
            .status()
            .await;
    }
}
