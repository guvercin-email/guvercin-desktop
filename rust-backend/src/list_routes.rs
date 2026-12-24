//! Keyset-paginated mail list (API v2) for very large cached mailboxes.
//!
//! Pages are addressed by the last row seen, `(date_ms, uid)`, never by an
//! OFFSET. Continuations seek within the current timestamp and, if needed,
//! into earlier timestamps, so prior pages never have to be scanned again.

use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    routing::get,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use sqlx::{sqlite::SqliteRow, QueryBuilder, Row, Sqlite, SqliteConnection, SqlitePool};

use crate::{
    db,
    error::AppError,
    mail_models::{mailbox_identity, merge_mailbox_label_into_preview, MailPreview},
    mail_routes::MailAppState,
    offline_routes::{decode_header_value, row_preview_snippets, VISIBLE_CACHED_MAIL},
    offline_search_helpers::{folded_mail_sql, literal_search_pattern},
};

pub const DEFAULT_LIMIT: u32 = 100;
pub const MAX_LIMIT: u32 = 500;
const MAX_SEARCH_CHARS: usize = 256;

/// The sort key is an expression so that rows with a NULL date still have a
/// place in the order; queries must spell it exactly like the index does.
const SORT_DATE: &str = "IFNULL(date_ms, 0)";

/// Covers the ordering and both flag filters, so counting and filtering a
/// mailbox never touches the table rows.
const LIST_INDEX_SQL: &str = "CREATE INDEX IF NOT EXISTS idx_messages_mailbox_date_uid
     ON local_mail_cache (folder, IFNULL(date_ms, 0) DESC, uid DESC, seen, flagged)";

pub fn routes() -> Router<Arc<MailAppState>> {
    Router::new().route(
        "/api/v2/offline/{account_id}/messages",
        get(list_messages_handler),
    )
}

#[derive(Debug, Default, Deserialize)]
pub struct ListQuery {
    #[serde(default)]
    pub mailbox: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
    #[serde(default)]
    pub cursor_ts: Option<i64>,
    #[serde(default)]
    pub cursor_uid: Option<String>,
    #[serde(default)]
    pub unread_only: Option<bool>,
    #[serde(default)]
    pub starred_only: Option<bool>,
    #[serde(default)]
    pub search: Option<String>,
    /// Counting walks the whole matching index range; a client that already
    /// knows the total can skip it on later pages.
    #[serde(default)]
    pub include_total: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Cursor {
    pub cursor_ts: i64,
    pub cursor_uid: String,
}

#[derive(Serialize)]
pub struct ListRow {
    #[serde(flatten)]
    pub preview: MailPreview,
    pub date_ms: i64,
}

#[derive(Serialize)]
pub struct ListPage {
    pub rows: Vec<ListRow>,
    pub next_cursor: Option<Cursor>,
    pub has_more: bool,
    pub total_count: Option<i64>,
    pub limit: u32,
}

#[derive(Debug, Default)]
struct Filters {
    mailbox: String,
    unread_only: bool,
    starred_only: bool,
    search: Option<String>,
}

pub async fn list_messages_handler(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Query(query): Query<ListQuery>,
) -> Result<Json<ListPage>, AppError> {
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    Ok(Json(list_messages(&pool, &query).await?))
}

pub(crate) async fn create_list_index(pool: &SqlitePool) -> Result<(), sqlx::Error> {
    sqlx::query(LIST_INDEX_SQL).execute(pool).await?;
    Ok(())
}

fn parse_cursor(query: &ListQuery) -> Result<Option<Cursor>, AppError> {
    match (query.cursor_ts, query.cursor_uid.as_deref()) {
        (None, None) => Ok(None),
        (Some(cursor_ts), Some(uid)) if !uid.is_empty() => Ok(Some(Cursor {
            cursor_ts,
            cursor_uid: uid.to_string(),
        })),
        _ => Err(AppError::BadRequest(
            "cursor_ts and cursor_uid must be given together".to_string(),
        )),
    }
}

fn parse_filters(query: &ListQuery) -> Filters {
    let mailbox = query
        .mailbox
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("INBOX");
    let search = query
        .search
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.chars().take(MAX_SEARCH_CHARS).collect::<String>());
    Filters {
        mailbox: mailbox_identity(mailbox).to_string(),
        unread_only: query.unread_only.unwrap_or(false),
        starred_only: query.starred_only.unwrap_or(false),
        search,
    }
}

fn push_filters(builder: &mut QueryBuilder<'_, Sqlite>, filters: &Filters) {
    builder.push(" WHERE folder = ");
    builder.push_bind(filters.mailbox.clone());
    if filters.unread_only {
        builder.push(" AND COALESCE(seen, 0) = 0");
    }
    if filters.starred_only {
        builder.push(" AND COALESCE(flagged, 0) <> 0");
    }
    if let Some(search) = &filters.search {
        let pattern = literal_search_pattern(search);
        builder.push(" AND (");
        for (index, column) in ["subject", "sender_name", "sender_address", "recipient_to"]
            .iter()
            .enumerate()
        {
            if index > 0 {
                builder.push(" OR ");
            }
            builder.push(format!("{} LIKE ", folded_mail_sql(column)));
            builder.push_bind(pattern.clone());
            builder.push(" ESCAPE '!'");
        }
        builder.push(")");
    }
    builder.push(" AND ");
    builder.push(VISIBLE_CACHED_MAIL);
}

enum PageRange<'a> {
    First,
    SameDate(&'a Cursor),
    OlderThan(i64),
}

async fn read_list_range(
    conn: &mut SqliteConnection,
    filters: &Filters,
    range: PageRange<'_>,
    limit: usize,
) -> Result<Vec<SqliteRow>, sqlx::Error> {
    let mut select = QueryBuilder::<Sqlite>::new(format!(
        "SELECT id AS row_id, uid, uid_validity, message_id, in_reply_to, references_value,
                sender_name, sender_address, recipient_to, subject, date_value,
                {SORT_DATE} AS sort_ms, seen, flagged, size_bytes, importance_value,
                content_type, category, labels_json, preview_snippet
         FROM local_mail_cache INDEXED BY idx_messages_mailbox_date_uid"
    ));
    push_filters(&mut select, filters);
    match range {
        PageRange::SameDate(cursor) => {
            select
                .push(format!(" AND {SORT_DATE} = "))
                .push_bind(cursor.cursor_ts)
                .push(" AND uid < ")
                .push_bind(&cursor.cursor_uid)
                .push(" ORDER BY uid DESC");
        }
        PageRange::First | PageRange::OlderThan(_) => {
            if let PageRange::OlderThan(date) = range {
                select.push(format!(" AND {SORT_DATE} < ")).push_bind(date);
            }
            select.push(format!(" ORDER BY {SORT_DATE} DESC, uid DESC"));
        }
    }
    select.push(" LIMIT ").push_bind(limit as i64);
    select.build().fetch_all(conn).await
}

pub async fn list_messages(pool: &SqlitePool, query: &ListQuery) -> Result<ListPage, AppError> {
    let cursor = parse_cursor(query)?;
    let filters = parse_filters(query);
    let limit = query.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);
    let include_total = query.include_total.unwrap_or(true);

    let mut tx = pool.begin().await?;

    let total_count = if include_total {
        let mut count = QueryBuilder::<Sqlite>::new("SELECT COUNT(1) FROM local_mail_cache");
        push_filters(&mut count, &filters);
        Some(
            count
                .build_query_scalar::<i64>()
                .fetch_one(&mut *tx)
                .await?,
        )
    } else {
        None
    };

    // One extra row tells whether another page exists.
    let probe_limit = limit as usize + 1;
    let mut raw_rows = if let Some(cursor) = &cursor {
        let mut rows =
            read_list_range(&mut tx, &filters, PageRange::SameDate(cursor), probe_limit).await?;
        let remaining = probe_limit - rows.len();
        if remaining > 0 {
            rows.extend(
                read_list_range(
                    &mut tx,
                    &filters,
                    PageRange::OlderThan(cursor.cursor_ts),
                    remaining,
                )
                .await?,
            );
        }
        rows
    } else {
        read_list_range(&mut tx, &filters, PageRange::First, probe_limit).await?
    };
    tx.commit().await?;

    let has_more = raw_rows.len() > limit as usize;
    raw_rows.truncate(limit as usize);
    // Stored previews come with the page. Missing ones are computed in
    // batches and saved in the background.
    let snippets = row_preview_snippets(pool, &raw_rows).await;
    let rows: Vec<ListRow> = raw_rows
        .iter()
        .zip(snippets)
        .map(|(row, preview_snippet)| to_list_row(row, &filters.mailbox, preview_snippet))
        .collect();
    let next_cursor = if has_more {
        rows.last().map(|row| Cursor {
            cursor_ts: row.date_ms,
            cursor_uid: row.preview.id.clone(),
        })
    } else {
        None
    };

    Ok(ListPage {
        rows,
        next_cursor,
        has_more,
        total_count,
        limit,
    })
}

fn text(row: &sqlx::sqlite::SqliteRow, column: &str) -> String {
    row.try_get::<Option<String>, _>(column)
        .ok()
        .flatten()
        .unwrap_or_default()
}

fn int(row: &sqlx::sqlite::SqliteRow, column: &str) -> i64 {
    row.try_get::<Option<i64>, _>(column)
        .ok()
        .flatten()
        .unwrap_or(0)
}

fn parse_labels(raw: &str) -> Vec<String> {
    let mut labels: Vec<String> = Vec::new();
    for label in serde_json::from_str::<Vec<String>>(raw).unwrap_or_default() {
        let trimmed = label.trim();
        if !trimmed.is_empty() && !labels.iter().any(|l| l.eq_ignore_ascii_case(trimmed)) {
            labels.push(trimmed.to_string());
        }
    }
    labels
}

fn to_list_row(
    row: &sqlx::sqlite::SqliteRow,
    mailbox: &str,
    preview_snippet: Option<String>,
) -> ListRow {
    let mut preview = MailPreview {
        uid_validity: row.try_get::<Option<u32>, _>("uid_validity").ok().flatten(),
        id: row.try_get::<String, _>("uid").unwrap_or_default(),
        message_id: text(row, "message_id"),
        in_reply_to: text(row, "in_reply_to"),
        references: text(row, "references_value"),
        name: decode_header_value(&text(row, "sender_name")),
        address: text(row, "sender_address"),
        recipient_to: decode_header_value(&text(row, "recipient_to")),
        subject: decode_header_value(&text(row, "subject")),
        date: text(row, "date_value"),
        seen: int(row, "seen") != 0,
        flagged: int(row, "flagged") != 0,
        size: int(row, "size_bytes").max(0) as usize,
        importance: int(row, "importance_value") as i32,
        content_type: text(row, "content_type"),
        category: text(row, "category"),
        labels: parse_labels(&text(row, "labels_json")),
        preview_snippet,
    };
    merge_mailbox_label_into_preview(&mut preview, mailbox);
    ListRow {
        preview,
        date_ms: int(row, "sort_ms"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    async fn pool() -> SqlitePool {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        db::init_user_db(&pool).await.unwrap();
        pool
    }

    /// 600 INBOX messages with many shared timestamps (to exercise the uid
    /// tie-break), every third unread, every fifth starred, plus noise in
    /// another folder.
    async fn seed(pool: &SqlitePool) {
        let mut tx = pool.begin().await.unwrap();
        for i in 0..600_i64 {
            let date: Option<i64> = if i % 97 == 0 { None } else { Some(i / 7) };
            sqlx::query(
                "INSERT INTO local_mail_cache
                     (uid, folder, subject, sender_name, sender_address, seen, flagged, date_ms)
                 VALUES (?, 'INBOX', ?, ?, ?, ?, ?, ?)",
            )
            .bind(i.to_string())
            .bind(format!(
                "Report {i} {}",
                if i % 4 == 0 { "invoice" } else { "note" }
            ))
            .bind(format!("Sender {}", i % 10))
            .bind(format!("s{}@example.com", i % 10))
            .bind(i % 3 != 0)
            .bind(i % 5 == 0)
            .bind(date)
            .execute(&mut *tx)
            .await
            .unwrap();
        }
        for i in 0..50 {
            sqlx::query(
                "INSERT INTO local_mail_cache (uid, folder, subject, date_ms)
                 VALUES (?, 'Archive', 'invoice', ?)",
            )
            .bind(i.to_string())
            .bind(i)
            .execute(&mut *tx)
            .await
            .unwrap();
        }
        tx.commit().await.unwrap();
    }

    async fn walk(pool: &SqlitePool, base: ListQuery) -> (Vec<(i64, String)>, i64, usize) {
        let mut seen = Vec::new();
        let mut cursor: Option<Cursor> = base.cursor_ts.map(|cursor_ts| Cursor {
            cursor_ts,
            cursor_uid: base.cursor_uid.clone().unwrap_or_default(),
        });
        let mut total = None;
        let mut pages = 0;
        loop {
            let query = ListQuery {
                cursor_ts: cursor.as_ref().map(|c| c.cursor_ts),
                cursor_uid: cursor.as_ref().map(|c| c.cursor_uid.clone()),
                include_total: Some(pages == 0),
                ..clone_query(&base)
            };
            let page = list_messages(pool, &query).await.unwrap();
            pages += 1;
            if total.is_none() {
                total = page.total_count;
            } else {
                assert!(page.total_count.is_none());
            }
            assert!(page.rows.len() <= page.limit as usize);
            seen.extend(
                page.rows
                    .iter()
                    .map(|row| (row.date_ms, row.preview.id.clone())),
            );
            assert_eq!(page.has_more, page.next_cursor.is_some());
            match page.next_cursor {
                Some(next) => cursor = Some(next),
                None => break,
            }
            assert!(pages < 10_000, "pagination did not terminate");
        }
        (seen, total.unwrap(), pages)
    }

    fn clone_query(query: &ListQuery) -> ListQuery {
        ListQuery {
            mailbox: query.mailbox.clone(),
            limit: query.limit,
            cursor_ts: query.cursor_ts,
            cursor_uid: query.cursor_uid.clone(),
            unread_only: query.unread_only,
            starred_only: query.starred_only,
            search: query.search.clone(),
            include_total: query.include_total,
        }
    }

    type FilterCase = (
        Option<bool>,
        Option<bool>,
        Option<&'static str>,
        fn(i64) -> bool,
    );

    fn assert_strictly_descending(rows: &[(i64, String)]) {
        for pair in rows.windows(2) {
            assert!(
                (pair[0].0, &pair[0].1) > (pair[1].0, &pair[1].1),
                "rows out of order: {:?} then {:?}",
                pair[0],
                pair[1]
            );
        }
    }

    #[tokio::test]
    async fn walks_every_row_once_across_pages() {
        let pool = pool().await;
        seed(&pool).await;
        for limit in [1, 7, 100, 500] {
            let (rows, total, pages) = walk(
                &pool,
                ListQuery {
                    limit: Some(limit),
                    ..Default::default()
                },
            )
            .await;
            assert_eq!(total, 600);
            assert_eq!(rows.len(), 600, "limit {limit}");
            let unique: HashSet<_> = rows.iter().map(|(_, uid)| uid.clone()).collect();
            assert_eq!(unique.len(), 600, "duplicates at limit {limit}");
            assert_strictly_descending(&rows);
            assert_eq!(pages, 600_usize.div_ceil(limit as usize));
        }
    }

    #[tokio::test]
    async fn seeks_match_the_previous_tuple_order_through_timestamp_boundaries() {
        let pool = pool().await;
        sqlx::raw_sql(
            "INSERT INTO local_mail_cache (uid, folder, date_ms, uid_validity) VALUES
                ('1', 'INBOX', 8, 7), ('10', 'INBOX', 8, 7), ('9', 'INBOX', 8, 7),
                ('é', 'INBOX', NULL, 7), ('02', 'INBOX', NULL, 7), ('9.0', 'INBOX', 0, 7),
                ('10', 'Archive', NULL, 7), ('000', 'INBOX', -1, 7),
                ('oldest', 'INBOX', -9223372036854775808, 7);
             INSERT INTO offline_sync_queue (action_type, target_folder, target_uid, uid_validity, status)
                VALUES ('move', 'INBOX', '02', 7, 'pending'), ('delete', 'INBOX', 'é', 6, 'pending');",
        )
        .execute(&pool)
        .await
        .unwrap();

        for (date, uid) in [(8, "10"), (8, "1"), (0, "é"), (0, "9.0"), (-1, "000")] {
            let expected: Vec<(i64, String)> = sqlx::query_as(&format!(
                "SELECT {SORT_DATE}, uid FROM local_mail_cache WHERE folder = 'INBOX'
                 AND ({SORT_DATE}, uid) < (?, ?) AND {VISIBLE_CACHED_MAIL}
                 ORDER BY {SORT_DATE} DESC, uid DESC"
            ))
            .bind(date)
            .bind(uid)
            .fetch_all(&pool)
            .await
            .unwrap();
            let (actual, total, _) = walk(
                &pool,
                ListQuery {
                    limit: Some(2),
                    cursor_ts: Some(date),
                    cursor_uid: Some(uid.into()),
                    ..Default::default()
                },
            )
            .await;
            assert_eq!(total, 7);
            assert_eq!(actual, expected, "cursor ({date}, {uid})");
        }
    }

    #[tokio::test]
    async fn filters_combine_and_match_a_full_scan() {
        let pool = pool().await;
        seed(&pool).await;
        let cases: [FilterCase; 6] = [
            (Some(true), None, None, |i| i % 3 == 0),
            (None, Some(true), None, |i| i % 5 == 0),
            (Some(true), Some(true), None, |i| i % 15 == 0),
            (None, None, Some("INVOICE"), |i| i % 4 == 0),
            (Some(true), None, Some("invoice"), |i| i % 12 == 0),
            (None, Some(true), Some("sender 5"), |i| {
                i % 10 == 5 && i % 5 == 0
            }),
        ];
        for (unread, starred, search, expect) in cases {
            let (rows, total, _) = walk(
                &pool,
                ListQuery {
                    limit: Some(37),
                    unread_only: unread,
                    starred_only: starred,
                    search: search.map(str::to_string),
                    ..Default::default()
                },
            )
            .await;
            let expected: HashSet<String> = (0..600)
                .filter(|i| expect(*i))
                .map(|i| i.to_string())
                .collect();
            let got: HashSet<String> = rows.iter().map(|(_, uid)| uid.clone()).collect();
            assert_eq!(got.len(), rows.len(), "duplicates for {search:?}");
            assert_eq!(got, expected, "{unread:?} {starred:?} {search:?}");
            assert_eq!(total as usize, expected.len());
            assert_strictly_descending(&rows);
        }
    }

    #[tokio::test]
    async fn pages_stay_stable_when_new_mail_arrives_mid_walk() {
        let pool = pool().await;
        seed(&pool).await;
        let first = list_messages(
            &pool,
            &ListQuery {
                limit: Some(50),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        // New mail lands above the cursor; an OFFSET walk would repeat rows.
        for i in 0..25 {
            sqlx::query(
                "INSERT INTO local_mail_cache (uid, folder, date_ms) VALUES (?, 'INBOX', 9999)",
            )
            .bind(format!("new{i}"))
            .execute(&pool)
            .await
            .unwrap();
        }
        let cursor = first.next_cursor.unwrap();
        let (rest, _, _) = walk(
            &pool,
            ListQuery {
                limit: Some(50),
                cursor_ts: Some(cursor.cursor_ts),
                cursor_uid: Some(cursor.cursor_uid),
                ..Default::default()
            },
        )
        .await;
        let mut all: Vec<(i64, String)> = first
            .rows
            .iter()
            .map(|row| (row.date_ms, row.preview.id.clone()))
            .collect();
        all.extend(rest);
        let unique: HashSet<_> = all.iter().map(|(_, uid)| uid.clone()).collect();
        assert_eq!(all.len(), 600);
        assert_eq!(unique.len(), 600);
        assert!(!unique.iter().any(|uid| uid.starts_with("new")));
    }

    #[tokio::test]
    async fn hides_pending_removals_and_other_folders() {
        let pool = pool().await;
        seed(&pool).await;
        sqlx::query(
            "INSERT INTO offline_sync_queue (action_type, target_folder, target_uid, status)
             VALUES ('delete', 'INBOX', '42', 'pending')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let (rows, total, _) = walk(
            &pool,
            ListQuery {
                mailbox: Some("inbox".to_string()),
                limit: Some(200),
                ..Default::default()
            },
        )
        .await;
        assert_eq!(total, 599);
        assert!(!rows.iter().any(|(_, uid)| uid == "42"));

        let archive = list_messages(
            &pool,
            &ListQuery {
                mailbox: Some("Archive".to_string()),
                limit: Some(500),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(archive.total_count, Some(50));
        assert!(!archive.has_more);
    }

    #[tokio::test]
    async fn search_treats_wildcards_literally() {
        let pool = pool().await;
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, folder, subject, date_ms)
             VALUES ('1', 'INBOX', '100% off', 1), ('2', 'INBOX', '100 off', 2),
                    ('3', 'INBOX', 'a_b', 3), ('4', 'INBOX', 'axb', 4),
                    ('5', 'INBOX', 'ÇAĞRI IŞIĞI', 5)",
        )
        .execute(&pool)
        .await
        .unwrap();
        for (needle, expected) in [
            ("100%", vec!["1"]),
            ("a_b", vec!["3"]),
            ("çağrı\0ışığı", vec!["5"]),
        ] {
            let page = list_messages(
                &pool,
                &ListQuery {
                    search: Some(needle.to_string()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            let ids: Vec<_> = page.rows.iter().map(|r| r.preview.id.as_str()).collect();
            assert_eq!(ids, expected, "{needle}");
        }
    }

    #[tokio::test]
    async fn rejects_half_a_cursor_and_clamps_limit() {
        let pool = pool().await;
        seed(&pool).await;
        let error = list_messages(
            &pool,
            &ListQuery {
                cursor_ts: Some(5),
                ..Default::default()
            },
        )
        .await;
        assert!(error.is_err());
        let page = list_messages(
            &pool,
            &ListQuery {
                limit: Some(10_000),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(page.limit, MAX_LIMIT);
        assert_eq!(page.rows.len(), MAX_LIMIT as usize);
        let page = list_messages(
            &pool,
            &ListQuery {
                limit: Some(0),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(page.rows.len(), 1);
    }

    #[tokio::test]
    async fn user_database_upgrade_installs_list_index_for_existing_messages() {
        let pool = pool().await;
        sqlx::query("DROP INDEX idx_messages_mailbox_date_uid")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO local_mail_cache (uid, folder, subject) VALUES ('42', 'INBOX', 'Existing mail')")
            .execute(&pool)
            .await
            .unwrap();

        db::init_user_db(&pool).await.unwrap();

        let page = list_messages(&pool, &ListQuery::default()).await.unwrap();
        assert_eq!(page.rows.len(), 1);
        assert_eq!(page.rows[0].preview.id, "42");
    }

    #[tokio::test]
    async fn rows_carry_clean_previews_and_store_computed_ones() {
        let pool = pool().await;
        sqlx::query(
            "INSERT INTO local_mail_cache
                 (uid, folder, date_ms, plain_body, html_body, preview_snippet) VALUES
             ('1', 'INBOX', 60, 'Görüşürüz,\nAyşe\n\nOn Mon, Bob wrote:\n> önceki ileti', NULL, NULL),
             ('2', 'INBOX', 50, NULL,
              '<p>Fatura&nbsp;<b>ektedir</b></p><blockquote>eski</blockquote>', NULL),
             ('3', 'INBOX', 40, NULL, NULL, NULL),
             ('4', 'INBOX', 30, '', '', NULL),
             ('5', 'INBOX', 20, '> only quoted', NULL, NULL),
             ('6', 'INBOX', 10, 'Ignored body', NULL, 'Stored preview')",
        )
        .execute(&pool)
        .await
        .unwrap();

        let page = list_messages(&pool, &ListQuery::default()).await.unwrap();
        let previews: Vec<_> = page
            .rows
            .iter()
            .map(|row| {
                (
                    row.preview.id.as_str(),
                    row.preview.preview_snippet.as_deref(),
                )
            })
            .collect();
        assert_eq!(
            previews,
            [
                ("1", Some("Görüşürüz, Ayşe")),
                ("2", Some("Fatura ektedir")),
                ("3", None),
                ("4", None),
                ("5", None),
                ("6", Some("Stored preview")),
            ]
        );

        let payload = serde_json::to_value(&page).unwrap();
        assert_eq!(payload["rows"][0]["preview_snippet"], "Görüşürüz, Ayşe");
        assert_eq!(payload["rows"][0]["date_ms"], 60);
        for empty in 2..5 {
            assert!(
                payload["rows"][empty].get("preview_snippet").is_none(),
                "row {empty} should omit preview_snippet"
            );
        }

        // Computed previews are written back so later pages read them stored.
        let mut stored = Vec::new();
        for _ in 0..100 {
            stored = sqlx::query_as::<_, (String, Option<String>)>(
                "SELECT uid, preview_snippet FROM local_mail_cache ORDER BY uid",
            )
            .fetch_all(&pool)
            .await
            .unwrap();
            if stored[0].1.is_some() && stored[1].1.is_some() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert_eq!(stored[0].1.as_deref(), Some("Görüşürüz, Ayşe"));
        assert_eq!(stored[1].1.as_deref(), Some("Fatura ektedir"));
        assert_eq!(stored[2].1, None, "no body, nothing to store");
        assert_eq!(
            stored[4].1.as_deref(),
            Some(""),
            "quote-only body stores empty"
        );

        let again = list_messages(&pool, &ListQuery::default()).await.unwrap();
        let again: Vec<_> = again
            .rows
            .iter()
            .map(|row| row.preview.preview_snippet.as_deref())
            .collect();
        assert_eq!(
            again,
            [
                Some("Görüşürüz, Ayşe"),
                Some("Fatura ektedir"),
                None,
                None,
                None,
                Some("Stored preview"),
            ]
        );
    }

    #[tokio::test]
    async fn query_plan_seeks_the_index_without_sorting() {
        let pool = pool().await;
        seed(&pool).await;
        let plan: Vec<String> = sqlx::query(&format!(
            "EXPLAIN QUERY PLAN SELECT uid FROM local_mail_cache
             INDEXED BY idx_messages_mailbox_date_uid
             WHERE folder = 'INBOX' AND ({SORT_DATE}, uid) < (5, '30')
             ORDER BY {SORT_DATE} DESC, uid DESC LIMIT 101"
        ))
        .fetch_all(&pool)
        .await
        .unwrap()
        .iter()
        .map(|row| row.get::<String, _>("detail"))
        .collect();
        let plan = plan.join("\n");
        assert!(plan.contains("idx_messages_mailbox_date_uid"), "{plan}");
        assert!(!plan.contains("TEMP B-TREE"), "{plan}");
    }
}
