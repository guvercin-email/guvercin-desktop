use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;
use std::{collections::HashMap, sync::Arc};

use sqlx::{
    sqlite::{SqliteConnectOptions, SqlitePoolOptions},
    ConnectOptions, Connection, SqliteConnection, SqlitePool,
};
use tokio::sync::{Mutex, RwLock};

use crate::crypto::CryptoManager;
use crate::error::AppError;
use crate::keystore::{self, KeyStoreError};
use crate::models::TransferSnapshot;

type WorkspaceSyncLocks = HashMap<(i64, &'static str), Arc<Mutex<()>>>;
type UserDbPools = HashMap<i64, Arc<Mutex<UserDbLifecycle>>>;

#[derive(Default)]
enum UserDbLifecycle {
    #[default]
    Unopened,
    Open(SqlitePool),
    Deleted,
}

#[derive(Clone)]
pub struct AppState {
    pub databases_dir: PathBuf,
    /// true = SQLCipher (default), false = plaintext SQLite
    pub encryption_enabled: bool,
    pub transfer_progress: Arc<Mutex<HashMap<i64, TransferSnapshot>>>,
    mail_sync_minutes: Arc<AtomicU32>,
    user_db_pools: Arc<Mutex<UserDbPools>>,
    pub(crate) account_cache_lock: Arc<Mutex<()>>,
    pub(crate) backup_run_lock: Arc<Mutex<()>>,
    pub(crate) backup_settings_lock: Arc<Mutex<()>>,
    workspace_sync: Arc<Mutex<WorkspaceSyncLocks>>,
    inner: Arc<RwLock<Option<Arc<AppStateInner>>>>,
    // Prevent concurrent initialization which can cause duplicate keyring prompts
    init_lock: Arc<Mutex<()>>,
}

#[derive(Clone)]
pub struct AppStateInner {
    pub general_pool: SqlitePool,
    /// None when encryption_enabled = false
    pub crypto: Option<Arc<CryptoManager>>,
}

impl AppState {
    pub async fn initialize(db_dir: Option<PathBuf>) -> Result<Self, AppError> {
        let databases_dir = if let Some(dir) = db_dir {
            dir
        } else {
            detect_databases_dir().map_err(|e| AppError::BadRequest(e.to_string()))?
        };

        tokio::fs::create_dir_all(&databases_dir)
            .await
            .map_err(|e| AppError::BadRequest(format!("Failed to create DB dir: {e}")))?;
        tracing::info!("Using databases directory: {:?}", databases_dir);

        // Read encryption setting from security_settings.json
        let security_file = databases_dir.join("security_settings.json");
        let mut encryption_enabled = match tokio::fs::read_to_string(&security_file).await {
            Ok(s) => {
                let v: serde_json::Value = serde_json::from_str(&s).unwrap_or_default();
                v.get("data_encrypted")
                    .and_then(|b| b.as_bool())
                    .unwrap_or(true)
            }
            Err(_) => true, // default: encrypted
        };

        // The settings file is not authenticated, so it must never be able to
        // decrypt existing data: any encrypted database keeps encryption on.
        if !encryption_enabled
            && encrypted_database_exists(&databases_dir)
                .await
                .map_err(|e| AppError::db(e.into(), databases_dir.display().to_string()))?
        {
            tracing::warn!(
                "security_settings.json disables encryption but encrypted databases exist"
            );
            encryption_enabled = true;
        }
        tracing::info!("Encryption enabled: {encryption_enabled}");

        // In encrypted mode the key is NOT loaded here, so that the OS keychain
        // prompt only appears once the user interacts with an account.
        // Plaintext installations open their database straight away.
        let inner = if encryption_enabled {
            None
        } else {
            let general_db_path = databases_dir.join("general.db");
            let general_db_path_str = general_db_path.to_string_lossy().into_owned();
            let pool = connect_plain(&general_db_path, GENERAL_DB_CONNECTIONS)
                .await
                .map_err(|e| AppError::db(e, &general_db_path_str))?;
            init_general_db(&pool)
                .await
                .map_err(|e| AppError::db(e, &general_db_path_str))?;
            Some(Arc::new(AppStateInner {
                general_pool: pool,
                crypto: None,
            }))
        };

        let state = Self {
            databases_dir,
            encryption_enabled,
            transfer_progress: Arc::new(Mutex::new(HashMap::new())),
            mail_sync_minutes: Arc::new(AtomicU32::new(5)),
            user_db_pools: Arc::new(Mutex::new(HashMap::new())),
            account_cache_lock: Default::default(),
            backup_run_lock: Default::default(),
            backup_settings_lock: Default::default(),
            workspace_sync: Default::default(),
            inner: Arc::new(RwLock::new(inner)),
            init_lock: Arc::new(Mutex::new(())),
        };
        crate::routes::sanitize_account_cache(&state).await;
        Ok(state)
    }

    pub(crate) fn mail_sync_minutes(&self) -> u32 {
        self.mail_sync_minutes.load(Ordering::Relaxed)
    }

    pub(crate) fn set_mail_sync_minutes(&self, minutes: u32) {
        self.mail_sync_minutes.store(minutes, Ordering::Relaxed);
    }

    pub(crate) async fn workspace_sync_lock(
        &self,
        account: i64,
        workspace: &'static str,
    ) -> Arc<Mutex<()>> {
        self.workspace_sync
            .lock()
            .await
            .entry((account, workspace))
            .or_default()
            .clone()
    }

    pub async fn ready_or_none(&self) -> Option<Arc<AppStateInner>> {
        self.inner.read().await.clone()
    }

    pub async fn ensure_ready(
        &self,
        create_if_missing: bool,
    ) -> Result<Arc<AppStateInner>, AppError> {
        self.ensure_ready_with_key(create_if_missing, keystore::load_master_key())
            .await
    }

    async fn ensure_ready_with_key(
        &self,
        create_if_missing: bool,
        load_key: impl Future<Output = Result<Vec<u8>, KeyStoreError>> + Send + 'static,
    ) -> Result<Arc<AppStateInner>, AppError> {
        if let Some(inner) = self.ready_or_none().await {
            return Ok(inner);
        }
        let guard = self.init_lock.clone().lock_owned().await;
        if let Some(inner) = self.ready_or_none().await {
            return Ok(inner);
        }

        // Keychain requests and migrations can outlive an HTTP request. Keep
        // the initialization lock until they finish even if the caller leaves.
        let state = self.clone();
        tokio::spawn(async move {
            let _guard = guard;
            state.unlock(create_if_missing, load_key).await
        })
        .await
        .map_err(|error| AppError::KeyringUnavailable(format!("Database unlock failed: {error}")))?
    }

    async fn unlock(
        &self,
        create_if_missing: bool,
        load_key: impl Future<Output = Result<Vec<u8>, KeyStoreError>>,
    ) -> Result<Arc<AppStateInner>, AppError> {
        if !self.encryption_enabled {
            return self.init_plain().await;
        }

        let raw = match load_key.await {
            Ok(raw) => raw,
            Err(KeyStoreError::NotFound) => {
                let crypto = create_missing_key(
                    &self.databases_dir,
                    create_if_missing,
                    CryptoManager::create_and_store(),
                )
                .await?;
                return self.init_with_crypto(Arc::new(crypto)).await;
            }
            Err(KeyStoreError::Other(e)) => {
                return Err(AppError::KeyringUnavailable(e));
            }
        };

        let crypto = Arc::new(
            CryptoManager::from_raw(raw)
                .map_err(|e| AppError::KeyringUnavailable(e.to_string()))?,
        );
        self.init_with_crypto(crypto).await
    }

    pub(crate) async fn plaintext_databases(&self) -> std::io::Result<Vec<String>> {
        let mut plaintext = Vec::new();
        for path in database_files(&self.databases_dir).await? {
            for file in std::iter::once(path.clone())
                .chain(recovery_candidates(&path))
                .chain([path.with_extension("db.recovering")])
            {
                if database_format(&file).await? == DatabaseFormat::Plaintext {
                    if let Some(name) = path.file_name().and_then(|name| name.to_str()) {
                        plaintext.push(name.to_owned());
                    }
                    break;
                }
            }
        }
        Ok(plaintext)
    }

    async fn user_db_lifecycle(&self, account_id: i64) -> Arc<Mutex<UserDbLifecycle>> {
        self.user_db_pools
            .lock()
            .await
            .entry(account_id)
            .or_default()
            .clone()
    }

    async fn init_with_crypto(
        &self,
        crypto: Arc<CryptoManager>,
    ) -> Result<Arc<AppStateInner>, AppError> {
        let mut guard = self.inner.write().await;
        if let Some(inner) = guard.as_ref() {
            return Ok(inner.clone());
        }

        let general_db_path = self.databases_dir.join("general.db");
        let general_db_path_str = general_db_path.to_string_lossy().into_owned();
        let general_pool = connect_sqlite(&general_db_path, &crypto, GENERAL_DB_CONNECTIONS)
            .await
            .map_err(|e| AppError::db(e, &general_db_path_str))?;
        init_general_db(&general_pool)
            .await
            .map_err(|e| AppError::db(e, &general_db_path_str))?;

        let inner = Arc::new(AppStateInner {
            general_pool,
            crypto: Some(crypto),
        });
        *guard = Some(inner.clone());
        Ok(inner)
    }

    async fn init_plain(&self) -> Result<Arc<AppStateInner>, AppError> {
        let mut guard = self.inner.write().await;
        if let Some(inner) = guard.as_ref() {
            return Ok(inner.clone());
        }
        let general_db_path = self.databases_dir.join("general.db");
        let general_db_path_str = general_db_path.to_string_lossy().into_owned();
        let general_pool = connect_plain(&general_db_path, GENERAL_DB_CONNECTIONS)
            .await
            .map_err(|e| AppError::db(e, &general_db_path_str))?;
        init_general_db(&general_pool)
            .await
            .map_err(|e| AppError::db(e, &general_db_path_str))?;
        let inner = Arc::new(AppStateInner {
            general_pool,
            crypto: None,
        });
        *guard = Some(inner.clone());
        Ok(inner)
    }

    pub async fn require_general_pool(&self) -> Result<SqlitePool, AppError> {
        Ok(self.ensure_ready(false).await?.general_pool.clone())
    }
}

fn detect_databases_dir() -> anyhow::Result<PathBuf> {
    if let Ok(dir) = std::env::var("DATABASE_DIR") {
        return Ok(PathBuf::from(dir));
    }

    if let Some(home) = dirs::home_dir() {
        let p = home.join(".guvercin").join("databases");
        if std::fs::create_dir_all(&p).is_ok() {
            return Ok(p);
        }
    }

    let cwd = std::env::current_dir()?;
    let p = cwd.join("databases");
    Ok(p)
}

const GENERAL_DB_CONNECTIONS: u32 = 1;
/// Lets reads proceed beside a sync write (WAL). A transaction that writes must
/// begin with `BEGIN IMMEDIATE`: a deferred one that reads first fails with
/// `SQLITE_BUSY_SNAPSHOT` if another connection commits in between.
const USER_DB_CONNECTIONS: u32 = 4;

async fn connect_sqlite(
    path: &Path,
    crypto: &CryptoManager,
    max_connections: u32,
) -> sqlx::Result<SqlitePool> {
    let protocol = |e: anyhow::Error| sqlx::Error::Protocol(e.to_string());
    let key_hex = crypto.sqlcipher_key_hex().map_err(protocol)?;

    recover_interrupted_migration(path, Some((crypto, &key_hex))).await?;
    if has_data(path).await {
        if is_plaintext_sqlite(path).await {
            migrate_plaintext_to_sqlcipher(path, &key_hex).await?;
        } else if !opens_with_key(path, &key_hex).await {
            let legacy = crypto
                .legacy_sqlcipher_key_hex_for_db(path)
                .map_err(protocol)?;
            if opens_with_key(path, &legacy).await {
                rekey_sqlcipher(path, &legacy, &key_hex).await?;
            }
        }
    }

    let pool = connect_sqlcipher(path, &key_hex, max_connections).await?;
    // Validate the live database before removing plaintext migration snapshots.
    sqlx::query("SELECT count(*) FROM sqlite_master")
        .fetch_one(&pool)
        .await?;
    for snapshot in recovery_candidates(path).chain([path.with_extension("db.recovering")]) {
        if database_format(&snapshot).await? == DatabaseFormat::Plaintext {
            remove_if_exists(&snapshot).await?;
        }
    }
    Ok(pool)
}

fn key_pragma(key_hex: &str) -> String {
    format!("\"x'{key_hex}'\"")
}

fn keyed_options(path: &Path, key_hex: &str) -> SqliteConnectOptions {
    migration_options(path).pragma("key", key_pragma(key_hex))
}

fn migration_options(path: &Path) -> SqliteConnectOptions {
    SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(false)
        .busy_timeout(Duration::from_secs(10))
        .disable_statement_logging()
}

async fn open_with_key(path: &Path, key_hex: &str) -> sqlx::Result<SqliteConnection> {
    let opts = keyed_options(path, key_hex);
    let mut conn = SqliteConnection::connect_with(&opts).await?;
    sqlx::query("SELECT count(*) FROM sqlite_master")
        .fetch_one(&mut conn)
        .await?;
    Ok(conn)
}

async fn opens_with_key(path: &Path, key_hex: &str) -> bool {
    match open_with_key(path, key_hex).await {
        Ok(conn) => conn.close().await.is_ok(),
        Err(_) => false,
    }
}

/// SQLite rekeys inside a transaction, so an interrupted run leaves the old key.
async fn rekey_sqlcipher(path: &Path, old_hex: &str, new_hex: &str) -> sqlx::Result<()> {
    let mut conn = open_with_key(path, old_hex).await?;
    sqlx::query("PRAGMA journal_mode = DELETE;")
        .execute(&mut conn)
        .await?;
    sqlx::query(&format!("PRAGMA rekey = {};", key_pragma(new_hex)))
        .execute(&mut conn)
        .await?;
    conn.close().await
}

async fn has_data(path: &Path) -> bool {
    tokio::fs::metadata(path).await.is_ok_and(|m| m.len() > 0)
}

const RECOVERY_EXTENSIONS: [&str; 3] = ["db.enc", "db.enc.bak", "db.bak"];

fn recovery_candidates(path: &Path) -> impl Iterator<Item = PathBuf> + '_ {
    RECOVERY_EXTENSIONS
        .iter()
        .map(|ext| path.with_extension(ext))
}

async fn database_files(dir: &Path) -> std::io::Result<Vec<PathBuf>> {
    let mut found = std::collections::BTreeSet::new();
    let mut entries = tokio::fs::read_dir(dir).await?;
    while let Some(entry) = entries.next_entry().await? {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some((stem, rest)) = name.split_once('.') else {
            continue;
        };
        let is_ours = stem == "general" || stem.parse::<i64>().is_ok();
        if is_ours
            && (matches!(rest, "db" | "db.recovering") || RECOVERY_EXTENSIONS.contains(&rest))
        {
            found.insert(dir.join(format!("{stem}.db")));
        }
    }
    Ok(found.into_iter().collect())
}

#[derive(PartialEq, Eq)]
enum DatabaseFormat {
    Empty,
    Plaintext,
    PossiblyEncrypted,
}

async fn database_format(path: &Path) -> std::io::Result<DatabaseFormat> {
    use tokio::io::AsyncReadExt;

    let mut file = match tokio::fs::File::open(path).await {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(DatabaseFormat::Empty);
        }
        Err(error) => return Err(error),
    };
    if file.metadata().await?.len() == 0 {
        return Ok(DatabaseFormat::Empty);
    }
    let mut header = [0_u8; 16];
    match file.read_exact(&mut header).await {
        Ok(_) if &header == b"SQLite format 3\0" => Ok(DatabaseFormat::Plaintext),
        Ok(_) => Ok(DatabaseFormat::PossiblyEncrypted),
        Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => {
            Ok(DatabaseFormat::PossiblyEncrypted)
        }
        Err(error) => Err(error),
    }
}

async fn encrypted_database_exists(dir: &Path) -> std::io::Result<bool> {
    for path in database_files(dir).await? {
        for file in std::iter::once(path.clone()).chain(recovery_candidates(&path)) {
            if database_format(&file).await? == DatabaseFormat::PossiblyEncrypted {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

async fn create_missing_key(
    dir: &Path,
    create_if_missing: bool,
    create: impl Future<Output = Result<CryptoManager, KeyStoreError>>,
) -> Result<CryptoManager, AppError> {
    if encrypted_database_exists(dir).await.map_err(|e| {
        AppError::KeyringUnavailable(format!(
            "Cannot check for existing encrypted databases: {e}"
        ))
    })? {
        return Err(AppError::KeyringUnavailable(
            "The key for the existing encrypted databases is missing from the OS keychain.".into(),
        ));
    }

    if !create_if_missing {
        return Err(AppError::KeyringUnavailable(
            "Encryption key not initialized. Complete setup to create the key.".into(),
        ));
    }

    create.await.map_err(|error| {
        AppError::KeyringUnavailable(match error {
            KeyStoreError::Other(error) => error,
            KeyStoreError::NotFound => "Master key not found after creation attempt".into(),
        })
    })
}

/// Older migrations could leave the target absent. Validate a private copy before
/// publishing it so an interrupted copy never becomes the live database.
async fn recover_interrupted_migration(
    path: &Path,
    keys: Option<(&CryptoManager, &str)>,
) -> sqlx::Result<()> {
    if database_format(path).await? != DatabaseFormat::Empty {
        return Ok(());
    }

    let mut validation_error = None;
    for candidate in recovery_candidates(path) {
        let format = database_format(&candidate).await?;
        if format == DatabaseFormat::Empty {
            continue;
        }
        let temp = path.with_extension("db.recovering");
        remove_if_exists(&temp).await?;
        let mut options = tokio::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600);
        let mut staged = options.open(&temp).await?;
        let mut source = tokio::fs::File::open(&candidate).await?;
        tokio::io::copy(&mut source, &mut staged).await?;
        staged.sync_all().await?;
        drop(staged);

        match validate_recovery(&temp, path, format, keys).await {
            Ok(()) => {
                for suffix in ["db-journal", "db-wal", "db-shm"] {
                    remove_if_exists(&path.with_extension(suffix)).await?;
                }
                tokio::fs::rename(&temp, path).await?;
                return Ok(());
            }
            Err(error) => {
                remove_if_exists(&temp).await?;
                validation_error = Some(error);
            }
        }
    }
    validation_error.map_or(Ok(()), Err)
}

async fn validate_recovery(
    temp: &Path,
    target: &Path,
    format: DatabaseFormat,
    keys: Option<(&CryptoManager, &str)>,
) -> sqlx::Result<()> {
    let mut conn = if format == DatabaseFormat::Plaintext {
        SqliteConnection::connect_with(&migration_options(temp).immutable(true).read_only(true))
            .await?
    } else {
        let (crypto, key) = keys.ok_or_else(|| {
            sqlx::Error::Protocol("Recovery requires the database encryption key".into())
        })?;
        match open_recovery_with_key(temp, key).await {
            Ok(conn) => conn,
            Err(_) => {
                let legacy = crypto
                    .legacy_sqlcipher_key_hex_for_db(target)
                    .map_err(|error| sqlx::Error::Protocol(error.to_string()))?;
                open_recovery_with_key(temp, &legacy).await?
            }
        }
    };
    if format == DatabaseFormat::PossiblyEncrypted {
        let errors: Vec<String> = sqlx::query_scalar("PRAGMA cipher_integrity_check")
            .fetch_all(&mut conn)
            .await?;
        if !errors.is_empty() {
            return Err(sqlx::Error::Protocol(
                "SQLCipher recovery integrity check failed".into(),
            ));
        }
    }
    let results: Vec<String> = sqlx::query_scalar("PRAGMA integrity_check")
        .fetch_all(&mut conn)
        .await?;
    conn.close().await?;
    if results != ["ok"] {
        return Err(sqlx::Error::Protocol(
            "Database recovery integrity check failed".into(),
        ));
    }
    Ok(())
}

async fn open_recovery_with_key(path: &Path, key: &str) -> sqlx::Result<SqliteConnection> {
    let mut conn =
        SqliteConnection::connect_with(&keyed_options(path, key).immutable(true).read_only(true))
            .await?;
    sqlx::query("SELECT count(*) FROM sqlite_master")
        .fetch_one(&mut conn)
        .await?;
    Ok(conn)
}

pub(crate) async fn remove_if_exists(path: &Path) -> std::io::Result<()> {
    match tokio::fs::remove_file(path).await {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

pub(crate) async fn write_private_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use tokio::io::AsyncWriteExt;

    let temp = path.with_file_name(format!(".guvercin-{:016x}.tmp", rand::random::<u64>()));
    let mut options = tokio::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(&temp).await?;
    let result = async {
        file.write_all(bytes).await?;
        file.sync_all().await?;
        drop(file);
        tokio::fs::rename(&temp, path).await
    }
    .await;
    if result.is_err() {
        let _ = remove_if_exists(&temp).await;
    }
    result
}

/// Per-connection tuning, run after `PRAGMA key` so SQLCipher pools see
/// decrypted pages. Journal mode and `synchronous = NORMAL` come from the
/// connect options. Static text, so nothing key-bearing reaches the logs.
/// `cache_size` is negative KiB: 16 MiB a connection, so `USER_DB_CONNECTIONS`
/// pooled connections bound an account to 64 MiB of page cache. A sync write
/// can hold the WAL write lock for seconds on a large folder, hence the
/// 10 s busy timeout the pools have always used (above the 5 s floor).
const PERFORMANCE_PRAGMAS: [&str; 3] = [
    "PRAGMA temp_store = MEMORY;",
    "PRAGMA cache_size = -16384;",
    "PRAGMA busy_timeout = 10000;",
];

async fn connect_sqlcipher(
    path: &Path,
    key_hex: &str,
    max_connections: u32,
) -> sqlx::Result<SqlitePool> {
    let opts = keyed_options(path, key_hex)
        .create_if_missing(true)
        .journal_mode(sqlx::sqlite::SqliteJournalMode::Wal)
        .synchronous(sqlx::sqlite::SqliteSynchronous::Normal);

    SqlitePoolOptions::new()
        .max_connections(max_connections)
        .acquire_timeout(Duration::from_secs(30))
        .after_connect(move |conn, _| {
            Box::pin(async move {
                let cipher_version: Option<String> = sqlx::query_scalar("PRAGMA cipher_version;")
                    .fetch_optional(&mut *conn)
                    .await?;
                if cipher_version.as_deref().unwrap_or("").is_empty() {
                    return Err(sqlx::Error::Protocol(
                        "SQLCipher support not detected. Ensure libsqlite3-sys is built with bundled-sqlcipher."
                            .to_string(),
                    ));
                }

                sqlx::query("PRAGMA foreign_keys = ON;").execute(&mut *conn).await?;
                for pragma in PERFORMANCE_PRAGMAS {
                    sqlx::query(pragma).execute(&mut *conn).await?;
                }
                Ok(())
            })
        })
        .connect_with(opts)
        .await
}

async fn is_plaintext_sqlite(path: &Path) -> bool {
    database_format(path)
        .await
        .is_ok_and(|format| format == DatabaseFormat::Plaintext)
}

async fn migrate_plaintext_to_sqlcipher(path: &Path, key_hex: &str) -> sqlx::Result<()> {
    let tmp_path = path.with_extension("db.enc");
    let backup_path = path.with_extension("db.bak");
    remove_if_exists(&tmp_path).await?;
    let mut private = tokio::fs::OpenOptions::new();
    private.write(true).create_new(true);
    #[cfg(unix)]
    private.mode(0o600);
    // The source is opened without the create flag, which ATTACH inherits.
    drop(private.open(&tmp_path).await?);

    {
        let opts = migration_options(path);
        let mut conn = SqliteConnection::connect_with(&opts).await?;
        // Folds any write-ahead log into the file, so none is left beside its replacement.
        sqlx::query("PRAGMA journal_mode = DELETE;")
            .execute(&mut conn)
            .await?;
        let user_version: i32 = sqlx::query_scalar("PRAGMA main.user_version")
            .fetch_one(&mut conn)
            .await?;
        let application_id: i32 = sqlx::query_scalar("PRAGMA main.application_id")
            .fetch_one(&mut conn)
            .await?;
        let target = tmp_path
            .to_str()
            .ok_or_else(|| sqlx::Error::Protocol("Database migration path is not UTF-8".into()))?;
        sqlx::query("ATTACH DATABASE ? AS encrypted KEY ?")
            .bind(target)
            .bind(format!("x'{key_hex}'"))
            .execute(&mut conn)
            .await?;
        sqlx::query("SELECT sqlcipher_export('encrypted');")
            .execute(&mut conn)
            .await?;
        // SQLCipher exports schema and rows, while SQLite maintains these separately.
        sqlx::query(&format!("PRAGMA encrypted.user_version = {user_version}"))
            .execute(&mut conn)
            .await?;
        sqlx::query(&format!(
            "PRAGMA encrypted.application_id = {application_id}"
        ))
        .execute(&mut conn)
        .await?;
        sqlx::query("DETACH DATABASE encrypted;")
            .execute(&mut conn)
            .await?;
        conn.close().await?;
    }

    // Keep the original in place if the export cannot be opened.
    open_with_key(&tmp_path, key_hex).await?.close().await?;

    // Replace stale directory entries before copying, so a recovery file
    // cannot redirect this plaintext snapshot through a link.
    remove_if_exists(&backup_path).await?;
    let mut backup = private.open(&backup_path).await?;
    let mut source = tokio::fs::File::open(path).await?;
    tokio::io::copy(&mut source, &mut backup).await?;
    backup.sync_all().await?;
    drop((source, backup));

    // Replace in one step: the database path is never absent.
    tokio::fs::OpenOptions::new()
        .write(true)
        .open(&tmp_path)
        .await?
        .sync_all()
        .await?;
    tokio::fs::rename(&tmp_path, path).await?;
    Ok(())
}

/// Open a plain (unencrypted) SQLite pool.
async fn connect_plain(path: &Path, max_connections: u32) -> sqlx::Result<SqlitePool> {
    recover_interrupted_migration(path, None).await?;
    let opts = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(true)
        .busy_timeout(Duration::from_secs(10))
        .journal_mode(sqlx::sqlite::SqliteJournalMode::Wal)
        .synchronous(sqlx::sqlite::SqliteSynchronous::Normal);

    SqlitePoolOptions::new()
        .max_connections(max_connections)
        .acquire_timeout(Duration::from_secs(30))
        .after_connect(|conn, _| {
            Box::pin(async move {
                sqlx::query("PRAGMA foreign_keys = ON;")
                    .execute(&mut *conn)
                    .await?;
                for pragma in PERFORMANCE_PRAGMAS {
                    sqlx::query(pragma).execute(&mut *conn).await?;
                }
                Ok(())
            })
        })
        .connect_with(opts)
        .await
}

pub(crate) async fn cache_mailbox_entries(
    pool: &SqlitePool,
    entries: &[crate::mail_models::MailboxEntry],
) -> Result<(), sqlx::Error> {
    if entries.is_empty() {
        return Ok(());
    }
    let json =
        serde_json::to_string(entries).map_err(|error| sqlx::Error::Encode(Box::new(error)))?;
    sqlx::query(
        "INSERT INTO mailbox_capabilities_cache (capability_key, capability_value)
         VALUES ('special_use', ?)
         ON CONFLICT(capability_key) DO UPDATE SET capability_value = excluded.capability_value
         WHERE capability_value IS NOT excluded.capability_value",
    )
    .bind(json)
    .execute(pool)
    .await?;
    Ok(())
}

pub(crate) async fn cached_mailbox_entries(
    connection: &mut sqlx::SqliteConnection,
) -> Result<Vec<crate::mail_models::MailboxEntry>, sqlx::Error> {
    let json: Option<String> = sqlx::query_scalar(
        "SELECT capability_value FROM mailbox_capabilities_cache WHERE capability_key = 'special_use'",
    )
    .fetch_optional(connection)
    .await?
    .flatten();
    Ok(json
        .and_then(|json| serde_json::from_str(&json).ok())
        .unwrap_or_default())
}

/// Keep each preview batch bounded even when messages have very large bodies.
const PREVIEW_BACKFILL_BATCH: usize = 32;
const PREVIEW_SOURCE_BYTES: usize = 256 * 1024;

type PreviewSource = (i64, Option<Vec<u8>>, Option<Vec<u8>>);

fn preview_source_sql(column: &str) -> String {
    format!("substr(CAST({column} AS BLOB), 1, {PREVIEW_SOURCE_BYTES})")
}

fn preview_source_text(bytes: &[u8]) -> std::borrow::Cow<'_, str> {
    match std::str::from_utf8(bytes) {
        Ok(text) => text.into(),
        Err(error) if error.error_len().is_none() => {
            String::from_utf8_lossy(&bytes[..error.valid_up_to()])
        }
        Err(_) => String::from_utf8_lossy(bytes),
    }
}

async fn compute_preview_snippets(
    rows: Vec<PreviewSource>,
) -> Result<Vec<(PreviewSource, String)>, sqlx::Error> {
    tokio::task::spawn_blocking(move || {
        rows.into_iter()
            .map(|row| {
                let plain = row.1.as_deref().map(preview_source_text);
                let html = row.2.as_deref().map(preview_source_text);
                let snippet = crate::offline_search_helpers::extract_preview_snippet(
                    plain.as_deref(),
                    html.as_deref(),
                );
                (row, snippet)
            })
            .collect()
    })
    .await
    .map_err(|error| sqlx::Error::Protocol(format!("Preview extraction failed: {error}")))
}

/// Persist a batch provided the source bytes used for its previews still match.
async fn store_preview_snippets(
    pool: &SqlitePool,
    computed: &[(PreviewSource, String)],
) -> Result<u64, sqlx::Error> {
    if computed.is_empty() {
        return Ok(0);
    }
    let mut query =
        sqlx::QueryBuilder::<sqlx::Sqlite>::new("WITH previews(id, plain, html, snippet) AS (");
    query.push_values(computed, |mut values, ((id, plain, html), snippet)| {
        values
            .push_bind(id)
            .push_bind(plain)
            .push_bind(html)
            .push_bind(snippet);
    });
    let plain = preview_source_sql("mail.plain_body");
    let html = preview_source_sql("mail.html_body");
    query.push(format!(
        ") UPDATE local_mail_cache AS mail SET preview_snippet = previews.snippet
         FROM previews WHERE mail.id = previews.id AND mail.preview_snippet IS NULL
         AND {plain} IS previews.plain AND {html} IS previews.html",
    ));
    Ok(query.build().execute(pool).await?.rows_affected())
}

async fn list_preview_sources(
    pool: &SqlitePool,
    ids: &[i64],
) -> Result<Vec<ListPreviewSource>, sqlx::Error> {
    let plain = preview_source_sql("plain_body");
    let html = preview_source_sql("html_body");
    let mut query = sqlx::QueryBuilder::<sqlx::Sqlite>::new(format!(
        "SELECT id, preview_snippet, CASE WHEN preview_snippet IS NULL THEN {plain} END AS plain,
                CASE WHEN preview_snippet IS NULL THEN {html} END AS html
         FROM local_mail_cache WHERE id IN (",
    ));
    let mut separated = query.separated(", ");
    for id in ids {
        separated.push_bind(*id);
    }
    query.push(")");
    query
        .build_query_as::<ListPreviewSource>()
        .fetch_all(pool)
        .await
}

#[derive(sqlx::FromRow)]
struct ListPreviewSource {
    id: i64,
    preview_snippet: Option<String>,
    plain: Option<Vec<u8>>,
    html: Option<Vec<u8>>,
}

/// Compute missing previews in bounded batches and queue their cache writes.
/// The list can still return a preview when the write queue is busy.
pub(crate) async fn list_preview_snippets(pool: &SqlitePool, ids: &[i64]) -> HashMap<i64, String> {
    let mut previews = HashMap::new();
    if ids.is_empty() {
        return previews;
    }
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<(PreviewSource, String)>>(1);
    let cache = pool.clone();
    tokio::spawn(async move {
        while let Some(computed) = rx.recv().await {
            if let Err(error) = store_preview_snippets(&cache, &computed).await {
                tracing::debug!(%error, "Could not store mail previews");
            }
        }
    });
    for chunk in ids.chunks(PREVIEW_BACKFILL_BATCH) {
        let rows = match list_preview_sources(pool, chunk).await {
            Ok(rows) => rows,
            Err(error) => {
                tracing::debug!(%error, "Could not read mail preview sources");
                continue;
            }
        };
        let mut pending = Vec::new();
        for row in rows {
            // Another list or sync task may have populated the preview since
            // the list read its page.
            if let Some(snippet) = row.preview_snippet {
                previews.insert(row.id, snippet);
            } else if row.plain.is_some() || row.html.is_some() {
                pending.push((row.id, row.plain, row.html));
            }
        }
        if pending.is_empty() {
            continue;
        }
        match compute_preview_snippets(pending).await {
            Ok(computed) => {
                previews.extend(
                    computed
                        .iter()
                        .map(|((id, _, _), snippet)| (*id, snippet.clone())),
                );
                let _ = tx.try_send(computed);
            }
            Err(error) => tracing::debug!(%error, "Could not compute mail previews"),
        }
    }
    previews
}

/// One pass over cached mail that has a body but no preview, in small
/// batches so readers and the sync engine are never held up for long.
pub(crate) async fn backfill_preview_snippets(pool: &SqlitePool) -> Result<u64, sqlx::Error> {
    let mut after = 0_i64;
    let mut stored = 0;
    let plain = preview_source_sql("plain_body");
    let html = preview_source_sql("html_body");
    let select = format!(
        "SELECT id, {plain}, {html} FROM local_mail_cache
         WHERE preview_snippet IS NULL AND id > ?
           AND (plain_body IS NOT NULL OR html_body IS NOT NULL)
         ORDER BY id LIMIT {PREVIEW_BACKFILL_BATCH}",
    );
    loop {
        let rows: Vec<PreviewSource> = sqlx::query_as(&select).bind(after).fetch_all(pool).await?;
        let Some(&(last, _, _)) = rows.last() else {
            return Ok(stored);
        };
        after = last;
        stored += store_preview_snippets(pool, &compute_preview_snippets(rows).await?).await?;
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

pub(crate) async fn get_existing_user_db_pool(
    state: &AppState,
    account_id: i64,
) -> Result<SqlitePool, AppError> {
    let general = state.require_general_pool().await?;
    let exists: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM accounts WHERE account_id = ?)")
            .bind(account_id)
            .fetch_one(&general)
            .await?;
    if !exists {
        return Err(AppError::BadRequest(crate::i18n::tr("Account not found")));
    }
    get_user_db_pool(state, account_id).await
}

pub async fn get_user_db_pool(state: &AppState, account_id: i64) -> Result<SqlitePool, AppError> {
    let lifecycle = state.user_db_lifecycle(account_id).await;
    let mut entry = lifecycle.lock_owned().await;
    match &*entry {
        UserDbLifecycle::Open(pool) => return Ok(pool.clone()),
        UserDbLifecycle::Deleted => {
            return Err(AppError::BadRequest(crate::i18n::tr("Account not found")));
        }
        UserDbLifecycle::Unopened => {}
    }

    // Keep ownership of initialization through cancellation of the caller.
    let state = state.clone();
    tokio::spawn(async move {
        let pool = open_user_db_pool(&state, account_id).await?;
        *entry = UserDbLifecycle::Open(pool.clone());
        Ok(pool)
    })
    .await
    .map_err(|error| AppError::BadRequest(format!("Database initialization failed: {error}")))?
}

#[cfg(test)]
pub(crate) async fn close_user_db_pool(state: &AppState, account_id: i64) {
    let lifecycle = state.user_db_lifecycle(account_id).await;
    let previous = std::mem::replace(&mut *lifecycle.lock().await, UserDbLifecycle::Deleted);
    if let UserDbLifecycle::Open(pool) = previous {
        pool.close().await;
    }
}

pub(crate) async fn delete_user_db(
    state: &AppState,
    general_pool: &SqlitePool,
    account_id: i64,
) -> Result<(), AppError> {
    let lifecycle = state.user_db_lifecycle(account_id).await;
    let pool = {
        let mut entry = lifecycle.lock().await;
        let deleted = sqlx::query("DELETE FROM accounts WHERE account_id = ?")
            .bind(account_id)
            .execute(general_pool)
            .await?;
        if deleted.rows_affected() == 0 {
            return Err(AppError::BadRequest(crate::i18n::tr("Account not found")));
        }
        match std::mem::replace(&mut *entry, UserDbLifecycle::Deleted) {
            UserDbLifecycle::Open(pool) => Some(pool),
            _ => None,
        }
    };
    if let Some(pool) = pool {
        pool.close().await;
    }

    let path = state.databases_dir.join(format!("{account_id}.db"));
    for file in std::iter::once(path.clone())
        .chain(recovery_candidates(&path))
        .chain(
            ["db-shm", "db-wal", "db-journal", "db.recovering"]
                .map(|suffix| path.with_extension(suffix)),
        )
    {
        if let Err(error) = remove_if_exists(&file).await {
            tracing::error!(?file, %error, "Could not delete an account database file");
        }
    }
    Ok(())
}

async fn open_user_db_pool(state: &AppState, account_id: i64) -> Result<SqlitePool, AppError> {
    let user_db_path = state.databases_dir.join(format!("{account_id}.db"));
    let user_db_path_str = user_db_path.to_string_lossy().into_owned();

    let inner = state.ensure_ready(false).await?;

    let crypto = inner.crypto.as_deref();
    let path = user_db_path.as_path();
    let open = |connections| async move {
        match crypto {
            Some(crypto) => connect_sqlite(path, crypto, connections).await,
            // Encrypted databases never reach this mode, see `initialize`.
            None => connect_plain(path, connections).await,
        }
    };
    let failed = |e| AppError::db(e, &user_db_path_str);

    // Set up the schema on one connection. Spread over several, each would
    // reload it after every change, which makes opening twice as slow.
    let setup = open(1).await.map_err(failed)?;
    init_user_db(&setup).await.map_err(failed)?;
    setup.close().await;
    let pool = open(USER_DB_CONNECTIONS).await.map_err(failed)?;

    let backfill = pool.clone();
    tokio::spawn(async move {
        match backfill_preview_snippets(&backfill).await {
            Ok(0) => {}
            Ok(stored) => tracing::info!(account_id, stored, "Backfilled mail previews"),
            Err(error) => tracing::debug!(account_id, %error, "Mail preview backfill stopped"),
        }
    });

    Ok(pool)
}

async fn init_general_db(pool: &SqlitePool) -> Result<(), sqlx::Error> {
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS accounts (
            account_id   INTEGER PRIMARY KEY AUTOINCREMENT,
            email_address TEXT UNIQUE,
            display_name  TEXT,
            provider_type TEXT NOT NULL DEFAULT 'imap',
            imap_host     TEXT,
            imap_port     INTEGER,
            smtp_host     TEXT,
            smtp_port     INTEGER,
            auth_token    TEXT,
            sync_status   BOOLEAN DEFAULT 0,
            last_sync_time DATETIME,
            language      TEXT DEFAULT 'EN',
            theme         TEXT DEFAULT 'SYSTEM',
            font          TEXT,
            layout        TEXT,
            ssl_mode      TEXT DEFAULT 'STARTTLS',
            conversation_view TEXT DEFAULT 'messages',
            thread_order  TEXT DEFAULT 'asc'
        )
        "#,
    )
    .execute(pool)
    .await?;

    let _ = sqlx::query("ALTER TABLE accounts ADD COLUMN ssl_mode TEXT DEFAULT 'STARTTLS'")
        .execute(pool)
        .await;

    let _ = sqlx::query("ALTER TABLE accounts ADD COLUMN smtp_ssl_mode TEXT")
        .execute(pool)
        .await;

    let _ = sqlx::query("ALTER TABLE accounts ADD COLUMN theme TEXT DEFAULT 'SYSTEM'")
        .execute(pool)
        .await;
    let _ = sqlx::query(
        "UPDATE accounts SET theme = 'SYSTEM' WHERE theme IS NULL OR theme = '' OR theme = 'LIGHT'",
    )
    .execute(pool)
    .await;

    let _ = sqlx::query("ALTER TABLE accounts ADD COLUMN layout TEXT")
        .execute(pool)
        .await;

    let _ = sqlx::query("ALTER TABLE accounts ADD COLUMN mailbox_order TEXT")
        .execute(pool)
        .await;

    let _ = sqlx::query("ALTER TABLE accounts ADD COLUMN label_order TEXT")
        .execute(pool)
        .await;

    let _ =
        sqlx::query("ALTER TABLE accounts ADD COLUMN mailbox_count_display TEXT DEFAULT 'both'")
            .execute(pool)
            .await;

    let _ =
        sqlx::query("ALTER TABLE accounts ADD COLUMN conversation_view TEXT DEFAULT 'messages'")
            .execute(pool)
            .await;
    let _ = sqlx::query(
        "UPDATE accounts SET conversation_view = 'messages' WHERE conversation_view IS NULL OR conversation_view = ''",
    )
    .execute(pool)
    .await;

    let _ = sqlx::query("ALTER TABLE accounts ADD COLUMN thread_order TEXT DEFAULT 'asc'")
        .execute(pool)
        .await;
    let _ = sqlx::query(
        "UPDATE accounts SET thread_order = 'asc' WHERE thread_order IS NULL OR thread_order = ''",
    )
    .execute(pool)
    .await;

    // CalDAV calendar sync config (see caldav_sync.rs). Stored on the account row
    // like the IMAP password: a discovery/base URL plus username and password
    // (usually an app-specific password). All three present ⇒ sync is available.
    for col in [
        "ALTER TABLE accounts ADD COLUMN caldav_url TEXT",
        "ALTER TABLE accounts ADD COLUMN caldav_username TEXT",
        "ALTER TABLE accounts ADD COLUMN caldav_password TEXT",
    ] {
        let _ = sqlx::query(col).execute(pool).await;
    }

    // CardDAV contacts sync config (see carddav_sync.rs). Same shape as the CalDAV
    // block above, but kept separate because providers often serve contacts from a
    // different host (contacts.icloud.com vs caldav.icloud.com) — and a user may
    // well sync a calendar with one server and an address book with another.
    for col in [
        "ALTER TABLE accounts ADD COLUMN carddav_url TEXT",
        "ALTER TABLE accounts ADD COLUMN carddav_username TEXT",
        "ALTER TABLE accounts ADD COLUMN carddav_password TEXT",
    ] {
        let _ = sqlx::query(col).execute(pool).await;
    }

    // Which sync backend the user chose per store (see `get/set_calendar_backend`
    // in calendar_routes, and the twins in contacts_routes/todo_routes). One of
    // '', 'google', 'caldav'/'carddav', 'local'. Empty ⇒ not yet chosen: the tab
    // prompts on first open. 'local' opts out of all cloud sync. The choice is
    // single-select — only the named backend syncs, so two backends can never
    // fight over the same rows.
    for col in [
        "ALTER TABLE accounts ADD COLUMN calendar_backend TEXT",
        "ALTER TABLE accounts ADD COLUMN contacts_backend TEXT",
        "ALTER TABLE accounts ADD COLUMN tasks_backend TEXT",
    ] {
        let _ = sqlx::query(col).execute(pool).await;
    }

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS avatar_cache (
            email_hash   TEXT PRIMARY KEY,
            email        TEXT NOT NULL,
            file_path    TEXT NOT NULL DEFAULT '',
            content_type TEXT NOT NULL DEFAULT '',
            source       TEXT NOT NULL DEFAULT 'none',
            not_found    BOOLEAN NOT NULL DEFAULT 0,
            last_checked DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_avatar_cache_checked
        ON avatar_cache(last_checked)
        "#,
    )
    .execute(pool)
    .await?;

    Ok(())
}

pub(crate) async fn init_user_db(pool: &SqlitePool) -> Result<(), sqlx::Error> {
    crate::spam_filter::init(pool).await?;
    crate::carddav_sync::init_books(pool).await?;
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS google_task_subtasks (
        list_id TEXT NOT NULL, task_id TEXT NOT NULL, children TEXT NOT NULL,
        PRIMARY KEY (list_id, task_id)
    )",
    )
    .execute(pool)
    .await?;
    let mut migration = pool.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS subscription_states (
            sender_address TEXT PRIMARY KEY,
            unsubscribed_at TEXT NOT NULL,
            method TEXT
        )",
    )
    .execute(&mut *migration)
    .await?;
    let has_method: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('subscription_states') WHERE name = 'method' COLLATE NOCASE)",
    )
    .fetch_one(&mut *migration)
    .await?;
    if !has_method {
        sqlx::query("ALTER TABLE subscription_states ADD COLUMN method TEXT")
            .execute(&mut *migration)
            .await?;
    }
    sqlx::query(
        "UPDATE subscription_states SET method = 'manual' WHERE method IN ('link', 'mailto')",
    )
    .execute(&mut *migration)
    .await?;
    let emails_schema = r#"
        CREATE TABLE IF NOT EXISTS emails (
            local_id      INTEGER PRIMARY KEY AUTOINCREMENT,
            server_uid    INTEGER,
            uid_validity  INTEGER NOT NULL,
            message_id    TEXT UNIQUE,
            in_reply_to   TEXT,
            sender_from   TEXT NOT NULL,
            recipient_to  TEXT NOT NULL,
            recipient_cc  TEXT,
            recipient_bcc TEXT,
            subject       TEXT DEFAULT '',
            date_sent     DATETIME NOT NULL,
            body_text     TEXT,
            body_html     TEXT,
            attach_amount INTEGER,
            is_read       BOOLEAN DEFAULT 0,
            is_answered   BOOLEAN DEFAULT 0,
            is_forwarded  BOOLEAN DEFAULT 0,
            is_flagged    BOOLEAN DEFAULT 0,
            user_labels   TEXT,
            folder_id     INTEGER NOT NULL,
            sync_status   INTEGER DEFAULT 0,
            UNIQUE(folder_id, uid_validity, server_uid)
        )
    "#;
    let legacy_emails: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name = 'emails' AND sql LIKE '%server_uid%INTEGER UNIQUE%')",
    ).fetch_one(&mut *migration).await?;
    if legacy_emails {
        sqlx::query("ALTER TABLE emails RENAME TO emails_legacy")
            .execute(&mut *migration)
            .await?;
    }
    sqlx::query(emails_schema).execute(&mut *migration).await?;
    if legacy_emails {
        sqlx::query("INSERT INTO emails SELECT * FROM emails_legacy")
            .execute(&mut *migration)
            .await?;
        sqlx::query("DROP TABLE emails_legacy")
            .execute(&mut *migration)
            .await?;
    }
    migration.commit().await?;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS attachments (
            ID               INTEGER PRIMARY KEY AUTOINCREMENT,
            locale_mail_ID   INTEGER NOT NULL,
            attachment_num   INTEGER NOT NULL,
            file_name        TEXT NOT NULL,
            just_name        TEXT NOT NULL,
            just_file_extension TEXT NOT NULL,
            mime_type        TEXT NOT NULL,
            file_size        INTEGER NOT NULL,
            is_downloaded    BOOLEAN DEFAULT 0,
            file_path        TEXT,
            content_id       TEXT NOT NULL,
            is_inline        BOOLEAN NOT NULL,
            inline_temp_path TEXT
        )
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS folders (
            folder_id     INTEGER PRIMARY KEY AUTOINCREMENT,
            path_by_name  TEXT UNIQUE NOT NULL,
            path_by_id    TEXT UNIQUE NOT NULL,
            name          TEXT NOT NULL,
            type          TEXT NOT NULL,
            unread_count  INTEGER DEFAULT 0,
            total_count   INTEGER DEFAULT 0,
            last_sync_uid INTEGER DEFAULT 0,
            is_visible    BOOLEAN DEFAULT 1
        )
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS contacts (
            contact_id    INTEGER PRIMARY KEY AUTOINCREMENT,
            name          TEXT,
            display_name  TEXT,
            mail_address  TEXT,
            phone_number_country_code TEXT,
            phone_number  INTEGER,
            fax_number    INTEGER,
            website       TEXT,
            last_contact_time DATETIME,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
        "#,
    )
    .execute(pool)
    .await?;

    let _ = sqlx::query("ALTER TABLE contacts ADD COLUMN avatar_data BLOB")
        .execute(pool)
        .await;

    // Rich, Outlook-parity contact fields. The full structured contact (multiple
    // emails/phones/addresses, organization, personal details, photo, …) lives in
    // `card_json`; the flat columns below are denormalized copies kept in sync on
    // every write so listing, sorting and searching stay cheap.
    for stmt in [
        "ALTER TABLE contacts ADD COLUMN uid TEXT",
        "ALTER TABLE contacts ADD COLUMN first_name TEXT",
        "ALTER TABLE contacts ADD COLUMN last_name TEXT",
        "ALTER TABLE contacts ADD COLUMN company TEXT",
        "ALTER TABLE contacts ADD COLUMN job_title TEXT",
        "ALTER TABLE contacts ADD COLUMN is_favorite INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE contacts ADD COLUMN categories TEXT",
        "ALTER TABLE contacts ADD COLUMN card_json TEXT",
    ] {
        let _ = sqlx::query(stmt).execute(pool).await;
    }

    let mut contacts_migration = pool.begin_with("BEGIN IMMEDIATE").await?;
    let columns: Vec<String> = sqlx::query_scalar("SELECT name FROM pragma_table_info('contacts')")
        .fetch_all(&mut *contacts_migration)
        .await?;
    for column in ["created_at", "updated_at"] {
        if !columns.iter().any(|name| name == column) {
            sqlx::query(&format!(
                "ALTER TABLE contacts ADD COLUMN {column} DATETIME"
            ))
            .execute(&mut *contacts_migration)
            .await?;
        }
    }
    sqlx::query(
        "UPDATE contacts
         SET created_at = COALESCE(created_at, updated_at, CURRENT_TIMESTAMP),
             updated_at = COALESCE(updated_at, created_at, CURRENT_TIMESTAMP)
         WHERE created_at IS NULL OR updated_at IS NULL",
    )
    .execute(&mut *contacts_migration)
    .await?;
    contacts_migration.commit().await?;

    // Contact lists (a.k.a. groups/tags). A list is a named bucket; membership is
    // a many-to-many join. List names double as vCard CATEGORIES on import/export.
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS contact_lists (
            list_id    INTEGER PRIMARY KEY AUTOINCREMENT,
            name       TEXT NOT NULL UNIQUE,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS contact_list_members (
            list_id    INTEGER NOT NULL REFERENCES contact_lists(list_id) ON DELETE CASCADE,
            contact_id INTEGER NOT NULL REFERENCES contacts(contact_id) ON DELETE CASCADE,
            PRIMARY KEY (list_id, contact_id)
        )
        "#,
    )
    .execute(pool)
    .await?;

    let _ = sqlx::query("DROP TABLE IF EXISTS ai").execute(pool).await;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS download_mails (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            node_path TEXT NOT NULL,
            node_type TEXT NOT NULL,
            rule_type TEXT NOT NULL,
            source TEXT NOT NULL,
            is_active BOOLEAN DEFAULT 1,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
        "#,
    )
    .execute(pool)
    .await?;

    // A rule is identified by (node_path, node_type, rule_type) alone; is_active
    // is state, not identity. The old index included is_active, so a second
    // deactivation of the same rule collided with the row deactivated before.
    // Keep one row per rule (an active one if any), then index the identity.
    sqlx::raw_sql(
        r#"
        DROP INDEX IF EXISTS idx_download_mails_unique_active;
        DELETE FROM download_mails WHERE id NOT IN (
            SELECT id FROM (
                SELECT id, ROW_NUMBER() OVER (
                    PARTITION BY node_path, node_type, rule_type
                    ORDER BY is_active DESC, id DESC
                ) AS position
                FROM download_mails
            ) WHERE position = 1
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_download_mails_rule
        ON download_mails(node_path, node_type, rule_type);
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS offline_config (
            id INTEGER PRIMARY KEY CHECK(id = 1),
            enabled BOOLEAN NOT NULL DEFAULT 1,
            initial_sync_mode TEXT NOT NULL DEFAULT 'all',
            initial_sync_value INTEGER,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        INSERT OR IGNORE INTO offline_config (id, enabled, initial_sync_mode, initial_sync_value)
        VALUES (1, 1, 'all', NULL)
        "#,
    )
    .execute(pool)
    .await?;

    let _ = sqlx::query(
        "ALTER TABLE offline_config ADD COLUMN cache_raw_rfc822 BOOLEAN NOT NULL DEFAULT 1",
    )
    .execute(pool)
    .await;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS offline_sync_queue (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            action_type TEXT NOT NULL,
            target_uid TEXT,
            target_folder TEXT,
            payload_json TEXT,
            status TEXT NOT NULL DEFAULT 'pending',
            attempt_count INTEGER NOT NULL DEFAULT 0,
            last_error TEXT,
            next_retry_at DATETIME,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
        "#,
    )
    .execute(pool)
    .await?;

    let _ = sqlx::query(
        "ALTER TABLE offline_sync_queue ADD COLUMN manual_retry INTEGER NOT NULL DEFAULT 0",
    )
    .execute(pool)
    .await;

    let _ = sqlx::query("ALTER TABLE offline_sync_queue ADD COLUMN uid_validity INTEGER")
        .execute(pool)
        .await;

    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_offline_sync_queue_status_retry
        ON offline_sync_queue(status, next_retry_at, created_at)
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_offline_sync_queue_read_target
        ON offline_sync_queue(target_folder, target_uid, id)
        WHERE action_type IN ('mark_read', 'mark_unread')
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_offline_sync_queue_removal_target
        ON offline_sync_queue(target_folder, target_uid)
        WHERE action_type IN ('move', 'delete') AND status IN ('pending', 'processing')
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS outbox_mails (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            draft_rfc822 TEXT,
            from_addr TEXT,
            to_addrs TEXT,
            cc_addrs TEXT,
            bcc_addrs TEXT,
            format_value TEXT NOT NULL DEFAULT 'plain',
            subject TEXT,
            body_text TEXT,
            body_html TEXT,
            attachments_json TEXT,
            status TEXT NOT NULL DEFAULT 'pending',
            attempt_count INTEGER NOT NULL DEFAULT 0,
            next_retry_at DATETIME,
            last_error TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
        "#,
    )
    .execute(pool)
    .await?;

    let _ = sqlx::query(
        "ALTER TABLE outbox_mails ADD COLUMN format_value TEXT NOT NULL DEFAULT 'plain'",
    )
    .execute(pool)
    .await;
    let _ = sqlx::query("ALTER TABLE outbox_mails ADD COLUMN body_html TEXT")
        .execute(pool)
        .await;
    let _ = sqlx::query("ALTER TABLE outbox_mails ADD COLUMN attachments_json TEXT")
        .execute(pool)
        .await;

    let _ = sqlx::query("ALTER TABLE outbox_mails ADD COLUMN queue_id INTEGER")
        .execute(pool)
        .await;
    sqlx::raw_sql(
        r#"
        CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_queue ON outbox_mails(queue_id);
        WITH legacy_outbox AS (
            SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS position
            FROM outbox_mails WHERE queue_id IS NULL
        ), legacy_queue AS (
            SELECT q.*, ROW_NUMBER() OVER (ORDER BY q.id) AS position
            FROM offline_sync_queue AS q
            WHERE q.action_type = 'send'
              AND NOT EXISTS (SELECT 1 FROM outbox_mails WHERE queue_id = q.id)
        )
        UPDATE outbox_mails AS outbox
        SET queue_id = q.id, status = q.status, attempt_count = q.attempt_count,
            last_error = q.last_error, next_retry_at = q.next_retry_at, updated_at = q.updated_at
        FROM legacy_outbox AS old JOIN legacy_queue AS q ON old.position = q.position
        WHERE old.id = outbox.id
          AND (SELECT COUNT(*) FROM legacy_outbox) = (SELECT COUNT(*) FROM legacy_queue);

        CREATE TRIGGER IF NOT EXISTS update_outbox_from_queue
        AFTER UPDATE OF status ON offline_sync_queue WHEN NEW.action_type = 'send'
        BEGIN
            UPDATE outbox_mails
            SET status = NEW.status, last_error = NEW.last_error, attempt_count = NEW.attempt_count,
                next_retry_at = NEW.next_retry_at, updated_at = NEW.updated_at
            WHERE queue_id = NEW.id;
        END;
    "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_outbox_status_retry
        ON outbox_mails(status, next_retry_at, created_at)
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS sync_checkpoints (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            folder_path TEXT UNIQUE NOT NULL,
            last_synced_uid INTEGER DEFAULT 0,
            last_uid_validity INTEGER DEFAULT 0,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS mailbox_capabilities_cache (
            capability_key TEXT PRIMARY KEY,
            capability_value TEXT,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS local_mail_cache (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            uid TEXT NOT NULL,
            folder TEXT NOT NULL,
            message_id TEXT,
            in_reply_to TEXT,
            references_value TEXT,
            sender_name TEXT,
            sender_address TEXT,
            recipient_to TEXT,
            subject TEXT,
            seen BOOLEAN DEFAULT 0,
            flagged BOOLEAN DEFAULT 0,
            date_value TEXT,
            date_ms INTEGER DEFAULT 0,
            size_bytes INTEGER DEFAULT 0,
            importance_value INTEGER DEFAULT 0,
            content_type TEXT,
            category TEXT,
            labels_json TEXT DEFAULT '[]',
            cc_value TEXT,
            bcc_value TEXT,
            plain_body TEXT,
            html_body TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(uid, folder)
        )
        "#,
    )
    .execute(pool)
    .await?;

    let _ = sqlx::query("ALTER TABLE local_mail_cache ADD COLUMN uid_validity INTEGER")
        .execute(pool)
        .await;

    let _ = sqlx::query("ALTER TABLE local_mail_cache ADD COLUMN raw_rfc822 BLOB")
        .execute(pool)
        .await;

    let _ = sqlx::query("ALTER TABLE local_mail_cache ADD COLUMN draft_send_options TEXT")
        .execute(pool)
        .await;

    let _ = sqlx::query("ALTER TABLE local_mail_cache ADD COLUMN date_ms INTEGER DEFAULT 0")
        .execute(pool)
        .await;

    let _ = sqlx::query("ALTER TABLE local_mail_cache ADD COLUMN cc_value TEXT")
        .execute(pool)
        .await;

    let _ = sqlx::query("ALTER TABLE local_mail_cache ADD COLUMN bcc_value TEXT")
        .execute(pool)
        .await;

    let _ = sqlx::query("ALTER TABLE local_mail_cache ADD COLUMN message_id TEXT")
        .execute(pool)
        .await;

    let _ = sqlx::query("ALTER TABLE local_mail_cache ADD COLUMN in_reply_to TEXT")
        .execute(pool)
        .await;

    let _ = sqlx::query("ALTER TABLE local_mail_cache ADD COLUMN references_value TEXT")
        .execute(pool)
        .await;

    let _ = sqlx::query("ALTER TABLE local_mail_cache ADD COLUMN recipient_to TEXT")
        .execute(pool)
        .await;

    let _ = sqlx::query("ALTER TABLE local_mail_cache ADD COLUMN flagged BOOLEAN DEFAULT 0")
        .execute(pool)
        .await;

    let _ = sqlx::query("ALTER TABLE local_mail_cache ADD COLUMN size_bytes INTEGER DEFAULT 0")
        .execute(pool)
        .await;

    let _ =
        sqlx::query("ALTER TABLE local_mail_cache ADD COLUMN importance_value INTEGER DEFAULT 0")
            .execute(pool)
            .await;

    let _ = sqlx::query("ALTER TABLE local_mail_cache ADD COLUMN content_type TEXT")
        .execute(pool)
        .await;

    let _ = sqlx::query("ALTER TABLE local_mail_cache ADD COLUMN category TEXT")
        .execute(pool)
        .await;

    let _ = sqlx::query("ALTER TABLE local_mail_cache ADD COLUMN labels_json TEXT DEFAULT '[]'")
        .execute(pool)
        .await;

    // NULL until computed from a cached body; '' when the body shows nothing.
    let _ = sqlx::query("ALTER TABLE local_mail_cache ADD COLUMN preview_snippet TEXT")
        .execute(pool)
        .await;

    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_local_mail_cache_folder_date
         ON local_mail_cache (folder, date_ms DESC, uid DESC)",
    )
    .execute(pool)
    .await?;

    crate::list_routes::create_list_index(pool).await?;

    let mut search_tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    // Indexes from before `remove_diacritics 2` are rebuilt once, in this
    // transaction, so a crash leaves either the old index or the new one.
    let rebuild_search: bool = sqlx::query_scalar(
        "SELECT NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'local_mail_fts'
                                AND sql LIKE '%remove_diacritics 2%'
                                AND sql LIKE '%content=''local_mail_search_content''%')
             OR NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'local_mail_search_content' AND type = 'view')
             OR (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger'
                   AND tbl_name = 'local_mail_cache' AND (
                      name IN ('local_mail_fts_insert', 'local_mail_fts_delete')
                      OR (name = 'local_mail_fts_update' AND sql LIKE '%WHEN NEW.id IS NOT OLD.id%')
                   )) != 3",
    )
    .fetch_one(&mut *search_tx)
    .await?;
    if rebuild_search {
        // Replace the old index atomically and rebuild it from existing mail.
        for statement in [
            "DROP TRIGGER IF EXISTS local_mail_fts_insert",
            "DROP TRIGGER IF EXISTS local_mail_fts_delete",
            "DROP TRIGGER IF EXISTS local_mail_fts_update",
            "DROP TABLE IF EXISTS local_mail_fts",
            "DROP VIEW IF EXISTS local_mail_search_content",
        ] {
            sqlx::query(statement).execute(&mut *search_tx).await?;
        }
    }

    let columns = [
        "subject",
        "sender_name",
        "sender_address",
        "recipient_to",
        "cc_value",
        "plain_body",
        "html_body",
    ];
    let column_list = columns.join(", ");
    let changes = columns
        .iter()
        .map(|column| format!("NEW.{column} IS NOT OLD.{column}"))
        .collect::<Vec<_>>()
        .join(" OR ");
    let folded = |row| {
        columns
            .iter()
            .map(|column| {
                crate::offline_search_helpers::folded_mail_sql(&format!("{row}.{column}"))
            })
            .collect::<Vec<_>>()
    };
    let projection = folded("mail")
        .iter()
        .zip(columns)
        .map(|(expr, column)| format!("{expr} AS {column}"))
        .collect::<Vec<_>>()
        .join(", ");
    let insert = format!(
        "INSERT INTO local_mail_fts(rowid, {column_list}) VALUES (NEW.id, {});",
        folded("NEW").join(", "),
    );
    let delete = format!(
        "INSERT INTO local_mail_fts(local_mail_fts, rowid, {column_list})
         VALUES ('delete', OLD.id, {});",
        folded("OLD").join(", "),
    );
    for statement in [
        format!(
            "CREATE VIEW IF NOT EXISTS local_mail_search_content AS
                 SELECT id, {projection} FROM local_mail_cache AS mail"
        ),
        format!(
            "CREATE VIRTUAL TABLE IF NOT EXISTS local_mail_fts USING fts5(
                 {column_list}, content='local_mail_search_content', content_rowid='id',
                 tokenize='unicode61 remove_diacritics 2')"
        ),
        format!(
            "CREATE TRIGGER IF NOT EXISTS local_mail_fts_insert
                 AFTER INSERT ON local_mail_cache BEGIN {insert} END"
        ),
        format!(
            "CREATE TRIGGER IF NOT EXISTS local_mail_fts_delete
                 AFTER DELETE ON local_mail_cache BEGIN {delete} END"
        ),
        format!(
            "CREATE TRIGGER IF NOT EXISTS local_mail_fts_update
                 AFTER UPDATE OF id, rowid, _rowid_, oid, {column_list} ON local_mail_cache
                 WHEN NEW.id IS NOT OLD.id OR ({changes})
                 BEGIN {delete} {insert} END"
        ),
    ] {
        sqlx::query(&statement).execute(&mut *search_tx).await?;
    }
    if rebuild_search {
        sqlx::query("INSERT INTO local_mail_fts(local_mail_fts) VALUES ('rebuild')")
            .execute(&mut *search_tx)
            .await?;
    }
    search_tx.commit().await?;

    // A cached preview is cleared whenever the body it came from changes and
    // is recomputed on the next read, so no writer has to keep it current.
    sqlx::raw_sql(
        r#"
        CREATE TRIGGER IF NOT EXISTS local_mail_preview_reset
        AFTER UPDATE OF plain_body, html_body ON local_mail_cache
        WHEN NEW.preview_snippet IS NOT NULL
         AND (NEW.plain_body IS NOT OLD.plain_body OR NEW.html_body IS NOT OLD.html_body)
        BEGIN
            UPDATE local_mail_cache SET preview_snippet = NULL WHERE id = NEW.id;
        END;
        CREATE INDEX IF NOT EXISTS idx_local_mail_cache_preview_pending
        ON local_mail_cache (id) WHERE preview_snippet IS NULL;
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::raw_sql(r#"
        CREATE TABLE IF NOT EXISTS mailbox_list_revision (
            folder TEXT PRIMARY KEY, revision INTEGER NOT NULL
        );
        CREATE TRIGGER IF NOT EXISTS mailbox_revision_0
        AFTER INSERT ON local_mail_cache
        BEGIN
            INSERT INTO mailbox_list_revision(folder, revision) VALUES (NEW.folder, 1)
            ON CONFLICT(folder) DO UPDATE SET revision = revision + 1;
        END;
        CREATE TRIGGER IF NOT EXISTS mailbox_revision_1
        AFTER DELETE ON local_mail_cache
        BEGIN
            INSERT INTO mailbox_list_revision(folder, revision) VALUES (OLD.folder, 1)
            ON CONFLICT(folder) DO UPDATE SET revision = revision + 1;
        END;
        CREATE TRIGGER IF NOT EXISTS mailbox_revision_2
        AFTER UPDATE OF uid, folder, uid_validity, message_id, in_reply_to, references_value, sender_name, sender_address, recipient_to, subject, seen, flagged, date_value, date_ms, size_bytes, importance_value, content_type, category, labels_json ON local_mail_cache
        BEGIN
            INSERT INTO mailbox_list_revision(folder, revision) VALUES (NEW.folder, 1)
            ON CONFLICT(folder) DO UPDATE SET revision = revision + 1;
        END;
        CREATE TRIGGER IF NOT EXISTS mailbox_revision_3
        AFTER UPDATE OF folder ON local_mail_cache WHEN NEW.folder IS NOT OLD.folder
        BEGIN
            INSERT INTO mailbox_list_revision(folder, revision) VALUES (OLD.folder, 1)
            ON CONFLICT(folder) DO UPDATE SET revision = revision + 1;
        END;
        CREATE TRIGGER IF NOT EXISTS mailbox_revision_preview
        AFTER UPDATE OF preview_snippet ON local_mail_cache
        WHEN NEW.preview_snippet IS NOT OLD.preview_snippet
        BEGIN
            INSERT INTO mailbox_list_revision(folder, revision) VALUES (NEW.folder, 1)
            ON CONFLICT(folder) DO UPDATE SET revision = revision + 1;
        END;
        CREATE TRIGGER IF NOT EXISTS mailbox_revision_4
        AFTER INSERT ON offline_sync_queue WHEN NEW.action_type IN ('move', 'delete') AND NEW.target_folder IS NOT NULL
        BEGIN
            INSERT INTO mailbox_list_revision(folder, revision) VALUES (NEW.target_folder, 1)
            ON CONFLICT(folder) DO UPDATE SET revision = revision + 1;
        END;
        CREATE TRIGGER IF NOT EXISTS mailbox_revision_5
        AFTER UPDATE OF status ON offline_sync_queue WHEN NEW.action_type IN ('move', 'delete') AND NEW.target_folder IS NOT NULL AND NEW.status IS NOT OLD.status
        BEGIN
            INSERT INTO mailbox_list_revision(folder, revision) VALUES (NEW.target_folder, 1)
            ON CONFLICT(folder) DO UPDATE SET revision = revision + 1;
        END;
        CREATE TRIGGER IF NOT EXISTS mailbox_revision_6
        AFTER DELETE ON offline_sync_queue WHEN OLD.action_type IN ('move', 'delete') AND OLD.target_folder IS NOT NULL
        BEGIN
            INSERT INTO mailbox_list_revision(folder, revision) VALUES (OLD.target_folder, 1)
            ON CONFLICT(folder) DO UPDATE SET revision = revision + 1;
        END;
        CREATE TABLE IF NOT EXISTS remote_draft_writes (
            tracking_key TEXT PRIMARY KEY,
            folder TEXT NOT NULL
        );
    "#).execute(pool).await?;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS inline_asset_cache (
            asset_id TEXT PRIMARY KEY,
            url TEXT NOT NULL,
            content_type TEXT NOT NULL,
            body BLOB NOT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_inline_asset_cache_updated
        ON inline_asset_cache(updated_at)
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS draft_attachments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            draft_uid TEXT NOT NULL,
            filename TEXT NOT NULL,
            content_type TEXT NOT NULL,
            size_bytes INTEGER NOT NULL DEFAULT 0,
            data_base64 TEXT NOT NULL,
            disposition TEXT NOT NULL DEFAULT 'attachment',
            content_id TEXT,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_draft_attachments_uid_sort
        ON draft_attachments(draft_uid, sort_order, id)
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS blocked_senders (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            sender TEXT UNIQUE NOT NULL,
            action_type TEXT NOT NULL,
            target_folder TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS saved_searches (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT UNIQUE NOT NULL,
            query_json TEXT NOT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
        "#,
    )
    .execute(pool)
    .await?;

    // Snoozed messages live here so that subjects stay inside the encrypted store.
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS snoozes (
            key TEXT PRIMARY KEY,
            subject TEXT NOT NULL DEFAULT '',
            until_ms INTEGER NOT NULL
        )
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS mail_rules (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            position INTEGER NOT NULL DEFAULT 0,
            expression TEXT NOT NULL,
            actions_json TEXT NOT NULL,
            stop_processing INTEGER NOT NULL DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
        "#,
    )
    .execute(pool)
    .await?;

    // Every rule match, automatic (sync) or manual (apply to existing mail).
    // Bounded by `RULE_ACTIVITY_RETENTION` rows per account when written.
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS rule_activity_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            account_id INTEGER NOT NULL,
            rule_id INTEGER NOT NULL,
            rule_name TEXT NOT NULL,
            mail_uid TEXT NOT NULL,
            mailbox TEXT NOT NULL,
            action_summary TEXT NOT NULL,
            source TEXT NOT NULL DEFAULT 'automatic',
            subject TEXT NOT NULL DEFAULT '',
            applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
        "#,
    )
    .execute(pool)
    .await?;
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_rule_activity_account ON rule_activity_log(account_id, id)",
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS follow_ups (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            message_id TEXT NOT NULL UNIQUE,
            subject TEXT NOT NULL DEFAULT '',
            recipient TEXT NOT NULL DEFAULT '',
            due_at_ms INTEGER NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed')),
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS muted_threads (
            thread_key TEXT PRIMARY KEY,
            muted_at_ms INTEGER NOT NULL
        )
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS identities (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            address TEXT NOT NULL,
            display_name TEXT NOT NULL DEFAULT '',
            reply_to TEXT,
            signature_id INTEGER,
            is_default INTEGER NOT NULL DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE UNIQUE INDEX IF NOT EXISTS idx_identities_single_default
        ON identities(is_default) WHERE is_default = 1
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS snippets (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            kind TEXT NOT NULL CHECK (kind IN ('template', 'signature')),
            name TEXT NOT NULL,
            subject TEXT NOT NULL DEFAULT '',
            html TEXT NOT NULL DEFAULT '',
            plain TEXT NOT NULL DEFAULT '',
            shortcut TEXT UNIQUE,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE (kind, name)
        )
        "#,
    )
    .execute(pool)
    .await?;

    // Calendars (a.k.a. calendar collections). Each has a display name and a color;
    // events belong to exactly one calendar. A default calendar is created lazily
    // the first time the calendar is opened (see calendar_routes).
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS calendars (
            calendar_id INTEGER PRIMARY KEY AUTOINCREMENT,
            name        TEXT NOT NULL,
            color       TEXT NOT NULL DEFAULT '#246bce',
            is_visible  INTEGER NOT NULL DEFAULT 1,
            is_default  INTEGER NOT NULL DEFAULT 0,
            sort_order  INTEGER NOT NULL DEFAULT 0,
            created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
        )
        "#,
    )
    .execute(pool)
    .await?;

    // Events. The full structured event (recurrence, attendees, reminders, notes,
    // …) lives in `event_json`; the flat columns below are denormalized copies kept
    // in sync on every write so range queries and sorting stay cheap and never have
    // to parse JSON per row. `start_ms`/`end_ms` are naive wall-clock epoch millis
    // (the ISO local time parsed as if UTC) so the frontend can compute window
    // bounds the same way without timezone drift.
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS events (
            event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
            calendar_id  INTEGER REFERENCES calendars(calendar_id) ON DELETE CASCADE,
            uid          TEXT,
            title        TEXT,
            location     TEXT,
            all_day      INTEGER NOT NULL DEFAULT 0,
            start_ms     INTEGER NOT NULL DEFAULT 0,
            end_ms       INTEGER NOT NULL DEFAULT 0,
            recurs       INTEGER NOT NULL DEFAULT 0,
            recur_until_ms INTEGER,
            event_json   TEXT,
            created_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at   DATETIME DEFAULT CURRENT_TIMESTAMP
        )
        "#,
    )
    .execute(pool)
    .await?;

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS calendar_occurrence_moves (
            event_id INTEGER NOT NULL REFERENCES events(event_id) ON DELETE CASCADE,
            occurrence_start INTEGER NOT NULL,
            start_ms INTEGER NOT NULL,
            end_ms INTEGER NOT NULL,
            override_json TEXT,
            is_deleted INTEGER NOT NULL DEFAULT 0,
            revision INTEGER NOT NULL DEFAULT 1,
            PRIMARY KEY (event_id, occurrence_start)
        )",
    )
    .execute(pool)
    .await?;

    for migration in [
        "ALTER TABLE calendar_occurrence_moves ADD COLUMN override_json TEXT",
        "ALTER TABLE calendar_occurrence_moves ADD COLUMN is_deleted INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE calendar_occurrence_moves ADD COLUMN revision INTEGER NOT NULL DEFAULT 1",
    ] {
        if let Err(error) = sqlx::query(migration).execute(pool).await {
            if !error.to_string().contains("duplicate column name") {
                return Err(error);
            }
        }
    }

    let _ = sqlx::query("CREATE INDEX IF NOT EXISTS idx_events_start ON events(start_ms)")
        .execute(pool)
        .await;
    let _ = sqlx::query("CREATE INDEX IF NOT EXISTS idx_events_calendar ON events(calendar_id)")
        .execute(pool)
        .await;

    // Task lists (a.k.a. to-do lists). A default list is created lazily the first
    // time the Todo tab is opened (see todo_routes).
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS task_lists (
            list_id    INTEGER PRIMARY KEY AUTOINCREMENT,
            name       TEXT NOT NULL,
            color      TEXT NOT NULL DEFAULT '#246bce',
            is_default INTEGER NOT NULL DEFAULT 0,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
        "#,
    )
    .execute(pool)
    .await?;

    // Tasks. The canonical task (subtasks, priority, …) lives in `task_json`; the
    // flat columns are denormalized copies kept in sync on every write so listing,
    // sorting and bucketing (overdue/today/upcoming) stay cheap. `due_ms` is naive
    // wall-clock epoch millis, matching the calendar's convention.
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS tasks (
            task_id      INTEGER PRIMARY KEY AUTOINCREMENT,
            list_id      INTEGER REFERENCES task_lists(list_id) ON DELETE CASCADE,
            uid          TEXT,
            title        TEXT,
            notes        TEXT,
            due_ms       INTEGER,
            has_due_time INTEGER NOT NULL DEFAULT 0,
            priority     INTEGER NOT NULL DEFAULT 0,
            completed    INTEGER NOT NULL DEFAULT 0,
            completed_at DATETIME,
            starred      INTEGER NOT NULL DEFAULT 0,
            position     INTEGER NOT NULL DEFAULT 0,
            task_json    TEXT,
            created_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at   DATETIME DEFAULT CURRENT_TIMESTAMP
        )
        "#,
    )
    .execute(pool)
    .await?;

    let _ = sqlx::query("CREATE INDEX IF NOT EXISTS idx_tasks_list ON tasks(list_id)")
        .execute(pool)
        .await;
    let _ = sqlx::query("CREATE INDEX IF NOT EXISTS idx_tasks_due ON tasks(due_ms)")
        .execute(pool)
        .await;

    // ── Two-way Google sync bookkeeping ──
    // Added to every syncable store. `remote_id`/`etag` map a local row to its
    // Google counterpart; `dirty` flags a local edit awaiting push; `deleted` is a
    // tombstone so a local delete can be propagated before the row is dropped;
    // `remote_updated_ms`/`local_updated_ms` drive last-write-wins conflict
    // resolution. All are additive with safe defaults (ignored if already present).
    for table in ["events", "tasks", "contacts"] {
        for stmt in [
            format!("ALTER TABLE {table} ADD COLUMN remote_id TEXT"),
            format!("ALTER TABLE {table} ADD COLUMN etag TEXT"),
            format!("ALTER TABLE {table} ADD COLUMN dirty INTEGER NOT NULL DEFAULT 0"),
            format!("ALTER TABLE {table} ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0"),
            format!("ALTER TABLE {table} ADD COLUMN remote_updated_ms INTEGER"),
            format!("ALTER TABLE {table} ADD COLUMN local_updated_ms INTEGER"),
        ] {
            let _ = sqlx::query(&stmt).execute(pool).await;
        }
        let _ = sqlx::query(&format!(
            "CREATE INDEX IF NOT EXISTS idx_{table}_remote ON {table}(remote_id)"
        ))
        .execute(pool)
        .await;
    }
    // Calendars and task lists only need a remote-id mapping.
    for table in ["calendars", "task_lists"] {
        let _ = sqlx::query(&format!("ALTER TABLE {table} ADD COLUMN remote_id TEXT"))
            .execute(pool)
            .await;
    }

    Ok(())
}

// ─────────────────────────── sync backend preference ───────────────────────────
//
// Each syncable store (calendar, contacts, tasks) remembers which backend the user
// picked for the account: "google", a DAV server ("caldav"/"carddav"), "local" for
// no cloud at all, or "" for "not asked yet" — the tab prompts on first open. The
// choice is stored on the account row in the general DB rather than the per-user
// store, so it survives an empty calendar/address book and can be read before any
// user data exists. It is single-select on purpose: only the named backend syncs,
// so two backends can never fight over the same rows.

/// Clamp a client-supplied backend name to the values a store accepts. `remote` is
/// the store's DAV flavour — "caldav" for the calendar and tasks, "carddav" for
/// contacts.
pub fn normalize_backend(raw: &str, remote: &str) -> String {
    let value = raw.trim().to_lowercase();
    if value == "google" || value == "local" || value == remote {
        value
    } else {
        String::new()
    }
}

/// Read the stored backend choice from `column` (a literal column name from one of
/// the route modules — never user input).
pub async fn get_backend_pref(
    state: &Arc<AppState>,
    account_id: i64,
    column: &str,
    remote: &str,
) -> Result<String, AppError> {
    let general = state.ensure_ready(false).await?.general_pool.clone();
    let stored: Option<String> = sqlx::query_scalar::<_, Option<String>>(&format!(
        "SELECT {column} FROM accounts WHERE account_id = ?"
    ))
    .bind(account_id)
    .fetch_optional(&general)
    .await?
    .flatten();
    Ok(stored
        .map(|s| normalize_backend(&s, remote))
        .unwrap_or_default())
}

/// Persist a backend choice, returning the normalized value actually stored.
pub async fn set_backend_pref(
    state: &Arc<AppState>,
    account_id: i64,
    column: &str,
    remote: &str,
    raw: &str,
) -> Result<String, AppError> {
    let general = state.ensure_ready(false).await?.general_pool.clone();
    let backend = normalize_backend(raw, remote);
    sqlx::query(&format!(
        "UPDATE accounts SET {column} = ? WHERE account_id = ?"
    ))
    .bind(&backend)
    .bind(account_id)
    .execute(&general)
    .await?;
    Ok(backend)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn legacy_download_rules_collapse_to_one_row_per_rule() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::raw_sql(
            "CREATE TABLE download_mails (id INTEGER PRIMARY KEY AUTOINCREMENT, node_path TEXT NOT NULL,
                node_type TEXT NOT NULL, rule_type TEXT NOT NULL, source TEXT NOT NULL,
                is_active BOOLEAN DEFAULT 1, created_at DATETIME, updated_at DATETIME);
             CREATE UNIQUE INDEX idx_download_mails_unique_active
                ON download_mails(node_path, node_type, rule_type, is_active);
             INSERT INTO download_mails (node_path, node_type, rule_type, source, is_active) VALUES
                ('INBOX', 'folder', 'include_prefix', 'user', 0),
                ('INBOX', 'folder', 'include_prefix', 'user', 1),
                ('Archive', 'folder', 'include_prefix', 'user', 0);",
        )
        .execute(&pool)
        .await
        .unwrap();

        init_user_db(&pool).await.unwrap();
        init_user_db(&pool).await.unwrap();
        let rows: Vec<(String, bool)> =
            sqlx::query_as("SELECT node_path, is_active FROM download_mails ORDER BY node_path")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(
            rows,
            vec![("Archive".to_string(), false), ("INBOX".to_string(), true)]
        );
        let duplicate = sqlx::query(
            "INSERT INTO download_mails (node_path, node_type, rule_type, source, is_active)
             VALUES ('Archive', 'folder', 'include_prefix', 'user', 1)",
        )
        .execute(&pool)
        .await;
        assert!(duplicate.is_err(), "a rule's identity excludes is_active");
    }

    #[tokio::test]
    async fn populated_legacy_contacts_gain_timestamps() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::raw_sql(
            "CREATE TABLE contacts (contact_id INTEGER PRIMARY KEY, name TEXT, display_name TEXT, mail_address TEXT);
             INSERT INTO contacts (contact_id, name) VALUES (1, 'Legacy contact');",
        )
        .execute(&pool)
        .await
        .unwrap();

        init_user_db(&pool).await.unwrap();
        let timestamps = || {
            sqlx::query_as::<_, (String, String, String)>(
                "SELECT name, created_at, updated_at FROM contacts WHERE contact_id = 1",
            )
            .fetch_one(&pool)
        };
        let (name, created, updated) = timestamps().await.unwrap();
        assert_eq!(name, "Legacy contact");
        assert!(!created.is_empty());
        assert_eq!(created, updated);

        sqlx::query("UPDATE contacts SET created_at = '2000-01-01 00:00:00', updated_at = NULL")
            .execute(&pool)
            .await
            .unwrap();
        init_user_db(&pool).await.unwrap();
        let (_, created, updated) = timestamps().await.unwrap();
        assert_eq!(created, "2000-01-01 00:00:00");
        assert_eq!(created, updated);
    }

    #[tokio::test]
    async fn existing_email_rows_migrate_to_mailbox_and_generation_scoped_uids() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        init_user_db(&pool).await.unwrap();
        let new_schema: String =
            sqlx::query_scalar("SELECT sql FROM sqlite_master WHERE name = 'emails'")
                .fetch_one(&pool)
                .await
                .unwrap();
        let old_schema = new_schema
            .replace("server_uid    INTEGER,", "server_uid    INTEGER UNIQUE,")
            .replace(
                ",\n            UNIQUE(folder_id, uid_validity, server_uid)",
                "",
            );
        sqlx::query("DROP TABLE emails")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(&old_schema).execute(&pool).await.unwrap();

        let insert = "INSERT INTO emails (server_uid, uid_validity, sender_from, recipient_to, date_sent, folder_id)
                      VALUES (42, ?, 'from', 'to', '2026-01-01', ?)";
        sqlx::query(insert)
            .bind(7)
            .bind(9)
            .execute(&pool)
            .await
            .unwrap();
        init_user_db(&pool).await.unwrap();
        sqlx::query(insert)
            .bind(7)
            .bind(10)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(insert)
            .bind(8)
            .bind(9)
            .execute(&pool)
            .await
            .unwrap();
        let rows: Vec<(i64, i64, i64)> = sqlx::query_as(
            "SELECT server_uid, uid_validity, folder_id FROM emails ORDER BY local_id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(rows, [(42, 7, 9), (42, 7, 10), (42, 8, 9)]);
    }

    #[tokio::test]
    async fn mail_full_text_index_follows_cached_message_changes() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        init_user_db(&pool).await.unwrap();
        let query = "SELECT COUNT(*) FROM local_mail_fts WHERE local_mail_fts MATCH ?";
        sqlx::query("INSERT INTO local_mail_cache (uid, folder, plain_body) VALUES ('7', 'INBOX', 'Quarterly Budget')")
            .execute(&pool).await.unwrap();
        assert_eq!(
            sqlx::query_scalar::<_, i64>(query)
                .bind(r#""quarterly budget""#)
                .fetch_one(&pool)
                .await
                .unwrap(),
            1
        );
        sqlx::query("UPDATE local_mail_cache SET plain_body = 'Revised plan' WHERE uid = '7'")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            sqlx::query_scalar::<_, i64>(query)
                .bind("quarterly")
                .fetch_one(&pool)
                .await
                .unwrap(),
            0
        );
        assert_eq!(
            sqlx::query_scalar::<_, i64>(query)
                .bind("revised")
                .fetch_one(&pool)
                .await
                .unwrap(),
            1
        );
        sqlx::query("DELETE FROM local_mail_cache WHERE uid = '7'")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            sqlx::query_scalar::<_, i64>(query)
                .bind("revised")
                .fetch_one(&pool)
                .await
                .unwrap(),
            0
        );
    }

    #[tokio::test]
    async fn reopening_rebuilds_an_index_with_missing_triggers_and_tracks_rowids() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        init_user_db(&pool).await.unwrap();
        sqlx::raw_sql(
            "DROP TRIGGER local_mail_fts_insert;
             INSERT INTO local_mail_cache (id, uid, folder, plain_body)
             VALUES (1, '7', 'INBOX', 'Restored text');",
        )
        .execute(&pool)
        .await
        .unwrap();
        let matches = || {
            sqlx::query_scalar::<_, i64>(
            "SELECT rowid FROM local_mail_fts WHERE local_mail_fts MATCH 'restored' ORDER BY rowid",
        ).fetch_all(&pool)
        };
        assert!(matches().await.unwrap().is_empty());
        init_user_db(&pool).await.unwrap();
        assert_eq!(matches().await.unwrap(), [1]);
        init_user_db(&pool).await.unwrap();
        assert_eq!(matches().await.unwrap(), [1]);
        sqlx::query("UPDATE local_mail_cache SET rowid = 12 WHERE id = 1")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(matches().await.unwrap(), [12]);
        sqlx::query(
            "INSERT INTO local_mail_fts(local_mail_fts, rank) VALUES ('integrity-check', 1)",
        )
        .execute(&pool)
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn preview_sources_bound_bytes_and_keep_valid_utf8() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        init_user_db(&pool).await.unwrap();
        let body = format!("{}ö tail", " ".repeat(PREVIEW_SOURCE_BYTES - 1));
        let id: i64 = sqlx::query_scalar(
            "INSERT INTO local_mail_cache (uid, folder, plain_body, html_body)
             VALUES ('7', 'INBOX', ?, '<p>HTML fallback</p>') RETURNING id",
        )
        .bind(body)
        .fetch_one(&pool)
        .await
        .unwrap();
        let mut sources = list_preview_sources(&pool, &[id]).await.unwrap();
        let source = sources.pop().unwrap();
        let bytes = source.plain.as_deref().unwrap();
        assert_eq!(bytes.len(), PREVIEW_SOURCE_BYTES);
        assert_eq!(preview_source_text(bytes).trim(), "");
        let computed = compute_preview_snippets(vec![(source.id, source.plain, source.html)])
            .await
            .unwrap();
        assert_eq!(store_preview_snippets(&pool, &computed).await.unwrap(), 1);
        let preview: String = sqlx::query_scalar("SELECT preview_snippet FROM local_mail_cache")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(preview, "HTML fallback");
    }

    #[tokio::test]
    async fn turkish_full_text_search_reindexes_legacy_mail_and_tracks_updates() {
        use crate::mail_models::AdvancedSearchRequest;
        use crate::offline_search_helpers::apply_advanced_search_filters;
        use sqlx::QueryBuilder;

        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        init_user_db(&pool).await.unwrap();
        sqlx::raw_sql(
            "DROP TRIGGER local_mail_fts_insert;
             DROP TRIGGER local_mail_fts_delete;
             DROP TRIGGER local_mail_fts_update;
             DROP TABLE local_mail_fts;
             DROP VIEW local_mail_search_content;
             CREATE VIRTUAL TABLE local_mail_fts USING fts5(
                 plain_body, content='local_mail_cache', content_rowid='id'
             );
             INSERT INTO local_mail_cache (uid, folder, plain_body)
             VALUES ('7', 'INBOX', 'ÇAĞRI IŞIĞI GÖRÜŞTÜ İZİN');",
        )
        .execute(&pool)
        .await
        .unwrap();

        init_user_db(&pool).await.unwrap();
        let search = |keywords: &str| {
            let mut qb = QueryBuilder::new("SELECT COUNT(*) FROM local_mail_cache WHERE 1 = 1");
            apply_advanced_search_filters(
                &mut qb,
                &AdvancedSearchRequest {
                    keywords: Some(keywords.into()),
                    ..Default::default()
                },
                &[],
            );
            qb
        };
        let phrase = "text:\"çağri işiği görüştü ızın\"";
        assert_eq!(
            search(phrase)
                .build_query_scalar::<i64>()
                .fetch_one(&pool)
                .await
                .unwrap(),
            1
        );

        sqlx::query("UPDATE local_mail_cache SET plain_body = 'ŞİİR' WHERE uid = '7'")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            search(phrase)
                .build_query_scalar::<i64>()
                .fetch_one(&pool)
                .await
                .unwrap(),
            0
        );
        assert_eq!(
            search("text:şıır")
                .build_query_scalar::<i64>()
                .fetch_one(&pool)
                .await
                .unwrap(),
            1
        );

        sqlx::query("DELETE FROM local_mail_cache WHERE uid = '7'")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            search("text:şiir")
                .build_query_scalar::<i64>()
                .fetch_one(&pool)
                .await
                .unwrap(),
            0
        );
    }

    #[tokio::test]
    async fn legacy_mail_cache_gains_previews_and_a_diacritic_folding_index() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        // A cache from before previews, indexed with the default tokenizer.
        sqlx::raw_sql(
            "CREATE TABLE local_mail_cache (
                 id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL, folder TEXT NOT NULL,
                 sender_name TEXT, sender_address TEXT, subject TEXT, seen BOOLEAN DEFAULT 0,
                 date_value TEXT, plain_body TEXT, html_body TEXT,
                 created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                 updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, UNIQUE(uid, folder));
             INSERT INTO local_mail_cache (uid, folder, subject, plain_body, html_body) VALUES
                 ('1', 'INBOX', 'Görüşme', 'Yarın İstanbul''da buluşalım.\n> eski', NULL),
                 ('2', 'INBOX', 'Bülten', NULL, '<p>Haftanın&nbsp;özeti</p>'),
                 ('3', 'INBOX', 'Headers only', NULL, NULL);",
        )
        .execute(&pool)
        .await
        .unwrap();
        init_user_db(&pool).await.unwrap();
        sqlx::raw_sql(
            "DROP TABLE local_mail_fts;
             CREATE VIRTUAL TABLE local_mail_fts USING fts5(
                 subject, sender_name, sender_address, recipient_to, cc_value, plain_body,
                 html_body, content='local_mail_search_content', content_rowid='id',
                 tokenize='unicode61');",
        )
        .execute(&pool)
        .await
        .unwrap();

        init_user_db(&pool).await.unwrap();
        init_user_db(&pool).await.unwrap();
        let tokenizer: String =
            sqlx::query_scalar("SELECT sql FROM sqlite_master WHERE name = 'local_mail_fts'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert!(tokenizer.contains("remove_diacritics 2"), "{tokenizer}");
        let matches = |query: &'static str| {
            let pool = pool.clone();
            async move {
                sqlx::query_scalar::<_, String>(
                    "SELECT uid FROM local_mail_cache WHERE id IN
                         (SELECT rowid FROM local_mail_fts WHERE local_mail_fts MATCH ?)
                     ORDER BY uid",
                )
                .bind(query)
                .fetch_all(&pool)
                .await
                .unwrap()
            }
        };
        assert_eq!(matches("gorusme").await, ["1"]);
        assert_eq!(matches("istanbul").await, ["1"]);
        assert_eq!(matches("ozeti").await, ["2"]);

        assert_eq!(backfill_preview_snippets(&pool).await.unwrap(), 2);
        assert_eq!(backfill_preview_snippets(&pool).await.unwrap(), 0);
        let previews: Vec<(String, Option<String>)> =
            sqlx::query_as("SELECT uid, preview_snippet FROM local_mail_cache ORDER BY uid")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(
            previews,
            [
                ("1".into(), Some("Yarın İstanbul'da buluşalım.".into())),
                ("2".into(), Some("Haftanın özeti".into())),
                ("3".into(), None),
            ]
        );
    }

    #[tokio::test]
    async fn previews_reset_with_their_body_and_never_store_a_stale_body() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        init_user_db(&pool).await.unwrap();
        let id: i64 = sqlx::query_scalar(
            "INSERT INTO local_mail_cache (uid, folder, plain_body) VALUES ('7', 'INBOX', 'First body')
             RETURNING id",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        let revision = || {
            let pool = pool.clone();
            async move {
                sqlx::query_scalar::<_, i64>(
                    "SELECT revision FROM mailbox_list_revision WHERE folder = 'INBOX'",
                )
                .fetch_one(&pool)
                .await
                .unwrap()
            }
        };
        let stored = || {
            let pool = pool.clone();
            async move {
                sqlx::query_scalar::<_, Option<String>>(
                    "SELECT preview_snippet FROM local_mail_cache WHERE id = ?",
                )
                .bind(id)
                .fetch_one(&pool)
                .await
                .unwrap()
            }
        };

        let previews = list_preview_snippets(&pool, &[id, id + 100]).await;
        assert_eq!(previews.len(), 1);
        assert_eq!(previews[&id], "First body");
        // Stored in the background; the list never waits for it.
        for _ in 0..200 {
            if stored().await.is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(stored().await.as_deref(), Some("First body"));
        // A second list that read its page before the first backfill still
        // receives the preview when it looks up the previously missing ID.
        assert_eq!(list_preview_snippets(&pool, &[id]).await[&id], "First body");

        let before = revision().await;
        sqlx::query("UPDATE local_mail_cache SET seen = 1 WHERE id = ?")
            .bind(id)
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(stored().await.as_deref(), Some("First body"));
        sqlx::query("UPDATE local_mail_cache SET html_body = '<p>Second</p>' WHERE id = ?")
            .bind(id)
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(stored().await, None);
        assert!(
            revision().await > before,
            "list clients must see the preview change"
        );

        // A preview computed from the body before an update is discarded.
        let stale = compute_preview_snippets(vec![(id, Some(b"First body".to_vec()), None)])
            .await
            .unwrap();
        assert_eq!(store_preview_snippets(&pool, &stale).await.unwrap(), 0);
        assert_eq!(stored().await, None);
        assert_eq!(backfill_preview_snippets(&pool).await.unwrap(), 1);
        assert_eq!(stored().await.as_deref(), Some("First body"));

        sqlx::query("UPDATE local_mail_cache SET plain_body = NULL WHERE id = ?")
            .bind(id)
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(backfill_preview_snippets(&pool).await.unwrap(), 1);
        assert_eq!(stored().await.as_deref(), Some("Second"));
    }

    #[tokio::test]
    async fn cache_revisions_follow_visible_changes_and_existing_outbox_tracks_queue() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        init_user_db(&pool).await.unwrap();
        for query in [
            "INSERT INTO local_mail_cache (uid, folder) VALUES ('42', 'INBOX')",
            "UPDATE local_mail_cache SET html_body = 'body' WHERE uid = '42'",
        ] {
            sqlx::query(query).execute(&pool).await.unwrap();
        }
        let revision = "SELECT revision FROM mailbox_list_revision WHERE folder = 'INBOX'";
        assert_eq!(
            sqlx::query_scalar::<_, i64>(revision)
                .fetch_one(&pool)
                .await
                .unwrap(),
            1
        );
        sqlx::query("UPDATE local_mail_cache SET seen = 1 WHERE uid = '42'")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            sqlx::query_scalar::<_, i64>(revision)
                .fetch_one(&pool)
                .await
                .unwrap(),
            2
        );

        sqlx::query("INSERT INTO offline_sync_queue (action_type, status, last_error) VALUES ('send', 'failed', 'SMTP unavailable')")
            .execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO outbox_mails (status) VALUES ('pending')")
            .execute(&pool)
            .await
            .unwrap();
        init_user_db(&pool).await.unwrap();
        let tracked: (i64, String, String) =
            sqlx::query_as("SELECT queue_id, status, last_error FROM outbox_mails")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(tracked, (1, "failed".into(), "SMTP unavailable".into()));
        sqlx::query(
            "UPDATE offline_sync_queue SET status = 'done', last_error = NULL WHERE id = 1",
        )
        .execute(&pool)
        .await
        .unwrap();
        let tracked: (String, Option<String>) =
            sqlx::query_as("SELECT status, last_error FROM outbox_mails")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(tracked, ("done".into(), None));
    }

    #[tokio::test]
    async fn legacy_sqlcipher_queue_keeps_unknown_uid_validity_after_reopening() {
        let dir =
            std::env::temp_dir().join(format!("guvercin-legacy-db-{:016x}", rand::random::<u64>()));
        std::fs::create_dir(&dir).unwrap();
        struct ScratchDirectory(PathBuf);
        impl Drop for ScratchDirectory {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let _scratch = ScratchDirectory(dir.clone());
        let path = dir.join("legacy.db");
        let key = "01".repeat(32);

        let pool = connect_sqlcipher(&path, &key, 1).await.unwrap();
        init_user_db(&pool).await.unwrap();
        for query in [
            "ALTER TABLE offline_sync_queue DROP COLUMN uid_validity",
            "ALTER TABLE local_mail_cache DROP COLUMN uid_validity",
            "INSERT INTO offline_sync_queue (action_type, target_uid, target_folder) VALUES ('delete', '42', 'INBOX')",
            "INSERT INTO local_mail_cache (uid, folder, plain_body) VALUES ('42', 'INBOX', 'Legacy body')",
            "INSERT INTO sync_checkpoints (folder_path, last_synced_uid) VALUES ('INBOX', 900)",
        ] {
            sqlx::query(query).execute(&pool).await.unwrap();
        }
        pool.close().await;

        assert!(!is_plaintext_sqlite(&path).await);
        let pool = connect_sqlcipher(&path, &key, 1).await.unwrap();
        init_user_db(&pool).await.unwrap();
        crate::offline_routes::record_mailbox_generation(&pool, "INBOX", 7)
            .await
            .unwrap();
        let queued: (Option<u32>, String) =
            sqlx::query_as("SELECT uid_validity, status FROM offline_sync_queue")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(queued, (None, "pending".into()));
        let checkpoint: (u32, u32) =
            sqlx::query_as("SELECT last_synced_uid, last_uid_validity FROM sync_checkpoints")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(checkpoint, (0, 7));
        let legacy_body: String = sqlx::query_scalar("SELECT plain_body FROM local_mail_cache")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(legacy_body, "Legacy body");
        pool.close().await;
    }

    struct Scratch(std::path::PathBuf);
    impl Scratch {
        fn new() -> Self {
            let dir =
                std::env::temp_dir().join(format!("guvercin-db-{:016x}", rand::random::<u64>()));
            std::fs::create_dir(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn synthetic_crypto() -> CryptoManager {
        CryptoManager::from_raw(vec![3; 32]).unwrap()
    }

    async fn write_marker(pool: SqlitePool) {
        sqlx::query("CREATE TABLE marker (value TEXT)")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO marker VALUES ('kept')")
            .execute(&pool)
            .await
            .unwrap();
        pool.close().await;
    }

    const PAGE_CACHE_KIB: i64 = 16 * 1024;
    const BUSY_TIMEOUT_MS: i64 = 10_000;

    async fn assert_tuned(pool: &SqlitePool) {
        // Every pooled connection is tuned, not only the first one handed out.
        let mut held = Vec::new();
        for _ in 0..pool.options().get_max_connections() {
            held.push(pool.acquire().await.unwrap());
        }
        for conn in &mut held {
            let pragma = |name: &str| format!("PRAGMA {name};");
            let mut read = async |name: &str| -> i64 {
                sqlx::query_scalar(&pragma(name))
                    .fetch_one(&mut **conn)
                    .await
                    .unwrap()
            };
            assert_eq!(read("temp_store").await, 2, "temp_store = MEMORY");
            assert_eq!(read("cache_size").await, -PAGE_CACHE_KIB);
            assert_eq!(read("busy_timeout").await, BUSY_TIMEOUT_MS);
            assert!(read("busy_timeout").await >= 5_000);
            assert_eq!(read("synchronous").await, 1, "synchronous = NORMAL");
            assert_eq!(read("foreign_keys").await, 1);
            let journal: String = sqlx::query_scalar("PRAGMA journal_mode;")
                .fetch_one(&mut **conn)
                .await
                .unwrap();
            assert_eq!(journal, "wal");
        }
    }

    #[tokio::test]
    async fn account_databases_open_with_tuned_pragmas() {
        let scratch = Scratch::new();

        let encrypted = scratch.0.join("1.db");
        let pool = connect_sqlite(&encrypted, &synthetic_crypto(), USER_DB_CONNECTIONS)
            .await
            .unwrap();
        init_user_db(&pool).await.unwrap();
        assert_tuned(&pool).await;
        pool.close().await;
        assert!(!is_plaintext_sqlite(&encrypted).await);

        let plain = scratch.0.join("2.db");
        let pool = connect_plain(&plain, USER_DB_CONNECTIONS).await.unwrap();
        init_user_db(&pool).await.unwrap();
        assert_tuned(&pool).await;
        pool.close().await;
    }

    async fn assert_marker(path: &Path) {
        let pool = connect_sqlite(path, &synthetic_crypto(), 1).await.unwrap();
        let value: String = sqlx::query_scalar("SELECT value FROM marker")
            .fetch_one(&pool)
            .await
            .unwrap();
        pool.close().await;
        assert_eq!(value, "kept");
        assert!(!is_plaintext_sqlite(path).await);
    }

    #[tokio::test]
    async fn legacy_path_keyed_database_opens_and_then_survives_moving() {
        let dir = Scratch::new();
        let path = dir.0.join("1.db");
        let legacy = synthetic_crypto()
            .legacy_sqlcipher_key_hex_for_db(&path)
            .unwrap();
        write_marker(connect_sqlcipher(&path, &legacy, 1).await.unwrap()).await;

        assert_marker(&path).await;
        let moved = dir.0.join("renamed.db");
        std::fs::rename(&path, &moved).unwrap();
        assert_marker(&moved).await;
    }

    #[tokio::test]
    async fn wrong_key_leaves_the_database_untouched() {
        let dir = Scratch::new();
        let path = dir.0.join("1.db");
        write_marker(connect_sqlcipher(&path, &"ab".repeat(32), 1).await.unwrap()).await;
        let before = std::fs::read(&path).unwrap();
        let backup = path.with_extension("db.bak");
        write_marker(connect_plain(&backup, 1).await.unwrap()).await;
        assert!(connect_sqlite(&path, &synthetic_crypto(), 1).await.is_err());
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert!(is_plaintext_sqlite(&backup).await);
    }

    #[tokio::test]
    async fn cancelled_unlock_keeps_the_keychain_and_migration_serialized() {
        let dir = Scratch::new();
        let raw = vec![7; 32];
        let crypto = CryptoManager::from_raw(raw.clone()).unwrap();
        let path = dir.0.join("general.db");
        write_marker(connect_sqlite(&path, &crypto, 1).await.unwrap()).await;
        std::fs::write(
            dir.0.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let state = AppState::initialize(Some(dir.0.clone())).await.unwrap();
        let (started, waiting) = tokio::sync::oneshot::channel();
        let (resume, paused) = tokio::sync::oneshot::channel();
        let first = state.clone();
        let request = tokio::spawn(async move {
            first
                .ensure_ready_with_key(false, async move {
                    started.send(()).unwrap();
                    paused.await.unwrap();
                    Ok(raw)
                })
                .await
        });
        waiting.await.unwrap();
        request.abort();
        assert!(matches!(request.await, Err(error) if error.is_cancelled()));
        assert!(state.init_lock.try_lock().is_err());
        resume.send(()).unwrap();
        let ready = state
            .ensure_ready_with_key(false, async {
                panic!("the first keychain request already unlocked the database")
            })
            .await
            .unwrap();
        assert!(state
            .ready_or_none()
            .await
            .is_some_and(|inner| Arc::ptr_eq(&ready, &inner)));
    }

    #[tokio::test]
    async fn settings_file_cannot_decrypt_an_encrypted_database() {
        for name in ["general.db", "7.db"] {
            let dir = Scratch::new();
            let path = dir.0.join(name);
            write_marker(connect_sqlite(&path, &synthetic_crypto(), 1).await.unwrap()).await;
            let before = std::fs::read(&path).unwrap();
            std::fs::write(
                dir.0.join("security_settings.json"),
                r#"{"data_encrypted":false}"#,
            )
            .unwrap();

            let state = AppState::initialize(Some(dir.0.clone())).await.unwrap();
            assert!(state.encryption_enabled, "{name}");
            assert!(state.ready_or_none().await.is_none());
            assert_eq!(std::fs::read(&path).unwrap(), before);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn migration_writes_a_private_backup_without_following_stale_links() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let dir = Scratch::new();
        let path = dir.0.join("1.db");
        write_marker(connect_plain(&path, 1).await.unwrap()).await;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        let backup = path.with_extension("db.bak");
        let unrelated = dir.0.join("unrelated");
        std::fs::write(&unrelated, b"keep").unwrap();
        symlink(&unrelated, &backup).unwrap();
        let key = synthetic_crypto().sqlcipher_key_hex().unwrap();

        migrate_plaintext_to_sqlcipher(&path, &key).await.unwrap();

        assert_eq!(std::fs::read(&unrelated).unwrap(), b"keep");
        assert_eq!(
            std::fs::metadata(&backup).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(is_plaintext_sqlite(&backup).await);
        assert_marker(&path).await;
    }

    #[tokio::test]
    async fn plaintext_database_is_encrypted_and_interrupted_migrations_recover() {
        let dir = Scratch::new();
        let path = dir.0.join("general.db");
        write_marker(connect_plain(&path, 1).await.unwrap()).await;
        assert_marker(&path).await;
        let backup = path.with_extension("db.bak");
        assert!(!backup.exists());

        // Stopped between the two renames of the earlier encrypt migration.
        write_marker(connect_plain(&backup, 1).await.unwrap()).await;
        std::fs::rename(&path, path.with_extension("db.enc")).unwrap();
        assert_eq!(
            database_files(&dir.0).await.unwrap(),
            std::slice::from_ref(&path)
        );
        assert_marker(&path).await;
        assert!(!backup.exists());

        // Stopped between the two renames of the earlier decrypt migration.
        std::fs::rename(&path, path.with_extension("db.enc.bak")).unwrap();
        assert_marker(&path).await;
    }

    #[tokio::test]
    async fn recovery_only_installs_a_valid_database() {
        let dir = Scratch::new();
        let path = dir.0.join("general.db");
        let candidate = path.with_extension("db.enc.bak");
        let crypto = synthetic_crypto();
        let key = crypto.sqlcipher_key_hex().unwrap();
        write_marker(connect_sqlcipher(&candidate, &key, 1).await.unwrap()).await;
        let good = std::fs::read(&candidate).unwrap();
        let corrupt = &good[..good.len() - 64];
        std::fs::write(&candidate, corrupt).unwrap();
        std::fs::File::create(&path).unwrap();
        std::fs::write(path.with_extension("db.recovering"), b"interrupted copy").unwrap();

        assert!(recover_interrupted_migration(&path, Some((&crypto, &key)))
            .await
            .is_err());
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 0);
        assert_eq!(std::fs::read(&candidate).unwrap(), corrupt);
        assert!(!path.with_extension("db.recovering").exists());

        std::fs::write(&candidate, &good).unwrap();
        assert!(
            recover_interrupted_migration(&path, Some((&crypto, &"ab".repeat(32))))
                .await
                .is_err()
        );
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 0);
        recover_interrupted_migration(&path, Some((&crypto, &key)))
            .await
            .unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), good);
        assert_marker(&path).await;
    }

    #[tokio::test]
    async fn account_deletion_and_pool_init_share_the_lifecycle_lock() {
        let dir = Scratch::new();
        std::fs::write(
            dir.0.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let state = AppState::initialize(Some(dir.0.clone())).await.unwrap();
        let general = state.require_general_pool().await.unwrap();
        for (id, init_first) in [(1, true), (2, false)] {
            sqlx::query("INSERT INTO accounts (account_id) VALUES (?)")
                .bind(id)
                .execute(&general)
                .await
                .unwrap();

            let lifecycle = state.user_db_lifecycle(id).await;
            let held = lifecycle.lock().await;
            let mut open = std::pin::pin!(get_user_db_pool(&state, id));
            let mut delete = std::pin::pin!(delete_user_db(&state, &general, id));
            let mut context = std::task::Context::from_waker(std::task::Waker::noop());
            if init_first {
                assert!(open.as_mut().poll(&mut context).is_pending());
                assert!(delete.as_mut().poll(&mut context).is_pending());
            } else {
                assert!(delete.as_mut().poll(&mut context).is_pending());
                assert!(open.as_mut().poll(&mut context).is_pending());
            }
            drop(held);
            let (opened, deleted) = tokio::join!(open, delete);
            deleted.unwrap();
            if init_first {
                assert!(opened.unwrap().is_closed());
            } else {
                assert!(opened.is_err());
            }
            assert!(get_user_db_pool(&state, id).await.is_err());
            assert!(!dir.0.join(format!("{id}.db")).exists());
        }
    }

    #[test]
    fn keyed_sqlx_options_disable_regular_and_slow_statement_logging() {
        let path = Path::new("test.db");
        for options in [
            keyed_options(path, &"ab".repeat(32)),
            migration_options(path),
        ] {
            // SQLx exposes its log settings through Debug, and the key here is synthetic.
            let debug = format!("{options:?}");
            assert!(debug.contains("statements_level: Off, slow_statements_level: Off"));
        }
    }

    #[tokio::test]
    async fn numbered_encrypted_databases_and_candidates_block_key_creation() {
        let dir = Scratch::new();
        std::fs::File::create(dir.0.join("general.db")).unwrap();
        let path = dir.0.join("7.db");
        let key = synthetic_crypto().sqlcipher_key_hex().unwrap();
        write_marker(connect_sqlcipher(&path, &key, 1).await.unwrap()).await;
        let mut previous = path;
        for file in [
            dir.0.join("7.db"),
            dir.0.join("7.db.enc"),
            dir.0.join("7.db.enc.bak"),
            dir.0.join("7.db.bak"),
        ] {
            if previous != file {
                std::fs::rename(&previous, &file).unwrap();
            }
            let result = create_missing_key(&dir.0, true, async {
                panic!("must not create a new key for an existing encrypted database")
            })
            .await;
            assert!(matches!(result, Err(AppError::KeyringUnavailable(_))));
            previous = file;
        }
    }

    #[tokio::test]
    async fn unopened_plaintext_database_is_reported_until_migration() {
        let dir = Scratch::new();
        let path = dir.0.join("7.db");
        write_marker(connect_plain(&path, 1).await.unwrap()).await;
        let state = AppState::initialize(Some(dir.0.clone())).await.unwrap();
        let status = |state| async {
            let axum::Json(status) =
                crate::security_routes::get_security_settings(axum::extract::State(state))
                    .await
                    .unwrap();
            serde_json::to_value(status).unwrap()
        };
        let state = Arc::new(state);
        let pending = status(state.clone()).await;
        assert_eq!(pending["data_encrypted"], false);
        assert_eq!(
            pending["encryption_pending_databases"],
            serde_json::json!(["7.db"])
        );
        assert_marker(&path).await;
        let migrated = status(state).await;
        assert_eq!(migrated["data_encrypted"], true);
        assert_eq!(
            migrated["encryption_pending_databases"],
            serde_json::json!([])
        );
    }

    #[tokio::test]
    async fn user_pool_reads_beside_a_writer_and_writers_wait_their_turn() {
        let dir = Scratch::new();
        let path = dir.0.join("1.db");
        let pool = connect_plain(&path, USER_DB_CONNECTIONS).await.unwrap();
        sqlx::query("CREATE TABLE counter (value INTEGER)")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO counter VALUES (0)")
            .execute(&pool)
            .await
            .unwrap();

        let mut writer = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
        sqlx::query("UPDATE counter SET value = 100")
            .execute(&mut *writer)
            .await
            .unwrap();
        let seen: i64 = tokio::time::timeout(
            Duration::from_secs(2),
            sqlx::query_scalar("SELECT value FROM counter").fetch_one(&pool),
        )
        .await
        .expect("a read must not wait for the writer")
        .unwrap();
        assert_eq!(seen, 0);
        writer.commit().await.unwrap();

        // Read-then-write transactions must not lose updates or fail as busy.
        let increments = (0..8).map(|_| {
            let pool = pool.clone();
            tokio::spawn(async move {
                let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
                let value: i64 = sqlx::query_scalar("SELECT value FROM counter")
                    .fetch_one(&mut *tx)
                    .await?;
                tokio::time::sleep(Duration::from_millis(5)).await;
                sqlx::query("UPDATE counter SET value = ?")
                    .bind(value + 1)
                    .execute(&mut *tx)
                    .await?;
                tx.commit().await
            })
        });
        for task in increments.collect::<Vec<_>>() {
            task.await.unwrap().unwrap();
        }
        let total: i64 = sqlx::query_scalar("SELECT value FROM counter")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(total, 108);
        pool.close().await;
    }
    #[tokio::test]
    async fn plaintext_migration_preserves_database_metadata_and_removes_old_snapshots() {
        let dir = Scratch::new();
        let path = dir.0.join("profile's database.db");
        let pool = connect_plain(&path, 1).await.unwrap();
        sqlx::raw_sql(
            "PRAGMA user_version = 42; PRAGMA application_id = 1234;
            CREATE TABLE fixture (value TEXT); INSERT INTO fixture VALUES ('kept');",
        )
        .execute(&pool)
        .await
        .unwrap();
        pool.close().await;
        let old_snapshot = path.with_extension("db.enc.bak");
        tokio::fs::copy(&path, &old_snapshot).await.unwrap();
        let crypto = CryptoManager::from_raw(vec![29; 32]).unwrap();
        let pool = connect_sqlite(&path, &crypto, 1).await.unwrap();
        for (pragma, expected) in [("PRAGMA user_version", 42), ("PRAGMA application_id", 1234)] {
            assert_eq!(
                sqlx::query_scalar::<_, i32>(pragma)
                    .fetch_one(&pool)
                    .await
                    .unwrap(),
                expected
            );
        }
        assert_eq!(
            sqlx::query_scalar::<_, String>("SELECT value FROM fixture")
                .fetch_one(&pool)
                .await
                .unwrap(),
            "kept"
        );
        assert!(!old_snapshot.exists());
        assert!(!path.with_extension("db.bak").exists());
        pool.close().await;
    }
}
