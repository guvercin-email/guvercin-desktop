//! Lightweight profile backup envelope and manifest.
//!
//! V1: GUVBAK magic (6 bytes), version (1 byte), salt (16 bytes), nonce
//! (12 bytes), then ChaCha20-Poly1305 ciphertext and tag. The entire header
//! is AAD. Version 1 fixes the PBKDF2-HMAC-SHA256 parameters.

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
pub(crate) const MAX_BACKUP_BYTES: usize = 8 * 1024 * 1024;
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
    account_count: usize,
    rules_count: usize,
    saved_searches_count: usize,
    identities_count: usize,
    signatures_count: usize,
}

impl Manifest {
    pub fn summary(&self) -> Summary {
        Summary {
            version: self.version,
            created_at: self.created_at.clone(),
            account_count: self.accounts.len(),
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

pub(crate) fn validate_settings(settings: Option<&Value>) -> Result<(), BackupError> {
    fn safe(value: &Value) -> bool {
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
                ]
                .iter()
                .any(|word| normalized.contains(word))
                    && !matches!(key.as_str(), "__proto__" | "constructor" | "prototype")
                    && safe(value)
            }),
            Value::Array(items) => items.iter().all(safe),
            _ => true,
        }
    }

    if settings.is_some_and(|value| !value.is_object() || !safe(value)) {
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

pub(crate) fn encrypt(passphrase: &str, manifest: &Manifest) -> Result<Vec<u8>, BackupError> {
    validate_passphrase(passphrase)?;
    validate_settings(manifest.client_settings.as_ref())?;
    let mut payload =
        Zeroizing::new(serde_json::to_vec(manifest).map_err(|_| BackupError::Manifest)?);
    if HEADER_LEN + payload.len() + TAG_LEN > MAX_BACKUP_BYTES {
        return Err(BackupError::TooLarge);
    }

    let mut header = [0_u8; HEADER_LEN];
    header[..MAGIC.len()].copy_from_slice(MAGIC);
    header[MAGIC.len()] = VERSION;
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
    Ok(backup)
}

fn decrypt_json(passphrase: &str, backup: &[u8]) -> Result<Zeroizing<Vec<u8>>, BackupError> {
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
    if header[MAGIC.len()] != VERSION {
        return Err(BackupError::Version);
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

pub(crate) fn decrypt(passphrase: &str, backup: &[u8]) -> Result<Manifest, BackupError> {
    let manifest: Manifest = serde_json::from_slice(&decrypt_json(passphrase, backup)?)
        .map_err(|_| BackupError::Manifest)?;
    if manifest.version != VERSION {
        return Err(BackupError::Version);
    }
    if chrono::DateTime::parse_from_rfc3339(&manifest.created_at).is_err() {
        return Err(BackupError::Manifest);
    }
    validate_settings(manifest.client_settings.as_ref())?;
    Ok(manifest)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;

    pub(crate) fn manifest_json(passphrase: &str, bytes: &[u8]) -> String {
        String::from_utf8(decrypt_json(passphrase, bytes).unwrap().to_vec()).unwrap()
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
        let bytes = encrypt(passphrase, &manifest).unwrap();
        let repeated = encrypt(passphrase, &manifest).unwrap();
        assert_ne!(
            &bytes[SALT_START..HEADER_LEN],
            &repeated[SALT_START..HEADER_LEN]
        );
        assert_eq!(
            decrypt(passphrase, &bytes).unwrap().client_settings,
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
    fn rejects_credential_fields_in_nested_client_settings() {
        for key in [
            "password",
            "OAuthAccessToken",
            "client_secret",
            "api-key",
            "__proto__",
        ] {
            let settings = json!({"preferences": [{ key: "example" }]});
            assert!(matches!(
                validate_settings(Some(&settings)),
                Err(BackupError::Settings)
            ));
        }
    }
}
