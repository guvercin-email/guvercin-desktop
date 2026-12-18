use std::{io, sync::Arc};

use axum::{
    body::Bytes,
    extract::{DefaultBodyLimit, Path, Query, State},
    routing::post,
    Json, Router,
};
use mailparse::MailHeaderMap;
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;

use crate::{
    db,
    error::AppError,
    imap_session,
    mail_models::mailbox_identity,
    mail_routes::MailAppState,
    mbox::{MboxFormat, MboxReader},
};

const MAX_IMPORT_BYTES: usize = 50 * 1024 * 1024;
const MAX_REPORTED_ERRORS: usize = 25;

#[derive(Deserialize)]
struct ImportQuery {
    mailbox: Option<String>,
}

#[derive(Debug, Default, Serialize)]
struct ImportSummary {
    imported: usize,
    skipped_duplicates: usize,
    failed: usize,
    mailbox: String,
    errors: Vec<ImportError>,
}

#[derive(Debug, Serialize)]
struct ImportError {
    record: usize,
    message: &'static str,
}

impl ImportSummary {
    fn fail(&mut self, record: usize, message: &'static str) {
        self.failed += 1;
        if self.errors.len() < MAX_REPORTED_ERRORS {
            self.errors.push(ImportError { record, message });
        }
    }
}

fn read_headers(raw: &[u8]) -> Result<Vec<mailparse::MailHeader<'_>>, &'static str> {
    let malformed = "Invalid RFC 5322 message.";
    let (headers, body_start) = mailparse::parse_headers(raw).map_err(|_| malformed)?;
    // mailparse accepts colonless header lines. Reject them so an arbitrary
    // text file or damaged archive record cannot become a blank cache entry.
    let has_invalid_field = raw[..body_start]
        .split(|&byte| byte == b'\n')
        .map(|line| line.strip_suffix(b"\r").unwrap_or(line))
        .filter(|line| !line.is_empty() && !matches!(line[0], b' ' | b'\t'))
        .any(|line| !line.contains(&b':'));
    if headers.is_empty()
        || has_invalid_field
        || headers.iter().any(|header| {
            let key = header.get_key_ref();
            key.is_empty() || !key.bytes().all(|byte| matches!(byte, 33..=57 | 59..=126))
        })
    {
        return Err(malformed);
    }

    Ok(headers)
}

async fn import_records(
    pool: &SqlitePool,
    mailbox: &str,
    records: impl Iterator<Item = io::Result<Bytes>>,
) -> Result<ImportSummary, AppError> {
    let mut summary = ImportSummary {
        mailbox: mailbox.to_owned(),
        ..Default::default()
    };
    // Serialize the duplicate check and inserts with other cache writers.
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    // Keep the duplicate index in SQLite so the Rust process does not retain
    // every Message-ID in a large target mailbox.
    sqlx::query("CREATE TEMP TABLE import_message_ids (id TEXT PRIMARY KEY) WITHOUT ROWID")
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "INSERT OR IGNORE INTO import_message_ids
         SELECT TRIM(message_id) FROM local_mail_cache
         WHERE (folder = ? OR (? = 'INBOX' AND folder = 'INBOX' COLLATE NOCASE))
           AND message_id IS NOT NULL AND TRIM(message_id) != ''",
    )
    .bind(mailbox)
    .bind(mailbox)
    .execute(&mut *tx)
    .await?;

    for (index, record) in records.enumerate() {
        let Ok(raw) = record else {
            summary.fail(index + 1, "Missing MBOX envelope.");
            continue;
        };
        let headers = match read_headers(&raw) {
            Ok(headers) => headers,
            Err(message) => {
                summary.fail(index + 1, message);
                continue;
            }
        };
        let parsed = match imap_session::parse_bounded_mime(&raw) {
            Ok(parsed) => parsed,
            Err(mailparse::MailParseError::Generic("Message has too many MIME parts.")) => {
                summary.fail(index + 1, "Message has too many MIME parts.");
                continue;
            }
            Err(_) => {
                summary.fail(index + 1, "Invalid RFC 5322 message.");
                continue;
            }
        };
        let value = |name| headers.get_first_value(name).unwrap_or_default();
        let message_id = value("Message-ID");
        let message_id = message_id.trim();
        if !message_id.is_empty()
            && sqlx::query("INSERT OR IGNORE INTO import_message_ids VALUES (?)")
                .bind(message_id)
                .execute(&mut *tx)
                .await?
                .rows_affected()
                == 0
        {
            summary.skipped_duplicates += 1;
            continue;
        }

        let content = imap_session::build_mail_content(String::new(), &parsed);
        let date_ms = mailparse::dateparse(&content.date)
            .ok()
            .and_then(|seconds| seconds.checked_mul(1000))
            .unwrap_or_default();

        // Reserve a local UID namespace and use the cache table's monotonic
        // sequence so deleting imported mail never makes its UID reusable.
        sqlx::query(
            "INSERT INTO local_mail_cache (
                uid, folder, message_id, in_reply_to, references_value,
                sender_name, sender_address, recipient_to, subject, seen,
                date_value, date_ms, size_bytes, content_type,
                cc_value, bcc_value, plain_body, html_body, raw_rfc822
            ) VALUES (
                'local-import-' || (COALESCE(
                    (SELECT seq FROM sqlite_sequence WHERE name = 'local_mail_cache'), 0
                ) + 1), ?, NULLIF(?, ''), ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?
            )",
        )
        .bind(mailbox)
        .bind(message_id)
        .bind(value("In-Reply-To"))
        .bind(value("References"))
        .bind(content.from_name)
        .bind(content.from_address)
        .bind(value("To"))
        .bind(content.subject)
        .bind(content.date)
        .bind(date_ms)
        .bind(raw.len() as i64)
        .bind(value("Content-Type"))
        .bind(content.cc)
        .bind(content.bcc)
        .bind(content.plain_body)
        .bind(content.html_body)
        .bind(raw.as_ref())
        .execute(&mut *tx)
        .await?;
        summary.imported += 1;
    }
    sqlx::query("DROP TABLE import_message_ids")
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(summary)
}

async fn import(
    state: Arc<MailAppState>,
    account_id: i64,
    query: ImportQuery,
    body: Bytes,
    is_mbox: bool,
) -> Result<Json<ImportSummary>, AppError> {
    let mailbox = query.mailbox.as_deref().map(str::trim).unwrap_or_default();
    let mailbox = if mailbox.is_empty() {
        "Imported"
    } else {
        mailbox
    };
    if mailbox.chars().count() > 255 || mailbox.chars().any(char::is_control) {
        return Err(AppError::BadRequest("Invalid target mailbox name.".into()));
    }
    if body.is_empty() {
        return Err(AppError::BadRequest("The mail file is empty.".into()));
    }
    let pool = db::get_existing_user_db_pool(&state._db, account_id).await?;
    let mailbox = mailbox_identity(mailbox);
    let summary = if is_mbox {
        let records = MboxReader::new(body.as_ref(), MboxFormat::MboxRd)
            .map(|record| record.map(Bytes::from));
        import_records(&pool, mailbox, records).await?
    } else {
        import_records(&pool, mailbox, std::iter::once(Ok(body))).await?
    };
    Ok(Json(summary))
}

async fn import_mbox(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Query(query): Query<ImportQuery>,
    body: Bytes,
) -> Result<Json<ImportSummary>, AppError> {
    import(state, account_id, query, body, true).await
}

async fn import_eml(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Query(query): Query<ImportQuery>,
    body: Bytes,
) -> Result<Json<ImportSummary>, AppError> {
    import(state, account_id, query, body, false).await
}

pub(crate) fn routes() -> Router<Arc<MailAppState>> {
    Router::new()
        .route("/api/offline/{account_id}/import/mbox", post(import_mbox))
        .route("/api/offline/{account_id}/import/eml", post(import_eml))
        .layer(DefaultBodyLimit::max(MAX_IMPORT_BYTES))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::{to_bytes, Body},
        http::{header, Request, StatusCode},
    };
    use serde_json::{json, Value};
    use tower::ServiceExt;

    const EML: &[u8] = b"From: Alice <alice@example.test>\r\nTo: Bob <bob@example.test>\r\n\
        Subject: =?UTF-8?B?Q2Fmw6k=?=\r\nDate: Thu, 1 Jan 1970 00:00:01 +0000\r\n\
        Message-ID: <same@example.test>\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nCaf=C3=A9";

    async fn pool() -> SqlitePool {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        db::init_user_db(&pool).await.unwrap();
        pool
    }

    #[tokio::test]
    async fn imports_multiple_records_and_unescapes_mboxrd_body_lines() {
        let pool = pool().await;
        let raw = b"From sender Thu Jan  1 00:00:00 1970\r\nSubject: One\r\n\r\n\
            >From first\r\n>>From quoted\r\n\r\nFrom sender Thu Jan  1 00:00:01 1970\n\
            Subject: Two\n\nsecond";
        let records = MboxReader::new(raw.as_slice(), MboxFormat::MboxRd)
            .map(|record| record.map(Bytes::from));
        let summary = import_records(&pool, "Imported", records).await.unwrap();
        assert_eq!((summary.imported, summary.failed), (2, 0));
        let rows: Vec<(String, String, Vec<u8>, Option<i64>)> = sqlx::query_as(
            "SELECT uid, plain_body, raw_rfc822, uid_validity FROM local_mail_cache ORDER BY id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(rows[0].1, "From first\r\n>From quoted\r\n");
        assert_eq!(
            rows[0].2,
            b"Subject: One\r\n\r\nFrom first\r\n>From quoted\r\n"
        );
        assert_eq!(rows[1].1, "second");
        assert_ne!(rows[0].0, rows[1].0);
        assert!(rows
            .iter()
            .all(|row| row.0.parse::<u32>().is_err() && row.3.is_none()));
    }

    #[tokio::test]
    async fn local_uids_do_not_collide_with_server_uids_or_reuse_deleted_ids() {
        let pool = pool().await;
        let records = || std::iter::once(Ok(Bytes::from_static(EML)));
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, folder) VALUES ('1', 'INBOX'), ('-2', 'INBOX')",
        )
        .execute(&pool)
        .await
        .unwrap();
        import_records(&pool, "INBOX", records()).await.unwrap();
        let uid = || {
            sqlx::query_scalar::<_, String>(
                "SELECT uid FROM local_mail_cache WHERE message_id = '<same@example.test>'",
            )
        };
        let first = uid().fetch_one(&pool).await.unwrap();
        sqlx::query("DELETE FROM local_mail_cache WHERE uid = ?")
            .bind(&first)
            .execute(&pool)
            .await
            .unwrap();
        import_records(&pool, "INBOX", records()).await.unwrap();
        let second = uid().fetch_one(&pool).await.unwrap();
        assert_eq!(first, "local-import-3");
        assert_eq!(second, "local-import-4");
    }

    #[tokio::test]
    async fn skips_existing_and_batch_duplicates_only_in_the_target_mailbox() {
        let pool = pool().await;
        sqlx::query("INSERT INTO local_mail_cache (uid, folder, message_id) VALUES ('1', 'INBOX', '<same@example.test>')")
            .execute(&pool)
            .await
            .unwrap();
        let messages = || [Ok(Bytes::from_static(EML)), Ok(Bytes::from_static(EML))].into_iter();
        let inbox = import_records(&pool, "INBOX", messages()).await.unwrap();
        assert_eq!((inbox.imported, inbox.skipped_duplicates), (0, 2));
        let other = import_records(&pool, "Archive", messages()).await.unwrap();
        assert_eq!((other.imported, other.skipped_duplicates), (1, 1));
    }

    #[tokio::test]
    async fn failed_import_rolls_back_cache_and_discards_the_duplicate_index() {
        let pool = pool().await;
        sqlx::query("CREATE TRIGGER reject_import BEFORE INSERT ON local_mail_cache BEGIN SELECT RAISE(ABORT, 'fixture rejection'); END")
            .execute(&pool).await.unwrap();
        let records = || std::iter::once(Ok(Bytes::from_static(EML)));
        assert!(import_records(&pool, "Imported", records()).await.is_err());
        sqlx::query("DROP TRIGGER reject_import")
            .execute(&pool)
            .await
            .unwrap();
        let summary = import_records(&pool, "Imported", records()).await.unwrap();
        assert_eq!((summary.imported, summary.skipped_duplicates), (1, 0));
        let retry = import_records(&pool, "Imported", records()).await.unwrap();
        assert_eq!((retry.imported, retry.skipped_duplicates), (0, 1));
    }

    #[tokio::test]
    async fn a_malformed_archive_record_does_not_lose_other_messages() {
        let pool = pool().await;
        let raw = b"From a\nSubject: Before\n\nfirst\n\nFrom b\nnot a header\n\n\
            From c\nSubject: After\n\nlast";
        let records = MboxReader::new(raw.as_slice(), MboxFormat::MboxRd)
            .map(|record| record.map(Bytes::from));
        let summary = import_records(&pool, "Imported", records).await.unwrap();
        assert_eq!((summary.imported, summary.failed), (2, 1));
        assert_eq!(summary.errors[0].record, 2);
        let subjects: Vec<String> =
            sqlx::query_scalar("SELECT subject FROM local_mail_cache ORDER BY id")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(subjects, ["Before", "After"]);
    }

    #[tokio::test]
    async fn real_router_protects_both_routes_and_imports_a_single_eml() {
        let token = crate::new_api_token();
        let dir = std::env::temp_dir().join(format!("guvercin-import-{token}"));
        std::fs::create_dir_all(&dir).unwrap();
        // Plaintext mode keeps the test away from the OS keychain on headless CI.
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
        let mail = Arc::new(MailAppState {
            _db: db.clone(),
            imap: Arc::new(imap_session::ImapState::new()),
            sync_locks: Default::default(),
        });
        let router = crate::api_router(db.clone(), mail, token.clone().into());

        for format in ["mbox", "eml"] {
            for authorization in [None, Some("Bearer wrong-token")] {
                let mut request = Request::post(format!("/api/offline/1/import/{format}"));
                if let Some(authorization) = authorization {
                    request = request.header(header::AUTHORIZATION, authorization);
                }
                let response = router
                    .clone()
                    .oneshot(request.body(Body::from(EML)).unwrap())
                    .await
                    .unwrap();
                assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
            }
        }

        let response = router
            .clone()
            .oneshot(
                Request::post("/api/offline/1/import/eml")
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .body(Body::from(EML))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap(),
            json!({"imported": 1, "skipped_duplicates": 0, "failed": 0, "mailbox": "Imported", "errors": []})
        );
        let pool = db::get_user_db_pool(&db, 1).await.unwrap();
        let row: (String, String, String, i64, Vec<u8>) = sqlx::query_as(
            "SELECT subject, sender_address, plain_body, date_ms, raw_rfc822 FROM local_mail_cache",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            row,
            (
                "Café".into(),
                "alice@example.test".into(),
                "Café".into(),
                1000,
                EML.to_vec()
            )
        );

        let response = router
            .oneshot(
                Request::post("/api/offline/1/import/mbox?mailbox=Archive")
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .body(Body::from("From a\nSubject: Archive\n\nbody"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap(),
            json!({"imported": 1, "skipped_duplicates": 0, "failed": 0, "mailbox": "Archive", "errors": []})
        );
        pool.close().await;
        general.close().await;
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
