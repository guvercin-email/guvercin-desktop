//! MBOX export of cached mail, and a preview of an uploaded archive.

use std::{io, sync::Arc};

use axum::{
    body::{Body, Bytes},
    extract::{DefaultBodyLimit, Path, Query, State},
    http::header,
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use futures_util::{stream, TryStreamExt};
use mailparse::MailHeaderMap;
use serde::{Deserialize, Serialize};
use sqlx::{SqliteConnection, SqlitePool};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWrite, AsyncWriteExt};

use crate::{
    db,
    error::AppError,
    mail_models::mailbox_identity,
    mail_routes::MailAppState,
    mbox::{message_metadata, write_mbox, MboxFormat, MboxMetadata, MboxReader},
    offline_routes::VISIBLE_CACHED_MAIL,
};

const MAX_IMPORT_BYTES: usize = 32 * 1024 * 1024;
const PREVIEW_LIMIT: usize = 50;

#[derive(Debug, Deserialize)]
pub struct ExportQuery {
    folder: Option<String>,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct MessagePreview {
    subject: String,
    from: String,
    date: String,
    size: usize,
    #[serde(flatten)]
    metadata: MboxMetadata,
}

#[derive(Debug, Serialize)]
pub struct ImportPreview {
    count: usize,
    /// The first messages of the archive only.
    messages: Vec<MessagePreview>,
}

fn staging_error(error: impl Into<io::Error>) -> AppError {
    AppError::db(sqlx::Error::Io(error.into()), "MBOX export tempfile")
}

async fn count_skipped(conn: &mut SqliteConnection, folder: &str) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(&format!(
        "SELECT COUNT(*) FROM local_mail_cache
         WHERE folder = ? AND {VISIBLE_CACHED_MAIL} AND COALESCE(LENGTH(raw_rfc822), 0) = 0"
    ))
    .bind(folder)
    .fetch_one(conn)
    .await
}

async fn stage_messages(
    conn: &mut SqliteConnection,
    folder: &str,
    mut output: impl AsyncWrite + Unpin,
) -> Result<(), AppError> {
    let query = format!(
        "SELECT raw_rfc822 FROM local_mail_cache
         WHERE folder = ? AND {VISIBLE_CACHED_MAIL} AND LENGTH(raw_rfc822) > 0
         ORDER BY date_ms, id"
    );
    let mut rows = sqlx::query_scalar::<_, Vec<u8>>(&query)
        .bind(folder)
        .fetch(conn);
    let mut chunk = Vec::new();
    while let Some(raw) = rows.try_next().await? {
        chunk.clear();
        write_mbox(&mut chunk, [raw], MboxFormat::MboxRd).map_err(staging_error)?;
        output.write_all(&chunk).await.map_err(staging_error)?;
    }
    output.flush().await.map_err(staging_error)?;
    Ok(())
}

/// Stage the archive under one read snapshot before publishing response headers.
async fn export_folder(pool: SqlitePool, folder: &str) -> Result<(Body, i64, u64), AppError> {
    let file = tokio::task::spawn_blocking(tempfile::tempfile)
        .await
        .map_err(io::Error::other)
        .map_err(staging_error)?
        .map_err(staging_error)?;
    let mut file = tokio::fs::File::from_std(file);
    let folder = mailbox_identity(folder);
    let mut tx = pool.begin().await?;
    let skipped = count_skipped(&mut tx, folder).await?;
    stage_messages(&mut tx, folder, &mut file).await?;
    let length = file
        .seek(io::SeekFrom::End(0))
        .await
        .map_err(staging_error)?;
    file.rewind().await.map_err(staging_error)?;
    tx.commit().await?;

    let chunks = stream::try_unfold(file, |mut file| async move {
        let mut chunk = vec![0; 64 * 1024];
        let read = file.read(&mut chunk).await?;
        chunk.truncate(read);
        Ok::<_, io::Error>((read != 0).then(|| (Bytes::from(chunk), file)))
    });
    Ok((Body::from_stream(chunks), skipped, length))
}

/// A download name that is safe inside a quoted header value.
fn file_name(folder: &str) -> String {
    let stem: String = folder
        .chars()
        .take(64)
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    format!("{stem}.mbox")
}

/// Parses headers only and stores nothing.
fn preview_archive(archive: &[u8]) -> Result<ImportPreview, AppError> {
    let invalid = || AppError::BadRequest("Invalid MBOX file.".into());
    let mut preview = ImportPreview {
        count: 0,
        messages: Vec::new(),
    };
    for message in MboxReader::new(archive, MboxFormat::MboxRd) {
        let message = message.map_err(|_| invalid())?;
        preview.count += 1;
        if preview.messages.len() < PREVIEW_LIMIT {
            // A damaged message is still counted, with empty fields.
            let headers = mailparse::parse_headers(&message)
                .map(|(headers, _)| headers)
                .unwrap_or_default();
            let value = |name| headers.get_first_value(name).unwrap_or_default();
            preview.messages.push(MessagePreview {
                subject: value("Subject"),
                from: value("From"),
                date: value("Date"),
                size: message.len(),
                metadata: message_metadata(&headers),
            });
        }
    }
    if preview.count == 0 {
        return Err(invalid());
    }
    Ok(preview)
}

async fn export_mbox(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Query(query): Query<ExportQuery>,
) -> Result<Response, AppError> {
    // Never create a database for an account that does not exist.
    let pool = db::get_existing_user_db_pool(&state._db, account_id).await?;
    let folder = query.folder.as_deref().unwrap_or("INBOX");
    let (body, skipped, length) = export_folder(pool, folder).await?;
    Ok((
        [
            (header::CONTENT_TYPE, "text/plain".to_owned()),
            (header::CONTENT_LENGTH, length.to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{}\"", file_name(folder)),
            ),
            (
                header::HeaderName::from_static("x-mbox-skipped"),
                skipped.to_string(),
            ),
            (
                header::ACCESS_CONTROL_EXPOSE_HEADERS,
                "x-mbox-skipped".to_owned(),
            ),
        ],
        body,
    )
        .into_response())
}

async fn import_mbox(
    Path(_account_id): Path<i64>,
    body: Bytes,
) -> Result<Json<ImportPreview>, AppError> {
    tokio::task::spawn_blocking(move || preview_archive(&body).map(Json))
        .await
        .map_err(|error| AppError::db(sqlx::Error::Io(io::Error::other(error)), "MBOX preview"))?
}

pub(crate) fn routes() -> Router<Arc<MailAppState>> {
    Router::new()
        .route("/api/mail/{account_id}/export-mbox", get(export_mbox))
        .route(
            "/api/mail/{account_id}/import-mbox",
            post(import_mbox).layer(DefaultBodyLimit::max(MAX_IMPORT_BYTES)),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn exported(pool: &SqlitePool, folder: &str) -> (Vec<u8>, i64) {
        let (body, skipped, length) = export_folder(pool.clone(), folder).await.unwrap();
        let bytes = axum::body::to_bytes(body, usize::MAX).await.unwrap();
        assert_eq!(length, bytes.len() as u64);
        (bytes.to_vec(), skipped)
    }

    #[tokio::test]
    async fn exports_one_folder_oldest_first_and_counts_uncached_mail() {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        db::init_user_db(&pool).await.unwrap();
        for (uid, folder, date, raw) in [
            ("1", "INBOX", 20, Some("Subject: Newer\n\nFrom here\n")),
            ("2", "INBOX", 10, Some("Subject: Older\n\nbody\n")),
            ("3", "INBOX", 30, None),
            ("4", "Archive", 40, Some("Subject: Elsewhere\n\n")),
            ("5", "INBOX", 50, Some("")),
        ] {
            sqlx::query(
                "INSERT INTO local_mail_cache (uid, folder, date_ms, raw_rfc822)
                 VALUES (?, ?, ?, ?)",
            )
            .bind(uid)
            .bind(folder)
            .bind(date)
            .bind(raw.map(str::as_bytes))
            .execute(&pool)
            .await
            .unwrap();
        }

        let (archive, skipped) = exported(&pool, "inbox").await;
        assert_eq!(skipped, 2);
        let messages: Vec<_> = MboxReader::new(archive.as_slice(), MboxFormat::MboxRd)
            .collect::<io::Result<_>>()
            .unwrap();
        assert_eq!(
            messages,
            [
                b"Subject: Older\n\nbody\n".to_vec(),
                b"Subject: Newer\n\nFrom here\n".to_vec(),
            ]
        );
        assert_eq!(exported(&pool, "Missing").await, (Vec::new(), 0));
    }

    #[tokio::test]
    async fn concurrent_refresh_cannot_change_the_export_snapshot() {
        let db_file = tempfile::NamedTempFile::new().unwrap();
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(2)
            .connect_with(
                sqlx::sqlite::SqliteConnectOptions::new()
                    .filename(db_file.path())
                    .journal_mode(sqlx::sqlite::SqliteJournalMode::Wal),
            )
            .await
            .unwrap();
        db::init_user_db(&pool).await.unwrap();
        let messages: [&[u8]; 3] = [
            b"Subject: 201\n\n>From here\n",
            b"Subject: 202\nContent-Type: application/octet-stream\nContent-Transfer-Encoding: base64\n\nAAEC/w==\n",
            b"Subject: 203\n\nbody\n",
        ];
        for (i, raw) in messages.iter().enumerate() {
            sqlx::query("INSERT INTO local_mail_cache (uid, folder, date_ms, raw_rfc822) VALUES (?, 'INBOX', ?, ?)")
                .bind((201 + i).to_string())
                .bind(i as i64)
                .bind(*raw)
                .execute(&pool)
                .await
                .unwrap();
        }
        let mut snapshot = pool.begin().await.unwrap();
        assert_eq!(count_skipped(&mut snapshot, "INBOX").await.unwrap(), 0);

        let mut refresh = pool.begin().await.unwrap();
        sqlx::query("DELETE FROM local_mail_cache WHERE uid = '202'")
            .execute(&mut *refresh)
            .await
            .unwrap();
        sqlx::query("INSERT INTO local_mail_cache (uid, folder, date_ms, raw_rfc822) VALUES ('204', 'INBOX', 4, ?)")
            .bind(b"Subject: 204\n\nnew\n".as_slice())
            .execute(&mut *refresh)
            .await
            .unwrap();
        refresh.commit().await.unwrap();

        let mut archive = Vec::new();
        stage_messages(&mut snapshot, "INBOX", &mut archive)
            .await
            .unwrap();
        snapshot.commit().await.unwrap();
        let actual: Vec<_> = MboxReader::new(archive.as_slice(), MboxFormat::MboxRd)
            .collect::<io::Result<_>>()
            .unwrap();
        assert_eq!(actual, messages);

        let (writer, reader) = tokio::io::duplex(1);
        drop(reader);
        let error = stage_messages(&mut pool.acquire().await.unwrap(), "INBOX", writer)
            .await
            .unwrap_err();
        assert_eq!(
            error.into_response().status(),
            axum::http::StatusCode::INTERNAL_SERVER_ERROR
        );

        let (body, skipped, length) = export_folder(pool.clone(), "INBOX").await.unwrap();
        assert_eq!(skipped, 0);
        assert!(length > 128);
        let mut response = body.into_data_stream();
        assert!(!response.try_next().await.unwrap().unwrap().is_empty());
        drop(response);
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM local_mail_cache")
                .fetch_one(&pool)
                .await
                .unwrap(),
            3
        );
    }

    #[test]
    fn previews_an_archive_without_storing_it() {
        let archive = b"From a@example.com Thu Jan  1 00:00:00 1970\n\
            Subject: =?UTF-8?B?xLBuZGlyaW0=?=\nFrom: a@example.com\n\
            X-Gmail-Labels: Inbox,Unread,Starred,Travel\n\none\n\n\
            From b@example.com Thu Jan  1 00:00:00 1970\nSubject: Two\n\ntwo\n";
        let preview = preview_archive(archive).unwrap();
        assert_eq!(preview.count, 2);
        assert_eq!(preview.messages[0].subject, "\u{130}ndirim");
        assert_eq!(preview.messages[0].from, "a@example.com");
        assert_eq!(
            preview.messages[0].metadata,
            MboxMetadata {
                seen: false,
                flagged: true,
                labels: vec!["Travel".into()]
            }
        );
        assert_eq!(preview.messages[1].subject, "Two");
    }

    #[test]
    fn counts_everything_but_previews_a_limited_number() {
        let mut archive = Vec::new();
        write_mbox(
            &mut archive,
            vec![b"Subject: x\n\n"; PREVIEW_LIMIT + 3],
            MboxFormat::MboxRd,
        )
        .unwrap();
        let preview = preview_archive(&archive).unwrap();
        assert_eq!(preview.count, PREVIEW_LIMIT + 3);
        assert_eq!(preview.messages.len(), PREVIEW_LIMIT);
    }

    #[test]
    fn rejects_input_that_is_not_mbox() {
        assert!(preview_archive(b"").is_err());
        assert!(preview_archive(b"Subject: bare message\n\n").is_err());
    }

    #[test]
    fn download_names_cannot_break_the_header() {
        assert_eq!(file_name("INBOX"), "INBOX.mbox");
        assert_eq!(file_name("a\"\r\n/ş"), "a_____.mbox");
    }

    #[tokio::test]
    async fn export_of_an_unknown_account_creates_no_database() {
        let dir = std::env::temp_dir().join(format!("guvercin-mbox-{}", crate::new_api_token()));
        std::fs::create_dir_all(&dir).unwrap();
        // Plaintext mode keeps the test away from the OS keychain.
        std::fs::write(
            dir.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let db = Arc::new(db::AppState::initialize(Some(dir.clone())).await.unwrap());
        let general = db.require_general_pool().await.unwrap();
        sqlx::query("INSERT INTO accounts (account_id) VALUES (1)")
            .execute(&general)
            .await
            .unwrap();
        let state = Arc::new(MailAppState {
            _db: db.clone(),
            imap: Arc::new(crate::imap_session::ImapState::new()),
            sync_locks: Default::default(),
        });
        let export = |account_id| {
            export_mbox(
                State(state.clone()),
                Path(account_id),
                Query(ExportQuery { folder: None }),
            )
        };

        for unknown in [2, -1] {
            assert!(export(unknown).await.is_err(), "{unknown}");
            assert!(!dir.join(format!("{unknown}.db")).exists(), "{unknown}");
        }
        let response = export(1).await.unwrap();
        assert_eq!(response.headers()["x-mbox-skipped"], "0");

        drop(response);
        drop(state);
        general.close().await;
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn routes_do_not_conflict() {
        let _ = routes();
    }
}
