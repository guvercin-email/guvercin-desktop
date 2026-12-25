//! Contacts: rich, Outlook-parity address book with vCard (.vcf) import/export.
//!
//! The canonical representation of a contact is [`ContactCard`], serialized into
//! the `contacts.card_json` column. A handful of flat columns (display name,
//! first/last name, company, primary email, favorite flag, …) are kept in sync on
//! every write so the list/search/sort queries stay cheap and don't have to parse
//! JSON per row.
//!
//! Import/export speak vCard. The parser is deliberately lenient: it accepts both
//! vCard 3.0 (iPhone, Google, Thunderbird) and the older 2.1 dialect that
//! Microsoft Outlook exports — including RFC-2425 line folding, vCard-2.1
//! QUOTED-PRINTABLE soft line breaks, and bare `TYPE` parameters (`TEL;WORK;VOICE:`).

use std::{collections::HashSet, sync::Arc};

use axum::{
    extract::{Path, Query, State},
    http::{header::CONTENT_DISPOSITION, header::CONTENT_TYPE, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use futures_util::TryStreamExt;
use mailparse::MailAddr;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{Row, SqliteConnection, SqlitePool};

use crate::{
    calendar_routes::EventCard,
    db::{self, AppState},
    error::AppError,
    offline_routes::{decode_header_value, row_preview_snippets, VISIBLE_CACHED_MAIL},
    offline_search_helpers::fold_for_search,
};

// ─────────────────────────── Data model ───────────────────────────

#[derive(Serialize, Deserialize, Default, Clone)]
pub struct ContactName {
    #[serde(default)]
    pub prefix: String,
    #[serde(default)]
    pub first: String,
    #[serde(default)]
    pub middle: String,
    #[serde(default)]
    pub last: String,
    #[serde(default)]
    pub suffix: String,
    #[serde(default)]
    pub nickname: String,
    #[serde(default, rename = "fileAs")]
    pub file_as: String,
}

#[derive(Serialize, Deserialize, Default, Clone)]
pub struct LabeledValue {
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub value: String,
}

#[derive(Serialize, Deserialize, Default, Clone)]
pub struct ContactAddress {
    #[serde(default)]
    pub label: String,
    #[serde(default, rename = "poBox")]
    pub po_box: String,
    #[serde(default)]
    pub street: String,
    #[serde(default)]
    pub city: String,
    #[serde(default)]
    pub state: String,
    #[serde(default, rename = "postalCode")]
    pub postal_code: String,
    #[serde(default)]
    pub country: String,
}

#[derive(Serialize, Deserialize, Default, Clone)]
pub struct ContactOrg {
    #[serde(default)]
    pub company: String,
    #[serde(default)]
    pub department: String,
    #[serde(default, rename = "jobTitle")]
    pub job_title: String,
    #[serde(default)]
    pub office: String,
    #[serde(default)]
    pub profession: String,
    #[serde(default, rename = "managerName")]
    pub manager_name: String,
    #[serde(default, rename = "assistantName")]
    pub assistant_name: String,
}

#[derive(Serialize, Deserialize, Default, Clone)]
pub struct ContactPersonal {
    #[serde(default)]
    pub birthday: String,
    #[serde(default)]
    pub spouse: String,
    #[serde(default)]
    pub notes: String,
}

#[derive(Serialize, Deserialize, Default, Clone)]
pub struct ContactCard {
    #[serde(default)]
    pub uid: String,
    #[serde(
        default,
        rename = "addressBook",
        skip_serializing_if = "Option::is_none"
    )]
    pub address_book: Option<String>,
    #[serde(default)]
    pub name: ContactName,
    #[serde(default, rename = "displayName")]
    pub display_name: String,
    #[serde(default)]
    pub emails: Vec<LabeledValue>,
    #[serde(default)]
    pub phones: Vec<LabeledValue>,
    #[serde(default)]
    pub addresses: Vec<ContactAddress>,
    #[serde(default)]
    pub websites: Vec<LabeledValue>,
    #[serde(default)]
    pub im: Vec<LabeledValue>,
    #[serde(default)]
    pub organization: ContactOrg,
    #[serde(default)]
    pub personal: ContactPersonal,
    #[serde(default)]
    pub categories: Vec<String>,
    #[serde(default, rename = "isFavorite")]
    pub is_favorite: bool,
    /// Photo as a `data:` URL (or bare base64). Optional.
    #[serde(default)]
    pub photo: String,
}

impl ContactCard {
    /// Best-effort human label for the contact, mirroring Outlook's "File As".
    fn effective_display_name(&self) -> String {
        let dn = self.display_name.trim();
        if !dn.is_empty() {
            return dn.to_string();
        }
        let file_as = self.name.file_as.trim();
        if !file_as.is_empty() {
            return file_as.to_string();
        }
        let full = [
            self.name.first.trim(),
            self.name.middle.trim(),
            self.name.last.trim(),
        ]
        .iter()
        .filter(|s| !s.is_empty())
        .cloned()
        .collect::<Vec<_>>()
        .join(" ");
        if !full.is_empty() {
            return full;
        }
        if !self.organization.company.trim().is_empty() {
            return self.organization.company.trim().to_string();
        }
        if let Some(first_email) = self.emails.iter().find(|e| !e.value.trim().is_empty()) {
            return first_email.value.trim().to_string();
        }
        if let Some(first_phone) = self.phones.iter().find(|p| !p.value.trim().is_empty()) {
            return first_phone.value.trim().to_string();
        }
        String::new()
    }

    fn primary_email(&self) -> String {
        self.emails
            .iter()
            .map(|e| e.value.trim())
            .find(|v| !v.is_empty())
            .unwrap_or("")
            .to_string()
    }
}

/// One row as returned to the frontend: the parsed card plus stored metadata.
#[derive(Serialize)]
pub struct ContactRecord {
    pub id: i64,
    pub card: ContactCard,
    pub updated_at: Option<String>,
    pub created_at: Option<String>,
}

// ─────────────────────────── DB helpers ───────────────────────────

fn row_to_record(row: &sqlx::sqlite::SqliteRow) -> ContactRecord {
    let id: i64 = row.try_get("contact_id").unwrap_or_default();
    let card_json: Option<String> = row.try_get("card_json").ok().flatten();
    let card = card_json
        .as_deref()
        .and_then(|s| serde_json::from_str::<ContactCard>(s).ok())
        .unwrap_or_else(|| legacy_card_from_row(row));
    ContactRecord {
        id,
        card,
        updated_at: row.try_get("updated_at").ok().flatten(),
        created_at: row.try_get("created_at").ok().flatten(),
    }
}

/// Reconstruct a card from the old flat columns for contacts created before the
/// `card_json` column existed.
fn legacy_card_from_row(row: &sqlx::sqlite::SqliteRow) -> ContactCard {
    let mut card = ContactCard {
        is_favorite: row.try_get("is_favorite").unwrap_or_default(),
        display_name: row
            .try_get::<Option<String>, _>("display_name")
            .ok()
            .flatten()
            .or_else(|| row.try_get::<Option<String>, _>("name").ok().flatten())
            .unwrap_or_default(),
        ..Default::default()
    };
    if let Some(mail) = row
        .try_get::<Option<String>, _>("mail_address")
        .ok()
        .flatten()
        .filter(|s| !s.trim().is_empty())
    {
        card.emails.push(LabeledValue {
            label: "work".into(),
            value: mail,
        });
    }
    if let Some(phone) = row
        .try_get::<Option<String>, _>("phone_number")
        .ok()
        .flatten()
        .filter(|value| !value.trim().is_empty())
    {
        card.phones.push(LabeledValue {
            label: "work".into(),
            value: phone,
        });
    }
    if let Some(site) = row
        .try_get::<Option<String>, _>("website")
        .ok()
        .flatten()
        .filter(|s| !s.trim().is_empty())
    {
        card.websites.push(LabeledValue {
            label: "work".into(),
            value: site,
        });
    }
    card
}

const SELECT_COLS: &str =
    "contact_id, name, display_name, mail_address, phone_number, website, is_favorite, card_json, created_at, updated_at";

async fn upsert_card(
    conn: &mut SqliteConnection,
    id: Option<i64>,
    card: &ContactCard,
) -> Result<i64, AppError> {
    let card_json = serde_json::to_string(card).unwrap_or_else(|_| "{}".to_string());
    let categories_json =
        serde_json::to_string(&card.categories).unwrap_or_else(|_| "[]".to_string());
    let display_name = card.effective_display_name();
    let primary_email = card.primary_email();
    let primary_phone = card
        .phones
        .iter()
        .map(|p| p.value.trim())
        .find(|v| !v.is_empty())
        .unwrap_or("")
        .to_string();
    let website = card
        .websites
        .iter()
        .map(|w| w.value.trim())
        .find(|v| !v.is_empty())
        .unwrap_or("")
        .to_string();

    // Local edits mark the row dirty so two-way sync pushes it to Google.
    let now_ms = chrono::Utc::now().timestamp_millis();

    if let Some(id) = id {
        sqlx::query(
            r#"
            UPDATE contacts SET
                name = ?, display_name = ?, mail_address = ?, phone_number_country_code = ?,
                website = ?, uid = ?, first_name = ?, last_name = ?, company = ?, job_title = ?,
                is_favorite = ?, categories = ?, card_json = ?, dirty = 1, local_updated_ms = ?,
                updated_at = CURRENT_TIMESTAMP
            WHERE contact_id = ?
            "#,
        )
        .bind(&display_name)
        .bind(&display_name)
        .bind(&primary_email)
        .bind(&primary_phone)
        .bind(&website)
        .bind(&card.uid)
        .bind(&card.name.first)
        .bind(&card.name.last)
        .bind(&card.organization.company)
        .bind(&card.organization.job_title)
        .bind(card.is_favorite as i64)
        .bind(&categories_json)
        .bind(&card_json)
        .bind(now_ms)
        .bind(id)
        .execute(conn)
        .await?;
        Ok(id)
    } else {
        let res = sqlx::query(
            r#"
            INSERT INTO contacts
                (name, display_name, mail_address, phone_number_country_code, website, uid,
                 first_name, last_name, company, job_title, is_favorite, categories, card_json,
                 dirty, deleted, local_updated_ms, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
            "#,
        )
        .bind(&display_name)
        .bind(&display_name)
        .bind(&primary_email)
        .bind(&primary_phone)
        .bind(&website)
        .bind(&card.uid)
        .bind(&card.name.first)
        .bind(&card.name.last)
        .bind(&card.organization.company)
        .bind(&card.organization.job_title)
        .bind(card.is_favorite as i64)
        .bind(&categories_json)
        .bind(&card_json)
        .bind(now_ms)
        .execute(conn)
        .await?;
        Ok(res.last_insert_rowid())
    }
}

async fn fetch_record<'e>(
    db: impl sqlx::SqliteExecutor<'e>,
    id: i64,
) -> Result<Option<ContactRecord>, AppError> {
    let row = sqlx::query(&format!(
        "SELECT {SELECT_COLS} FROM contacts WHERE contact_id = ? AND deleted = 0"
    ))
    .bind(id)
    .fetch_optional(db)
    .await?;
    Ok(row.map(|r| row_to_record(&r)))
}

/// Insert or overwrite a contact from an authoritative remote (Google) copy —
/// clean (dirty = 0, deleted = 0) with its remote identity recorded.
pub async fn sync_write_contact(
    pool: &SqlitePool,
    id: Option<i64>,
    card: &ContactCard,
    remote_id: &str,
    etag: Option<&str>,
    remote_ms: i64,
) -> Result<i64, AppError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let id = write_remote_contact(&mut tx, id, card, remote_id, etag, remote_ms).await?;
    tx.commit().await?;
    Ok(id)
}

pub(crate) async fn receive_dav_contact(
    pool: &SqlitePool,
    id: i64,
    card: &ContactCard,
    remote_id: &str,
    etag: Option<&str>,
) -> Result<bool, AppError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let favorite: Option<bool> = sqlx::query_scalar(
        "SELECT is_favorite FROM contacts WHERE contact_id = ? AND dirty = 0 AND deleted = 0",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(favorite) = favorite else {
        return Ok(false);
    };
    let mut card = card.clone();
    card.is_favorite = favorite;
    write_remote_contact(&mut tx, Some(id), &card, remote_id, etag, 0).await?;
    tx.commit().await?;
    Ok(true)
}

async fn write_remote_contact(
    conn: &mut sqlx::SqliteConnection,
    id: Option<i64>,
    card: &ContactCard,
    remote_id: &str,
    etag: Option<&str>,
    remote_ms: i64,
) -> Result<i64, AppError> {
    let card_json = serde_json::to_string(card).unwrap_or_else(|_| "{}".to_string());
    let categories_json =
        serde_json::to_string(&card.categories).unwrap_or_else(|_| "[]".to_string());
    let display_name = card.effective_display_name();
    let primary_email = card.primary_email();
    let primary_phone = card
        .phones
        .iter()
        .map(|p| p.value.trim())
        .find(|v| !v.is_empty())
        .unwrap_or("")
        .to_string();
    let website = card
        .websites
        .iter()
        .map(|w| w.value.trim())
        .find(|v| !v.is_empty())
        .unwrap_or("")
        .to_string();
    let reconcile_categories = if card.address_book.is_none() {
        false
    } else if !card.categories.is_empty() {
        true
    } else if let Some(id) = id {
        sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM contacts WHERE contact_id = ? AND categories NOT IN ('', '[]'))",
        )
        .bind(id)
        .fetch_one(&mut *conn)
        .await?
    } else {
        false
    };
    let id = if let Some(id) = id {
        sqlx::query(
            r#"
            UPDATE contacts SET
                name = ?, display_name = ?, mail_address = ?, phone_number_country_code = ?,
                website = ?, uid = ?, first_name = ?, last_name = ?, company = ?, job_title = ?,
                is_favorite = ?, categories = ?, card_json = ?,
                remote_id = ?, etag = ?, remote_updated_ms = ?, local_updated_ms = ?,
                dirty = 0, deleted = 0, updated_at = CURRENT_TIMESTAMP
            WHERE contact_id = ?
            "#,
        )
        .bind(&display_name)
        .bind(&display_name)
        .bind(&primary_email)
        .bind(&primary_phone)
        .bind(&website)
        .bind(&card.uid)
        .bind(&card.name.first)
        .bind(&card.name.last)
        .bind(&card.organization.company)
        .bind(&card.organization.job_title)
        .bind(card.is_favorite as i64)
        .bind(&categories_json)
        .bind(&card_json)
        .bind(remote_id)
        .bind(etag)
        .bind(remote_ms)
        .bind(remote_ms)
        .bind(id)
        .execute(&mut *conn)
        .await?;
        id
    } else {
        let res = sqlx::query(
            r#"
            INSERT INTO contacts
                (name, display_name, mail_address, phone_number_country_code, website, uid,
                 first_name, last_name, company, job_title, is_favorite, categories, card_json,
                 remote_id, etag, remote_updated_ms, local_updated_ms, dirty, deleted, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
            "#,
        )
        .bind(&display_name).bind(&display_name).bind(&primary_email).bind(&primary_phone).bind(&website)
        .bind(&card.uid).bind(&card.name.first).bind(&card.name.last).bind(&card.organization.company)
        .bind(&card.organization.job_title).bind(card.is_favorite as i64).bind(&categories_json).bind(&card_json)
        .bind(remote_id).bind(etag).bind(remote_ms).bind(remote_ms)
        .execute(&mut *conn).await?;
        res.last_insert_rowid()
    };
    // CardDAV supplies vCard categories. Google People records don't carry our
    // local list memberships, which should survive a Google refresh.
    if reconcile_categories {
        reconcile_membership(conn, id, &card.categories).await?;
    }
    Ok(id)
}

// ─────────────────────────── Backend preference ───────────────────────────
//
// Which sync backend the account uses for its address book: "", "google",
// "carddav" or "local". Mirrors the calendar's pair of routes — see
// [`crate::db::get_backend_pref`].

#[derive(Deserialize)]
pub struct BackendBody {
    #[serde(default)]
    pub backend: String,
}

pub async fn get_contacts_backend(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<serde_json::Value>, AppError> {
    let backend = db::get_backend_pref(&state, account_id, "contacts_backend", "carddav").await?;
    Ok(Json(json!({ "backend": backend })))
}

pub async fn set_contacts_backend(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Json(body): Json<BackendBody>,
) -> Result<Json<serde_json::Value>, AppError> {
    let backend = db::set_backend_pref(
        &state,
        account_id,
        "contacts_backend",
        "carddav",
        &body.backend,
    )
    .await?;
    Ok(Json(json!({ "backend": backend })))
}

// ─────────────────────────── Handlers ───────────────────────────

#[derive(Deserialize)]
pub struct ListQuery {
    #[serde(default)]
    pub search: Option<String>,
    #[serde(default)]
    pub favorites: Option<bool>,
    /// Filter to members of a single list.
    #[serde(default)]
    pub list: Option<i64>,
    #[serde(rename = "addressBook")]
    pub address_book: Option<String>,
    /// Page size; omitted returns everything.
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub offset: Option<usize>,
}

#[derive(Deserialize)]
pub struct TimelineQuery {
    email: String,
    limit: Option<usize>,
}

#[derive(Serialize)]
pub struct ContactTimeline {
    email: String,
    mails: Vec<TimelineMail>,
    events: Vec<TimelineEvent>,
    mail_count: usize,
    event_count: usize,
}

#[derive(Serialize)]
struct TimelineMail {
    uid: String,
    mailbox: String,
    subject: String,
    date: String,
    preview_snippet: Option<String>,
    seen: bool,
    has_attachments: bool,
}

#[derive(Serialize)]
struct TimelineEvent {
    id: i64,
    title: String,
    start: String,
    end: String,
    calendar_id: Option<i64>,
}

pub async fn get_contact_timeline(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Query(query): Query<TimelineQuery>,
) -> Result<Json<ContactTimeline>, AppError> {
    let email = query.email.trim();
    if email.len() > 254
        || email.chars().any(char::is_control)
        || mailparse::addrparse(email)
            .ok()
            .and_then(mailparse::MailAddrList::extract_single_info)
            .is_none_or(|address| address.addr != email)
    {
        return Err(AppError::BadRequest(
            "A single email address is required".into(),
        ));
    }

    let pool = db::get_existing_user_db_pool(&state, account_id).await?;
    let limit = query.limit.unwrap_or(20).clamp(1, 100);
    let mails = timeline_mail(&pool, email, limit).await?;
    let events = timeline_events(&pool, email, limit).await?;
    Ok(Json(ContactTimeline {
        email: email.to_owned(),
        mail_count: mails.len(),
        event_count: events.len(),
        mails,
        events,
    }))
}

fn header_contains_address(header: &str, email: &str) -> bool {
    mailparse::addrparse(header).is_ok_and(|addresses| {
        addresses.iter().any(|address| match address {
            MailAddr::Single(single) => single.addr.eq_ignore_ascii_case(email),
            MailAddr::Group(group) => group
                .addrs
                .iter()
                .any(|single| single.addr.eq_ignore_ascii_case(email)),
        })
    })
}

fn timeline_excluded_mailbox(mailbox: &str, role: Option<&str>) -> bool {
    if let Some(role) = role {
        return matches!(role, "trash" | "spam" | "junk" | "drafts");
    }
    let leaf = mailbox.rsplit(['/', '.']).next().unwrap_or_default();
    matches!(
        fold_for_search(leaf.trim()).as_str(),
        "trash"
            | "bin"
            | "deleted items"
            | "deleted messages"
            | "çöp kutusu"
            | "spam"
            | "junk"
            | "junk email"
            | "junk e-mail"
            | "istenmeyen e-posta"
            | "drafts"
            | "taslaklar"
    )
}

async fn timeline_mail(
    pool: &SqlitePool,
    email: &str,
    limit: usize,
) -> Result<Vec<TimelineMail>, AppError> {
    let mailboxes = db::cached_mailbox_entries(&mut *pool.acquire().await?).await?;
    let sql = format!(
        "SELECT id AS row_id, uid, folder, sender_address, recipient_to, cc_value,
                COALESCE(subject, '') AS subject, COALESCE(date_value, '') AS date,
                preview_snippet, COALESCE(seen, 0) AS seen, content_type
         FROM local_mail_cache WHERE {VISIBLE_CACHED_MAIL}
            AND (instr(lower(sender_address), lower(?1)) > 0
              OR instr(lower(recipient_to), lower(?1)) > 0
              OR instr(lower(cc_value), lower(?1)) > 0)
         ORDER BY date_ms DESC, id DESC"
    );
    let mut matches = Vec::with_capacity(limit);
    {
        let mut rows = sqlx::query(&sql).bind(email).fetch(pool);
        while let Some(row) = rows.try_next().await? {
            let mailbox: &str = row.try_get("folder")?;
            let role = mailboxes
                .iter()
                .find(|entry| entry.name == mailbox)
                .and_then(|entry| entry.role.as_deref());
            if timeline_excluded_mailbox(mailbox, role) {
                continue;
            }
            let mut is_participant = false;
            for column in ["sender_address", "recipient_to", "cc_value"] {
                let header: Option<&str> = row.try_get(column)?;
                if header.is_some_and(|header| header_contains_address(header, email)) {
                    is_participant = true;
                    break;
                }
            }
            if is_participant {
                matches.push(row);
                if matches.len() == limit {
                    break;
                }
            }
        }
    }

    let snippets = row_preview_snippets(pool, &matches).await;
    matches
        .iter()
        .zip(snippets)
        .map(|(row, preview_snippet)| {
            let content_type: Option<&str> = row.try_get("content_type")?;
            let media_type = content_type
                .unwrap_or_default()
                .split(';')
                .next()
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase();
            Ok(TimelineMail {
                uid: row.try_get("uid")?,
                mailbox: row.try_get("folder")?,
                subject: decode_header_value(row.try_get("subject")?),
                date: row.try_get("date")?,
                preview_snippet,
                seen: row.try_get("seen")?,
                has_attachments: matches!(
                    media_type.as_str(),
                    "multipart/mixed" | "multipart/related" | "multipart/report"
                ),
            })
        })
        .collect()
}

fn description_contains_address(description: &str, email: &str) -> bool {
    description
        .split(|ch: char| !(ch.is_alphanumeric() || "!#$%&'*+-/=?^_`{|}~.@".contains(ch)))
        .any(|word| word.trim_end_matches('.').eq_ignore_ascii_case(email))
}

async fn timeline_events(
    pool: &SqlitePool,
    email: &str,
    limit: usize,
) -> Result<Vec<TimelineEvent>, AppError> {
    let mut rows = sqlx::query(
        "SELECT e.event_id, e.calendar_id, e.title, e.event_json
         FROM events AS e LEFT JOIN calendars AS c USING (calendar_id)
         WHERE e.deleted = 0 AND COALESCE(c.is_visible, 1) = 1
           AND instr(lower(e.event_json), lower(?)) > 0
         ORDER BY e.start_ms DESC, e.event_id DESC",
    )
    .bind(email)
    .fetch(pool);
    let mut events = Vec::with_capacity(limit);
    while let Some(row) = rows.try_next().await? {
        let raw: &str = row.try_get("event_json")?;
        let Ok(card) = serde_json::from_str::<EventCard>(raw) else {
            continue;
        };
        if card.status == "cancelled"
            || !(card
                .attendees
                .iter()
                .any(|attendee| attendee.email.trim().eq_ignore_ascii_case(email))
                || description_contains_address(&card.description, email))
        {
            continue;
        }
        let title: Option<String> = row.try_get("title")?;
        events.push(TimelineEvent {
            id: row.try_get("event_id")?,
            title: title.unwrap_or(card.title),
            start: card.start,
            end: card.end,
            calendar_id: row.try_get("calendar_id")?,
        });
        if events.len() == limit {
            break;
        }
    }
    Ok(events)
}

pub async fn list_contacts(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Query(q): Query<ListQuery>,
) -> Result<Json<Vec<ContactRecord>>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;

    let mut sql = format!("SELECT {SELECT_COLS} FROM contacts");
    let mut clauses: Vec<String> = vec!["deleted = 0".to_string()];
    if q.favorites.unwrap_or(false) {
        clauses.push("is_favorite = 1".to_string());
    }
    if let Some(list_id) = q.list {
        clauses.push(format!(
            "contact_id IN (SELECT contact_id FROM contact_list_members WHERE list_id = {list_id})"
        ));
    }
    if q.address_book.is_some() {
        clauses.push(
            "CASE WHEN json_valid(card_json) THEN json_extract(card_json, '$.addressBook') END = ?"
                .to_string(),
        );
    }
    if !clauses.is_empty() {
        sql.push_str(" WHERE ");
        sql.push_str(&clauses.join(" AND "));
    }
    sql.push_str(" ORDER BY is_favorite DESC, LOWER(COALESCE(display_name, mail_address, '')) ASC, contact_id ASC");

    let mut query = sqlx::query(&sql);
    if let Some(book) = q.address_book {
        query = query.bind(book);
    }
    let rows = query.fetch_all(&pool).await?;
    let mut records: Vec<ContactRecord> = rows.iter().map(row_to_record).collect();
    // Matched here because SQLite folds only ASCII case, and LIKE would treat
    // `%` and `_` as wildcards and scan the embedded photo.
    let needle = fold_for_search(q.search.as_deref().unwrap_or("").trim());
    if !needle.is_empty() {
        records.retain(|record| card_matches(&record.card, &needle));
    }
    // Paged after the search so pages count matches only.
    let mut records: Vec<ContactRecord> = records
        .into_iter()
        .skip(q.offset.unwrap_or(0))
        .take(q.limit.unwrap_or(usize::MAX))
        .collect();
    attach_categories(&pool, &mut records).await?;
    Ok(Json(records))
}

fn card_matches(card: &ContactCard, needle: &str) -> bool {
    fn contains(value: &serde_json::Value, needle: &str) -> bool {
        match value {
            serde_json::Value::String(text) => fold_for_search(text).contains(needle),
            serde_json::Value::Array(items) => items.iter().any(|item| contains(item, needle)),
            serde_json::Value::Object(fields) => fields
                .iter()
                .any(|(key, item)| key != "photo" && contains(item, needle)),
            _ => false,
        }
    }

    fold_for_search(&card.effective_display_name()).contains(needle)
        || serde_json::to_value(card).is_ok_and(|value| contains(&value, needle))
}

pub async fn get_contact(
    State(state): State<Arc<AppState>>,
    Path((account_id, contact_id)): Path<(i64, i64)>,
) -> Result<Json<ContactRecord>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    let mut rec = fetch_record(&pool, contact_id)
        .await?
        .ok_or_else(|| AppError::BadRequest("Contact not found".into()))?;
    attach_categories(&pool, std::slice::from_mut(&mut rec)).await?;
    Ok(Json(rec))
}

/// Overwrite each record's `categories` with the authoritative list names from the
/// membership join, so renames/removals are always reflected on read.
async fn attach_categories(
    pool: &SqlitePool,
    records: &mut [ContactRecord],
) -> Result<(), AppError> {
    for rec in records.iter_mut() {
        let names: Vec<String> = sqlx::query_scalar(
            r#"
            SELECT l.name FROM contact_list_members m
            JOIN contact_lists l ON l.list_id = m.list_id
            WHERE m.contact_id = ?
            ORDER BY LOWER(l.name)
            "#,
        )
        .bind(rec.id)
        .fetch_all(pool)
        .await
        .unwrap_or_default();
        rec.card.categories = names;
    }
    Ok(())
}

/// Reconcile a contact's list membership to exactly the given (case-insensitive,
/// de-duplicated) list names, auto-creating any list that does not exist yet.
async fn reconcile_membership(
    conn: &mut SqliteConnection,
    contact_id: i64,
    names: &[String],
) -> Result<(), AppError> {
    let mut seen: Vec<String> = Vec::new();
    let mut ids: Vec<i64> = Vec::new();
    for raw in names {
        let name = raw.trim();
        if name.is_empty() || seen.iter().any(|s| s.eq_ignore_ascii_case(name)) {
            continue;
        }
        seen.push(name.to_string());
        let id = get_or_create_list(conn, name).await?;
        ids.push(id);
    }

    // Rebuild membership for this contact from scratch.
    sqlx::query("DELETE FROM contact_list_members WHERE contact_id = ?")
        .bind(contact_id)
        .execute(&mut *conn)
        .await?;
    for list_id in ids {
        sqlx::query(
            "INSERT OR IGNORE INTO contact_list_members (list_id, contact_id) VALUES (?, ?)",
        )
        .bind(list_id)
        .bind(contact_id)
        .execute(&mut *conn)
        .await?;
    }
    Ok(())
}

async fn get_or_create_list(conn: &mut SqliteConnection, name: &str) -> Result<i64, AppError> {
    if let Some(id) = sqlx::query_scalar::<_, i64>(
        "SELECT list_id FROM contact_lists WHERE LOWER(name) = LOWER(?) LIMIT 1",
    )
    .bind(name)
    .fetch_optional(&mut *conn)
    .await?
    {
        return Ok(id);
    }
    let res = sqlx::query("INSERT INTO contact_lists (name) VALUES (?)")
        .bind(name)
        .execute(&mut *conn)
        .await?;
    Ok(res.last_insert_rowid())
}

async fn save_card(
    pool: &SqlitePool,
    id: Option<i64>,
    card: &ContactCard,
) -> Result<i64, AppError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let id = upsert_card(&mut tx, id, card).await?;
    reconcile_membership(&mut tx, id, &card.categories).await?;
    tx.commit().await?;
    Ok(id)
}

pub async fn create_contact(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Json(mut card): Json<ContactCard>,
) -> Result<Json<ContactRecord>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    crate::carddav_sync::require_book(&pool, card.address_book.as_deref()).await?;
    if card.uid.trim().is_empty() {
        card.uid = new_uid();
    }
    let id = save_card(&pool, None, &card).await?;
    let mut rec = fetch_record(&pool, id)
        .await?
        .ok_or_else(|| AppError::BadRequest("Failed to load created contact".into()))?;
    attach_categories(&pool, std::slice::from_mut(&mut rec)).await?;
    Ok(Json(rec))
}

pub async fn update_contact(
    State(state): State<Arc<AppState>>,
    Path((account_id, contact_id)): Path<(i64, i64)>,
    Json(mut card): Json<ContactCard>,
) -> Result<Json<ContactRecord>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    let existing = fetch_record(&pool, contact_id)
        .await?
        .ok_or_else(|| AppError::BadRequest("Contact not found".into()))?;
    card.address_book = existing.card.address_book.clone();
    if card.uid.trim().is_empty() {
        card.uid = if existing.card.uid.trim().is_empty() {
            new_uid()
        } else {
            existing.card.uid.clone()
        };
    }
    save_card(&pool, Some(contact_id), &card).await?;
    let mut rec = fetch_record(&pool, contact_id)
        .await?
        .ok_or_else(|| AppError::BadRequest("Failed to load updated contact".into()))?;
    attach_categories(&pool, std::slice::from_mut(&mut rec)).await?;
    Ok(Json(rec))
}

pub async fn delete_contact(
    State(state): State<Arc<AppState>>,
    Path((account_id, contact_id)): Path<(i64, i64)>,
) -> Result<Json<serde_json::Value>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    crate::calendar_routes::soft_or_hard_delete(&pool, "contacts", "contact_id", contact_id)
        .await?;
    Ok(Json(json!({ "status": "ok" })))
}

// ─────────────────────────── Import / Export ───────────────────────────

#[derive(Deserialize)]
pub struct ImportBody {
    /// Raw contents of a `.vcf` file (may contain many vCards).
    pub vcf: String,
    /// When true, contacts whose UID or primary email already exists are updated
    /// in place instead of inserted as duplicates.
    #[serde(default)]
    pub merge: bool,
    #[serde(rename = "addressBook")]
    pub address_book: Option<String>,
}

#[derive(Serialize)]
pub struct ImportResult {
    pub imported: usize,
    pub updated: usize,
    pub skipped: usize,
}

pub async fn import_contacts(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Json(body): Json<ImportBody>,
) -> Result<Json<ImportResult>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    crate::carddav_sync::require_book(&pool, body.address_book.as_deref()).await?;
    let cards = parse_vcard_entries(&body.vcf);
    if cards.is_empty() {
        return Err(AppError::BadRequest(
            "No valid contacts found in the file.".into(),
        ));
    }

    let mut imported = 0usize;
    let mut updated = 0usize;
    let mut skipped = 0usize;

    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    for ParsedVcard { mut card, favorite } in cards {
        card.address_book = body.address_book.clone();
        if card.effective_display_name().is_empty() && card.primary_email().is_empty() {
            skipped += 1;
            continue;
        }
        let id = if body.merge {
            find_existing_id(&mut tx, &card).await?
        } else {
            None
        };
        if let Some(existing) = match id {
            Some(id) => fetch_record(&mut *tx, id).await?,
            None => None,
        } {
            card.address_book = card.address_book.or(existing.card.address_book);
            if card.uid.trim().is_empty() {
                card.uid = existing.card.uid;
            }
            card.is_favorite = favorite.unwrap_or(existing.card.is_favorite);
        }
        if card.uid.trim().is_empty() {
            card.uid = new_uid();
        }
        let saved_id = upsert_card(&mut tx, id, &card).await?;
        reconcile_membership(&mut tx, saved_id, &card.categories).await?;
        if id.is_some() {
            updated += 1;
        } else {
            imported += 1;
        }
    }
    tx.commit().await?;

    Ok(Json(ImportResult {
        imported,
        updated,
        skipped,
    }))
}

/// Find an existing contact matching by UID first, then by primary email.
async fn find_existing_id(
    conn: &mut SqliteConnection,
    card: &ContactCard,
) -> Result<Option<i64>, AppError> {
    if !card.uid.trim().is_empty() {
        if let Some(id) = sqlx::query_scalar::<_, i64>(
            "SELECT contact_id FROM contacts WHERE uid = ? AND deleted = 0
                    AND (? IS NULL OR CASE WHEN json_valid(card_json) THEN json_extract(card_json, '$.addressBook') END = ?)
                    ORDER BY contact_id LIMIT 1",
        )
        .bind(card.uid.trim())
        .bind(&card.address_book)
        .bind(&card.address_book)
        .fetch_optional(&mut *conn)
        .await?
        {
            return Ok(Some(id));
        }
    }
    let email = card.primary_email();
    if email.is_empty() {
        return Ok(None);
    }
    Ok(sqlx::query_scalar(
        "SELECT contact_id FROM contacts WHERE LOWER(mail_address) = LOWER(?) AND deleted = 0
            AND (? IS NULL OR CASE WHEN json_valid(card_json) THEN json_extract(card_json, '$.addressBook') END = ?)
            ORDER BY contact_id LIMIT 1",
    )
    .bind(&email)
    .bind(&card.address_book)
    .bind(&card.address_book)
    .fetch_optional(conn)
    .await?)
}

#[derive(Deserialize)]
pub struct ExportQuery {
    /// Optional comma-separated list of contact ids. When omitted, exports all.
    #[serde(default)]
    pub ids: Option<String>,
    #[serde(rename = "addressBook")]
    pub address_book: Option<String>,
}

pub async fn export_contacts(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Query(q): Query<ExportQuery>,
) -> Result<Response, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;

    let rows = if let Some(ids_raw) = q.ids.as_deref().filter(|s| !s.trim().is_empty()) {
        let ids: Vec<i64> = ids_raw
            .split(',')
            .filter_map(|s| s.trim().parse::<i64>().ok())
            .collect();
        if ids.is_empty() {
            Vec::new()
        } else {
            let placeholders = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
            let sql = format!(
                "SELECT {SELECT_COLS} FROM contacts WHERE deleted = 0 AND contact_id IN ({placeholders}) \
                 ORDER BY LOWER(COALESCE(display_name, mail_address, '')) ASC"
            );
            let mut query = sqlx::query(&sql);
            for id in &ids {
                query = query.bind(id);
            }
            query.fetch_all(&pool).await?
        }
    } else {
        sqlx::query(&format!(
            "SELECT {SELECT_COLS} FROM contacts WHERE deleted = 0 ORDER BY LOWER(COALESCE(display_name, mail_address, '')) ASC"
        ))
        .fetch_all(&pool)
        .await?
    };

    let mut records: Vec<ContactRecord> = rows.iter().map(row_to_record).collect();
    if let Some(book) = q.address_book {
        records.retain(|record| record.card.address_book.as_deref() == Some(book.as_str()));
    }
    attach_categories(&pool, &mut records).await?;
    let mut out = String::new();
    for rec in &records {
        out.push_str(&encode_vcard(&rec.card, true));
    }

    let filename = "contacts.vcf";
    Ok((
        StatusCode::OK,
        [
            (CONTENT_TYPE, "text/vcard; charset=utf-8".to_string()),
            (
                CONTENT_DISPOSITION,
                format!("attachment; filename=\"{filename}\""),
            ),
        ],
        out,
    )
        .into_response())
}

// ─────────────────────── Suggestions from mail history ───────────────────────

#[derive(Serialize)]
pub struct ContactSuggestion {
    pub name: String,
    pub email: String,
    pub count: i64,
}

/// Frequent correspondents (by From address) who are not already in the address
/// book — offered when creating a new contact.
pub async fn suggest_contacts(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<Vec<ContactSuggestion>>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;

    // The local mail cache may not exist yet on a brand-new account; degrade to an
    // empty list rather than erroring.
    let rows = sqlx::query(
        r#"
        SELECT sender_address AS email,
               COALESCE(MAX(sender_name), '') AS name,
               COUNT(*) AS cnt
        FROM local_mail_cache
        WHERE sender_address IS NOT NULL AND TRIM(sender_address) <> ''
          AND LOWER(sender_address) NOT IN (SELECT LOWER(COALESCE(mail_address,'')) FROM contacts WHERE deleted = 0)
        GROUP BY LOWER(sender_address)
        ORDER BY cnt DESC
        LIMIT 30
        "#,
    )
    .fetch_all(&pool)
    .await
    .unwrap_or_default();

    let suggestions = rows
        .iter()
        .map(|r| ContactSuggestion {
            email: r.try_get::<String, _>("email").unwrap_or_default(),
            name: r.try_get::<String, _>("name").unwrap_or_default(),
            count: r.try_get::<i64, _>("cnt").unwrap_or_default(),
        })
        .filter(|s| s.email.contains('@'))
        .collect();

    Ok(Json(suggestions))
}

// ─────────────────────────── Lists ───────────────────────────

#[derive(Serialize)]
pub struct ContactList {
    pub list_id: i64,
    pub name: String,
    pub count: i64,
}

#[derive(Serialize)]
pub struct ListsResponse {
    pub total: i64,
    pub favorites: i64,
    pub lists: Vec<ContactList>,
}

pub async fn get_lists(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<ListsResponse>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;

    let total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM contacts WHERE deleted = 0")
        .fetch_one(&pool)
        .await
        .unwrap_or(0);
    let favorites: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM contacts WHERE is_favorite = 1 AND deleted = 0")
            .fetch_one(&pool)
            .await
            .unwrap_or(0);

    let rows = sqlx::query(
        r#"
        SELECT l.list_id AS list_id, l.name AS name,
               (SELECT COUNT(*) FROM contact_list_members m WHERE m.list_id = l.list_id) AS cnt
        FROM contact_lists l
        ORDER BY LOWER(l.name)
        "#,
    )
    .fetch_all(&pool)
    .await?;

    let lists = rows
        .iter()
        .map(|r| ContactList {
            list_id: r.try_get("list_id").unwrap_or_default(),
            name: r.try_get("name").unwrap_or_default(),
            count: r.try_get("cnt").unwrap_or_default(),
        })
        .collect();

    Ok(Json(ListsResponse {
        total,
        favorites,
        lists,
    }))
}

#[derive(Deserialize)]
pub struct ListNameBody {
    pub name: String,
}

pub async fn create_list(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Json(body): Json<ListNameBody>,
) -> Result<Json<ContactList>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    let name = body.name.trim();
    if name.is_empty() {
        return Err(AppError::BadRequest("List name cannot be empty.".into()));
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let existing: Option<i64> =
        sqlx::query_scalar("SELECT list_id FROM contact_lists WHERE LOWER(name) = LOWER(?)")
            .bind(name)
            .fetch_optional(&mut *tx)
            .await?;
    if existing.is_some() {
        return Err(AppError::BadRequest(
            "A list with that name already exists.".into(),
        ));
    }
    let id = get_or_create_list(&mut tx, name).await?;
    tx.commit().await?;
    Ok(Json(ContactList {
        list_id: id,
        name: name.to_string(),
        count: 0,
    }))
}

pub async fn rename_list(
    State(state): State<Arc<AppState>>,
    Path((account_id, list_id)): Path<(i64, i64)>,
    Json(body): Json<ListNameBody>,
) -> Result<Json<serde_json::Value>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    let name = body.name.trim();
    if name.is_empty() {
        return Err(AppError::BadRequest("List name cannot be empty.".into()));
    }
    let clash: Option<i64> = sqlx::query_scalar(
        "SELECT list_id FROM contact_lists WHERE LOWER(name) = LOWER(?) AND list_id <> ?",
    )
    .bind(name)
    .bind(list_id)
    .fetch_optional(&pool)
    .await?;
    if clash.is_some() {
        return Err(AppError::BadRequest(
            "A list with that name already exists.".into(),
        ));
    }
    let res = sqlx::query("UPDATE contact_lists SET name = ? WHERE list_id = ?")
        .bind(name)
        .bind(list_id)
        .execute(&pool)
        .await?;
    if res.rows_affected() == 0 {
        return Err(AppError::BadRequest("List not found.".into()));
    }
    Ok(Json(json!({ "status": "ok" })))
}

pub async fn delete_list(
    State(state): State<Arc<AppState>>,
    Path((account_id, list_id)): Path<(i64, i64)>,
) -> Result<Json<serde_json::Value>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    // Membership rows are removed via ON DELETE CASCADE.
    sqlx::query("DELETE FROM contact_lists WHERE list_id = ?")
        .bind(list_id)
        .execute(&pool)
        .await?;
    Ok(Json(json!({ "status": "ok" })))
}

// ─────────────────────────── vCard support ───────────────────────────

pub(crate) fn new_uid() -> String {
    format!(
        "guvercin-{}-{}",
        chrono::Utc::now().timestamp_millis(),
        fastrand_hex()
    )
}

fn fastrand_hex() -> String {
    // Cheap unique-ish suffix without pulling an extra dependency.
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    format!("{nanos:08x}")
}

/// Split raw vCard file text into logical (unfolded) lines, honoring both
/// RFC-2425 whitespace folding and vCard-2.1 QUOTED-PRINTABLE `=` continuations.
fn unfold_lines(input: &str) -> Vec<String> {
    let mut logical: Vec<String> = Vec::new();
    for raw in input.split('\n') {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        if line.starts_with(' ') || line.starts_with('\t') {
            // RFC-2425 continuation: append without the single leading whitespace.
            if let Some(last) = logical.last_mut() {
                last.push_str(&line[1..]);
                continue;
            }
        }
        if let Some(last) = logical.last_mut() {
            // vCard 2.1 QUOTED-PRINTABLE soft line break: previous line ends with '='.
            if last.ends_with('=') && last.to_ascii_uppercase().contains("QUOTED-PRINTABLE") {
                last.pop(); // drop the trailing '='
                last.push_str(line);
                continue;
            }
        }
        logical.push(line.to_string());
    }
    logical
}

struct VProp {
    name: String,
    params: Vec<(String, String)>,
    value: String,
}

fn parse_prop_line(line: &str) -> Option<VProp> {
    use crate::calendar_routes::property_delimiter;

    let (head, value) = line.split_once(property_delimiter(':'))?;
    let mut parts = head.split(property_delimiter(';'));
    let name = parts.next()?.trim();
    // A group prefix belongs to the property name, not its parameters.
    let name = name.rsplit('.').next()?.to_ascii_uppercase();
    if name.is_empty() {
        return None;
    }
    let mut params = Vec::new();
    for p in parts {
        let p = p.trim();
        if p.is_empty() {
            continue;
        }
        if let Some((k, v)) = p.split_once('=') {
            params.push((k.trim().to_ascii_uppercase(), v.trim().to_string()));
        } else {
            // Bare parameter (vCard 2.1): treat as a TYPE token.
            params.push(("TYPE".to_string(), p.to_string()));
        }
    }

    Some(VProp {
        name,
        params,
        value: value.to_string(),
    })
}

fn is_quoted_printable(prop: &VProp) -> bool {
    prop.params
        .iter()
        .any(|(k, v)| k == "ENCODING" && v.to_ascii_uppercase().contains("QUOTED-PRINTABLE"))
}

fn decode_quoted_printable(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'=' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(hi), Some(lo)) = (hi, lo) {
                out.push((hi * 16 + lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Decode a raw property value into its final text form.
fn decode_value(prop: &VProp) -> String {
    if is_quoted_printable(prop) {
        decode_quoted_printable(&prop.value)
    } else {
        prop.value.clone()
    }
}

/// Split a structured value (e.g. `N`, `ADR`) on unescaped semicolons.
fn split_components(value: &str) -> Vec<String> {
    split_unescaped(value, ';')
}

fn split_unescaped(value: &str, sep: char) -> Vec<String> {
    let mut parts = Vec::new();
    let mut cur = String::new();
    let mut chars = value.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\\' {
            if let Some(&next) = chars.peek() {
                match next {
                    'n' | 'N' => cur.push('\n'),
                    other => cur.push(other),
                }
                chars.next();
            }
        } else if c == sep {
            parts.push(cur.clone());
            cur.clear();
        } else {
            cur.push(c);
        }
    }
    parts.push(cur);
    parts
}

fn unescape_text(value: &str) -> String {
    let parts = split_unescaped(value, '\u{0}'); // no split; reuse escape handling
    parts.join("")
}

/// Map a property's TYPE parameters to a simple label used by the UI.
fn label_from_types(prop: &VProp, kind: &str) -> String {
    let mut types: Vec<String> = Vec::new();
    for (k, v) in &prop.params {
        if k == "TYPE" {
            for t in v.split(',') {
                let t = t.trim().to_ascii_lowercase();
                if !t.is_empty() {
                    types.push(t);
                }
            }
        }
    }
    let has = |needle: &str| types.iter().any(|t| t == needle);

    match kind {
        "email" => {
            if has("home") {
                "home".into()
            } else if has("work") {
                "work".into()
            } else {
                "other".into()
            }
        }
        "tel" => {
            if has("cell") || has("mobile") {
                "mobile".into()
            } else if has("fax") && has("home") {
                "homeFax".into()
            } else if has("fax") {
                "workFax".into()
            } else if has("pager") {
                "pager".into()
            } else if has("main") {
                "main".into()
            } else if has("home") {
                "home".into()
            } else if has("work") || has("voice") {
                "work".into()
            } else {
                "other".into()
            }
        }
        "adr" => {
            if has("home") {
                "home".into()
            } else if has("work") {
                "work".into()
            } else {
                "other".into()
            }
        }
        _ => "other".into(),
    }
}

/// Parse a `.vcf` payload into contact cards.
pub fn parse_vcards(input: &str) -> Vec<ContactCard> {
    parse_vcard_entries(input)
        .into_iter()
        .map(|entry| entry.card)
        .collect()
}

#[derive(Default)]
struct ParsedVcard {
    card: ContactCard,
    favorite: Option<bool>,
}

fn parse_vcard_entries(input: &str) -> Vec<ParsedVcard> {
    let lines = unfold_lines(input);
    let mut cards = Vec::new();
    let mut current: Option<ParsedVcard> = None;

    for line in &lines {
        let upper = line.trim().to_ascii_uppercase();
        if upper == "BEGIN:VCARD" {
            if current.is_some() {
                return Vec::new();
            }
            current = Some(ParsedVcard::default());
            continue;
        }
        if upper == "END:VCARD" {
            let Some(mut entry) = current.take() else {
                return Vec::new();
            };
            if entry.favorite.is_none()
                && entry.card.categories.iter().any(|category| {
                    category.eq_ignore_ascii_case("favorites")
                        || category.eq_ignore_ascii_case("starred")
                })
            {
                entry.favorite = Some(true);
            }
            entry.card.is_favorite = entry.favorite.unwrap_or(false);
            deduplicate_im(&mut entry.card.im);
            cards.push(entry);
            continue;
        }
        let Some(entry) = current.as_mut() else {
            continue;
        };
        let Some(prop) = parse_prop_line(line) else {
            continue;
        };
        if matches!(prop.name.as_str(), "X-FAVORITE" | "X-GUVERCIN-FAVORITE") {
            match decode_value(&prop).trim().to_ascii_uppercase().as_str() {
                "TRUE" | "1" => entry.favorite = Some(true),
                "FALSE" | "0" => entry.favorite = Some(false),
                _ => {}
            }
        } else {
            apply_prop(&mut entry.card, &prop);
        }
    }
    if current.is_some() {
        return Vec::new();
    }
    cards
}

fn apply_prop(card: &mut ContactCard, prop: &VProp) {
    let value = decode_value(prop);
    match prop.name.as_str() {
        "FN" => card.display_name = unescape_text(&value),
        "N" => {
            let c = split_components(&value);
            card.name.last = c.first().cloned().unwrap_or_default();
            card.name.first = c.get(1).cloned().unwrap_or_default();
            card.name.middle = c.get(2).cloned().unwrap_or_default();
            card.name.prefix = c.get(3).cloned().unwrap_or_default();
            card.name.suffix = c.get(4).cloned().unwrap_or_default();
        }
        "NICKNAME" => card.name.nickname = unescape_text(&value),
        "EMAIL" => {
            let v = unescape_text(value.trim()).trim().to_string();
            if !v.is_empty() {
                card.emails.push(LabeledValue {
                    label: label_from_types(prop, "email"),
                    value: v,
                });
            }
        }
        "TEL" => {
            let v = unescape_text(value.trim()).trim().to_string();
            if !v.is_empty() {
                card.phones.push(LabeledValue {
                    label: label_from_types(prop, "tel"),
                    value: v,
                });
            }
        }
        "ADR" => {
            let c = split_components(&value);
            let addr = ContactAddress {
                label: label_from_types(prop, "adr"),
                po_box: c.first().cloned().unwrap_or_default(),
                // c[1] = extended address (apartment/suite) — fold into street.
                street: {
                    let ext = c.get(1).cloned().unwrap_or_default();
                    let street = c.get(2).cloned().unwrap_or_default();
                    [ext, street]
                        .into_iter()
                        .filter(|s| !s.trim().is_empty())
                        .collect::<Vec<_>>()
                        .join(" ")
                },
                city: c.get(3).cloned().unwrap_or_default(),
                state: c.get(4).cloned().unwrap_or_default(),
                postal_code: c.get(5).cloned().unwrap_or_default(),
                country: c.get(6).cloned().unwrap_or_default(),
            };
            if [
                &addr.street,
                &addr.city,
                &addr.state,
                &addr.postal_code,
                &addr.country,
                &addr.po_box,
            ]
            .iter()
            .any(|s| !s.trim().is_empty())
            {
                card.addresses.push(addr);
            }
        }
        "ORG" => {
            let c = split_components(&value);
            card.organization.company = c.first().cloned().unwrap_or_default();
            card.organization.department = c.get(1).cloned().unwrap_or_default();
        }
        "TITLE" => card.organization.job_title = unescape_text(&value),
        "ROLE" => {
            if card.organization.profession.is_empty() {
                card.organization.profession = unescape_text(&value);
            }
        }
        "URL" => {
            let v = unescape_text(value.trim()).trim().to_string();
            if !v.is_empty() {
                card.websites.push(LabeledValue {
                    label: label_from_types(prop, "email"),
                    value: v,
                });
            }
        }
        "BDAY" => card.personal.birthday = normalize_date(&value),
        "NOTE" => card.personal.notes = unescape_text(&value),
        "CATEGORIES" => {
            card.categories = split_unescaped(&value, ',')
                .into_iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
        }
        "UID" => card.uid = unescape_text(value.trim()),
        "PHOTO" => {
            let is_uri = prop
                .params
                .iter()
                .any(|(k, v)| k == "VALUE" && v.eq_ignore_ascii_case("uri"));
            let is_b64 = prop.params.iter().any(|(k, v)| {
                k == "ENCODING" && (v.eq_ignore_ascii_case("b") || v.eq_ignore_ascii_case("base64"))
            });
            if is_b64 && !is_uri {
                let mime = prop
                    .params
                    .iter()
                    .find(|(k, _)| k == "TYPE")
                    .map(|(_, v)| v.trim_matches('"').to_ascii_lowercase())
                    .map(|t| {
                        if t.contains('/') {
                            t
                        } else {
                            format!("image/{t}")
                        }
                    })
                    .unwrap_or_else(|| "image/jpeg".to_string());
                let data = value.split_whitespace().collect::<String>();
                if !data.is_empty() {
                    card.photo = format!("data:{mime};base64,{data}");
                }
            } else if value.trim().starts_with("data:") || photo_uri(value.trim()) {
                card.photo = value.trim().to_string();
            }
        }
        "X-SPOUSE" | "X-MS-SPOUSE" => card.personal.spouse = unescape_text(&value),
        "X-MANAGERSNAME" | "X-MS-MANAGER" => card.organization.manager_name = unescape_text(&value),
        "X-ASSISTANTNAME" | "X-MS-ASSISTANT" => {
            card.organization.assistant_name = unescape_text(&value)
        }
        "IMPP" => {
            let value = value.trim();
            if parse_uri(value).is_some() {
                card.im.push(LabeledValue {
                    label: "im".into(),
                    value: value.into(),
                });
            }
        }
        "X-MS-IMADDRESS" | "X-JABBER" | "X-SKYPE" => {
            let value = unescape_text(value.trim());
            let value = value.trim();
            if !value.is_empty() && !value.chars().any(char::is_control) {
                card.im.push(LabeledValue {
                    label: "im".into(),
                    value: value.into(),
                });
            }
        }
        _ => {}
    }
}

fn parse_uri(value: &str) -> Option<url::Url> {
    if value
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || c == '\\')
        || value.as_bytes().iter().enumerate().any(|(i, &byte)| {
            byte == b'%'
                && !value
                    .as_bytes()
                    .get(i + 1..i + 3)
                    .is_some_and(|digits| digits.iter().all(u8::is_ascii_hexdigit))
        })
    {
        return None;
    }
    url::Url::parse(value).ok()
}

fn photo_uri(value: &str) -> bool {
    let Some((_, authority)) = value.split_once("://") else {
        return false;
    };
    let authority = authority.split(['/', '?', '#']).next().unwrap_or_default();
    !authority.is_empty()
        && !authority.contains('@')
        && parse_uri(value)
            .is_some_and(|url| matches!(url.scheme(), "http" | "https") && url.has_host())
}

fn deduplicate_im(addresses: &mut Vec<LabeledValue>) {
    let xmpp_addresses: HashSet<_> = addresses
        .iter()
        .filter_map(|address| address.value.split_once(':'))
        .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("xmpp"))
        .map(|(_, bare)| bare.to_owned())
        .collect();
    let mut seen = HashSet::new();
    addresses.retain(|address| {
        (!xmpp_addresses.contains(&address.value) || parse_uri(&address.value).is_some())
            && seen.insert(address.value.clone())
    });
}

fn normalize_date(value: &str) -> String {
    // Accept 19850413, 1985-04-13, 1985-04-13T00:00:00Z … → YYYY-MM-DD.
    let v = value.trim();
    let digits: String = v.chars().filter(|c| c.is_ascii_digit()).collect();
    if digits.len() >= 8 {
        format!("{}-{}-{}", &digits[0..4], &digits[4..6], &digits[6..8])
    } else {
        v.to_string()
    }
}

// ─────────────────────── vCard serialization (3.0) ───────────────────────

fn escape_text(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('\n', "\\n")
        .replace('\r', "")
        .replace(',', "\\,")
        .replace(';', "\\;")
}

/// Fold a logical line to 75 octets per RFC-2426.
fn fold_line(line: &str) -> String {
    let bytes = line.as_bytes();
    if bytes.len() <= 75 {
        return line.to_string();
    }
    let mut out = String::new();
    let mut count = 0;
    for ch in line.chars() {
        let ch_len = ch.len_utf8();
        if count + ch_len > 75 {
            out.push_str("\r\n ");
            count = 1; // the leading space
        }
        out.push(ch);
        count += ch_len;
    }
    out
}

fn push_line(out: &mut String, line: String) {
    out.push_str(&fold_line(&line));
    out.push_str("\r\n");
}

fn tel_type(label: &str) -> &'static str {
    match label {
        "mobile" => "CELL",
        "home" => "HOME",
        "work" => "WORK",
        "main" => "MAIN",
        "homeFax" => "HOME,FAX",
        "workFax" => "WORK,FAX",
        "fax" => "FAX",
        "pager" => "PAGER",
        _ => "VOICE",
    }
}

fn simple_type(label: &str) -> &'static str {
    match label {
        "home" => "HOME",
        "work" => "WORK",
        _ => "OTHER",
    }
}

/// Serialize a single contact to a vCard 3.0 record (CRLF-terminated).
pub fn card_to_vcard(card: &ContactCard) -> String {
    encode_vcard(card, false)
}

fn encode_vcard(card: &ContactCard, file_export: bool) -> String {
    let mut out = String::new();
    push_line(&mut out, "BEGIN:VCARD".to_string());
    push_line(&mut out, "VERSION:3.0".to_string());

    // N: Last;First;Middle;Prefix;Suffix
    push_line(
        &mut out,
        format!(
            "N:{};{};{};{};{}",
            escape_text(&card.name.last),
            escape_text(&card.name.first),
            escape_text(&card.name.middle),
            escape_text(&card.name.prefix),
            escape_text(&card.name.suffix),
        ),
    );

    let fn_value = card.effective_display_name();
    push_line(&mut out, format!("FN:{}", escape_text(&fn_value)));

    if !card.name.nickname.trim().is_empty() {
        push_line(
            &mut out,
            format!("NICKNAME:{}", escape_text(&card.name.nickname)),
        );
    }

    if !card.organization.company.trim().is_empty()
        || !card.organization.department.trim().is_empty()
    {
        push_line(
            &mut out,
            format!(
                "ORG:{};{}",
                escape_text(&card.organization.company),
                escape_text(&card.organization.department)
            ),
        );
    }
    if !card.organization.job_title.trim().is_empty() {
        push_line(
            &mut out,
            format!("TITLE:{}", escape_text(&card.organization.job_title)),
        );
    }
    if !card.organization.profession.trim().is_empty() {
        push_line(
            &mut out,
            format!("ROLE:{}", escape_text(&card.organization.profession)),
        );
    }

    for email in &card.emails {
        if email.value.trim().is_empty() {
            continue;
        }
        push_line(
            &mut out,
            format!(
                "EMAIL;TYPE={},INTERNET:{}",
                simple_type(&email.label),
                escape_text(email.value.trim())
            ),
        );
    }

    for phone in &card.phones {
        if phone.value.trim().is_empty() {
            continue;
        }
        push_line(
            &mut out,
            format!(
                "TEL;TYPE={}:{}",
                tel_type(&phone.label),
                escape_text(phone.value.trim())
            ),
        );
    }

    for addr in &card.addresses {
        if [
            &addr.po_box,
            &addr.street,
            &addr.city,
            &addr.state,
            &addr.postal_code,
            &addr.country,
        ]
        .iter()
        .all(|s| s.trim().is_empty())
        {
            continue;
        }
        push_line(
            &mut out,
            format!(
                "ADR;TYPE={}:{};;{};{};{};{};{}",
                simple_type(&addr.label),
                escape_text(&addr.po_box),
                escape_text(&addr.street),
                escape_text(&addr.city),
                escape_text(&addr.state),
                escape_text(&addr.postal_code),
                escape_text(&addr.country),
            ),
        );
    }

    for site in &card.websites {
        if site.value.trim().is_empty() {
            continue;
        }
        push_line(&mut out, format!("URL:{}", escape_text(site.value.trim())));
    }

    for im in &card.im {
        let value = im.value.trim();
        if value.is_empty() || value.chars().any(char::is_control) {
            continue;
        }
        if parse_uri(value).is_some() {
            push_line(&mut out, format!("IMPP:{value}"));
        }
        push_line(&mut out, format!("X-MS-IMADDRESS:{}", escape_text(value)));
    }

    if !card.personal.birthday.trim().is_empty() {
        push_line(
            &mut out,
            format!("BDAY:{}", escape_text(card.personal.birthday.trim())),
        );
    }
    if !card.personal.spouse.trim().is_empty() {
        push_line(
            &mut out,
            format!("X-SPOUSE:{}", escape_text(card.personal.spouse.trim())),
        );
    }
    if !card.organization.manager_name.trim().is_empty() {
        push_line(
            &mut out,
            format!(
                "X-MANAGERSNAME:{}",
                escape_text(card.organization.manager_name.trim())
            ),
        );
    }
    if !card.organization.assistant_name.trim().is_empty() {
        push_line(
            &mut out,
            format!(
                "X-ASSISTANTNAME:{}",
                escape_text(card.organization.assistant_name.trim())
            ),
        );
    }
    if !card.personal.notes.trim().is_empty() {
        push_line(
            &mut out,
            format!("NOTE:{}", escape_text(&card.personal.notes)),
        );
    }
    if !card.categories.is_empty() {
        let cats = card
            .categories
            .iter()
            .map(|c| escape_text(c))
            .collect::<Vec<_>>()
            .join(",");
        push_line(&mut out, format!("CATEGORIES:{cats}"));
    }
    if file_export {
        let favorite = if card.is_favorite { "TRUE" } else { "FALSE" };
        push_line(&mut out, format!("X-FAVORITE:{favorite}"));
    }

    // Inline photo (data URL → PHOTO;ENCODING=b).
    if let Some((mime, b64)) = parse_data_url(&card.photo) {
        push_line(
            &mut out,
            format!(
                "PHOTO;ENCODING=b;TYPE={}:{}",
                mime.to_ascii_uppercase(),
                b64
            ),
        );
    } else if photo_uri(card.photo.trim()) {
        push_line(&mut out, format!("PHOTO;VALUE=URI:{}", card.photo.trim()));
    }

    let uid = if card.uid.trim().is_empty() {
        new_uid()
    } else {
        card.uid.trim().to_string()
    };
    push_line(&mut out, format!("UID:{}", escape_text(&uid)));

    push_line(&mut out, "END:VCARD".to_string());
    out
}

fn parse_data_url(photo: &str) -> Option<(String, String)> {
    let p = photo.trim();
    if !p.starts_with("data:") {
        return None;
    }
    let rest = &p[5..];
    let (meta, data) = rest.split_once(',')?;
    if !meta.to_ascii_lowercase().contains("base64") {
        return None;
    }
    let (kind, subtype) = meta.split(';').next()?.split_once('/')?;
    if !kind.eq_ignore_ascii_case("image")
        || subtype.is_empty()
        || !subtype
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
    {
        return None;
    }
    let cleaned: String = data.split_whitespace().collect();
    if cleaned.is_empty()
        || !cleaned
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
    {
        return None;
    }
    Some((subtype.to_owned(), cleaned))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn timeline_requires_authentication_and_returns_only_matching_local_rows() {
        use axum::{body::Body, http::Request};
        use tower::ServiceExt;

        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let state = Arc::new(
            AppState::initialize(Some(dir.path().to_owned()))
                .await
                .unwrap(),
        );
        let general = state.require_general_pool().await.unwrap();
        sqlx::query("INSERT INTO accounts (account_id) VALUES (1), (2)")
            .execute(&general)
            .await
            .unwrap();
        let pool = db::get_user_db_pool(&state, 1).await.unwrap();
        let other = db::get_user_db_pool(&state, 2).await.unwrap();
        sqlx::query(
            "INSERT INTO local_mail_cache
                (uid, folder, sender_address, recipient_to, bcc_value, subject, date_value,
                 date_ms, preview_snippet, seen, content_type)
             VALUES
                ('7', 'INBOX', 'ANN_1@example.test', NULL, NULL, 'Earlier', 'older date',
                 1000, NULL, 0, 'text/plain'),
                ('7', 'Sent', 'me@example.test', '\"Ann, A\" <ann_1@example.test>, bob@example.test',
                 NULL, 'Follow-up', 'newer date', 2000, 'See you there', 1, 'multipart/mixed; boundary=test'),
                ('8', 'INBOX', 'joann_1@example.test', 'ann_1@example.test.evil', NULL, 'Similar',
                 '', 3000, NULL, 0, NULL),
                ('9', 'INBOX', 'bob@example.test', NULL, 'ann_1@example.test', 'Bcc',
                 '', 4000, NULL, 0, NULL),
                ('10', 'Drafts', NULL, 'ann_1@example.test', NULL, 'Draft',
                 '', 5000, NULL, 0, NULL)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, folder, sender_address, subject)
             VALUES ('7', 'Sent', 'ann_1@example.test', 'Other account')",
        )
        .execute(&other)
        .await
        .unwrap();
        sqlx::query("INSERT INTO calendars (calendar_id, name) VALUES (2, 'Work')")
            .execute(&pool)
            .await
            .unwrap();
        for (id, attendees, description, deleted) in [
            (1, json!([{"email": "ANN_1@example.test"}]), "", false),
            (2, json!([]), "Write to ann_1@example.test.", false),
            (3, json!([]), "Try ann_1@example.test.evil", false),
            (4, json!([{"email": "ann_1@example.test"}]), "", true),
        ] {
            sqlx::query(
                "INSERT INTO events (event_id, calendar_id, title, start_ms, event_json, deleted)
                 VALUES (?, 2, 'Meeting', ?, ?, ?)",
            )
            .bind(id)
            .bind(id * 1000)
            .bind(
                json!({"attendees": attendees, "description": description,
                       "start": "2026-12-26", "end": "2026-12-27"})
                .to_string(),
            )
            .bind(deleted)
            .execute(&pool)
            .await
            .unwrap();
        }

        let mail = Arc::new(crate::mail_routes::MailAppState {
            _db: state.clone(),
            imap: Arc::new(crate::imap_session::ImapState::new()),
            sync_locks: Default::default(),
        });
        let app = crate::api_router(state.clone(), mail, "test-token".into());
        let request = |uri: &str, authorized| {
            let mut req = Request::builder().uri(uri);
            if authorized {
                req = req.header("Authorization", "Bearer test-token");
            }
            app.clone().oneshot(req.body(Body::empty()).unwrap())
        };
        let timeline = "/api/contacts/1/timeline?email=ann_1%40example.test";
        assert_eq!(
            request(timeline, false).await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
        let response = request(timeline, true).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let timeline_json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(timeline_json["email"], "ann_1@example.test");
        assert_eq!(timeline_json["mail_count"], 2);
        assert_eq!(timeline_json["event_count"], 2);
        assert_eq!(
            timeline_json["mails"][0],
            json!({
                "uid": "7", "mailbox": "Sent", "subject": "Follow-up", "date": "newer date",
                "preview_snippet": "See you there", "seen": true, "has_attachments": true
            })
        );
        assert_eq!(timeline_json["mails"][1]["mailbox"], "INBOX");
        assert_eq!(
            timeline_json["events"][0],
            json!({
                "id": 2, "calendar_id": 2, "title": "Meeting", "start": "2026-12-26", "end": "2026-12-27"
            })
        );
        assert_eq!(timeline_json["events"][1]["id"], 1);
        let response = request(&format!("{timeline}&limit=1"), true).await.unwrap();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let limited: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(limited["mails"].as_array().unwrap().len(), 1);
        assert_eq!(limited["events"].as_array().unwrap().len(), 1);
        for uri in [
            "/api/contacts/999/timeline?email=ann_1%40example.test",
            "/api/contacts/1/timeline?email=%27%20OR%201%3D1%20--",
        ] {
            assert_eq!(
                request(uri, true).await.unwrap().status(),
                StatusCode::BAD_REQUEST
            );
        }
        assert!(!state.databases_dir.join("999.db").exists());
    }

    #[tokio::test]
    async fn vcard_round_trip_preserves_favorite_photo_and_im_without_duplicates() {
        let dir = tempfile::tempdir().unwrap();
        tokio::fs::write(
            dir.path().join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .await
        .unwrap();
        let state = Arc::new(
            AppState::initialize(Some(dir.path().to_owned()))
                .await
                .unwrap(),
        );
        let import = |account, vcf: String| {
            import_contacts(
                State(state.clone()),
                Path(account),
                Json(ImportBody {
                    vcf,
                    merge: true,
                    address_book: None,
                }),
            )
        };
        let vcf = concat!(
            "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:favorite\r\nFN:İpek Şen\r\nX-FAVORITE:TrUe\r\n",
            "X-SPOUSE:Ayşe\r\nCATEGORIES:Research\\, West,Family\r\n",
            "PHOTO:https://example.test/pictures/a%2Fb.png?size=small\r\n",
            "X-JABBER:chat4@example.test\r\nIMPP:xmpp:chat4@example.test\r\n",
            "IMPP:sip:chat4@example.test\r\nIMPP:xmpp:chat4@example.test/desk%20A;a,b\r\n",
            "END:VCARD\r\n",
            "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:other\r\nFN:Other\r\nX-GUVERCIN-FAVORITE:1\r\n",
            "PHOTO;ENCODING=b;TYPE=PNG:iVBORw0KGgo=\r\nEND:VCARD\r\n",
        );
        assert_eq!(import(1, vcf.into()).await.unwrap().0.imported, 2);
        let pool = db::get_user_db_pool(&state, 1).await.unwrap();
        let records = || async {
            let rows = sqlx::query(&format!(
                "SELECT {SELECT_COLS} FROM contacts ORDER BY contact_id"
            ))
            .fetch_all(&pool)
            .await
            .unwrap();
            rows.iter().map(row_to_record).collect::<Vec<_>>()
        };
        let originals = records().await;
        assert!(originals.iter().all(|record| record.card.is_favorite));
        for marker in ["", "X-FAVORITE:invalid\r\n"] {
            let after = vcf.replace("X-FAVORITE:TrUe\r\n", marker);
            assert_eq!(import(1, after).await.unwrap().0.updated, 2);
            assert!(records().await[0].card.is_favorite);
        }
        assert_eq!(
            import(1, vcf.replace("X-GUVERCIN-FAVORITE:1", "X-FAVORITE:FALSE"))
                .await
                .unwrap()
                .0
                .updated,
            2
        );

        let response = export_contacts(
            State(state.clone()),
            Path(1),
            Query(ExportQuery {
                ids: None,
                address_book: None,
            }),
        )
        .await
        .unwrap();
        let exported = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        let exported = String::from_utf8(exported.to_vec()).unwrap();
        let unfolded = unfold_lines(&exported);
        for line in [
            "X-FAVORITE:TRUE",
            "X-FAVORITE:FALSE",
            "PHOTO;VALUE=URI:https://example.test/pictures/a%2Fb.png?size=small",
            "PHOTO;ENCODING=b;TYPE=PNG:iVBORw0KGgo=",
            "IMPP:xmpp:chat4@example.test/desk%20A;a,b",
        ] {
            assert!(unfolded.iter().any(|value| value == line), "{line}");
        }
        let written = import(2, exported.clone()).await.unwrap().0;
        assert_eq!((written.imported, written.updated), (2, 0));
        let replay = import(2, exported).await.unwrap().0;
        assert_eq!((replay.imported, replay.updated), (0, 2));
        assert!(!card_to_vcard(&originals[0].card).contains("X-FAVORITE"));
        let restored = db::get_user_db_pool(&state, 2).await.unwrap();
        let rows = sqlx::query(&format!("SELECT {SELECT_COLS} FROM contacts ORDER BY uid"))
            .fetch_all(&restored)
            .await
            .unwrap();
        let row = row_to_record(&rows[0]);
        assert_eq!(rows.len(), 2);
        assert!(row.card.is_favorite);
        assert!(rows[0].get::<bool, _>("is_favorite"));
        assert!(!row_to_record(&rows[1]).card.is_favorite);
        assert!(!rows[1].get::<bool, _>("is_favorite"));
        assert_eq!(row.card.personal.spouse, "Ayşe");
        assert_eq!(row.card.categories, ["Family", "Research, West"]);
        assert_eq!(row.card.photo, originals[0].card.photo);
        assert_eq!(row_to_record(&rows[1]).card.photo, originals[1].card.photo);
        let im: Vec<_> = row
            .card
            .im
            .iter()
            .map(|entry| entry.value.as_str())
            .collect();
        assert_eq!(
            im,
            [
                "xmpp:chat4@example.test",
                "sip:chat4@example.test",
                "xmpp:chat4@example.test/desk%20A;a,b",
            ]
        );
    }

    #[test]
    fn vcard_uri_validation_and_legacy_im_aliases() {
        for photo in [
            "file:///tmp/avatar.png",
            "https://user:secret@example.test/avatar.png",
            "https://@example.test/avatar.png",
            "https:///no-host",
            "https://example.test/has a space",
            "https://example.test/%Z",
        ] {
            let vcf = format!("BEGIN:VCARD\nFN:Photo\nPHOTO:{photo}\nEND:VCARD\n");
            let mut card = parse_vcards(&vcf).remove(0);
            assert!(card.photo.is_empty(), "{photo}");
            card.photo = photo.into();
            assert!(!card_to_vcard(&card).contains("PHOTO"));
        }
        for im in [
            "IMPP:xmpp:chat@example.test\nX-JABBER:chat@example.test\n",
            "X-JABBER:chat@example.test\nIMPP:xmpp:chat@example.test\n",
            "X-JABBER:chat@example.test\nX-MS-IMADDRESS:chat@example.test\n",
        ] {
            let vcf = format!("BEGIN:VCARD\nFN:IM\n{im}END:VCARD\n");
            let card = parse_vcards(&vcf).remove(0);
            assert_eq!(card.im.len(), 1);
            let expected = if im.contains("IMPP:") {
                "xmpp:chat@example.test"
            } else {
                "chat@example.test"
            };
            assert_eq!(card.im[0].value, expected);
        }
    }

    #[tokio::test]
    async fn carddav_receive_preserves_both_representations_of_local_favorite() {
        let pool = test_pool().await;
        let local = ContactCard {
            is_favorite: true,
            display_name: "Local".into(),
            ..Default::default()
        };
        let id = sync_write_contact(&pool, None, &local, "remote", None, 0)
            .await
            .unwrap();
        let incoming = ContactCard {
            display_name: "Remote edit".into(),
            ..Default::default()
        };
        assert!(
            receive_dav_contact(&pool, id, &incoming, "remote", Some("new"))
                .await
                .unwrap()
        );
        let favorite: bool =
            sqlx::query_scalar("SELECT is_favorite FROM contacts WHERE contact_id = ?")
                .bind(id)
                .fetch_one(&pool)
                .await
                .unwrap();
        let record = fetch_record(&pool, id).await.unwrap().unwrap();
        assert!(favorite && record.card.is_favorite);
        assert_eq!(record.card.display_name, "Remote edit");
    }
    use sqlx::sqlite::SqlitePoolOptions;

    async fn test_pool() -> SqlitePool {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        // Mirror the contacts schema created in db::init_user_db.
        sqlx::query(
            r#"
            CREATE TABLE contacts (
                contact_id    INTEGER PRIMARY KEY AUTOINCREMENT,
                name          TEXT,
                display_name  TEXT,
                mail_address  TEXT,
                phone_number_country_code TEXT,
                phone_number  INTEGER,
                fax_number    INTEGER,
                website       TEXT,
                last_contact_time DATETIME,
                avatar_data   BLOB,
                uid           TEXT,
                first_name    TEXT,
                last_name     TEXT,
                company       TEXT,
                job_title     TEXT,
                is_favorite   INTEGER NOT NULL DEFAULT 0,
                categories    TEXT,
                card_json     TEXT,
                created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
                remote_id     TEXT,
                etag          TEXT,
                dirty         INTEGER NOT NULL DEFAULT 0,
                deleted       INTEGER NOT NULL DEFAULT 0,
                remote_updated_ms INTEGER,
                local_updated_ms  INTEGER
            )
            "#,
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "CREATE TABLE contact_lists (list_id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "CREATE TABLE contact_list_members (list_id INTEGER NOT NULL, contact_id INTEGER NOT NULL, PRIMARY KEY (list_id, contact_id))",
        )
        .execute(&pool)
        .await
        .unwrap();
        pool
    }

    #[tokio::test]
    async fn crud_and_denormalized_columns() {
        let pool = test_pool().await;
        let mut card = ContactCard::default();
        card.name.first = "Ada".into();
        card.name.last = "Lovelace".into();
        card.emails.push(LabeledValue {
            label: "work".into(),
            value: "ada@math.test".into(),
        });
        card.is_favorite = true;

        let id = save_card(&pool, None, &card).await.unwrap();
        let rec = fetch_record(&pool, id).await.unwrap().unwrap();
        assert_eq!(rec.card.name.first, "Ada");
        assert_eq!(rec.card.emails[0].value, "ada@math.test");
        assert!(rec.card.is_favorite);

        // Denormalized columns are populated for cheap listing/search.
        let (dn, mail, fav): (String, String, i64) = sqlx::query_as(
            "SELECT display_name, mail_address, is_favorite FROM contacts WHERE contact_id = ?",
        )
        .bind(id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(dn, "Ada Lovelace");
        assert_eq!(mail, "ada@math.test");
        assert_eq!(fav, 1);

        // Update in place.
        card.organization.company = "Analytical Engines".into();
        save_card(&pool, Some(id), &card).await.unwrap();
        let rec = fetch_record(&pool, id).await.unwrap().unwrap();
        assert_eq!(rec.card.organization.company, "Analytical Engines");

        // Match existing by primary email (import merge path).
        let mut conn = pool.acquire().await.unwrap();
        let found = find_existing_id(&mut conn, &card).await.unwrap();
        assert_eq!(found, Some(id));
    }

    #[tokio::test]
    async fn merging_a_vcard_without_uid_preserves_the_existing_uid() {
        let dir = std::env::temp_dir().join(format!(
            "guvercin-contact-merge-{:016x}",
            rand::random::<u64>()
        ));
        tokio::fs::create_dir(&dir).await.unwrap();
        tokio::fs::write(
            dir.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .await
        .unwrap();
        let state = Arc::new(AppState::initialize(Some(dir.clone())).await.unwrap());
        let pool = db::get_user_db_pool(&state, 1).await.unwrap();
        let card = parse_vcards(concat!(
            "BEGIN:VCARD\r\nUID:remote-uid\r\nFN:Before\r\n",
            "EMAIL:mail@example.test\r\nEND:VCARD\r\n"
        ))
        .remove(0);
        let id = save_card(&pool, None, &card).await.unwrap();

        let Json(result) = import_contacts(
            State(state.clone()),
            Path(1),
            Json(ImportBody {
                vcf: "BEGIN:VCARD\r\nFN:After\r\nEMAIL:mail@example.test\r\nEND:VCARD\r\n".into(),
                merge: true,
                address_book: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(result.updated, 1);
        let updated = fetch_record(&pool, id).await.unwrap().unwrap();
        assert_eq!(updated.card.display_name, "After");
        assert_eq!(updated.card.uid, "remote-uid");
        drop((state, pool));
        tokio::fs::remove_dir_all(dir).await.unwrap();
    }

    #[tokio::test]
    async fn local_contact_update_rolls_back_when_membership_cannot_be_saved() {
        let pool = test_pool().await;
        let mut card = ContactCard {
            display_name: "Before".into(),
            categories: vec!["Original".into()],
            ..Default::default()
        };
        let id = save_card(&pool, None, &card).await.unwrap();
        sqlx::query(
            "CREATE TRIGGER reject_category BEFORE INSERT ON contact_list_members
                      BEGIN SELECT RAISE(ABORT, 'fixture'); END",
        )
        .execute(&pool)
        .await
        .unwrap();
        card.display_name = "After".into();
        card.categories = vec!["New".into()];
        assert!(save_card(&pool, Some(id), &card).await.is_err());
        let mut record = fetch_record(&pool, id).await.unwrap().unwrap();
        attach_categories(&pool, std::slice::from_mut(&mut record))
            .await
            .unwrap();
        assert_eq!(record.card.display_name, "Before");
        assert_eq!(record.card.categories, ["Original"]);
    }

    #[tokio::test]
    async fn carddav_pull_reconciles_vcard_categories() {
        let pool = test_pool().await;
        let mut card = ContactCard {
            address_book: Some("https://example.test/addressbook/".into()),
            categories: vec!["Remote".into()],
            ..Default::default()
        };
        let id = sync_write_contact(&pool, None, &card, "remote", None, 0)
            .await
            .unwrap();
        let mut record = fetch_record(&pool, id).await.unwrap().unwrap();
        attach_categories(&pool, std::slice::from_mut(&mut record))
            .await
            .unwrap();
        assert_eq!(record.card.categories, ["Remote"]);

        card.categories.clear();
        sync_write_contact(&pool, Some(id), &card, "remote", Some("new"), 0)
            .await
            .unwrap();
        let mut record = fetch_record(&pool, id).await.unwrap().unwrap();
        attach_categories(&pool, std::slice::from_mut(&mut record))
            .await
            .unwrap();
        assert!(record.card.categories.is_empty());
    }

    #[tokio::test]
    async fn import_export_roundtrip_through_db() {
        let pool = test_pool().await;
        let vcf = "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Grace Hopper\r\nN:Hopper;Grace;;;\r\nEMAIL;TYPE=WORK:grace@navy.test\r\nTEL;TYPE=CELL:+1555\r\nEND:VCARD\r\n";
        for card in parse_vcards(vcf) {
            save_card(&pool, None, &card).await.unwrap();
        }
        let rows = sqlx::query(&format!("SELECT {SELECT_COLS} FROM contacts"))
            .fetch_all(&pool)
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);
        let rec = row_to_record(&rows[0]);
        assert_eq!(rec.card.name.last, "Hopper");

        // Export the stored card back to vCard and re-parse it.
        let exported = card_to_vcard(&rec.card);
        let reparsed = parse_vcards(&exported);
        assert_eq!(reparsed[0].emails[0].value, "grace@navy.test");
        assert_eq!(reparsed[0].phones[0].label, "mobile");
    }

    #[tokio::test]
    async fn list_membership_reconcile_and_rename() {
        let pool = test_pool().await;
        let mut card = ContactCard::default();
        card.name.first = "Bob".into();
        card.categories = vec!["Friends".into(), "VIP".into(), "friends".into()]; // dup, diff case
        let id = save_card(&pool, None, &card).await.unwrap();

        // De-duplicated to two lists.
        let list_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM contact_lists")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(list_count, 2);
        let member_count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM contact_list_members WHERE contact_id = ?")
                .bind(id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(member_count, 2);

        // attach_categories reflects membership.
        let mut rec = fetch_record(&pool, id).await.unwrap().unwrap();
        attach_categories(&pool, std::slice::from_mut(&mut rec))
            .await
            .unwrap();
        assert_eq!(rec.card.categories.len(), 2);
        assert!(rec.card.categories.iter().any(|c| c == "VIP"));

        // Rename a list → read reflects the new name.
        let vip_id: i64 =
            sqlx::query_scalar("SELECT list_id FROM contact_lists WHERE name = 'VIP'")
                .fetch_one(&pool)
                .await
                .unwrap();
        sqlx::query("UPDATE contact_lists SET name = 'Very Important' WHERE list_id = ?")
            .bind(vip_id)
            .execute(&pool)
            .await
            .unwrap();
        let mut rec = fetch_record(&pool, id).await.unwrap().unwrap();
        attach_categories(&pool, std::slice::from_mut(&mut rec))
            .await
            .unwrap();
        assert!(rec.card.categories.iter().any(|c| c == "Very Important"));
        assert!(!rec.card.categories.iter().any(|c| c == "VIP"));

        // Removing all categories clears membership.
        card.categories.clear();
        save_card(&pool, Some(id), &card).await.unwrap();
        let member_count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM contact_list_members WHERE contact_id = ?")
                .bind(id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(member_count, 0);
    }

    #[test]
    fn vcard_property_groups_and_quoted_parameters_are_parsed_independently() {
        let card = parse_vcards(concat!(
            "BEGIN:VCARD\r\nVERSION:3.0\r\n",
            "item1.EMAIL;X-ABLABEL=\"a.b;c:d\";TYPE=WORK:ada@example.test\r\n",
            "END:VCARD\r\n"
        ))
        .remove(0);
        assert_eq!(card.emails[0].label, "work");
        assert_eq!(card.emails[0].value, "ada@example.test");
    }

    #[test]
    fn vcard_serialization_keeps_uid_and_photo_inside_their_fields() {
        let card = ContactCard {
            uid: "uid\r\nFN:another name".into(),
            display_name: "Original".into(),
            photo: "data:image/png\r\nFN:injected;base64,abcd".into(),
            ..Default::default()
        };
        let encoded = card_to_vcard(&card);
        assert!(!encoded.contains("PHOTO;"));
        let parsed = parse_vcards(&encoded).remove(0);
        assert_eq!(parsed.uid, "uid\nFN:another name");
        assert_eq!(parsed.display_name, "Original");
    }

    #[test]
    fn vcard_requires_a_complete_component() {
        assert!(parse_vcards("BEGIN:VCARD\nUID:x\nEND:VCARD-extra").is_empty());
        assert!(parse_vcards("BEGIN:VCARD\nBEGIN:VCARD\nUID:x\nEND:VCARD").is_empty());
    }

    #[test]
    fn parses_vcard_30() {
        let vcf = "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Jane Doe\r\nN:Doe;Jane;;;\r\nEMAIL;TYPE=WORK,INTERNET:jane@example.com\r\nTEL;TYPE=CELL:+15551234567\r\nORG:Acme;Sales\r\nTITLE:Manager\r\nEND:VCARD\r\n";
        let cards = parse_vcards(vcf);
        assert_eq!(cards.len(), 1);
        let c = &cards[0];
        assert_eq!(c.display_name, "Jane Doe");
        assert_eq!(c.name.first, "Jane");
        assert_eq!(c.name.last, "Doe");
        assert_eq!(c.emails.len(), 1);
        assert_eq!(c.emails[0].value, "jane@example.com");
        assert_eq!(c.emails[0].label, "work");
        assert_eq!(c.phones[0].label, "mobile");
        assert_eq!(c.organization.company, "Acme");
        assert_eq!(c.organization.department, "Sales");
        assert_eq!(c.organization.job_title, "Manager");
    }

    #[test]
    fn parses_outlook_21_quoted_printable() {
        // Outlook 2.1 export with a QUOTED-PRINTABLE UTF-8 name (Ş = C5 9E).
        let vcf = "BEGIN:VCARD\r\nVERSION:2.1\r\nN;ENCODING=QUOTED-PRINTABLE;CHARSET=UTF-8:=C5=9Een;Ali\r\nFN;ENCODING=QUOTED-PRINTABLE;CHARSET=UTF-8:Ali =C5=9Een\r\nTEL;WORK;VOICE:+902121234567\r\nEND:VCARD\r\n";
        let cards = parse_vcards(vcf);
        assert_eq!(cards.len(), 1);
        let c = &cards[0];
        assert_eq!(c.display_name, "Ali Şen");
        assert_eq!(c.name.last, "Şen");
        assert_eq!(c.name.first, "Ali");
        assert_eq!(c.phones[0].label, "work");
    }

    #[test]
    fn roundtrip_export_import() {
        let mut card = ContactCard::default();
        card.name.first = "John".into();
        card.name.last = "Smith".into();
        card.emails.push(LabeledValue {
            label: "home".into(),
            value: "john@home.test".into(),
        });
        card.phones.push(LabeledValue {
            label: "mobile".into(),
            value: "+1000".into(),
        });
        card.addresses.push(ContactAddress {
            label: "work".into(),
            street: "1 Main St".into(),
            city: "Town".into(),
            postal_code: "12345".into(),
            country: "USA".into(),
            ..Default::default()
        });
        let vcf = card_to_vcard(&card);
        let parsed = parse_vcards(&vcf);
        assert_eq!(parsed.len(), 1);
        let p = &parsed[0];
        assert_eq!(p.name.first, "John");
        assert_eq!(p.name.last, "Smith");
        assert_eq!(p.emails[0].value, "john@home.test");
        assert_eq!(p.emails[0].label, "home");
        assert_eq!(p.phones[0].label, "mobile");
        assert_eq!(p.addresses[0].city, "Town");
        assert_eq!(p.addresses[0].country, "USA");
    }

    #[test]
    fn escaped_values_and_im_addresses_survive_export_and_import() {
        let labeled = |label: &str, value: &str| LabeledValue {
            label: label.into(),
            value: value.into(),
        };
        let card = ContactCard {
            display_name: "Ayşe".into(),
            emails: vec![labeled("work", "\"Ayşe, Y\"@example.test")],
            phones: vec![labeled("work", "+90 212 555 0000;ext=12")],
            websites: vec![labeled("other", "https://example.test/a,b;c")],
            im: vec![labeled("im", "ayse@chat.example.test")],
            ..Default::default()
        };
        let vcf = card_to_vcard(&card);
        let p = &parse_vcards(&vcf)[0];
        assert_eq!(p.emails[0].value, "\"Ayşe, Y\"@example.test");
        assert_eq!(p.phones[0].value, "+90 212 555 0000;ext=12");
        assert_eq!(p.websites[0].value, "https://example.test/a,b;c");
        let im: Vec<_> = p.im.iter().map(|im| im.value.as_str()).collect();
        assert_eq!(im, ["ayse@chat.example.test"]);
    }

    #[tokio::test]
    async fn search_folds_turkish_case_and_treats_wildcards_literally() {
        let directory =
            std::env::temp_dir().join(format!("guvercin-search-{}", rand::random::<u64>()));
        std::fs::create_dir(&directory).unwrap();
        std::fs::write(
            directory.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let state = Arc::new(AppState::initialize(Some(directory.clone())).await.unwrap());
        let pool = db::get_user_db_pool(&state, 1).await.unwrap();
        for (name, email, photo) in [
            (
                "IŞIK İnce",
                "first@example.test",
                "data:image/png;base64,PHOTOONLY",
            ),
            ("Çağrı Öztürk", "Second_User@example.test", ""),
            ("100% Gül", "third@example.test", ""),
        ] {
            let mut card = ContactCard {
                display_name: name.into(),
                photo: photo.into(),
                ..Default::default()
            };
            card.emails.push(LabeledValue {
                label: "work".into(),
                value: email.into(),
            });
            save_card(&pool, None, &card).await.unwrap();
        }

        for (search, expected) in [
            ("ışık", 1),
            ("isik", 0),
            ("işik", 1),
            ("ince", 1),
            ("İNCE", 1),
            ("ınce", 1),
            ("ÇAĞRI", 1),
            ("öztürk", 1),
            ("GÜL", 1),
            ("%", 1),
            ("_", 1),
            ("d_u", 1),
            ("1_0", 0),
            ("SECOND_USER@", 1),
            ("example.test", 3),
            ("photoonly", 0),
            ("  ", 3),
        ] {
            let query = ListQuery {
                search: Some(search.into()),
                favorites: None,
                list: None,
                address_book: None,
                limit: None,
                offset: None,
            };
            let Json(found) = list_contacts(State(state.clone()), Path(1), Query(query))
                .await
                .unwrap();
            assert_eq!(found.len(), expected, "{search}");
        }
        for (limit, offset, expected) in [
            (Some(2), None, 2),
            (Some(2), Some(2), 1),
            (None, Some(9), 0),
        ] {
            let query = ListQuery {
                search: None,
                favorites: None,
                list: None,
                address_book: None,
                limit,
                offset,
            };
            let Json(page) = list_contacts(State(state.clone()), Path(1), Query(query))
                .await
                .unwrap();
            assert_eq!(page.len(), expected, "{limit:?} {offset:?}");
        }
        pool.close().await;
        std::fs::remove_dir_all(directory).unwrap();
    }
    #[tokio::test]
    async fn legacy_contact_search_folds_names_and_keeps_phone_and_favorite() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::raw_sql("CREATE TABLE contacts (contact_id INTEGER, name TEXT, display_name TEXT,
            mail_address TEXT, phone_number TEXT, website TEXT, is_favorite BOOLEAN, card_json TEXT,
            created_at TEXT, updated_at TEXT);
            INSERT INTO contacts VALUES (1, 'IŞIK', NULL, NULL, '+90 555 0100', NULL, 1, '{', NULL, NULL);")
            .execute(&pool).await.unwrap();
        let row = sqlx::query(&format!("SELECT {SELECT_COLS} FROM contacts"))
            .fetch_one(&pool)
            .await
            .unwrap();
        let record = row_to_record(&row);
        assert!(record.card.is_favorite);
        assert!(card_matches(&record.card, &fold_for_search("ışık")));
        assert!(card_matches(&record.card, "555 0100"));
    }
}
