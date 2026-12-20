//! Authenticated local API for encrypted profile backups.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use axum::{
    extract::{DefaultBodyLimit, State},
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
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
        self, Account, AccountConfig, BackupError, Cache, Identity, Manifest, Mode, Rule,
        SavedSearch, Signature, Summary,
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
    passphrase: String,
    client_settings: Option<Value>,
    #[serde(default)]
    mode: Mode,
}

#[derive(Deserialize)]
struct ImportRequest {
    passphrase: String,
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
            Self::App(error) => return error.into_response(),
            Self::Backup(error @ BackupError::Encryption) => {
                (StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
            }
            Self::Backup(error @ BackupError::TooLarge) => {
                (StatusCode::PAYLOAD_TOO_LARGE, error.to_string())
            }
            Self::Backup(error) => (StatusCode::BAD_REQUEST, error.to_string()),
            Self::Worker => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "The backup operation failed.".into(),
            ),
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
    let passphrase = Zeroizing::new(request.passphrase);
    backup::validate_passphrase(&passphrase)?;
    backup::validate_mode_settings(request.client_settings.as_ref(), request.mode)?;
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
        let pool = db::get_user_db_pool(&state, account_id).await?;
        accounts.push(read_account(&pool, config, request.mode, &mut remaining).await?);
    }

    let now = chrono::Utc::now();
    let manifest = Manifest {
        version: request.mode.version(),
        created_at: now.to_rfc3339(),
        accounts,
        client_settings: request.client_settings,
    };
    let (backup_base64, summary) = tokio::task::spawn_blocking(move || {
        backup::encrypt(&passphrase, &manifest)
            .map(|(bytes, summary)| (STANDARD.encode(bytes), summary))
    })
    .await
    .map_err(|_| RouteError::Worker)??;
    Ok(Json(ExportResponse {
        filename: format!("Guvercin-{}.guvercin-backup", now.format("%Y%m%d-%H%M%S")),
        backup_base64,
        summary,
    }))
}

async fn open_backup(request: ImportRequest) -> Result<(Manifest, Summary), RouteError> {
    let passphrase = Zeroizing::new(request.passphrase);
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
            staged.push(tx);
            restored_accounts.push(MatchedAccount { account_id, email });
        }
    }
    for tx in staged {
        tx.commit().await?;
    }
    let mut missing_accounts: Vec<_> = accounts.into_keys().map(str::to_owned).collect();
    missing_accounts.sort_unstable();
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
    let rows: Vec<(String, bool, String, String, bool)> = sqlx::query_as(
        "SELECT name, enabled, expression, actions_json, stop_processing
         FROM mail_rules ORDER BY position, id",
    )
    .fetch_all(&mut *tx)
    .await?;
    let rules = rows
        .into_iter()
        .map(|(name, enabled, expression, actions, stop_processing)| {
            Ok(Rule {
                name,
                enabled,
                expression,
                actions: serde_json::from_str(&actions).map_err(|_| BackupError::Manifest)?,
                stop_processing,
            })
        })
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
    tx.commit().await?;
    Ok(Account {
        config,
        rules,
        saved_searches,
        identities,
        signatures,
        cache,
    })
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
    for rule in &account.rules {
        let actions = serde_json::to_string(&rule.actions).map_err(|_| BackupError::Manifest)?;
        sqlx::query(
            "INSERT INTO mail_rules (name, enabled, expression, actions_json, stop_processing, position)
             SELECT ?1, ?2, ?3, ?4, ?5, (SELECT COALESCE(MAX(position), -1) + 1 FROM mail_rules)
             WHERE NOT EXISTS (
                SELECT 1 FROM mail_rules WHERE name = ?1 AND enabled = ?2 AND expression = ?3
                  AND json(actions_json) = json(?4) AND stop_processing = ?5
             )",
        )
        .bind(&rule.name)
        .bind(rule.enabled)
        .bind(&rule.expression)
        .bind(actions)
        .bind(rule.stop_processing)
        .execute(&mut **tx)
        .await?;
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
