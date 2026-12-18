use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    Json,
};
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;

use crate::{
    db,
    error::AppError,
    imap_session,
    mail_routes::MailAppState,
    offline_routes::{decode_header_value, VISIBLE_CACHED_MAIL},
    offline_search_helpers::fold_for_search,
};

pub(crate) const PATH: &str = "/api/offline/{account_id}/attachments";

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum CategoryFilter {
    #[default]
    All,
    Images,
    Documents,
    Archives,
    Other,
}

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Category {
    Images,
    Documents,
    Archives,
    Other,
}

impl CategoryFilter {
    fn matches(self, category: Category) -> bool {
        match self {
            Self::All => true,
            Self::Images => category == Category::Images,
            Self::Documents => category == Category::Documents,
            Self::Archives => category == Category::Archives,
            Self::Other => category == Category::Other,
        }
    }
}

#[derive(Default, Deserialize)]
pub(crate) struct AttachmentQuery {
    #[serde(default)]
    category: CategoryFilter,
    search: Option<String>,
    sender: Option<String>,
    min_size: Option<usize>,
    limit: Option<usize>,
    offset: Option<usize>,
}

#[derive(Serialize)]
pub(crate) struct AttachmentPage {
    attachments: Vec<Attachment>,
    next_offset: Option<usize>,
}

#[derive(Serialize)]
struct Attachment {
    account_id: i64,
    mailbox: String,
    uid: String,
    uid_validity: Option<u32>,
    attachment_id: String,
    filename: String,
    content_type: String,
    size_bytes: usize,
    sender_name: String,
    sender_address: String,
    subject: String,
    date: String,
    category: Category,
}

#[derive(sqlx::FromRow)]
struct CachedMessage {
    id: i64,
    mailbox: String,
    uid: String,
    uid_validity: Option<u32>,
    sender_name: String,
    sender_address: String,
    subject: String,
    date: String,
}

pub(crate) async fn list(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Query(query): Query<AttachmentQuery>,
) -> Result<Json<AttachmentPage>, AppError> {
    let pool = db::get_existing_user_db_pool(&state._db, account_id).await?;
    Ok(Json(list_cached(&pool, account_id, query).await?))
}

async fn list_cached(
    pool: &SqlitePool,
    account_id: i64,
    query: AttachmentQuery,
) -> Result<AttachmentPage, AppError> {
    let limit = query.limit.unwrap_or(50).clamp(1, 100);
    let offset = query.offset.unwrap_or(0);
    let search = fold_for_search(query.search.as_deref().unwrap_or_default().trim());
    let sender = fold_for_search(query.sender.as_deref().unwrap_or_default().trim());
    let mut snapshot = pool.begin().await?;
    let mailboxes = db::cached_mailbox_entries(&mut snapshot).await?;
    let messages = sqlx::query_as::<_, CachedMessage>(&format!(
        "SELECT id, folder AS mailbox, uid, uid_validity,
                COALESCE(sender_name, '') AS sender_name,
                COALESCE(sender_address, '') AS sender_address,
                COALESCE(subject, '') AS subject, COALESCE(date_value, '') AS date
         FROM local_mail_cache
         WHERE raw_rfc822 IS NOT NULL AND {VISIBLE_CACHED_MAIL}
         ORDER BY date_ms DESC, id DESC"
    ))
    .fetch_all(&mut *snapshot)
    .await?;

    let mut attachments = Vec::with_capacity(limit);
    let mut remaining_offset = offset;
    for mut message in messages {
        message.sender_name = decode_header_value(&message.sender_name);
        message.subject = decode_header_value(&message.subject);
        let role = mailboxes
            .iter()
            .find(|entry| entry.name == message.mailbox)
            .and_then(|entry| entry.role.as_deref());
        if excluded_mailbox(&message.mailbox, role)
            || !(fold_for_search(&message.sender_name).contains(&sender)
                || fold_for_search(&message.sender_address).contains(&sender))
        {
            continue;
        }

        // The raw message is the cache's source of truth for downloadable MIME
        // parts. Read one blob at a time without including blobs in the sort.
        let raw: Vec<u8> =
            sqlx::query_scalar("SELECT raw_rfc822 FROM local_mail_cache WHERE id = ?")
                .bind(message.id)
                .fetch_one(&mut *snapshot)
                .await?;
        let uid = message.uid.clone();
        let parts = tokio::task::spawn_blocking(move || {
            imap_session::parse_mail_content(uid, &raw).attachments
        })
        .await
        .map_err(|error| sqlx::Error::Protocol(error.to_string()))?;

        for part in parts {
            let category = classify(&part.content_type, &part.filename);
            // Literal substring matching makes SQL metacharacters like % and _
            // ordinary filename characters.
            if part.is_inline
                || part.size < query.min_size.unwrap_or(0)
                || !query.category.matches(category)
                || !fold_for_search(&part.filename).contains(&search)
            {
                continue;
            }
            if remaining_offset > 0 {
                remaining_offset -= 1;
                continue;
            }
            if attachments.len() == limit {
                return Ok(AttachmentPage {
                    attachments,
                    next_offset: Some(offset.saturating_add(limit)),
                });
            }
            attachments.push(Attachment {
                account_id,
                mailbox: message.mailbox.clone(),
                uid: message.uid.clone(),
                uid_validity: message.uid_validity,
                attachment_id: part.id,
                filename: part.filename,
                content_type: part.content_type,
                size_bytes: part.size,
                sender_name: message.sender_name.clone(),
                sender_address: message.sender_address.clone(),
                subject: message.subject.clone(),
                date: message.date.clone(),
                category,
            });
        }
    }

    Ok(AttachmentPage {
        attachments,
        next_offset: None,
    })
}

fn excluded_mailbox(mailbox: &str, role: Option<&str>) -> bool {
    if let Some(role) = role {
        return matches!(role, "trash" | "spam" | "junk");
    }
    let leaf = mailbox.rsplit(['/', '.']).next().unwrap_or_default();
    matches!(
        fold_for_search(leaf.trim()).as_str(),
        "trash"
            | "bin"
            | "deleted"
            | "deleted items"
            | "deleted messages"
            | "çöp kutusu"
            | "cop kutusu"
            | "spam"
            | "junk"
            | "junk email"
            | "junk e-mail"
            | "istenmeyen"
            | "istenmeyen e-posta"
    )
}

fn classify(content_type: &str, filename: &str) -> Category {
    let mime = content_type.to_ascii_lowercase();
    if mime.starts_with("image/") {
        return Category::Images;
    }
    if matches!(
        mime.as_str(),
        "application/zip"
            | "application/x-zip-compressed"
            | "application/x-7z-compressed"
            | "application/vnd.rar"
            | "application/x-rar-compressed"
            | "application/x-rar"
            | "application/gzip"
            | "application/x-gzip"
            | "application/x-tar"
            | "application/x-bzip2"
            | "application/x-xz"
            | "application/zstd"
    ) {
        return Category::Archives;
    }
    if matches!(
        mime.as_str(),
        "application/pdf"
            | "application/msword"
            | "application/rtf"
            | "application/vnd.ms-excel"
            | "application/vnd.ms-powerpoint"
            | "text/csv"
            | "text/plain"
            | "text/rtf"
            | "text/markdown"
    ) || mime.starts_with("application/vnd.openxmlformats-officedocument.")
        || mime.starts_with("application/vnd.oasis.opendocument.")
    {
        return Category::Documents;
    }

    let extension = filename.rsplit_once('.').map_or("", |(_, ext)| ext);
    match extension.to_ascii_lowercase().as_str() {
        "avif" | "bmp" | "gif" | "heic" | "heif" | "ico" | "jpeg" | "jpg" | "png" | "svg"
        | "tif" | "tiff" | "webp" => Category::Images,
        "7z" | "bz2" | "gz" | "rar" | "tar" | "tgz" | "xz" | "zip" | "zst" => Category::Archives,
        "csv" | "doc" | "docm" | "docx" | "md" | "odp" | "ods" | "odt" | "pdf" | "ppt" | "pptm"
        | "pptx" | "rtf" | "tsv" | "txt" | "xls" | "xlsm" | "xlsx" => Category::Documents,
        _ => Category::Other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::Body,
        http::{header, Request, StatusCode},
    };
    use tower::ServiceExt;

    const RAW: &str = concat!(
        "MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=files\r\n\r\n",
        "--files\r\nContent-Type: image/png\r\n",
        "Content-Disposition: inline; filename=inline.png\r\n\r\ninline\r\n",
        "--files\r\nContent-Type: application/octet-stream\r\n",
        "Content-Disposition: attachment; filename*=utf-8''%C4%B0%C5%9EIK%25_2026.PDF\r\n",
        "Content-Transfer-Encoding: base64\r\n\r\naGVsbG8=\r\n",
        "--files\r\nContent-Type: application/pdf\r\n",
        "Content-Disposition: attachment; filename=isikXX2026.pdf\r\n\r\npdf\r\n",
        "--files\r\nContent-Type: image/png\r\n",
        "Content-Disposition: attachment; filename=picture\r\n\r\npng\r\n",
        "--files\r\nContent-Type: application/octet-stream\r\n",
        "Content-Disposition: attachment; filename=backup.zip\r\n\r\nzip\r\n",
        "--files\r\nContent-Type: audio/mpeg\r\n",
        "Content-Disposition: attachment; filename=recording.mp3\r\n\r\nmp3\r\n",
        "--files--\r\n",
    );

    async fn cache() -> SqlitePool {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        db::init_user_db(&pool).await.unwrap();
        for (folder, date) in [
            ("INBOX", 1),
            ("Archive", 0),
            ("[Gmail]/Trash", 4),
            ("Spam", 3),
            ("Custom folder", 2),
        ] {
            sqlx::query(
                "INSERT INTO local_mail_cache
                 (uid, folder, uid_validity, sender_name, sender_address, subject, date_value, date_ms, raw_rfc822)
                 VALUES ('5', ?, 7, 'ÇAĞRI', 'sender@example.com', 'Files', 'Mail date', ?, ?)",
            )
            .bind(folder)
            .bind(date)
            .bind(RAW.as_bytes())
            .execute(&pool)
            .await
            .unwrap();
        }
        db::cache_mailbox_entries(
            &pool,
            &[crate::mail_models::MailboxEntry {
                name: "Custom folder".into(),
                role: Some("junk".into()),
                selectable: true,
            }],
        )
        .await
        .unwrap();
        pool
    }

    #[tokio::test]
    async fn filters_categories_and_excludes_inline_trash_and_spam() {
        let pool = cache().await;
        for (category, expected) in [
            (CategoryFilter::All, 10),
            (CategoryFilter::Documents, 4),
            (CategoryFilter::Images, 2),
            (CategoryFilter::Archives, 2),
            (CategoryFilter::Other, 2),
        ] {
            let page = list_cached(
                &pool,
                42,
                AttachmentQuery {
                    category,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            assert_eq!(page.attachments.len(), expected);
            assert!(page.attachments.iter().all(|item| {
                matches!(item.mailbox.as_str(), "INBOX" | "Archive")
                    && item.attachment_id != "0"
                    && category.matches(item.category)
                    && item.account_id == 42
                    && item.uid_validity == Some(7)
            }));
        }
    }

    #[tokio::test]
    async fn attachment_search_decodes_cached_sender_and_subject_headers() {
        let pool = cache().await;
        sqlx::query("UPDATE local_mail_cache SET sender_name = ?, subject = ?")
            .bind("=?UTF-8?Q?=C3=87A=C4=9ERI?=")
            .bind("=?UTF-8?Q?=C4=B0=C5=9E?=")
            .execute(&pool)
            .await
            .unwrap();
        let result = list_cached(
            &pool,
            42,
            AttachmentQuery {
                sender: Some("çağrı".into()),
                limit: Some(1),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(result.attachments.len(), 1);
        assert_eq!(result.attachments[0].subject, "İŞ");
        assert_eq!(result.attachments[0].sender_name, "ÇAĞRI");
    }

    #[tokio::test]
    async fn filename_search_folds_turkish_and_matches_wildcards_literally() {
        let pool = cache().await;
        for search in ["ışık%_2026", "%", "_"] {
            let page = list_cached(
                &pool,
                42,
                AttachmentQuery {
                    search: Some(search.into()),
                    sender: Some("çağrı".into()),
                    min_size: Some(5),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            assert_eq!(page.attachments.len(), 2);
            let first = &page.attachments[0];
            assert_eq!(first.filename, "İŞIK%_2026.PDF");
            assert_eq!(first.attachment_id, "1");
            assert_eq!(first.size_bytes, 5);
        }
        let page = list_cached(
            &pool,
            42,
            AttachmentQuery {
                search: Some("%_".into()),
                min_size: Some(6),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(page.attachments.is_empty());
        let page = list_cached(
            &pool,
            42,
            AttachmentQuery {
                sender: Some("other@example.com".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(page.attachments.is_empty());
    }

    #[tokio::test]
    async fn pagination_counts_filtered_attachments_across_messages() {
        let pool = cache().await;
        for (offset, expected, next_offset) in [
            (0, vec!["INBOX", "INBOX", "INBOX"], Some(3)),
            (3, vec!["INBOX", "INBOX", "Archive"], Some(6)),
            (9, vec!["Archive"], None),
            (10, vec![], None),
        ] {
            let page = list_cached(
                &pool,
                42,
                AttachmentQuery {
                    limit: Some(3),
                    offset: Some(offset),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            assert_eq!(page.next_offset, next_offset);
            assert_eq!(
                page.attachments
                    .iter()
                    .map(|attachment| attachment.mailbox.as_str())
                    .collect::<Vec<_>>(),
                expected
            );
        }
    }

    #[tokio::test]
    async fn pending_deletion_hides_attachments_before_pagination() {
        let pool = cache().await;
        sqlx::query(
            "INSERT INTO offline_sync_queue (action_type, target_folder, target_uid, uid_validity)
             VALUES ('delete', 'INBOX', '5', 7)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let page = list_cached(&pool, 42, AttachmentQuery::default())
            .await
            .unwrap();
        assert_eq!(page.attachments.len(), 5);
        assert!(page
            .attachments
            .iter()
            .all(|item| item.mailbox == "Archive"));
        assert!(page.next_offset.is_none());
    }

    #[tokio::test]
    async fn route_requires_launch_token() {
        let dir =
            std::env::temp_dir().join(format!("guvercin-attachments-{}", crate::new_api_token()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let db = Arc::new(db::AppState::initialize(Some(dir.clone())).await.unwrap());
        let mail = Arc::new(MailAppState {
            _db: db.clone(),
            imap: Arc::new(imap_session::ImapState::new()),
            sync_locks: Default::default(),
        });
        let token = crate::new_api_token();
        let router = crate::api_router(db, mail, token.clone().into());
        for (auth, expected) in [
            (None, StatusCode::UNAUTHORIZED),
            (Some("wrong".to_string()), StatusCode::UNAUTHORIZED),
            (Some(token), StatusCode::BAD_REQUEST),
        ] {
            let mut request = Request::builder().uri("/api/offline/1/attachments?category=invalid");
            if let Some(auth) = auth {
                request = request.header(header::AUTHORIZATION, format!("Bearer {auth}"));
            }
            let response = router
                .clone()
                .oneshot(request.body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), expected);
        }
        drop(router);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
