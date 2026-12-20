use std::{
    collections::HashMap,
    fs, io,
    path::{Path as FilePath, PathBuf},
    sync::Arc,
};

use axum::{
    extract::{Path, State},
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqlitePool};

use crate::{avatar, db, error::AppError, imap_session, mail_routes::MailAppState, offline_drafts};

const BODY_BYTES: &str = "COALESCE(length(CAST(plain_body AS BLOB)), 0)
                       + COALESCE(length(CAST(html_body AS BLOB)), 0)
                       + COALESCE(length(raw_rfc822), 0)";

#[derive(Serialize)]
struct StorageSummary {
    db_bytes: u64,
    avatar_cache_bytes: u64,
    total_messages: i64,
    total_attachments: u64,
    cached_body_bytes: i64,
    attachment_bytes: u64,
    folders: Vec<FolderSize>,
    largest_messages: Vec<MessageSize>,
}

#[derive(FromRow, Serialize)]
struct FolderSize {
    mailbox: String,
    message_count: i64,
    estimated_bytes: i64,
}

#[derive(FromRow, Serialize)]
struct MessageSize {
    #[serde(skip)]
    id: i64,
    uid: String,
    mailbox: String,
    subject: String,
    sender: String,
    date: String,
    estimated_bytes: i64,
    #[sqlx(skip)]
    has_attachments: bool,
}

#[derive(Default, Clone, Copy)]
struct AttachmentSize {
    count: u64,
    bytes: u64,
}

async fn summarize(pool: &SqlitePool) -> Result<StorageSummary, AppError> {
    let mut snapshot = pool.begin().await?;
    let cached_body_bytes = sqlx::query_scalar(&format!(
        "SELECT COALESCE((SELECT SUM({BODY_BYTES}) FROM local_mail_cache), 0)
              + COALESCE((SELECT SUM(COALESCE(length(CAST(body_text AS BLOB)), 0)
                                   + COALESCE(length(CAST(body_html AS BLOB)), 0)) FROM emails), 0)"
    ))
    .fetch_one(&mut *snapshot)
    .await?;
    let estimate = format!("MAX(COALESCE(size_bytes, 0), {BODY_BYTES})");
    let folders: Vec<FolderSize> = sqlx::query_as(&format!(
        "SELECT folder AS mailbox, COUNT(*) AS message_count, SUM({estimate}) AS estimated_bytes
         FROM local_mail_cache GROUP BY folder ORDER BY estimated_bytes DESC, mailbox"
    ))
    .fetch_all(&mut *snapshot)
    .await?;
    let mut largest_messages: Vec<MessageSize> = sqlx::query_as(&format!(
        "SELECT id, uid, folder AS mailbox, COALESCE(subject, '') AS subject,
                COALESCE(NULLIF(sender_address, ''), sender_name, '') AS sender,
                COALESCE(date_value, '') AS date, {estimate} AS estimated_bytes
         FROM local_mail_cache ORDER BY estimated_bytes DESC, id DESC LIMIT 20"
    ))
    .fetch_all(&mut *snapshot)
    .await?;

    // Legacy attachment rows can describe the same MIME parts as the raw cache.
    // Use those rows as a fallback and account for legacy-only attachments too.
    let legacy: Vec<(Option<i64>, i64, i64)> = sqlx::query_as(
        "WITH stored AS (
             SELECT locale_mail_ID, COUNT(*) AS count, SUM(MAX(file_size, 0)) AS bytes
             FROM attachments GROUP BY locale_mail_ID
         )
         SELECT m.id, MAX(COALESCE(e.attach_amount, 0), COALESCE(stored.count, 0)),
                COALESCE(stored.bytes, 0)
         FROM emails e
         LEFT JOIN folders f ON f.folder_id = e.folder_id
         LEFT JOIN local_mail_cache m ON m.folder = f.path_by_name
              AND m.uid = CAST(e.server_uid AS TEXT) AND COALESCE(m.uid_validity, 0) = e.uid_validity
         LEFT JOIN stored ON stored.locale_mail_ID = e.local_id
         WHERE e.attach_amount > 0 OR stored.count > 0",
    )
    .fetch_all(&mut *snapshot)
    .await?;
    let mut by_message = HashMap::new();
    let mut total = AttachmentSize::default();
    for (id, count, bytes) in legacy {
        let size = AttachmentSize {
            count: count as u64,
            bytes: bytes as u64,
        };
        if let Some(id) = id {
            by_message.insert(id, size);
        } else {
            total.count += size.count;
            total.bytes += size.bytes;
        }
    }

    let ids: Vec<i64> =
        sqlx::query_scalar("SELECT id FROM local_mail_cache WHERE raw_rfc822 IS NOT NULL")
            .fetch_all(&mut *snapshot)
            .await?;
    for id in ids {
        // Keep only one raw message in memory, even when cached archives are large.
        let raw: Vec<u8> =
            sqlx::query_scalar("SELECT raw_rfc822 FROM local_mail_cache WHERE id = ?")
                .bind(id)
                .fetch_one(&mut *snapshot)
                .await?;
        let parsed = tokio::task::spawn_blocking(move || {
            let parsed = imap_session::parse_bounded_mime(&raw).ok()?;
            let parts = imap_session::build_mail_content(String::new(), &parsed).attachments;
            Some(AttachmentSize {
                count: parts.len() as u64,
                bytes: parts.iter().map(|part| part.size as u64).sum(),
            })
        })
        .await
        .map_err(|err| sqlx::Error::Protocol(err.to_string()))?;
        let fallback = by_message.remove(&id).unwrap_or_default();
        let size = parsed.unwrap_or(fallback);
        total.count += size.count.max(fallback.count);
        total.bytes += size.bytes.max(fallback.bytes);
        if let Some(message) = largest_messages.iter_mut().find(|message| message.id == id) {
            message.has_attachments = size.count > 0 || fallback.count > 0;
        }
    }
    snapshot.commit().await?;
    for message in &mut largest_messages {
        message.has_attachments |= by_message.contains_key(&message.id);
    }
    for size in by_message.values() {
        total.count += size.count;
        total.bytes += size.bytes;
    }

    Ok(StorageSummary {
        db_bytes: 0,
        avatar_cache_bytes: 0,
        total_messages: folders.iter().map(|folder| folder.message_count).sum(),
        total_attachments: total.count,
        cached_body_bytes,
        attachment_bytes: total.bytes,
        folders,
        largest_messages,
    })
}

#[derive(Default, Deserialize)]
struct PurgeOptions {
    clear_bodies_older_than_days: Option<u32>,
    #[serde(default)]
    clear_avatars: bool,
    #[serde(default)]
    vacuum: bool,
}

#[derive(Default, Serialize)]
struct PurgeResult {
    cleared_bodies: u64,
    cleared_avatar_files: u64,
    reclaimed_bytes: u64,
}

async fn clear_bodies(pool: &SqlitePool, days: u32) -> Result<u64, AppError> {
    let cutoff = chrono::Utc::now().timestamp_millis() - i64::from(days) * 86_400_000;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let mailbox_entries = db::cached_mailbox_entries(&mut tx).await?;
    let protected_folders =
        sqlx::query_scalar::<_, String>("SELECT DISTINCT folder FROM local_mail_cache")
            .fetch_all(&mut *tx)
            .await?
            .into_iter()
            .filter(|folder| {
                offline_drafts::is_drafts_mailbox_name(folder)
                    || mailbox_entries.iter().any(|entry| {
                        entry.name == *folder && entry.role.as_deref() == Some("drafts")
                    })
            })
            .collect::<Vec<_>>();
    let protected_folders = serde_json::to_string(&protected_folders)
        .map_err(|err| sqlx::Error::Encode(Box::new(err)))?;

    // Only server identities can be fetched again. Keep local imports, draft
    // content, and source data the offline queue might still need for retries.
    const ELIGIBLE: &str = "
        m.uid_validity > 0 AND CAST(m.uid AS INTEGER) BETWEEN 1 AND 4294967295
        AND m.uid = CAST(CAST(m.uid AS INTEGER) AS TEXT)
        AND m.draft_send_options IS NULL
        AND m.folder NOT IN (SELECT value FROM json_each(?))
        AND (CASE WHEN m.date_ms IS NULL OR m.date_ms = 0
                  THEN unixepoch(m.created_at) * 1000 ELSE m.date_ms END) < ?
        AND NOT EXISTS (
            SELECT 1 FROM offline_sync_queue q
            WHERE q.target_uid = m.uid AND q.target_folder = m.folder
              AND (q.uid_validity IS NULL OR q.uid_validity = m.uid_validity)
              AND q.status IN ('pending', 'processing', 'failed')
        )";
    sqlx::query(&format!(
        "UPDATE emails AS e SET body_text = NULL, body_html = NULL
         WHERE (body_text IS NOT NULL OR body_html IS NOT NULL)
           AND EXISTS (
             SELECT 1 FROM folders f JOIN local_mail_cache m ON m.folder = f.path_by_name
             WHERE f.folder_id = e.folder_id AND m.uid = CAST(e.server_uid AS TEXT)
               AND m.uid_validity = e.uid_validity AND {ELIGIBLE}
           )"
    ))
    .bind(&protected_folders)
    .bind(cutoff)
    .execute(&mut *tx)
    .await?;
    let cleared = sqlx::query(&format!(
        "UPDATE local_mail_cache AS m SET plain_body = NULL, html_body = NULL, raw_rfc822 = NULL
         WHERE (plain_body IS NOT NULL OR html_body IS NOT NULL OR raw_rfc822 IS NOT NULL)
           AND {ELIGIBLE}"
    ))
    .bind(&protected_folders)
    .bind(cutoff)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    tx.commit().await?;
    Ok(cleared)
}

fn avatar_stats(path: &FilePath) -> io::Result<(u64, u64)> {
    let mut count = 0;
    let mut bytes = 0;
    let mut dirs = vec![path.to_owned()];
    while let Some(dir) = dirs.pop() {
        if !fs::symlink_metadata(&dir)?.is_dir() {
            continue;
        }
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let metadata = entry.metadata()?;
            if metadata.is_dir() {
                dirs.push(entry.path());
            } else if metadata.is_file() {
                count += 1;
                bytes += metadata.len();
            }
        }
    }
    Ok((count, bytes))
}

async fn avatar_cache(path: PathBuf, clear: bool) -> Result<(u64, u64), AppError> {
    let result = tokio::task::spawn_blocking(move || -> io::Result<_> {
        match fs::symlink_metadata(&path) {
            Ok(metadata) if metadata.is_dir() => (),
            Ok(_) => return Ok((0, 0)),
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok((0, 0)),
            Err(err) => return Err(err),
        }
        if !clear {
            return avatar_stats(&path);
        }
        // Detach the directory first so new lookups can safely create a fresh cache.
        let staging = path.with_file_name(format!("avatars-cleanup-{}", crate::new_api_token()));
        match fs::rename(&path, &staging) {
            Ok(()) => (),
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok((0, 0)),
            Err(err) => return Err(err),
        }
        let stats = avatar_stats(&staging);
        fs::remove_dir_all(staging)?;
        stats
    })
    .await
    .map_err(|err| sqlx::Error::Protocol(err.to_string()))?;
    result.map_err(|err| sqlx::Error::Io(err).into())
}

async fn db_bytes(path: &FilePath) -> Result<u64, AppError> {
    Ok(tokio::fs::metadata(path)
        .await
        .map_err(sqlx::Error::Io)?
        .len())
}

async fn summary(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<StorageSummary>, AppError> {
    let pool = db::get_existing_user_db_pool(&state._db, account_id).await?;
    let dir = &state._db.databases_dir;
    let mut report = summarize(&pool).await?;
    report.db_bytes = db_bytes(&dir.join(format!("{account_id}.db"))).await?;
    (_, report.avatar_cache_bytes) =
        avatar_cache(avatar::build_avatar_cache_dir(dir), false).await?;
    Ok(Json(report))
}

async fn purge_cache(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(options): Json<PurgeOptions>,
) -> Result<Json<PurgeResult>, AppError> {
    let pool = db::get_existing_user_db_pool(&state._db, account_id).await?;
    let dir = &state._db.databases_dir;
    let mut result = PurgeResult::default();
    if let Some(days) = options.clear_bodies_older_than_days {
        result.cleared_bodies = clear_bodies(&pool, days).await?;
    }
    if options.vacuum {
        let path = dir.join(format!("{account_id}.db"));
        let before = db_bytes(&path).await?;
        let mut conn = pool.acquire().await?;
        sqlx::query("VACUUM").execute(&mut *conn).await?;
        sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
            .execute(&mut *conn)
            .await?;
        result.reclaimed_bytes = before.saturating_sub(db_bytes(&path).await?);
    }
    if options.clear_avatars {
        let general = state._db.require_general_pool().await?;
        sqlx::query("DELETE FROM avatar_cache")
            .execute(&general)
            .await?;
        let (count, bytes) = avatar_cache(avatar::build_avatar_cache_dir(dir), true).await?;
        result.cleared_avatar_files = count;
        result.reclaimed_bytes += bytes;
    }
    Ok(Json(result))
}

pub(crate) fn routes() -> Router<Arc<MailAppState>> {
    Router::new()
        .route("/api/storage/{account_id}/summary", get(summary))
        .route("/api/storage/{account_id}/purge-cache", post(purge_cache))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn summary_counts_raw_attachments_and_ranks_folders_without_counting_mirror_rows() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        db::init_user_db(&pool).await.unwrap();
        let raw =
            b"Subject: With attachment\r\nContent-Type: application/octet-stream\r\n\r\n12345";
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, folder, subject, size_bytes, raw_rfc822, plain_body)
             VALUES ('1', 'Archive', 'With attachment', 5000, ?, 'café'),
                    ('2', 'INBOX', 'Small', 100, NULL, NULL)",
        )
        .bind(raw.as_slice())
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO emails (server_uid, uid_validity, sender_from, recipient_to, date_sent,
                                  folder_id, body_text)
             VALUES (1, 1, '', '', '', 1, 'café')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let report = summarize(&pool).await.unwrap();
        assert_eq!(report.total_messages, 2);
        assert_eq!(report.total_attachments, 1);
        assert_eq!(report.attachment_bytes, 5);
        assert_eq!(report.cached_body_bytes, raw.len() as i64 + 10);
        assert_eq!(report.folders[0].mailbox, "Archive");
        assert_eq!(report.largest_messages[0].estimated_bytes, 5000);
        assert!(report.largest_messages[0].has_attachments);
        assert!(!report.largest_messages[1].has_attachments);
    }

    #[tokio::test]
    async fn purge_only_clears_old_recoverable_bodies_and_preserves_message_metadata() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        db::init_user_db(&pool).await.unwrap();
        let recent = chrono::Utc::now().timestamp_millis();
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, folder, uid_validity, date_ms, subject, seen,
                                            flagged, plain_body, html_body, raw_rfc822)
             VALUES ('1', 'INBOX', 1, 1000, 'Keep metadata', 1, 1, 'body', 'html', X'41'),
                    ('2', 'INBOX', 1, ?, '', 0, 0, 'recent', NULL, NULL),
                    ('3', 'Drafts', 1, 1000, '', 0, 0, 'draft', NULL, NULL),
                    ('4', 'INBOX', 1, 1000, '', 0, 0, 'queued', NULL, NULL),
                    ('local-import-5', 'INBOX', NULL, 1000, '', 0, 0, 'import', NULL, NULL)",
        )
        .bind(recent)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::raw_sql(
            "INSERT INTO folders (folder_id, path_by_name, path_by_id, name, type)
             VALUES (1, 'INBOX', 'inbox', 'INBOX', 'mail');
             INSERT INTO emails (server_uid, uid_validity, sender_from, recipient_to, date_sent,
                                 folder_id, body_text, body_html)
             VALUES (1, 1, '', '', '', 1, 'mirror', 'html');
             INSERT INTO offline_sync_queue (action_type, target_uid, target_folder)
             VALUES ('move', '4', 'INBOX');",
        )
        .execute(&pool)
        .await
        .unwrap();
        assert_eq!(clear_bodies(&pool, 30).await.unwrap(), 1);
        assert_eq!(clear_bodies(&pool, 30).await.unwrap(), 0);
        let preserved: (String, bool, bool, bool) = sqlx::query_as(
            "SELECT subject, seen, flagged,
                    plain_body IS NULL AND html_body IS NULL AND raw_rfc822 IS NULL
             FROM local_mail_cache WHERE uid = '1'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(preserved, ("Keep metadata".into(), true, true, true));
        let kept: Vec<String> = sqlx::query_scalar(
            "SELECT plain_body FROM local_mail_cache WHERE uid <> '1' ORDER BY id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(kept, ["recent", "draft", "queued", "import"]);
        let legacy_cleared: bool =
            sqlx::query_scalar("SELECT body_text IS NULL AND body_html IS NULL FROM emails")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert!(legacy_cleared);
    }

    #[tokio::test]
    async fn storage_routes_report_disk_usage_and_vacuum_reclaims_database_pages() {
        use axum::{
            body::{to_bytes, Body},
            http::{header, Request, StatusCode},
        };
        use serde_json::Value;
        use tower::ServiceExt;

        let token = crate::new_api_token();
        let root = std::env::temp_dir().join(format!("guvercin-storage-router-{token}"));
        fs::create_dir_all(&root).unwrap();
        fs::write(
            root.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let state = Arc::new(db::AppState::initialize(Some(root.clone())).await.unwrap());
        let general = state.require_general_pool().await.unwrap();
        sqlx::query("INSERT INTO accounts (account_id) VALUES (1)")
            .execute(&general)
            .await
            .unwrap();
        let pool = db::get_existing_user_db_pool(&state, 1).await.unwrap();
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, uid_validity, folder, date_ms, raw_rfc822)
             VALUES ('1', 1, 'INBOX', 1000, zeroblob(524288))",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
            .execute(&pool)
            .await
            .unwrap();

        let mail = Arc::new(MailAppState {
            _db: state.clone(),
            imap: Arc::new(imap_session::ImapState::new()),
            sync_locks: Default::default(),
        });
        let router = crate::api_router(state, mail, token.clone().into());
        let call = |request: axum::http::request::Builder, body: &'static str| {
            router.clone().oneshot(
                request
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(body))
                    .unwrap(),
            )
        };
        let response = call(Request::get("/api/storage/1/summary"), "")
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = to_bytes(response.into_body(), 4096).await.unwrap();
        let summary: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            summary["db_bytes"],
            fs::metadata(root.join("1.db")).unwrap().len()
        );
        assert_eq!(summary["total_messages"], 1);

        let response = call(
            Request::post("/api/storage/1/purge-cache"),
            r#"{"clear_bodies_older_than_days":30,"vacuum":true}"#,
        )
        .await
        .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = to_bytes(response.into_body(), 4096).await.unwrap();
        let purged: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(purged["cleared_bodies"], 1);
        assert!(purged["reclaimed_bytes"].as_u64().unwrap() >= 524288);

        drop(router);
        pool.close().await;
        general.close().await;
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn avatar_purge_counts_files_and_never_removes_symlink_targets() {
        let root =
            std::env::temp_dir().join(format!("guvercin-storage-{}", crate::new_api_token()));
        let avatars = root.join("avatars");
        let outside = root.join("outside");
        fs::create_dir_all(&avatars).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(avatars.join("one.png"), b"avatar").unwrap();
        fs::write(outside.join("keep"), b"keep").unwrap();
        std::os::unix::fs::symlink(&outside, avatars.join("link")).unwrap();

        assert_eq!(avatar_cache(avatars.clone(), false).await.unwrap(), (1, 6));
        assert_eq!(avatar_cache(avatars.clone(), true).await.unwrap(), (1, 6));
        assert_eq!(avatar_cache(avatars, true).await.unwrap(), (0, 0));
        assert_eq!(fs::read(outside.join("keep")).unwrap(), b"keep");
        fs::remove_dir_all(root).unwrap();
    }
}
