//! Encrypted profile backup envelope and manifest.
//!
//! V1: GUVBAK magic (6 bytes), version (1 byte), salt (16 bytes), nonce
//! (12 bytes), then ChaCha20-Poly1305 ciphertext and tag. The entire header
//! is AAD. V1 contains JSON directly. V2 contains compressed JSON (one LZ4 block) and
//! uses the same PBKDF2-HMAC-SHA256 parameters.

use std::collections::HashSet;

use chacha20poly1305::{
    aead::{AeadInPlace, KeyInit},
    ChaCha20Poly1305, Nonce,
};
use hkdf::hmac::{Hmac, Mac};
use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::Sha256;
use zeroize::{Zeroize, Zeroizing};

pub(crate) const VERSION: u8 = 1;
const V1_MAX_BYTES: usize = 8 * 1024 * 1024;
pub(crate) const FULL_VERSION: u8 = 2;
pub(crate) const MAX_BACKUP_BYTES: usize = 64 * 1024 * 1024;
pub(crate) const MAX_UNCOMPRESSED_BYTES: usize = 256 * 1024 * 1024;

#[derive(Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Mode {
    #[default]
    Lightweight,
    Full,
}

impl Mode {
    pub fn version(self) -> u8 {
        match self {
            Self::Lightweight => VERSION,
            Self::Full => FULL_VERSION,
        }
    }
}

pub(crate) type Cache = std::collections::BTreeMap<String, Vec<Value>>;
const MAGIC: &[u8; 6] = b"GUVBAK";
const SALT_START: usize = MAGIC.len() + 1;
const NONCE_START: usize = SALT_START + 16;
const HEADER_LEN: usize = NONCE_START + 12;
const TAG_LEN: usize = 16;
const ITERATIONS: u32 = 600_000;

#[derive(Debug, thiserror::Error)]
pub(crate) enum BackupError {
    #[error("A backup passphrase of 1 to 1024 bytes is required.")]
    Passphrase,
    #[error("The backup is too large.")]
    TooLarge,
    #[error("The backup file is truncated.")]
    Truncated,
    #[error("The backup file header is invalid.")]
    Header,
    #[error("This backup version is not supported.")]
    Version,
    #[error(
        "Could not authenticate the backup. The passphrase is incorrect or the file is damaged."
    )]
    Authentication,
    #[error("The backup manifest is invalid.")]
    Manifest,
    #[error("Client settings must be a JSON object containing only non-secret preferences.")]
    Settings,
    #[error("Could not encrypt the backup.")]
    Encryption,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Manifest {
    pub version: u8,
    pub created_at: String,
    pub accounts: Vec<Account>,
    pub client_settings: Option<Value>,
}

#[derive(Serialize)]
pub(crate) struct Summary {
    version: u8,
    created_at: String,
    mode: Mode,
    payload_bytes: usize,
    uncompressed_bytes: usize,
    account_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    message_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    calendar_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    contact_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    task_count: Option<usize>,
    rules_count: usize,
    saved_searches_count: usize,
    identities_count: usize,
    signatures_count: usize,
}

impl Manifest {
    pub fn mode(&self) -> Mode {
        if self.version == FULL_VERSION {
            Mode::Full
        } else {
            Mode::Lightweight
        }
    }

    pub fn summary(&self, payload_bytes: usize, uncompressed_bytes: usize) -> Summary {
        let count = |table| {
            (self.mode() == Mode::Full).then(|| {
                self.accounts
                    .iter()
                    .filter_map(|account| account.cache.as_ref()?.get(table))
                    .map(Vec::len)
                    .sum()
            })
        };
        Summary {
            version: self.version,
            created_at: self.created_at.clone(),
            mode: self.mode(),
            payload_bytes,
            uncompressed_bytes,
            account_count: self.accounts.len(),
            message_count: count("local_mail_cache"),
            calendar_count: count("events"),
            contact_count: count("contacts"),
            task_count: count("tasks"),
            rules_count: self
                .accounts
                .iter()
                .map(|account| account.rules.len())
                .sum(),
            saved_searches_count: self.accounts.iter().map(|a| a.saved_searches.len()).sum(),
            identities_count: self.accounts.iter().map(|a| a.identities.len()).sum(),
            signatures_count: self.accounts.iter().map(|a| a.signatures.len()).sum(),
        }
    }
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Account {
    pub config: AccountConfig,
    pub rules: Vec<Rule>,
    pub saved_searches: Vec<SavedSearch>,
    pub identities: Vec<Identity>,
    pub signatures: Vec<Signature>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache: Option<Cache>,
}

#[derive(Serialize, Deserialize, sqlx::FromRow)]
pub(crate) struct AccountConfig {
    pub email: String,
    pub provider: String,
    pub display_name: Option<String>,
    pub imap_host: Option<String>,
    pub imap_port: Option<i64>,
    pub imap_security: Option<String>,
    pub smtp_host: Option<String>,
    pub smtp_port: Option<i64>,
    pub smtp_security: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Rule {
    pub name: String,
    pub enabled: bool,
    pub expression: String,
    pub actions: Vec<crate::rules_engine::RuleAction>,
    pub stop_processing: bool,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct SavedSearch {
    pub name: String,
    pub query: Value,
}

#[derive(Serialize, Deserialize, sqlx::FromRow)]
pub(crate) struct Identity {
    pub address: String,
    pub display_name: String,
    pub reply_to: Option<String>,
    pub signature: Option<String>,
    pub is_default: bool,
}

#[derive(Serialize, Deserialize, sqlx::FromRow)]
pub(crate) struct Signature {
    pub name: String,
    pub subject: String,
    pub html: String,
    pub plain: String,
    pub shortcut: Option<String>,
}

pub(crate) fn validate_passphrase(passphrase: &str) -> Result<(), BackupError> {
    if passphrase.is_empty() || passphrase.len() > 1024 {
        return Err(BackupError::Passphrase);
    }
    Ok(())
}

pub(crate) fn validate_mode_settings(
    settings: Option<&Value>,
    mode: Mode,
) -> Result<(), BackupError> {
    fn safe(value: &Value, mode: Mode) -> bool {
        match value {
            Value::Object(fields) => fields.iter().all(|(key, value)| {
                let normalized: String = key
                    .chars()
                    .filter(char::is_ascii_alphanumeric)
                    .map(|c| c.to_ascii_lowercase())
                    .collect();
                ![
                    "password",
                    "passphrase",
                    "token",
                    "secret",
                    "credential",
                    "apikey",
                    "privatekey",
                    "authorization",
                    "codeverifier",
                    "clientassertion",
                ]
                .iter()
                .any(|word| normalized.contains(word))
                    && !matches!(key.as_str(), "__proto__" | "constructor" | "prototype")
                    && (mode == Mode::Lightweight
                        || (!normalized.ends_with("key") && !normalized.contains("oauth")))
                    && safe(value, mode)
            }),
            Value::Array(items) => items.iter().all(|item| safe(item, mode)),
            _ => true,
        }
    }

    if settings.is_some_and(|value| !value.is_object() || !safe(value, mode)) {
        return Err(BackupError::Settings);
    }
    Ok(())
}

// RFC 8018 section 5.2. A 256-bit key requires exactly one SHA-256 output block.
fn derive_key(passphrase: &[u8], salt: &[u8], iterations: u32) -> Zeroizing<[u8; 32]> {
    let prf = <Hmac<Sha256> as Mac>::new_from_slice(passphrase).expect("HMAC accepts any key size");
    let mut first = prf.clone();
    first.update(salt);
    first.update(&1_u32.to_be_bytes());
    let mut block: [u8; 32] = first.finalize().into_bytes().into();
    let mut key = Zeroizing::new(block);
    for _ in 1..iterations {
        let mut mac = prf.clone();
        mac.update(&block);
        block = mac.finalize().into_bytes().into();
        for (out, byte) in key.iter_mut().zip(block.iter()) {
            *out ^= byte;
        }
    }
    block.zeroize();
    key
}

pub(crate) fn encrypt(
    passphrase: &str,
    manifest: &Manifest,
) -> Result<(Vec<u8>, Summary), BackupError> {
    validate_passphrase(passphrase)?;
    validate_manifest(manifest, manifest.version)?;
    let plain = Zeroizing::new(serde_json::to_vec(manifest).map_err(|_| BackupError::Manifest)?);
    let mut payload = if manifest.mode() == Mode::Full {
        if plain.len() > MAX_UNCOMPRESSED_BYTES {
            return Err(BackupError::TooLarge);
        }
        compress(&plain)?
    } else {
        Zeroizing::new(plain.to_vec())
    };
    if HEADER_LEN + payload.len() + TAG_LEN > archive_limit(manifest.version)? {
        return Err(BackupError::TooLarge);
    }

    let mut header = [0_u8; HEADER_LEN];
    header[..MAGIC.len()].copy_from_slice(MAGIC);
    header[MAGIC.len()] = manifest.version;
    OsRng
        .try_fill_bytes(&mut header[SALT_START..])
        .map_err(|_| BackupError::Encryption)?;
    let key = derive_key(
        passphrase.as_bytes(),
        &header[SALT_START..NONCE_START],
        ITERATIONS,
    );
    let cipher = ChaCha20Poly1305::new((&*key).into());
    let tag = cipher
        .encrypt_in_place_detached(
            Nonce::from_slice(&header[NONCE_START..]),
            &header,
            &mut payload,
        )
        .map_err(|_| BackupError::Encryption)?;

    let mut backup = Vec::with_capacity(HEADER_LEN + payload.len() + TAG_LEN);
    backup.extend_from_slice(&header);
    backup.extend_from_slice(&payload);
    backup.extend_from_slice(&tag);
    Ok((backup, manifest.summary(payload.len(), plain.len())))
}

// A v2 payload is one LZ4 block. A bounded hash table finds four-byte matches
// within the block's 16-bit offset window.
fn compress(input: &[u8]) -> Result<Zeroizing<Vec<u8>>, BackupError> {
    const HASH_BITS: u32 = 16;
    let mut positions = vec![usize::MAX; 1 << HASH_BITS];
    let mut output = Zeroizing::new(Vec::new());
    let mut anchor = 0;
    let mut cursor = 0;
    // LZ4 requires the final five bytes to be literals and the final match to
    // start at least twelve bytes before the end of the block.
    while cursor + 12 <= input.len() {
        let word = u32::from_le_bytes(input[cursor..cursor + 4].try_into().unwrap());
        let hash = (word.wrapping_mul(0x9e37_79b1) >> (32 - HASH_BITS)) as usize;
        let previous = std::mem::replace(&mut positions[hash], cursor);
        if previous == usize::MAX
            || cursor - previous > u16::MAX as usize
            || input[previous..previous + 4] != input[cursor..cursor + 4]
        {
            cursor += 1;
            continue;
        }

        let mut length = 4;
        while cursor + length < input.len() - 5
            && input[previous + length] == input[cursor + length]
        {
            length += 1;
        }
        write_literals(&mut output, &input[anchor..cursor], length - 4);
        output.extend_from_slice(&((cursor - previous) as u16).to_le_bytes());
        write_length(&mut output, length - 4);
        if output.len() > MAX_BACKUP_BYTES {
            return Err(BackupError::TooLarge);
        }
        cursor += length;
        anchor = cursor;
    }
    write_literals(&mut output, &input[anchor..], 0);
    Ok(output)
}

fn write_literals(output: &mut Vec<u8>, literals: &[u8], match_length: usize) {
    let token = ((literals.len().min(15) as u8) << 4) | match_length.min(15) as u8;
    output.push(token);
    write_length(output, literals.len());
    output.extend_from_slice(literals);
}

fn write_length(output: &mut Vec<u8>, length: usize) {
    if let Some(extra) = length.checked_sub(15) {
        output.extend(std::iter::repeat_n(255, extra / 255));
        output.push((extra % 255) as u8);
    }
}

fn read_length(input: &mut &[u8], mut length: usize) -> Result<usize, BackupError> {
    if length == 15 {
        loop {
            let (&extra, rest) = input.split_first().ok_or(BackupError::Manifest)?;
            *input = rest;
            length += usize::from(extra);
            if length > MAX_UNCOMPRESSED_BYTES {
                return Err(BackupError::TooLarge);
            }
            if extra != 255 {
                break;
            }
        }
    }
    Ok(length)
}

fn decompress(mut input: &[u8]) -> Result<Zeroizing<Vec<u8>>, BackupError> {
    let mut output = Zeroizing::new(Vec::new());
    while let Some((&token, rest)) = input.split_first() {
        input = rest;
        let literals = read_length(&mut input, usize::from(token >> 4))?;
        let (bytes, rest) = input
            .split_at_checked(literals)
            .ok_or(BackupError::Manifest)?;
        if output.len() + bytes.len() > MAX_UNCOMPRESSED_BYTES {
            return Err(BackupError::TooLarge);
        }
        output.extend_from_slice(bytes);
        if rest.is_empty() {
            return Ok(output);
        }

        let (offset, rest) = rest.split_first_chunk::<2>().ok_or(BackupError::Manifest)?;
        let offset = usize::from(u16::from_le_bytes(*offset));
        if offset == 0 || offset > output.len() {
            return Err(BackupError::Manifest);
        }
        input = rest;
        let length = read_length(&mut input, usize::from(token & 15))? + 4;
        if output.len() + length > MAX_UNCOMPRESSED_BYTES {
            return Err(BackupError::TooLarge);
        }
        for _ in 0..length {
            let byte = output[output.len() - offset];
            output.push(byte);
        }
    }
    Err(BackupError::Manifest)
}

fn archive_limit(version: u8) -> Result<usize, BackupError> {
    match version {
        VERSION => Ok(V1_MAX_BYTES),
        FULL_VERSION => Ok(MAX_BACKUP_BYTES),
        _ => Err(BackupError::Version),
    }
}

fn decrypt_payload(passphrase: &str, backup: &[u8]) -> Result<Zeroizing<Vec<u8>>, BackupError> {
    validate_passphrase(passphrase)?;
    if backup.len() > MAX_BACKUP_BYTES {
        return Err(BackupError::TooLarge);
    }
    if backup.len() < HEADER_LEN + TAG_LEN {
        return Err(BackupError::Truncated);
    }
    let (header, encrypted) = backup.split_at(HEADER_LEN);
    if !header.starts_with(MAGIC) {
        return Err(BackupError::Header);
    }
    if backup.len() > archive_limit(header[MAGIC.len()])? {
        return Err(BackupError::TooLarge);
    }
    let key = derive_key(
        passphrase.as_bytes(),
        &header[SALT_START..NONCE_START],
        ITERATIONS,
    );
    let cipher = ChaCha20Poly1305::new((&*key).into());
    let mut payload = Zeroizing::new(encrypted.to_vec());
    cipher
        .decrypt_in_place(
            Nonce::from_slice(&header[NONCE_START..]),
            header,
            &mut *payload,
        )
        .map_err(|_| BackupError::Authentication)?;
    Ok(payload)
}

fn open_json(passphrase: &str, backup: &[u8]) -> Result<(Zeroizing<Vec<u8>>, usize), BackupError> {
    let payload = decrypt_payload(passphrase, backup)?;
    let payload_bytes = payload.len();
    let plain = if backup[MAGIC.len()] == FULL_VERSION {
        decompress(&payload)?
    } else {
        payload
    };
    Ok((plain, payload_bytes))
}

pub(crate) fn decrypt(passphrase: &str, backup: &[u8]) -> Result<(Manifest, Summary), BackupError> {
    let (plain, payload_bytes) = open_json(passphrase, backup)?;
    let manifest: Manifest = serde_json::from_slice(&plain).map_err(|_| BackupError::Manifest)?;
    validate_manifest(&manifest, backup[MAGIC.len()])?;
    let summary = manifest.summary(payload_bytes, plain.len());
    Ok((manifest, summary))
}

fn validate_manifest(manifest: &Manifest, version: u8) -> Result<(), BackupError> {
    if manifest.version != version {
        return Err(BackupError::Version);
    }
    let mut emails = HashSet::new();
    if chrono::DateTime::parse_from_rfc3339(&manifest.created_at).is_err()
        || manifest.accounts.iter().any(|account| {
            account.cache.is_some() != (version == FULL_VERSION)
                || !emails.insert(account.config.email.as_str())
        })
    {
        return Err(BackupError::Manifest);
    }
    validate_mode_settings(manifest.client_settings.as_ref(), manifest.mode())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;

    pub(crate) fn manifest_json(passphrase: &str, bytes: &[u8]) -> String {
        String::from_utf8(open_json(passphrase, bytes).unwrap().0.to_vec()).unwrap()
    }

    #[test]
    fn lz4_block_supports_overlapping_matches_and_rejects_invalid_offsets() {
        let encoded = b"\x16A\x01\x00\x50abcde";
        let plain = b"AAAAAAAAAAAabcde";
        assert_eq!(&**decompress(encoded).unwrap(), plain);
        assert_eq!(&**compress(plain).unwrap(), encoded);
        for malformed in [b"\x00\x00\x00".as_slice(), b"\x10A\x02\x00", b"\xf0\xff"] {
            assert!(matches!(decompress(malformed), Err(BackupError::Manifest)));
        }
        let long = (0..2048_u64).flat_map(u64::to_le_bytes).collect::<Vec<_>>();
        assert_eq!(&**decompress(&compress(&long).unwrap()).unwrap(), &long);
    }

    #[test]
    fn rejects_decompression_past_the_output_cap_before_copying() {
        let mut block = vec![0x1f, b'A', 1, 0];
        write_length(&mut block, MAX_UNCOMPRESSED_BYTES - 4);
        block.push(0);
        assert!(matches!(decompress(&block), Err(BackupError::TooLarge)));
    }

    #[test]
    fn full_mode_rejects_encryption_keys_in_client_preferences() {
        for key in ["encryptionKey", "sqlcipher_key", "masterKey"] {
            let settings = json!({"preferences": [{ key: "example" }]});
            assert!(matches!(
                validate_mode_settings(Some(&settings), Mode::Full),
                Err(BackupError::Settings)
            ));
        }
    }

    #[test]
    fn opens_a_fixed_v1_archive() {
        use base64::{engine::general_purpose::STANDARD, Engine};

        let bytes = STANDARD
            .decode(concat!(
                "R1VWQkFLAQARIjNEVWZ3iJmqu8zd7v8BI0VniavN7/7cuphWpPI4OeZoudUPHiiF/",
                "qsiA5HJoyZaJQeitHNEZUxUdy3JLvBzQEfD+csB/O5LO4p9f7kyvJzLo4hwur1y",
                "Ohb/21AIumf1nUaFZZGXlRJFE4EjS46Gifv9NyHBvHwyE68d+1eA1zpZcdo3XiDg3jd26MY="
            ))
            .unwrap();
        let (manifest, summary) = decrypt("v1-fixture", &bytes).unwrap();
        assert_eq!(manifest.version, VERSION);
        assert_eq!(manifest.client_settings, Some(json!({"theme":"dark"})));
        let summary = serde_json::to_value(summary).unwrap();
        assert_eq!(summary["mode"], "lightweight");
        assert_eq!(summary["payload_bytes"], summary["uncompressed_bytes"]);
        assert!(summary.get("message_count").is_none());
    }

    #[test]
    fn pbkdf2_matches_known_sha256_vector() {
        assert_eq!(
            hex::encode(derive_key(b"password", b"salt", 2).as_slice()),
            "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43"
        );
    }

    #[test]
    fn authenticates_the_envelope_and_rejects_incomplete_files() {
        let manifest = Manifest {
            version: VERSION,
            created_at: "2026-12-17T00:00:00Z".into(),
            accounts: vec![],
            client_settings: Some(json!({"theme": "dark"})),
        };
        let passphrase = "unique strong phrase";
        let bytes = encrypt(passphrase, &manifest).unwrap().0;
        let repeated = encrypt(passphrase, &manifest).unwrap().0;
        assert_ne!(
            &bytes[SALT_START..HEADER_LEN],
            &repeated[SALT_START..HEADER_LEN]
        );
        assert_eq!(
            decrypt(passphrase, &bytes).unwrap().0.client_settings,
            manifest.client_settings
        );
        assert!(matches!(
            decrypt("wrong", &bytes),
            Err(BackupError::Authentication)
        ));

        for (offset, expected) in [
            (0, BackupError::Header),
            (MAGIC.len(), BackupError::Version),
            (SALT_START, BackupError::Authentication),
            (NONCE_START, BackupError::Authentication),
            (HEADER_LEN, BackupError::Authentication),
            (bytes.len() - 1, BackupError::Authentication),
        ] {
            let mut tampered = bytes.clone();
            tampered[offset] ^= 1;
            let Err(actual) = decrypt(passphrase, &tampered) else {
                panic!("tampered backup accepted");
            };
            assert_eq!(actual.to_string(), expected.to_string());
        }
        assert!(matches!(
            decrypt(passphrase, &bytes[..HEADER_LEN]),
            Err(BackupError::Truncated)
        ));
        assert!(matches!(
            decrypt(passphrase, &bytes[..bytes.len() - 1]),
            Err(BackupError::Authentication)
        ));
    }

    #[test]
    fn an_archive_cannot_have_two_records_for_one_account() {
        let account = json!({
            "config": {"email": "alice@example.test", "provider": "imap"},
            "rules": [], "saved_searches": [], "identities": [], "signatures": []
        });
        let manifest: Manifest = serde_json::from_value(json!({
            "version": VERSION,
            "created_at": "2026-01-01T00:00:00Z",
            "accounts": [account, account]
        }))
        .unwrap();
        assert!(matches!(
            validate_manifest(&manifest, VERSION),
            Err(BackupError::Manifest)
        ));
    }

    #[test]
    fn rejects_credential_fields_in_nested_client_settings() {
        for key in [
            "password",
            "OAuthAccessToken",
            "client_secret",
            "api-key",
            "Authorization",
            "Proxy-Authorization",
            "__proto__",
        ] {
            let settings = json!({"preferences": [{ key: "example" }]});
            assert!(matches!(
                validate_mode_settings(Some(&settings), Mode::Lightweight),
                Err(BackupError::Settings)
            ));
        }
    }
}
