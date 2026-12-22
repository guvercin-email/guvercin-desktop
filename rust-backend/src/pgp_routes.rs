//! OpenPGP public keys of correspondents, stored per account, plus
//! encryption and signature checks through an installed GnuPG.

use std::sync::Arc;

use axum::{
    extract::{DefaultBodyLimit, Json, Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Router,
};
use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::SqlitePool;

use crate::{
    db::{self, AppState},
    error::AppError,
    pgp::{
        self, Gpg, GpgError, GpgHome, PgpError, PublicKey, SignatureStatus, UserId, Verification,
    },
    safe_fetch,
};

const MAX_PLAINTEXT_BYTES: usize = 8 * 1024 * 1024;
const MAX_RECIPIENTS: usize = 100;
const BODY_LIMIT: usize = MAX_PLAINTEXT_BYTES * 2;

pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/pgp/{account_id}/status", get(status))
        .route("/api/pgp/{account_id}/keys", get(list_keys))
        .route("/api/pgp/{account_id}/keys/import", post(import_keys))
        .route("/api/pgp/{account_id}/keys/discover", post(discover_key))
        .route(
            "/api/pgp/{account_id}/keys/{fingerprint}",
            delete(delete_key),
        )
        .route("/api/pgp/{account_id}/encrypt", post(encrypt))
        .route("/api/pgp/{account_id}/decrypt", post(decrypt))
        .route("/api/pgp/{account_id}/verify", post(verify))
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
}

/* ─── Errors ─────────────────────────────────────────────────────── */

#[derive(Debug)]
pub enum PgpRouteError {
    App(AppError),
    Key(PgpError),
    GpgUnavailable,
    MissingKeys(Vec<String>),
    Gpg(GpgError),
}

impl From<AppError> for PgpRouteError {
    fn from(error: AppError) -> Self {
        Self::App(error)
    }
}

impl From<sqlx::Error> for PgpRouteError {
    fn from(error: sqlx::Error) -> Self {
        Self::App(error.into())
    }
}

impl From<GpgError> for PgpRouteError {
    fn from(error: GpgError) -> Self {
        Self::Gpg(error)
    }
}

fn bad_request(message: &str) -> PgpRouteError {
    PgpRouteError::App(AppError::BadRequest(message.into()))
}

impl IntoResponse for PgpRouteError {
    fn into_response(self) -> Response {
        let (status, body) = match self {
            Self::App(error) => return error.into_response(),
            Self::Key(error) => (
                StatusCode::BAD_REQUEST,
                json!({
                    "status": "error",
                    "code": match error {
                        PgpError::PrivateKey => "private_key",
                        PgpError::Checksum => "checksum",
                        _ => "invalid_key",
                    },
                    "message": error.to_string(),
                }),
            ),
            Self::GpgUnavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                json!({
                    "status": "gpg_unavailable",
                    "message": "GnuPG is not installed. Install GnuPG to encrypt and verify OpenPGP messages.",
                }),
            ),
            Self::MissingKeys(missing) => (
                StatusCode::BAD_REQUEST,
                json!({
                    "status": "error",
                    "code": "missing_keys",
                    "message": format!("No public key is stored for: {}", missing.join(", ")),
                    "missing": missing,
                }),
            ),
            Self::Gpg(error) => (
                StatusCode::UNPROCESSABLE_ENTITY,
                json!({ "status": "error", "code": "gpg_failed", "message": error.to_string() }),
            ),
        };
        (status, Json(body)).into_response()
    }
}

/* ─── Storage ────────────────────────────────────────────────────── */

#[derive(Debug, Clone, PartialEq, Eq, Serialize, sqlx::FromRow)]
pub struct StoredKey {
    id: i64,
    email: Option<String>,
    display_name: Option<String>,
    fingerprint: String,
    key_id: String,
    algorithm: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    armored_public_key: String,
    /// Key creation time (RFC 3339).
    created_at: String,
    imported_at: String,
    /// Every user ID of the key, as stored JSON.
    #[sqlx(rename = "user_ids")]
    #[serde(skip)]
    user_ids_json: String,
    #[sqlx(skip)]
    user_ids: Vec<UserId>,
}

impl StoredKey {
    fn hydrate(mut self) -> Self {
        self.user_ids = serde_json::from_str(&self.user_ids_json).unwrap_or_default();
        self
    }
}

async fn ensure_table(pool: &SqlitePool) -> Result<(), AppError> {
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS pgp_keys (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            email TEXT,
            display_name TEXT,
            fingerprint TEXT NOT NULL UNIQUE,
            key_id TEXT NOT NULL,
            algorithm TEXT NOT NULL,
            armored_public_key TEXT NOT NULL,
            created_at TEXT NOT NULL,
            imported_at TEXT NOT NULL,
            user_ids TEXT NOT NULL DEFAULT '[]'
        )",
    )
    .execute(pool)
    .await?;
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_pgp_keys_email ON pgp_keys (email COLLATE NOCASE)")
        .execute(pool)
        .await?;
    Ok(())
}

async fn open(state: &AppState, account_id: i64) -> Result<SqlitePool, AppError> {
    let pool = db::get_existing_user_db_pool(state, account_id).await?;
    ensure_table(&pool).await?;
    Ok(pool)
}

const COLUMNS: &str = "id, email, display_name, fingerprint, key_id, algorithm,
    armored_public_key, created_at, imported_at, user_ids";

async fn fetch_all(pool: &SqlitePool) -> Result<Vec<StoredKey>, AppError> {
    Ok(sqlx::query_as::<_, StoredKey>(&format!(
        "SELECT {COLUMNS} FROM pgp_keys
         ORDER BY COALESCE(display_name, email, fingerprint) COLLATE NOCASE, id"
    ))
    .fetch_all(pool)
    .await?
    .into_iter()
    .map(StoredKey::hydrate)
    .collect())
}

fn iso(seconds: i64) -> String {
    DateTime::<Utc>::from_timestamp(seconds, 0)
        .unwrap_or_default()
        .to_rfc3339_opts(SecondsFormat::Secs, true)
}

/// Stores `key`, or refreshes the row with that fingerprint (new subkeys or
/// user IDs). Returns the row and whether it was new.
async fn upsert(
    conn: &mut sqlx::SqliteConnection,
    key: &PublicKey,
) -> Result<(StoredKey, bool), AppError> {
    let existed: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pgp_keys WHERE fingerprint = ?)")
            .bind(&key.fingerprint)
            .fetch_one(&mut *conn)
            .await?;
    let primary = key.primary_user_id();
    let user_ids = serde_json::to_string(&key.user_ids).unwrap_or_else(|_| "[]".into());
    let row = sqlx::query_as::<_, StoredKey>(&format!(
        "INSERT INTO pgp_keys (email, display_name, fingerprint, key_id, algorithm,
             armored_public_key, created_at, imported_at, user_ids)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(fingerprint) DO UPDATE SET
             email = excluded.email,
             display_name = excluded.display_name,
             algorithm = excluded.algorithm,
             armored_public_key = excluded.armored_public_key,
             user_ids = excluded.user_ids
         RETURNING {COLUMNS}"
    ))
    .bind(primary.and_then(|uid| uid.email.clone()))
    .bind(primary.and_then(|uid| uid.name.clone()))
    .bind(&key.fingerprint)
    .bind(&key.key_id)
    .bind(&key.algorithm)
    .bind(&key.armored)
    .bind(iso(key.created_at))
    .bind(iso(Utc::now().timestamp()))
    .bind(user_ids)
    .fetch_one(&mut *conn)
    .await?;
    Ok((row.hydrate(), !existed))
}

fn emails_of(key: &StoredKey) -> impl Iterator<Item = &str> {
    key.email
        .as_deref()
        .into_iter()
        .chain(key.user_ids.iter().filter_map(|uid| uid.email.as_deref()))
}

fn without_armor(mut key: StoredKey) -> StoredKey {
    key.armored_public_key.clear();
    key
}

/* ─── Handlers ───────────────────────────────────────────────────── */

#[derive(Debug, Serialize)]
pub struct PgpStatus {
    gpg_available: bool,
    gpg_version: Option<String>,
    key_count: i64,
}

async fn status_with(pool: &SqlitePool, gpg: Option<&Gpg>) -> Result<PgpStatus, AppError> {
    let key_count = sqlx::query_scalar("SELECT COUNT(*) FROM pgp_keys")
        .fetch_one(pool)
        .await?;
    Ok(PgpStatus {
        gpg_available: gpg.is_some(),
        gpg_version: gpg.map(|gpg| gpg.version.clone()),
        key_count,
    })
}

pub async fn status(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<PgpStatus>, PgpRouteError> {
    let pool = open(&state, account_id).await?;
    let gpg = Gpg::detect().await;
    Ok(Json(status_with(&pool, gpg.as_ref()).await?))
}

#[derive(Debug, Serialize)]
pub struct KeyList {
    keys: Vec<StoredKey>,
}

pub async fn list_keys(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<KeyList>, PgpRouteError> {
    let pool = open(&state, account_id).await?;
    let keys = fetch_all(&pool).await?.into_iter().map(without_armor);
    Ok(Json(KeyList {
        keys: keys.collect(),
    }))
}

#[derive(Debug, Deserialize)]
pub struct ImportRequest {
    armored_key: String,
}

#[derive(Debug, Serialize)]
pub struct ImportResult {
    keys: Vec<StoredKey>,
    imported: usize,
    updated: usize,
}

async fn import_into(pool: &SqlitePool, armored: &str) -> Result<ImportResult, PgpRouteError> {
    let keys = pgp::parse_public_keys(armored).map_err(PgpRouteError::Key)?;
    store_keys(pool, &keys).await
}

async fn store_keys(pool: &SqlitePool, keys: &[PublicKey]) -> Result<ImportResult, PgpRouteError> {
    let mut result = ImportResult {
        keys: Vec::new(),
        imported: 0,
        updated: 0,
    };
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    for key in keys {
        let (row, created) = upsert(&mut tx, key).await?;
        if created {
            result.imported += 1;
        } else {
            result.updated += 1;
        }
        result.keys.push(without_armor(row));
    }
    tx.commit().await?;
    Ok(result)
}

pub async fn import_keys(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Json(payload): Json<ImportRequest>,
) -> Result<Json<ImportResult>, PgpRouteError> {
    let pool = open(&state, account_id).await?;
    Ok(Json(import_into(&pool, &payload.armored_key).await?))
}

async fn delete_from(pool: &SqlitePool, fingerprint: &str) -> Result<(), PgpRouteError> {
    let fingerprint = pgp::normalize_fingerprint(fingerprint)
        .ok_or_else(|| bad_request("A fingerprint has 40 hexadecimal digits."))?;
    let result = sqlx::query("DELETE FROM pgp_keys WHERE fingerprint = ?")
        .bind(fingerprint)
        .execute(pool)
        .await?;
    if result.rows_affected() == 0 {
        return Err(bad_request("Public key not found."));
    }
    Ok(())
}

pub async fn delete_key(
    State(state): State<Arc<AppState>>,
    Path((account_id, fingerprint)): Path<(i64, String)>,
) -> Result<Json<serde_json::Value>, PgpRouteError> {
    let pool = open(&state, account_id).await?;
    delete_from(&pool, &fingerprint).await?;
    Ok(Json(json!({ "status": "ok" })))
}

#[derive(Debug, Deserialize)]
pub struct EncryptRequest {
    recipient_emails: Vec<String>,
    plaintext: String,
}

#[derive(Debug, Serialize)]
pub struct Recipient {
    email: String,
    fingerprint: String,
}

#[derive(Debug, Serialize)]
pub struct EncryptResult {
    status: &'static str,
    armored_message: String,
    recipients: Vec<Recipient>,
}

async fn encrypt_with(
    pool: &SqlitePool,
    gpg: Option<&Gpg>,
    request: EncryptRequest,
) -> Result<EncryptResult, PgpRouteError> {
    if request.plaintext.len() > MAX_PLAINTEXT_BYTES {
        return Err(bad_request("The message is too large to encrypt."));
    }
    let mut emails = Vec::new();
    for raw in &request.recipient_emails {
        let email = pgp::normalize_email(raw)
            .ok_or_else(|| bad_request("A recipient email address is invalid."))?;
        if !emails.contains(&email) {
            emails.push(email);
            if emails.len() > MAX_RECIPIENTS {
                return Err(bad_request("Choose between 1 and 100 recipients."));
            }
        }
    }
    if emails.is_empty() {
        return Err(bad_request("Choose between 1 and 100 recipients."));
    }

    let keys = fetch_all(pool).await?;
    let mut recipients = Vec::new();
    let mut missing = Vec::new();
    for email in emails {
        // The most recently created key wins when one address has several.
        let key = keys
            .iter()
            .filter(|key| emails_of(key).any(|known| known.eq_ignore_ascii_case(&email)))
            .max_by(|a, b| a.created_at.cmp(&b.created_at));
        match key {
            Some(key) => recipients.push((email, key)),
            None => missing.push(email),
        }
    }
    if !missing.is_empty() {
        return Err(PgpRouteError::MissingKeys(missing));
    }
    let gpg = gpg.ok_or(PgpRouteError::GpgUnavailable)?;

    let mut armored: Vec<String> = Vec::new();
    let mut fingerprints: Vec<String> = Vec::new();
    for (_, key) in &recipients {
        if !fingerprints.contains(&key.fingerprint) {
            fingerprints.push(key.fingerprint.clone());
            armored.push(key.armored_public_key.clone());
        }
    }
    let armored_message = gpg
        .encrypt(&armored, &fingerprints, request.plaintext.as_bytes())
        .await?;
    Ok(EncryptResult {
        status: "ok",
        armored_message,
        recipients: recipients
            .into_iter()
            .map(|(email, key)| Recipient {
                email,
                fingerprint: key.fingerprint.clone(),
            })
            .collect(),
    })
}

pub async fn encrypt(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Json(payload): Json<EncryptRequest>,
) -> Result<Json<EncryptResult>, PgpRouteError> {
    let pool = open(&state, account_id).await?;
    let gpg = Gpg::detect().await;
    Ok(Json(encrypt_with(&pool, gpg.as_ref(), payload).await?))
}

#[derive(Debug, Deserialize)]
pub struct VerifyRequest {
    signed_message: String,
}

#[derive(Debug, Serialize)]
pub struct SignerKey {
    email: Option<String>,
    display_name: Option<String>,
    fingerprint: String,
}

#[derive(Debug, Serialize)]
pub struct VerifyResult {
    status: &'static str,
    #[serde(flatten)]
    verification: Verification,
    /// The stored key that made the signature, when it is one of ours.
    signer: Option<SignerKey>,
}

fn find_signer(keys: &[StoredKey], verification: &Verification) -> Option<SignerKey> {
    verification
        .primary_fingerprint
        .as_deref()
        .or(verification.fingerprint.as_deref())
        .and_then(|fingerprint| {
            keys.iter()
                .find(|key| key.fingerprint == fingerprint)
                .map(|key| SignerKey {
                    email: key.email.clone(),
                    display_name: key.display_name.clone(),
                    fingerprint: key.fingerprint.clone(),
                })
        })
}

async fn verify_with(
    pool: &SqlitePool,
    gpg: Option<&Gpg>,
    request: VerifyRequest,
) -> Result<VerifyResult, PgpRouteError> {
    let message = request.signed_message.trim();
    if message.len() > MAX_PLAINTEXT_BYTES {
        return Err(bad_request("The message is too large to verify."));
    }
    if !message.contains("-----BEGIN PGP SIGNED MESSAGE-----")
        && !message.contains("-----BEGIN PGP MESSAGE-----")
    {
        return Err(bad_request(
            "Paste a clearsigned or armored OpenPGP signed message.",
        ));
    }
    let gpg = gpg.ok_or(PgpRouteError::GpgUnavailable)?;
    let keys = fetch_all(pool).await?;
    let armored: Vec<String> = keys
        .iter()
        .map(|key| key.armored_public_key.clone())
        .collect();
    let verification = gpg.verify(&armored, message.as_bytes()).await?;
    let signer = find_signer(&keys, &verification);
    Ok(VerifyResult {
        status: "ok",
        verification,
        signer,
    })
}

pub async fn verify(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Json(payload): Json<VerifyRequest>,
) -> Result<Json<VerifyResult>, PgpRouteError> {
    let pool = open(&state, account_id).await?;
    let gpg = Gpg::detect().await;
    Ok(Json(verify_with(&pool, gpg.as_ref(), payload).await?))
}

#[derive(Debug, Deserialize)]
pub struct DiscoverRequest {
    email: String,
    #[serde(default)]
    import: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct DiscoverResult {
    found: bool,
    source: Option<&'static str>,
    fingerprint: Option<String>,
    key_id: Option<String>,
    algorithm: Option<String>,
    created_at: Option<String>,
    user_ids: Vec<UserId>,
    armored_key: Option<String>,
    imported: bool,
}

impl DiscoverResult {
    fn not_found() -> Self {
        Self {
            found: false,
            source: None,
            fingerprint: None,
            key_id: None,
            algorithm: None,
            created_at: None,
            user_ids: Vec::new(),
            armored_key: None,
            imported: false,
        }
    }
}

fn openpgp_keyserver_url(email: &str) -> Option<reqwest::Url> {
    let mut url = reqwest::Url::parse("https://keys.openpgp.org/vks/v1/by-email/").ok()?;
    url.path_segments_mut().ok()?.pop_if_empty().push(email);
    Some(url)
}

fn discovery_candidates(email: &str) -> Result<Vec<(&'static str, reqwest::Url)>, PgpRouteError> {
    let normalized = pgp::normalize_email(email)
        .ok_or_else(|| bad_request("Enter a valid email address to discover a public key."))?;
    let mut candidates = Vec::new();
    if let Some((advanced, direct)) = pgp::wkd_urls(email) {
        if let Ok(url) = reqwest::Url::parse(&advanced) {
            candidates.push(("wkd", url));
        }
        if let Ok(url) = reqwest::Url::parse(&direct) {
            candidates.push(("wkd", url));
        }
    }
    if let Some(url) = openpgp_keyserver_url(&normalized) {
        candidates.push(("keys.openpgp.org", url));
    }
    Ok(candidates)
}

/// The first key that names `email`, reduced to the user IDs for that
/// address. A directory is only an authority for the address it was asked
/// about: a WKD host for one domain must not plant a key that encryption then
/// picks for someone else's address, and a key that does not name the address
/// at all is not an answer. GnuPG filters WKD results the same way.
fn pick_discovered_key(keys: &[PublicKey], email: &str) -> Option<PublicKey> {
    let names_email = |uid: &UserId| {
        uid.email
            .as_deref()
            .is_some_and(|addr| addr.eq_ignore_ascii_case(email))
    };
    let key = keys
        .iter()
        .find(|key| key.user_ids.iter().any(names_email))?;
    // The armored block is rebuilt too: it is what the client imports.
    pgp::retain_user_ids(key, names_email).ok()
}

async fn fetch_public_key_bytes(url: reqwest::Url) -> Option<Vec<u8>> {
    if url.scheme() != "https" {
        return None;
    }
    let response = safe_fetch::get(url).await.ok()?;
    safe_fetch::read_limited(response, pgp::MAX_ARMOR_BYTES)
        .await
        .ok()
}

async fn discover_with_fetcher<F, Fut>(
    pool: &SqlitePool,
    request: DiscoverRequest,
    mut fetch: F,
) -> Result<DiscoverResult, PgpRouteError>
where
    F: FnMut(reqwest::Url) -> Fut,
    Fut: std::future::Future<Output = Option<Vec<u8>>>,
{
    let normalized = pgp::normalize_email(&request.email)
        .ok_or_else(|| bad_request("Enter a valid email address to discover a public key."))?;
    let candidates = discovery_candidates(&request.email)?;
    for (source, url) in candidates {
        let Some(bytes) = fetch(url).await else {
            continue;
        };
        let Ok(keys) = pgp::parse_public_keys_auto(&bytes) else {
            continue;
        };
        let Some(key) = pick_discovered_key(&keys, &normalized) else {
            continue;
        };
        let imported = if request.import {
            // Already parsed and reduced to the requested address.
            store_keys(pool, std::slice::from_ref(&key)).await?;
            true
        } else {
            false
        };
        return Ok(DiscoverResult {
            found: true,
            source: Some(source),
            fingerprint: Some(key.fingerprint),
            key_id: Some(key.key_id),
            algorithm: Some(key.algorithm),
            created_at: Some(iso(key.created_at)),
            user_ids: key.user_ids,
            armored_key: Some(key.armored),
            imported,
        });
    }
    Ok(DiscoverResult::not_found())
}

pub async fn discover_key(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Json(payload): Json<DiscoverRequest>,
) -> Result<Json<DiscoverResult>, PgpRouteError> {
    let pool = open(&state, account_id).await?;
    let result = discover_with_fetcher(&pool, payload, fetch_public_key_bytes).await?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
pub struct DecryptRequest {
    armored_message: String,
}

#[derive(Debug, Serialize)]
pub struct DecryptResult {
    decrypted: bool,
    plaintext: Option<String>,
    signature_valid: Option<bool>,
    signer_fingerprint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    signer_user_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

async fn decrypt_with(
    gpg: Option<&Gpg>,
    home: GpgHome<'_>,
    request: DecryptRequest,
) -> Result<DecryptResult, PgpRouteError> {
    let message = request.armored_message.trim();
    if message.len() > MAX_PLAINTEXT_BYTES {
        return Err(bad_request("The message is too large to decrypt."));
    }
    if !message.contains("-----BEGIN PGP MESSAGE-----") {
        return Err(bad_request(
            "Provide an ASCII-armored OpenPGP encrypted message.",
        ));
    }
    let gpg = gpg.ok_or(PgpRouteError::GpgUnavailable)?;
    match gpg.decrypt_with_status(home, message.as_bytes()).await {
        Ok(output) => {
            let plaintext = String::from_utf8_lossy(&output.plaintext).into_owned();
            let signature_valid = match output.verification.result {
                SignatureStatus::NoSignature => None,
                SignatureStatus::Good => Some(true),
                _ => Some(false),
            };
            let signer_fingerprint = output
                .verification
                .primary_fingerprint
                .or(output.verification.fingerprint);
            Ok(DecryptResult {
                decrypted: true,
                plaintext: Some(plaintext),
                signature_valid,
                signer_fingerprint,
                signer_user_id: output.verification.signer_user_id,
                error: None,
            })
        }
        Err(error) => Ok(DecryptResult {
            decrypted: false,
            plaintext: None,
            signature_valid: None,
            signer_fingerprint: None,
            signer_user_id: None,
            error: Some(error.to_string()),
        }),
    }
}

pub async fn decrypt(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Json(payload): Json<DecryptRequest>,
) -> Result<Json<DecryptResult>, PgpRouteError> {
    let _pool = open(&state, account_id).await?;
    let gpg = Gpg::detect().await;
    Ok(Json(
        decrypt_with(gpg.as_ref(), GpgHome::User, payload).await?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pgp::tests::{
        ADA_CLEARSIGNED, ADA_FINGERPRINT, ADA_PUBLIC, BOB_FINGERPRINT, BOB_PUBLIC,
    };
    use crate::pgp::SignatureStatus;
    use axum::body::{to_bytes, Body};
    use axum::http::Request;
    use tower::ServiceExt;

    async fn state(tag: &str) -> (Arc<AppState>, std::path::PathBuf) {
        let directory = std::env::temp_dir().join(format!(
            "guv-pgp-{tag}-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or_default()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        // Plaintext mode keeps the test away from the OS keychain.
        std::fs::write(
            directory.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let state = Arc::new(AppState::initialize(Some(directory.clone())).await.unwrap());
        let general = state.require_general_pool().await.unwrap();
        sqlx::query("INSERT INTO accounts (account_id) VALUES (1)")
            .execute(&general)
            .await
            .unwrap();
        (state, directory)
    }

    async fn call(
        router: &Router,
        method: &str,
        uri: &str,
        body: Option<serde_json::Value>,
    ) -> (StatusCode, serde_json::Value) {
        let mut request = Request::builder().method(method).uri(uri);
        if body.is_some() {
            request = request.header("content-type", "application/json");
        }
        let body = body.map_or_else(Body::empty, |body| Body::from(body.to_string()));
        let response = router
            .clone()
            .oneshot(request.body(body).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or_default())
    }

    #[tokio::test]
    async fn signing_subkeys_match_the_stored_primary_certificate() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        ensure_table(&pool).await.unwrap();
        import_into(&pool, ADA_PUBLIC).await.unwrap();
        let keys = fetch_all(&pool).await.unwrap();
        let subkey = "AAAAAAAAAAAAAAAAAAAAAAAABBBBBBBBBBBBBBBB";
        let lines = [
            "GOODSIG BBBBBBBBBBBBBBBB Ada".into(),
            format!("VALIDSIG {subkey} 2026-01-01 1 0 4 0 22 10 01 {ADA_FINGERPRINT}"),
        ];
        let verification = Verification::from_status(&lines);
        assert_eq!(verification.fingerprint.as_deref(), Some(subkey));
        assert_eq!(
            find_signer(&keys, &verification).unwrap().fingerprint,
            ADA_FINGERPRINT
        );
    }

    #[tokio::test]
    async fn recipient_validation_stops_at_the_unique_recipient_limit() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        let mut recipient_emails: Vec<_> = (0..=MAX_RECIPIENTS)
            .map(|index| format!("recipient{index}@example.test"))
            .collect();
        recipient_emails.push("invalid".into());
        let error = encrypt_with(
            &pool,
            None,
            EncryptRequest {
                recipient_emails,
                plaintext: "fixture".into(),
            },
        )
        .await
        .err()
        .unwrap();
        assert!(
            matches!(error, PgpRouteError::App(AppError::BadRequest(message))
            if message == "Choose between 1 and 100 recipients.")
        );
    }

    #[tokio::test]
    async fn imports_lists_and_deletes_keys_idempotently() {
        let (state, directory) = state("crud").await;
        let router = routes().with_state(state.clone());

        let (status, body) = call(&router, "GET", "/api/pgp/1/keys", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["keys"], json!([]));

        let (status, body) = call(
            &router,
            "POST",
            "/api/pgp/1/keys/import",
            Some(json!({ "armored_key": ADA_PUBLIC })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["imported"], 1);
        assert_eq!(body["updated"], 0);
        let key = &body["keys"][0];
        assert_eq!(key["fingerprint"], ADA_FINGERPRINT);
        assert_eq!(key["key_id"], "2AD72CCA2C39F415");
        assert_eq!(key["email"], "ada@example.test");
        assert_eq!(key["display_name"], "Ada Lovelace");
        assert_eq!(key["algorithm"], "EdDSA (Ed25519)");
        assert_eq!(key["created_at"], "2026-12-17T16:01:23Z");
        assert!(key.get("armored_public_key").is_none());

        // The same key again is an update, not a duplicate.
        let (_, again) = call(
            &router,
            "POST",
            "/api/pgp/1/keys/import",
            Some(json!({ "armored_key": format!("Key below\n{ADA_PUBLIC}") })),
        )
        .await;
        assert_eq!(
            (again["imported"].clone(), again["updated"].clone()),
            (json!(0), json!(1))
        );
        assert_eq!(again["keys"][0]["imported_at"], key["imported_at"]);
        call(
            &router,
            "POST",
            "/api/pgp/1/keys/import",
            Some(json!({ "armored_key": BOB_PUBLIC })),
        )
        .await;

        let (_, list) = call(&router, "GET", "/api/pgp/1/keys", None).await;
        let names: Vec<_> = list["keys"]
            .as_array()
            .unwrap()
            .iter()
            .map(|key| key["display_name"].as_str().unwrap())
            .collect();
        assert_eq!(names, ["Ada Lovelace", "Bob Builder"]);

        let (status, body) = call(&router, "GET", "/api/pgp/1/status", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["key_count"], 2);
        assert!(body["gpg_available"].is_boolean());

        // Fingerprints may arrive grouped and in lowercase.
        let grouped = "51e8%204fbf%20bcd4%20af80%200903%2086d5%202ad7%202cca%202c39%20f415";
        let (status, _) = call(
            &router,
            "DELETE",
            &format!("/api/pgp/1/keys/{grouped}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let (status, body) = call(
            &router,
            "DELETE",
            &format!("/api/pgp/1/keys/{ADA_FINGERPRINT}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["message"], "Public key not found.");
        let (status, _) = call(&router, "DELETE", "/api/pgp/1/keys/not-a-key", None).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        let (_, list) = call(&router, "GET", "/api/pgp/1/keys", None).await;
        assert_eq!(list["keys"].as_array().unwrap().len(), 1);
        assert_eq!(list["keys"][0]["fingerprint"], BOB_FINGERPRINT);

        drop(router);
        drop(state);
        let _ = std::fs::remove_dir_all(directory);
    }

    #[tokio::test]
    async fn import_rejects_private_corrupted_and_unknown_accounts() {
        let (state, directory) = state("reject").await;
        let router = routes().with_state(state.clone());

        let private = ADA_PUBLIC.replace("PUBLIC KEY BLOCK", "PRIVATE KEY BLOCK");
        let line = ADA_PUBLIC.lines().nth(2).unwrap();
        let damaged = ADA_PUBLIC.replace(
            line,
            &line.replacen(&line[..1], if line.starts_with('m') { "n" } else { "m" }, 1),
        );
        for (armored, code) in [
            (private.as_str(), "private_key"),
            (damaged.as_str(), "checksum"),
            ("hello", "invalid_key"),
            (ADA_CLEARSIGNED, "invalid_key"),
        ] {
            let (status, body) = call(
                &router,
                "POST",
                "/api/pgp/1/keys/import",
                Some(json!({ "armored_key": armored })),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST);
            assert_eq!(body["code"], code, "{body}");
        }
        let (_, body) = call(&router, "GET", "/api/pgp/1/keys", None).await;
        assert_eq!(body["keys"], json!([]));

        let (status, _) = call(&router, "GET", "/api/pgp/2/keys", None).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(!directory.join("2.db").exists());

        drop(router);
        drop(state);
        let _ = std::fs::remove_dir_all(directory);
    }

    #[tokio::test]
    async fn encrypt_and_verify_report_missing_keys_and_missing_gpg() {
        let (state, directory) = state("gpg").await;
        let pool = open(&state, 1).await.unwrap();
        import_into(&pool, ADA_PUBLIC).await.unwrap();

        let request = |emails: &[&str]| EncryptRequest {
            recipient_emails: emails.iter().map(|e| e.to_string()).collect(),
            plaintext: "hi".into(),
        };
        match encrypt_with(
            &pool,
            None,
            request(&["ADA@example.test", "eve@example.test"]),
        )
        .await
        {
            Err(PgpRouteError::MissingKeys(missing)) => assert_eq!(missing, ["eve@example.test"]),
            other => panic!("unexpected {other:?}"),
        }
        assert!(matches!(
            encrypt_with(&pool, None, request(&["Ada@Example.test"])).await,
            Err(PgpRouteError::GpgUnavailable)
        ));
        assert!(matches!(
            encrypt_with(&pool, None, request(&[])).await,
            Err(PgpRouteError::App(AppError::BadRequest(_)))
        ));
        assert!(matches!(
            encrypt_with(&pool, None, request(&["not an address"])).await,
            Err(PgpRouteError::App(AppError::BadRequest(_)))
        ));
        let verify_request = || VerifyRequest {
            signed_message: ADA_CLEARSIGNED.into(),
        };
        assert!(matches!(
            verify_with(&pool, None, verify_request()).await,
            Err(PgpRouteError::GpgUnavailable)
        ));
        assert!(matches!(
            verify_with(
                &pool,
                None,
                VerifyRequest {
                    signed_message: "plain".into()
                }
            )
            .await,
            Err(PgpRouteError::App(AppError::BadRequest(_)))
        ));

        let response = PgpRouteError::GpgUnavailable.into_response();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["status"], "gpg_unavailable");

        if let Some(gpg) = crate::pgp::tests::test_gpg().await {
            let encrypted = encrypt_with(&pool, Some(&gpg), request(&["ada@example.test"]))
                .await
                .unwrap();
            assert!(encrypted
                .armored_message
                .starts_with("-----BEGIN PGP MESSAGE-----"));
            assert_eq!(encrypted.recipients[0].fingerprint, ADA_FINGERPRINT);

            let verified = verify_with(&pool, Some(&gpg), verify_request())
                .await
                .unwrap();
            assert_eq!(verified.verification.result, SignatureStatus::Good);
            let signer = verified.signer.unwrap();
            assert_eq!(signer.email.as_deref(), Some("ada@example.test"));
            assert_eq!(signer.fingerprint, ADA_FINGERPRINT);

            delete_from(&pool, ADA_FINGERPRINT).await.unwrap();
            let unknown = verify_with(&pool, Some(&gpg), verify_request())
                .await
                .unwrap();
            assert_eq!(unknown.verification.result, SignatureStatus::UnknownKey);
            assert!(unknown.signer.is_none());
        }

        drop(pool);
        drop(state);
        let _ = std::fs::remove_dir_all(directory);
    }

    #[tokio::test]
    async fn discover_checks_wkd_then_keys_openpgp_and_does_not_auto_import() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        ensure_table(&pool).await.unwrap();

        let candidates = discovery_candidates("Ada@Example.test").unwrap();
        assert_eq!(candidates.len(), 3);
        assert_eq!(candidates[0].0, "wkd");
        assert!(candidates[0].1.as_str().starts_with(
            "https://openpgpkey.example.test/.well-known/openpgpkey/example.test/hu/"
        ));
        assert_eq!(candidates[1].0, "wkd");
        assert!(candidates[1]
            .1
            .as_str()
            .starts_with("https://example.test/.well-known/openpgpkey/hu/"));
        assert_eq!(candidates[2].0, "keys.openpgp.org");
        assert_eq!(
            candidates[2].1.as_str(),
            "https://keys.openpgp.org/vks/v1/by-email/ada@example.test"
        );

        // WKD direct returns binary OpenPGP packets -> parsed & re-armored, not auto-imported.
        let binary_ada = pgp::dearmor(ADA_PUBLIC).unwrap().data;
        let mut seen_urls = Vec::new();
        let result = discover_with_fetcher(
            &pool,
            DiscoverRequest {
                email: "ada@example.test".into(),
                import: false,
            },
            |url| {
                let binary_ada = binary_ada.clone();
                let url_str = url.to_string();
                seen_urls.push(url_str.clone());
                async move {
                    if url_str.starts_with("https://example.test/.well-known/openpgpkey/hu/") {
                        Some(binary_ada)
                    } else {
                        None
                    }
                }
            },
        )
        .await
        .unwrap();
        assert_eq!(seen_urls.len(), 2);
        assert!(result.found);
        assert_eq!(result.source, Some("wkd"));
        assert_eq!(result.fingerprint.as_deref(), Some(ADA_FINGERPRINT));
        assert!(!result.imported);
        assert!(result
            .armored_key
            .as_deref()
            .unwrap()
            .starts_with("-----BEGIN PGP PUBLIC KEY BLOCK-----"));
        assert!(fetch_all(&pool).await.unwrap().is_empty());

        // Fallback to keys.openpgp.org with import: true stores the key.
        let fallback = discover_with_fetcher(
            &pool,
            DiscoverRequest {
                email: "ada@example.test".into(),
                import: true,
            },
            |url| {
                let url_str = url.to_string();
                async move {
                    if url_str.starts_with("https://keys.openpgp.org/vks/v1/by-email/") {
                        Some(ADA_PUBLIC.as_bytes().to_vec())
                    } else {
                        None
                    }
                }
            },
        )
        .await
        .unwrap();
        assert!(fallback.found);
        assert_eq!(fallback.source, Some("keys.openpgp.org"));
        assert!(fallback.imported);
        assert_eq!(fetch_all(&pool).await.unwrap().len(), 1);

        // When all sources fail, found is false.
        let missing = discover_with_fetcher(
            &pool,
            DiscoverRequest {
                email: "nobody@example.test".into(),
                import: false,
            },
            |_| async { None },
        )
        .await
        .unwrap();
        assert!(!missing.found);
        assert!(missing.armored_key.is_none());

        // Invalid email is rejected.
        assert!(matches!(
            discover_with_fetcher(
                &pool,
                DiscoverRequest {
                    email: "not-an-email".into(),
                    import: false,
                },
                |_| async { None },
            )
            .await,
            Err(PgpRouteError::App(AppError::BadRequest(_)))
        ));
    }

    /// Ada's certificate plus an unsigned user ID claiming another address,
    /// as a hostile WKD host or keyserver could serve it.
    fn ada_claiming(extra_uid: &str) -> Vec<u8> {
        let mut data = pgp::dearmor(ADA_PUBLIC).unwrap().data;
        data.push(0xC0 | 13);
        data.push(u8::try_from(extra_uid.len()).unwrap());
        data.extend_from_slice(extra_uid.as_bytes());
        data
    }

    #[tokio::test]
    async fn discovery_only_accepts_and_stores_identities_for_the_requested_address() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        ensure_table(&pool).await.unwrap();
        let discover = |email: &str, served: Vec<u8>| {
            discover_with_fetcher(
                &pool,
                DiscoverRequest {
                    email: email.into(),
                    import: true,
                },
                move |_| {
                    let served = served.clone();
                    async move { Some(served) }
                },
            )
        };

        // A key that does not name the address is not an answer, even as the
        // only key served.
        let other = discover("mallory@example.test", ADA_PUBLIC.as_bytes().to_vec())
            .await
            .unwrap();
        assert!(!other.found && !other.imported);
        assert!(fetch_all(&pool).await.unwrap().is_empty());

        // A matching key comes back without the identities it was not asked
        // about, both in the stored row and in the armor the client imports.
        let found = discover("ada@example.test", ada_claiming("CEO <ceo@bank.test>"))
            .await
            .unwrap();
        assert!(found.found && found.imported);
        assert_eq!(found.fingerprint.as_deref(), Some(ADA_FINGERPRINT));
        let emails: Vec<_> = found
            .user_ids
            .iter()
            .filter_map(|u| u.email.clone())
            .collect();
        assert_eq!(emails, ["ada@example.test"]);
        let armored = found.armored_key.unwrap();
        let reparsed = &pgp::parse_public_keys(&armored).unwrap()[0];
        assert!(reparsed
            .user_ids
            .iter()
            .all(|uid| uid.email.as_deref() == Some("ada@example.test")));
        import_into(&pool, &armored).await.unwrap();

        let stored = fetch_all(&pool).await.unwrap();
        assert_eq!(stored.len(), 1);
        assert!(emails_of(&stored[0]).all(|email| email == "ada@example.test"));
        // Encryption to the planted address finds no key.
        assert!(matches!(
            encrypt_with(
                &pool,
                None,
                EncryptRequest {
                    recipient_emails: vec!["ceo@bank.test".into()],
                    plaintext: "wire".into(),
                },
            )
            .await,
            Err(PgpRouteError::MissingKeys(_))
        ));
    }

    #[tokio::test]
    async fn decrypt_validates_input_and_handles_gpg_availability() {
        assert!(matches!(
            decrypt_with(
                None,
                GpgHome::User,
                DecryptRequest {
                    armored_message: "not pgp".into(),
                }
            )
            .await,
            Err(PgpRouteError::App(AppError::BadRequest(_)))
        ));
        assert!(matches!(
            decrypt_with(
                None,
                GpgHome::User,
                DecryptRequest {
                    armored_message: "-----BEGIN PGP MESSAGE-----\nfoo\n-----END PGP MESSAGE-----"
                        .into(),
                }
            )
            .await,
            Err(PgpRouteError::GpgUnavailable)
        ));

        if let Some(gpg) = crate::pgp::tests::test_gpg().await {
            let empty_home = pgp::IsolatedHome::create().unwrap();
            let encrypted = gpg
                .encrypt(
                    &[ADA_PUBLIC.to_owned()],
                    &[ADA_FINGERPRINT.to_owned()],
                    b"top secret",
                )
                .await
                .unwrap();
            // Empty isolated home has no secret key -> structured error response.
            let failed = decrypt_with(
                Some(&gpg),
                GpgHome::Isolated(empty_home.path()),
                DecryptRequest {
                    armored_message: encrypted,
                },
            )
            .await
            .unwrap();
            assert!(!failed.decrypted);
            assert!(failed.plaintext.is_none());
            assert!(failed.error.is_some());
        }
    }
}
