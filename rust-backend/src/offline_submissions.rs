//! Idempotent compose submissions.
//!
//! The compose surfaces send a `submission_id` with every send/forward. A
//! retry after an ambiguous failure (the server committed, the response was
//! lost) carries the same id, and must not queue a second message. The table
//! is created lazily, not in `db::init_user_db`, so fresh user databases keep
//! their page slack for the storage VACUUM test.

use sqlx::{SqliteConnection, SqlitePool};

/// How long a submission id is remembered after it was queued.
const RETENTION_SECONDS: i64 = 7 * 24 * 60 * 60;
/// Longest id accepted. The frontend sends a UUID, optionally with `:<index>`.
const MAX_ID_LEN: usize = 128;

pub(crate) async fn ensure_table(pool: &SqlitePool) -> Result<(), sqlx::Error> {
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS offline_submissions (
            submission_id TEXT PRIMARY KEY,
            queue_id INTEGER,
            outbox_id INTEGER,
            created_at INTEGER NOT NULL
        )",
    )
    .execute(pool)
    .await?;
    Ok(())
}

/// The submission id carried in an action payload, if it is usable.
pub(crate) fn submission_id(payload: &serde_json::Value) -> Option<String> {
    payload
        .get("submission_id")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= MAX_ID_LEN)
        .map(ToString::to_string)
}

/// Claims `id` inside the caller's write transaction.
///
/// Returns `Some(queue_id)` of the original submission when `id` was already
/// queued and that queue row still exists; the caller must then skip its
/// inserts. A claim whose queue row is gone (for example a cancelled
/// scheduled send) is released, so the user can send that message again.
pub(crate) async fn claim(
    connection: &mut SqliteConnection,
    id: &str,
) -> Result<Option<i64>, sqlx::Error> {
    sqlx::query(
        "DELETE FROM offline_submissions
         WHERE submission_id = ?
           AND (queue_id IS NULL OR queue_id NOT IN (SELECT id FROM offline_sync_queue))",
    )
    .bind(id)
    .execute(&mut *connection)
    .await?;
    let inserted = sqlx::query(
        "INSERT INTO offline_submissions (submission_id, created_at) VALUES (?, ?)
         ON CONFLICT(submission_id) DO NOTHING",
    )
    .bind(id)
    .bind(chrono::Utc::now().timestamp())
    .execute(&mut *connection)
    .await?;
    if inserted.rows_affected() > 0 {
        return Ok(None);
    }
    sqlx::query_scalar("SELECT queue_id FROM offline_submissions WHERE submission_id = ?")
        .bind(id)
        .fetch_one(&mut *connection)
        .await
}

/// Links a freshly claimed id to the rows it created.
pub(crate) async fn record(
    connection: &mut SqliteConnection,
    id: &str,
    queue_id: i64,
    outbox_id: Option<i64>,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE offline_submissions SET queue_id = ?, outbox_id = ? WHERE submission_id = ?",
    )
    .bind(queue_id)
    .bind(outbox_id)
    .bind(id)
    .execute(&mut *connection)
    .await?;
    Ok(())
}

/// Forgets ids older than the retention window. A no-op until the table
/// exists, so the queue tick never creates it.
pub(crate) async fn prune_expired(pool: &SqlitePool) -> Result<(), sqlx::Error> {
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'offline_submissions')",
    )
    .fetch_one(pool)
    .await?;
    if !exists {
        return Ok(());
    }
    sqlx::query("DELETE FROM offline_submissions WHERE created_at < ?")
        .bind(chrono::Utc::now().timestamp() - RETENTION_SECONDS)
        .execute(pool)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn submission_id_is_trimmed_and_bounded() {
        assert_eq!(
            submission_id(&json!({ "submission_id": "  abc:1 " })).as_deref(),
            Some("abc:1")
        );
        assert_eq!(submission_id(&json!({ "submission_id": "   " })), None);
        assert_eq!(submission_id(&json!({ "submission_id": 7 })), None);
        assert_eq!(
            submission_id(&json!({ "submission_id": "x".repeat(MAX_ID_LEN + 1) })),
            None
        );
        assert_eq!(submission_id(&json!({})), None);
    }

    #[tokio::test]
    async fn prune_removes_only_expired_ids_and_tolerates_a_missing_table() {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        prune_expired(&pool).await.unwrap();
        ensure_table(&pool).await.unwrap();
        let now = chrono::Utc::now().timestamp();
        sqlx::query(
            "INSERT INTO offline_submissions (submission_id, queue_id, created_at)
             VALUES ('old', 1, ?), ('fresh', 2, ?)",
        )
        .bind(now - RETENTION_SECONDS - 60)
        .bind(now)
        .execute(&pool)
        .await
        .unwrap();
        prune_expired(&pool).await.unwrap();
        let left: Vec<String> = sqlx::query_scalar("SELECT submission_id FROM offline_submissions")
            .fetch_all(&pool)
            .await
            .unwrap();
        assert_eq!(left, vec!["fresh".to_string()]);
    }
}
