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
use futures_util::stream;
use mailparse::MailHeaderMap;
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;

use crate::{
    db,
    error::AppError,
    mail_models::mailbox_identity,
    mail_routes::MailAppState,
    mbox::{write_mbox, MboxFormat, MboxReader},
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
}

#[derive(Debug, Serialize)]
pub struct ImportPreview {
    count: usize,
    /// The first messages of the archive only.
    messages: Vec<MessagePreview>,
}

/// Returns the archive, and how many messages were left out because their
/// original source is not cached. Messages are read one at a time.
async fn export_folder(pool: SqlitePool, folder: &str) -> Result<(Body, i64), AppError> {
    let rows: Vec<(i64, bool)> = sqlx::query_as(&format!(
        "SELECT id, COALESCE(LENGTH(raw_rfc822), 0) > 0 FROM local_mail_cache
         WHERE folder = ? AND {VISIBLE_CACHED_MAIL}
         ORDER BY date_ms, id"
    ))
    .bind(mailbox_identity(folder))
    .fetch_all(&pool)
    .await?;
    let total = rows.len();
    let ids: Vec<i64> = rows
        .into_iter()
        .filter_map(|(id, cached)| cached.then_some(id))
        .collect();
    let skipped = (total - ids.len()) as i64;

    let chunks = stream::try_unfold((pool, ids.into_iter()), |(pool, mut ids)| async move {
        for id in ids.by_ref() {
            let raw: Option<Vec<u8>> =
                sqlx::query_scalar("SELECT raw_rfc822 FROM local_mail_cache WHERE id = ?")
                    .bind(id)
                    .fetch_optional(&pool)
                    .await
                    .map_err(io::Error::other)?
                    .flatten();
            // A message removed since the listing is simply left out.
            if let Some(raw) = raw.filter(|raw| !raw.is_empty()) {
                let mut chunk = Vec::with_capacity(raw.len() + 128);
                write_mbox(&mut chunk, [raw], MboxFormat::MboxRd)?;
                return Ok::<_, io::Error>(Some((Bytes::from(chunk), (pool, ids))));
            }
        }
        Ok(None)
    });
    Ok((Body::from_stream(chunks), skipped))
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
    let (body, skipped) = export_folder(pool, folder).await?;
    Ok((
        [
            (header::CONTENT_TYPE, "text/plain".to_owned()),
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
    Ok(Json(preview_archive(&body)?))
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
        let (body, skipped) = export_folder(pool.clone(), folder).await.unwrap();
        let bytes = axum::body::to_bytes(body, usize::MAX).await.unwrap();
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
        assert_eq!(skipped, 1);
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

    #[test]
    fn previews_an_archive_without_storing_it() {
        let archive = b"From a@example.com Thu Jan  1 00:00:00 1970\n\
            Subject: =?UTF-8?B?xLBuZGlyaW0=?=\nFrom: a@example.com\n\none\n\n\
            From b@example.com Thu Jan  1 00:00:00 1970\nSubject: Two\n\ntwo\n";
        let preview = preview_archive(archive).unwrap();
        assert_eq!(preview.count, 2);
        assert_eq!(preview.messages[0].subject, "\u{130}ndirim");
        assert_eq!(preview.messages[0].from, "a@example.com");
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
