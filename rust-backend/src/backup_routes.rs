//! Authenticated local API for lightweight profile backups.

use std::{collections::HashMap, sync::Arc};

use axum::{
    extract::{DefaultBodyLimit, State},
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{Sqlite, SqlitePool, Transaction};
use zeroize::Zeroizing;

use crate::{
    backup::{
        self, Account, AccountConfig, BackupError, Identity, Manifest, Rule, SavedSearch,
        Signature, Summary,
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
    backup::validate_settings(request.client_settings.as_ref())?;
    let general = state.require_general_pool().await?;
    let rows = sqlx::query_as(
        "SELECT account_id, email_address AS email FROM accounts
         WHERE email_address IS NOT NULL ORDER BY account_id",
    )
    .fetch_all(&general)
    .await?;

    let mut accounts = Vec::new();
    for MatchedAccount { account_id, .. } in rows {
        // Explicit projection keeps account secrets out of the backup process.
        let config = sqlx::query_as(
            "SELECT email_address AS email, provider_type AS provider, display_name,
                    imap_host, imap_port, ssl_mode AS imap_security,
                    smtp_host, smtp_port, smtp_ssl_mode AS smtp_security
             FROM accounts WHERE account_id = ?",
        )
        .bind(account_id)
        .fetch_one(&general)
        .await?;
        let pool = db::get_user_db_pool(&state, account_id).await?;
        accounts.push(read_account(&pool, config).await?);
    }

    let now = chrono::Utc::now();
    let manifest = Manifest {
        version: backup::VERSION,
        created_at: now.to_rfc3339(),
        accounts,
        client_settings: request.client_settings,
    };
    let summary = manifest.summary();
    let backup_base64 = tokio::task::spawn_blocking(move || {
        backup::encrypt(&passphrase, &manifest).map(|bytes| STANDARD.encode(bytes))
    })
    .await
    .map_err(|_| RouteError::Worker)??;
    Ok(Json(ExportResponse {
        filename: format!("Guvercin-{}.guvercin-backup", now.format("%Y%m%d-%H%M%S")),
        backup_base64,
        summary,
    }))
}

async fn open_backup(request: ImportRequest) -> Result<Manifest, RouteError> {
    let passphrase = Zeroizing::new(request.passphrase);
    tokio::task::spawn_blocking(move || {
        let bytes = STANDARD
            .decode(request.backup_base64)
            .map_err(|_| AppError::BadRequest("Invalid backup base64.".into()))?;
        Ok(backup::decrypt(&passphrase, &bytes)?)
    })
    .await
    .map_err(|_| RouteError::Worker)?
}

async fn inspect(Json(request): Json<ImportRequest>) -> Result<Json<Summary>, RouteError> {
    Ok(Json(open_backup(request).await?.summary()))
}

async fn restore(
    State(state): State<Arc<AppState>>,
    Json(request): Json<ImportRequest>,
) -> Result<Json<RestoreResponse>, RouteError> {
    let manifest = open_backup(request).await?;
    let mut accounts = HashMap::new();
    for account in &manifest.accounts {
        if accounts
            .insert(account.config.email.as_str(), account)
            .is_some()
        {
            return Err(BackupError::Manifest.into());
        }
    }
    let rows: Vec<MatchedAccount> = sqlx::query_as(
        "SELECT account_id, email_address AS email FROM accounts
         WHERE email_address IS NOT NULL ORDER BY account_id",
    )
    .fetch_all(&state.require_general_pool().await?)
    .await?;

    // Stage changes before committing. Each account lives in a separate database,
    // so commits are atomic per account. Retrying the merge is safe.
    let mut staged = Vec::new();
    let mut restored_accounts = Vec::new();
    for row in rows {
        if let Some(account) = accounts.remove(row.email.as_str()) {
            let pool = db::get_user_db_pool(&state, row.account_id).await?;
            let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
            merge_account(&mut tx, account).await?;
            staged.push(tx);
            restored_accounts.push(row);
        }
    }
    for tx in staged {
        tx.commit().await?;
    }
    let mut missing_accounts: Vec<_> = accounts.into_keys().map(str::to_owned).collect();
    missing_accounts.sort_unstable();
    Ok(Json(RestoreResponse {
        summary: manifest.summary(),
        restored_accounts,
        missing_accounts,
        // Client preferences live in the frontend. The caller applies the snapshot.
        client_settings: manifest.client_settings,
    }))
}

async fn read_account(pool: &SqlitePool, config: AccountConfig) -> Result<Account, RouteError> {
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
    tx.commit().await?;
    Ok(Account {
        config,
        rules,
        saved_searches,
        identities,
        signatures,
    })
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
    async fn export_inspect_and_merge_restore_across_account_ids_without_credentials() {
        let dir = TestDir(
            std::env::temp_dir().join(format!("guvercin-backup-{:016x}", rand::random::<u64>())),
        );
        let source = dir.state("source").await;
        let source_pool = insert_account(&source, 5, "alice@example.test", "source-oauth").await;
        insert_account(&source, 6, "missing@example.test", "missing-oauth").await;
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
