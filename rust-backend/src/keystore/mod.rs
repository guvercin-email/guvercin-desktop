//! Master key storage in the OS credential store, with an upgrade path for
//! installations that previously used an app-data key file.

use std::path::{Path, PathBuf};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

#[derive(Debug)]
pub enum KeyStoreError {
    NotFound,
    Other(String),
}

const MASTER_KEY_LEN: usize = 32;

fn entry() -> Result<keyring::Entry, KeyStoreError> {
    keyring::Entry::new("com.guvercin.app", "database-master-key").map_err(keyring_error)
}

fn keyring_error(error: keyring::Error) -> KeyStoreError {
    match error {
        keyring::Error::NoEntry => KeyStoreError::NotFound,
        other => KeyStoreError::Other(other.to_string()),
    }
}

fn validate_key(key: &[u8]) -> Result<(), KeyStoreError> {
    if key.len() == MASTER_KEY_LEN {
        Ok(())
    } else {
        Err(KeyStoreError::Other(
            "Master key has an invalid length.".into(),
        ))
    }
}

fn load_key(path: &Path, entry: &keyring::Entry) -> Result<Vec<u8>, KeyStoreError> {
    let legacy = match std::fs::read(path) {
        Ok(bytes) => {
            let bytes = Zeroizing::new(bytes);
            validate_key(&bytes)?;
            Some(bytes)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(KeyStoreError::Other(error.to_string())),
    };

    let saved = match entry.get_secret() {
        Ok(bytes) => Zeroizing::new(bytes),
        Err(keyring::Error::NoEntry) => {
            let Some(legacy) = &legacy else {
                return Err(KeyStoreError::NotFound);
            };
            entry.set_secret(legacy).map_err(keyring_error)?;
            Zeroizing::new(entry.get_secret().map_err(keyring_error)?)
        }
        Err(error) => return Err(keyring_error(error)),
    };
    validate_key(&saved)?;
    if let Some(legacy) = legacy {
        if !bool::from(saved.as_slice().ct_eq(legacy.as_slice())) {
            return Err(KeyStoreError::Other(
                "The legacy and platform master keys differ. The legacy file was preserved.".into(),
            ));
        }
        if let Err(error) = std::fs::remove_file(path) {
            if error.kind() != std::io::ErrorKind::NotFound {
                return Err(KeyStoreError::Other(error.to_string()));
            }
        }
    }
    Ok(saved.to_vec())
}

pub async fn load_master_key() -> Result<Vec<u8>, KeyStoreError> {
    tokio::task::spawn_blocking(|| load_key(&legacy_key_path(), &entry()?))
        .await
        .map_err(|error| KeyStoreError::Other(error.to_string()))?
}

pub async fn store_master_key(key: &[u8]) -> Result<(), KeyStoreError> {
    validate_key(key)?;
    let key = Zeroizing::new(key.to_vec());
    tokio::task::spawn_blocking(move || {
        let entry = entry()?;
        match entry.get_secret() {
            Ok(existing) => {
                let existing = Zeroizing::new(existing);
                if !bool::from(existing.as_slice().ct_eq(key.as_slice())) {
                    return Err(KeyStoreError::Other(
                        "A different master key already exists.".into(),
                    ));
                }
            }
            Err(keyring::Error::NoEntry) => entry.set_secret(&key).map_err(keyring_error)?,
            Err(error) => return Err(keyring_error(error)),
        }
        let verified = Zeroizing::new(entry.get_secret().map_err(keyring_error)?);
        if !bool::from(verified.as_slice().ct_eq(key.as_slice())) {
            return Err(KeyStoreError::Other(
                "Could not verify the stored master key.".into(),
            ));
        }
        Ok(())
    })
    .await
    .map_err(|error| KeyStoreError::Other(error.to_string()))?
}

/// Keychain account for the passphrase that encrypts scheduled backups. The
/// profile directory is hashed into the name so two profiles on one machine
/// (`DATABASE_DIR`) never share or overwrite each other's passphrase.
fn backup_passphrase_account(profile_dir: &Path) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(profile_dir.to_string_lossy().as_bytes());
    format!("scheduled-backup-passphrase-{}", hex::encode(&digest[..8]))
}

#[cfg(target_os = "linux")]
fn backup_session_bus_available(
    address: Option<&std::ffi::OsStr>,
    runtime_dir: Option<&Path>,
) -> bool {
    use std::os::unix::fs::FileTypeExt;

    address.is_some_and(|address| !address.is_empty())
        || runtime_dir.is_some_and(|dir| {
            dir.join("bus")
                .metadata()
                .is_ok_and(|metadata| metadata.file_type().is_socket())
        })
}

#[cfg(not(test))]
fn backup_passphrase_entry(profile_dir: &Path) -> Result<keyring::Entry, KeyStoreError> {
    // With no session bus, libdbus may attempt an interactive autolaunch.
    // A headless scheduled-backup process has no session in which to do that.
    #[cfg(target_os = "linux")]
    if !backup_session_bus_available(
        std::env::var_os("DBUS_SESSION_BUS_ADDRESS").as_deref(),
        std::env::var_os("XDG_RUNTIME_DIR")
            .as_deref()
            .map(Path::new),
    ) {
        return Err(KeyStoreError::Other(
            "The Secret Service session bus is unavailable.".into(),
        ));
    }
    keyring::Entry::new("com.guvercin.app", &backup_passphrase_account(profile_dir))
        .map_err(keyring_error)
}

/// Tests must not touch the real OS keychain, so they share one in-memory
/// credential per profile directory instead.
#[cfg(test)]
fn backup_passphrase_entry(profile_dir: &Path) -> Result<keyring::Entry, KeyStoreError> {
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    type Slot = Arc<Mutex<Option<Zeroizing<Vec<u8>>>>>;

    struct Shared(Slot);

    impl std::fmt::Debug for Shared {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.debug_struct("Shared").finish_non_exhaustive()
        }
    }

    impl keyring::credential::CredentialApi for Shared {
        fn set_secret(&self, secret: &[u8]) -> keyring::Result<()> {
            *self.0.lock().unwrap() = Some(Zeroizing::new(secret.to_vec()));
            Ok(())
        }
        fn get_secret(&self) -> keyring::Result<Vec<u8>> {
            self.0
                .lock()
                .unwrap()
                .as_ref()
                .map(|secret| secret.to_vec())
                .ok_or(keyring::Error::NoEntry)
        }
        fn delete_credential(&self) -> keyring::Result<()> {
            self.0
                .lock()
                .unwrap()
                .take()
                .map(drop)
                .ok_or(keyring::Error::NoEntry)
        }
        fn as_any(&self) -> &dyn std::any::Any {
            self
        }
    }

    static STORE: Mutex<Option<HashMap<String, Slot>>> = Mutex::new(None);
    let slot = STORE
        .lock()
        .unwrap()
        .get_or_insert_with(HashMap::new)
        .entry(backup_passphrase_account(profile_dir))
        .or_default()
        .clone();
    Ok(keyring::Entry::new_with_credential(Box::new(Shared(slot))))
}

/// Read the scheduled-backup passphrase, or `None` if none is stored.
pub async fn load_backup_passphrase(
    profile_dir: &Path,
) -> Result<Option<Zeroizing<String>>, KeyStoreError> {
    let profile_dir = profile_dir.to_path_buf();
    tokio::task::spawn_blocking(
        move || match backup_passphrase_entry(&profile_dir)?.get_secret() {
            Ok(bytes) => String::from_utf8(bytes)
                .map(|text| Some(Zeroizing::new(text)))
                .map_err(|error| {
                    drop(Zeroizing::new(error.into_bytes()));
                    KeyStoreError::Other("The stored passphrase is invalid.".into())
                }),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(keyring_error(error)),
        },
    )
    .await
    .map_err(|error| KeyStoreError::Other(error.to_string()))?
}

/// Store, replace, or (with `None`) delete the scheduled-backup passphrase.
pub async fn store_backup_passphrase(
    profile_dir: &Path,
    passphrase: Option<Zeroizing<String>>,
) -> Result<(), KeyStoreError> {
    let profile_dir = profile_dir.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let entry = backup_passphrase_entry(&profile_dir)?;
        match passphrase {
            Some(passphrase) => entry
                .set_secret(passphrase.as_bytes())
                .map_err(keyring_error),
            None => match entry.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                Err(error) => Err(keyring_error(error)),
            },
        }
    })
    .await
    .map_err(|error| KeyStoreError::Other(error.to_string()))?
}

fn legacy_key_path() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("com.guvercin.app")
        .join("master.key")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "linux")]
    #[test]
    fn headless_backup_keyring_needs_a_session_bus() {
        use std::{ffi::OsStr, os::unix::net::UnixListener};

        let dir = tempfile::tempdir().unwrap();
        assert!(!backup_session_bus_available(None, None));
        assert!(!backup_session_bus_available(
            Some(OsStr::new("")),
            Some(dir.path())
        ));
        let _bus = UnixListener::bind(dir.path().join("bus")).unwrap();
        assert!(backup_session_bus_available(None, Some(dir.path())));
        assert!(backup_session_bus_available(
            Some(OsStr::new("unix:path=/run/user/1000/bus")),
            None
        ));
    }

    #[test]
    fn migrates_legacy_key_and_preserves_the_file_if_keys_disagree() {
        let dir =
            std::env::temp_dir().join(format!("guvercin-keystore-{:016x}", rand::random::<u64>()));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("master.key");
        let entry =
            keyring::Entry::new_with_credential(Box::new(keyring::mock::MockCredential::default()));
        let legacy = [7; MASTER_KEY_LEN];
        std::fs::write(&path, legacy).unwrap();

        entry.set_secret(&[8; MASTER_KEY_LEN]).unwrap();
        assert!(matches!(
            load_key(&path, &entry),
            Err(KeyStoreError::Other(_))
        ));
        assert!(path.exists());

        entry.delete_credential().unwrap();
        assert_eq!(load_key(&path, &entry).unwrap(), legacy);
        assert!(!path.exists());
        assert_eq!(entry.get_secret().unwrap(), legacy);
        std::fs::remove_dir(dir).unwrap();
    }
}
