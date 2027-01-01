//! Account-local raw message cache. Byte counts measure blob contents, not disk space.

use std::sync::Arc;

use axum::{
    extract::{Path, State},
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqliteConnection, SqlitePool};

use crate::{db, error::AppError, mail_routes::MailAppState, offline_drafts};

// The cache has no last-read timestamp. Use the same age as storage purges,
// falling back to insertion time when the message date could not be parsed.
const DATE_MS: &str = "COALESCE(NULLIF(date_ms, 0), unixepoch(created_at) * 1000)";
const DAY_MS: i64 = 86_400_000;

#[derive(Serialize)]
struct Budget {
    cached_raw_bytes: i64,
    message_count: i64,
    oldest_date_ms: Option<i64>,
    newest_date_ms: Option<i64>,
    largest_messages: Vec<CachedMessage>,
}

#[derive(FromRow, Serialize)]
struct CachedMessage {
    uid: String,
    mailbox: String,
    subject: String,
    sender: String,
    date_ms: Option<i64>,
    raw_bytes: i64,
}

#[derive(Deserialize)]
struct EvictOptions {
    target_max_bytes: u64,
    preserve_starred: bool,
    preserve_recent_days: u32,
}

#[derive(Serialize)]
struct EvictResult {
    evicted_count: u64,
    bytes_reclaimed: i64,
    remaining_bytes: i64,
}

async fn read_budget(pool: &SqlitePool) -> Result<Budget, AppError> {
    let mut snapshot = pool.begin().await?;
    let (cached_raw_bytes, message_count, oldest_date_ms, newest_date_ms) =
        sqlx::query_as(&format!(
            "SELECT COALESCE(SUM(length(raw_rfc822)), 0), COUNT(*), MIN({DATE_MS}), MAX({DATE_MS})
             FROM local_mail_cache WHERE raw_rfc822 IS NOT NULL"
        ))
        .fetch_one(&mut *snapshot)
        .await?;
    let largest_messages = sqlx::query_as(&format!(
        "SELECT uid, folder AS mailbox, COALESCE(subject, '') AS subject,
                COALESCE(NULLIF(sender_address, ''), sender_name, '') AS sender,
                {DATE_MS} AS date_ms, length(raw_rfc822) AS raw_bytes
         FROM local_mail_cache WHERE raw_rfc822 IS NOT NULL
         ORDER BY raw_bytes DESC, id DESC LIMIT 20"
    ))
    .fetch_all(&mut *snapshot)
    .await?;
    snapshot.commit().await?;
    Ok(Budget {
        cached_raw_bytes,
        message_count,
        oldest_date_ms,
        newest_date_ms,
        largest_messages,
    })
}

async fn raw_bytes(conn: &mut SqliteConnection) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar("SELECT COALESCE(SUM(length(raw_rfc822)), 0) FROM local_mail_cache")
        .fetch_one(conn)
        .await
}

async fn draft_folders(conn: &mut SqliteConnection) -> Result<String, sqlx::Error> {
    let entries = db::cached_mailbox_entries(conn).await?;
    let mut folders: Vec<String> =
        sqlx::query_scalar("SELECT DISTINCT folder FROM local_mail_cache")
            .fetch_all(conn)
            .await?;
    folders.retain(|folder| {
        offline_drafts::is_drafts_mailbox_name(folder)
            || entries
                .iter()
                .any(|entry| entry.name == *folder && entry.role.as_deref() == Some("drafts"))
    });
    serde_json::to_string(&folders).map_err(|err| sqlx::Error::Encode(Box::new(err)))
}

async fn evict(
    pool: &SqlitePool,
    options: EvictOptions,
    now_ms: i64,
) -> Result<EvictResult, AppError> {
    let cutoff = now_ms - i64::from(options.preserve_recent_days) * DAY_MS;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let before = raw_bytes(&mut tx).await?;
    let target = i64::try_from(options.target_max_bytes).unwrap_or(i64::MAX);
    if before <= target {
        tx.commit().await?;
        return Ok(EvictResult {
            evicted_count: 0,
            bytes_reclaimed: 0,
            remaining_bytes: before,
        });
    }

    // As in storage_routes, keep local-only copies, drafts and sources of queued
    // operations. Protected bytes count against the budget even if it is unreachable.
    let drafts = draft_folders(&mut tx).await?;
    // Select the shortest oldest-first prefix that covers the excess, including
    // the blob that crosses the target. Only lengths and keys enter the sort.
    let evicted_count = sqlx::query(&format!(
        "WITH candidates AS (
             SELECT m.id, {DATE_MS} AS message_date_ms, length(m.raw_rfc822) AS raw_bytes
             FROM local_mail_cache AS m
             WHERE length(m.raw_rfc822) > 0 AND {DATE_MS} < ?
               AND (NOT ? OR COALESCE(m.flagged, 0) = 0)
               AND m.uid_validity > 0 AND CAST(m.uid AS INTEGER) BETWEEN 1 AND 4294967295
               AND m.uid = CAST(CAST(m.uid AS INTEGER) AS TEXT)
               AND m.draft_send_options IS NULL
               AND m.folder NOT IN (SELECT value FROM json_each(?))
               AND m.id NOT IN (
                   SELECT source.id FROM offline_sync_queue q
                   JOIN local_mail_cache source
                     ON source.uid = q.target_uid AND source.folder = q.target_folder
                    AND (q.uid_validity IS NULL OR q.uid_validity = source.uid_validity)
                   WHERE q.status IN ('pending', 'processing', 'failed')
               )
         ), ranked AS (
             SELECT id, SUM(raw_bytes) OVER (
                 ORDER BY message_date_ms, raw_bytes DESC, id ROWS UNBOUNDED PRECEDING
             ) - raw_bytes AS bytes_before
             FROM candidates
         )
         UPDATE local_mail_cache SET raw_rfc822 = NULL
         WHERE id IN (SELECT id FROM ranked WHERE bytes_before < ?)"
    ))
    .bind(cutoff)
    .bind(options.preserve_starred)
    .bind(drafts)
    .bind(before - target)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    let remaining_bytes = raw_bytes(&mut tx).await?;
    tx.commit().await?;
    Ok(EvictResult {
        evicted_count,
        bytes_reclaimed: before - remaining_bytes,
        remaining_bytes,
    })
}

async fn budget(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<Budget>, AppError> {
    let pool = db::get_existing_user_db_pool(&state._db, account_id).await?;
    Ok(Json(read_budget(&pool).await?))
}

async fn evict_local(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(options): Json<EvictOptions>,
) -> Result<Json<EvictResult>, AppError> {
    let pool = db::get_existing_user_db_pool(&state._db, account_id).await?;
    Ok(Json(
        evict(&pool, options, chrono::Utc::now().timestamp_millis()).await?,
    ))
}

pub fn routes() -> Router<Arc<MailAppState>> {
    Router::new()
        .route("/api/storage/{account_id}/budget", get(budget))
        .route("/api/storage/{account_id}/evict-local", post(evict_local))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const NOW: i64 = 100 * DAY_MS;

    async fn database() -> SqlitePool {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        db::init_user_db(&pool).await.unwrap();
        pool
    }

    fn options(target_max_bytes: u64) -> EvictOptions {
        EvictOptions {
            target_max_bytes,
            preserve_starred: true,
            preserve_recent_days: 7,
        }
    }

    async fn cached_uids(pool: &SqlitePool) -> Vec<String> {
        sqlx::query_scalar(
            "SELECT uid FROM local_mail_cache WHERE raw_rfc822 IS NOT NULL ORDER BY id",
        )
        .fetch_all(pool)
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn budget_counts_only_raw_messages_and_limits_the_ranking() {
        let pool = database().await;
        let empty = read_budget(&pool).await.unwrap();
        assert_eq!((empty.cached_raw_bytes, empty.message_count), (0, 0));
        assert_eq!((empty.oldest_date_ms, empty.newest_date_ms), (None, None));
        assert!(empty.largest_messages.is_empty());

        sqlx::raw_sql(
            "INSERT INTO local_mail_cache (uid, folder, date_ms, size_bytes, plain_body)
             VALUES ('99', 'INBOX', 9999, 99999, 'body without raw');
             WITH RECURSIVE numbers(n) AS (
                 SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 22
             )
             INSERT INTO local_mail_cache (uid, folder, date_ms, raw_rfc822, size_bytes)
             SELECT n, 'Archive', n * 100, zeroblob(n), 1000 - n FROM numbers;",
        )
        .execute(&pool)
        .await
        .unwrap();
        let report = read_budget(&pool).await.unwrap();
        assert_eq!(report.cached_raw_bytes, 253);
        assert_eq!(report.message_count, 22);
        assert_eq!(report.oldest_date_ms, Some(100));
        assert_eq!(report.newest_date_ms, Some(2200));
        assert_eq!(report.largest_messages.len(), 20);
        for (rank, message) in report.largest_messages.iter().enumerate() {
            assert_eq!(message.raw_bytes, 22 - rank as i64);
            assert_eq!(message.uid, message.raw_bytes.to_string());
            assert_eq!(message.mailbox, "Archive");
        }
    }

    #[tokio::test]
    async fn evicts_oldest_first_breaks_ties_by_size_and_stops_at_budget() {
        let pool = database().await;
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, folder, uid_validity, date_ms, raw_rfc822)
             VALUES ('1', 'INBOX', 9, 300, zeroblob(100)),
                    ('2', 'INBOX', 9, 200, zeroblob(10)),
                    ('3', 'INBOX', 9, 200, zeroblob(40)),
                    ('4', 'Archive', 9, 100, zeroblob(20))",
        )
        .execute(&pool)
        .await
        .unwrap();
        for target in [u64::MAX, 170] {
            let result = evict(&pool, options(target), NOW).await.unwrap();
            assert_eq!(result.evicted_count, 0);
            assert_eq!(result.bytes_reclaimed, 0);
            assert_eq!(result.remaining_bytes, 170);
        }
        let result = evict(&pool, options(110), NOW).await.unwrap();
        assert_eq!(
            serde_json::to_value(result).unwrap(),
            json!({"evicted_count": 2, "bytes_reclaimed": 60, "remaining_bytes": 110})
        );
        assert_eq!(cached_uids(&pool).await, ["1", "2"]);
        let result = evict(&pool, options(109), NOW).await.unwrap();
        assert_eq!(result.evicted_count, 1);
        assert_eq!(result.bytes_reclaimed, 10);
        assert_eq!(result.remaining_bytes, 100);
        assert_eq!(cached_uids(&pool).await, ["1"]);
    }

    #[tokio::test]
    async fn protected_bytes_can_exceed_target_and_cutoff_is_exclusive() {
        let pool = database().await;
        let cutoff = NOW - 7 * DAY_MS;
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, folder, uid_validity, date_ms, flagged, raw_rfc822)
             VALUES ('1', 'INBOX', 1, 100, 1, zeroblob(30)),
                    ('2', 'INBOX', 1, ?, 0, zeroblob(20)),
                    ('3', 'INBOX', 1, ?, 0, zeroblob(10)),
                    ('4', 'INBOX', 1, ?, 0, zeroblob(5))",
        )
        .bind(cutoff)
        .bind(NOW - 1)
        .bind(cutoff - 1)
        .execute(&pool)
        .await
        .unwrap();
        let result = evict(&pool, options(0), NOW).await.unwrap();
        assert_eq!(result.evicted_count, 1);
        assert_eq!(result.bytes_reclaimed, 5);
        assert_eq!(result.remaining_bytes, 60);
        assert_eq!(cached_uids(&pool).await, ["1", "2", "3"]);
        let retry = evict(&pool, options(0), NOW).await.unwrap();
        assert_eq!(retry.evicted_count, 0);
        assert_eq!(retry.remaining_bytes, 60);

        let allow_starred = EvictOptions {
            preserve_starred: false,
            ..options(0)
        };
        let result = evict(&pool, allow_starred, NOW).await.unwrap();
        assert_eq!(result.bytes_reclaimed, 30);
        assert_eq!(cached_uids(&pool).await, ["2", "3"]);
    }

    #[tokio::test]
    async fn clears_only_raw_and_uses_created_at_for_missing_dates() {
        let pool = database().await;
        sqlx::query(
            "INSERT INTO local_mail_cache
                (uid, folder, uid_validity, date_ms, date_value, created_at, updated_at,
                 message_id, sender_address, recipient_to, subject, seen, size_bytes,
                 plain_body, html_body, preview_snippet, raw_rfc822)
             VALUES ('1', 'INBOX', 7, 0, 'unknown', '1970-01-02', '1970-01-03',
                     '<id>', 'a@example.org', 'b@example.org', 'Hello', 1, 999,
                     'plain', '<p>plain</p>', 'preview', X'00FF01')",
        )
        .execute(&pool)
        .await
        .unwrap();
        assert_eq!(
            read_budget(&pool).await.unwrap().oldest_date_ms,
            Some(DAY_MS)
        );
        let result = evict(&pool, options(0), NOW).await.unwrap();
        assert_eq!(result.bytes_reclaimed, 3);
        assert_eq!(result.remaining_bytes, 0);
        let intact: bool = sqlx::query_scalar(
            "SELECT raw_rfc822 IS NULL AND uid_validity = 7 AND date_ms = 0
                AND date_value = 'unknown' AND created_at = '1970-01-02' AND updated_at = '1970-01-03'
                AND message_id = '<id>' AND sender_address = 'a@example.org'
                AND recipient_to = 'b@example.org' AND subject = 'Hello' AND seen = 1
                AND size_bytes = 999 AND plain_body = 'plain' AND html_body = '<p>plain</p>'
                AND preview_snippet = 'preview'
             FROM local_mail_cache WHERE uid = '1' AND folder = 'INBOX'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(intact);
    }

    #[tokio::test]
    async fn keeps_local_copies_drafts_queued_sources_and_unknown_dates() {
        let pool = database().await;
        db::cache_mailbox_entries(
            &pool,
            &[crate::mail_models::MailboxEntry {
                name: "Work in progress".into(),
                role: Some("drafts".into()),
                selectable: true,
            }],
        )
        .await
        .unwrap();
        sqlx::raw_sql(
            "INSERT INTO local_mail_cache
                (uid, folder, uid_validity, date_ms, created_at, draft_send_options, raw_rfc822)
             VALUES ('local-import-1', 'INBOX', NULL, 1, NULL, NULL, X'01'),
                    ('2', 'Drafts', 1, 1, NULL, NULL, X'02'),
                    ('3', 'Work in progress', 1, 1, NULL, NULL, X'03'),
                    ('4', 'INBOX', 1, 1, NULL, '{}', X'04'),
                    ('5', 'INBOX', 1, 1, NULL, NULL, X'05'),
                    ('6', 'INBOX', 1, 0, NULL, NULL, X'06'),
                    ('7', 'INBOX', 1, 1, NULL, NULL, X'07');
             INSERT INTO offline_sync_queue
                 (action_type, target_uid, target_folder, uid_validity, status)
             VALUES ('move', '5', 'INBOX', NULL, 'pending'),
                    ('move', '7', 'INBOX', 2, 'failed'),
                    ('move', '7', 'INBOX', 1, 'done');",
        )
        .execute(&pool)
        .await
        .unwrap();
        let result = evict(&pool, options(0), NOW).await.unwrap();
        assert_eq!(result.evicted_count, 1);
        assert_eq!(result.remaining_bytes, 6);
        assert_eq!(
            cached_uids(&pool).await,
            ["local-import-1", "2", "3", "4", "5", "6"]
        );
    }
}
