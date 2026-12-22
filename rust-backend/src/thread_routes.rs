//! Cross-folder conversation threading over the offline mail cache.
//!
//! A thread is first built from the RFC 5322 reference graph: `Message-ID`,
//! `In-Reply-To` and `References` link messages in any cached folder, so a
//! reply in Sent joins the INBOX message it answers. When a message carries
//! no usable references (common with some webmail clients), a normalized
//! subject fallback adds it, but only when it shares a participant with the
//! thread and was sent close in time to a message already in it, so two
//! unrelated "Meeting" mails never merge.
//!
//! Trash and Spam are left out unless the anchor message itself is there.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    routing::get,
    Json, Router,
};
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use sqlx::{QueryBuilder, Row, Sqlite, SqlitePool};

use crate::{
    db,
    error::AppError,
    mail_models::{is_label_mailbox, mailbox_identity, MailboxEntry},
    mail_routes::MailAppState,
    offline_routes::{decode_header_value, VISIBLE_CACHED_MAIL},
    offline_search_helpers::fold_for_search,
};

/// Hard cap on the size of one returned conversation.
pub const MAX_THREAD_MESSAGES: usize = 500;
/// Reference-graph expansion rounds; each round follows one hop.
const MAX_GRAPH_ROUNDS: usize = 32;
/// A subject-only match must lie this close to a message already in the thread.
const SUBJECT_WINDOW_MS: i64 = 14 * 24 * 60 * 60 * 1000;
/// Subject fallback candidates scanned per round.
const SUBJECT_SCAN_LIMIT: i64 = 2000;
const SNIPPET_CHARS: usize = 200;

const HAS_ATTACHMENT_SQL: &str = "(LOWER(COALESCE(content_type, '')) LIKE 'multipart/mixed%' \
     OR LOWER(COALESCE(content_type, '')) LIKE 'multipart/related%' \
     OR LOWER(COALESCE(content_type, '')) LIKE 'multipart/report%')";

pub fn routes() -> Router<Arc<MailAppState>> {
    Router::new().route(
        "/api/offline/{account_id}/threads/by-message",
        get(thread_by_message_handler),
    )
}

#[derive(Debug, Default, Deserialize)]
pub struct ThreadQuery {
    #[serde(default)]
    pub mailbox: Option<String>,
    #[serde(default)]
    pub uid: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Participant {
    pub name: String,
    pub address: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ThreadMessage {
    pub mailbox: String,
    pub uid: String,
    pub uid_validity: Option<i64>,
    pub message_id: String,
    pub subject: String,
    pub from: Participant,
    pub to: String,
    pub date: String,
    pub date_ms: i64,
    pub snippet: String,
    pub is_sent: bool,
    pub is_unread: bool,
    pub has_attachments: bool,
    pub is_anchor: bool,
    /// Every cached folder holding a copy of this message (e.g. Gmail labels).
    pub folders: Vec<String>,
    /// How the message joined: "anchor", "references" or "subject".
    pub matched_by: &'static str,
}

#[derive(Debug, Serialize)]
pub struct ThreadResponse {
    pub anchor: AnchorRef,
    pub subject: String,
    pub messages: Vec<ThreadMessage>,
    pub folders: Vec<String>,
    pub truncated: bool,
}

#[derive(Debug, Serialize)]
pub struct AnchorRef {
    pub mailbox: String,
    pub uid: String,
}

pub async fn thread_by_message_handler(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Query(query): Query<ThreadQuery>,
) -> Result<Json<ThreadResponse>, AppError> {
    let mailbox = query
        .mailbox
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| AppError::BadRequest("mailbox is required".into()))?
        .to_string();
    let uid = query
        .uid
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| AppError::BadRequest("uid is required".into()))?
        .to_string();
    let own_address = account_address(&state, account_id).await;
    let pool = db::get_existing_user_db_pool(&state._db, account_id).await?;
    let thread = load_thread(&pool, &mailbox, &uid, own_address.as_deref()).await?;
    thread
        .map(Json)
        .ok_or_else(|| AppError::BadRequest("Message not found".into()))
}

async fn account_address(state: &MailAppState, account_id: i64) -> Option<String> {
    let inner = state._db.ensure_ready(false).await.ok()?;
    sqlx::query_scalar::<_, String>("SELECT email_address FROM accounts WHERE account_id = ?")
        .bind(account_id)
        .fetch_optional(&inner.general_pool)
        .await
        .ok()
        .flatten()
        .map(|address| address.trim().to_lowercase())
        .filter(|address| !address.is_empty())
}

// ---------------------------------------------------------------------------
// Normalization helpers
// ---------------------------------------------------------------------------

/// Extracts normalized message ids (lowercase, without angle brackets) from a
/// header value. A bare id without brackets is accepted as one token.
pub(crate) fn parse_message_ids(raw: &str) -> Vec<String> {
    let mut ids = Vec::new();
    let mut rest = raw;
    while let Some(start) = rest.find('<') {
        let after = &rest[start + 1..];
        let Some(end) = after.find('>') else { break };
        let id = after[..end].trim();
        if !id.is_empty() && !id.contains(char::is_whitespace) {
            ids.push(id.to_lowercase());
        }
        rest = &after[end + 1..];
    }
    if ids.is_empty() {
        let bare = raw.trim();
        if !bare.is_empty() && !bare.contains(char::is_whitespace) && bare.contains('@') {
            ids.push(bare.trim_matches(['<', '>']).to_lowercase());
        }
    }
    ids
}

/// Reply/forward prefixes in English, Turkish, German and Nordic clients.
const SUBJECT_PREFIXES: &[&str] = &[
    "re", "fwd", "fw", "ynt", "ilt", "aw", "wg", "sv", "vs", "antw",
];

/// Folds case (Turkish-aware), strips any chain of reply/forward prefixes
/// such as `Re: Ynt: İlt: AW:` or `Re[2]:`, and collapses whitespace.
pub(crate) fn normalize_subject(subject: &str) -> String {
    let folded = fold_for_search(subject);
    let mut current = folded.trim();
    loop {
        let before = current;
        current = current.trim_start_matches(|c: char| c.is_whitespace());
        for prefix in SUBJECT_PREFIXES {
            if let Some(after) = current.strip_prefix(prefix) {
                let after = strip_counter(after).trim_start();
                if let Some(after) = after.strip_prefix([':', '：']) {
                    current = after.trim_start();
                    break;
                }
            }
        }
        if current == before {
            break;
        }
    }
    current.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Strips an optional reply counter such as `[2]` or `(3)` after a prefix.
fn strip_counter(text: &str) -> &str {
    for (open, close) in [('[', ']'), ('(', ')')] {
        if let Some(inner) = text.strip_prefix(open) {
            if let Some(end) = inner.find(close) {
                if inner[..end].chars().all(|c| c.is_ascii_digit()) {
                    return &inner[end + 1..];
                }
            }
        }
    }
    text
}

/// Lowercase email addresses found in a header value.
fn addresses(raw: &str) -> HashSet<String> {
    raw.split([',', ';', ' ', '<', '>', '"', '\t', '\n', '\r'])
        .map(|token| token.trim().trim_matches(['(', ')', '\'']).to_lowercase())
        .filter(|token| token.contains('@') && !token.starts_with('@') && !token.ends_with('@'))
        .collect()
}

fn snippet_from(plain: Option<&str>, html: Option<&str>) -> String {
    let source = match plain.map(str::trim).filter(|text| !text.is_empty()) {
        Some(text) => text.to_string(),
        None => strip_html(html.unwrap_or_default()),
    };
    let collapsed = source
        .lines()
        .map(str::trim)
        .filter(|line| !line.starts_with('>'))
        .collect::<Vec<_>>()
        .join(" ");
    let collapsed = collapsed.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut snippet: String = collapsed.chars().take(SNIPPET_CHARS).collect();
    if collapsed.chars().count() > SNIPPET_CHARS {
        snippet.push('…');
    }
    snippet
}

fn starts_with_ignore_case(text: &str, prefix: &str) -> bool {
    text.get(..prefix.len())
        .is_some_and(|head| head.eq_ignore_ascii_case(prefix))
}

fn strip_html(html: &str) -> String {
    let mut out = String::with_capacity(html.len().min(8192));
    let mut rest = html;
    while !rest.is_empty() && out.len() < 8192 {
        let skip_to = if starts_with_ignore_case(rest, "<style") {
            Some("</style>")
        } else if starts_with_ignore_case(rest, "<script") {
            Some("</script>")
        } else {
            None
        };
        if let Some(close) = skip_to {
            rest = (0..rest.len())
                .filter(|index| rest.is_char_boundary(*index))
                .find(|index| starts_with_ignore_case(&rest[*index..], close))
                .map(|index| &rest[index + close.len()..])
                .unwrap_or("");
            continue;
        }
        if rest.starts_with('<') {
            rest = rest.find('>').map(|end| &rest[end + 1..]).unwrap_or("");
            out.push(' ');
            continue;
        }
        let ch = rest.chars().next().unwrap_or(' ');
        out.push(ch);
        rest = &rest[ch.len_utf8()..];
    }
    out.replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
}

// ---------------------------------------------------------------------------
// Folder classification
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FolderKind {
    Sent,
    Excluded,
    AllMail,
    Other,
}

fn folder_kind(folder: &str, entries: &[MailboxEntry]) -> FolderKind {
    let identity = mailbox_identity(folder);
    if let Some(role) = entries
        .iter()
        .find(|entry| entry.name == identity)
        .and_then(|entry| entry.role.as_deref())
    {
        match role {
            "sent" => return FolderKind::Sent,
            "trash" | "junk" | "spam" => return FolderKind::Excluded,
            "all" => return FolderKind::AllMail,
            _ => {}
        }
    }
    let leaf = fold_for_search(folder.rsplit(['/', '.']).next().unwrap_or(folder).trim());
    match leaf.as_str() {
        "sent"
        | "sent items"
        | "sent messages"
        | "sent mail"
        | "gönderilmiş"
        | "gönderilen"
        | "gönderilmiş öğeler"
        | "gönderilenler" => FolderKind::Sent,
        "trash" | "bin" | "deleted" | "deleted items" | "deleted messages" | "çöp kutusu"
        | "cop kutusu" | "çöp" | "spam" | "junk" | "junk e-mail" | "junk email" | "istenmeyen"
        | "gereksiz" | "gereksiz e-posta" => FolderKind::Excluded,
        "all mail" | "tüm postalar" => FolderKind::AllMail,
        _ => FolderKind::Other,
    }
}

// ---------------------------------------------------------------------------
// Thread assembly
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct CachedRow {
    row_id: i64,
    uid: String,
    folder: String,
    uid_validity: Option<i64>,
    message_id: String,
    in_reply_to: String,
    references: String,
    sender_name: String,
    sender_address: String,
    recipient_to: String,
    cc: String,
    subject: String,
    date: String,
    date_ms: i64,
    seen: bool,
    has_attachments: bool,
    plain_body: Option<String>,
    html_body: Option<String>,
}

impl CachedRow {
    fn own_ids(&self) -> Vec<String> {
        parse_message_ids(&self.message_id)
    }

    fn linked_ids(&self) -> Vec<String> {
        let mut ids = parse_message_ids(&self.in_reply_to);
        ids.extend(parse_message_ids(&self.references));
        ids
    }

    fn all_ids(&self) -> Vec<String> {
        let mut ids = self.own_ids();
        ids.extend(self.linked_ids());
        ids
    }

    fn participants(&self) -> HashSet<String> {
        let mut set = addresses(&self.sender_address);
        set.extend(addresses(&self.recipient_to));
        set.extend(addresses(&self.cc));
        set
    }

    fn decoded_subject(&self) -> String {
        decode_header_value(&self.subject)
    }

    /// Dedupe key: the Message-ID, or the row itself when it has none.
    fn identity(&self) -> String {
        self.own_ids()
            .into_iter()
            .next()
            .unwrap_or_else(|| format!("row:{}", self.row_id))
    }
}

const ROW_COLUMNS: &str = "id, uid, folder, uid_validity,
    COALESCE(message_id, '') AS message_id, COALESCE(in_reply_to, '') AS in_reply_to,
    COALESCE(references_value, '') AS references_value,
    COALESCE(sender_name, '') AS sender_name, COALESCE(sender_address, '') AS sender_address,
    COALESCE(recipient_to, '') AS recipient_to, COALESCE(cc_value, '') AS cc_value,
    COALESCE(subject, '') AS subject, COALESCE(date_value, '') AS date_value,
    COALESCE(date_ms, 0) AS date_ms, COALESCE(seen, 0) AS seen,
    substr(plain_body, 1, 4096) AS plain_body, substr(html_body, 1, 16384) AS html_body,";

fn row_from(row: &sqlx::sqlite::SqliteRow) -> Result<CachedRow, sqlx::Error> {
    Ok(CachedRow {
        row_id: row.try_get("id")?,
        uid: row.try_get("uid")?,
        folder: row.try_get("folder")?,
        uid_validity: row.try_get("uid_validity")?,
        message_id: row.try_get("message_id")?,
        in_reply_to: row.try_get("in_reply_to")?,
        references: row.try_get("references_value")?,
        sender_name: row.try_get("sender_name")?,
        sender_address: row.try_get("sender_address")?,
        recipient_to: row.try_get("recipient_to")?,
        cc: row.try_get("cc_value")?,
        subject: row.try_get("subject")?,
        date: row.try_get("date_value")?,
        date_ms: row.try_get("date_ms")?,
        seen: row.try_get("seen")?,
        has_attachments: row.try_get("has_attachments")?,
        plain_body: row.try_get("plain_body")?,
        html_body: row.try_get("html_body")?,
    })
}

fn select_rows() -> QueryBuilder<'static, Sqlite> {
    let mut query = QueryBuilder::<Sqlite>::new("SELECT ");
    query
        .push(ROW_COLUMNS)
        .push(" ")
        .push(HAS_ATTACHMENT_SQL)
        .push(" AS has_attachments FROM local_mail_cache WHERE ")
        .push(VISIBLE_CACHED_MAIL);
    query
}

fn escape_like(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

/// Rows whose id headers mention any of `ids`; exact token matching follows
/// in Rust, the LIKE filter only narrows the scan.
async fn rows_mentioning(pool: &SqlitePool, ids: &[String]) -> Result<Vec<CachedRow>, sqlx::Error> {
    let mut found = Vec::new();
    for chunk in ids.chunks(40) {
        let mut query = select_rows();
        query.push(" AND (");
        for (index, id) in chunk.iter().enumerate() {
            if index > 0 {
                query.push(" OR ");
            }
            let pattern = format!("%{}%", escape_like(id));
            for (column_index, column) in ["message_id", "in_reply_to", "references_value"]
                .iter()
                .enumerate()
            {
                if column_index > 0 {
                    query.push(" OR ");
                }
                query
                    .push("LOWER(COALESCE(")
                    .push(*column)
                    .push(", '')) LIKE ")
                    .push_bind(pattern.clone())
                    .push(" ESCAPE '\\'");
            }
        }
        // SQLite's LOWER only folds ASCII. Pass Unicode headers through
        // for exact token matching with the same case conversion as the IDs.
        for column in ["message_id", "in_reply_to", "references_value"] {
            query
                .push(" OR length(CAST(")
                .push(column)
                .push(" AS BLOB)) > length(")
                .push(column)
                .push(")");
        }
        query.push(") ORDER BY date_ms DESC, id DESC");
        let mut rows = query.build().fetch(pool);
        let mut matched = 0;
        while let Some(row) = rows.try_next().await? {
            let row = row_from(&row)?;
            if row.all_ids().iter().any(|id| chunk.contains(id)) {
                found.push(row);
                matched += 1;
                if matched == MAX_THREAD_MESSAGES * 4 {
                    break;
                }
            }
        }
    }
    Ok(found)
}

async fn rows_in_window(
    pool: &SqlitePool,
    from_ms: i64,
    to_ms: i64,
) -> Result<Vec<CachedRow>, sqlx::Error> {
    let mut query = select_rows();
    query
        .push(" AND COALESCE(date_ms, 0) BETWEEN ")
        .push_bind(from_ms)
        .push(" AND ")
        .push_bind(to_ms)
        .push(" ORDER BY date_ms DESC LIMIT ")
        .push_bind(SUBJECT_SCAN_LIMIT);
    query
        .build()
        .fetch_all(pool)
        .await?
        .iter()
        .map(row_from)
        .collect()
}

struct Builder<'a> {
    entries: &'a [MailboxEntry],
    include_excluded: bool,
    rows: HashMap<i64, (CachedRow, &'static str)>,
    ids: HashSet<String>,
}

impl Builder<'_> {
    fn admissible(&self, row: &CachedRow) -> bool {
        self.include_excluded || folder_kind(&row.folder, self.entries) != FolderKind::Excluded
    }

    fn add(&mut self, row: CachedRow, matched_by: &'static str) -> Vec<String> {
        if self.rows.contains_key(&row.row_id) || !self.admissible(&row) {
            return Vec::new();
        }
        let fresh: Vec<String> = row
            .all_ids()
            .into_iter()
            .filter(|id| self.ids.insert(id.clone()))
            .collect();
        self.rows.insert(row.row_id, (row, matched_by));
        fresh
    }

    fn links_to_thread(&self, row: &CachedRow) -> bool {
        row.all_ids().iter().any(|id| self.ids.contains(id))
    }

    fn full(&self) -> bool {
        self.rows.len() >= MAX_THREAD_MESSAGES
    }

    async fn expand_graph(
        &mut self,
        pool: &SqlitePool,
        mut frontier: Vec<String>,
    ) -> Result<(), sqlx::Error> {
        for _ in 0..MAX_GRAPH_ROUNDS {
            if frontier.is_empty() || self.full() {
                break;
            }
            let candidates = rows_mentioning(pool, &frontier).await?;
            let mut next = Vec::new();
            for row in candidates {
                if self.full() {
                    break;
                }
                if self.links_to_thread(&row) {
                    next.extend(self.add(row, "references"));
                }
            }
            frontier = next;
        }
        Ok(())
    }

    /// Adds subject-only matches that share a participant with the thread and
    /// lie within [`SUBJECT_WINDOW_MS`] of one of its messages. Returns the
    /// ids newly reachable through the added rows.
    async fn subject_fallback(
        &mut self,
        pool: &SqlitePool,
        subject_key: &str,
    ) -> Result<Vec<String>, sqlx::Error> {
        if subject_key.chars().count() < 3 || self.full() {
            return Ok(Vec::new());
        }
        let dates: Vec<i64> = self
            .rows
            .values()
            .map(|(row, _)| row.date_ms)
            .filter(|date| *date > 0)
            .collect();
        let (Some(min), Some(max)) = (dates.iter().min(), dates.iter().max()) else {
            return Ok(Vec::new());
        };
        let participants: HashSet<String> = self
            .rows
            .values()
            .flat_map(|(row, _)| row.participants())
            .collect();
        let candidates = rows_in_window(
            pool,
            min.saturating_sub(SUBJECT_WINDOW_MS),
            max.saturating_add(SUBJECT_WINDOW_MS),
        )
        .await?;
        let mut fresh = Vec::new();
        for row in candidates {
            if self.full() || self.rows.contains_key(&row.row_id) {
                continue;
            }
            if normalize_subject(&row.decoded_subject()) != subject_key {
                continue;
            }
            if row.participants().is_disjoint(&participants) {
                continue;
            }
            if row.date_ms <= 0
                || !dates
                    .iter()
                    .any(|date| (date - row.date_ms).abs() <= SUBJECT_WINDOW_MS)
            {
                continue;
            }
            // A message whose own references point at a different known
            // conversation must not be pulled in by subject alone.
            let linked = row.linked_ids();
            if !linked.is_empty() && !linked.iter().any(|id| self.ids.contains(id)) {
                let foreign = rows_mentioning(pool, &linked).await?;
                if foreign.iter().any(|other| {
                    other.row_id != row.row_id
                        && !self.rows.contains_key(&other.row_id)
                        && other.all_ids().iter().any(|id| linked.contains(id))
                }) {
                    continue;
                }
            }
            fresh.extend(self.add(row, "subject"));
        }
        Ok(fresh)
    }
}

/// Builds the conversation containing `(mailbox, uid)`, or `None` when that
/// message is not in the cache.
pub(crate) async fn load_thread(
    pool: &SqlitePool,
    mailbox: &str,
    uid: &str,
    own_address: Option<&str>,
) -> Result<Option<ThreadResponse>, sqlx::Error> {
    let mailbox = mailbox_identity(mailbox).to_string();
    let mut query = select_rows();
    query
        .push(" AND uid = ")
        .push_bind(uid.to_string())
        .push(" AND (folder = ")
        .push_bind(mailbox.clone())
        .push(" OR (")
        .push_bind(mailbox.clone())
        .push(" = 'INBOX' AND UPPER(folder) = 'INBOX')) LIMIT 1");
    let Some(anchor_row) = query.build().fetch_optional(pool).await? else {
        return Ok(None);
    };
    let anchor = row_from(&anchor_row)?;
    let entries = db::cached_mailbox_entries(&mut *pool.acquire().await?).await?;
    let include_excluded = folder_kind(&anchor.folder, &entries) == FolderKind::Excluded;
    let subject_key = normalize_subject(&anchor.decoded_subject());
    let anchor_id = anchor.row_id;

    let mut builder = Builder {
        entries: &entries,
        include_excluded: true,
        rows: HashMap::new(),
        ids: HashSet::new(),
    };
    let frontier = builder.add(anchor, "anchor");
    builder.include_excluded = include_excluded;
    builder.expand_graph(pool, frontier).await?;
    for _ in 0..3 {
        let fresh = builder.subject_fallback(pool, &subject_key).await?;
        if fresh.is_empty() {
            break;
        }
        builder.expand_graph(pool, fresh).await?;
    }
    let truncated = builder.full();

    Ok(Some(assemble(
        builder.rows,
        anchor_id,
        &entries,
        own_address,
        mailbox,
        uid,
        truncated,
    )))
}

fn copy_rank(row: &CachedRow, anchor_id: i64, entries: &[MailboxEntry]) -> u8 {
    if row.row_id == anchor_id {
        return 0;
    }
    match folder_kind(&row.folder, entries) {
        FolderKind::Sent => 1,
        _ if mailbox_identity(&row.folder) == "INBOX" => 2,
        FolderKind::Other if !is_label_mailbox(&row.folder) => 3,
        FolderKind::Other => 4,
        FolderKind::AllMail => 5,
        FolderKind::Excluded => 6,
    }
}

fn assemble(
    rows: HashMap<i64, (CachedRow, &'static str)>,
    anchor_id: i64,
    entries: &[MailboxEntry],
    own_address: Option<&str>,
    mailbox: String,
    uid: &str,
    truncated: bool,
) -> ThreadResponse {
    let mut groups: HashMap<String, Vec<(CachedRow, &'static str)>> = HashMap::new();
    for (row, matched_by) in rows.into_values() {
        groups
            .entry(row.identity())
            .or_default()
            .push((row, matched_by));
    }
    let own_address = own_address.map(str::to_lowercase);
    let mut messages: Vec<ThreadMessage> = groups
        .into_values()
        .map(|mut copies| {
            copies.sort_by_key(|(row, _)| (copy_rank(row, anchor_id, entries), row.row_id));
            // Copies of equal rank are ordered by row id, so a folder holding
            // two copies need not be adjacent: `dedup` alone would miss it.
            let mut folders: Vec<String> = Vec::new();
            for (row, _) in &copies {
                if !folders.contains(&row.folder) {
                    folders.push(row.folder.clone());
                }
            }
            let is_anchor = copies.iter().any(|(row, _)| row.row_id == anchor_id);
            let any_sent_folder = copies
                .iter()
                .any(|(row, _)| folder_kind(&row.folder, entries) == FolderKind::Sent);
            let any_unread = copies.iter().any(|(row, _)| !row.seen);
            let (row, matched_by) = copies.swap_remove(0);
            let from_self = own_address
                .as_deref()
                .is_some_and(|own| addresses(&row.sender_address).contains(own));
            ThreadMessage {
                snippet: snippet_from(row.plain_body.as_deref(), row.html_body.as_deref()),
                subject: row.decoded_subject(),
                from: Participant {
                    name: decode_header_value(&row.sender_name),
                    address: row.sender_address.trim().to_string(),
                },
                to: decode_header_value(&row.recipient_to),
                is_sent: any_sent_folder || from_self,
                is_unread: any_unread,
                has_attachments: row.has_attachments,
                is_anchor,
                folders,
                matched_by: if is_anchor { "anchor" } else { matched_by },
                mailbox: row.folder,
                uid: row.uid,
                uid_validity: row.uid_validity,
                message_id: row.message_id.trim().to_string(),
                date: row.date,
                date_ms: row.date_ms,
            }
        })
        .collect();
    messages.sort_by(|a, b| {
        a.date_ms
            .cmp(&b.date_ms)
            .then_with(|| a.mailbox.cmp(&b.mailbox))
            .then_with(|| a.uid.cmp(&b.uid))
    });
    let mut folders: Vec<String> = Vec::new();
    for message in &messages {
        for folder in &message.folders {
            if !folders.contains(folder) {
                folders.push(folder.clone());
            }
        }
    }
    let subject = messages
        .iter()
        .find(|message| message.is_anchor)
        .map(|message| message.subject.clone())
        .unwrap_or_default();
    ThreadResponse {
        anchor: AnchorRef {
            mailbox,
            uid: uid.to_string(),
        },
        subject,
        messages,
        folders,
        truncated,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: i64 = 24 * 60 * 60 * 1000;
    const BASE: i64 = 1_765_000_000_000;

    async fn pool() -> SqlitePool {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        db::init_user_db(&pool).await.unwrap();
        pool
    }

    #[derive(Default)]
    struct Mail<'a> {
        uid: &'a str,
        folder: &'a str,
        message_id: &'a str,
        in_reply_to: &'a str,
        references: &'a str,
        from: &'a str,
        to: &'a str,
        subject: &'a str,
        date_ms: i64,
        seen: bool,
        body: &'a str,
    }

    async fn insert(pool: &SqlitePool, mail: Mail<'_>) {
        sqlx::query(
            "INSERT INTO local_mail_cache
                 (uid, folder, uid_validity, message_id, in_reply_to, references_value,
                  sender_name, sender_address, recipient_to, subject, date_value, date_ms,
                  seen, plain_body, content_type)
             VALUES (?, ?, 7, ?, ?, ?, '', ?, ?, ?, '', ?, ?, ?, 'text/plain')",
        )
        .bind(mail.uid)
        .bind(mail.folder)
        .bind(mail.message_id)
        .bind(mail.in_reply_to)
        .bind(mail.references)
        .bind(mail.from)
        .bind(mail.to)
        .bind(mail.subject)
        .bind(mail.date_ms)
        .bind(mail.seen)
        .bind(mail.body)
        .execute(pool)
        .await
        .unwrap();
    }

    async fn set_roles(pool: &SqlitePool, roles: &[(&str, &str)]) {
        let entries: Vec<MailboxEntry> = roles
            .iter()
            .map(|(name, role)| MailboxEntry {
                name: name.to_string(),
                role: Some(role.to_string()),
                selectable: true,
            })
            .collect();
        sqlx::query(
            "INSERT INTO mailbox_capabilities_cache (capability_key, capability_value)
             VALUES ('special_use', ?)",
        )
        .bind(serde_json::to_string(&entries).unwrap())
        .execute(pool)
        .await
        .unwrap();
    }

    fn uids(thread: &ThreadResponse) -> Vec<(String, String)> {
        thread
            .messages
            .iter()
            .map(|message| (message.mailbox.clone(), message.uid.clone()))
            .collect()
    }

    fn pair(mailbox: &str, uid: &str) -> (String, String) {
        (mailbox.to_string(), uid.to_string())
    }

    #[test]
    fn parses_message_ids_with_and_without_brackets() {
        assert_eq!(
            parse_message_ids("<A@x.org> <b@Y.org>\r\n <c@z>"),
            vec!["a@x.org", "b@y.org", "c@z"]
        );
        assert_eq!(parse_message_ids("bare@host"), vec!["bare@host"]);
        assert!(parse_message_ids("").is_empty());
        assert!(parse_message_ids("not an id").is_empty());
    }

    #[test]
    fn normalizes_reply_and_forward_prefixes() {
        assert_eq!(
            normalize_subject("Re: Ynt: İlt: Bütçe Planı"),
            "bütçe plani"
        );
        assert_eq!(normalize_subject("YNT: bütçe   PLANI"), "bütçe plani");
        assert_eq!(normalize_subject("AW: WG: Fwd: Angebot"), "angebot");
        assert_eq!(normalize_subject("Re[2]: Re(3): Status"), "status");
        assert_eq!(normalize_subject("Ilt: Rapor"), "rapor");
        assert_eq!(normalize_subject("Reunion plan"), "reunion plan");
        assert_eq!(normalize_subject("Read me"), "read me");
    }

    #[test]
    fn classifies_folders_by_role_then_name() {
        let entries = vec![MailboxEntry {
            name: "[Gmail]/Bin".into(),
            role: Some("trash".into()),
            selectable: true,
        }];
        assert_eq!(folder_kind("[Gmail]/Bin", &entries), FolderKind::Excluded);
        assert_eq!(folder_kind("Sent Items", &[]), FolderKind::Sent);
        assert_eq!(folder_kind("Gönderilmiş Öğeler", &[]), FolderKind::Sent);
        assert_eq!(folder_kind("Junk", &[]), FolderKind::Excluded);
        assert_eq!(folder_kind("Projects/Acme", &[]), FolderKind::Other);
    }

    #[test]
    fn snippet_skips_quotes_and_html() {
        assert_eq!(
            snippet_from(Some("Hello there\n> quoted\nBye"), None),
            "Hello there Bye"
        );
        assert_eq!(
            snippet_from(None, Some("<style>p{}</style><p>Hi&nbsp;<b>you</b></p>")),
            "Hi you"
        );
    }

    #[tokio::test]
    async fn unicode_message_ids_link_across_case_variants() {
        let pool = pool().await;
        sqlx::query("INSERT INTO local_mail_cache (uid, folder, subject, message_id, in_reply_to, date_ms)
                     VALUES ('1', 'INBOX', 'Question', '<İş@example.test>', '', 10),
                            ('2', 'Archive', 'Different subject', '<reply@example.test>', '<İŞ@EXAMPLE.TEST>', 20)")
            .execute(&pool).await.unwrap();
        let thread = load_thread(&pool, "INBOX", "1", None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(uids(&thread), [pair("INBOX", "1"), pair("Archive", "2")]);
    }

    #[tokio::test]
    async fn inbox_and_sent_reply_chain_is_one_thread() {
        let pool = pool().await;
        set_roles(&pool, &[("Sent", "sent")]).await;
        insert(
            &pool,
            Mail {
                uid: "10",
                folder: "INBOX",
                message_id: "<q1@client.org>",
                from: "ali@client.org",
                to: "me@example.com",
                subject: "Quote request",
                date_ms: BASE,
                body: "Can you send a quote?",
                ..Default::default()
            },
        )
        .await;
        insert(
            &pool,
            Mail {
                uid: "3",
                folder: "Sent",
                message_id: "<r1@example.com>",
                in_reply_to: "<q1@client.org>",
                references: "<q1@client.org>",
                from: "me@example.com",
                to: "ali@client.org",
                subject: "Re: Quote request",
                date_ms: BASE + 3_600_000,
                seen: true,
                ..Default::default()
            },
        )
        .await;
        insert(
            &pool,
            Mail {
                uid: "11",
                folder: "INBOX",
                message_id: "<q2@client.org>",
                in_reply_to: "<r1@example.com>",
                references: "<q1@client.org> <r1@example.com>",
                from: "ali@client.org",
                to: "me@example.com",
                subject: "Re: Re: Quote request",
                date_ms: BASE + 7_200_000,
                ..Default::default()
            },
        )
        .await;

        let thread = load_thread(&pool, "INBOX", "10", Some("me@example.com"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            uids(&thread),
            vec![pair("INBOX", "10"), pair("Sent", "3"), pair("INBOX", "11")]
        );
        let sent = &thread.messages[1];
        assert!(sent.is_sent && !sent.is_unread);
        assert_eq!(sent.uid_validity, Some(7));
        assert!(!thread.messages[0].is_sent && thread.messages[0].is_anchor);
        assert_eq!(thread.messages[0].snippet, "Can you send a quote?");
        assert_eq!(thread.folders, vec!["INBOX", "Sent"]);

        // Opening the thread from the Sent copy yields the same conversation.
        let from_sent = load_thread(&pool, "Sent", "3", None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(uids(&from_sent), uids(&thread));
        assert!(from_sent.messages[1].is_anchor);
    }

    #[tokio::test]
    async fn multi_hop_references_graph_spans_custom_folders() {
        let pool = pool().await;
        // A -> B -> C -> D, where D only references C, and C lives in Archive.
        let chain = [
            ("1", "INBOX", "<a@x>", "", "", "Plan"),
            ("2", "Sent", "<b@x>", "<a@x>", "<a@x>", "Re: Plan"),
            ("5", "Archive", "<c@x>", "<b@x>", "<a@x> <b@x>", "Re: Plan"),
            (
                "9",
                "Projects/Acme",
                "<d@x>",
                "<c@x>",
                "<c@x>",
                "Re: Plan (final)",
            ),
        ];
        for (index, (uid, folder, id, reply, refs, subject)) in chain.into_iter().enumerate() {
            insert(
                &pool,
                Mail {
                    uid,
                    folder,
                    message_id: id,
                    in_reply_to: reply,
                    references: refs,
                    from: "a@x.org",
                    to: "b@x.org",
                    subject,
                    date_ms: BASE + index as i64 * DAY,
                    ..Default::default()
                },
            )
            .await;
        }
        // The same Message-ID also cached under a Gmail label: one entry.
        insert(
            &pool,
            Mail {
                uid: "77",
                folder: "Labels/Work",
                message_id: "<C@X>",
                in_reply_to: "<b@x>",
                from: "a@x.org",
                subject: "Re: Plan",
                date_ms: BASE + 2 * DAY,
                ..Default::default()
            },
        )
        .await;

        // Anchor at the far end: walk back through every hop.
        let thread = load_thread(&pool, "Projects/Acme", "9", None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            uids(&thread),
            vec![
                pair("INBOX", "1"),
                pair("Sent", "2"),
                pair("Archive", "5"),
                pair("Projects/Acme", "9"),
            ]
        );
        assert!(thread.messages[1].is_sent);
        assert_eq!(thread.messages[2].folders, vec!["Archive", "Labels/Work"]);
        assert!(thread.messages.iter().all(|m| m.matched_by != "subject"));

        // Anchor at the root: walk forward too.
        let from_root = load_thread(&pool, "inbox", "1", None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(uids(&from_root), uids(&thread));
    }

    #[tokio::test]
    async fn interleaved_copies_list_each_folder_once() {
        let pool = pool().await;
        // Two copies in Projects around one in Clients: equal rank, ordered
        // by row id, so the duplicate folder is not adjacent.
        for (uid, folder, message_id, in_reply_to) in [
            ("1", "Projects", "<root@x>", ""),
            ("2", "Clients", "<root@x>", ""),
            ("3", "Projects", "<root@x>", ""),
            ("4", "INBOX", "<reply@x>", "<root@x>"),
        ] {
            insert(
                &pool,
                Mail {
                    uid,
                    folder,
                    message_id,
                    in_reply_to,
                    from: "a@x.org",
                    subject: "Plan",
                    date_ms: BASE,
                    ..Default::default()
                },
            )
            .await;
        }
        let thread = load_thread(&pool, "INBOX", "4", None)
            .await
            .unwrap()
            .unwrap();
        let root = thread
            .messages
            .iter()
            .find(|message| message.message_id == "<root@x>")
            .unwrap();
        assert_eq!(root.folders, vec!["Projects", "Clients"]);
        assert_eq!(thread.folders, vec!["INBOX", "Projects", "Clients"]);
    }

    #[tokio::test]
    async fn turkish_prefixes_join_by_subject_fallback() {
        let pool = pool().await;
        insert(
            &pool,
            Mail {
                uid: "20",
                folder: "INBOX",
                message_id: "<t1@firma.com.tr>",
                from: "ayse@firma.com.tr",
                to: "me@example.com",
                subject: "Bütçe Planı",
                date_ms: BASE,
                ..Default::default()
            },
        )
        .await;
        // A webmail reply that dropped In-Reply-To/References entirely.
        insert(
            &pool,
            Mail {
                uid: "4",
                folder: "Gönderilmiş Öğeler",
                message_id: "<t2@example.com>",
                from: "me@example.com",
                to: "ayse@firma.com.tr",
                subject: "Ynt: BÜTÇE PLANI",
                date_ms: BASE + DAY,
                ..Default::default()
            },
        )
        .await;
        // A forward to a colleague that also lost its headers; still shares me.
        insert(
            &pool,
            Mail {
                uid: "5",
                folder: "Gönderilmiş Öğeler",
                message_id: "<t3@example.com>",
                from: "me@example.com",
                to: "mehmet@example.com",
                subject: "İlt: Ynt: Bütçe planı",
                date_ms: BASE + 2 * DAY,
                ..Default::default()
            },
        )
        .await;
        // Same subject but far outside the time window: not merged.
        insert(
            &pool,
            Mail {
                uid: "99",
                folder: "INBOX",
                message_id: "<old@firma.com.tr>",
                from: "ayse@firma.com.tr",
                to: "me@example.com",
                subject: "Bütçe Planı",
                date_ms: BASE - 400 * DAY,
                ..Default::default()
            },
        )
        .await;
        // Same subject, same window, but no shared participant: not merged.
        insert(
            &pool,
            Mail {
                uid: "98",
                folder: "INBOX",
                message_id: "<other@else.org>",
                from: "x@else.org",
                to: "y@else.org",
                subject: "Re: Bütçe Planı",
                date_ms: BASE + DAY,
                ..Default::default()
            },
        )
        .await;

        let thread = load_thread(&pool, "INBOX", "20", Some("me@example.com"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            uids(&thread),
            vec![
                pair("INBOX", "20"),
                pair("Gönderilmiş Öğeler", "4"),
                pair("Gönderilmiş Öğeler", "5"),
            ]
        );
        assert_eq!(thread.messages[1].matched_by, "subject");
        assert!(thread.messages[1].is_sent && thread.messages[2].is_sent);
    }

    #[tokio::test]
    async fn trash_and_spam_are_excluded_unless_anchor_is_there() {
        let pool = pool().await;
        set_roles(&pool, &[("[Gmail]/Bin", "trash")]).await;
        let mails = [
            ("1", "INBOX", "<m1@x>", "", BASE),
            ("2", "[Gmail]/Bin", "<m2@x>", "<m1@x>", BASE + DAY),
            ("3", "Spam", "<m3@x>", "<m1@x>", BASE + 2 * DAY),
            ("4", "Sent", "<m4@x>", "<m1@x>", BASE + 3 * DAY),
        ];
        for (uid, folder, id, reply, date_ms) in mails {
            insert(
                &pool,
                Mail {
                    uid,
                    folder,
                    message_id: id,
                    in_reply_to: reply,
                    references: reply,
                    from: "p@x.org",
                    to: "me@example.com",
                    subject: "Hello",
                    date_ms,
                    ..Default::default()
                },
            )
            .await;
        }

        let thread = load_thread(&pool, "INBOX", "1", None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(uids(&thread), vec![pair("INBOX", "1"), pair("Sent", "4")]);

        let from_trash = load_thread(&pool, "[Gmail]/Bin", "2", None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            uids(&from_trash),
            vec![
                pair("INBOX", "1"),
                pair("[Gmail]/Bin", "2"),
                pair("Spam", "3"),
                pair("Sent", "4"),
            ]
        );
    }

    #[tokio::test]
    async fn unrelated_subjects_and_threads_never_merge() {
        let pool = pool().await;
        let mails = [
            ("1", "<a1@x>", "", "Weekly sync", "team@x.org", BASE),
            (
                "2",
                "<a2@x>",
                "<a1@x>",
                "Re: Weekly sync",
                "team@x.org",
                BASE + 1000,
            ),
            // Different subject, same people, same hour: no link.
            (
                "3",
                "<b1@x>",
                "",
                "Lunch on Friday?",
                "team@x.org",
                BASE + 2000,
            ),
            // Same subject, same people, but its own reference chain points
            // at another cached conversation.
            (
                "4",
                "<c1@x>",
                "",
                "Weekly sync",
                "team@x.org",
                BASE - 20 * DAY,
            ),
            (
                "5",
                "<c2@x>",
                "<c1@x>",
                "Re: Weekly sync",
                "team@x.org",
                BASE + 3000,
            ),
            // A substring match in a different message ID is not a reference.
            (
                "8",
                "<unrelated-d1@x>",
                "",
                "Other topic",
                "team@x.org",
                BASE,
            ),
            (
                "9",
                "<f2@x>",
                "<d1@x>",
                "Weekly sync",
                "team@x.org",
                BASE + 4000,
            ),
            // Empty subjects never use the fallback.
            ("6", "<e1@x>", "", "", "team@x.org", BASE + 4000),
            ("7", "<e2@x>", "", "Re:", "team@x.org", BASE + 5000),
        ];
        for (uid, id, reply, subject, to, date_ms) in mails {
            insert(
                &pool,
                Mail {
                    uid,
                    folder: "INBOX",
                    message_id: id,
                    in_reply_to: reply,
                    references: reply,
                    from: "lead@x.org",
                    to,
                    subject,
                    date_ms,
                    ..Default::default()
                },
            )
            .await;
        }

        let thread = load_thread(&pool, "INBOX", "1", None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            uids(&thread),
            vec![pair("INBOX", "1"), pair("INBOX", "2"), pair("INBOX", "9")]
        );

        let lunch = load_thread(&pool, "INBOX", "3", None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(uids(&lunch), vec![pair("INBOX", "3")]);

        let empty = load_thread(&pool, "INBOX", "6", None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(uids(&empty), vec![pair("INBOX", "6")]);

        assert!(load_thread(&pool, "INBOX", "404", None)
            .await
            .unwrap()
            .is_none());
    }
}
