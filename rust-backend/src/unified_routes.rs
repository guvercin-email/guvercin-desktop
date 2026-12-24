use std::sync::Arc;

use axum::{
    extract::{Query, State},
    Json,
};
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use sqlx::{QueryBuilder, Sqlite, SqlitePool};

use crate::{
    db::{self, AppState},
    error::AppError,
    mail_models::{is_label_mailbox, mailbox_identity, MailboxEntry},
    offline_routes::{decode_header_value, VISIBLE_CACHED_MAIL},
    offline_search_helpers::{fold_for_search, push_keyword_expression},
    search_expression::{Field, SearchExpression},
};

const MAX_LIMIT: usize = 200;

#[derive(Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Role {
    #[default]
    Inbox,
    Sent,
    Drafts,
    Archive,
    Flagged,
}

impl Role {
    fn name(self) -> &'static str {
        match self {
            Self::Inbox => "inbox",
            Self::Sent => "sent",
            Self::Drafts => "drafts",
            Self::Archive => "archive",
            Self::Flagged => "flagged",
        }
    }

    fn matches_name(self, mailbox: &str) -> bool {
        if is_label_mailbox(mailbox) {
            return false;
        }
        let name = fold_for_search(mailbox.rsplit('/').next().unwrap_or(mailbox).trim());
        match self {
            Self::Inbox => mailbox_identity(mailbox) == "INBOX",
            Self::Sent => matches!(
                name.as_str(),
                "sent"
                    | "sent items"
                    | "sent messages"
                    | "gönderilmiş"
                    | "gönderilen"
                    | "gönderilmiş öğeler"
            ),
            Self::Drafts => matches!(name.as_str(), "drafts" | "draft" | "taslaklar"),
            Self::Archive => matches!(name.as_str(), "archive" | "archives" | "arşiv"),
            Self::Flagged => matches!(name.as_str(), "flagged" | "starred" | "yildizli"),
        }
    }

    fn folders(self, cached: &[String], entries: &[MailboxEntry]) -> Vec<String> {
        let explicit: Vec<_> = cached
            .iter()
            .filter(|name| {
                entries.iter().any(|entry| {
                    entry.selectable
                        && entry.name == mailbox_identity(name)
                        && entry.role.as_deref() == Some(self.name())
                })
            })
            .cloned()
            .collect();
        if !explicit.is_empty() {
            return explicit;
        }
        cached
            .iter()
            .filter(|name| {
                self.matches_name(name)
                    && !entries.iter().any(|entry| {
                        entry.name == mailbox_identity(name)
                            && (!entry.selectable
                                || entry
                                    .role
                                    .as_deref()
                                    .is_some_and(|role| role != self.name()))
                    })
            })
            .cloned()
            .collect()
    }
}

#[derive(Deserialize)]
pub(crate) struct UnifiedQuery {
    #[serde(default)]
    role: Role,
    limit: Option<usize>,
    #[serde(default)]
    q: String,
    cursor: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct Cursor {
    date: i64,
    account: i64,
    row: i64,
}

impl Cursor {
    fn decode(raw: &str) -> Option<Self> {
        let mut parts = raw.split(':');
        let cursor = Self {
            date: parts.next()?.parse().ok()?,
            account: parts.next()?.parse().ok()?,
            row: parts.next()?.parse().ok()?,
        };
        parts.next().is_none().then_some(cursor)
    }

    fn encode(self) -> String {
        format!("{}:{}:{}", self.date, self.account, self.row)
    }
}

#[derive(sqlx::FromRow, Serialize)]
struct CachedMail {
    #[serde(skip)]
    row_id: i64,
    #[serde(skip)]
    sort_date: i64,
    id: String,
    uid_validity: Option<u32>,
    mailbox: String,
    subject: String,
    name: String,
    address: String,
    date: String,
    message_id: String,
    recipient_to: String,
    seen: bool,
    flagged: bool,
    #[serde(skip)]
    snippet: Option<String>,
    #[serde(skip)]
    html_snippet: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preview_snippet: Option<String>,
}

#[derive(Serialize)]
struct UnifiedMail {
    #[serde(rename = "accountId")]
    account_id: i64,
    #[serde(rename = "accountEmail")]
    account_email: String,
    #[serde(flatten)]
    mail: CachedMail,
}

impl UnifiedMail {
    fn cursor(&self) -> Cursor {
        Cursor {
            date: self.mail.sort_date,
            account: self.account_id,
            row: self.mail.row_id,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UnifiedList {
    mails: Vec<UnifiedMail>,
    next_cursor: Option<String>,
    unavailable: usize,
}

pub(crate) async fn list(
    State(state): State<Arc<AppState>>,
    Query(query): Query<UnifiedQuery>,
) -> Result<Json<UnifiedList>, AppError> {
    let limit = query.limit.unwrap_or(50).clamp(1, MAX_LIMIT);
    let cursor = query
        .cursor
        .as_deref()
        .map(|raw| {
            Cursor::decode(raw)
                .ok_or_else(|| AppError::BadRequest("Invalid unified list cursor".into()))
        })
        .transpose()?;
    let needle: Arc<str> = Arc::from(query.q.trim());
    let inner = state.ensure_ready(false).await?;
    let accounts: Vec<(i64, String)> =
        sqlx::query_as("SELECT account_id, email_address FROM accounts")
            .fetch_all(&inner.general_pool)
            .await?;
    let mut jobs = tokio::task::JoinSet::new();
    let capacity = Arc::new(tokio::sync::Semaphore::new(4));
    let mut mails = Vec::new();
    let mut unavailable = 0;

    for (account_id, account_email) in accounts {
        let (state, needle, capacity) = (state.clone(), needle.clone(), capacity.clone());
        jobs.spawn(async move {
            let result = async {
                let _permit = capacity
                    .acquire()
                    .await
                    .map_err(|_| sqlx::Error::PoolClosed)?;
                let pool = db::get_user_db_pool(&state, account_id).await?;
                let rows =
                    read_account(&pool, account_id, query.role, &needle, cursor, limit + 1).await?;
                Ok::<_, AppError>(
                    rows.into_iter()
                        .map(|mail| UnifiedMail {
                            account_id,
                            account_email: account_email.clone(),
                            mail,
                        })
                        .collect::<Vec<_>>(),
                )
            }
            .await;
            (account_id, result)
        });
    }

    while let Some(result) = jobs.join_next().await {
        match result {
            Ok((_, Ok(rows))) => mails.extend(rows),
            Ok((account_id, Err(error))) => {
                unavailable += 1;
                tracing::warn!(account_id, %error, "Could not read unified mail cache");
            }
            Err(error) => {
                unavailable += 1;
                tracing::warn!(%error, "Unified mail cache task failed");
            }
        }
        // Each account contributes at most one page to the global top results.
        mails.sort_unstable_by_key(|mail| std::cmp::Reverse(mail.cursor()));
        mails.truncate(limit + 1);
    }
    Ok(Json(merge_page(mails, limit, unavailable)))
}

fn merge_page(mut mails: Vec<UnifiedMail>, limit: usize, unavailable: usize) -> UnifiedList {
    mails.sort_unstable_by_key(|mail| std::cmp::Reverse(mail.cursor()));
    let has_more = mails.len() > limit;
    mails.truncate(limit);
    let next_cursor = mails
        .last()
        .filter(|_| has_more)
        .map(|mail| mail.cursor().encode());
    UnifiedList {
        mails,
        next_cursor,
        unavailable,
    }
}

async fn read_account(
    pool: &SqlitePool,
    account_id: i64,
    role: Role,
    needle: &str,
    cursor: Option<Cursor>,
    limit: usize,
) -> Result<Vec<CachedMail>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let folders = if role == Role::Flagged {
        Vec::new()
    } else {
        let cached = sqlx::query_scalar("SELECT DISTINCT folder FROM local_mail_cache")
            .fetch_all(&mut *tx)
            .await?;
        let roles = db::cached_mailbox_entries(&mut tx).await?;
        let folders = role.folders(&cached, &roles);
        if folders.is_empty() {
            return Ok(Vec::new());
        }
        folders
    };
    let use_fts = if needle.is_empty() {
        false
    } else {
        sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'local_mail_fts')",
        )
        .fetch_one(&mut *tx)
        .await?
    };
    let legacy_needle = (!use_fts && !needle.is_empty()).then(|| fold_for_search(needle));
    let mut result = Vec::new();
    let now = chrono::Utc::now().timestamp_millis();
    {
        let mut query = QueryBuilder::<Sqlite>::new("
            SELECT id AS row_id, COALESCE(date_ms, -9223372036854775808) AS sort_date,
                   uid AS id, uid_validity, folder AS mailbox,
                   COALESCE(subject, '') AS subject, COALESCE(sender_name, '') AS name,
                   COALESCE(sender_address, '') AS address, COALESCE(date_value, '') AS date,
                   COALESCE(message_id, '') AS message_id, COALESCE(recipient_to, '') AS recipient_to,
                   COALESCE(seen, 0) AS seen, COALESCE(flagged, 0) AS flagged, preview_snippet,
        ");
        if legacy_needle.is_some() {
            query.push("plain_body AS snippet, html_body AS html_snippet");
        } else {
            query.push("NULL AS snippet, NULL AS html_snippet");
        }
        query
            .push(" FROM local_mail_cache WHERE ")
            .push(VISIBLE_CACHED_MAIL)
            .push(" AND (");
        if role == Role::Flagged {
            query.push("flagged = 1");
        } else {
            query.push("folder IN (");
            let mut parameters = query.separated(", ");
            for folder in &folders {
                parameters.push_bind(folder);
            }
            parameters.push_unseparated(")");
        }
        query.push(")");
        if role == Role::Inbox {
            query
                .push(
                    " AND NOT EXISTS (SELECT 1 FROM snoozes
                WHERE key = json_array('INBOX', uid, COALESCE(uid_validity, 0)) AND until_ms > ",
                )
                .push_bind(now)
                .push(")");
        }
        if let Some(cursor) = cursor {
            let date = "COALESCE(date_ms, -9223372036854775808)";
            match account_id.cmp(&cursor.account) {
                std::cmp::Ordering::Less => {
                    query
                        .push(" AND ")
                        .push(date)
                        .push(" <= ")
                        .push_bind(cursor.date);
                }
                std::cmp::Ordering::Greater => {
                    query
                        .push(" AND ")
                        .push(date)
                        .push(" < ")
                        .push_bind(cursor.date);
                }
                std::cmp::Ordering::Equal => {
                    query
                        .push(" AND (")
                        .push(date)
                        .push(", local_mail_cache.id) < (")
                        .push_bind(cursor.date)
                        .push(", ")
                        .push_bind(cursor.row)
                        .push(")");
                }
            }
        }
        if use_fts {
            // Treat the unified search box as literal text, with the same
            // phrase, prefix and punctuation rules as offline search.
            query.push(" AND ");
            push_keyword_expression(
                &mut query,
                SearchExpression::Term(Field::Text, needle.to_owned()),
            );
        }
        query.push(" ORDER BY sort_date DESC, local_mail_cache.id DESC");
        if legacy_needle.is_none() {
            query.push(" LIMIT ").push_bind(limit as i64);
        }
        let mut rows = query.build_query_as::<CachedMail>().fetch(&mut *tx);
        while let Some(mut row) = rows.try_next().await? {
            row.subject = decode_header_value(&row.subject);
            row.name = decode_header_value(&row.name);
            if legacy_needle
                .as_ref()
                .is_some_and(|needle| !matches_query(&row, needle))
            {
                continue;
            }
            row.mailbox = mailbox_identity(&row.mailbox).to_owned();
            row.snippet = None;
            row.html_snippet = None;
            result.push(row);
            if result.len() == limit {
                break;
            }
        }
    }
    tx.commit().await?;
    let missing: Vec<i64> = result
        .iter()
        .filter(|mail| mail.preview_snippet.is_none())
        .map(|mail| mail.row_id)
        .collect();
    let mut computed = db::list_preview_snippets(pool, &missing).await;
    for mail in &mut result {
        let stored = mail
            .preview_snippet
            .take()
            .or_else(|| computed.remove(&mail.row_id));
        mail.preview_snippet = crate::mail_models::visible_preview_snippet(stored);
    }
    Ok(result)
}

fn matches_query(mail: &CachedMail, needle: &str) -> bool {
    let contains = |text: &str| fold_for_search(text).contains(needle);
    [&mail.subject, &mail.name, &mail.address]
        .into_iter()
        .any(|text| contains(text))
        || mail.snippet.as_deref().is_some_and(contains)
        || mail
            .html_snippet
            .as_deref()
            .is_some_and(|body| contains(&crate::spam_filter::html_text(body)))
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn cache() -> SqlitePool {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        db::init_user_db(&pool).await.unwrap();
        pool
    }

    #[tokio::test]
    async fn cursor_order_is_consistent_for_legacy_undated_mail() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        db::init_user_db(&pool).await.unwrap();
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, folder, date_ms) VALUES
             ('old', 'INBOX', -9223372036854775808), ('undated', 'INBOX', NULL)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let page = read_account(&pool, 1, Role::Inbox, "", None, 1)
            .await
            .unwrap();
        assert_eq!(page[0].id, "undated");
        let cursor = Cursor {
            date: page[0].sort_date,
            account: 1,
            row: page[0].row_id,
        };
        let page = read_account(&pool, 1, Role::Inbox, "", Some(cursor), 1)
            .await
            .unwrap();
        assert_eq!(page[0].id, "old");
    }

    #[tokio::test]
    async fn search_matches_turkish_headers_and_cached_body_text_before_limiting() {
        let pool = cache().await;
        sqlx::query(
            "INSERT INTO local_mail_cache
             (uid, folder, date_ms, subject, sender_name, plain_body, html_body, uid_validity)
             VALUES
             ('1', 'INBOX', 10, 'İŞ PLANI', '', '', '', 7),
             ('2', 'INBOX', 20, 'Subject', 'IŞIK', '', '', 7),
             ('3', 'INBOX', 30, 'Subject', '', 'ış planı %_', '', 7),
             ('4', 'INBOX', 40, 'Subject', '', '', '<p>İş planı</p>', 7),
             ('5', 'INBOX', 50, 'Unrelated newest', '', '', '', 7),
             ('6', 'Sent', 60, 'İŞ PLANI', '', '', '', 7)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let rows = read_account(&pool, 1, Role::Inbox, &fold_for_search("ış"), None, 4)
            .await
            .unwrap();
        assert_eq!(
            rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
            ["4", "3", "2", "1"]
        );
        assert_eq!(rows[0].uid_validity, Some(7));

        let rows = read_account(&pool, 1, Role::Inbox, "%_", None, 50)
            .await
            .unwrap();
        assert_eq!(
            rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
            ["3"]
        );
    }

    #[tokio::test]
    async fn search_finds_late_text_and_html_even_when_plain_text_exists() {
        let pool = cache().await;
        sqlx::query("INSERT INTO local_mail_cache (uid, folder, plain_body, html_body) VALUES ('1', 'INBOX', ?, ?)")
            .bind(format!("{} İŞIK%_", "ğ".repeat(6000)))
            .bind(format!("<p>{} ÇAĞRI%_</p>", "ü".repeat(17_000)))
            .execute(&pool).await.unwrap();
        for needle in ["ışık%_", "çağrı%_"] {
            let rows = read_account(&pool, 1, Role::Inbox, &fold_for_search(needle), None, 2)
                .await
                .unwrap();
            assert_eq!(rows.len(), 1);
            assert!(rows[0].snippet.is_none());
            assert!(rows[0].html_snippet.is_none());
        }
    }

    #[tokio::test]
    async fn unified_search_uses_phrase_prefixes_and_falls_back_without_the_index() {
        let pool = cache().await;
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, folder, date_ms, plain_body) VALUES
             ('1', 'INBOX', 10, 'Annual report with 10%'),
             ('2', 'INBOX', 20, 'Annual budget report'),
             ('3', 'INBOX', 30, 'The biannual report'),
             ('4', 'INBOX', 40, 'Annual OR report')",
        )
        .execute(&pool)
        .await
        .unwrap();
        for (needle, uid) in [("annual rep", "1"), ("annual \"OR\" rep", "4"), ("%", "1")] {
            let rows = read_account(&pool, 1, Role::Inbox, needle, None, 1)
                .await
                .unwrap();
            assert_eq!(rows.len(), 1, "{needle}");
            assert_eq!(rows[0].id, uid, "{needle}");
        }

        sqlx::query("DROP TABLE local_mail_fts")
            .execute(&pool)
            .await
            .unwrap();
        let rows = read_account(&pool, 1, Role::Inbox, "port with 10%", None, 1)
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, "1");
    }

    #[tokio::test]
    async fn unified_rows_carry_clean_previews() {
        let pool = cache().await;
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, folder, date_ms, plain_body, html_body) VALUES
             ('1', 'INBOX', 30, 'Görüşürüz,\nAyşe\n> önceki ileti', NULL),
             ('2', 'INBOX', 20, NULL, '<p>Fatura&nbsp;ektedir</p>'),
             ('3', 'INBOX', 10, NULL, NULL),
             ('4', 'INBOX', 5, '> only quoted', NULL)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let rows = read_account(&pool, 1, Role::Inbox, "", None, 10)
            .await
            .unwrap();
        let previews: Vec<_> = rows
            .iter()
            .map(|row| row.preview_snippet.as_deref())
            .collect();
        assert_eq!(
            previews,
            [Some("Görüşürüz, Ayşe"), Some("Fatura ektedir"), None, None]
        );
        let payload = serde_json::to_value(&rows[0]).unwrap();
        assert_eq!(payload["preview_snippet"], "Görüşürüz, Ayşe");
    }

    #[tokio::test]
    async fn uses_cached_special_use_roles_and_flagged_messages_in_other_folders() {
        let pool = cache().await;
        db::cache_mailbox_entries(
            &pool,
            &[MailboxEntry {
                name: "Envoyés".into(),
                role: Some("sent".into()),
                selectable: true,
            }],
        )
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, folder, date_ms, flagged) VALUES
             ('1', 'Envoyés', 10, 0), ('1', 'Sent', 30, 0),
             ('1', 'INBOX', 40, 1), ('2', 'Taslaklar', 50, 0),
             ('3', 'Arşiv', 60, 0), ('4', 'Yıldızlı', 70, 1), ('5', 'Yıldızlı', 80, 0)",
        )
        .execute(&pool)
        .await
        .unwrap();
        for (role, expected) in [
            (Role::Sent, vec!["Envoyés"]),
            (Role::Drafts, vec!["Taslaklar"]),
            (Role::Archive, vec!["Arşiv"]),
            (Role::Flagged, vec!["Yıldızlı", "INBOX"]),
        ] {
            let rows = read_account(&pool, 1, role, "", None, 50).await.unwrap();
            assert_eq!(
                rows.iter()
                    .map(|row| row.mailbox.as_str())
                    .collect::<Vec<_>>(),
                expected
            );
        }
    }

    #[tokio::test]
    async fn merges_accounts_with_stable_pagination_and_hides_snoozed_inbox_mail() {
        let first = cache().await;
        let second = cache().await;
        for pool in [&first, &second] {
            sqlx::query(
                "INSERT INTO local_mail_cache (uid, folder, date_ms, uid_validity)
                 VALUES ('1', 'INBOX', 20, 7), ('2', 'INBOX', 10, 7)",
            )
            .execute(pool)
            .await
            .unwrap();
        }
        sqlx::query("INSERT INTO snoozes (key, subject, until_ms) VALUES (?, '', ?)")
            .bind(r#"["INBOX","2",7]"#)
            .bind(i64::MAX)
            .execute(&first)
            .await
            .unwrap();
        let read = |before| {
            let first = first.clone();
            let second = second.clone();
            async move {
                let mut result = Vec::new();
                for (id, pool) in [(1, first), (2, second)] {
                    result.extend(
                        read_account(&pool, id, Role::Inbox, "", before, 3)
                            .await
                            .unwrap()
                            .into_iter()
                            .map(|mail| UnifiedMail {
                                account_id: id,
                                account_email: format!("{id}@example.test"),
                                mail,
                            }),
                    );
                }
                merge_page(result, 2, 0)
            }
        };
        let page = read(None).await;
        assert_eq!(
            page.mails
                .iter()
                .map(|row| row.account_id)
                .collect::<Vec<_>>(),
            [2, 1]
        );
        let cursor = Cursor::decode(page.next_cursor.as_deref().unwrap()).unwrap();
        let second_page = read(Some(cursor)).await;
        assert_eq!(second_page.mails.len(), 1);
        assert_eq!(second_page.mails[0].account_id, 2);
        assert_eq!(second_page.mails[0].mail.id, "2");
        assert!(second_page.next_cursor.is_none());
    }

    #[tokio::test]
    async fn unified_mail_serializes_real_account_mailbox_uid_and_uid_validity() {
        let pool = cache().await;
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, folder, date_ms, uid_validity, flagged)
             VALUES ('42', 'Sent', 100, 19, 1)",
        )
        .execute(&pool)
        .await
        .unwrap();

        let rows = read_account(&pool, 7, Role::Flagged, "", None, 10)
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);

        let payload = serde_json::to_value(UnifiedMail {
            account_id: 7,
            account_email: "user@example.test".into(),
            mail: rows.into_iter().next().unwrap(),
        })
        .unwrap();

        assert_eq!(payload["accountId"], 7);
        assert!(payload.get("preview_snippet").is_none());
        assert_eq!(payload["mailbox"], "Sent");
        assert_eq!(payload["id"], "42");
        assert_eq!(payload["uid_validity"], 19);
    }
}
