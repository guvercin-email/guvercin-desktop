//! Sender identities, and the templates and signatures they can use.

use std::sync::Arc;

use axum::{
    extract::{Path, State},
    routing::{get, put},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::SqlitePool;

use crate::{db, error::AppError, mail_routes::MailAppState};

const MAX_NAME_CHARS: usize = 100;
const MAX_HEADER_CHARS: usize = 998;
const MAX_BODY_BYTES: usize = 256 * 1024;

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct Identity {
    id: i64,
    address: String,
    display_name: String,
    reply_to: Option<String>,
    signature_id: Option<i64>,
    is_default: bool,
    created_at: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct IdentityInput {
    address: String,
    #[serde(default)]
    display_name: String,
    reply_to: Option<String>,
    signature_id: Option<i64>,
    #[serde(default)]
    is_default: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(rename_all = "lowercase")]
pub enum SnippetKind {
    #[default]
    Template,
    Signature,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct Snippet {
    id: i64,
    kind: SnippetKind,
    name: String,
    subject: String,
    html: String,
    plain: String,
    shortcut: Option<String>,
    created_at: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct SnippetInput {
    kind: SnippetKind,
    name: String,
    #[serde(default)]
    subject: String,
    #[serde(default)]
    html: String,
    #[serde(default)]
    plain: String,
    shortcut: Option<String>,
}

const IDENTITY_COLUMNS: &str = "id, address, display_name, reply_to, signature_id, is_default, \
     CAST(created_at AS TEXT) AS created_at";
const SNIPPET_COLUMNS: &str = "id, kind, name, subject, html, plain, shortcut, \
     CAST(created_at AS TEXT) AS created_at";

fn bad_request(message: &str) -> AppError {
    AppError::BadRequest(message.to_owned())
}

/// Trims, and treats an empty string as absent.
fn optional(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

/// Values that end up in mail headers must not carry line breaks.
fn is_header_safe(value: &str) -> bool {
    value.chars().count() <= MAX_HEADER_CHARS && !value.chars().any(char::is_control)
}

fn is_address(value: &str) -> bool {
    value.parse::<lettre::Address>().is_ok()
}

/// Validates and normalizes an identity before it is written.
async fn check_identity(
    pool: &SqlitePool,
    mut input: IdentityInput,
) -> Result<IdentityInput, AppError> {
    input.address = input.address.trim().to_owned();
    input.display_name = input.display_name.trim().to_owned();
    input.reply_to = optional(input.reply_to);
    if !is_address(&input.address) {
        return Err(bad_request("Invalid email address."));
    }
    if input.reply_to.as_deref().is_some_and(|v| !is_address(v)) {
        return Err(bad_request("Invalid reply-to address."));
    }
    if !is_header_safe(&input.display_name) {
        return Err(bad_request("Invalid display name."));
    }
    if let Some(signature_id) = input.signature_id {
        let found: Option<i64> =
            sqlx::query_scalar("SELECT id FROM snippets WHERE id = ? AND kind = 'signature'")
                .bind(signature_id)
                .fetch_optional(pool)
                .await?;
        if found.is_none() {
            return Err(bad_request("Signature not found."));
        }
    }
    Ok(input)
}

async fn list_identities(pool: &SqlitePool) -> Result<Vec<Identity>, AppError> {
    Ok(sqlx::query_as(&format!(
        "SELECT {IDENTITY_COLUMNS} FROM identities ORDER BY is_default DESC, id"
    ))
    .fetch_all(pool)
    .await?)
}

/// The first identity becomes the default whatever the request says.
async fn insert_identity(pool: &SqlitePool, input: IdentityInput) -> Result<Identity, AppError> {
    let input = check_identity(pool, input).await?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    // Writing first takes the write lock before anything is read.
    sqlx::query("UPDATE identities SET is_default = 0 WHERE ?")
        .bind(input.is_default)
        .execute(&mut *tx)
        .await?;
    let identity = sqlx::query_as(&format!(
        "INSERT INTO identities (address, display_name, reply_to, signature_id, is_default)
         VALUES (?, ?, ?, ?, ? OR NOT EXISTS (SELECT 1 FROM identities WHERE is_default = 1))
         RETURNING {IDENTITY_COLUMNS}"
    ))
    .bind(input.address)
    .bind(input.display_name)
    .bind(input.reply_to)
    .bind(input.signature_id)
    .bind(input.is_default)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(identity)
}

/// The default cannot be switched off, only moved to another identity.
async fn replace_identity(
    pool: &SqlitePool,
    id: i64,
    input: IdentityInput,
) -> Result<Identity, AppError> {
    let input = check_identity(pool, input).await?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query("UPDATE identities SET is_default = 0 WHERE ? AND id != ?")
        .bind(input.is_default)
        .bind(id)
        .execute(&mut *tx)
        .await?;
    // Returning early drops the transaction and restores the old default.
    let identity = sqlx::query_as(&format!(
        "UPDATE identities
         SET address = ?, display_name = ?, reply_to = ?, signature_id = ?,
             is_default = (? OR is_default)
         WHERE id = ?
         RETURNING {IDENTITY_COLUMNS}"
    ))
    .bind(input.address)
    .bind(input.display_name)
    .bind(input.reply_to)
    .bind(input.signature_id)
    .bind(input.is_default)
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| bad_request("Identity not found."))?;
    tx.commit().await?;
    Ok(identity)
}

/// Deleting the default hands it to the oldest remaining identity.
async fn delete_identity(pool: &SqlitePool, id: i64) -> Result<(), AppError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let result = sqlx::query("DELETE FROM identities WHERE id = ?")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    if result.rows_affected() == 0 {
        return Err(bad_request("Identity not found."));
    }
    sqlx::query(
        "UPDATE identities SET is_default = 1
         WHERE id = (SELECT MIN(id) FROM identities)
           AND NOT EXISTS (SELECT 1 FROM identities WHERE is_default = 1)",
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

fn check_snippet(mut input: SnippetInput) -> Result<SnippetInput, AppError> {
    input.name = input.name.trim().to_owned();
    input.shortcut = optional(input.shortcut);
    if input.name.is_empty() || input.name.chars().count() > MAX_NAME_CHARS {
        return Err(bad_request("Name must be between 1 and 100 characters."));
    }
    if !is_header_safe(&input.subject) {
        return Err(bad_request("Invalid subject."));
    }
    if input.html.len() > MAX_BODY_BYTES || input.plain.len() > MAX_BODY_BYTES {
        return Err(bad_request("Text is too long."));
    }
    if input.shortcut.as_deref().is_some_and(|shortcut| {
        shortcut.chars().count() > MAX_NAME_CHARS || shortcut.chars().any(char::is_whitespace)
    }) {
        return Err(bad_request("A shortcut cannot contain spaces."));
    }
    Ok(input)
}

fn duplicate_snippet(error: sqlx::Error) -> AppError {
    match error.as_database_error() {
        Some(database) if database.is_unique_violation() => {
            bad_request("That name or shortcut is already in use.")
        }
        _ => error.into(),
    }
}

async fn list_snippets(pool: &SqlitePool) -> Result<Vec<Snippet>, AppError> {
    Ok(sqlx::query_as(&format!(
        "SELECT {SNIPPET_COLUMNS} FROM snippets ORDER BY kind, name COLLATE NOCASE, id"
    ))
    .fetch_all(pool)
    .await?)
}

async fn insert_snippet(pool: &SqlitePool, input: SnippetInput) -> Result<Snippet, AppError> {
    let input = check_snippet(input)?;
    sqlx::query_as(&format!(
        "INSERT INTO snippets (kind, name, subject, html, plain, shortcut)
         VALUES (?, ?, ?, ?, ?, ?)
         RETURNING {SNIPPET_COLUMNS}"
    ))
    .bind(input.kind)
    .bind(input.name)
    .bind(input.subject)
    .bind(input.html)
    .bind(input.plain)
    .bind(input.shortcut)
    .fetch_one(pool)
    .await
    .map_err(duplicate_snippet)
}

/// Identities stop using a snippet that is no longer a signature.
async fn replace_snippet(
    pool: &SqlitePool,
    id: i64,
    input: SnippetInput,
) -> Result<Snippet, AppError> {
    let input = check_snippet(input)?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    if input.kind != SnippetKind::Signature {
        sqlx::query("UPDATE identities SET signature_id = NULL WHERE signature_id = ?")
            .bind(id)
            .execute(&mut *tx)
            .await?;
    }
    let snippet = sqlx::query_as(&format!(
        "UPDATE snippets SET kind = ?, name = ?, subject = ?, html = ?, plain = ?, shortcut = ?
         WHERE id = ?
         RETURNING {SNIPPET_COLUMNS}"
    ))
    .bind(input.kind)
    .bind(input.name)
    .bind(input.subject)
    .bind(input.html)
    .bind(input.plain)
    .bind(input.shortcut)
    .bind(id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(duplicate_snippet)?
    .ok_or_else(|| bad_request("Snippet not found."))?;
    tx.commit().await?;
    Ok(snippet)
}

async fn delete_snippet(pool: &SqlitePool, id: i64) -> Result<(), AppError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query("UPDATE identities SET signature_id = NULL WHERE signature_id = ?")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    let result = sqlx::query("DELETE FROM snippets WHERE id = ?")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    if result.rows_affected() == 0 {
        return Err(bad_request("Snippet not found."));
    }
    tx.commit().await?;
    Ok(())
}

async fn pool(state: &MailAppState, account_id: i64) -> Result<SqlitePool, AppError> {
    db::get_user_db_pool(&state._db, account_id).await
}

async fn get_identities(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<Vec<Identity>>, AppError> {
    let pool = pool(&state, account_id).await?;
    Ok(Json(list_identities(&pool).await?))
}

async fn post_identity(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(input): Json<IdentityInput>,
) -> Result<Json<Identity>, AppError> {
    let pool = pool(&state, account_id).await?;
    Ok(Json(insert_identity(&pool, input).await?))
}

async fn put_identity(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, id)): Path<(i64, i64)>,
    Json(input): Json<IdentityInput>,
) -> Result<Json<Identity>, AppError> {
    let pool = pool(&state, account_id).await?;
    Ok(Json(replace_identity(&pool, id, input).await?))
}

async fn remove_identity(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, id)): Path<(i64, i64)>,
) -> Result<Json<Value>, AppError> {
    let pool = pool(&state, account_id).await?;
    delete_identity(&pool, id).await?;
    Ok(Json(json!({ "status": "ok" })))
}

async fn get_snippets(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<Vec<Snippet>>, AppError> {
    let pool = pool(&state, account_id).await?;
    Ok(Json(list_snippets(&pool).await?))
}

async fn post_snippet(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(input): Json<SnippetInput>,
) -> Result<Json<Snippet>, AppError> {
    let pool = pool(&state, account_id).await?;
    Ok(Json(insert_snippet(&pool, input).await?))
}

async fn put_snippet(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, id)): Path<(i64, i64)>,
    Json(input): Json<SnippetInput>,
) -> Result<Json<Snippet>, AppError> {
    let pool = pool(&state, account_id).await?;
    Ok(Json(replace_snippet(&pool, id, input).await?))
}

async fn remove_snippet(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, id)): Path<(i64, i64)>,
) -> Result<Json<Value>, AppError> {
    let pool = pool(&state, account_id).await?;
    delete_snippet(&pool, id).await?;
    Ok(Json(json!({ "status": "ok" })))
}

pub(crate) fn routes() -> Router<Arc<MailAppState>> {
    Router::new()
        .route(
            "/api/identities/{account_id}",
            get(get_identities).post(post_identity),
        )
        .route(
            "/api/identities/{account_id}/{identity_id}",
            put(put_identity).delete(remove_identity),
        )
        .route(
            "/api/snippets/{account_id}",
            get(get_snippets).post(post_snippet),
        )
        .route(
            "/api/snippets/{account_id}/{snippet_id}",
            put(put_snippet).delete(remove_snippet),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn test_pool() -> SqlitePool {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        db::init_user_db(&pool).await.unwrap();
        pool
    }

    fn identity(address: &str, is_default: bool) -> IdentityInput {
        IdentityInput {
            address: address.into(),
            is_default,
            ..Default::default()
        }
    }

    fn snippet(kind: SnippetKind, name: &str) -> SnippetInput {
        SnippetInput {
            kind,
            name: name.into(),
            ..Default::default()
        }
    }

    async fn defaults(pool: &SqlitePool) -> Vec<i64> {
        list_identities(pool)
            .await
            .unwrap()
            .iter()
            .filter(|identity| identity.is_default)
            .map(|identity| identity.id)
            .collect()
    }

    #[tokio::test]
    async fn keeps_exactly_one_default_identity() {
        let pool = test_pool().await;
        let first = insert_identity(&pool, identity("a@example.com", false))
            .await
            .unwrap();
        assert!(first.is_default);
        let second = insert_identity(&pool, identity("b@example.com", false))
            .await
            .unwrap();
        assert_eq!(defaults(&pool).await, [first.id]);

        let third = insert_identity(&pool, identity("c@example.com", true))
            .await
            .unwrap();
        assert_eq!(defaults(&pool).await, [third.id]);

        replace_identity(&pool, second.id, identity("b@example.com", true))
            .await
            .unwrap();
        assert_eq!(defaults(&pool).await, [second.id]);

        // Unsetting is ignored, and a missing id changes nothing.
        replace_identity(&pool, second.id, identity("b@example.com", false))
            .await
            .unwrap();
        assert!(
            replace_identity(&pool, 999, identity("z@example.com", true))
                .await
                .is_err()
        );
        assert_eq!(defaults(&pool).await, [second.id]);

        delete_identity(&pool, second.id).await.unwrap();
        assert_eq!(defaults(&pool).await, [first.id]);

        // The database itself refuses a second default.
        assert!(sqlx::query("UPDATE identities SET is_default = 1")
            .execute(&pool)
            .await
            .is_err());
    }

    #[tokio::test]
    async fn creates_replaces_and_deletes_identities() {
        let pool = test_pool().await;
        let created = insert_identity(
            &pool,
            IdentityInput {
                display_name: " Ayşe ".into(),
                reply_to: Some("  ".into()),
                ..identity(" a@example.com ", false)
            },
        )
        .await
        .unwrap();
        assert_eq!(created.address, "a@example.com");
        assert_eq!(created.display_name, "Ayşe");
        assert_eq!(created.reply_to, None);

        let updated = replace_identity(
            &pool,
            created.id,
            IdentityInput {
                reply_to: Some("r@example.com".into()),
                ..identity("new@example.com", false)
            },
        )
        .await
        .unwrap();
        assert_eq!(updated.address, "new@example.com");
        assert_eq!(updated.reply_to.as_deref(), Some("r@example.com"));

        delete_identity(&pool, created.id).await.unwrap();
        assert!(delete_identity(&pool, created.id).await.is_err());
        assert!(list_identities(&pool).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn rejects_invalid_identities() {
        let pool = test_pool().await;
        let template = insert_snippet(&pool, snippet(SnippetKind::Template, "t"))
            .await
            .unwrap();
        for invalid in [
            identity("not-an-address", false),
            IdentityInput {
                reply_to: Some("nope".into()),
                ..identity("a@example.com", false)
            },
            IdentityInput {
                display_name: "A\r\nBcc: x@example.com".into(),
                ..identity("a@example.com", false)
            },
            IdentityInput {
                signature_id: Some(template.id),
                ..identity("a@example.com", false)
            },
        ] {
            assert!(insert_identity(&pool, invalid).await.is_err());
        }
        assert!(list_identities(&pool).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn creates_replaces_and_deletes_snippets_and_signatures() {
        let pool = test_pool().await;
        let signature = insert_snippet(
            &pool,
            SnippetInput {
                html: "<b>Ayşe</b>".into(),
                plain: "Ayşe".into(),
                shortcut: Some("/sig".into()),
                ..snippet(SnippetKind::Signature, "Work")
            },
        )
        .await
        .unwrap();
        // Names are unique per kind; shortcuts are unique across kinds.
        insert_snippet(&pool, snippet(SnippetKind::Template, "Work"))
            .await
            .unwrap();
        for invalid in [
            snippet(SnippetKind::Signature, "Work"),
            snippet(SnippetKind::Template, " "),
            SnippetInput {
                shortcut: Some("/sig".into()),
                ..snippet(SnippetKind::Template, "Other")
            },
            SnippetInput {
                shortcut: Some("two words".into()),
                ..snippet(SnippetKind::Template, "Other")
            },
        ] {
            assert!(insert_snippet(&pool, invalid).await.is_err());
        }
        assert_eq!(list_snippets(&pool).await.unwrap().len(), 2);

        let renamed = replace_snippet(&pool, signature.id, snippet(SnippetKind::Signature, "Home"))
            .await
            .unwrap();
        assert_eq!((renamed.name.as_str(), renamed.shortcut), ("Home", None));

        delete_snippet(&pool, signature.id).await.unwrap();
        assert!(delete_snippet(&pool, signature.id).await.is_err());
        assert_eq!(list_snippets(&pool).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn identities_drop_a_signature_that_goes_away() {
        let pool = test_pool().await;
        for delete in [true, false] {
            let signature = insert_snippet(&pool, snippet(SnippetKind::Signature, "s"))
                .await
                .unwrap();
            let owner = insert_identity(
                &pool,
                IdentityInput {
                    signature_id: Some(signature.id),
                    ..identity("a@example.com", false)
                },
            )
            .await
            .unwrap();
            assert_eq!(owner.signature_id, Some(signature.id));

            if delete {
                delete_snippet(&pool, signature.id).await.unwrap();
            } else {
                let change = snippet(SnippetKind::Template, "now a template");
                replace_snippet(&pool, signature.id, change).await.unwrap();
            }
            let identities = list_identities(&pool).await.unwrap();
            assert!(identities.iter().all(|i| i.signature_id.is_none()));
        }
    }

    #[test]
    fn routes_do_not_conflict() {
        let _ = routes();
    }
}
