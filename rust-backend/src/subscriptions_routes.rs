//! Newsletter & subscription hub: groups cached mail by mailing-list sender,
//! runs RFC 8058 one-click unsubscribes through the SSRF-safe client, and
//! queues bulk archive / trash moves for one sender.
//!
//! Everything reads the per-account user database, so one account can never
//! see or move another account's mail.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use axum::{
    extract::{DefaultBodyLimit, Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use chrono::{SecondsFormat, TimeZone, Utc};
use futures_util::TryStreamExt;
use mailparse::MailHeaderMap;
use serde::{Deserialize, Serialize};
use sqlx::{SqliteConnection, SqlitePool};

use crate::{
    db,
    error::AppError,
    mail_models::{is_label_mailbox, mailbox_identity, MailboxEntry},
    mail_routes::MailAppState,
    offline_routes::{decode_header_value, VISIBLE_CACHED_MAIL},
    offline_search_helpers::fold_for_search,
};

/// Only the header block is needed; this bounds the bytes read per message.
const HEADER_BYTES: i64 = 16 * 1024;
const BODY_LIMIT: usize = 16 * 1024;
const MAX_ADDRESS_LEN: usize = 320;

// SQLite NOCASE only folds ASCII. Keep non-ASCII senders and padded values
// as candidates, then apply the same Rust normalization as the list.
const SENDER_CANDIDATE: &str =
    "(TRIM(sender_address) = ?1 COLLATE NOCASE OR sender_address GLOB '*[^ -~]*')";

/// Local parts that mark bulk senders even without list headers.
const NEWSLETTER_LOCAL_PARTS: &[&str] = &[
    "newsletter",
    "newsletters",
    "news",
    "digest",
    "weekly",
    "bulletin",
    "marketing",
    "promo",
    "promotions",
    "offers",
    "deals",
    "updates",
];

pub(crate) fn routes() -> Router<Arc<MailAppState>> {
    Router::new()
        .route("/api/subscriptions/{account_id}", get(list))
        .route(
            "/api/subscriptions/{account_id}/unsubscribe",
            post(unsubscribe).layer(DefaultBodyLimit::max(BODY_LIMIT)),
        )
        .route(
            "/api/subscriptions/{account_id}/bulk-action",
            post(bulk_action).layer(DefaultBodyLimit::max(BODY_LIMIT)),
        )
}

/// The account's own database; unknown accounts are refused, never created.
async fn open(state: &MailAppState, account_id: i64) -> Result<SqlitePool, AppError> {
    db::get_existing_user_db_pool(&state._db, account_id).await
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub(crate) struct Subscription {
    sender_address: String,
    sender_name: String,
    domain: String,
    message_count: i64,
    unread_count: i64,
    latest_date: String,
    has_one_click_unsubscribe: bool,
    unsubscribe_url: Option<String>,
    unsubscribe_mailto: Option<String>,
    unsubscribed_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unsubscribed_method: Option<String>,
    sample_uid: String,
    sample_folder: String,
    list_id: Option<String>,
    /// The first safe target in header order: what a manual unsubscribe opens.
    #[serde(skip)]
    preferred_url: Option<String>,
    #[serde(skip)]
    latest_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FolderKind {
    Archive,
    AllMail,
    Trash,
    Junk,
    Sent,
    Drafts,
    /// Saved views and Gmail labels: the same message also lives elsewhere.
    View,
    Other,
}

fn leaf_is(folder: &str, names: &[&str]) -> bool {
    let leaf = fold_for_search(folder.rsplit(['/', '.']).next().unwrap_or_default().trim());
    names.iter().any(|name| fold_for_search(name) == leaf)
}

fn folder_kind(folder: &str, entries: &[MailboxEntry]) -> FolderKind {
    let role = entries
        .iter()
        .find(|entry| entry.name == mailbox_identity(folder))
        .and_then(|entry| entry.role.as_deref());
    match role {
        Some("archive") => return FolderKind::Archive,
        Some("all") => return FolderKind::AllMail,
        Some("trash") => return FolderKind::Trash,
        Some("junk") => return FolderKind::Junk,
        Some("sent") => return FolderKind::Sent,
        Some("drafts") => return FolderKind::Drafts,
        Some("flagged" | "important") => return FolderKind::View,
        Some(_) => return FolderKind::Other,
        None => {}
    }
    if mailbox_identity(folder) == "INBOX" {
        FolderKind::Other
    } else if is_label_mailbox(folder) || leaf_is(folder, &["starred", "flagged", "important"]) {
        FolderKind::View
    } else if leaf_is(
        folder,
        &[
            "trash",
            "bin",
            "deleted",
            "deleted items",
            "deleted messages",
            "çöp kutusu",
        ],
    ) {
        FolderKind::Trash
    } else if leaf_is(
        folder,
        &[
            "spam",
            "junk",
            "junk email",
            "junk e-mail",
            "istenmeyen",
            "istenmeyen e-posta",
        ],
    ) {
        FolderKind::Junk
    } else if leaf_is(
        folder,
        &[
            "sent",
            "sent items",
            "sent messages",
            "sent mail",
            "gönderilmiş",
            "gönderilen",
            "gönderilmiş öğeler",
        ],
    ) {
        FolderKind::Sent
    } else if crate::offline_drafts::is_drafts_mailbox_name(folder) {
        FolderKind::Drafts
    } else if leaf_is(folder, &["archive", "archives", "arşiv"]) {
        FolderKind::Archive
    } else if leaf_is(folder, &["all mail", "tüm postalar"]) {
        FolderKind::AllMail
    } else {
        FolderKind::Other
    }
}

/// Trimmed, lower-cased `local@domain`, or `None` for anything else.
fn normalize_address(raw: &str) -> Option<String> {
    let address = raw.trim().to_lowercase();
    let (local, domain) = address.split_once('@')?;
    (address.len() <= MAX_ADDRESS_LEN
        && !local.is_empty()
        && !domain.is_empty()
        && !domain.contains('@')
        && !address
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '<' | '>' | '"')))
    .then_some(address)
}

fn is_newsletter_pattern(address: &str, category: &str, labels_json: &str) -> bool {
    let local = address.split('@').next().unwrap_or_default();
    let words: Vec<_> = local.split(['.', '-', '_', '+']).collect();
    NEWSLETTER_LOCAL_PARTS
        .iter()
        .any(|pattern| words.contains(pattern))
        || category.eq_ignore_ascii_case("newsletters")
        || category.eq_ignore_ascii_case("promotions")
        || crate::offline_routes::parse_labels_json_value(labels_json)
            .iter()
            .any(|label| label.eq_ignore_ascii_case("newsletters"))
}

#[derive(sqlx::FromRow)]
struct MessageRow {
    folder: String,
    uid: String,
    message_id: String,
    sender_name: String,
    sender_address: String,
    seen: bool,
    date_value: String,
    date_ms: i64,
    category: String,
    labels_json: String,
    headers: Option<Vec<u8>>,
}

/// What the headers of one message say about its list.
#[derive(Default)]
struct ListHeaders {
    is_list: bool,
    bulk: bool,
    list_id: Option<String>,
    one_click: bool,
    https: Option<String>,
    mailto: Option<String>,
    preferred: Option<String>,
}

fn list_headers(raw: &[u8]) -> ListHeaders {
    let Ok((headers, body_start)) = mailparse::parse_headers(raw) else {
        return ListHeaders::default();
    };
    let mut result = ListHeaders {
        bulk: headers.get_first_value("Precedence").is_some_and(|value| {
            matches!(value.trim().to_ascii_lowercase().as_str(), "bulk" | "list")
        }),
        list_id: headers
            .get_first_value("List-Id")
            .map(|value| value.trim().chars().take(256).collect::<String>())
            .filter(|value| !value.is_empty()),
        ..Default::default()
    };
    if let Some(header) = headers.get_first_value("List-Unsubscribe") {
        for url in crate::list_unsubscribe::candidates(&header) {
            result.preferred.get_or_insert_with(|| url.to_string());
            let slot = match url.scheme() {
                "https" => &mut result.https,
                _ => &mut result.mailto,
            };
            slot.get_or_insert_with(|| url.to_string());
        }
        // If the header read hit its byte cap, the unread part could still
        // contain a second unsubscribe header.
        let header_bytes = &raw[..body_start];
        if raw.len() < HEADER_BYTES as usize
            || body_start < raw.len()
            || header_bytes.ends_with(b"\n\n")
            || header_bytes.ends_with(b"\n\r\n")
        {
            if let Some(parsed) = crate::list_unsubscribe::parse(&headers).filter(|p| p.one_click) {
                result.one_click = true;
                result.https = Some(parsed.url.clone());
                result.preferred = Some(parsed.url);
            }
        }
    }
    result.is_list = result.list_id.is_some() || result.preferred.is_some();
    result
}

#[derive(Default)]
struct Group {
    sender_address: String,
    sender_name: String,
    message_count: i64,
    unread_count: i64,
    latest_ms: i64,
    latest_date: String,
    is_list: bool,
    pattern: bool,
    unsubscribe: Option<ListHeaders>,
    list_id: Option<String>,
    sample: Option<(String, String)>,
    seen_messages: HashSet<String>,
}

/// Folds cached messages, newest first, into one group per sender.
struct Grouper<'a> {
    entries: &'a [MailboxEntry],
    groups: HashMap<String, Group>,
}

impl<'a> Grouper<'a> {
    fn new(entries: &'a [MailboxEntry]) -> Self {
        Self {
            entries,
            groups: HashMap::new(),
        }
    }

    fn push(&mut self, row: MessageRow) {
        if matches!(
            folder_kind(&row.folder, self.entries),
            FolderKind::Trash | FolderKind::Junk | FolderKind::Sent | FolderKind::Drafts
        ) {
            return;
        }
        let Some(address) = normalize_address(&row.sender_address) else {
            return;
        };
        let group = self.groups.entry(address.clone()).or_insert_with(|| Group {
            sender_address: address.clone(),
            ..Default::default()
        });
        // Gmail exposes one message in several folders; count it once.
        let identity = if row.message_id.trim().is_empty() {
            format!("{}\u{0}{}", row.folder, row.uid)
        } else {
            row.message_id.trim().to_string()
        };
        if group.seen_messages.insert(identity) {
            group.message_count += 1;
            if !row.seen {
                group.unread_count += 1;
            }
        }
        if group.sample.is_none() {
            group.latest_ms = row.date_ms;
            group.latest_date = if row.date_ms > 0 {
                Utc.timestamp_millis_opt(row.date_ms)
                    .single()
                    .map(|date| date.to_rfc3339_opts(SecondsFormat::Secs, true))
                    .unwrap_or_else(|| row.date_value.clone())
            } else {
                row.date_value.clone()
            };
            group.sample = Some((row.uid.clone(), row.folder.clone()));
        }
        if group.sender_name.is_empty() {
            group.sender_name = decode_header_value(&row.sender_name);
        }
        group.pattern |= is_newsletter_pattern(&address, &row.category, &row.labels_json);
        if let Some(raw) = row.headers.as_deref() {
            let headers = list_headers(raw);
            group.is_list |= headers.is_list;
            group.pattern |= headers.bulk;
            if group.list_id.is_none() {
                group.list_id = headers.list_id.clone();
            }
            if group.unsubscribe.is_none() && headers.preferred.is_some() {
                group.unsubscribe = Some(headers);
            }
        }
    }

    fn finish(self, states: &HashMap<String, SubscriptionState>) -> Vec<Subscription> {
        let mut subscriptions: Vec<_> = self
            .groups
            .into_values()
            .filter(|group| group.is_list || group.pattern)
            .map(|group| {
                let unsubscribe = group.unsubscribe.unwrap_or_default();
                let (sample_uid, sample_folder) = group.sample.unwrap_or_default();
                let state = states.get(&group.sender_address);
                Subscription {
                    domain: group
                        .sender_address
                        .rsplit_once('@')
                        .map(|(_, domain)| domain.to_string())
                        .unwrap_or_default(),
                    unsubscribed_at: state.map(|state| state.at.clone()),
                    unsubscribed_method: state.and_then(|state| state.method.clone()),
                    sender_address: group.sender_address,
                    sender_name: group.sender_name,
                    message_count: group.message_count,
                    unread_count: group.unread_count,
                    latest_date: group.latest_date,
                    has_one_click_unsubscribe: unsubscribe.one_click,
                    unsubscribe_url: unsubscribe.https,
                    unsubscribe_mailto: unsubscribe.mailto,
                    preferred_url: unsubscribe.preferred,
                    sample_uid,
                    sample_folder,
                    list_id: group.list_id,
                    latest_ms: group.latest_ms,
                }
            })
            .collect();
        subscriptions.sort_by(|a, b| {
            a.unsubscribed_at
                .is_some()
                .cmp(&b.unsubscribed_at.is_some())
                .then(b.message_count.cmp(&a.message_count))
                .then(b.latest_ms.cmp(&a.latest_ms))
                .then(a.sender_address.cmp(&b.sender_address))
        });
        subscriptions
    }
}

#[derive(sqlx::FromRow)]
struct SubscriptionState {
    at: String,
    method: Option<String>,
}

async fn load_states(
    conn: &mut SqliteConnection,
) -> Result<HashMap<String, SubscriptionState>, sqlx::Error> {
    Ok(sqlx::query_as::<_, (String, String, Option<String>)>(
        "SELECT sender_address, unsubscribed_at, method FROM subscription_states",
    )
    .fetch_all(conn)
    .await?
    .into_iter()
    .map(|(sender, at, method)| (sender, SubscriptionState { at, method }))
    .collect())
}

/// Detected subscriptions, optionally for one normalized sender only.
async fn scan(pool: &SqlitePool, sender: Option<&str>) -> Result<Vec<Subscription>, AppError> {
    let mut snapshot = pool.begin().await?;
    let entries = db::cached_mailbox_entries(&mut snapshot).await?;
    let states = load_states(&mut snapshot).await?;
    let mut grouper = Grouper::new(&entries);
    let sql = format!(
        "SELECT folder, uid, COALESCE(message_id, '') AS message_id,
                    COALESCE(sender_name, '') AS sender_name,
                    COALESCE(sender_address, '') AS sender_address,
                    COALESCE(seen, 0) AS seen, COALESCE(date_value, '') AS date_value,
                    COALESCE(date_ms, 0) AS date_ms, COALESCE(category, '') AS category,
                    COALESCE(labels_json, '[]') AS labels_json,
                    substr(raw_rfc822, 1, {HEADER_BYTES}) AS headers
             FROM local_mail_cache
             WHERE {VISIBLE_CACHED_MAIL}
               AND (?1 IS NULL OR {SENDER_CANDIDATE})
             ORDER BY date_ms DESC, id DESC"
    );
    {
        let mut rows = sqlx::query_as::<_, MessageRow>(&sql)
            .bind(sender)
            .fetch(&mut *snapshot);
        while let Some(row) = rows.try_next().await? {
            if sender.is_none_or(|sender| {
                normalize_address(&row.sender_address).as_deref() == Some(sender)
            }) {
                grouper.push(row);
            }
        }
    }
    snapshot.commit().await?;
    Ok(grouper.finish(&states))
}

#[derive(Serialize)]
struct SubscriptionList {
    subscriptions: Vec<Subscription>,
}

async fn list(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<SubscriptionList>, AppError> {
    let pool = open(&state, account_id).await?;
    Ok(Json(SubscriptionList {
        subscriptions: scan(&pool, None).await?,
    }))
}

#[derive(Deserialize)]
struct UnsubscribeRequest {
    sender_address: String,
    /// Set once the user has opened the manual link or mailto.
    #[serde(default)]
    confirmed: bool,
}

#[derive(Debug, Serialize, PartialEq)]
struct UnsubscribeResponse {
    status: &'static str,
    method: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unsubscribed_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unsubscribed_method: Option<String>,
}

#[derive(Debug, PartialEq)]
enum Plan {
    OneClick(reqwest::Url),
    Manual {
        url: reqwest::Url,
        method: &'static str,
    },
}

/// Re-validates the stored targets; nothing reaches the network or the user
/// unless it passes the same checks as the reading-pane banner.
fn plan(subscription: &Subscription) -> Option<Plan> {
    let safe = |value: &Option<String>| {
        value
            .as_deref()
            .and_then(crate::list_unsubscribe::parse_url)
    };
    if subscription.has_one_click_unsubscribe {
        if let Some(url) = safe(&subscription.unsubscribe_url).filter(|url| url.scheme() == "https")
        {
            return Some(Plan::OneClick(url));
        }
    }
    let url = safe(&subscription.preferred_url)
        .or_else(|| safe(&subscription.unsubscribe_url))
        .or_else(|| safe(&subscription.unsubscribe_mailto))?;
    let method = if url.scheme() == "mailto" {
        "mailto"
    } else {
        "link"
    };
    Some(Plan::Manual { url, method })
}

async fn record_unsubscribed(
    pool: &SqlitePool,
    sender: &str,
    method: &'static str,
    unsubscribed_method: &'static str,
) -> Result<UnsubscribeResponse, AppError> {
    let now = Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true);
    let state: SubscriptionState = sqlx::query_as(
        "INSERT INTO subscription_states (sender_address, unsubscribed_at, method)
         VALUES (?, ?, ?)
         ON CONFLICT(sender_address) DO UPDATE SET
             unsubscribed_at = CASE WHEN subscription_states.method = 'one_click'
                 AND excluded.method = 'manual' THEN subscription_states.unsubscribed_at
                 ELSE excluded.unsubscribed_at END,
             method = CASE WHEN subscription_states.method = 'one_click' THEN 'one_click'
                 ELSE excluded.method END
         RETURNING unsubscribed_at AS at, method",
    )
    .bind(sender)
    .bind(&now)
    .bind(unsubscribed_method)
    .fetch_one(pool)
    .await?;
    Ok(UnsubscribeResponse {
        status: "unsubscribed",
        method,
        url: None,
        unsubscribed_at: Some(state.at),
        unsubscribed_method: state.method,
    })
}

fn find_sender(subscriptions: Vec<Subscription>, sender: &str) -> Result<Subscription, AppError> {
    subscriptions
        .into_iter()
        .find(|item| item.sender_address == sender)
        .ok_or_else(|| AppError::NotFound("No subscription from this sender.".into()))
}

fn parse_sender(raw: &str) -> Result<String, AppError> {
    normalize_address(raw).ok_or_else(|| AppError::BadRequest("Invalid sender address.".into()))
}

async fn unsubscribe(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(body): Json<UnsubscribeRequest>,
) -> Result<Response, AppError> {
    let sender = parse_sender(&body.sender_address)?;
    let pool = open(&state, account_id).await?;
    let subscription = find_sender(scan(&pool, Some(&sender)).await?, &sender)?;
    let plan = plan(&subscription)
        .ok_or_else(|| AppError::BadRequest("This sender has no safe unsubscribe link.".into()))?;

    let response = match plan {
        // The client already opened a manual target. A newer cached message
        // may have changed the plan while the confirmation dialog was open.
        plan if body.confirmed => {
            let method = match plan {
                Plan::Manual { method, .. } => method,
                Plan::OneClick(_) => "manual",
            };
            record_unsubscribed(&pool, &sender, method, "manual").await?
        }
        Plan::OneClick(url) => {
            // No database transaction is held across the network request.
            if crate::safe_fetch::post_list_unsubscribe(url).await.is_err() {
                return Ok((
                    StatusCode::BAD_GATEWAY,
                    Json(serde_json::json!({
                        "status": "error",
                        "message": "The sender did not accept the unsubscribe request.",
                    })),
                )
                    .into_response());
            }
            record_unsubscribed(&pool, &sender, "one_click", "one_click").await?
        }
        Plan::Manual { url, method } => UnsubscribeResponse {
            status: "confirm",
            method,
            url: Some(url.to_string()),
            unsubscribed_at: None,
            unsubscribed_method: None,
        },
    };
    Ok(Json(response).into_response())
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum BulkAction {
    Archive,
    Trash,
}

#[derive(Deserialize)]
struct BulkActionRequest {
    sender_address: String,
    action: BulkAction,
}

#[derive(Debug, Serialize, PartialEq)]
struct BulkActionResponse {
    status: &'static str,
    action: BulkAction,
    destination: String,
    queued: usize,
}

fn destination(action: BulkAction, entries: &[MailboxEntry], cached: &[String]) -> Option<String> {
    let selectable = || {
        entries
            .iter()
            .filter(|entry| entry.selectable && !entry.name.trim().is_empty())
    };
    let fallback = || {
        cached.iter().filter(|folder| {
            !folder.trim().is_empty()
                && !entries.iter().any(|entry| {
                    !entry.selectable && mailbox_identity(&entry.name) == mailbox_identity(folder)
                })
        })
    };
    match action {
        BulkAction::Trash => crate::offline_routes::trash_mailbox(entries)
            .filter(|name| !name.trim().is_empty())
            .map(str::to_string)
            .or_else(|| {
                selectable()
                    .map(|entry| &entry.name)
                    .chain(fallback())
                    .find(|folder| folder_kind(folder, entries) == FolderKind::Trash)
                    .cloned()
            }),
        BulkAction::Archive => selectable()
            .find(|entry| entry.role.as_deref() == Some("archive"))
            .map(|entry| entry.name.clone())
            .or_else(|| {
                selectable()
                    .map(|entry| &entry.name)
                    .chain(fallback())
                    .find(|folder| folder_kind(folder, entries) == FolderKind::Archive)
                    .cloned()
            })
            .or_else(|| {
                selectable()
                    .map(|entry| &entry.name)
                    .chain(fallback())
                    .find(|folder| folder_kind(folder, entries) == FolderKind::AllMail)
                    .cloned()
            }),
    }
}

fn is_bulk_source(kind: FolderKind, action: BulkAction) -> bool {
    match kind {
        FolderKind::Other => true,
        FolderKind::Archive | FolderKind::AllMail => action == BulkAction::Trash,
        FolderKind::Trash
        | FolderKind::Junk
        | FolderKind::Sent
        | FolderKind::Drafts
        | FolderKind::View => false,
    }
}

async fn queue_bulk_action(
    pool: &SqlitePool,
    sender: &str,
    action: BulkAction,
) -> Result<BulkActionResponse, AppError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let entries = db::cached_mailbox_entries(&mut tx).await?;
    let cached: Vec<String> =
        sqlx::query_scalar("SELECT DISTINCT folder FROM local_mail_cache ORDER BY folder")
            .fetch_all(&mut *tx)
            .await?;
    let destination = destination(action, &entries, &cached).ok_or_else(|| {
        AppError::BadRequest(match action {
            BulkAction::Archive => "No archive folder was found for this account.".into(),
            BulkAction::Trash => "No trash folder was found for this account.".into(),
        })
    })?;

    let all_mail_archive =
        action == BulkAction::Archive && folder_kind(&destination, &entries) == FolderKind::AllMail;
    let gmail = entries
        .iter()
        .map(|entry| &entry.name)
        .chain(&cached)
        .any(|name| {
            name.split_once('/').is_some_and(|(prefix, _)| {
                prefix.eq_ignore_ascii_case("[Gmail]")
                    || prefix.eq_ignore_ascii_case("[Google Mail]")
            })
        });
    #[derive(sqlx::FromRow)]
    struct MoveCandidate {
        folder: String,
        uid: String,
        uid_validity: u32,
        message_id: String,
        sender_address: String,
    }
    let mut rows: Vec<MoveCandidate> = sqlx::query_as(&format!(
        "SELECT folder, uid, uid_validity, COALESCE(message_id, '') AS message_id, sender_address
         FROM local_mail_cache
         WHERE {SENDER_CANDIDATE} AND uid_validity BETWEEN 1 AND 4294967295
           AND ({VISIBLE_CACHED_MAIL} OR EXISTS (
                SELECT 1 FROM offline_sync_queue AS move
                WHERE move.target_folder = local_mail_cache.folder
                  AND move.target_uid = local_mail_cache.uid
                  AND move.uid_validity = local_mail_cache.uid_validity
                  AND move.action_type = 'move' AND move.payload_json = ?2
                  AND move.status IN ('pending', 'processing')
           ))
         ORDER BY date_ms DESC, id DESC"
    ))
    .bind(sender)
    .bind(serde_json::json!({ "destination": destination }).to_string())
    .fetch_all(&mut *tx)
    .await?;
    // Keep an already queued inbox move in consideration so a repeated
    // request does not also queue that message's All Mail copy.
    rows.sort_by_key(|row| {
        let all_mail = folder_kind(&row.folder, &entries) == FolderKind::AllMail;
        if gmail {
            if mailbox_identity(&row.folder) == "INBOX" {
                0
            } else if all_mail {
                1
            } else {
                2
            }
        } else {
            u8::from(all_mail)
        }
    });
    let mut moved = HashSet::new();
    let mut queued = 0;
    for row in rows {
        let kind = folder_kind(&row.folder, &entries);
        let identity = mailbox_identity(&row.folder);
        let message_id = row.message_id.trim();
        if normalize_address(&row.sender_address).as_deref() != Some(sender)
            || identity == mailbox_identity(&destination)
            || (all_mail_archive && identity != "INBOX")
            || !is_bulk_source(kind, action)
            || row.uid.parse::<u32>().ok().is_none_or(|uid| uid == 0)
            || ((gmail || kind == FolderKind::AllMail) && moved.contains(message_id))
        {
            continue;
        }
        if !message_id.is_empty() {
            moved.insert(message_id.to_string());
        }
        if crate::offline_routes::queue_blocked_sender_move(
            &mut tx,
            &row.uid,
            &row.folder,
            Some(row.uid_validity),
            &destination,
        )
        .await?
        {
            queued += 1;
        }
    }
    tx.commit().await?;
    Ok(BulkActionResponse {
        status: "queued",
        action,
        destination,
        queued,
    })
}

async fn bulk_action(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(body): Json<BulkActionRequest>,
) -> Result<Json<BulkActionResponse>, AppError> {
    let sender = parse_sender(&body.sender_address)?;
    let pool = open(&state, account_id).await?;
    Ok(Json(queue_bulk_action(&pool, &sender, body.action).await?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::Body,
        http::{header, Request},
    };
    use tower::ServiceExt;

    fn raw(from: &str, extra: &str) -> Vec<u8> {
        format!("From: {from}\r\nSubject: Hello\r\n{extra}\r\nBody\r\n").into_bytes()
    }

    async fn pool() -> SqlitePool {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        db::init_user_db(&pool).await.unwrap();
        db::cache_mailbox_entries(
            &pool,
            &[
                MailboxEntry {
                    name: "INBOX".into(),
                    role: None,
                    selectable: true,
                },
                MailboxEntry {
                    name: "Archive".into(),
                    role: Some("archive".into()),
                    selectable: true,
                },
                MailboxEntry {
                    name: "Trash".into(),
                    role: Some("trash".into()),
                    selectable: true,
                },
            ],
        )
        .await
        .unwrap();
        pool
    }

    #[allow(clippy::too_many_arguments)]
    async fn insert(
        pool: &SqlitePool,
        folder: &str,
        uid: &str,
        address: &str,
        seen: bool,
        date_ms: i64,
        message_id: &str,
        raw: Option<Vec<u8>>,
    ) {
        sqlx::query(
            "INSERT INTO local_mail_cache
             (uid, folder, uid_validity, message_id, sender_name, sender_address, subject,
              seen, date_value, date_ms, raw_rfc822)
             VALUES (?, ?, 9, ?, '=?UTF-8?Q?Haft=C4=B1l=C4=B1k?=', ?, 'Issue', ?, 'date', ?, ?)",
        )
        .bind(uid)
        .bind(folder)
        .bind(message_id)
        .bind(address)
        .bind(seen)
        .bind(date_ms)
        .bind(raw)
        .execute(pool)
        .await
        .unwrap();
    }

    const ONE_CLICK: &str = concat!(
        "List-Id: Weekly <weekly.news.example.com>\r\n",
        "List-Unsubscribe: <mailto:leave@news.example.com>, <https://news.example.com/u?t=1>\r\n",
        "List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n",
    );

    async fn fixture() -> SqlitePool {
        let pool = pool().await;
        let list = raw("news@example.com", ONE_CLICK);
        insert(
            &pool,
            "INBOX",
            "1",
            " News@Example.com ",
            false,
            3_000,
            "<a@x>",
            Some(list.clone()),
        )
        .await;
        insert(
            &pool,
            "INBOX",
            "2",
            "news@example.com",
            true,
            2_000,
            "<b@x>",
            Some(list.clone()),
        )
        .await;
        // The same message seen through a second folder counts once.
        insert(
            &pool,
            "Archive",
            "7",
            "news@example.com",
            true,
            2_000,
            "<b@x>",
            Some(list),
        )
        .await;
        insert(
            &pool,
            "Trash",
            "3",
            "news@example.com",
            false,
            4_000,
            "<c@x>",
            None,
        )
        .await;
        // A person, never a subscription.
        insert(
            &pool,
            "INBOX",
            "4",
            "friend@example.org",
            false,
            5_000,
            "<d@x>",
            Some(raw("friend@example.org", "")),
        )
        .await;
        // No list headers cached, but a bulk-looking local part.
        insert(
            &pool,
            "INBOX",
            "5",
            "newsletter@shop.test",
            false,
            1_000,
            "<e@x>",
            None,
        )
        .await;
        // Manual unsubscribe only.
        insert(
            &pool,
            "INBOX",
            "6",
            "digest@forum.test",
            true,
            500,
            "<f@x>",
            Some(raw(
                "digest@forum.test",
                "List-Unsubscribe: <https://forum.test/leave>, <mailto:leave@forum.test>\r\n",
            )),
        )
        .await;
        pool
    }

    #[tokio::test]
    async fn groups_list_senders_and_skips_people_trash_and_duplicates() {
        let pool = fixture().await;
        let items = scan(&pool, None).await.unwrap();
        let addresses: Vec<_> = items
            .iter()
            .map(|item| item.sender_address.as_str())
            .collect();
        assert_eq!(
            addresses,
            [
                "news@example.com",
                "newsletter@shop.test",
                "digest@forum.test"
            ]
        );
        let news = &items[0];
        assert_eq!(news.message_count, 2);
        assert_eq!(news.unread_count, 1);
        assert_eq!(news.domain, "example.com");
        assert_eq!(news.sender_name, "Haftılık");
        assert_eq!(
            (news.sample_uid.as_str(), news.sample_folder.as_str()),
            ("1", "INBOX")
        );
        assert_eq!(news.latest_date, "1970-01-01T00:00:03Z");
        assert!(news.has_one_click_unsubscribe);
        assert_eq!(
            news.unsubscribe_url.as_deref(),
            Some("https://news.example.com/u?t=1")
        );
        assert_eq!(
            news.unsubscribe_mailto.as_deref(),
            Some("mailto:leave@news.example.com")
        );
        assert_eq!(
            news.list_id.as_deref(),
            Some("Weekly <weekly.news.example.com>")
        );

        let shop = &items[1];
        assert!(!shop.has_one_click_unsubscribe);
        assert_eq!(shop.unsubscribe_url, None);
        assert_eq!(plan(shop), None);

        let forum = &items[2];
        assert!(!forum.has_one_click_unsubscribe);
        assert_eq!(
            plan(forum),
            Some(Plan::Manual {
                url: reqwest::Url::parse("https://forum.test/leave").unwrap(),
                method: "link",
            })
        );
    }

    #[test]
    fn unsafe_unsubscribe_targets_are_never_offered() {
        let headers = list_headers(&raw(
            "news@example.com",
            concat!(
                "List-Unsubscribe: <https://127.0.0.1/u>, <http://example.com/u>, ",
                "<https://localhost./u>, <javascript:alert(1)>, <mailto:a%0d%0a@example.com>\r\n",
                "List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n",
            ),
        ));
        assert!(!headers.is_list);
        assert!(!headers.one_click);
        assert_eq!(
            (headers.https, headers.mailto, headers.preferred),
            (None, None, None)
        );

        // Even a tampered stored value is re-validated before any request.
        let mut item = Subscription {
            sender_address: "news@example.com".into(),
            sender_name: String::new(),
            domain: "example.com".into(),
            message_count: 1,
            unread_count: 0,
            latest_date: String::new(),
            has_one_click_unsubscribe: true,
            unsubscribe_url: Some("https://169.254.169.254/latest".into()),
            unsubscribe_mailto: None,
            unsubscribed_at: None,
            unsubscribed_method: None,
            sample_uid: "1".into(),
            sample_folder: "INBOX".into(),
            list_id: None,
            preferred_url: None,
            latest_ms: 0,
        };
        assert_eq!(plan(&item), None);
        item.unsubscribe_url = Some("https://user:pw@example.com/u".into());
        assert_eq!(plan(&item), None);
        item.unsubscribe_mailto = Some("mailto:leave@example.com".into());
        assert!(matches!(
            plan(&item),
            Some(Plan::Manual {
                method: "mailto",
                ..
            })
        ));
        item.unsubscribe_url = Some("https://example.com/u".into());
        assert!(
            matches!(plan(&item), Some(Plan::OneClick(url)) if url.host_str() == Some("example.com"))
        );
    }

    #[test]
    fn ambiguous_or_incomplete_headers_only_offer_manual_handoff() {
        let duplicate = raw(
            "news@example.com",
            &format!("{ONE_CLICK}List-Unsubscribe: <https://example.com/leave>\r\n"),
        );
        let mut capped = format!("From: news@example.com\r\n{ONE_CLICK}X-Long: ").into_bytes();
        capped.resize(HEADER_BYTES as usize, b'x');
        for raw in [duplicate, capped] {
            let headers = list_headers(&raw);
            assert!(!headers.one_click);
            assert_eq!(
                headers.preferred.as_deref(),
                Some("mailto:leave@news.example.com")
            );
        }
    }

    #[test]
    fn addresses_are_normalized_and_validated() {
        assert_eq!(
            normalize_address(" A@Example.COM "),
            Some("a@example.com".into())
        );
        for bad in [
            "",
            "no-at",
            "@x.com",
            "a@",
            "a@b@c",
            "a b@c.com",
            "a@c.com\r\nBcc: x",
        ] {
            assert_eq!(normalize_address(bad), None, "{bad}");
        }
        assert!(is_newsletter_pattern("weekly-digest@x.com", "", "[]"));
        assert!(is_newsletter_pattern(
            "hello@x.com",
            "",
            r#"["Newsletters"]"#
        ));
        assert!(!is_newsletter_pattern("newsroom.person@x.com", "", "[]"));
    }

    #[tokio::test]
    async fn unsubscribe_state_persists_and_sorts_last() {
        let pool = fixture().await;
        let first = record_unsubscribed(&pool, "news@example.com", "one_click", "one_click")
            .await
            .unwrap();
        assert_eq!(
            serde_json::to_value(&first).unwrap()["unsubscribed_method"],
            "one_click"
        );
        let items = scan(&pool, None).await.unwrap();
        let last = items.last().unwrap();
        assert_eq!(last.sender_address, "news@example.com");
        assert_eq!(last.unsubscribed_at, first.unsubscribed_at);
        assert_eq!(
            serde_json::to_value(last).unwrap()["unsubscribed_method"],
            "one_click"
        );
        assert!(items[..2].iter().all(|item| item.unsubscribed_at.is_none()));

        let late_manual = record_unsubscribed(&pool, "news@example.com", "mailto", "manual")
            .await
            .unwrap();
        assert_eq!(late_manual.unsubscribed_at, first.unsubscribed_at);
        assert_eq!(late_manual.unsubscribed_method, first.unsubscribed_method);

        let single = scan(&pool, Some("digest@forum.test")).await.unwrap();
        assert_eq!(single.len(), 1);
        assert!(find_sender(single, "news@example.com").is_err());
    }

    #[tokio::test]
    async fn migrates_a_timestamp_only_table_and_normalizes_legacy_methods() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::raw_sql(
            "CREATE TABLE subscription_states (sender_address TEXT PRIMARY KEY, unsubscribed_at TEXT NOT NULL);
             INSERT INTO subscription_states VALUES ('news@example.com', '2026-12-01T12:00:00Z');",
        )
        .execute(&pool)
        .await
        .unwrap();
        db::init_user_db(&pool).await.unwrap();
        insert(
            &pool,
            "INBOX",
            "1",
            "news@example.com",
            false,
            100,
            "<a@x>",
            None,
        )
        .await;
        let items = scan(&pool, None).await.unwrap();
        let item = serde_json::to_value(&items[0]).unwrap();
        assert_eq!(item["unsubscribed_at"], "2026-12-01T12:00:00Z");
        assert!(item.get("unsubscribed_method").is_none());

        sqlx::query("UPDATE subscription_states SET method = 'link'")
            .execute(&pool)
            .await
            .unwrap();
        db::init_user_db(&pool).await.unwrap();
        let items = scan(&pool, None).await.unwrap();
        assert_eq!(items[0].unsubscribed_method.as_deref(), Some("manual"));
        assert_eq!(
            items[0].unsubscribed_at.as_deref(),
            Some("2026-12-01T12:00:00Z")
        );
    }

    #[tokio::test]
    async fn duplicated_mail_can_supply_headers_missing_from_the_latest_copy() {
        let pool = pool().await;
        insert(
            &pool,
            "INBOX",
            "1",
            "daily@example.com",
            false,
            200,
            "<a@x>",
            None,
        )
        .await;
        insert(
            &pool,
            "[Gmail]/All Mail",
            "4",
            "daily@example.com",
            false,
            100,
            "<a@x>",
            Some(raw("daily@example.com", ONE_CLICK)),
        )
        .await;
        let items = scan(&pool, None).await.unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].message_count, 1);
        assert_eq!(items[0].sample_folder, "INBOX");
        assert!(items[0].has_one_click_unsubscribe);
    }

    async fn queued_moves(pool: &SqlitePool) -> Vec<(String, String, String)> {
        sqlx::query_as(
            "SELECT target_folder, target_uid, payload_json FROM offline_sync_queue
             WHERE action_type = 'move' ORDER BY target_folder, target_uid",
        )
        .fetch_all(pool)
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn bulk_archive_moves_inbox_mail_and_hides_it() {
        let pool = fixture().await;
        let result = queue_bulk_action(&pool, "news@example.com", BulkAction::Archive)
            .await
            .unwrap();
        assert_eq!(result.destination, "Archive");
        assert_eq!(result.queued, 2);
        let destination = r#"{"destination":"Archive"}"#.to_string();
        // Archive and Trash copies stay where they are.
        assert_eq!(
            queued_moves(&pool).await,
            [
                ("INBOX".into(), "1".into(), destination.clone()),
                ("INBOX".into(), "2".into(), destination),
            ]
        );
        // Repeating is idempotent, and the moved copy disappears from the hub.
        let again = queue_bulk_action(&pool, "news@example.com", BulkAction::Archive)
            .await
            .unwrap();
        assert_eq!(again.queued, 0);
        let items = scan(&pool, Some("news@example.com")).await.unwrap();
        assert_eq!(
            (
                items[0].sample_folder.as_str(),
                items[0].sample_uid.as_str()
            ),
            ("Archive", "7")
        );
        assert_eq!((items[0].message_count, items[0].unread_count), (1, 0));
    }

    #[tokio::test]
    async fn bulk_trash_covers_archive_and_ignores_other_senders() {
        let pool = fixture().await;
        let result = queue_bulk_action(&pool, "news@example.com", BulkAction::Trash)
            .await
            .unwrap();
        assert_eq!((result.destination.as_str(), result.queued), ("Trash", 3));
        let moves = queued_moves(&pool).await;
        assert_eq!(
            moves
                .iter()
                .map(|(folder, uid, _)| (folder.as_str(), uid.as_str()))
                .collect::<Vec<_>>(),
            [("Archive", "7"), ("INBOX", "1"), ("INBOX", "2")]
        );
        assert!(scan(&pool, Some("news@example.com"))
            .await
            .unwrap()
            .is_empty());
        assert_eq!(scan(&pool, None).await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn gmail_archive_uses_all_mail_and_trash_skips_all_mail_copies() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        db::init_user_db(&pool).await.unwrap();
        let list = Some(raw("news@example.com", ONE_CLICK));
        insert(
            &pool,
            "INBOX",
            "1",
            "news@example.com",
            false,
            2,
            "<a@x>",
            list.clone(),
        )
        .await;
        let error = queue_bulk_action(&pool, "news@example.com", BulkAction::Archive).await;
        assert!(matches!(error, Err(AppError::BadRequest(_))));

        let entries = [
            MailboxEntry {
                name: "[Gmail]/All Mail".into(),
                role: Some("all".into()),
                selectable: true,
            },
            MailboxEntry {
                name: "[Gmail]/Trash".into(),
                role: Some("trash".into()),
                selectable: true,
            },
        ];
        db::cache_mailbox_entries(&pool, &entries).await.unwrap();
        insert(
            &pool,
            "Project",
            "20",
            "news@example.com",
            false,
            3,
            "<a@x>",
            None,
        )
        .await;
        insert(
            &pool,
            "[Gmail]/All Mail",
            "50",
            "news@example.com",
            false,
            2,
            "<a@x>",
            list.clone(),
        )
        .await;
        insert(
            &pool,
            "[Gmail]/All Mail",
            "51",
            "news@example.com",
            true,
            1,
            "<old@x>",
            list,
        )
        .await;
        assert_eq!(
            destination(BulkAction::Archive, &entries, &[]).as_deref(),
            Some("[Gmail]/All Mail")
        );
        let items = scan(&pool, None).await.unwrap();
        assert_eq!((items[0].message_count, items[0].unread_count), (2, 1));

        let result = queue_bulk_action(&pool, "news@example.com", BulkAction::Trash)
            .await
            .unwrap();
        assert_eq!(
            (result.destination.as_str(), result.queued),
            ("[Gmail]/Trash", 2)
        );
        let moves = queued_moves(&pool).await;
        assert_eq!(
            moves
                .iter()
                .map(|(folder, uid, _)| (folder.as_str(), uid.as_str()))
                .collect::<Vec<_>>(),
            [("INBOX", "1"), ("[Gmail]/All Mail", "51")]
        );

        let repeat = queue_bulk_action(&pool, "news@example.com", BulkAction::Trash)
            .await
            .unwrap();
        assert_eq!(repeat.queued, 0);
        sqlx::raw_sql(
            "DELETE FROM offline_sync_queue; UPDATE local_mail_cache
            SET uid_validity = NULL WHERE folder = 'INBOX';",
        )
        .execute(&pool)
        .await
        .unwrap();
        let fallback = queue_bulk_action(&pool, "news@example.com", BulkAction::Trash)
            .await
            .unwrap();
        assert_eq!(fallback.queued, 2);
        let moves = queued_moves(&pool).await;
        assert!(moves
            .iter()
            .all(|(folder, _, _)| folder == "[Gmail]/All Mail"));
    }

    #[tokio::test]
    async fn targeted_actions_use_the_same_unicode_sender_as_the_list() {
        let pool = pool().await;
        let sender = "  NÉWS@EXAMPLE.COM\t";
        insert(
            &pool,
            "INBOX",
            "1",
            sender,
            false,
            100,
            "<a@x>",
            Some(raw("news@example.com", ONE_CLICK)),
        )
        .await;
        let normalized = parse_sender(sender).unwrap();
        assert_eq!(
            scan(&pool, None).await.unwrap(),
            scan(&pool, Some(&normalized)).await.unwrap()
        );
        assert_eq!(
            queue_bulk_action(&pool, &normalized, BulkAction::Archive)
                .await
                .unwrap()
                .queued,
            1,
        );
    }

    #[test]
    fn destination_uses_empty_selectable_folders_and_ignores_unselectable_stale_copies() {
        let archive = MailboxEntry {
            name: "Archive".into(),
            role: None,
            selectable: false,
        };
        let trash = MailboxEntry {
            name: "Çöp Kutusu".into(),
            role: None,
            selectable: true,
        };
        let entries = [archive, trash];
        assert_eq!(
            destination(BulkAction::Archive, &entries, &["Archive".into()]),
            None
        );
        assert_eq!(
            destination(BulkAction::Trash, &entries, &[]).as_deref(),
            Some("Çöp Kutusu")
        );
    }

    #[tokio::test]
    async fn gmail_archive_only_removes_the_inbox_label() {
        let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
        db::init_user_db(&pool).await.unwrap();
        db::cache_mailbox_entries(
            &pool,
            &[MailboxEntry {
                name: "[Gmail]/All Mail".into(),
                role: Some("all".into()),
                selectable: true,
            }],
        )
        .await
        .unwrap();
        insert(
            &pool,
            "INBOX",
            "1",
            "news@example.com",
            false,
            2,
            "<a@x>",
            None,
        )
        .await;
        insert(
            &pool,
            "Project",
            "2",
            "news@example.com",
            false,
            1,
            "<a@x>",
            None,
        )
        .await;
        let result = queue_bulk_action(&pool, "news@example.com", BulkAction::Archive)
            .await
            .unwrap();
        assert_eq!(result.queued, 1);
        assert_eq!(queued_moves(&pool).await[0].0, "INBOX");
    }

    #[test]
    fn folder_kinds_follow_roles_then_names() {
        let entries = [MailboxEntry {
            name: "Bin".into(),
            role: Some("archive".into()),
            selectable: true,
        }];
        assert_eq!(folder_kind("Bin", &entries), FolderKind::Archive);
        assert_eq!(folder_kind("inbox", &[]), FolderKind::Other);
        assert_eq!(folder_kind("[Gmail]/Trash", &[]), FolderKind::Trash);
        assert_eq!(folder_kind("Çöp Kutusu", &[]), FolderKind::Trash);
        assert_eq!(folder_kind("INBOX.Junk", &[]), FolderKind::Junk);
        assert_eq!(folder_kind("[Gmail]/Sent Mail", &[]), FolderKind::Sent);
        assert_eq!(folder_kind("Labels/Newsletters", &[]), FolderKind::View);
        assert_eq!(folder_kind("Taslaklar", &[]), FolderKind::Drafts);
        assert_eq!(folder_kind("Projects", &[]), FolderKind::Other);
    }

    #[tokio::test]
    async fn routes_require_token_and_validate_input() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let db = Arc::new(
            db::AppState::initialize(Some(dir.path().to_path_buf()))
                .await
                .unwrap(),
        );
        let mail = Arc::new(MailAppState {
            _db: db.clone(),
            imap: Arc::new(crate::imap_session::ImapState::new()),
            sync_locks: Default::default(),
        });
        let token = crate::new_api_token();
        let router = crate::api_router(db.clone(), mail, token.clone().into());
        let send = |method: &str, uri: &str, auth: Option<&str>, body: &str| {
            let mut request = Request::builder()
                .method(method)
                .uri(uri)
                .header(header::CONTENT_TYPE, "application/json");
            if let Some(auth) = auth {
                request = request.header(header::AUTHORIZATION, format!("Bearer {auth}"));
            }
            router
                .clone()
                .oneshot(request.body(Body::from(body.to_string())).unwrap())
        };
        assert_eq!(
            send("GET", "/api/subscriptions/1", None, "")
                .await
                .unwrap()
                .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            send("GET", "/api/subscriptions/1", Some("wrong"), "")
                .await
                .unwrap()
                .status(),
            StatusCode::UNAUTHORIZED
        );
        // Unknown accounts are refused rather than given a fresh database.
        assert_eq!(
            send("GET", "/api/subscriptions/1", Some(&token), "")
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST
        );
        for (uri, body) in [
            (
                "/api/subscriptions/1/unsubscribe",
                r#"{"sender_address":"not an address"}"#,
            ),
            (
                "/api/subscriptions/1/bulk-action",
                r#"{"sender_address":"a@b.c","action":"delete"}"#,
            ),
        ] {
            let status = send("POST", uri, Some(&token), body)
                .await
                .unwrap()
                .status();
            assert!(status.is_client_error(), "{uri}: {status}");
            assert_eq!(
                send("POST", uri, None, body).await.unwrap().status(),
                StatusCode::UNAUTHORIZED
            );
        }
        let general = db.require_general_pool().await.unwrap();
        sqlx::query("INSERT INTO accounts (account_id) VALUES (1)")
            .execute(&general)
            .await
            .unwrap();
        let pool = db::get_user_db_pool(&db, 1).await.unwrap();
        for (uid, sender, target, method) in [
            (
                "1",
                "news@example.com",
                "https://news.example.com/leave",
                "link",
            ),
            (
                "2",
                "digest@forum.test",
                "mailto:leave@forum.test",
                "mailto",
            ),
        ] {
            let raw = raw(sender, &format!("List-Unsubscribe: <{target}>\r\n"));
            insert(&pool, "INBOX", uid, sender, false, 100, "", Some(raw)).await;
            let uri = "/api/subscriptions/1/unsubscribe";
            let request = serde_json::json!({ "sender_address": sender });
            let response = send("POST", uri, Some(&token), &request.to_string())
                .await
                .unwrap();
            let pending = response_json(response).await;
            assert_eq!(pending["status"], "confirm");
            assert_eq!(pending["url"], target);
            assert_eq!(pending["method"], method);
            assert!(pending.get("unsubscribed_method").is_none());

            let request = serde_json::json!({ "sender_address": sender, "confirmed": true });
            let response = send("POST", uri, Some(&token), &request.to_string())
                .await
                .unwrap();
            let confirmed = response_json(response).await;
            assert_eq!(confirmed["status"], "unsubscribed");
            assert_eq!(confirmed["method"], method);
            assert_eq!(confirmed["unsubscribed_method"], "manual");
            let response = send("GET", "/api/subscriptions/1", Some(&token), "")
                .await
                .unwrap();
            let list = response_json(response).await;
            let item = list["subscriptions"]
                .as_array()
                .unwrap()
                .iter()
                .find(|item| item["sender_address"] == sender)
                .unwrap();
            assert_eq!(item["unsubscribed_method"], "manual");
            assert_eq!(item["unsubscribed_at"], confirmed["unsubscribed_at"]);
        }

        // A sync may deliver one-click headers after the user opened a manual
        // link. Acknowledging that handoff must only record the manual action.
        insert(
            &pool,
            "INBOX",
            "3",
            "updates@example.com",
            false,
            100,
            "",
            Some(raw("updates@example.com", ONE_CLICK)),
        )
        .await;
        let response = send(
            "POST",
            "/api/subscriptions/1/unsubscribe",
            Some(&token),
            r#"{"sender_address":"updates@example.com","confirmed":true}"#,
        )
        .await
        .unwrap();
        assert_eq!(
            response_json(response).await["unsubscribed_method"],
            "manual"
        );
        drop(router);
        pool.close().await;
        general.close().await;
    }

    async fn response_json(response: Response) -> serde_json::Value {
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), 16 * 1024)
            .await
            .unwrap();
        serde_json::from_slice(&body).unwrap()
    }
}
