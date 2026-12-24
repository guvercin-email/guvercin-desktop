//! Authenticated local API for encrypted profile backups.

use std::{
    collections::{HashMap, HashSet},
    io::Write,
    path::{Path, PathBuf},
    sync::Arc,
};

use axum::{
    extract::{DefaultBodyLimit, State},
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{Sqlite, SqlitePool, Transaction};
use zeroize::Zeroizing;

use crate::{
    backup::{
        self, Account, AccountConfig, BackupError, Cache, Identity, Interval, Manifest, Mode, Rule,
        RunStatus, SavedSearch, Schedule, Signature, SpamFeedback, SpamTraining, Summary,
    },
    db::{self, AppState},
    error::AppError,
    mail_models::AdvancedSearchRequest,
};

pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/backup/export", post(export))
        .route("/api/backup/inspect", post(inspect))
        .route("/api/backup/restore", post(restore))
        .route("/api/backup/schedule", get(get_schedule).put(put_schedule))
        .route("/api/backup/schedule/run-now", post(run_now))
        .layer(DefaultBodyLimit::max(
            backup::MAX_BACKUP_BYTES.div_ceil(3) * 4 + 8192,
        ))
        .layer(axum::middleware::map_response(no_store))
}

async fn no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

#[derive(Deserialize)]
struct ExportRequest {
    passphrase: Zeroizing<String>,
    client_settings: Option<Value>,
    #[serde(default)]
    mode: Mode,
}

#[derive(Deserialize)]
struct ImportRequest {
    passphrase: Zeroizing<String>,
    backup_base64: String,
}

#[derive(Serialize)]
struct ExportResponse {
    filename: String,
    backup_base64: String,
    summary: Summary,
}

#[derive(Serialize)]
struct RestoreResponse {
    summary: Summary,
    restored_accounts: Vec<MatchedAccount>,
    missing_accounts: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    incompatible_accounts: Vec<String>,
    client_settings: Option<Value>,
}

#[derive(Serialize, sqlx::FromRow)]
struct MatchedAccount {
    account_id: i64,
    email: String,
}

enum RouteError {
    Backup(BackupError),
    App(AppError),
    Worker,
    Schedule(StatusCode, &'static str),
    NoMatchingAccounts(Vec<String>, Vec<String>),
}

impl From<BackupError> for RouteError {
    fn from(error: BackupError) -> Self {
        Self::Backup(error)
    }
}

impl From<AppError> for RouteError {
    fn from(error: AppError) -> Self {
        Self::App(error)
    }
}

impl From<sqlx::Error> for RouteError {
    fn from(error: sqlx::Error) -> Self {
        Self::App(error.into())
    }
}

impl IntoResponse for RouteError {
    fn into_response(self) -> Response {
        let (status, message) = match self {
            Self::App(AppError::Database(..)) | Self::Worker => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "The backup operation failed.".into(),
            ),
            Self::App(AppError::KeyringUnavailable(_)) => {
                (StatusCode::PRECONDITION_REQUIRED, KEYCHAIN_FAILED.into())
            }
            Self::App(AppError::KeyringDenied(_)) => {
                (StatusCode::FORBIDDEN, KEYCHAIN_FAILED.into())
            }
            Self::App(error) => return error.into_response(),
            Self::Backup(error @ BackupError::Encryption) => {
                (StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            }
            Self::Backup(error @ BackupError::TooLarge) => {
                (StatusCode::PAYLOAD_TOO_LARGE, error.to_string())
            }
            Self::Backup(error) => (StatusCode::BAD_REQUEST, error.to_string()),
            Self::Schedule(status, message) => (status, message.into()),
            Self::NoMatchingAccounts(missing, incompatible) => {
                let message = if missing.is_empty() && incompatible.is_empty() {
                    "Zero accounts restored. This backup contains no accounts.".to_owned()
                } else {
                    let accounts = missing
                        .iter()
                        .chain(&incompatible)
                        .map(String::as_str)
                        .collect::<Vec<_>>()
                        .join(", ");
                    format!("{NO_MATCHING_ACCOUNTS} Backup accounts: {accounts}.")
                };
                return (
                    StatusCode::CONFLICT,
                    Json(json!({
                        "status": "error",
                        "message": message,
                        "restored_accounts": [],
                        "missing_accounts": missing,
                        "incompatible_accounts": incompatible,
                    })),
                )
                    .into_response();
            }
        };
        (
            status,
            Json(json!({ "status": "error", "message": message })),
        )
            .into_response()
    }
}

async fn export(
    State(state): State<Arc<AppState>>,
    Json(request): Json<ExportRequest>,
) -> Result<Json<ExportResponse>, RouteError> {
    let passphrase = request.passphrase;
    backup::validate_passphrase(&passphrase)?;
    let (bytes, summary, now) =
        build_backup(&state, passphrase, request.client_settings, request.mode).await?;
    let backup_base64 = tokio::task::spawn_blocking(move || STANDARD.encode(bytes))
        .await
        .map_err(|_| RouteError::Worker)?;
    Ok(Json(ExportResponse {
        filename: format!(
            "Guvercin-{}{}",
            now.format("%Y%m%d-%H%M%S"),
            backup::BACKUP_EXTENSION
        ),
        backup_base64,
        summary,
    }))
}

/// Read every account and seal the archive. Shared by manual exports and
/// scheduled runs so both produce identical, credential-free archives.
async fn build_backup(
    state: &AppState,
    passphrase: Zeroizing<String>,
    client_settings: Option<Value>,
    mode: Mode,
) -> Result<(Vec<u8>, Summary, chrono::DateTime<chrono::Utc>), RouteError> {
    backup::validate_mode_settings(client_settings.as_ref(), mode)?;
    let general = state.require_general_pool().await?;
    #[derive(sqlx::FromRow)]
    struct ExportAccount {
        account_id: i64,
        #[sqlx(flatten)]
        config: AccountConfig,
    }
    // Explicit projection keeps account secrets out of the backup process.
    let rows = sqlx::query_as::<_, ExportAccount>(
        "SELECT account_id, email_address AS email, provider_type AS provider, display_name,
                imap_host, imap_port, ssl_mode AS imap_security,
                smtp_host, smtp_port, smtp_ssl_mode AS smtp_security
         FROM accounts WHERE email_address IS NOT NULL ORDER BY account_id",
    )
    .fetch_all(&general)
    .await?;

    let mut accounts = Vec::new();
    let mut remaining = backup::MAX_UNCOMPRESSED_BYTES;
    for ExportAccount { account_id, config } in rows {
        let pool = db::get_user_db_pool(state, account_id).await?;
        accounts.push(read_account(&pool, config, mode, &mut remaining).await?);
    }

    let now = chrono::Utc::now();
    let manifest = Manifest {
        version: mode.version(),
        created_at: now.to_rfc3339(),
        accounts,
        client_settings,
    };
    let (bytes, summary) =
        tokio::task::spawn_blocking(move || backup::encrypt(&passphrase, &manifest))
            .await
            .map_err(|_| RouteError::Worker)??;
    Ok((bytes, summary, now))
}

async fn open_backup(request: ImportRequest) -> Result<(Manifest, Summary), RouteError> {
    let passphrase = request.passphrase;
    tokio::task::spawn_blocking(move || {
        let bytes = STANDARD
            .decode(request.backup_base64)
            .map_err(|_| AppError::BadRequest("Invalid backup base64.".into()))?;
        let (manifest, summary) = backup::decrypt(&passphrase, &bytes)?;
        for cache in manifest
            .accounts
            .iter()
            .filter_map(|account| account.cache.as_ref())
        {
            validate_cache(cache)?;
        }
        Ok((manifest, summary))
    })
    .await
    .map_err(|_| RouteError::Worker)?
}

async fn inspect(Json(request): Json<ImportRequest>) -> Result<Json<Summary>, RouteError> {
    Ok(Json(open_backup(request).await?.1))
}

async fn restore(
    State(state): State<Arc<AppState>>,
    Json(request): Json<ImportRequest>,
) -> Result<Json<RestoreResponse>, RouteError> {
    let (manifest, summary) = open_backup(request).await?;
    let mut accounts: HashMap<_, _> = manifest
        .accounts
        .iter()
        .map(|account| (account.config.email.as_str(), account))
        .collect();
    let rows: Vec<(i64, String, String)> = sqlx::query_as(
        "SELECT account_id, email_address, provider_type FROM accounts
         WHERE email_address IS NOT NULL ORDER BY account_id",
    )
    .fetch_all(&state.require_general_pool().await?)
    .await?;

    // Prefer an exact match, then a unique case-insensitive match for Microsoft
    // sign-ins. Two differently cased local rows must not claim the same backup.
    let exact_emails: HashSet<_> = rows.iter().map(|(_, email, _)| email.clone()).collect();
    let mut microsoft_aliases = HashMap::new();
    for (_, email, provider) in &rows {
        if provider == crate::oauth::PROVIDER_MICROSOFT {
            *microsoft_aliases
                .entry(email.to_ascii_lowercase())
                .or_insert(0) += 1;
        }
    }
    // Each account has its own database. Commits are atomic per account
    // and retrying the merge is safe.
    let mut staged = Vec::new();
    let mut restored_accounts = Vec::new();
    let mut incompatible_accounts = Vec::new();
    for (account_id, email, provider) in rows {
        let alias = || {
            if provider != crate::oauth::PROVIDER_MICROSOFT
                || microsoft_aliases.get(&email.to_ascii_lowercase()) != Some(&1)
            {
                return None;
            }
            let mut matches = accounts.iter().filter_map(|(&source_email, account)| {
                (!exact_emails.contains(source_email)
                    && account.config.provider == crate::oauth::PROVIDER_MICROSOFT
                    && source_email.eq_ignore_ascii_case(&email))
                .then_some(source_email)
            });
            matches.next().filter(|_| matches.next().is_none())
        };
        if let Some(source_email) = accounts
            .get_key_value(email.as_str())
            .map(|(&key, _)| key)
            .or_else(alias)
        {
            let account = accounts
                .remove(source_email)
                .expect("matched account exists");
            if account.cache.is_some() && account.config.provider != provider {
                incompatible_accounts.push(email);
                continue;
            }
            let pool = db::get_user_db_pool(&state, account_id).await?;
            let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
            merge_account(&mut tx, account).await?;
            if let Some(cache) = &account.cache {
                merge_cache(&mut tx, cache).await?;
            }
            if let Some(spam) = &account.spam {
                merge_spam_training(&mut tx, spam).await?;
            }
            staged.push(tx);
            restored_accounts.push(MatchedAccount { account_id, email });
        }
    }
    for tx in staged {
        tx.commit().await?;
    }
    let mut missing_accounts: Vec<_> = accounts.into_keys().map(str::to_owned).collect();
    missing_accounts.sort_unstable();
    if restored_accounts.is_empty() {
        return Err(RouteError::NoMatchingAccounts(
            missing_accounts,
            incompatible_accounts,
        ));
    }
    Ok(Json(RestoreResponse {
        summary,
        restored_accounts,
        missing_accounts,
        incompatible_accounts,
        // Client preferences live in the frontend. The caller applies the snapshot.
        client_settings: manifest.client_settings,
    }))
}

async fn read_account(
    pool: &SqlitePool,
    config: AccountConfig,
    mode: Mode,
    remaining: &mut usize,
) -> Result<Account, RouteError> {
    let mut tx = pool.begin().await?;
    let rows: Vec<(String, bool, String, String, bool, i64)> = sqlx::query_as(
        "SELECT name, enabled, expression, actions_json, stop_processing, position
         FROM mail_rules ORDER BY position, id",
    )
    .fetch_all(&mut *tx)
    .await?;
    let rules = rows
        .into_iter()
        .map(
            |(name, enabled, expression, actions, stop_processing, position)| {
                Ok(Rule {
                    name,
                    enabled,
                    expression,
                    actions: serde_json::from_str(&actions).map_err(|_| BackupError::Manifest)?,
                    stop_processing,
                    position: Some(position),
                })
            },
        )
        .collect::<Result<_, BackupError>>()?;
    let searches: Vec<(String, String)> =
        sqlx::query_as("SELECT name, query_json FROM saved_searches ORDER BY id")
            .fetch_all(&mut *tx)
            .await?;
    let saved_searches = searches
        .into_iter()
        .map(|(name, query)| {
            let query = serde_json::from_str(&query).map_err(|_| BackupError::Manifest)?;
            Ok(SavedSearch {
                name,
                query: search_query(&query)?,
            })
        })
        .collect::<Result<_, BackupError>>()?;
    let identities: Vec<Identity> = sqlx::query_as(
        "SELECT i.address, i.display_name, i.reply_to, s.name AS signature, i.is_default
         FROM identities i LEFT JOIN snippets s ON s.id = i.signature_id AND s.kind = 'signature'
         ORDER BY i.is_default DESC, i.id",
    )
    .fetch_all(&mut *tx)
    .await?;
    let signatures: Vec<Signature> = sqlx::query_as(
        "SELECT name, subject, html, plain, shortcut FROM snippets
         WHERE kind = 'signature' ORDER BY id",
    )
    .fetch_all(&mut *tx)
    .await?;
    let cache = if mode == Mode::Full {
        Some(read_cache(&mut tx, remaining).await?)
    } else {
        None
    };
    let spam = if mode == Mode::Full {
        read_spam_training(&mut tx, remaining).await?
    } else {
        None
    };
    tx.commit().await?;
    Ok(Account {
        config,
        rules,
        saved_searches,
        identities,
        signatures,
        cache,
        spam,
    })
}

async fn read_spam_training(
    tx: &mut Transaction<'_, Sqlite>,
    remaining: &mut usize,
) -> Result<Option<SpamTraining>, RouteError> {
    let enabled = sqlx::query_scalar("SELECT enabled FROM spam_settings WHERE id = 1")
        .fetch_optional(&mut **tx)
        .await?;
    let rows: Vec<(String, bool, String)> =
        sqlx::query_as("SELECT message_key, spam, features FROM spam_feedback ORDER BY id")
            .fetch_all(&mut **tx)
            .await?;
    if enabled.is_none() && rows.is_empty() {
        return Ok(None);
    }
    let feedback = rows
        .into_iter()
        .map(|(message_key, spam, features)| {
            Ok(SpamFeedback {
                message_key,
                spam,
                features: serde_json::from_str(&features).map_err(|_| BackupError::Manifest)?,
            })
        })
        .collect::<Result<_, BackupError>>()?;
    let training = SpamTraining { enabled, feedback };
    let size = serde_json::to_vec(&training)
        .map_err(|_| BackupError::Manifest)?
        .len();
    *remaining = remaining.checked_sub(size).ok_or(BackupError::TooLarge)?;
    Ok(Some(training))
}

async fn merge_spam_training(
    tx: &mut Transaction<'_, Sqlite>,
    training: &SpamTraining,
) -> Result<(), RouteError> {
    // Import as older examples so the destination's recent training and
    // classifications take precedence, including when enforcing retention.
    let mut oldest: i64 = sqlx::query_scalar("SELECT COALESCE(MIN(id), 1) FROM spam_feedback")
        .fetch_one(&mut **tx)
        .await?;
    for entry in training.feedback.iter().rev() {
        oldest = oldest.checked_sub(1).ok_or(BackupError::Manifest)?;
        sqlx::query(
            "INSERT INTO spam_feedback (id, message_key, spam, features) VALUES (?, ?, ?, ?)
             ON CONFLICT(message_key) DO NOTHING",
        )
        .bind(oldest)
        .bind(&entry.message_key)
        .bind(entry.spam)
        .bind(serde_json::to_string(&entry.features).map_err(|_| BackupError::Manifest)?)
        .execute(&mut **tx)
        .await?;
    }
    sqlx::query(
        "DELETE FROM spam_feedback WHERE id <=
            (SELECT id FROM spam_feedback ORDER BY id DESC LIMIT 1 OFFSET ?)",
    )
    .bind(backup::SPAM_TRAINING_LIMIT as i64)
    .execute(&mut **tx)
    .await?;
    if let Some(enabled) = training.enabled {
        // Use the destination checkpoint and cached high-water mark, including
        // any INBOX messages merged by this restore.
        sqlx::query(
            "INSERT INTO spam_settings (id, enabled, start_uid, uid_validity)
             SELECT 1, ?, MAX(COALESCE(checkpoint.last_synced_uid, 0), COALESCE((
                 SELECT MAX(CAST(uid AS INTEGER)) FROM local_mail_cache
                 WHERE folder = 'INBOX' AND uid_validity = checkpoint.last_uid_validity
             ), 0)), checkpoint.last_uid_validity
             FROM (SELECT 1) LEFT JOIN sync_checkpoints checkpoint ON checkpoint.folder_path = 'INBOX'
             WHERE 1 ON CONFLICT(id) DO NOTHING",
        )
        .bind(enabled)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

// This is the v2 schema, independent of future database migrations. The
// projections exclude credential stores, sync queues, and machine-local paths.
// local_mail_cache is the offline mail store; emails is its legacy index.
struct CacheTable {
    name: &'static str,
    columns: &'static str,
    id: Option<&'static str>,
    parents: &'static [(&'static str, &'static str)],
    filter: &'static str,
    matches: &'static str,
}

const CACHE_TABLES: &[CacheTable] = &[
    CacheTable {
        name: "folders",
        columns: "path_by_name path_by_id name type is_visible",
        id: None,
        parents: &[],
        filter: "1",
        matches: "local.path_by_name = incoming.path_by_name OR local.path_by_id = incoming.path_by_id",
    },
    CacheTable {
        name: "local_mail_cache",
        columns: "uid folder uid_validity message_id in_reply_to references_value sender_name
            sender_address recipient_to subject seen flagged date_value date_ms size_bytes
            importance_value content_type category labels_json cc_value bcc_value plain_body
            html_body raw_rfc822 draft_send_options created_at updated_at",
        id: None,
        parents: &[],
        filter: "1",
        matches: "local.uid = incoming.uid AND local.folder = incoming.folder",
    },
    CacheTable {
        name: "calendars",
        columns: "name color is_visible is_default sort_order created_at remote_id",
        id: Some("calendar_id"),
        parents: &[],
        filter: "1",
        matches: "local.remote_id = incoming.remote_id OR
            (local.name = incoming.name AND (local.remote_id IS NULL OR incoming.remote_id IS NULL))",
    },
    CacheTable {
        name: "events",
        columns: "calendar_id uid title location all_day start_ms end_ms recurs recur_until_ms
            event_json created_at updated_at remote_id etag remote_updated_ms",
        id: Some("event_id"),
        parents: &[("calendar_id", "calendars")],
        filter: "deleted = 0",
        matches: "local.calendar_id IS incoming.calendar_id AND (
            local.remote_id = incoming.remote_id OR (local.uid = incoming.uid AND incoming.uid <> '') OR
            (NULLIF(incoming.uid, '') IS NULL AND NULLIF(local.uid, '') IS NULL
                AND local.remote_id IS incoming.remote_id AND local.title IS incoming.title
                AND local.start_ms = incoming.start_ms AND local.end_ms = incoming.end_ms
                AND local.event_json IS incoming.event_json))",
    },
    CacheTable {
        name: "calendar_occurrence_moves",
        columns: "event_id occurrence_start start_ms end_ms override_json is_deleted revision",
        id: None,
        parents: &[("event_id", "events")],
        filter: "event_id IN (SELECT event_id FROM events WHERE deleted = 0)",
        matches: "local.event_id = incoming.event_id AND local.occurrence_start = incoming.occurrence_start",
    },
    CacheTable {
        name: "contacts",
        columns: "name display_name mail_address phone_number_country_code phone_number fax_number
            website last_contact_time created_at updated_at avatar_data uid first_name last_name
            company job_title is_favorite categories card_json remote_id etag remote_updated_ms",
        id: Some("contact_id"),
        parents: &[],
        filter: "deleted = 0",
        matches: "local.remote_id = incoming.remote_id OR (local.uid = incoming.uid AND incoming.uid <> '') OR
            (NULLIF(incoming.uid, '') IS NULL AND local.remote_id IS incoming.remote_id AND (
                (incoming.mail_address <> '' AND local.mail_address = incoming.mail_address COLLATE NOCASE) OR
                (local.mail_address IS incoming.mail_address AND local.display_name IS incoming.display_name
                    AND local.phone_number IS incoming.phone_number AND local.card_json IS incoming.card_json)))",
    },
    CacheTable {
        name: "contact_lists",
        columns: "name created_at",
        id: Some("list_id"),
        parents: &[],
        filter: "1",
        matches: "local.name = incoming.name",
    },
    CacheTable {
        name: "contact_list_members",
        columns: "list_id contact_id",
        id: None,
        parents: &[("list_id", "contact_lists"), ("contact_id", "contacts")],
        filter: "contact_id IN (SELECT contact_id FROM contacts WHERE deleted = 0)",
        matches: "local.list_id = incoming.list_id AND local.contact_id = incoming.contact_id",
    },
    CacheTable {
        name: "task_lists",
        columns: "name color is_default sort_order created_at remote_id",
        id: Some("list_id"),
        parents: &[],
        filter: "1",
        matches: "local.remote_id = incoming.remote_id OR
            (local.name = incoming.name AND (local.remote_id IS NULL OR incoming.remote_id IS NULL))",
    },
    CacheTable {
        name: "tasks",
        columns: "list_id uid title notes due_ms has_due_time priority completed completed_at starred
            position task_json created_at updated_at remote_id etag remote_updated_ms",
        id: None,
        parents: &[("list_id", "task_lists")],
        filter: "deleted = 0",
        matches: "local.list_id IS incoming.list_id AND (
            local.remote_id = incoming.remote_id OR (local.uid = incoming.uid AND incoming.uid <> '') OR
            (NULLIF(incoming.uid, '') IS NULL AND NULLIF(local.uid, '') IS NULL
                AND local.remote_id IS incoming.remote_id AND local.title IS incoming.title
                AND local.notes IS incoming.notes AND local.due_ms IS incoming.due_ms
                AND local.task_json IS incoming.task_json))",
    },
];

fn blob_column(column: &str) -> bool {
    matches!(column, "avatar_data" | "raw_rfc822")
}

impl CacheTable {
    fn columns(&self) -> impl Iterator<Item = &str> {
        self.columns.split_whitespace()
    }
}

async fn read_cache(
    tx: &mut Transaction<'_, Sqlite>,
    remaining: &mut usize,
) -> Result<Cache, RouteError> {
    let mut cache = Cache::new();
    for table in CACHE_TABLES {
        let fields = table
            .id
            .into_iter()
            .chain(table.columns())
            .map(|column| {
                if blob_column(column) {
                    format!("'{column}', CASE WHEN {column} IS NOT NULL THEN hex({column}) END")
                } else {
                    format!("'{column}', {column}")
                }
            })
            .collect::<Vec<_>>()
            .join(", ");
        let query = format!(
            "SELECT json_object({fields}) FROM {} WHERE {}",
            table.name, table.filter
        );
        let mut rows = sqlx::query_scalar::<_, String>(&query).fetch(&mut **tx);
        let mut snapshot = Vec::new();
        while let Some(row) = rows.try_next().await? {
            *remaining = remaining
                .checked_sub(row.len() + 1)
                .ok_or(BackupError::TooLarge)?;
            snapshot.push(serde_json::from_str(&row).map_err(|_| BackupError::Manifest)?);
        }
        cache.insert(table.name.into(), snapshot);
    }
    Ok(cache)
}

fn validate_cache(cache: &Cache) -> Result<(), BackupError> {
    if cache.len() != CACHE_TABLES.len() {
        return Err(BackupError::Manifest);
    }
    let mut ids = HashSet::new();
    for table in CACHE_TABLES {
        let rows = cache.get(table.name).ok_or(BackupError::Manifest)?;
        let columns: Vec<_> = table.id.into_iter().chain(table.columns()).collect();
        for row in rows {
            let fields = row.as_object().ok_or(BackupError::Manifest)?;
            if fields.len() != columns.len()
                || !columns.iter().all(|column| {
                    fields.get(*column).is_some_and(|value| {
                        (value.is_null() || value.is_number() || value.is_string())
                            && (!blob_column(column)
                                || value.is_null()
                                || value.as_str().is_some_and(|hex| {
                                    hex.len() % 2 == 0
                                        && hex.bytes().all(|byte| byte.is_ascii_hexdigit())
                                }))
                    })
                })
            {
                return Err(BackupError::Manifest);
            }
            for &(column, parent) in table.parents {
                if !row[column].is_null()
                    && !row[column]
                        .as_i64()
                        .is_some_and(|id| ids.contains(&(parent, id)))
                {
                    return Err(BackupError::Manifest);
                }
            }
            if let Some(column) = table.id {
                let id = row[column].as_i64().ok_or(BackupError::Manifest)?;
                if !ids.insert((table.name, id)) {
                    return Err(BackupError::Manifest);
                }
            }
        }
    }
    Ok(())
}

async fn merge_cache(tx: &mut Transaction<'_, Sqlite>, cache: &Cache) -> Result<(), RouteError> {
    let mut ids = HashMap::new();
    for table in CACHE_TABLES {
        let name = table.name;
        let columns = table.columns().collect::<Vec<_>>().join(", ");
        let fields = table.columns().map(|column| {
            let field = format!("json_extract(?1, '$.{column}')");
            if blob_column(column) {
                format!("unhex({field}) AS {column}")
            } else if column == "is_default" {
                format!("({field} AND NOT EXISTS(SELECT 1 FROM {name} WHERE is_default = 1)) AS {column}")
            } else {
                format!("{field} AS {column}")
            }
        }).collect::<Vec<_>>().join(", ");
        let incoming = format!("WITH incoming AS (SELECT {fields})");
        let condition = table.matches;
        let identity = table.id.unwrap_or("rowid");
        let find = format!(
            "{incoming} SELECT local.{identity} FROM {name} local, incoming
             WHERE {condition} ORDER BY local.{identity} LIMIT 1"
        );
        let insert = format!(
            "{incoming} INSERT INTO {name} ({columns}) SELECT {columns} FROM incoming RETURNING {identity}"
        );
        'rows: for source in &cache[name] {
            let mut row = source.clone();
            for &(column, parent) in table.parents {
                if source[column].is_null() {
                    continue;
                }
                let old_id = source[column].as_i64().ok_or(BackupError::Manifest)?;
                let (new_id, inserted) = ids.get(&(parent, old_id)).ok_or(BackupError::Manifest)?;
                // Recurrence changes belong to the backed-up event revision.
                if parent == "events" && !inserted {
                    continue 'rows;
                }
                row[column] = Value::from(*new_id);
            }

            let row = row.to_string();
            let existing = sqlx::query_scalar::<_, i64>(&find)
                .bind(&row)
                .fetch_optional(&mut **tx)
                .await?;
            let (destination, inserted) = match existing {
                Some(id) => (id, false),
                None => (
                    sqlx::query_scalar::<_, i64>(&insert)
                        .bind(&row)
                        .fetch_one(&mut **tx)
                        .await?,
                    true,
                ),
            };
            if let Some(id) = table.id {
                let source_id = source[id].as_i64().ok_or(BackupError::Manifest)?;
                if ids
                    .insert((name, source_id), (destination, inserted))
                    .is_some()
                {
                    return Err(BackupError::Manifest.into());
                }
            }
        }
    }
    Ok(())
}

fn search_query(query: &Value) -> Result<Value, BackupError> {
    let fields = query.as_object().ok_or(BackupError::Manifest)?;
    // Saved searches accept extra JSON keys at creation. Export only fields the
    // mail search actually uses.
    let query = Value::Object(
        [
            "scope",
            "mailboxes",
            "from",
            "to",
            "cc",
            "subject",
            "keywords",
            "dateStart",
            "dateEnd",
            "readStatus",
            "hasAttachments",
        ]
        .into_iter()
        .filter_map(|key| fields.get(key).map(|value| (key.into(), value.clone())))
        .collect(),
    );
    serde_json::from_value::<AdvancedSearchRequest>(query.clone())
        .map_err(|_| BackupError::Manifest)?;
    Ok(query)
}

async fn merge_account(
    tx: &mut Transaction<'_, Sqlite>,
    account: &Account,
) -> Result<(), RouteError> {
    let mut max_position: Option<i64> = sqlx::query_scalar("SELECT MAX(position) FROM mail_rules")
        .fetch_one(&mut **tx)
        .await?;
    let empty = max_position.is_none();
    for rule in &account.rules {
        let actions = serde_json::to_string(&rule.actions).map_err(|_| BackupError::Manifest)?;
        let next = max_position.map_or(0, |position| position.saturating_add(1));
        let position = if empty {
            rule.position.unwrap_or(next)
        } else {
            next
        };
        let result = sqlx::query(
            "INSERT INTO mail_rules (name, enabled, expression, actions_json, stop_processing, position)
             SELECT ?1, ?2, ?3, ?4, ?5, ?6
             WHERE ?7 OR NOT EXISTS (
                SELECT 1 FROM mail_rules WHERE name = ?1 AND enabled = ?2 AND expression = ?3
                  AND json(actions_json) = json(?4) AND stop_processing = ?5
             )",
        )
        .bind(&rule.name)
        .bind(rule.enabled)
        .bind(&rule.expression)
        .bind(actions)
        .bind(rule.stop_processing)
        .bind(position)
        .bind(empty)
        .execute(&mut **tx)
        .await?;
        if result.rows_affected() > 0 {
            max_position = Some(max_position.map_or(position, |max| max.max(position)));
        }
    }
    for search in &account.saved_searches {
        sqlx::query(
            "INSERT INTO saved_searches (name, query_json) VALUES (?, ?)
             ON CONFLICT(name) DO NOTHING",
        )
        .bind(&search.name)
        .bind(search_query(&search.query)?.to_string())
        .execute(&mut **tx)
        .await?;
    }
    for signature in &account.signatures {
        sqlx::query(
            "INSERT INTO snippets (kind, name, subject, html, plain, shortcut)
             VALUES ('signature', ?1, ?2, ?3, ?4,
                     CASE WHEN NOT EXISTS (SELECT 1 FROM snippets WHERE shortcut = ?5) THEN ?5 END)
             ON CONFLICT(kind, name) DO NOTHING",
        )
        .bind(&signature.name)
        .bind(&signature.subject)
        .bind(&signature.html)
        .bind(&signature.plain)
        .bind(&signature.shortcut)
        .execute(&mut **tx)
        .await?;
    }
    // Preserve a local default. Processing the backed-up default first means it
    // becomes the default when restoring into an empty identity store.
    for identity in &account.identities {
        if identity.address.parse::<lettre::Address>().is_err()
            || identity
                .reply_to
                .as_deref()
                .is_some_and(|v| v.parse::<lettre::Address>().is_err())
            || identity.display_name.chars().any(char::is_control)
        {
            return Err(BackupError::Manifest.into());
        }
        sqlx::query(
            "WITH signature AS (SELECT id FROM snippets WHERE kind = 'signature' AND name = ?4)
             INSERT INTO identities (address, display_name, reply_to, signature_id, is_default)
             SELECT ?1, ?2, ?3, (SELECT id FROM signature),
                    NOT EXISTS (SELECT 1 FROM identities WHERE is_default = 1)
             WHERE NOT EXISTS (
                SELECT 1 FROM identities WHERE address = ?1 AND display_name = ?2 AND reply_to IS ?3
                  AND signature_id IS (SELECT id FROM signature)
             )",
        )
        .bind(&identity.address)
        .bind(&identity.display_name)
        .bind(&identity.reply_to)
        .bind(&identity.signature)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Scheduled local backups
// ---------------------------------------------------------------------------

const SCHEDULE_FILE: &str = "backup_schedule.json";
/// How often the background task checks whether a run is due.
const SCHEDULER_TICK: std::time::Duration = std::time::Duration::from_secs(60);
const MAX_BACKUP_DIR_LEN: usize = 4096;

const NO_PASSPHRASE: &str = "Set a backup passphrase to turn on automatic backups.";
const KEYCHAIN_FAILED: &str = "Could not access the backup passphrase in the system keychain.";
const NO_MATCHING_ACCOUNTS: &str =
    "Zero accounts restored. Sign in to a matching account with the same provider and try again.";
const ALREADY_RUNNING: &str = "A backup is already running.";
const INVALID_DIR: &str = "Choose an absolute folder path for automatic backups.";
const WRITE_FAILED: &str = "Could not write the backup file to the backup folder.";

fn default_backup_dir(state: &AppState) -> std::path::PathBuf {
    state.databases_dir.join("backups")
}

fn resolved_backup_dir(state: &AppState, schedule: &Schedule) -> std::path::PathBuf {
    if schedule.backup_dir.trim().is_empty() {
        default_backup_dir(state)
    } else {
        std::path::PathBuf::from(&schedule.backup_dir)
    }
}

async fn load_schedule(state: &AppState) -> Schedule {
    match tokio::fs::read(state.databases_dir.join(SCHEDULE_FILE)).await {
        Ok(bytes) => serde_json::from_slice::<Schedule>(&bytes)
            .map(|mut schedule| {
                schedule.retention_count = backup::clamp_retention(schedule.retention_count);
                schedule
            })
            .unwrap_or_else(|_| {
                tracing::warn!("Ignoring an unreadable backup schedule file");
                Schedule::default()
            }),
        Err(_) => Schedule::default(),
    }
}

/// Write through a temporary file and rename so a crash never leaves a
/// half-written schedule behind.
async fn save_schedule(state: &AppState, schedule: &Schedule) -> Result<(), RouteError> {
    let bytes = serde_json::to_vec_pretty(schedule).map_err(|_| RouteError::Worker)?;
    let path = state.databases_dir.join(SCHEDULE_FILE);
    tokio::task::spawn_blocking(move || write_backup_file(&path, &bytes, true))
        .await
        .map_err(|_| RouteError::Worker)?
        .map_err(|_| RouteError::Worker)
}

fn write_backup_file(path: &Path, bytes: &[u8], replace: bool) -> std::io::Result<()> {
    let parent = path.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    temporary.write_all(bytes)?;
    temporary.as_file().sync_all()?;
    if replace {
        temporary.persist(path)?;
    } else {
        temporary.persist_noclobber(path)?;
    }
    Ok(())
}

async fn has_stored_passphrase(state: &AppState) -> Result<bool, RouteError> {
    crate::keystore::load_backup_passphrase(&state.databases_dir)
        .await
        .map(|passphrase| passphrase.is_some())
        .map_err(|_| RouteError::Schedule(StatusCode::SERVICE_UNAVAILABLE, KEYCHAIN_FAILED))
}

#[derive(Serialize)]
struct ScheduleView {
    enabled: bool,
    interval: Interval,
    retention_count: u32,
    backup_dir: String,
    default_backup_dir: String,
    mode: Mode,
    last_run_at: Option<String>,
    last_status: Option<RunStatus>,
    last_error: Option<String>,
    last_file: Option<String>,
    next_run_at: Option<String>,
    has_passphrase: bool,
}

fn schedule_view(state: &AppState, schedule: Schedule, has_passphrase: bool) -> ScheduleView {
    ScheduleView {
        enabled: schedule.enabled,
        interval: schedule.interval,
        retention_count: schedule.retention_count,
        backup_dir: resolved_backup_dir(state, &schedule)
            .to_string_lossy()
            .into_owned(),
        default_backup_dir: default_backup_dir(state).to_string_lossy().into_owned(),
        mode: schedule.mode,
        next_run_at: schedule
            .next_run_at(chrono::Utc::now())
            .map(|at| at.to_rfc3339()),
        last_run_at: schedule.last_run_at,
        last_status: schedule.last_status,
        last_error: schedule.last_error,
        last_file: schedule.last_file,
        has_passphrase,
    }
}

async fn get_schedule(
    State(state): State<Arc<AppState>>,
) -> Result<Json<ScheduleView>, RouteError> {
    let schedule = load_schedule(&state).await;
    // An unavailable keychain must not hide the settings; saving reports it.
    let has_passphrase = has_stored_passphrase(&state).await.unwrap_or(false);
    Ok(Json(schedule_view(&state, schedule, has_passphrase)))
}

#[derive(Deserialize)]
struct ScheduleUpdate {
    enabled: bool,
    #[serde(default)]
    interval: Interval,
    #[serde(default = "default_retention")]
    retention_count: u32,
    /// Omitted or empty selects the default folder.
    #[serde(default)]
    backup_dir: Option<String>,
    #[serde(default)]
    mode: Mode,
    /// Write-only. Replaces the stored passphrase when present.
    #[serde(default)]
    passphrase: Option<Zeroizing<String>>,
    /// Non-secret preferences to include in each scheduled archive.
    #[serde(default)]
    client_settings: Option<Value>,
}

fn default_retention() -> u32 {
    backup::DEFAULT_RETENTION
}

async fn put_schedule(
    State(state): State<Arc<AppState>>,
    Json(update): Json<ScheduleUpdate>,
) -> Result<Json<ScheduleView>, RouteError> {
    let mut update = update;
    let passphrase = update.passphrase.take();
    if let Some(passphrase) = &passphrase {
        backup::validate_passphrase(passphrase)?;
    }
    backup::validate_mode_settings(update.client_settings.as_ref(), update.mode)?;
    let backup_dir = update
        .backup_dir
        .take()
        .unwrap_or_default()
        .trim()
        .to_owned();
    if !backup_dir.is_empty()
        && (backup_dir.len() > MAX_BACKUP_DIR_LEN
            || backup_dir.contains('\0')
            || !std::path::Path::new(&backup_dir).is_absolute())
    {
        return Err(RouteError::Schedule(StatusCode::BAD_REQUEST, INVALID_DIR));
    }

    let guard = state.backup_settings_lock.clone().lock_owned().await;
    tokio::spawn(async move {
        let _guard = guard;
        update_schedule(&state, update, passphrase, backup_dir).await
    })
    .await
    .map_err(|_| RouteError::Worker)?
}

async fn update_schedule(
    state: &AppState,
    update: ScheduleUpdate,
    passphrase: Option<Zeroizing<String>>,
    backup_dir: String,
) -> Result<Json<ScheduleView>, RouteError> {
    let mut schedule = load_schedule(state).await;
    let client_settings = update.client_settings.or(schedule.client_settings.take());
    backup::validate_mode_settings(client_settings.as_ref(), update.mode)?;

    schedule.enabled = update.enabled;
    schedule.interval = update.interval;
    schedule.retention_count = backup::clamp_retention(update.retention_count);
    schedule.backup_dir = backup_dir;
    schedule.mode = update.mode;
    schedule.client_settings = client_settings;

    let mut replaced_passphrase = None;
    if schedule.enabled {
        if let Some(passphrase) = passphrase {
            let previous = crate::keystore::load_backup_passphrase(&state.databases_dir)
                .await
                .map_err(|_| {
                    RouteError::Schedule(StatusCode::SERVICE_UNAVAILABLE, KEYCHAIN_FAILED)
                })?;
            crate::keystore::store_backup_passphrase(&state.databases_dir, Some(passphrase))
                .await
                .map_err(|_| {
                    RouteError::Schedule(StatusCode::SERVICE_UNAVAILABLE, KEYCHAIN_FAILED)
                })?;
            replaced_passphrase = Some(previous);
        } else if !has_stored_passphrase(state).await? {
            return Err(RouteError::Schedule(StatusCode::BAD_REQUEST, NO_PASSPHRASE));
        }
    }
    if let Err(error) = save_schedule(state, &schedule).await {
        if let Some(previous) = replaced_passphrase {
            if crate::keystore::store_backup_passphrase(&state.databases_dir, previous)
                .await
                .is_err()
            {
                tracing::warn!("Could not roll back the scheduled backup passphrase");
            }
        }
        return Err(error);
    }

    // Keep the existing passphrase if the change could not be saved. An
    // unavailable keychain must still allow the schedule to be turned off.
    let mut has_passphrase = schedule.enabled;
    if !schedule.enabled
        && crate::keystore::store_backup_passphrase(&state.databases_dir, None)
            .await
            .is_err()
    {
        tracing::warn!("Could not remove the scheduled backup passphrase");
        has_passphrase = has_stored_passphrase(state).await.unwrap_or(false);
    }
    Ok(Json(schedule_view(state, schedule, has_passphrase)))
}

async fn run_now(State(state): State<Arc<AppState>>) -> Result<Json<ScheduleView>, RouteError> {
    let running = state
        .backup_run_lock
        .clone()
        .try_lock_owned()
        .map_err(|_| RouteError::Schedule(StatusCode::CONFLICT, ALREADY_RUNNING))?;
    tokio::spawn(async move {
        let _running = running;
        run_scheduled_backup(&state, false).await?;
        let schedule = load_schedule(&state).await;
        let has_passphrase = has_stored_passphrase(&state).await.unwrap_or(false);
        Ok(Json(schedule_view(&state, schedule, has_passphrase)))
    })
    .await
    .map_err(|_| RouteError::Worker)?
}

/// Seal an archive and record its outcome while holding the run lock.
async fn run_scheduled_backup(state: &AppState, due_only: bool) -> Result<bool, RouteError> {
    let settings = state.backup_settings_lock.lock().await;
    let schedule = load_schedule(state).await;
    if due_only && !schedule.is_due(chrono::Utc::now()) {
        return Ok(false);
    }
    let started = chrono::Utc::now();
    let passphrase = crate::keystore::load_backup_passphrase(&state.databases_dir)
        .await
        .map_err(|_| RouteError::Schedule(StatusCode::SERVICE_UNAVAILABLE, KEYCHAIN_FAILED))
        .and_then(|passphrase| {
            passphrase.ok_or(RouteError::Schedule(StatusCode::BAD_REQUEST, NO_PASSPHRASE))
        });
    drop(settings);
    let outcome = match passphrase {
        Ok(passphrase) => write_scheduled_backup(state, &schedule, passphrase).await,
        Err(error) => Err(error),
    };

    let _guard = state.backup_settings_lock.lock().await;
    // Re-read so a settings change made during the run is not overwritten.
    let mut latest = load_schedule(state).await;
    latest.last_run_at = Some(started.to_rfc3339());
    match &outcome {
        Ok(path) => {
            latest.last_status = Some(RunStatus::Success);
            latest.last_error = None;
            latest.last_file = Some(path.to_string_lossy().into_owned());
        }
        Err(error) => {
            latest.last_status = Some(RunStatus::Failed);
            latest.last_error = Some(error.public_message());
        }
    }
    save_schedule(state, &latest).await?;
    outcome.map(|_| true)
}

async fn write_scheduled_backup(
    state: &AppState,
    schedule: &Schedule,
    passphrase: Zeroizing<String>,
) -> Result<PathBuf, RouteError> {
    let (bytes, _, now) = build_backup(
        state,
        passphrase,
        schedule.client_settings.clone(),
        schedule.mode,
    )
    .await?;

    let directory = resolved_backup_dir(state, schedule);
    let name = backup::scheduled_file_name(now);
    let keep = schedule.retention_count;
    tokio::task::spawn_blocking(move || {
        let resolved = prepare_backup_directory(&directory)?;
        write_backup_file(&resolved.join(&name), &bytes, false)?;
        if let Err(error) = prune_scheduled_backups(&resolved, keep, Some(&name)) {
            tracing::warn!("Could not scan for old scheduled backups: {}", error.kind());
        }
        Ok::<_, std::io::Error>(directory.join(name))
    })
    .await
    .map_err(|_| RouteError::Worker)?
    .map_err(|_| RouteError::Schedule(StatusCode::INTERNAL_SERVER_ERROR, WRITE_FAILED))
}

fn prepare_backup_directory(directory: &Path) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(directory)?;
    if !directory.symlink_metadata()?.is_dir() {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    directory.canonicalize()
}

fn prune_scheduled_backups(
    directory: &Path,
    keep: u32,
    just_written: Option<&str>,
) -> std::io::Result<()> {
    let names = std::fs::read_dir(directory)?
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file()))
        .filter_map(|entry| entry.file_name().into_string().ok());
    for name in backup::names_to_prune(names, keep, just_written) {
        let path = directory.join(name);
        if path.symlink_metadata().is_ok_and(|meta| meta.is_file()) {
            if let Err(error) = std::fs::remove_file(path) {
                tracing::warn!("Could not prune an old scheduled backup: {}", error.kind());
            }
        }
    }
    Ok(())
}

impl RouteError {
    /// A message safe to persist and show: never a path, query, or secret.
    fn public_message(&self) -> String {
        match self {
            Self::Backup(error) => error.to_string(),
            Self::Schedule(_, message) => (*message).to_owned(),
            Self::NoMatchingAccounts(..) => NO_MATCHING_ACCOUNTS.to_owned(),
            Self::App(_) | Self::Worker => "The backup operation failed.".to_owned(),
        }
    }
}

/// Background task: once a minute, run a scheduled backup if one is due. It
/// waits until the profile is unlocked, so it never triggers a keychain
/// prompt or opens databases on its own, and it skips a tick while another
/// backup is running.
pub(crate) async fn run_backup_scheduler(state: Arc<AppState>) {
    let mut timer =
        tokio::time::interval_at(tokio::time::Instant::now() + SCHEDULER_TICK, SCHEDULER_TICK);
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        timer.tick().await;
        run_due_backup(&state).await;
    }
}

async fn run_due_backup(state: &AppState) -> bool {
    if state.ready_or_none().await.is_none()
        || !load_schedule(state).await.is_due(chrono::Utc::now())
    {
        return false;
    }
    let Ok(_running) = state.backup_run_lock.try_lock() else {
        return false;
    };
    match run_scheduled_backup(state, true).await {
        Ok(ran) => ran,
        Err(error) => {
            tracing::warn!("Scheduled backup failed: {}", error.public_message());
            true
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body, http::Request, middleware};
    use tower::ServiceExt;

    struct TestDir(std::path::PathBuf);

    impl TestDir {
        async fn state(&self, name: &str) -> Arc<AppState> {
            let dir = self.0.join(name);
            tokio::fs::create_dir_all(&dir).await.unwrap();
            tokio::fs::write(
                dir.join("security_settings.json"),
                r#"{"data_encrypted":false}"#,
            )
            .await
            .unwrap();
            Arc::new(AppState::initialize(Some(dir)).await.unwrap())
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn app(state: Arc<AppState>) -> Router {
        routes()
            .with_state(state)
            .layer(middleware::from_fn_with_state(
                Arc::<str>::from("test-launch-token"),
                crate::require_api_token,
            ))
    }

    async fn call(
        app: &Router,
        operation: &str,
        body: Value,
        authorized: bool,
    ) -> (StatusCode, Value) {
        let mut request = Request::post(format!("/api/backup/{operation}"))
            .header(header::CONTENT_TYPE, "application/json");
        if authorized {
            request = request.header(header::AUTHORIZATION, "Bearer test-launch-token");
        }
        let response = app
            .clone()
            .oneshot(request.body(body::Body::from(body.to_string())).unwrap())
            .await
            .unwrap();
        let status = response.status();
        if authorized {
            assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        }
        let bytes = body::to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    async fn send(
        app: &Router,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::AUTHORIZATION, "Bearer test-launch-token")
            .body(body.map_or_else(body::Body::empty, |body| body::Body::from(body.to_string())))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        let bytes = body::to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    #[tokio::test]
    async fn backup_round_trip_preserves_rule_positions_spam_and_reports_unmatched_accounts() {
        use crate::rules_engine::{self, MailFacts, RuleAction};

        let dir = TestDir(std::env::temp_dir().join(format!(
            "guvercin-backup-fidelity-{:016x}",
            rand::random::<u64>()
        )));
        let source = dir.state("source").await;
        let source_pool = insert_account(&source, 8, "alice@example.test", "source-oauth").await;
        sqlx::raw_sql(
            r#"INSERT INTO mail_rules (name, enabled, expression, actions_json, position, stop_processing) VALUES
                ('Later', 1, 'is:unread', '[{"type":"delete"}]', 40, 0),
                ('First', 1, 'is:unread', '[{"type":"star"}]', 10, 0),
                ('Stop', 1, 'is:unread', '[{"type":"mark_read"}]', 20, 1);
                INSERT INTO spam_settings (id, enabled, start_uid, uid_validity) VALUES (1, 1, 900, 99);
                INSERT INTO spam_feedback (message_key, spam, features) VALUES
                ('ham1', 0, '["h1"]'), ('ham2', 0, '["h2"]'), ('ham3', 0, '["h3"]'),
                ('spam1', 1, '["s1"]'), ('spam2', 1, '["s2"]'), ('spam3', 1, '["s3"]');"#,
        ).execute(&source_pool).await.unwrap();
        let source = app(source);
        for mode in ["lightweight", "full"] {
            let (status, exported) = call(
                &source,
                "export",
                json!({
                    "passphrase": "fidelity phrase", "mode": mode
                }),
                true,
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{exported}");
            let request = json!({ "passphrase": "fidelity phrase", "backup_base64": exported["backup_base64"] });
            let target = dir.state(mode).await;
            let target_app = app(target.clone());
            let (status, unmatched) = call(&target_app, "restore", request.clone(), true).await;
            assert_eq!(status, StatusCode::CONFLICT);
            assert_eq!(unmatched["status"], "error");
            assert_eq!(unmatched["restored_accounts"], json!([]));
            assert_eq!(unmatched["missing_accounts"], json!(["alice@example.test"]));
            assert!(unmatched["message"]
                .as_str()
                .unwrap()
                .contains("Zero accounts restored"));

            let pool = insert_account(&target, 31, "alice@example.test", "target-oauth").await;
            sqlx::raw_sql(
                "INSERT INTO sync_checkpoints (folder_path, last_synced_uid, last_uid_validity) VALUES ('INBOX', 42, 7);
                 INSERT INTO local_mail_cache (uid, folder, uid_validity) VALUES ('48', 'INBOX', 7), ('900', 'INBOX', 6);",
            ).execute(&pool).await.unwrap();
            for _ in 0..2 {
                let (status, result) = call(&target_app, "restore", request.clone(), true).await;
                assert_eq!(status, StatusCode::OK, "{result}");
                assert_eq!(result["restored_accounts"][0]["account_id"], 31);
            }
            let rules = rules_engine::load_rules(&pool).await.unwrap();
            let positions: Vec<_> = rules.iter().map(|rule| rule.position).collect();
            assert_eq!(positions, [10, 20, 40]);
            assert_eq!(
                rules_engine::evaluate(&rules, &MailFacts::default()).actions,
                [RuleAction::Star, RuleAction::MarkRead]
            );
            let feedback: Vec<(String, bool, String)> =
                sqlx::query_as("SELECT message_key, spam, features FROM spam_feedback ORDER BY id")
                    .fetch_all(&pool)
                    .await
                    .unwrap();
            let settings: Option<(bool, i64, i64)> = sqlx::query_as(
                "SELECT enabled, start_uid, uid_validity FROM spam_settings WHERE id = 1",
            )
            .fetch_optional(&pool)
            .await
            .unwrap();
            if mode == "full" {
                assert_eq!(settings, Some((true, 48, 7)));
                assert_eq!(
                    feedback,
                    [
                        ("ham1".into(), false, r#"["h1"]"#.into()),
                        ("ham2".into(), false, r#"["h2"]"#.into()),
                        ("ham3".into(), false, r#"["h3"]"#.into()),
                        ("spam1".into(), true, r#"["s1"]"#.into()),
                        ("spam2".into(), true, r#"["s2"]"#.into()),
                        ("spam3".into(), true, r#"["s3"]"#.into()),
                    ]
                );
                sqlx::raw_sql(
                    r#"UPDATE spam_settings SET enabled = 0;
                       UPDATE spam_feedback SET spam = 0, features = '["local"]' WHERE message_key = 'spam1';"#,
                ).execute(&pool).await.unwrap();
                assert_eq!(
                    call(&target_app, "restore", request, true).await.0,
                    StatusCode::OK
                );
                assert!(!crate::spam_filter::enabled(&pool).await.unwrap());
                let collision: (bool, String) = sqlx::query_as(
                    "SELECT spam, features FROM spam_feedback WHERE message_key = 'spam1'",
                )
                .fetch_one(&pool)
                .await
                .unwrap();
                assert_eq!(collision, (false, r#"["local"]"#.into()));
            } else {
                assert!(feedback.is_empty());
                assert!(settings.is_none());
            }
        }
    }

    #[tokio::test]
    async fn rule_merge_handles_legacy_positions_duplicates_and_saturation() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        db::init_user_db(&pool).await.unwrap();
        let mut manifest_account = json!({
            "config": { "email": "alice@example.test", "provider": "google" },
            "rules": [
                { "name": "First", "enabled": true, "expression": "is:unread", "actions": [], "stop_processing": false },
                { "name": "Second", "enabled": true, "expression": "is:unread", "actions": [], "stop_processing": false },
                { "name": "First", "enabled": true, "expression": "is:unread", "actions": [], "stop_processing": false }
            ],
            "saved_searches": [], "identities": [], "signatures": []
        });
        let positions = || {
            sqlx::query_as::<_, (String, i64)>(
                "SELECT name, position FROM mail_rules ORDER BY position, id",
            )
            .fetch_all(&pool)
        };
        for (source, expected) in [
            ([None, None, None], [0, 1, 2]),
            ([Some(10), Some(10), Some(40)], [10, 10, 40]),
        ] {
            for (rule, position) in manifest_account["rules"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .zip(source)
            {
                if let Some(position) = position {
                    rule["position"] = json!(position);
                }
            }
            let account = serde_json::from_value(manifest_account.clone()).unwrap();
            for _ in 0..2 {
                let mut tx = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
                assert!(merge_account(&mut tx, &account).await.is_ok());
                tx.commit().await.unwrap();
            }
            assert_eq!(
                positions().await.unwrap(),
                [
                    ("First".into(), expected[0]),
                    ("Second".into(), expected[1]),
                    ("First".into(), expected[2]),
                ]
            );
            sqlx::query("DELETE FROM mail_rules")
                .execute(&pool)
                .await
                .unwrap();
        }
        sqlx::query(
            "INSERT INTO mail_rules (name, enabled, expression, actions_json, position, stop_processing)
             VALUES ('Local', 1, 'is:read', '[]', 100, 0),
                    ('First', 1, 'is:unread', '[]', 9223372036854775807, 0)",
        ).execute(&pool).await.unwrap();
        let account = serde_json::from_value(manifest_account).unwrap();
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
        assert!(merge_account(&mut tx, &account).await.is_ok());
        tx.commit().await.unwrap();
        assert_eq!(
            positions().await.unwrap(),
            [
                ("Local".into(), 100),
                ("First".into(), i64::MAX),
                ("Second".into(), i64::MAX),
            ]
        );
    }

    #[tokio::test]
    async fn spam_restore_keeps_destination_training_at_the_retention_limit() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        db::init_user_db(&pool).await.unwrap();
        sqlx::query(
            "WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM ids WHERE n < 599)
             INSERT INTO spam_feedback (message_key, spam, features)
             SELECT 'local-' || n, 0, '[]' FROM ids",
        )
        .execute(&pool)
        .await
        .unwrap();
        let training = SpamTraining {
            enabled: None,
            feedback: ["older", "newer"]
                .into_iter()
                .map(|key| SpamFeedback {
                    message_key: key.into(),
                    spam: true,
                    features: vec![],
                })
                .collect(),
        };
        for _ in 0..2 {
            let mut tx = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
            assert!(merge_spam_training(&mut tx, &training).await.is_ok());
            tx.commit().await.unwrap();
        }
        let keys: Vec<String> =
            sqlx::query_scalar("SELECT message_key FROM spam_feedback ORDER BY id")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(keys.len(), 600);
        assert_eq!(keys[0], "newer");
        assert_eq!(keys[1], "local-1");
        assert_eq!(keys[599], "local-599");
    }

    #[tokio::test]
    async fn scheduled_backups_store_the_passphrase_outside_settings_and_prune_old_archives() {
        let dir = TestDir(std::env::temp_dir().join(format!(
            "guvercin-scheduled-backup-{:016x}",
            rand::random::<u64>()
        )));
        let state = dir.state("profile").await;
        let pool = insert_account(&state, 9, "alice@example.test", "scheduled-oauth").await;
        sqlx::query("INSERT INTO mail_rules (name, expression, actions_json) VALUES ('Unread', 'is:unread', '[]')")
            .execute(&pool)
            .await
            .unwrap();
        let app = app(state.clone());

        let (status, view) = send(&app, "GET", "/api/backup/schedule", None).await;
        assert_eq!(status, StatusCode::OK, "{view}");
        assert_eq!(view["enabled"], false);
        assert_eq!(view["interval"], "daily");
        assert_eq!(view["retention_count"], 5);
        assert_eq!(view["has_passphrase"], false);
        assert_eq!(view["next_run_at"], Value::Null);
        let default_dir = state.databases_dir.join("backups");
        assert_eq!(view["backup_dir"], default_dir.to_string_lossy().as_ref());
        assert_eq!(view["default_backup_dir"], view["backup_dir"]);

        let (status, error) = send(
            &app,
            "PUT",
            "/api/backup/schedule",
            Some(json!({"enabled": true})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(error["message"], NO_PASSPHRASE);
        let (status, error) = send(
            &app,
            "PUT",
            "/api/backup/schedule",
            Some(json!({
                "enabled": true, "passphrase": "scheduled phrase", "backup_dir": "relative/folder",
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(error["message"], INVALID_DIR);
        let (status, _) = send(
            &app,
            "PUT",
            "/api/backup/schedule",
            Some(json!({
                "enabled": true, "passphrase": "scheduled phrase",
                "client_settings": {"preferences": {"accessToken": "leak"}},
            })),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "secret-looking preferences are refused"
        );

        let target = dir.0.join("chosen backups");
        let (status, view) = send(
            &app,
            "PUT",
            "/api/backup/schedule",
            Some(json!({
                "enabled": true, "interval": "weekly", "retention_count": 99,
                "backup_dir": target.to_string_lossy(), "passphrase": "scheduled phrase",
                "client_settings": {"theme": "dark"},
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{view}");
        assert_eq!(view["retention_count"], 30, "retention is clamped");
        assert_eq!(view["interval"], "weekly");
        assert_eq!(view["has_passphrase"], true);
        assert!(
            view["next_run_at"].is_string(),
            "a schedule that never ran is due"
        );
        assert!(view.get("passphrase").is_none() && view.get("client_settings").is_none());
        let stored = tokio::fs::read_to_string(state.databases_dir.join(SCHEDULE_FILE))
            .await
            .unwrap();
        assert!(
            !stored.contains("scheduled phrase"),
            "the passphrase stays in the keychain"
        );

        // Keep two archives. Older scheduled files are pruned; foreign files survive.
        let (status, _) = send(
            &app,
            "PUT",
            "/api/backup/schedule",
            Some(json!({
                "enabled": true, "interval": "weekly", "retention_count": 2,
                "backup_dir": target.to_string_lossy(),
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "an existing passphrase is kept");
        tokio::fs::create_dir_all(&target).await.unwrap();
        for name in [
            "Guvercin-auto-20200101-000000.guvercin-backup",
            "Guvercin-auto-20200102-000000.guvercin-backup",
            "Guvercin-20200101-000000.guvercin-backup",
            "notes.txt",
        ] {
            tokio::fs::write(target.join(name), b"old").await.unwrap();
        }
        let (status, view) = send(&app, "POST", "/api/backup/schedule/run-now", None).await;
        assert_eq!(status, StatusCode::OK, "{view}");
        assert_eq!(view["last_status"], "success");
        assert_eq!(view["last_error"], Value::Null);
        let last_file = std::path::PathBuf::from(view["last_file"].as_str().unwrap());
        assert_eq!(last_file.parent().unwrap(), target);
        let mut remaining: Vec<String> = std::fs::read_dir(&target)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        remaining.sort();
        let newest = last_file.file_name().unwrap().to_str().unwrap().to_owned();
        assert_eq!(
            remaining,
            [
                "Guvercin-20200101-000000.guvercin-backup".to_owned(),
                "Guvercin-auto-20200102-000000.guvercin-backup".to_owned(),
                newest,
                "notes.txt".to_owned(),
            ]
        );
        let archive = std::fs::read(&last_file).unwrap();
        let (manifest, summary) = backup::decrypt("scheduled phrase", &archive).unwrap();
        assert_eq!(manifest.client_settings, Some(json!({"theme": "dark"})));
        assert_eq!(manifest.accounts[0].config.email, "alice@example.test");
        assert_eq!(serde_json::to_value(summary).unwrap()["rules_count"], 1);
        assert!(
            !backup::tests::manifest_json("scheduled phrase", &archive).contains("scheduled-oauth")
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&last_file).unwrap().permissions().mode();
            assert_eq!(mode & 0o077, 0, "archives are private to the user");
        }
        assert!(
            !run_due_backup(&state).await,
            "a weekly schedule that just ran is not due"
        );

        // Turning the schedule off forgets the passphrase; a forced run records the failure.
        let (status, view) = send(
            &app,
            "PUT",
            "/api/backup/schedule",
            Some(json!({"enabled": false})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(view["has_passphrase"], false);
        assert_eq!(view["next_run_at"], Value::Null);
        assert_eq!(view["backup_dir"], default_dir.to_string_lossy().as_ref());
        let (status, error) = send(&app, "POST", "/api/backup/schedule/run-now", None).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(error["message"], NO_PASSPHRASE);
        let (_, view) = send(&app, "GET", "/api/backup/schedule", None).await;
        assert_eq!(view["last_status"], "failed");
        assert_eq!(view["last_error"], NO_PASSPHRASE);
        assert_eq!(
            view["last_file"],
            last_file.to_string_lossy().as_ref(),
            "the last good archive is still listed"
        );
    }

    #[tokio::test]
    async fn a_schedule_write_failure_preserves_the_previous_passphrase() {
        let dir = TestDir(tempfile::tempdir().unwrap().keep());
        let state = dir.state("profile").await;
        crate::keystore::store_backup_passphrase(
            &state.databases_dir,
            Some(Zeroizing::new("existing backup phrase".into())),
        )
        .await
        .unwrap();
        tokio::fs::create_dir(state.databases_dir.join(SCHEDULE_FILE))
            .await
            .unwrap();
        let app = app(state.clone());
        for update in [
            json!({"enabled": false}),
            json!({"enabled": true, "passphrase": "replacement backup phrase"}),
        ] {
            let (status, _) = send(&app, "PUT", "/api/backup/schedule", Some(update)).await;
            assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
            let phrase = crate::keystore::load_backup_passphrase(&state.databases_dir)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(phrase.as_str(), "existing backup phrase");
        }
    }

    #[tokio::test]
    async fn backup_errors_redact_database_and_keychain_details() {
        for (error, status, message) in [
            (
                AppError::db(
                    sqlx::Error::Protocol("private detail".into()),
                    "/private/db",
                ),
                StatusCode::INTERNAL_SERVER_ERROR,
                "The backup operation failed.",
            ),
            (
                AppError::KeyringUnavailable("private detail".into()),
                StatusCode::PRECONDITION_REQUIRED,
                KEYCHAIN_FAILED,
            ),
            (
                AppError::KeyringDenied("private detail".into()),
                StatusCode::FORBIDDEN,
                KEYCHAIN_FAILED,
            ),
        ] {
            let response = RouteError::from(error).into_response();
            assert_eq!(response.status(), status);
            let bytes = body::to_bytes(response.into_body(), 1024).await.unwrap();
            let payload: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(payload, json!({"status": "error", "message": message}));
        }
    }

    #[tokio::test]
    async fn switching_modes_validates_retained_schedule_preferences() {
        let dir = TestDir(tempfile::tempdir().unwrap().keep());
        let state = dir.state("profile").await;
        save_schedule(
            &state,
            &Schedule {
                client_settings: Some(json!({"themeKey": "dark"})),
                ..Schedule::default()
            },
        )
        .await
        .unwrap_or_else(|_| panic!("schedule should be saved"));
        let (status, _) = send(
            &app(state.clone()),
            "PUT",
            "/api/backup/schedule",
            Some(json!({
                "enabled": true, "mode": "full", "passphrase": "new passphrase"
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(!has_stored_passphrase(&state).await.unwrap_or(true));
        assert!(matches!(
            load_schedule(&state).await.mode,
            Mode::Lightweight
        ));
    }

    #[tokio::test]
    async fn cancelling_run_now_keeps_the_timer_and_other_requests_out() {
        let dir = TestDir(tempfile::tempdir().unwrap().keep());
        let state = dir.state("profile").await;
        save_schedule(
            &state,
            &Schedule {
                enabled: true,
                ..Schedule::default()
            },
        )
        .await
        .unwrap_or_else(|_| panic!("schedule should be saved"));
        let settings = state.backup_settings_lock.lock().await;
        let request = tokio::spawn(run_now(State(state.clone())));
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while state.backup_run_lock.try_lock().is_ok() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        request.abort();
        assert!(request.await.is_err());
        assert!(!run_due_backup(&state).await);
        assert!(matches!(
            run_now(State(state.clone())).await,
            Err(RouteError::Schedule(StatusCode::CONFLICT, _))
        ));
        drop(settings);
        let _running = state.backup_run_lock.lock().await;
        let schedule = load_schedule(&state).await;
        assert_eq!(schedule.last_status, Some(RunStatus::Failed));
        assert_eq!(schedule.last_error.as_deref(), Some(NO_PASSPHRASE));
    }

    #[test]
    fn archive_publication_preserves_an_existing_file_and_cleans_up() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("archive");
        write_backup_file(&file, b"first", false).unwrap();
        assert_eq!(
            write_backup_file(&file, b"second", false)
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::AlreadyExists
        );
        assert_eq!(std::fs::read(&file).unwrap(), b"first");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        write_backup_file(&file, b"updated", true).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), b"updated");
    }

    #[test]
    fn retention_keeps_the_just_written_archive_when_the_clock_goes_back() {
        let dir = tempfile::tempdir().unwrap();
        let old_clock = "Guvercin-auto-20210101-000000.guvercin-backup";
        let new_clock = "Guvercin-auto-20220101-000000.guvercin-backup";
        std::fs::write(dir.path().join(old_clock), b"just written").unwrap();
        std::fs::write(dir.path().join(new_clock), b"existing").unwrap();
        prune_scheduled_backups(dir.path(), 1, Some(old_clock)).unwrap();
        assert!(dir.path().join(old_clock).is_file());
        assert!(!dir.path().join(new_clock).exists());
    }

    #[cfg(unix)]
    #[test]
    fn pruning_ignores_scheduled_names_that_are_symlinks_or_directories() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("manual.backup");
        let link = dir
            .path()
            .join("Guvercin-auto-20200101-000000.guvercin-backup");
        let folder = dir
            .path()
            .join("Guvercin-auto-20200102-000000.guvercin-backup");
        let archive = dir
            .path()
            .join("Guvercin-auto-20200103-000000.guvercin-backup");
        std::fs::write(&target, b"manual").unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(&archive, b"automatic").unwrap();
        std::fs::write(
            dir.path()
                .join("Guvercin-auto-20200104-000000.guvercin-backup"),
            b"new",
        )
        .unwrap();
        prune_scheduled_backups(dir.path(), 1, None).unwrap();
        assert!(link.is_symlink());
        assert!(folder.is_dir());
        assert!(!archive.exists());
        assert_eq!(std::fs::read(target).unwrap(), b"manual");
        let alias = dir.path().join("archive directory");
        std::os::unix::fs::symlink(&folder, &alias).unwrap();
        assert!(prepare_backup_directory(&alias).is_err());
    }

    async fn insert_account(state: &AppState, id: i64, email: &str, token: &str) -> SqlitePool {
        sqlx::query(
            "INSERT INTO accounts (account_id, email_address, display_name, provider_type,
             imap_host, imap_port, ssl_mode, smtp_host, smtp_port, smtp_ssl_mode,
             auth_token, caldav_password, carddav_password)
             VALUES (?, ?, 'Alice', 'google', 'imap.example.test', 993, 'SSL',
                     'smtp.example.test', 587, 'STARTTLS', ?, 'source-caldav', 'source-carddav')",
        )
        .bind(id)
        .bind(email)
        .bind(token)
        .execute(&state.require_general_pool().await.unwrap())
        .await
        .unwrap();
        db::get_user_db_pool(state, id).await.unwrap()
    }

    #[tokio::test]
    async fn full_backup_accepts_empty_account_cache_and_inspection_rejects_orphans() {
        let dir = TestDir(std::env::temp_dir().join(format!(
            "guvercin-empty-backup-{:016x}",
            rand::random::<u64>()
        )));
        let state = dir.state("profile").await;
        let pool = insert_account(&state, 5, "alice@example.test", "secret").await;
        let app = app(state.clone());
        let (status, exported) = call(
            &app,
            "export",
            json!({
                "passphrase": "empty cache", "mode": "full"
            }),
            true,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(exported["summary"]["message_count"], 0);
        let request = json!({
            "passphrase": "empty cache", "backup_base64": exported["backup_base64"]
        });
        assert_eq!(
            call(&app, "inspect", request.clone(), true).await.0,
            StatusCode::OK
        );
        assert_eq!(call(&app, "restore", request, true).await.0, StatusCode::OK);

        let mut tx = pool.begin().await.unwrap();
        let mut remaining = backup::MAX_UNCOMPRESSED_BYTES;
        let mut cache = read_cache(&mut tx, &mut remaining)
            .await
            .unwrap_or_else(|_| panic!("empty cache must export"));
        assert!(validate_cache(&cache).is_ok());
        let members = cache.get_mut("contact_list_members").unwrap();
        members.push(json!({ "list_id": 99, "contact_id": 99 }));
        assert!(matches!(validate_cache(&cache), Err(BackupError::Manifest)));
    }

    #[tokio::test]
    async fn full_backup_restores_cache_and_preserves_local_rows_and_secrets() {
        let dir = TestDir(std::env::temp_dir().join(format!(
            "guvercin-full-backup-{:016x}",
            rand::random::<u64>()
        )));
        let source = dir.state("source").await;
        let source_pool = insert_account(&source, 5, "alice@example.test", "source-oauth").await;
        insert_account(&source, 6, "missing@example.test", "missing-oauth").await;
        insert_account(&source, 7, "provider@example.test", "other-oauth").await;
        sqlx::query("UPDATE accounts SET provider_type = 'microsoft' WHERE account_id = 5")
            .execute(&source.require_general_pool().await.unwrap())
            .await
            .unwrap();
        sqlx::raw_sql(
            r#"CREATE TABLE local_secrets (password TEXT, oauth_token TEXT, encryption_key TEXT);
               INSERT INTO local_secrets VALUES ('pool-password', 'pool-oauth', 'pool-encryption-key');
               INSERT INTO local_mail_cache (uid, folder, uid_validity, subject, plain_body, raw_rfc822)
                   VALUES ('1', 'INBOX', 7, 'Conflicting message', 'Source body', NULL),
                          ('2', 'INBOX', 7, 'Saved message', 'Saved body', X'0001FF');
               INSERT INTO calendars (calendar_id, name, is_default) VALUES (4, 'Work', 1), (5, 'Personal', 0);
               INSERT INTO events (event_id, calendar_id, uid, title, event_json, deleted)
                   VALUES (8, 4, 'event', 'Meeting', '{"title":"Meeting"}', 0),
                          (9, 5, 'deleted-event', 'Deleted event', NULL, 1);
               INSERT INTO calendar_occurrence_moves (event_id, occurrence_start, start_ms, end_ms)
                   VALUES (8, 100, 200, 300);
               INSERT INTO contacts (contact_id, uid, display_name, mail_address, avatar_data)
                   VALUES (10, 'contact', 'Alice', 'alice@example.test', X'BEEF');
               INSERT INTO contact_lists (list_id, name) VALUES (9, 'Friends');
               INSERT INTO contact_list_members (list_id, contact_id) VALUES (9, 10);
               INSERT INTO task_lists (list_id, name, is_default) VALUES (3, 'To do', 1);
               INSERT INTO tasks (list_id, uid, title, notes, completed) VALUES (3, 'task', 'Follow up', 'Notes', 1);"#,
        )
        .execute(&source_pool)
        .await
        .unwrap();
        let source_app = app(source);
        let (status, exported) = call(
            &source_app,
            "export",
            json!({"passphrase":"full phrase", "mode":"full", "client_settings":{"theme":"dark"}}),
            true,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{exported}");
        let mut bytes = STANDARD
            .decode(exported["backup_base64"].as_str().unwrap())
            .unwrap();
        let plain = backup::tests::manifest_json("full phrase", &bytes);
        for forbidden in [
            "full phrase",
            "source-oauth",
            "missing-oauth",
            "other-oauth",
            "source-caldav",
            "source-carddav",
            "pool-password",
            "pool-oauth",
            "pool-encryption-key",
            "local_secrets",
            "password",
            "oauth_token",
            "encryption_key",
        ] {
            assert!(
                !plain.contains(forbidden),
                "Found {forbidden} in the full backup"
            );
        }

        let target = dir.state("target").await;
        let target_pool = insert_account(&target, 31, "Alice@example.test", "target-oauth").await;
        sqlx::query("UPDATE accounts SET provider_type = 'microsoft' WHERE account_id = 31")
            .execute(&target.require_general_pool().await.unwrap())
            .await
            .unwrap();
        insert_account(&target, 32, "provider@example.test", "other-target-oauth").await;
        let general = target.require_general_pool().await.unwrap();
        sqlx::query("UPDATE accounts SET provider_type = 'imap' WHERE account_id = 32")
            .execute(&general)
            .await
            .unwrap();
        sqlx::raw_sql(
            r#"INSERT INTO local_mail_cache (uid, folder, uid_validity, plain_body) VALUES ('1', 'INBOX', 8, 'Local body');
               INSERT INTO calendars (calendar_id, name, is_default) VALUES (4, 'Unrelated', 0), (88, 'Work', 1);
               INSERT INTO events (event_id, calendar_id, uid, title) VALUES (8, 4, 'local', 'Local');
               INSERT INTO contacts (contact_id, uid, display_name) VALUES (10, 'local', 'Local');
               INSERT INTO contact_lists (list_id, name) VALUES (9, 'Local list');
               INSERT INTO task_lists (list_id, name, is_default) VALUES (3, 'Unrelated', 1);"#,
        )
        .execute(&target_pool)
        .await
        .unwrap();
        let destination = app(target);
        let request = json!({"passphrase":"full phrase","backup_base64":exported["backup_base64"]});
        let (status, summary) = call(&destination, "inspect", request.clone(), true).await;
        assert_eq!(status, StatusCode::OK, "{summary}");
        assert_eq!(summary, exported["summary"]);
        for (key, expected) in [
            ("version", 2),
            ("account_count", 3),
            ("message_count", 2),
            ("calendar_count", 1),
            ("contact_count", 1),
            ("task_count", 1),
        ] {
            assert_eq!(summary[key], expected);
        }
        assert_eq!(summary["mode"], "full");
        assert_eq!(summary["uncompressed_bytes"], plain.len());
        assert!(summary["payload_bytes"].as_u64() < summary["uncompressed_bytes"].as_u64());

        let truncated = STANDARD.encode(&bytes[..bytes.len() - 1]);
        let last = bytes.last_mut().unwrap();
        *last ^= 1;
        for bad in [
            json!({"passphrase":"wrong","backup_base64":request["backup_base64"]}),
            json!({"passphrase":"full phrase","backup_base64":truncated}),
            json!({"passphrase":"full phrase","backup_base64":STANDARD.encode(&bytes)}),
        ] {
            assert_eq!(
                call(&destination, "restore", bad, true).await.0,
                StatusCode::BAD_REQUEST
            );
        }
        let messages: i64 = sqlx::query_scalar("SELECT count(*) FROM local_mail_cache")
            .fetch_one(&target_pool)
            .await
            .unwrap();
        assert_eq!(messages, 1);

        for _ in 0..2 {
            let (status, restored) = call(&destination, "restore", request.clone(), true).await;
            assert_eq!(status, StatusCode::OK, "{restored}");
            assert_eq!(restored["summary"], summary);
            assert_eq!(
                restored["restored_accounts"],
                json!([{"account_id":31,"email":"Alice@example.test"}])
            );
            assert_eq!(
                restored["missing_accounts"],
                json!(["missing@example.test"])
            );
            assert_eq!(
                restored["incompatible_accounts"],
                json!(["provider@example.test"])
            );
        }

        let mail: Vec<(String, i64, String, Option<Vec<u8>>)> = sqlx::query_as(
            "SELECT uid, uid_validity, plain_body, raw_rfc822 FROM local_mail_cache ORDER BY uid",
        )
        .fetch_all(&target_pool)
        .await
        .unwrap();
        assert_eq!(
            mail,
            [
                ("1".into(), 8, "Local body".into(), None),
                ("2".into(), 7, "Saved body".into(), Some(vec![0, 1, 255])),
            ]
        );
        let events: Vec<(i64, String, i64)> = sqlx::query_as(
            "SELECT calendar_id, title, calendar_occurrence_moves.start_ms
             FROM events JOIN calendar_occurrence_moves USING(event_id)",
        )
        .fetch_all(&target_pool)
        .await
        .unwrap();
        assert_eq!(events, [(88, "Meeting".into(), 200)]);
        let contacts: Vec<(String, Vec<u8>, String)> = sqlx::query_as(
            "SELECT display_name, avatar_data, contact_lists.name FROM contacts
             JOIN contact_list_members USING(contact_id) JOIN contact_lists USING(list_id)",
        )
        .fetch_all(&target_pool)
        .await
        .unwrap();
        assert_eq!(
            contacts,
            [("Alice".into(), vec![0xbe, 0xef], "Friends".into())]
        );
        let tasks: Vec<(String, i64, String, bool)> = sqlx::query_as(
            "SELECT task_lists.name, task_lists.is_default, tasks.notes, tasks.completed
             FROM tasks JOIN task_lists USING(list_id)",
        )
        .fetch_all(&target_pool)
        .await
        .unwrap();
        assert_eq!(tasks, [("To do".into(), 0, "Notes".into(), true)]);
        let token: String =
            sqlx::query_scalar("SELECT auth_token FROM accounts WHERE account_id = 31")
                .fetch_one(&general)
                .await
                .unwrap();
        assert_eq!(token, "target-oauth");
    }

    #[tokio::test]
    async fn export_inspect_and_merge_restore_across_account_ids_without_credentials() {
        let dir = TestDir(
            std::env::temp_dir().join(format!("guvercin-backup-{:016x}", rand::random::<u64>())),
        );
        let source = dir.state("source").await;
        let source_pool = insert_account(&source, 5, "alice@example.test", "source-oauth").await;
        insert_account(&source, 6, "missing@example.test", "missing-oauth").await;
        sqlx::query(
            "UPDATE accounts SET provider_type = 'microsoft', imap_host = 'outlook.office365.com',
             smtp_host = 'smtp.office365.com' WHERE account_id = 6",
        )
        .execute(&source.require_general_pool().await.unwrap())
        .await
        .unwrap();
        sqlx::raw_sql(
            r#"INSERT INTO mail_rules (name, expression, actions_json) VALUES ('Unread', 'is:unread', '[{"type":"star"}]');
             INSERT INTO saved_searches (name, query_json) VALUES ('Work', '{"keywords":"work","accessToken":"search-secret"}');
             INSERT INTO snippets (id, kind, name, plain, shortcut) VALUES (45, 'signature', 'Work', 'Alice', '/work');
             INSERT INTO snippets (kind, name) VALUES ('template', 'Omitted template');
             INSERT INTO identities (address, display_name, signature_id, is_default)
             VALUES ('alice@example.test', 'Alice', 45, 1);"#,
        )
        .execute(&source_pool)
        .await
        .unwrap();
        let client_settings = json!({"theme":"dark"});
        let export_request = json!({"passphrase":"test phrase","client_settings":client_settings});
        let source_app = app(source);
        assert_eq!(
            call(&source_app, "export", export_request.clone(), false)
                .await
                .0,
            StatusCode::UNAUTHORIZED
        );
        let (status, exported) = call(&source_app, "export", export_request, true).await;
        assert_eq!(status, StatusCode::OK, "{exported}");
        assert!(exported["filename"]
            .as_str()
            .unwrap()
            .ends_with(".guvercin-backup"));
        let payload = STANDARD
            .decode(exported["backup_base64"].as_str().unwrap())
            .unwrap();
        let plaintext = backup::tests::manifest_json("test phrase", &payload);
        for forbidden in [
            "source-oauth",
            "missing-oauth",
            "auth_token",
            "source-caldav",
            "source-carddav",
            "password",
            "accessToken",
            "search-secret",
            "Omitted template",
            "test phrase",
        ] {
            assert!(
                !plaintext.contains(forbidden),
                "Found {forbidden} in the manifest"
            );
        }
        let manifest: Value = serde_json::from_str(&plaintext).unwrap();
        assert_eq!(
            manifest["accounts"][0]["config"],
            json!({
                "email": "alice@example.test", "provider": "google", "display_name": "Alice",
                "imap_host": "imap.example.test", "imap_port": 993, "imap_security": "SSL",
                "smtp_host": "smtp.example.test", "smtp_port": 587, "smtp_security": "STARTTLS"
            })
        );

        assert_eq!(
            manifest["accounts"][1]["config"],
            json!({
                "email": "missing@example.test", "provider": "microsoft", "display_name": "Alice",
                "imap_host": "outlook.office365.com", "imap_port": 993, "imap_security": "SSL",
                "smtp_host": "smtp.office365.com", "smtp_port": 587, "smtp_security": "STARTTLS"
            })
        );

        let target = dir.state("target").await;
        let target_pool = insert_account(&target, 31, "alice@example.test", "target-oauth").await;
        let general = target.require_general_pool().await.unwrap();
        sqlx::raw_sql(
            r#"INSERT INTO identities (address, display_name, is_default)
             VALUES ('local@example.test', 'Local', 1);
             INSERT INTO snippets (id, kind, name, shortcut) VALUES (45, 'template', 'Local', '/work');
             INSERT INTO mail_rules (name, expression, actions_json, position)
             VALUES ('Local', 'is:read', '[{"type":"star"}]', 9);"#,
        )
        .execute(&target_pool)
        .await
        .unwrap();
        let destination = app(target);
        let request = json!({"passphrase":"test phrase","backup_base64":exported["backup_base64"]});
        let (status, summary) = call(&destination, "inspect", request.clone(), true).await;
        assert_eq!(status, StatusCode::OK, "{summary}");
        assert_eq!(summary, exported["summary"]);
        assert_eq!(summary["account_count"], 2);
        assert_eq!(summary["rules_count"], 1);
        let searches: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM saved_searches")
            .fetch_one(&target_pool)
            .await
            .unwrap();
        assert_eq!(searches, 0);

        let mut wrong = request.clone();
        wrong["passphrase"] = json!("wrong");
        let (status, error) = call(&destination, "restore", wrong, true).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(error["message"].as_str().unwrap().contains("authenticate"));

        for _ in 0..2 {
            let (status, result) = call(&destination, "restore", request.clone(), true).await;
            assert_eq!(status, StatusCode::OK, "{result}");
            assert_eq!(result["client_settings"], client_settings);
            assert_eq!(
                result["restored_accounts"],
                json!([{"account_id":31,"email":"alice@example.test"}])
            );
            assert_eq!(result["missing_accounts"], json!(["missing@example.test"]));
        }
        let rules: Vec<String> =
            sqlx::query_scalar("SELECT name FROM mail_rules ORDER BY position")
                .fetch_all(&target_pool)
                .await
                .unwrap();
        assert_eq!(rules, ["Local", "Unread"]);
        let searches: Vec<String> = sqlx::query_scalar("SELECT query_json FROM saved_searches")
            .fetch_all(&target_pool)
            .await
            .unwrap();
        assert_eq!(searches, [r#"{"keywords":"work"}"#]);
        let identities: Vec<(String, bool, Option<String>)> = sqlx::query_as(
            "SELECT i.display_name, i.is_default, s.plain FROM identities i
             LEFT JOIN snippets s ON s.id = i.signature_id ORDER BY i.id",
        )
        .fetch_all(&target_pool)
        .await
        .unwrap();
        assert_eq!(
            identities,
            [
                ("Local".into(), true, None),
                ("Alice".into(), false, Some("Alice".into())),
            ]
        );
        let secrets: (i64, String, String, String) = sqlx::query_as(
            "SELECT account_id, auth_token, caldav_password, carddav_password FROM accounts",
        )
        .fetch_one(&general)
        .await
        .unwrap();
        assert_eq!(
            secrets,
            (
                31,
                "target-oauth".into(),
                "source-caldav".into(),
                "source-carddav".into()
            )
        );
    }
}
