//! Per-account reading list. POST adds a message, or sets its completion
//! state when `done` is supplied. DELETE takes the message key as query parameters.

use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    routing::get,
    Json, Router,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sqlx::{Acquire, Sqlite, SqlitePool};

use crate::{db, error::AppError, mail_models::mailbox_identity, mail_routes::MailAppState};

pub fn routes() -> Router<Arc<MailAppState>> {
    Router::new().route(
        "/api/reading-queue/{account_id}",
        get(list).post(save).delete(remove),
    )
}

#[derive(Serialize, sqlx::FromRow)]
struct ReadingItem {
    mailbox: String,
    uid: String,
    uid_validity: u32,
    subject: String,
    sender: String,
    /// Milliseconds since the Unix epoch.
    added_at: i64,
    done: bool,
}

#[derive(Serialize)]
struct ReadingQueue {
    items: Vec<ReadingItem>,
}

#[derive(Deserialize)]
struct MessageKey {
    mailbox: String,
    uid: String,
    uid_validity: Option<u32>,
}

impl MessageKey {
    fn validate(&self) -> Result<(&str, String, u32), AppError> {
        if self.mailbox.trim().is_empty() {
            return Err(AppError::BadRequest("A mailbox is required.".into()));
        }
        let uid = self
            .uid
            .parse::<u32>()
            .ok()
            .filter(|&uid| uid > 0)
            .ok_or_else(|| AppError::BadRequest("A positive message UID is required.".into()))?;
        let uid_validity = self
            .uid_validity
            .filter(|&value| value > 0)
            .ok_or_else(|| {
                AppError::BadRequest("A known, positive uid_validity is required.".into())
            })?;
        Ok((
            mailbox_identity(&self.mailbox),
            uid.to_string(),
            uid_validity,
        ))
    }
}

#[derive(Deserialize)]
struct SaveItem {
    #[serde(flatten)]
    key: MessageKey,
    #[serde(default)]
    subject: String,
    #[serde(default)]
    sender: String,
    done: Option<bool>,
}

async fn queue_pool(state: &MailAppState, account_id: i64) -> Result<SqlitePool, AppError> {
    let pool = db::get_existing_user_db_pool(&state._db, account_id).await?;
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS reading_queue (
            mailbox TEXT NOT NULL,
            uid TEXT NOT NULL,
            uid_validity INTEGER NOT NULL CHECK (uid_validity BETWEEN 1 AND 4294967295),
            subject TEXT NOT NULL,
            sender TEXT NOT NULL,
            added_at INTEGER NOT NULL,
            done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
            PRIMARY KEY (mailbox, uid, uid_validity)
        )",
    )
    .execute(&pool)
    .await?;
    Ok(pool)
}

/// Accept either the account pool or a connection in the folder rename transaction.
/// An unused queue stays uncreated. Let key collisions abort the rename.
pub async fn rename_reading_queue_mailbox<'a>(
    pool: impl Acquire<'a, Database = Sqlite>,
    old_mailbox: &str,
    new_mailbox: &str,
) -> Result<(), sqlx::Error> {
    let mut connection = pool.acquire().await?;
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'reading_queue')",
    )
    .fetch_one(&mut *connection)
    .await?;
    if exists {
        sqlx::query("UPDATE reading_queue SET mailbox = ? WHERE mailbox = ?")
            .bind(mailbox_identity(new_mailbox))
            .bind(mailbox_identity(old_mailbox))
            .execute(&mut *connection)
            .await?;
    }
    Ok(())
}

async fn list(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<ReadingQueue>, AppError> {
    let pool = queue_pool(&state, account_id).await?;
    let items = sqlx::query_as::<_, ReadingItem>(
        "SELECT mailbox, uid, uid_validity, subject, sender, added_at, done
         FROM reading_queue ORDER BY done, added_at DESC, mailbox, uid, uid_validity",
    )
    .fetch_all(&pool)
    .await?;
    Ok(Json(ReadingQueue { items }))
}

async fn save(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(body): Json<SaveItem>,
) -> Result<StatusCode, AppError> {
    let (mailbox, uid, uid_validity) = body.key.validate()?;
    let pool = queue_pool(&state, account_id).await?;
    // A retried add must preserve the original timestamp, snapshot and completion state.
    sqlx::query(
        "INSERT INTO reading_queue (mailbox, uid, uid_validity, subject, sender, added_at, done)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(mailbox, uid, uid_validity) DO UPDATE SET done = excluded.done
         WHERE ?",
    )
    .bind(mailbox)
    .bind(uid)
    .bind(uid_validity)
    .bind(body.subject)
    .bind(body.sender)
    .bind(Utc::now().timestamp_millis())
    .bind(body.done.unwrap_or(false))
    .bind(body.done.is_some())
    .execute(&pool)
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn remove(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Query(key): Query<MessageKey>,
) -> Result<StatusCode, AppError> {
    let (mailbox, uid, uid_validity) = key.validate()?;
    let pool = queue_pool(&state, account_id).await?;
    sqlx::query("DELETE FROM reading_queue WHERE mailbox = ? AND uid = ? AND uid_validity = ?")
        .bind(mailbox)
        .bind(uid)
        .bind(uid_validity)
        .execute(&pool)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::{to_bytes, Body},
        http::Request,
        response::Response,
    };
    use serde_json::{json, Value};
    use tower::ServiceExt;

    const QUEUE: &str = "/api/reading-queue/1";

    async fn setup(dir: &tempfile::TempDir) -> (Router, SqlitePool) {
        // Keep tests independent of the OS keychain.
        std::fs::write(
            dir.path().join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let db = Arc::new(
            db::AppState::initialize(Some(dir.path().to_path_buf()))
                .await
                .unwrap(),
        );
        let general = db.require_general_pool().await.unwrap();
        sqlx::query("INSERT INTO accounts (account_id) VALUES (1), (2)")
            .execute(&general)
            .await
            .unwrap();
        let pool = db::get_user_db_pool(&db, 1).await.unwrap();
        let state = Arc::new(MailAppState {
            _db: db,
            imap: Arc::new(crate::imap_session::ImapState::new()),
            sync_locks: Default::default(),
        });
        (routes().with_state(state), pool)
    }

    async fn request(router: &Router, method: &str, uri: &str, body: Value) -> Response {
        let request = Request::builder()
            .method(method)
            .uri(uri)
            .header("content-type", "application/json")
            .body(if body.is_null() {
                Body::empty()
            } else {
                Body::from(body.to_string())
            })
            .unwrap();
        router.clone().oneshot(request).await.unwrap()
    }

    async fn post(router: &Router, body: Value) {
        let response = request(router, "POST", QUEUE, body).await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
    }

    async fn items(router: &Router, uri: &str) -> Vec<Value> {
        let response = request(router, "GET", uri, Value::Null).await;
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        body["items"].as_array().unwrap().clone()
    }

    #[tokio::test]
    async fn duplicate_add_and_completion_changes_preserve_the_original_item() {
        let dir = tempfile::tempdir().unwrap();
        let (router, _) = setup(&dir).await;
        let mut message = json!({
            "mailbox": "inbox", "uid": "42", "uid_validity": 7,
            "subject": "Read later", "sender": "sender@example.com"
        });
        post(&router, message.clone()).await;
        let first = items(&router, QUEUE).await;
        assert_eq!(first.len(), 1);
        let added_at = first[0]["added_at"].as_i64().unwrap();
        assert!(added_at > 0);
        message["mailbox"] = json!("INBOX");
        message["added_at"] = json!(added_at);
        message["done"] = json!(false);
        assert_eq!(first[0], message);
        assert!(items(&router, "/api/reading-queue/2").await.is_empty());

        let key = json!({"mailbox": "INBOX", "uid": "42", "uid_validity": 7});
        post(&router, key.clone()).await;
        assert_eq!(items(&router, QUEUE).await, first);
        for done in [true, false] {
            let mut change = key.clone();
            change["done"] = json!(done);
            post(&router, change).await;
            post(&router, key.clone()).await;
            message["done"] = json!(done);
            assert_eq!(items(&router, QUEUE).await, vec![message.clone()]);
        }
    }

    #[tokio::test]
    async fn remove_only_matches_the_exact_mailbox_uid_and_generation() {
        let dir = tempfile::tempdir().unwrap();
        let (router, _) = setup(&dir).await;
        for (mailbox, uid, validity) in [
            ("INBOX", "42", 7),
            ("INBOX", "42", 8),
            ("INBOX", "43", 7),
            ("Archive", "42", 7),
        ] {
            post(
                &router,
                json!({"mailbox": mailbox, "uid": uid, "uid_validity": validity}),
            )
            .await;
        }
        let mut expected = items(&router, QUEUE).await;
        assert_eq!(expected.len(), 4);
        expected.retain(|row| {
            row["mailbox"] != "INBOX" || row["uid"] != "42" || row["uid_validity"] != 7
        });
        assert_eq!(expected.len(), 3);
        let uri = "/api/reading-queue/1?mailbox=inbox&uid=42&uid_validity=7";
        for _ in 0..2 {
            let response = request(&router, "DELETE", uri, Value::Null).await;
            assert_eq!(response.status(), StatusCode::NO_CONTENT);
            assert_eq!(items(&router, QUEUE).await, expected);
        }
    }

    #[tokio::test]
    async fn rejects_unknown_or_zero_uid_validity_and_invalid_keys() {
        let dir = tempfile::tempdir().unwrap();
        let (router, _) = setup(&dir).await;
        for body in [
            json!({"mailbox": "INBOX", "uid": "42"}),
            json!({"mailbox": "INBOX", "uid": "42", "uid_validity": null}),
            json!({"mailbox": "INBOX", "uid": "42", "uid_validity": 0, "done": true}),
            json!({"mailbox": " ", "uid": "42", "uid_validity": 7}),
            json!({"mailbox": "INBOX", "uid": "0", "uid_validity": 7}),
        ] {
            let response = request(&router, "POST", QUEUE, body).await;
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        }
        let uri = "/api/reading-queue/1?mailbox=INBOX&uid=42";
        let response = request(&router, "DELETE", uri, Value::Null).await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert!(items(&router, QUEUE).await.is_empty());
    }

    #[tokio::test]
    async fn rename_skips_unused_queues_and_preserves_message_details() {
        let dir = tempfile::tempdir().unwrap();
        let (router, pool) = setup(&dir).await;
        rename_reading_queue_mailbox(&pool, "Work", "Saved")
            .await
            .unwrap();
        let count: i64 =
            sqlx::query_scalar("SELECT count(*) FROM sqlite_master WHERE name = 'reading_queue'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(count, 0);

        for mailbox in ["Work", "work"] {
            post(
                &router,
                json!({
                    "mailbox": mailbox, "uid": "1", "uid_validity": 9,
                    "done": true, "subject": "Report", "sender": "Alex"
                }),
            )
            .await;
        }
        let mut expected = items(&router, QUEUE).await;
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
        rename_reading_queue_mailbox(&mut *tx, "Work", "Saved")
            .await
            .unwrap();
        tx.rollback().await.unwrap();
        assert_eq!(items(&router, QUEUE).await, expected);

        rename_reading_queue_mailbox(&pool, "Work", "Saved")
            .await
            .unwrap();
        let renamed = expected
            .iter_mut()
            .find(|item| item["mailbox"] == "Work")
            .unwrap();
        renamed["mailbox"] = json!("Saved");
        assert_eq!(items(&router, QUEUE).await, expected);
    }
}
