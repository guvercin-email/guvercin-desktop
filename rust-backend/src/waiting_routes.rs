//! "Waiting For" tracker: sent messages the user expects a reply to, stored per
//! account in the user database. Listing resolves an item on its own once a
//! newer message in the local mail cache answers it (In-Reply-To/References).

use std::sync::Arc;

use axum::{
    extract::{Json, Path, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, patch},
    Router,
};
use chrono::{DateTime, Duration, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;

use crate::{
    db::{self, AppState},
    error::AppError,
    offline_routes::VISIBLE_CACHED_MAIL,
};

const DEFAULT_REMIND_DAYS: i64 = 3;
const MAX_TEXT_LEN: usize = 4096;

/// Message-ID, subject, To and date of a cached sent message.
type CachedSent = (Option<String>, Option<String>, Option<String>, Option<i64>);

pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route(
            "/api/waiting/{account_id}",
            get(list_waiting).post(create_waiting),
        )
        .route(
            "/api/waiting/{account_id}/{id}",
            patch(update_waiting).delete(delete_waiting),
        )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Waiting,
    Overdue,
    Resolved,
}

#[derive(Debug, Clone, sqlx::FromRow)]
struct Row {
    id: i64,
    mailbox: String,
    uid: String,
    message_id: Option<String>,
    subject: Option<String>,
    recipients: Option<String>,
    sent_at: Option<String>,
    remind_after: Option<String>,
    status: String,
    /// For a resolved item, when it was resolved. For a waiting item that was
    /// reopened, when it was reopened: replies older than that are ignored.
    resolved_at: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct WaitingItem {
    id: i64,
    mailbox: String,
    uid: String,
    message_id: String,
    subject: String,
    recipients: String,
    sent_at: Option<String>,
    remind_after: Option<String>,
    status: Status,
    resolved_at: Option<String>,
    days_waiting: i64,
}

#[derive(Debug, Serialize)]
pub struct WaitingList {
    items: Vec<WaitingItem>,
}

#[derive(Debug, Default, Deserialize)]
pub struct ListQuery {
    #[serde(default)]
    status: Option<Status>,
}

#[derive(Debug, Default, Deserialize)]
pub struct CreateWaiting {
    mailbox: String,
    uid: String,
    #[serde(default)]
    message_id: Option<String>,
    #[serde(default)]
    subject: Option<String>,
    #[serde(default)]
    recipients: Option<String>,
    #[serde(default)]
    sent_at: Option<String>,
    #[serde(default)]
    remind_after: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
pub struct UpdateWaiting {
    /// New reminder time (ISO 8601).
    #[serde(default)]
    remind_after: Option<String>,
    /// Push the reminder this many days past now.
    #[serde(default)]
    snooze_days: Option<i64>,
    /// `waiting` reopens a resolved item, `resolved` closes it.
    #[serde(default)]
    status: Option<Status>,
}

fn iso(at: DateTime<Utc>) -> String {
    at.to_rfc3339_opts(SecondsFormat::AutoSi, true)
}

fn parse_time(value: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(value.trim())
        .ok()
        .map(|at| at.with_timezone(&Utc))
}

fn require_time(value: &str, field: &str) -> Result<DateTime<Utc>, AppError> {
    parse_time(value)
        .ok_or_else(|| AppError::BadRequest(format!("{field} must be an ISO 8601 timestamp.")))
}

fn clean(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().chars().take(MAX_TEXT_LEN).collect::<String>())
        .filter(|value| !value.is_empty())
}

/// The bare Message-ID, without angle brackets or whitespace.
fn bare_message_id(value: &str) -> &str {
    value
        .trim()
        .trim_start_matches('<')
        .trim_end_matches('>')
        .trim()
}

async fn ensure_table(pool: &SqlitePool) -> Result<(), AppError> {
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS waiting_for (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            mailbox TEXT NOT NULL,
            uid TEXT NOT NULL,
            message_id TEXT,
            subject TEXT,
            recipients TEXT,
            sent_at TEXT,
            remind_after TEXT,
            status TEXT NOT NULL DEFAULT 'waiting',
            resolved_at TEXT,
            UNIQUE(mailbox, uid)
        )",
    )
    .execute(pool)
    .await?;
    Ok(())
}

async fn open(state: &AppState, account_id: i64) -> Result<SqlitePool, AppError> {
    let pool = db::get_existing_user_db_pool(state, account_id).await?;
    ensure_table(&pool).await?;
    Ok(pool)
}

fn to_item(row: Row, now: DateTime<Utc>) -> WaitingItem {
    let resolved = row.status == "resolved";
    let overdue = !resolved
        && row
            .remind_after
            .as_deref()
            .and_then(parse_time)
            .is_some_and(|remind| remind <= now);
    let status = match (resolved, overdue) {
        (true, _) => Status::Resolved,
        (false, true) => Status::Overdue,
        (false, false) => Status::Waiting,
    };
    let end = if resolved {
        row.resolved_at
            .as_deref()
            .and_then(parse_time)
            .unwrap_or(now)
    } else {
        now
    };
    let days_waiting = row
        .sent_at
        .as_deref()
        .and_then(parse_time)
        .map(|sent| (end - sent).num_days().max(0))
        .unwrap_or(0);
    WaitingItem {
        id: row.id,
        mailbox: row.mailbox,
        uid: row.uid,
        message_id: row.message_id.unwrap_or_default(),
        subject: row.subject.unwrap_or_default(),
        recipients: row.recipients.unwrap_or_default(),
        sent_at: row.sent_at,
        remind_after: row.remind_after,
        status,
        resolved_at: if resolved { row.resolved_at } else { None },
        days_waiting,
    }
}

async fn fetch_row<'e>(
    executor: impl sqlx::SqliteExecutor<'e>,
    id: i64,
) -> Result<Option<Row>, AppError> {
    Ok(sqlx::query_as::<_, Row>(
        "SELECT id, mailbox, uid, message_id, subject, recipients, sent_at, remind_after,
                status, resolved_at
         FROM waiting_for WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(executor)
    .await?)
}

/// Marks waiting items resolved when the cache holds a reply to them: a message
/// outside the sent item's own mailbox whose In-Reply-To or References names
/// its Message-ID, dated after it was sent (or reopened).
async fn auto_resolve(pool: &SqlitePool, now: DateTime<Utc>) -> Result<(), AppError> {
    let cache_exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'local_mail_cache')",
    )
    .fetch_one(pool)
    .await?;
    if !cache_exists {
        return Ok(());
    }
    let pending = sqlx::query_as::<_, Row>(
        "SELECT id, mailbox, uid, message_id, subject, recipients, sent_at, remind_after,
                status, resolved_at
         FROM waiting_for
         WHERE status = 'waiting' AND message_id IS NOT NULL AND TRIM(message_id) <> ''",
    )
    .fetch_all(pool)
    .await?;

    for row in pending {
        let bare = bare_message_id(row.message_id.as_deref().unwrap_or_default());
        if bare.is_empty() {
            continue;
        }
        let bare = bare.to_ascii_lowercase();
        let bracketed = format!("<{bare}>");
        let after_ms = [row.sent_at.as_deref(), row.resolved_at.as_deref()]
            .into_iter()
            .flatten()
            .filter_map(parse_time)
            .map(|at| at.timestamp_millis())
            .max()
            .unwrap_or(0);
        let replied: bool = sqlx::query_scalar(&format!(
            "SELECT EXISTS(
                SELECT 1 FROM local_mail_cache
                WHERE folder <> ?1
                  AND (instr(LOWER(COALESCE(in_reply_to, '')), ?2) > 0
                       OR instr(LOWER(COALESCE(references_value, '')), ?2) > 0
                       OR LOWER(TRIM(COALESCE(in_reply_to, ''))) = ?3
                       OR LOWER(TRIM(COALESCE(references_value, ''))) = ?3)
                  AND LOWER(TRIM(COALESCE(message_id, ''), '<> ')) <> ?3
                  AND date_ms > ?4
                  AND {VISIBLE_CACHED_MAIL}
            )"
        ))
        .bind(&row.mailbox)
        .bind(&bracketed)
        .bind(bare)
        .bind(after_ms)
        .fetch_one(pool)
        .await?;
        if replied {
            sqlx::query(
                "UPDATE waiting_for SET status = 'resolved', resolved_at = ?
                 WHERE id = ? AND status = 'waiting' AND sent_at IS ?
                   AND message_id IS ? AND resolved_at IS ?",
            )
            .bind(iso(now))
            .bind(row.id)
            .bind(row.sent_at)
            .bind(row.message_id)
            .bind(row.resolved_at)
            .execute(pool)
            .await?;
        }
    }
    Ok(())
}

pub async fn list_waiting(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Query(query): Query<ListQuery>,
) -> Result<Json<WaitingList>, AppError> {
    let pool = open(&state, account_id).await?;
    let now = Utc::now();
    auto_resolve(&pool, now).await?;
    let rows = sqlx::query_as::<_, Row>(
        "SELECT id, mailbox, uid, message_id, subject, recipients, sent_at, remind_after,
                status, resolved_at
         FROM waiting_for ORDER BY julianday(COALESCE(remind_after, sent_at)), id",
    )
    .fetch_all(&pool)
    .await?;
    let items = rows
        .into_iter()
        .map(|row| to_item(row, now))
        .filter(|item| query.status.is_none_or(|wanted| wanted == item.status))
        .collect();
    Ok(Json(WaitingList { items }))
}

/// Starts tracking a sent message, or refreshes and reopens the one already
/// tracked for that mailbox/uid. Missing details are filled from the cache.
pub async fn create_waiting(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Json(body): Json<CreateWaiting>,
) -> Result<Response, AppError> {
    let mailbox = body.mailbox.trim().to_string();
    let uid = body.uid.trim().to_string();
    if mailbox.is_empty() || uid.is_empty() {
        return Err(AppError::BadRequest(
            "A waiting item needs a mailbox and uid.".into(),
        ));
    }
    let now = Utc::now();
    let remind_after = match body.remind_after.as_deref().map(str::trim) {
        Some(value) if !value.is_empty() => require_time(value, "remind_after")?,
        _ => now + Duration::days(DEFAULT_REMIND_DAYS),
    };
    let mut sent_at = match body.sent_at.as_deref().map(str::trim) {
        Some(value) if !value.is_empty() => Some(require_time(value, "sent_at")?),
        _ => None,
    };
    let mut message_id = clean(body.message_id);
    let mut subject = clean(body.subject);
    let mut recipients = clean(body.recipients);

    let pool = open(&state, account_id).await?;
    if message_id.is_none() || subject.is_none() || recipients.is_none() || sent_at.is_none() {
        let cached: Option<CachedSent> = sqlx::query_as(&format!(
            "SELECT message_id, subject, recipient_to, date_ms
             FROM local_mail_cache WHERE folder = ? AND uid = ? AND {VISIBLE_CACHED_MAIL}",
        ))
        .bind(&mailbox)
        .bind(&uid)
        .fetch_optional(&pool)
        .await?;
        if let Some((cached_id, cached_subject, cached_to, cached_ms)) = cached {
            message_id = message_id.or(clean(cached_id));
            subject = subject.or(clean(cached_subject));
            recipients = recipients.or(clean(cached_to));
            sent_at = sent_at.or(cached_ms
                .filter(|ms| *ms > 0)
                .and_then(DateTime::<Utc>::from_timestamp_millis));
        }
    }
    let sent_at = sent_at.unwrap_or(now);

    let row = sqlx::query_as::<_, Row>(
        "INSERT INTO waiting_for
            (mailbox, uid, message_id, subject, recipients, sent_at, remind_after, status, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting', NULL)
         ON CONFLICT(mailbox, uid) DO UPDATE SET
            message_id = COALESCE(excluded.message_id, waiting_for.message_id),
            subject = COALESCE(excluded.subject, waiting_for.subject),
            recipients = COALESCE(excluded.recipients, waiting_for.recipients),
            sent_at = excluded.sent_at,
            remind_after = excluded.remind_after,
            resolved_at = CASE
                WHEN waiting_for.status = 'resolved' THEN ?
                ELSE waiting_for.resolved_at
            END,
            status = 'waiting'
         RETURNING id, mailbox, uid, message_id, subject, recipients, sent_at,
                   remind_after, status, resolved_at",
    )
    .bind(&mailbox)
    .bind(&uid)
    .bind(&message_id)
    .bind(&subject)
    .bind(&recipients)
    .bind(iso(sent_at))
    .bind(iso(remind_after))
    .bind(iso(now))
    .fetch_one(&pool)
    .await?;
    Ok((StatusCode::CREATED, Json(to_item(row, now))).into_response())
}

/// Snoozes (new `remind_after` or `snooze_days`), resolves or reopens an item.
pub async fn update_waiting(
    State(state): State<Arc<AppState>>,
    Path((account_id, id)): Path<(i64, i64)>,
    Json(body): Json<UpdateWaiting>,
) -> Result<Response, AppError> {
    if body.remind_after.is_none() && body.snooze_days.is_none() && body.status.is_none() {
        return Err(AppError::BadRequest(
            "Nothing to update: give remind_after, snooze_days or status.".into(),
        ));
    }
    let now = Utc::now();
    let remind_after = match (body.remind_after.as_deref(), body.snooze_days) {
        (Some(value), _) => Some(require_time(value, "remind_after")?),
        (None, Some(days)) if (1..=365).contains(&days) => Some(now + Duration::days(days)),
        (None, Some(_)) => {
            return Err(AppError::BadRequest(
                "snooze_days must be between 1 and 365.".into(),
            ))
        }
        (None, None) => None,
    };

    let pool = open(&state, account_id).await?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let Some(existing) = fetch_row(&mut *tx, id).await? else {
        return Ok(StatusCode::NOT_FOUND.into_response());
    };

    if let Some(remind_after) = remind_after {
        sqlx::query("UPDATE waiting_for SET remind_after = ? WHERE id = ?")
            .bind(iso(remind_after))
            .bind(id)
            .execute(&mut *tx)
            .await?;
    }
    match body.status {
        Some(Status::Resolved) if existing.status != "resolved" => {
            sqlx::query("UPDATE waiting_for SET status = 'resolved', resolved_at = ? WHERE id = ?")
                .bind(iso(now))
                .bind(id)
                .execute(&mut *tx)
                .await?;
        }
        Some(Status::Waiting | Status::Overdue) if existing.status == "resolved" => {
            // Remember when it was reopened so the reply that resolved it
            // does not resolve it again on the next listing.
            sqlx::query("UPDATE waiting_for SET status = 'waiting', resolved_at = ? WHERE id = ?")
                .bind(iso(now))
                .bind(id)
                .execute(&mut *tx)
                .await?;
        }
        _ => {}
    }
    let row = fetch_row(&mut *tx, id)
        .await?
        .ok_or_else(|| AppError::BadRequest("Waiting item disappeared.".into()))?;
    tx.commit().await?;
    Ok(Json(to_item(row, now)).into_response())
}

pub async fn delete_waiting(
    State(state): State<Arc<AppState>>,
    Path((account_id, id)): Path<(i64, i64)>,
) -> Result<StatusCode, AppError> {
    let pool = open(&state, account_id).await?;
    let removed = sqlx::query("DELETE FROM waiting_for WHERE id = ?")
        .bind(id)
        .execute(&pool)
        .await?
        .rows_affected();
    Ok(if removed == 0 {
        StatusCode::NOT_FOUND
    } else {
        StatusCode::NO_CONTENT
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::{to_bytes, Body};

    #[tokio::test]
    async fn reopening_does_not_match_an_earlier_reply_in_the_same_second() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        db::init_user_db(&pool).await.unwrap();
        ensure_table(&pool).await.unwrap();
        let time = |value| parse_time(value).unwrap();
        let reopen = time("2026-12-01T12:00:00.900Z");
        let first_reply = time("2026-12-01T12:00:00.100Z");
        sqlx::query(
            "INSERT INTO waiting_for (mailbox, uid, message_id, sent_at, resolved_at)
             VALUES ('Sent', '1', '<sent@example.test>', '2026-11-30T12:00:00Z', ?)",
        )
        .bind(iso(reopen))
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, folder, in_reply_to, date_ms)
             VALUES ('2', 'INBOX', '<sent@example.test>', ?)",
        )
        .bind(first_reply.timestamp_millis())
        .execute(&pool)
        .await
        .unwrap();
        auto_resolve(&pool, reopen).await.unwrap();
        assert_eq!(
            fetch_row(&pool, 1).await.unwrap().unwrap().status,
            "waiting"
        );
    }

    async fn state(tag: &str) -> Arc<AppState> {
        let directory = std::env::temp_dir().join(format!(
            "guv-waiting-{tag}-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or_default()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        // Plaintext mode keeps the test away from the OS keychain.
        std::fs::write(
            directory.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let state = Arc::new(AppState::initialize(Some(directory)).await.unwrap());
        let general = state.require_general_pool().await.unwrap();
        sqlx::query("INSERT INTO accounts (account_id) VALUES (1)")
            .execute(&general)
            .await
            .unwrap();
        state
    }

    async fn json<T: serde::de::DeserializeOwned>(response: Response) -> T {
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    async fn create(state: &Arc<AppState>, body: CreateWaiting) -> serde_json::Value {
        let response = create_waiting(State(state.clone()), Path(1), Json(body))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        json(response).await
    }

    async fn list(state: &Arc<AppState>, status: Option<Status>) -> Vec<WaitingItem> {
        list_waiting(State(state.clone()), Path(1), Query(ListQuery { status }))
            .await
            .unwrap()
            .0
            .items
    }

    async fn update(state: &Arc<AppState>, id: i64, body: UpdateWaiting) -> Response {
        update_waiting(State(state.clone()), Path((1, id)), Json(body))
            .await
            .unwrap()
    }

    async fn cache_message(
        state: &Arc<AppState>,
        uid: &str,
        folder: &str,
        message_id: &str,
        in_reply_to: &str,
        references: &str,
        date_ms: i64,
    ) {
        let pool = db::get_user_db_pool(state, 1).await.unwrap();
        sqlx::query(
            "INSERT INTO local_mail_cache
                (uid, folder, message_id, in_reply_to, references_value, subject, recipient_to, date_ms)
             VALUES (?, ?, ?, ?, ?, 'Re: Quote', 'me@example.com', ?)",
        )
        .bind(uid)
        .bind(folder)
        .bind(message_id)
        .bind(in_reply_to)
        .bind(references)
        .bind(date_ms)
        .execute(&pool)
        .await
        .unwrap();
    }

    fn item(
        uid: &str,
        message_id: &str,
        sent_at: &str,
        remind_after: Option<&str>,
    ) -> CreateWaiting {
        CreateWaiting {
            mailbox: "Sent".into(),
            uid: uid.into(),
            message_id: Some(message_id.into()),
            subject: Some(format!("Subject {uid}")),
            recipients: Some("bob@example.com".into()),
            sent_at: Some(sent_at.into()),
            remind_after: remind_after.map(Into::into),
        }
    }

    #[tokio::test]
    async fn creates_lists_and_classifies_overdue() {
        let state = state("classify").await;
        let sent = iso(Utc::now() - Duration::days(5));
        let past = iso(Utc::now() - Duration::hours(1));
        let future = iso(Utc::now() + Duration::days(2));

        let created = create(&state, item("1", "<a@x>", &sent, Some(&past))).await;
        assert_eq!(created["status"], "overdue");
        assert_eq!(created["days_waiting"], 5);
        create(&state, item("2", "<b@x>", &sent, Some(&future))).await;

        // Default reminder is three days out.
        let defaulted = create(
            &state,
            CreateWaiting {
                mailbox: "Sent".into(),
                uid: "3".into(),
                ..Default::default()
            },
        )
        .await;
        assert_eq!(defaulted["status"], "waiting");
        let remind = parse_time(defaulted["remind_after"].as_str().unwrap()).unwrap();
        let ahead = remind - Utc::now();
        assert!(ahead > Duration::days(3) - Duration::minutes(5) && ahead <= Duration::days(3));

        let all = list(&state, None).await;
        assert_eq!(all.len(), 3);
        let overdue = list(&state, Some(Status::Overdue)).await;
        assert_eq!(overdue.len(), 1);
        assert_eq!(overdue[0].uid, "1");
        assert_eq!(list(&state, Some(Status::Waiting)).await.len(), 2);
        assert!(list(&state, Some(Status::Resolved)).await.is_empty());

        // Re-marking the same sent message updates it instead of duplicating.
        let again = create(&state, item("1", "<a@x>", &sent, Some(&future))).await;
        assert_eq!(again["id"], created["id"]);
        assert_eq!(again["status"], "waiting");
        assert_eq!(list(&state, None).await.len(), 3);

        // Bad input is rejected.
        let bad = create_waiting(
            State(state.clone()),
            Path(1),
            Json(CreateWaiting {
                mailbox: "Sent".into(),
                uid: "9".into(),
                remind_after: Some("tomorrow".into()),
                ..Default::default()
            }),
        )
        .await;
        assert!(matches!(bad, Err(AppError::BadRequest(_))));
        let missing = create_waiting(
            State(state.clone()),
            Path(1),
            Json(CreateWaiting::default()),
        )
        .await;
        assert!(matches!(missing, Err(AppError::BadRequest(_))));
    }

    #[tokio::test]
    async fn fills_details_from_the_cached_sent_message() {
        let state = state("fill").await;
        let sent_ms = (Utc::now() - Duration::days(2)).timestamp_millis();
        cache_message(&state, "77", "Sent", "<sent@x>", "", "", sent_ms).await;
        let created = create(
            &state,
            CreateWaiting {
                mailbox: "Sent".into(),
                uid: "77".into(),
                ..Default::default()
            },
        )
        .await;
        assert_eq!(created["message_id"], "<sent@x>");
        assert_eq!(created["recipients"], "me@example.com");
        assert_eq!(created["days_waiting"], 2);
    }

    #[tokio::test]
    async fn a_reply_in_the_cache_resolves_the_item() {
        let state = state("reply").await;
        let sent = Utc::now() - Duration::days(4);
        create(&state, item("1", "<ask@x>", &iso(sent), None)).await;
        create(&state, item("2", "<other@x>", &iso(sent), None)).await;
        create(&state, item("3", "refs@x", &iso(sent), None)).await;

        // Our own follow-up in Sent and an old unrelated reply do not count.
        let after = (sent + Duration::hours(1)).timestamp_millis();
        cache_message(
            &state,
            "10",
            "Sent",
            "<nudge@x>",
            "<ask@x>",
            "<ask@x>",
            after,
        )
        .await;
        cache_message(&state, "11", "INBOX", "<old@x>", "<ask@x>", "", 1_000).await;
        assert!(list(&state, Some(Status::Resolved)).await.is_empty());

        // A reply with no date cannot establish that it arrived after sending.
        cache_message(&state, "15", "Archive", "<undated@x>", "<other@x>", "", 0).await;
        assert!(list(&state, Some(Status::Resolved)).await.is_empty());

        // A newer incoming reply via In-Reply-To resolves item 1 only.
        cache_message(&state, "12", "INBOX", "<re@x>", "<ASK@X>", "", after).await;
        // A reply naming item 3 only in References resolves it too.
        cache_message(
            &state,
            "13",
            "INBOX",
            "<re2@x>",
            "<zz@x>",
            "<zz@x> <refs@x>",
            after,
        )
        .await;

        let resolved = list(&state, Some(Status::Resolved)).await;
        let uids: Vec<_> = resolved.iter().map(|item| item.uid.as_str()).collect();
        assert_eq!(uids, ["1", "3"]);
        assert!(resolved.iter().all(|item| item.resolved_at.is_some()));
        assert_eq!(resolved[0].days_waiting, 4);
        let waiting = list(&state, Some(Status::Waiting)).await;
        assert_eq!(waiting.len(), 1);
        assert_eq!(waiting[0].uid, "2");

        // Reopening ignores the reply that already resolved it...
        let id = resolved[0].id;
        let reopened: serde_json::Value = json(
            update(
                &state,
                id,
                UpdateWaiting {
                    status: Some(Status::Waiting),
                    ..Default::default()
                },
            )
            .await,
        )
        .await;
        assert_eq!(reopened["status"], "waiting");
        assert!(reopened["resolved_at"].is_null());
        assert!(list(&state, None)
            .await
            .iter()
            .any(|item| item.id == id && item.status == Status::Waiting));

        // ...but a later one resolves it again.
        let later = (Utc::now() + Duration::minutes(1)).timestamp_millis();
        cache_message(&state, "14", "INBOX", "<re3@x>", "<ask@x>", "", later).await;
        assert!(list(&state, Some(Status::Resolved))
            .await
            .iter()
            .any(|item| item.id == id));
    }

    #[tokio::test]
    async fn recreating_a_resolved_item_ignores_the_existing_reply() {
        let state = state("recreate-resolved").await;
        let sent = Utc::now() - Duration::days(4);
        let created = create(&state, item("1", "<ask@x>", &iso(sent), None)).await;
        cache_message(
            &state,
            "2",
            "INBOX",
            "<reply@x>",
            "<ask@x>",
            "",
            (sent + Duration::days(1)).timestamp_millis(),
        )
        .await;
        assert_eq!(list(&state, Some(Status::Resolved)).await.len(), 1);

        let reopened = create(&state, item("1", "<ask@x>", &iso(sent), None)).await;
        assert_eq!(created["id"], reopened["id"]);
        assert_eq!(list(&state, Some(Status::Waiting)).await.len(), 1);
    }

    #[tokio::test]
    async fn snooze_resolve_and_delete() {
        let state = state("patch").await;
        let sent = iso(Utc::now() - Duration::days(6));
        let past = iso(Utc::now() - Duration::days(1));
        let created = create(&state, item("1", "<s@x>", &sent, Some(&past))).await;
        let id = created["id"].as_i64().unwrap();
        assert_eq!(created["status"], "overdue");

        // Snooze by days.
        let snoozed: serde_json::Value = json(
            update(
                &state,
                id,
                UpdateWaiting {
                    snooze_days: Some(2),
                    ..Default::default()
                },
            )
            .await,
        )
        .await;
        assert_eq!(snoozed["status"], "waiting");
        let remind = parse_time(snoozed["remind_after"].as_str().unwrap()).unwrap();
        assert!(remind > Utc::now() + Duration::days(2) - Duration::minutes(5));

        // Snooze to an explicit time.
        let at = "2031-01-02T03:04:05Z";
        let explicit: serde_json::Value = json(
            update(
                &state,
                id,
                UpdateWaiting {
                    remind_after: Some(at.into()),
                    ..Default::default()
                },
            )
            .await,
        )
        .await;
        assert_eq!(explicit["remind_after"], at);

        // Invalid updates.
        let empty = update_waiting(
            State(state.clone()),
            Path((1, id)),
            Json(UpdateWaiting::default()),
        )
        .await;
        assert!(matches!(empty, Err(AppError::BadRequest(_))));
        let silly = update_waiting(
            State(state.clone()),
            Path((1, id)),
            Json(UpdateWaiting {
                snooze_days: Some(0),
                ..Default::default()
            }),
        )
        .await;
        assert!(matches!(silly, Err(AppError::BadRequest(_))));
        let missing = update(
            &state,
            id + 100,
            UpdateWaiting {
                snooze_days: Some(1),
                ..Default::default()
            },
        )
        .await;
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);

        // Manual resolve.
        let resolved: serde_json::Value = json(
            update(
                &state,
                id,
                UpdateWaiting {
                    status: Some(Status::Resolved),
                    ..Default::default()
                },
            )
            .await,
        )
        .await;
        assert_eq!(resolved["status"], "resolved");
        assert!(resolved["resolved_at"].is_string());
        assert_eq!(list(&state, Some(Status::Resolved)).await.len(), 1);

        // Delete.
        let gone = delete_waiting(State(state.clone()), Path((1, id)))
            .await
            .unwrap();
        assert_eq!(gone, StatusCode::NO_CONTENT);
        assert!(list(&state, None).await.is_empty());
        let again = delete_waiting(State(state.clone()), Path((1, id)))
            .await
            .unwrap();
        assert_eq!(again, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn routes_serve_requests() {
        use tower::ServiceExt;
        let state = state("http").await;
        let app = routes().with_state(state);
        let response = app
            .clone()
            .oneshot(
                axum::http::Request::post("/api/waiting/1")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"mailbox":"Sent","uid":"5"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        let created: serde_json::Value = json(response).await;
        let id = created["id"].as_i64().unwrap();

        let response = app
            .clone()
            .oneshot(
                axum::http::Request::patch(format!("/api/waiting/1/{id}"))
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"status":"resolved"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);

        let response = app
            .clone()
            .oneshot(
                axum::http::Request::get("/api/waiting/1?status=resolved")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let listed: serde_json::Value = json(response).await;
        assert_eq!(listed["items"].as_array().unwrap().len(), 1);

        let response = app
            .oneshot(
                axum::http::Request::delete(format!("/api/waiting/1/{id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
    }
}
