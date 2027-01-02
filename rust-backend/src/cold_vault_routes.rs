//! Read-only archive planning and access to standalone guvercin cold vaults.

#[path = "cold_vault_store.rs"]
mod cold_vault_store;
use cold_vault_store::ColdVaultStore;

use std::{
    path::{Component, Path as FilePath, PathBuf},
    sync::Arc,
};

use axum::{
    extract::{DefaultBodyLimit, Path, State},
    http::{header, HeaderValue},
    response::Response,
    routing::post,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use zeroize::Zeroizing;

use crate::{
    cold_vault::{self, VaultIntegrityReport, VaultSearchHit, VaultSearchQuery},
    db,
    error::AppError,
    mail_models::mailbox_identity,
    mail_routes::MailAppState,
    offline_routes::VISIBLE_CACHED_MAIL,
};

const MAX_REQUEST_BYTES: usize = 16 * 1024;
// Format 1 caps each original at 64 MiB.
const MAX_ORIGINAL_BYTES: i64 = 64 * 1024 * 1024;

pub fn routes() -> Router<Arc<MailAppState>> {
    Router::new()
        .route("/api/cold-vault/{account_id}/plan", post(plan))
        .route("/api/cold-vault/{account_id}/search", post(search))
        .route("/api/cold-vault/{account_id}/verify", post(verify))
        .route("/api/cold-vault/verify-store", post(verify_store))
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES))
        .route(
            "/api/cold-vault/archive-preview",
            post(archive_preview).layer(DefaultBodyLimit::max(2 * 1024 * 1024)),
        )
        .layer(axum::middleware::map_response(no_store))
}

async fn no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PlanRequest {
    folder: Option<String>,
    /// Exclusive upper bound on the cached message date.
    before_ms: Option<i64>,
}

#[derive(Serialize, sqlx::FromRow)]
struct Candidate {
    folder: String,
    uid: String,
    uid_validity: Option<i64>,
    date_ms: i64,
    raw_bytes: i64,
}

#[derive(Serialize)]
struct ArchivePlan {
    candidate_count: i64,
    raw_bytes: i64,
    skipped_count: i64,
    /// Oldest 50 locations. Totals cover the entire selection before deduplication.
    candidates: Vec<Candidate>,
}

async fn plan(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(request): Json<PlanRequest>,
) -> Result<Json<ArchivePlan>, AppError> {
    let pool = db::get_existing_user_db_pool(&state._db, account_id).await?;
    let folder = request.folder.as_deref().map(mailbox_identity);
    // Use the same snapshot for counts and preview. Only measure the stored
    // originals here. Full MIME and date validation happens at archive time.
    let mut snapshot = pool.begin().await?;
    let selection = format!(
        "WITH selected AS (
            SELECT id, folder, uid, uid_validity, date_ms, length(raw_rfc822) AS raw_bytes,
                   (date_ms != 0 AND folder != '' AND uid != ''
                    AND COALESCE(uid_validity, 0) >= 0
                    AND length(raw_rfc822) BETWEEN 1 AND ?1) AS eligible
            FROM local_mail_cache
            WHERE (?2 IS NULL OR folder = ?2) AND (?3 IS NULL OR date_ms < ?3)
              AND {VISIBLE_CACHED_MAIL}
        )"
    );
    let (candidate_count, raw_bytes, skipped_count) =
        sqlx::query_as::<_, (i64, i64, i64)>(&format!(
            "{selection}
             SELECT COUNT(*) FILTER (WHERE eligible),
                    COALESCE(SUM(raw_bytes) FILTER (WHERE eligible), 0),
                    COUNT(*) FILTER (WHERE eligible IS NOT TRUE)
             FROM selected"
        ))
        .bind(MAX_ORIGINAL_BYTES)
        .bind(folder)
        .bind(request.before_ms)
        .fetch_one(&mut *snapshot)
        .await?;
    let candidates = sqlx::query_as(&format!(
        "{selection}
         SELECT folder, uid, uid_validity, date_ms, raw_bytes FROM selected
         WHERE eligible ORDER BY date_ms, id LIMIT 50"
    ))
    .bind(MAX_ORIGINAL_BYTES)
    .bind(folder)
    .bind(request.before_ms)
    .fetch_all(&mut *snapshot)
    .await?;
    snapshot.commit().await?;
    Ok(Json(ArchivePlan {
        candidate_count,
        raw_bytes,
        skipped_count,
        candidates,
    }))
}

#[derive(Deserialize)]
struct VaultRequest {
    #[serde(alias = "vault_path")]
    path: PathBuf,
    passphrase: Zeroizing<String>,
}

#[derive(Deserialize)]
struct SearchRequest {
    #[serde(flatten)]
    vault: VaultRequest,
    #[serde(default)]
    query: VaultSearchQuery,
}

async fn validate_vault_path(path: &FilePath) -> Result<(), AppError> {
    let invalid = || AppError::BadRequest("Invalid .guvercin-vault file path.".into());
    if !path.is_absolute()
        || !path
            .as_os_str()
            .as_encoded_bytes()
            .ends_with(b".guvercin-vault")
        || path.extension().and_then(|ext| ext.to_str()) != Some("guvercin-vault")
        || path.components().any(|part| part == Component::ParentDir)
    {
        return Err(invalid());
    }

    // Check from the root down. Canonicalizing first would hide symlinked parents.
    let mut current = PathBuf::new();
    let mut parts = path.components().peekable();
    while let Some(part) = parts.next() {
        current.push(part);
        #[cfg(windows)]
        match part {
            Component::Prefix(prefix) if !matches!(prefix.kind(), std::path::Prefix::Disk(_)) => {
                return Err(invalid());
            }
            Component::Normal(name)
                if name.to_string_lossy().contains(':')
                    || name.to_string_lossy().ends_with(['.', ' ']) =>
            {
                return Err(invalid());
            }
            _ => {}
        }
        if !matches!(part, Component::Normal(_)) {
            continue;
        }
        let metadata = tokio::fs::symlink_metadata(&current)
            .await
            .map_err(|_| invalid())?;
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            // Reject junctions and other reparse points too.
            if metadata.file_attributes() & 0x400 != 0 {
                return Err(invalid());
            }
        }
        let expected_type = if parts.peek().is_some() {
            metadata.is_dir()
        } else {
            metadata.is_file()
        };
        if metadata.is_symlink() || !expected_type {
            return Err(invalid());
        }
    }
    Ok(())
}

async fn open_reader(
    state: &MailAppState,
    account_id: i64,
    request: VaultRequest,
) -> Result<SqlitePool, AppError> {
    // Standalone vaults have their own keys. Check the account without
    // initializing or migrating its mail cache.
    let general = state._db.require_general_pool().await?;
    let exists: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM accounts WHERE account_id = ?)")
            .bind(account_id)
            .fetch_one(&general)
            .await?;
    if !exists {
        return Err(AppError::BadRequest(crate::i18n::tr("Account not found")));
    }
    validate_vault_path(&request.path).await?;
    cold_vault::open_vault(&request.path, &request.passphrase)
        .await
        .map_err(|_| {
            AppError::BadRequest("Could not open the vault. Check the file and passphrase.".into())
        })
}

async fn search(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(request): Json<SearchRequest>,
) -> Result<Json<Vec<VaultSearchHit>>, AppError> {
    let pool = open_reader(&state, account_id, request.vault).await?;
    let result = cold_vault::search_vault(&pool, &request.query).await;
    pool.close().await;
    result
        .map(Json)
        .map_err(|_| AppError::BadRequest("Could not search the vault.".into()))
}

async fn verify(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(request): Json<VaultRequest>,
) -> Result<Json<VaultIntegrityReport>, AppError> {
    let pool = open_reader(&state, account_id, request).await?;
    let result = cold_vault::verify_vault_integrity(&pool).await;
    pool.close().await;
    result
        .map(Json)
        .map_err(|_| AppError::BadRequest("Could not verify the vault.".into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{cold_vault::VaultMessageRecord, imap_session::ImapState};
    use axum::{
        body::{to_bytes, Body},
        http::{Request, StatusCode},
    };
    use serde_json::{json, Value};
    use std::fs;
    use tower::ServiceExt;

    fn temp_root(dir: &tempfile::TempDir) -> PathBuf {
        // macOS may put temporary directories under a symlink such as /var.
        #[cfg(unix)]
        let root = dir.path().canonicalize().unwrap();
        #[cfg(not(unix))]
        let root = dir.path().to_owned();
        root
    }

    async fn app(root: &FilePath) -> anyhow::Result<(Router, Arc<db::AppState>)> {
        fs::write(
            root.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )?;
        let db = Arc::new(db::AppState::initialize(Some(root.to_owned())).await?);
        let general = db.require_general_pool().await?;
        sqlx::query("INSERT INTO accounts (account_id) VALUES (1)")
            .execute(&general)
            .await?;
        let state = Arc::new(MailAppState {
            _db: db.clone(),
            imap: Arc::new(ImapState::new()),
            sync_locks: Default::default(),
        });
        Ok((routes().with_state(state), db))
    }

    async fn call(app: &Router, route: &str, body: Value) -> Response {
        let request = Request::post(format!("/api/cold-vault/{route}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        response
    }

    async fn json_body(response: Response, status: StatusCode) -> Value {
        assert_eq!(response.status(), status);
        let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn plan_measures_visible_originals_without_changing_the_cache() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let (router, db) = app(dir.path()).await?;
        let pool = db::get_existing_user_db_pool(&db, 1).await?;
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, folder, date_ms, raw_rfc822) VALUES
             ('1', 'INBOX', 10, X'010203'), ('2', 'INBOX', 20, X'04'),
             ('3', 'INBOX', 10, NULL), ('4', 'INBOX', 10, X''),
             ('5', 'INBOX', 10, X'05'), ('6', 'Other', 10, X'06'),
             ('7', 'INBOX', 0, X'07')",
        )
        .execute(&pool)
        .await?;
        sqlx::query(
            "INSERT INTO offline_sync_queue (action_type, target_uid, target_folder)
             VALUES ('delete', '5', 'INBOX')",
        )
        .execute(&pool)
        .await?;

        let request = json!({"folder": "inbox", "before_ms": 20});
        let plan = json_body(call(&router, "1/plan", request).await, StatusCode::OK).await;
        assert_eq!(plan["candidate_count"], 1);
        assert_eq!(plan["raw_bytes"], 3);
        assert_eq!(plan["skipped_count"], 3);
        assert_eq!(
            plan["candidates"],
            json!([{
                "folder": "INBOX", "uid": "1", "uid_validity": null, "date_ms": 10, "raw_bytes": 3
            }])
        );
        let counts: (i64, i64, i64) = sqlx::query_as(
            "SELECT COUNT(*), SUM(length(raw_rfc822)), (SELECT COUNT(*) FROM offline_sync_queue)
             FROM local_mail_cache",
        )
        .fetch_one(&pool)
        .await?;
        assert_eq!(counts, (7, 7, 1));
        Ok(())
    }

    #[tokio::test]
    async fn search_and_verify_read_a_sealed_vault() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let root = temp_root(&dir);
        let (router, _) = app(&root).await?;
        let path = root.join("mail.guvercin-vault");
        let passphrase = "test vault passphrase";
        let message = VaultMessageRecord {
            folder: "INBOX".into(),
            generation: 7,
            uid: "1".into(),
            raw_rfc822: b"Date: Thu, 01 Jan 1970 00:00:01 +0000\r\nSubject: Travel\r\n\r\nticket"
                .to_vec(),
        };
        cold_vault::create_vault(&path, passphrase, [message]).await?;
        let credentials = json!({"path": path, "passphrase": passphrase});
        let mut request = credentials.clone();
        request["query"] = json!({"keywords": "ticket"});
        let hits = json_body(
            call(&router, "1/search", request.clone()).await,
            StatusCode::OK,
        )
        .await;
        assert_eq!(hits[0]["subject"], "Travel");
        assert!(!hits.to_string().contains("ticket"));
        request["query"] = json!({"keywords": "absent"});
        let hits = json_body(call(&router, "1/search", request).await, StatusCode::OK).await;
        assert_eq!(hits, json!([]));
        let report = json_body(call(&router, "1/verify", credentials).await, StatusCode::OK).await;
        assert_eq!(
            report,
            json!({"intact": 1, "corrupted": 0, "inventory_matches": true})
        );

        let wrong = json!({"path": path, "passphrase": "wrong vault passphrase"});
        let error = json_body(
            call(&router, "1/verify", wrong).await,
            StatusCode::BAD_REQUEST,
        )
        .await;
        assert_eq!(error["status"], "error");
        assert!(!error.to_string().contains("wrong vault passphrase"));
        assert!(!error.to_string().contains("mail.guvercin-vault"));
        Ok(())
    }

    #[tokio::test]
    async fn rejects_traversal_wrong_extensions_and_non_files() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let root = temp_root(&dir);
        let file = root.join("mail.guvercin-vault");
        let directory = root.join("dir.guvercin-vault");
        fs::create_dir(&directory)?;
        fs::write(&file, [])?;
        fs::write(root.join("mail.guvercin-vault.db"), [])?;
        validate_vault_path(&file).await?;
        for path in [
            PathBuf::from("mail.guvercin-vault"),
            file.join("."),
            directory.join("../mail.guvercin-vault"),
            directory,
            root.join("mail.guvercin-vault.db"),
            root.join("missing.guvercin-vault"),
        ] {
            assert!(validate_vault_path(&path).await.is_err(), "{path:?}");
        }
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn rejects_symlinked_files_and_parents() -> anyhow::Result<()> {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir()?;
        let root = temp_root(&dir);
        let file = root.join("mail.guvercin-vault");
        fs::write(&file, [])?;
        let link = root.join("link.guvercin-vault");
        symlink(&file, &link)?;
        symlink(&root, root.join("parent"))?;
        assert!(validate_vault_path(&link).await.is_err());
        assert!(
            validate_vault_path(&root.join("parent/mail.guvercin-vault"))
                .await
                .is_err()
        );
        Ok(())
    }

    #[tokio::test]
    async fn all_routes_limit_bodies_and_reject_unknown_accounts() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let (router, _) = app(dir.path()).await?;
        for action in ["plan", "search", "verify"] {
            let oversized = json!({"path": "x".repeat(MAX_REQUEST_BYTES)});
            let response = call(&router, &format!("1/{action}"), oversized).await;
            assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);

            let body = if action == "plan" {
                json!({})
            } else {
                json!({"path": "mail.guvercin-vault", "passphrase": "test vault passphrase"})
            };
            let response = call(&router, &format!("99/{action}"), body).await;
            let error = json_body(response, StatusCode::BAD_REQUEST).await;
            assert_eq!(error["status"], "error");
        }
        assert!(!dir.path().join("99.db").exists());
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PreviewRecord {
    folder: String,
    generation: i64,
    uid: String,
    raw_rfc822: Vec<u8>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PreviewRequest {
    source_id: String,
    records: Vec<PreviewRecord>,
}

#[derive(Serialize)]
struct ArchivePreview {
    message_count: i64,
    raw_bytes: i64,
    integrity: VaultIntegrityReport,
}

// Exercise the real archive constraints without retaining originals or issuing
// a persistent archive ID.
fn preview(request: PreviewRequest) -> anyhow::Result<ArchivePreview> {
    anyhow::ensure!(!request.source_id.trim().is_empty(), "Missing source");
    let records: Vec<_> = request
        .records
        .into_iter()
        .map(|r| cold_vault::VaultMessageRecord {
            folder: r.folder,
            generation: r.generation,
            uid: r.uid,
            raw_rfc822: r.raw_rfc822,
        })
        .collect();
    let mut store = ColdVaultStore::migrate(rusqlite::Connection::open_in_memory()?)?;
    let id = store.archive(
        &request.source_id,
        chrono::Utc::now().timestamp_millis(),
        &records,
    )?;
    let archive = store
        .list()?
        .pop()
        .ok_or_else(|| anyhow::anyhow!("Missing preview"))?;
    Ok(ArchivePreview {
        message_count: archive.message_count,
        raw_bytes: archive.raw_bytes,
        integrity: store.verify(id)?,
    })
}

async fn archive_preview(
    Json(request): Json<PreviewRequest>,
) -> Result<Json<ArchivePreview>, AppError> {
    tokio::task::spawn_blocking(move || preview(request))
        .await
        .map_err(|_| AppError::BadRequest("Archive preview unavailable.".into()))?
        .map(Json)
        .map_err(|_| AppError::BadRequest("Invalid archive source or messages.".into()))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct VerifyStoreRequest {
    path: PathBuf,
    passphrase: Zeroizing<String>,
    archive_id: i64,
}

fn verify_catalog(request: VerifyStoreRequest) -> anyhow::Result<VaultIntegrityReport> {
    let key = request.passphrase;
    anyhow::ensure!(
        request.archive_id > 0 && key.len() <= 1024 && key.chars().count() >= 12,
        "Invalid catalog request"
    );
    let db = rusqlite::Connection::open_with_flags(
        request.path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?;
    // SAFETY: this dedicated connection is exclusively owned here. SQLCipher
    // copies the bounded key bytes before returning.
    let rc =
        unsafe { libsqlite3_sys::sqlite3_key(db.handle(), key.as_ptr().cast(), key.len() as i32) };
    anyhow::ensure!(rc == libsqlite3_sys::SQLITE_OK, "Could not key catalog");
    db.execute_batch(
        "PRAGMA cipher_compatibility=4; PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;",
    )?;
    // On a read-only connection migrate can only succeed for an existing schema.
    ColdVaultStore::migrate(db)?.verify(request.archive_id)
}

async fn verify_store(
    Json(request): Json<VerifyStoreRequest>,
) -> Result<Json<VaultIntegrityReport>, AppError> {
    validate_vault_path(&request.path).await?;
    tokio::task::spawn_blocking(move || verify_catalog(request))
        .await
        .map_err(|_| AppError::BadRequest("Catalog verification unavailable.".into()))?
        .map(Json)
        .map_err(|_| AppError::BadRequest("Could not verify the catalog archive.".into()))
}

#[cfg(test)]
mod catalog_tests {
    use super::*;

    #[test]
    fn preview_checks_originals_and_rejects_duplicate_locations() {
        let record = || PreviewRecord {
            folder: "Inbox".into(),
            generation: 1,
            uid: "2".into(),
            raw_rfc822: b"Date: Tue, 2 Jan 2024 10:00:00 +0000\r\n\r\nbody".to_vec(),
        };
        let request = |records| PreviewRequest {
            source_id: "local".into(),
            records,
        };
        let result = preview(request(vec![record()])).unwrap();
        assert_eq!(result.message_count, 1);
        assert_eq!(result.raw_bytes, record().raw_rfc822.len() as i64);
        assert!(result.integrity.inventory_matches);
        assert!(preview(request(vec![record(), record()])).is_err());
        assert!(preview(request(vec![])).is_err());
    }

    #[test]
    fn verify_existing_encrypted_catalog_without_writes() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("catalog.guvercin-vault");
        let db = rusqlite::Connection::open(&path)?;
        db.execute_batch("PRAGMA key='catalog test passphrase'; PRAGMA cipher_compatibility=4;")?;
        let mut store = ColdVaultStore::migrate(db)?;
        let record = cold_vault::VaultMessageRecord {
            folder: "Inbox".into(),
            generation: 1,
            uid: "1".into(),
            raw_rfc822: b"Date: Tue, 2 Jan 2024 10:00:00 +0000\r\n\r\nbody".to_vec(),
        };
        let archive_id = store.archive("local", 1, &[record])?;
        drop(store);
        let before = std::fs::read(&path)?;
        let request = |key: &str| VerifyStoreRequest {
            path: path.clone(),
            passphrase: Zeroizing::new(key.to_owned()),
            archive_id,
        };
        let report = verify_catalog(request("catalog test passphrase"))?;
        assert_eq!(report.intact, 1);
        assert!(report.inventory_matches);
        assert!(verify_catalog(request("incorrect passphrase")).is_err());
        assert_eq!(std::fs::read(&path)?, before);
        Ok(())
    }
}
