//! Private notes live only in the encrypted account database.
//! GET lists notes with an `orphaned` flag, optionally filtered by the full
//! (mailbox, uid, uid_validity) query. PUT takes that key and a body as JSON.
//! DELETE requires the full key in the query or an explicit `?purge_orphans=true`.

use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    http::{header, StatusCode},
    response::IntoResponse,
    routing::get,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;

use crate::{db, error::AppError, mail_models::mailbox_identity, mail_routes::MailAppState};

const MAX_BODY_CHARS: usize = 4_000;

pub fn routes() -> Router<Arc<MailAppState>> {
    Router::new().route(
        "/api/private-notes/{account_id}",
        get(get_notes).put(put_note).delete(delete_notes),
    )
}

async fn notes_pool(state: &MailAppState, account_id: i64) -> Result<SqlitePool, AppError> {
    let profile = state._db.ensure_ready(false).await?;
    if profile.crypto.is_none() {
        return Err(AppError::KeyringUnavailable(
            "Private notes require an encrypted profile.".into(),
        ));
    }
    let pool = db::get_existing_user_db_pool(&state._db, account_id).await?;
    ensure_table(&pool).await?;
    Ok(pool)
}

async fn ensure_table(pool: &SqlitePool) -> Result<(), AppError> {
    // Cache eviction must leave the note recoverable until an explicit purge.
    // SQLite length(TEXT) stops at NUL, so exclude it in both validation layers.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS private_notes (
            mailbox TEXT NOT NULL,
            uid TEXT NOT NULL,
            uid_validity INTEGER NOT NULL CHECK (uid_validity BETWEEN 1 AND 4294967295),
            body TEXT NOT NULL CHECK (instr(body, char(0)) = 0 AND length(body) <= 4000),
            PRIMARY KEY (mailbox, uid, uid_validity)
        ) STRICT, WITHOUT ROWID",
    )
    .execute(pool)
    .await?;
    Ok(())
}

#[derive(Deserialize)]
struct NoteKey {
    mailbox: String,
    uid: String,
    uid_validity: i64,
}

impl NoteKey {
    fn validate(&self) -> Result<(), AppError> {
        if self.mailbox.trim().is_empty()
            || self.mailbox.contains('\0')
            || !self.uid.parse::<u32>().is_ok_and(|uid| uid > 0)
            || !(1..=i64::from(u32::MAX)).contains(&self.uid_validity)
        {
            return Err(AppError::BadRequest(
                "A mailbox, positive UID and positive UIDVALIDITY are required.".into(),
            ));
        }
        Ok(())
    }
}

#[derive(Deserialize)]
struct NoteWrite {
    #[serde(flatten)]
    key: NoteKey,
    body: String,
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct NoteQuery {
    mailbox: Option<String>,
    uid: Option<String>,
    uid_validity: Option<i64>,
    #[serde(default)]
    purge_orphans: bool,
}

impl NoteQuery {
    // Never let an incomplete message lookup fall back to an account-wide list.
    fn key(self) -> Result<Option<NoteKey>, AppError> {
        match (self.mailbox, self.uid, self.uid_validity) {
            (None, None, None) => Ok(None),
            (Some(mailbox), Some(uid), Some(uid_validity)) => {
                let key = NoteKey {
                    mailbox,
                    uid,
                    uid_validity,
                };
                key.validate()?;
                Ok(Some(key))
            }
            _ => Err(AppError::BadRequest("Incomplete private note key.".into())),
        }
    }
}

#[derive(Serialize, sqlx::FromRow)]
struct PrivateNote {
    mailbox: String,
    uid: String,
    uid_validity: i64,
    body: String,
    orphaned: bool,
}

#[derive(Serialize)]
struct NoteList {
    notes: Vec<PrivateNote>,
}

// Re-evaluate the same predicate at deletion time, even if the cache has
// changed since GET. A reused UID or an unknown cache generation is no match.
const ORPHANED: &str = "NOT EXISTS (
    SELECT 1 FROM local_mail_cache AS cache
    WHERE cache.folder = private_notes.mailbox
      AND cache.uid = private_notes.uid
      AND cache.uid_validity = private_notes.uid_validity
)";

async fn list_notes(pool: &SqlitePool, query: NoteQuery) -> Result<Vec<PrivateNote>, AppError> {
    if query.purge_orphans {
        return Err(AppError::BadRequest("Purging requires DELETE.".into()));
    }
    let select = format!(
        "SELECT mailbox, uid, uid_validity, body, {ORPHANED} AS orphaned FROM private_notes"
    );
    let notes = match query.key()? {
        Some(key) => {
            sqlx::query_as::<_, PrivateNote>(&format!(
                "{select} WHERE mailbox = ? AND uid = ? AND uid_validity = ?"
            ))
            .bind(mailbox_identity(&key.mailbox))
            .bind(&key.uid)
            .bind(key.uid_validity)
            .fetch_all(pool)
            .await?
        }
        None => {
            sqlx::query_as::<_, PrivateNote>(&format!(
                "{select} ORDER BY mailbox, uid, uid_validity"
            ))
            .fetch_all(pool)
            .await?
        }
    };
    Ok(notes)
}

async fn upsert_note(pool: &SqlitePool, input: NoteWrite) -> Result<(), AppError> {
    let NoteWrite { key, body } = input;
    key.validate()?;
    if body.contains('\0') || body.chars().count() > MAX_BODY_CHARS {
        return Err(AppError::BadRequest(
            "Private notes allow up to 4,000 characters and no NUL characters.".into(),
        ));
    }
    sqlx::query(
        "INSERT INTO private_notes (mailbox, uid, uid_validity, body)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (mailbox, uid, uid_validity) DO UPDATE SET body = excluded.body",
    )
    .bind(mailbox_identity(&key.mailbox))
    .bind(&key.uid)
    .bind(key.uid_validity)
    .bind(body)
    .execute(pool)
    .await?;
    Ok(())
}

async fn remove_notes(pool: &SqlitePool, query: NoteQuery) -> Result<(), AppError> {
    match (query.purge_orphans, query.key()?) {
        (false, Some(key)) => {
            sqlx::query(
                "DELETE FROM private_notes WHERE mailbox = ? AND uid = ? AND uid_validity = ?",
            )
            .bind(mailbox_identity(&key.mailbox))
            .bind(&key.uid)
            .bind(key.uid_validity)
            .execute(pool)
            .await?;
        }
        (true, None) => {
            sqlx::query(&format!("DELETE FROM private_notes WHERE {ORPHANED}"))
                .execute(pool)
                .await?;
        }
        _ => {
            return Err(AppError::BadRequest(
                "Specify either one private note key or purge_orphans=true.".into(),
            ))
        }
    }
    Ok(())
}

async fn get_notes(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Query(query): Query<NoteQuery>,
) -> Result<impl IntoResponse, AppError> {
    let pool = notes_pool(&state, account_id).await?;
    let notes = list_notes(&pool, query).await?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(NoteList { notes }),
    ))
}

async fn put_note(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(input): Json<NoteWrite>,
) -> Result<StatusCode, AppError> {
    let pool = notes_pool(&state, account_id).await?;
    upsert_note(&pool, input).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn delete_notes(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Query(query): Query<NoteQuery>,
) -> Result<StatusCode, AppError> {
    let pool = notes_pool(&state, account_id).await?;
    remove_notes(&pool, query).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::Body,
        http::{Method, Request},
    };
    use sqlx::sqlite::SqlitePoolOptions;
    use tower::ServiceExt;

    async fn memory_pool() -> SqlitePool {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::query(
            "CREATE TABLE local_mail_cache (
                uid TEXT NOT NULL, folder TEXT NOT NULL, uid_validity INTEGER,
                UNIQUE (uid, folder)
            )",
        )
        .execute(&pool)
        .await
        .unwrap();
        ensure_table(&pool).await.unwrap();
        pool
    }

    fn write(mailbox: &str, uid: &str, uid_validity: i64, body: &str) -> NoteWrite {
        NoteWrite {
            key: NoteKey {
                mailbox: mailbox.into(),
                uid: uid.into(),
                uid_validity,
            },
            body: body.into(),
        }
    }

    fn lookup(uid_validity: i64) -> NoteQuery {
        NoteQuery {
            mailbox: Some("INBOX".into()),
            uid: Some("42".into()),
            uid_validity: Some(uid_validity),
            ..Default::default()
        }
    }

    async fn all(pool: &SqlitePool) -> Vec<PrivateNote> {
        list_notes(pool, NoteQuery::default()).await.unwrap()
    }

    #[tokio::test]
    async fn upsert_and_delete_are_scoped_to_one_message_and_account() {
        let pool = memory_pool().await;
        assert!(all(&pool).await.is_empty());
        for input in [
            write("INBOX", "42", 7, "first"),
            write("INBOX", "43", 7, "other UID"),
            write("Archive", "42", 7, "other mailbox"),
            write("inbox", "42", 7, "  edited\n"),
        ] {
            upsert_note(&pool, input).await.unwrap();
        }
        ensure_table(&pool).await.unwrap();
        assert_eq!(all(&pool).await.len(), 3);
        let notes = list_notes(&pool, lookup(7)).await.unwrap();
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].body, "  edited\n");
        let other = memory_pool().await;
        assert!(all(&other).await.is_empty());

        remove_notes(&pool, lookup(7)).await.unwrap();
        remove_notes(&pool, lookup(7)).await.unwrap();
        assert!(list_notes(&pool, lookup(7)).await.unwrap().is_empty());
        let remaining = all(&pool).await;
        assert_eq!(remaining.len(), 2);
        assert_eq!(remaining[0].mailbox, "Archive");
        assert_eq!(remaining[1].uid, "43");
    }

    #[tokio::test]
    async fn reused_uid_never_reads_updates_or_deletes_another_generation() {
        let pool = memory_pool().await;
        upsert_note(&pool, write("INBOX", "42", 7, "old"))
            .await
            .unwrap();
        assert!(list_notes(&pool, lookup(8)).await.unwrap().is_empty());
        remove_notes(&pool, lookup(8)).await.unwrap();
        upsert_note(&pool, write("INBOX", "42", 8, "new"))
            .await
            .unwrap();
        sqlx::query("INSERT INTO local_mail_cache VALUES ('42', 'INBOX', 8)")
            .execute(&pool)
            .await
            .unwrap();
        let old = list_notes(&pool, lookup(7)).await.unwrap();
        assert_eq!(old.len(), 1);
        assert_eq!(old[0].body, "old");
        assert!(old[0].orphaned);
        let new = list_notes(&pool, lookup(8)).await.unwrap();
        assert_eq!(new.len(), 1);
        assert_eq!(new[0].body, "new");
        assert!(!new[0].orphaned);
        remove_notes(&pool, lookup(7)).await.unwrap();
        let remaining = all(&pool).await;
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].uid_validity, 8);
    }

    #[tokio::test]
    async fn purge_rechecks_the_exact_cache_identity_at_delete_time() {
        let pool = memory_pool().await;
        for uid in ["1", "2", "3", "4", "5"] {
            upsert_note(&pool, write("INBOX", uid, 7, "note"))
                .await
                .unwrap();
        }
        sqlx::query(
            "INSERT INTO local_mail_cache VALUES
             ('1', 'INBOX', 7), ('2', 'Archive', 7), ('3', 'INBOX', NULL), ('4', 'INBOX', 8)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let notes = all(&pool).await;
        assert_eq!(notes.len(), 5);
        assert!(!notes[0].orphaned);
        assert!(notes[1..].iter().all(|note| note.orphaned));

        sqlx::query("DELETE FROM local_mail_cache WHERE uid = '1'")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO local_mail_cache VALUES ('5', 'INBOX', 7)")
            .execute(&pool)
            .await
            .unwrap();
        remove_notes(
            &pool,
            NoteQuery {
                purge_orphans: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let remaining = all(&pool).await;
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].uid, "5");
        assert!(!remaining[0].orphaned);
    }

    #[tokio::test]
    async fn invalid_generations_incomplete_keys_and_ambiguous_deletes_fail_closed() {
        let pool = memory_pool().await;
        upsert_note(&pool, write("INBOX", "42", 7, "keep"))
            .await
            .unwrap();
        for generation in [-1, 0, i64::from(u32::MAX) + 1] {
            assert!(matches!(
                upsert_note(&pool, write("INBOX", "42", generation, "bad")).await,
                Err(AppError::BadRequest(_))
            ));
            assert!(list_notes(&pool, lookup(generation)).await.is_err());
            assert!(remove_notes(&pool, lookup(generation)).await.is_err());
            assert!(
                sqlx::query("INSERT INTO private_notes VALUES ('INBOX', '42', ?, 'bad')")
                    .bind(generation)
                    .execute(&pool)
                    .await
                    .is_err()
            );
        }
        let partial = || NoteQuery {
            uid_validity: None,
            ..lookup(7)
        };
        assert!(list_notes(&pool, partial()).await.is_err());
        for query in [
            partial(),
            NoteQuery::default(),
            NoteQuery {
                purge_orphans: true,
                ..lookup(7)
            },
        ] {
            assert!(remove_notes(&pool, query).await.is_err());
        }
        assert_eq!(all(&pool).await.len(), 1);
    }

    #[tokio::test]
    async fn unicode_limit_applies_to_inserts_and_updates_in_rust_and_sqlite() {
        let pool = memory_pool().await;
        let limit = "📝".repeat(4_000);
        upsert_note(&pool, write("INBOX", "42", 7, &limit))
            .await
            .unwrap();
        for invalid in [format!("{limit}a"), "before\0after".into()] {
            for uid in ["42", "43"] {
                assert!(matches!(
                    upsert_note(&pool, write("INBOX", uid, 7, &invalid)).await,
                    Err(AppError::BadRequest(_))
                ));
            }
            assert!(sqlx::query("UPDATE private_notes SET body = ?")
                .bind(&invalid)
                .execute(&pool)
                .await
                .is_err());
        }
        let notes = all(&pool).await;
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].body, limit);
    }

    #[tokio::test]
    async fn routes_refuse_plaintext_before_opening_the_account_database() {
        let directory = tempfile::tempdir().unwrap();
        std::fs::write(
            directory.path().join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let database = db::AppState::initialize(Some(directory.path().to_owned()))
            .await
            .unwrap();
        let general = database.require_general_pool().await.unwrap();
        sqlx::query(
            "INSERT INTO accounts (account_id, email_address) VALUES (1, 'user@example.test')",
        )
        .execute(&general)
        .await
        .unwrap();
        let router: Router = routes().with_state(Arc::new(MailAppState {
            _db: Arc::new(database),
            imap: Arc::new(crate::imap_session::ImapState::new()),
            sync_locks: Default::default(),
        }));
        for (method, query) in [
            (Method::GET, ""),
            (Method::PUT, ""),
            (Method::DELETE, "?mailbox=INBOX&uid=42&uid_validity=7"),
            (Method::DELETE, "?purge_orphans=true"),
        ] {
            let request = Request::builder()
                .method(method.clone())
                .uri(format!("/api/private-notes/1{query}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    r#"{"mailbox":"INBOX","uid":"42","uid_validity":7,"body":"secret"}"#,
                ))
                .unwrap();
            let response = router.clone().oneshot(request).await.unwrap();
            assert_eq!(
                response.status(),
                StatusCode::PRECONDITION_REQUIRED,
                "{method}"
            );
        }
        assert!(!directory.path().join("1.db").exists());
        general.close().await;
    }
}
