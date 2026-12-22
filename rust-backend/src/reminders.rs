//! Reminder engine and background sync health summary.
//!
//! Event reminders (minutes-before offsets on each [`EventCard`]) and task due
//! dates are turned into concrete, stably keyed reminders. Once the frontend has
//! shown one it acknowledges the key, and the key is written to the persistent
//! `fired_reminders` table, so an app restart never fires the same reminder twice.
//!
//! Keys encode everything that makes a reminder distinct:
//! - `event:{event_id}@{occurrence_start_ms}:{minutes_before}`
//! - `event:{event_id}@{original_start_ms}@{new_start_ms}:{minutes_before}` (moved occurrence)
//! - `task:{task_id}@{due_ms}`
//!
//! Moving an event occurrence or changing a task's due date therefore yields a
//! new key, and the reminder fires again for the new time, as it should.
//!
//! Times follow the calendar convention: naive wall-clock epoch millis (the local
//! ISO time parsed as if UTC). Clients should pass their own wall clock as
//! `now_ms`; without it the server's local wall clock is used.

use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use sqlx::{Row, SqlitePool};

use super::{list_events, EventInstance, RangeQuery};
use crate::{db, db::AppState, error::AppError};

const MINUTE_MS: i64 = 60_000;
const DAY_MS: i64 = 86_400_000;
/// Default look-ahead for `reminders/due`.
const DEFAULT_WINDOW_MINUTES: i64 = 15;
/// Upper bound for the look-ahead a client may ask for (one day).
const MAX_WINDOW_MINUTES: i64 = 24 * 60;
/// Longest minutes-before offset honoured for an event reminder (four weeks).
const MAX_REMINDER_OFFSET_MINUTES: i64 = 28 * 24 * 60;
/// How far back an overdue task reminder is still delivered. Older ones are
/// skipped so a first launch after a long break does not flood notifications.
const TASK_LOOKBACK_MS: i64 = DAY_MS;
/// Date-only tasks remind at this wall-clock hour on their due day.
const DATE_ONLY_TASK_HOUR: i64 = 9;
/// Acknowledgements older than this are pruned; their keys can no longer be due.
const FIRED_RETENTION_DAYS: i64 = 60;
const MAX_ACK_KEYS: usize = 500;
const MAX_KEY_LEN: usize = 256;

// ─────────────────────────── Routes ───────────────────────────

/// Reminder and sync-health routes, merged into the calendar router.
pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route(
            "/api/calendar/{account_id}/reminders/due",
            get(due_reminders),
        )
        .route(
            "/api/calendar/{account_id}/reminders/ack",
            post(ack_reminders),
        )
        .route("/api/calendar/{account_id}/sync-health", get(sync_health))
}

// ─────────────────────────── Storage ───────────────────────────

pub(crate) async fn ensure_table(pool: &SqlitePool) -> Result<(), AppError> {
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS fired_reminders (
            reminder_key TEXT PRIMARY KEY,
            fired_at     TEXT NOT NULL
        )",
    )
    .execute(pool)
    .await?;
    Ok(())
}

/// Record `keys` as delivered. Idempotent: returns how many were new.
pub(crate) async fn mark_fired(pool: &SqlitePool, keys: &[String]) -> Result<u64, AppError> {
    ensure_table(pool).await?;
    let mut tx = pool.begin().await?;
    let mut inserted = 0;
    for key in keys {
        inserted += sqlx::query(
            "INSERT OR IGNORE INTO fired_reminders (reminder_key, fired_at)
             VALUES (?, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))",
        )
        .bind(key)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    }
    tx.commit().await?;
    Ok(inserted)
}

async fn fired_set(
    pool: &SqlitePool,
    keys: &[&str],
) -> Result<std::collections::HashSet<String>, AppError> {
    ensure_table(pool).await?;
    let mut fired = std::collections::HashSet::new();
    // Stay well under SQLite's bound-parameter limit.
    for chunk in keys.chunks(400) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT reminder_key FROM fired_reminders WHERE reminder_key IN ({placeholders})"
        );
        let mut query = sqlx::query_scalar::<_, String>(&sql);
        for key in chunk {
            query = query.bind(*key);
        }
        fired.extend(query.fetch_all(pool).await?);
    }
    Ok(fired)
}

async fn prune_fired(pool: &SqlitePool) -> Result<(), AppError> {
    sqlx::query(&format!(
        "DELETE FROM fired_reminders
         WHERE fired_at < strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-{FIRED_RETENTION_DAYS} days')"
    ))
    .execute(pool)
    .await?;
    Ok(())
}

// ─────────────────────────── Due reminders ───────────────────────────

#[derive(Deserialize, Default)]
pub struct DueQuery {
    #[serde(default)]
    pub window_minutes: Option<i64>,
    /// Client wall clock as naive epoch millis.
    #[serde(default)]
    pub now_ms: Option<i64>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct DueReminder {
    pub key: String,
    /// "event" | "task"
    pub kind: &'static str,
    #[serde(rename = "itemId")]
    pub item_id: i64,
    pub title: String,
    /// When the reminder should fire.
    #[serde(rename = "fireAtMs")]
    pub fire_at_ms: i64,
    /// Event occurrence start, or the task's due time.
    #[serde(rename = "startMs")]
    pub start_ms: i64,
    #[serde(rename = "minutesBefore")]
    pub minutes_before: i64,
    #[serde(rename = "allDay")]
    pub all_day: bool,
    pub location: String,
    #[serde(rename = "instanceKey", skip_serializing_if = "Option::is_none")]
    pub instance_key: Option<String>,
}

#[derive(Serialize)]
pub struct DueResponse {
    #[serde(rename = "nowMs")]
    pub now_ms: i64,
    #[serde(rename = "windowMinutes")]
    pub window_minutes: i64,
    pub reminders: Vec<DueReminder>,
}

fn local_now_ms() -> i64 {
    chrono::Local::now()
        .naive_local()
        .and_utc()
        .timestamp_millis()
}

fn clamp_window(raw: Option<i64>) -> i64 {
    raw.unwrap_or(DEFAULT_WINDOW_MINUTES)
        .clamp(0, MAX_WINDOW_MINUTES)
}

/// Reminders produced by one event occurrence that fall inside the window. An
/// occurrence that already ended never reminds.
fn event_reminders(instance: &EventInstance, now: i64, window_end: i64) -> Vec<DueReminder> {
    let card = &instance.card;
    if card.status.eq_ignore_ascii_case("cancelled") || instance.end_ms <= now {
        return Vec::new();
    }
    let mut offsets: Vec<i64> = card
        .reminders
        .iter()
        .copied()
        .filter(|m| (0..=MAX_REMINDER_OFFSET_MINUTES).contains(m))
        .collect();
    offsets.sort_unstable();
    offsets.dedup();
    offsets
        .into_iter()
        .filter_map(|minutes| {
            let fire_at = instance.start_ms - minutes * MINUTE_MS;
            (fire_at <= window_end).then(|| DueReminder {
                key: if instance.instance_key == format!("{}@{}", instance.id, instance.start_ms) {
                    format!("event:{}:{minutes}", instance.instance_key)
                } else {
                    // A move can put two occurrences at the same time. Include
                    // the original occurrence as well as its new start.
                    format!(
                        "event:{}@{}:{minutes}",
                        instance.instance_key, instance.start_ms
                    )
                },
                kind: "event",
                item_id: instance.id,
                title: card.title.clone(),
                fire_at_ms: fire_at,
                start_ms: instance.start_ms,
                minutes_before: minutes,
                all_day: card.all_day,
                location: card.location.clone(),
                instance_key: Some(instance.instance_key.clone()),
            })
        })
        .collect()
}

async fn due_event_reminders(
    state: &Arc<AppState>,
    account_id: i64,
    now: i64,
    window_end: i64,
) -> Result<Vec<DueReminder>, AppError> {
    // An occurrence starting up to the longest offset past the window can still
    // remind inside it; anything that already ended is irrelevant.
    let query = RangeQuery {
        from: Some(now),
        to: Some(window_end + MAX_REMINDER_OFFSET_MINUTES * MINUTE_MS + 1),
        search: None,
        calendars: None,
    };
    let Json(instances) = list_events(State(state.clone()), Path(account_id), Query(query)).await?;
    Ok(instances
        .iter()
        .flat_map(|instance| event_reminders(instance, now, window_end))
        .collect())
}

async fn due_task_reminders(
    pool: &SqlitePool,
    now: i64,
    window_end: i64,
) -> Result<Vec<DueReminder>, AppError> {
    let rows = sqlx::query(
        "SELECT task_id, title, due_ms, has_due_time FROM tasks
         WHERE deleted = 0 AND completed = 0 AND due_ms IS NOT NULL
           AND due_ms <= ? AND due_ms >= ?",
    )
    // Date-only tasks fire later on their day than due_ms itself, so widen both
    // bounds by a day and apply the exact rule below.
    .bind(window_end + DAY_MS)
    .bind(now - TASK_LOOKBACK_MS - DAY_MS)
    .fetch_all(pool)
    .await?;
    let mut out = Vec::new();
    for row in rows {
        let task_id: i64 = row.try_get("task_id")?;
        let due_ms: i64 = row.try_get("due_ms")?;
        let has_time: bool = row.try_get::<i64, _>("has_due_time")? != 0;
        let fire_at = if has_time {
            due_ms
        } else {
            due_ms.div_euclid(DAY_MS) * DAY_MS + DATE_ONLY_TASK_HOUR * 60 * MINUTE_MS
        };
        if fire_at > window_end || fire_at < now - TASK_LOOKBACK_MS {
            continue;
        }
        out.push(DueReminder {
            key: format!("task:{task_id}@{due_ms}"),
            kind: "task",
            item_id: task_id,
            title: row
                .try_get::<Option<String>, _>("title")?
                .unwrap_or_default(),
            fire_at_ms: fire_at,
            start_ms: due_ms,
            minutes_before: 0,
            all_day: !has_time,
            location: String::new(),
            instance_key: None,
        });
    }
    Ok(out)
}

/// Every unacknowledged reminder firing at or before `now + window_minutes`.
pub(crate) async fn collect_due(
    state: &Arc<AppState>,
    account_id: i64,
    now: i64,
    window_minutes: i64,
) -> Result<Vec<DueReminder>, AppError> {
    if chrono::DateTime::from_timestamp_millis(now).is_none() {
        return Err(AppError::BadRequest(
            "Reminder time is out of range.".into(),
        ));
    }
    let pool = db::get_user_db_pool(state, account_id).await?;
    let window_end = now + clamp_window(Some(window_minutes)) * MINUTE_MS;
    let mut due = due_event_reminders(state, account_id, now, window_end).await?;
    due.extend(due_task_reminders(&pool, now, window_end).await?);

    let keys: Vec<&str> = due.iter().map(|r| r.key.as_str()).collect();
    let fired = fired_set(&pool, &keys).await?;
    let mut seen = std::collections::HashSet::new();
    due.retain(|r| !fired.contains(&r.key) && seen.insert(r.key.clone()));
    due.sort_by(|a, b| {
        a.fire_at_ms
            .cmp(&b.fire_at_ms)
            .then_with(|| a.key.cmp(&b.key))
    });
    Ok(due)
}

pub async fn due_reminders(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Query(q): Query<DueQuery>,
) -> Result<Json<DueResponse>, AppError> {
    let now = q.now_ms.unwrap_or_else(local_now_ms);
    let window_minutes = clamp_window(q.window_minutes);
    let reminders = collect_due(&state, account_id, now, window_minutes).await?;
    Ok(Json(DueResponse {
        now_ms: now,
        window_minutes,
        reminders,
    }))
}

// ─────────────────────────── Acknowledgement ───────────────────────────

#[derive(Deserialize)]
pub struct AckBody {
    #[serde(default)]
    pub reminder_keys: Vec<String>,
}

#[derive(Serialize)]
pub struct AckResponse {
    /// Keys newly recorded by this call.
    pub acknowledged: u64,
    /// Valid keys received (already-fired ones included).
    pub received: usize,
}

fn valid_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= MAX_KEY_LEN
        && (key.starts_with("event:") || key.starts_with("task:"))
        && !key.chars().any(char::is_control)
}

pub async fn ack_reminders(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Json(body): Json<AckBody>,
) -> Result<Json<AckResponse>, AppError> {
    if body.reminder_keys.len() > MAX_ACK_KEYS {
        return Err(AppError::BadRequest(format!(
            "At most {MAX_ACK_KEYS} reminder keys per request"
        )));
    }
    let mut keys: Vec<String> = body
        .reminder_keys
        .into_iter()
        .map(|k| k.trim().to_string())
        .filter(|k| valid_key(k))
        .collect();
    keys.sort();
    keys.dedup();
    let pool = db::get_user_db_pool(&state, account_id).await?;
    let acknowledged = mark_fired(&pool, &keys).await?;
    prune_fired(&pool).await?;
    Ok(Json(AckResponse {
        acknowledged,
        received: keys.len(),
    }))
}

// ─────────────────────────── Sync health ───────────────────────────

#[derive(Serialize, Debug, Default, PartialEq)]
pub struct StoreHealth {
    /// Backend the user picked: "google", "caldav"/"carddav", "local" or "".
    pub backend: String,
    /// Live rows.
    pub total: i64,
    /// Local edits waiting to be pushed.
    #[serde(rename = "pendingChanges")]
    pub pending_changes: i64,
    /// Local deletes waiting to be pushed.
    #[serde(rename = "pendingDeletes")]
    pub pending_deletes: i64,
    /// Newest server-side change seen by a sync, epoch millis.
    #[serde(rename = "lastRemoteChangeMs")]
    pub last_remote_change_ms: Option<i64>,
    /// Newest local edit, epoch millis.
    #[serde(rename = "lastLocalChangeMs")]
    pub last_local_change_ms: Option<i64>,
}

#[derive(Serialize)]
pub struct SyncHealth {
    #[serde(rename = "accountId")]
    pub account_id: i64,
    /// Last completed mail sync, as stored on the account.
    #[serde(rename = "mailLastSync")]
    pub mail_last_sync: Option<String>,
    pub events: StoreHealth,
    pub todos: StoreHealth,
    pub contacts: StoreHealth,
    #[serde(rename = "totalPending")]
    pub total_pending: i64,
    /// True when nothing is waiting to be pushed.
    pub healthy: bool,
}

/// Counts for one syncable table. `table` is a literal from this module.
pub(crate) async fn store_health(pool: &SqlitePool, table: &str) -> Result<StoreHealth, AppError> {
    let row = sqlx::query(&format!(
        "SELECT
            COALESCE(SUM(CASE WHEN deleted = 0 THEN 1 ELSE 0 END), 0) AS total,
            COALESCE(SUM(CASE WHEN dirty = 1 AND deleted = 0 THEN 1 ELSE 0 END), 0) AS pending,
            COALESCE(SUM(CASE WHEN dirty = 1 AND deleted = 1 THEN 1 ELSE 0 END), 0) AS deletes,
            MAX(remote_updated_ms) AS remote_ms,
            MAX(local_updated_ms) AS local_ms
         FROM {table}"
    ))
    .fetch_one(pool)
    .await?;
    Ok(StoreHealth {
        backend: String::new(),
        total: row.try_get("total")?,
        pending_changes: row.try_get("pending")?,
        pending_deletes: row.try_get("deletes")?,
        last_remote_change_ms: row.try_get("remote_ms")?,
        last_local_change_ms: row.try_get("local_ms")?,
    })
}

pub(crate) async fn collect_sync_health(
    state: &Arc<AppState>,
    account_id: i64,
) -> Result<SyncHealth, AppError> {
    let pool = db::get_user_db_pool(state, account_id).await?;
    let mut events = store_health(&pool, "events").await?;
    let mut todos = store_health(&pool, "tasks").await?;
    let mut contacts = store_health(&pool, "contacts").await?;
    events.backend = db::get_backend_pref(state, account_id, "calendar_backend", "caldav").await?;
    todos.backend = db::get_backend_pref(state, account_id, "tasks_backend", "caldav").await?;
    contacts.backend =
        db::get_backend_pref(state, account_id, "contacts_backend", "carddav").await?;

    let general = state.ensure_ready(false).await?.general_pool.clone();
    let mail_last_sync: Option<String> =
        sqlx::query_scalar("SELECT last_sync_time FROM accounts WHERE account_id = ?")
            .bind(account_id)
            .fetch_optional(&general)
            .await?
            .flatten();

    let total_pending = [&events, &todos, &contacts]
        .iter()
        .map(|s| s.pending_changes + s.pending_deletes)
        .sum();
    Ok(SyncHealth {
        account_id,
        mail_last_sync,
        events,
        todos,
        contacts,
        total_pending,
        healthy: total_pending == 0,
    })
}

pub async fn sync_health(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<SyncHealth>, AppError> {
    Ok(Json(collect_sync_health(&state, account_id).await?))
}

// ─────────────────────────── Tests ───────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    const ACCOUNT: i64 = 1;
    /// Naive wall-clock millis for an ISO local time.
    fn t(iso: &str) -> i64 {
        super::super::parse_iso_ms(iso).unwrap()
    }

    async fn test_state() -> (Arc<AppState>, std::path::PathBuf) {
        let directory =
            std::env::temp_dir().join(format!("guvercin-reminders-{}", rand::random::<u64>()));
        std::fs::create_dir(&directory).unwrap();
        std::fs::write(
            directory.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let state = Arc::new(AppState::initialize(Some(directory.clone())).await.unwrap());
        let pool = db::get_user_db_pool(&state, ACCOUNT).await.unwrap();
        super::super::ensure_default_calendar(&pool).await.unwrap();
        (state, directory)
    }

    async fn insert_event(
        pool: &SqlitePool,
        title: &str,
        start: &str,
        end: &str,
        json: &str,
    ) -> i64 {
        sqlx::query(
            "INSERT INTO events (calendar_id, uid, title, start_ms, end_ms, recurs, event_json)
             SELECT calendar_id, ?, ?, ?, ?, ?, ? FROM calendars LIMIT 1",
        )
        .bind(title)
        .bind(title)
        .bind(t(start))
        .bind(t(end))
        .bind(json.contains("\"daily\"") as i64)
        .bind(json)
        .execute(pool)
        .await
        .unwrap()
        .last_insert_rowid()
    }

    async fn insert_task(pool: &SqlitePool, title: &str, due: i64, has_time: bool) -> i64 {
        sqlx::query("INSERT INTO tasks (uid, title, due_ms, has_due_time) VALUES (?, ?, ?, ?)")
            .bind(title)
            .bind(title)
            .bind(due)
            .bind(has_time as i64)
            .execute(pool)
            .await
            .unwrap()
            .last_insert_rowid()
    }

    fn keys(due: &[DueReminder]) -> Vec<String> {
        due.iter().map(|r| r.key.clone()).collect()
    }

    #[test]
    fn overlapping_moved_occurrences_keep_distinct_reminder_keys() {
        let mut instance = EventInstance {
            id: 5,
            calendar_id: None,
            calendar_name: String::new(),
            calendar_color: String::new(),
            card: super::super::EventCard {
                reminders: vec![0],
                ..Default::default()
            },
            start_ms: 20,
            end_ms: 30,
            is_recurring: true,
            instance_key: "5@20".into(),
        };
        let original = event_reminders(&instance, 10, 25);
        instance.instance_key = "5@15".into();
        let moved = event_reminders(&instance, 10, 25);
        assert_eq!(original[0].key, "event:5@20:0");
        assert_ne!(original[0].key, moved[0].key);
    }

    #[tokio::test]
    async fn event_reminders_respect_due_window() {
        let (state, dir) = test_state().await;
        let pool = db::get_user_db_pool(&state, ACCOUNT).await.unwrap();
        let id = insert_event(
            &pool,
            "Standup",
            "2026-07-23T10:00",
            "2026-07-23T10:30",
            r#"{"title":"Standup","start":"2026-07-23T10:00","end":"2026-07-23T10:30","reminders":[15,60,60]}"#,
        )
        .await;

        // 08:30: the 60-minute reminder fires at 09:00, outside a 15-minute window.
        let due = collect_due(&state, ACCOUNT, t("2026-07-23T08:30"), 15)
            .await
            .unwrap();
        assert!(due.is_empty());

        // 08:50: the 60-minute reminder (09:00) is inside the window; 15-minute is not.
        let due = collect_due(&state, ACCOUNT, t("2026-07-23T08:50"), 15)
            .await
            .unwrap();
        let start = t("2026-07-23T10:00");
        assert_eq!(keys(&due), vec![format!("event:{id}@{start}:60")]);
        assert_eq!(due[0].fire_at_ms, t("2026-07-23T09:00"));
        assert_eq!(due[0].title, "Standup");

        // 09:50: both offsets are due (the duplicate 60 collapsed), earliest first.
        let due = collect_due(&state, ACCOUNT, t("2026-07-23T09:50"), 0)
            .await
            .unwrap();
        assert_eq!(
            keys(&due),
            vec![
                format!("event:{id}@{start}:60"),
                format!("event:{id}@{start}:15")
            ]
        );

        // After the event ended nothing reminds.
        let due = collect_due(&state, ACCOUNT, t("2026-07-23T11:00"), 15)
            .await
            .unwrap();
        assert!(due.is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn recurring_and_cancelled_events() {
        let (state, dir) = test_state().await;
        let pool = db::get_user_db_pool(&state, ACCOUNT).await.unwrap();
        let id = insert_event(
            &pool,
            "Daily",
            "2026-07-20T09:00",
            "2026-07-20T09:15",
            r#"{"title":"Daily","start":"2026-07-20T09:00","end":"2026-07-20T09:15","reminders":[10],"recurrence":{"freq":"daily","interval":1}}"#,
        )
        .await;
        insert_event(
            &pool,
            "Off",
            "2026-07-23T09:00",
            "2026-07-23T09:15",
            r#"{"title":"Off","start":"2026-07-23T09:00","end":"2026-07-23T09:15","status":"cancelled","reminders":[10]}"#,
        )
        .await;
        let due = collect_due(&state, ACCOUNT, t("2026-07-23T08:45"), 15)
            .await
            .unwrap();
        assert_eq!(
            keys(&due),
            vec![format!("event:{id}@{}:10", t("2026-07-23T09:00"))]
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn date_only_reminders_allow_non_midnight_legacy_due_values() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        crate::db::init_user_db(&pool).await.unwrap();
        let day = crate::calendar_routes::parse_iso_ms("2026-12-22").unwrap();
        let id = insert_task(
            &pool,
            "Legacy date-only task",
            day + 18 * 60 * MINUTE_MS,
            false,
        )
        .await;
        let due = due_task_reminders(&pool, day + 8 * 60 * MINUTE_MS, day + 9 * 60 * MINUTE_MS)
            .await
            .unwrap();
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].item_id, id);
        assert_eq!(due[0].fire_at_ms, day + 9 * 60 * MINUTE_MS);
    }

    #[tokio::test]
    async fn task_reminders_due_and_lookback() {
        let (state, dir) = test_state().await;
        let pool = db::get_user_db_pool(&state, ACCOUNT).await.unwrap();
        let timed = insert_task(&pool, "Call", t("2026-07-23T10:00"), true).await;
        let dated = insert_task(&pool, "Report", t("2026-07-23"), false).await;
        let stale = insert_task(&pool, "Ancient", t("2026-07-01T10:00"), true).await;
        let done = insert_task(&pool, "Done", t("2026-07-23T09:00"), true).await;
        sqlx::query("UPDATE tasks SET completed = 1 WHERE task_id = ?")
            .bind(done)
            .execute(&pool)
            .await
            .unwrap();

        let due = collect_due(&state, ACCOUNT, t("2026-07-23T08:00"), 15)
            .await
            .unwrap();
        assert!(due.is_empty());

        // Date-only fires at 09:00 on its day.
        let due = collect_due(&state, ACCOUNT, t("2026-07-23T08:50"), 15)
            .await
            .unwrap();
        assert_eq!(
            keys(&due),
            vec![format!("task:{dated}@{}", t("2026-07-23"))]
        );
        assert!(due[0].all_day);

        let due = collect_due(&state, ACCOUNT, t("2026-07-23T09:50"), 15)
            .await
            .unwrap();
        assert_eq!(
            keys(&due),
            vec![
                format!("task:{dated}@{}", t("2026-07-23")),
                format!("task:{timed}@{}", t("2026-07-23T10:00")),
            ]
        );
        assert!(!keys(&due)
            .iter()
            .any(|k| k.starts_with(&format!("task:{stale}@"))));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn ack_is_idempotent_and_validated() {
        let (state, dir) = test_state().await;
        let body = |keys: &[&str]| {
            Json(AckBody {
                reminder_keys: keys.iter().map(|k| k.to_string()).collect(),
            })
        };
        let Json(first) = ack_reminders(
            State(state.clone()),
            Path(ACCOUNT),
            body(&["event:1@0:15", "event:1@0:15", " task:2@5 ", "bogus", ""]),
        )
        .await
        .unwrap();
        assert_eq!(first.acknowledged, 2);
        assert_eq!(first.received, 2);

        let Json(second) = ack_reminders(
            State(state.clone()),
            Path(ACCOUNT),
            body(&["event:1@0:15", "task:2@5"]),
        )
        .await
        .unwrap();
        assert_eq!(second.acknowledged, 0);
        assert_eq!(second.received, 2);

        let pool = db::get_user_db_pool(&state, ACCOUNT).await.unwrap();
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM fired_reminders")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(count, 2);

        let too_many: Vec<String> = (0..=MAX_ACK_KEYS).map(|i| format!("task:{i}@0")).collect();
        let err = ack_reminders(
            State(state.clone()),
            Path(ACCOUNT),
            Json(AckBody {
                reminder_keys: too_many,
            }),
        )
        .await;
        assert!(matches!(err, Err(AppError::BadRequest(_))));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn acknowledged_reminders_never_refire_after_restart() {
        let (state, dir) = test_state().await;
        let pool = db::get_user_db_pool(&state, ACCOUNT).await.unwrap();
        insert_event(
            &pool,
            "Review",
            "2026-07-23T10:00",
            "2026-07-23T11:00",
            r#"{"title":"Review","start":"2026-07-23T10:00","end":"2026-07-23T11:00","reminders":[5]}"#,
        )
        .await;
        let task = insert_task(&pool, "Ship", t("2026-07-23T09:58"), true).await;
        let now = t("2026-07-23T09:55");

        let due = collect_due(&state, ACCOUNT, now, 15).await.unwrap();
        assert_eq!(due.len(), 2);
        mark_fired(&pool, &keys(&due)).await.unwrap();
        drop(pool);
        drop(state);

        // Fresh process over the same database directory.
        let restarted = Arc::new(AppState::initialize(Some(dir.clone())).await.unwrap());
        let due = collect_due(&restarted, ACCOUNT, now, 15).await.unwrap();
        assert!(due.is_empty(), "restart re-fired: {:?}", keys(&due));

        // Rescheduling the task yields a new key, which fires once more.
        let pool = db::get_user_db_pool(&restarted, ACCOUNT).await.unwrap();
        let moved = t("2026-07-23T10:05");
        sqlx::query("UPDATE tasks SET due_ms = ? WHERE task_id = ?")
            .bind(moved)
            .bind(task)
            .execute(&pool)
            .await
            .unwrap();
        let due = collect_due(&restarted, ACCOUNT, now, 15).await.unwrap();
        assert_eq!(keys(&due), vec![format!("task:{task}@{moved}")]);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn sync_health_counts_pending_work() {
        let (state, dir) = test_state().await;
        let pool = db::get_user_db_pool(&state, ACCOUNT).await.unwrap();
        let clean = insert_event(&pool, "a", "2026-07-23T10:00", "2026-07-23T11:00", "{}").await;
        let dirty = insert_event(&pool, "b", "2026-07-23T10:00", "2026-07-23T11:00", "{}").await;
        let gone = insert_event(&pool, "c", "2026-07-23T10:00", "2026-07-23T11:00", "{}").await;
        sqlx::query("UPDATE events SET remote_updated_ms = 500 WHERE event_id = ?")
            .bind(clean)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("UPDATE events SET dirty = 1, local_updated_ms = 900 WHERE event_id = ?")
            .bind(dirty)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("UPDATE events SET dirty = 1, deleted = 1 WHERE event_id = ?")
            .bind(gone)
            .execute(&pool)
            .await
            .unwrap();
        let task = insert_task(&pool, "t", 0, false).await;
        sqlx::query("UPDATE tasks SET dirty = 1 WHERE task_id = ?")
            .bind(task)
            .execute(&pool)
            .await
            .unwrap();

        let Json(health) = sync_health(State(state.clone()), Path(ACCOUNT))
            .await
            .unwrap();
        assert_eq!(
            health.events,
            StoreHealth {
                backend: String::new(),
                total: 2,
                pending_changes: 1,
                pending_deletes: 1,
                last_remote_change_ms: Some(500),
                last_local_change_ms: Some(900),
            }
        );
        assert_eq!(health.todos.pending_changes, 1);
        assert_eq!(health.contacts, StoreHealth::default());
        assert_eq!(health.total_pending, 3);
        assert!(!health.healthy);
        assert_eq!(health.mail_last_sync, None);

        sqlx::query("UPDATE events SET dirty = 0")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("UPDATE tasks SET dirty = 0")
            .execute(&pool)
            .await
            .unwrap();
        let health = collect_sync_health(&state, ACCOUNT).await.unwrap();
        assert_eq!(health.total_pending, 0);
        assert!(health.healthy);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn due_rejects_unrepresentable_client_timestamps() {
        let (state, directory) = test_state().await;
        for now_ms in [i64::MIN, i64::MAX] {
            assert!(matches!(
                due_reminders(
                    State(state.clone()),
                    Path(ACCOUNT),
                    Query(DueQuery {
                        now_ms: Some(now_ms),
                        window_minutes: None
                    }),
                )
                .await,
                Err(AppError::BadRequest(_))
            ));
        }
        let _ = std::fs::remove_dir_all(directory);
    }

    #[test]
    fn window_is_clamped_and_keys_validated() {
        assert_eq!(clamp_window(None), DEFAULT_WINDOW_MINUTES);
        assert_eq!(clamp_window(Some(-5)), 0);
        assert_eq!(clamp_window(Some(100_000)), MAX_WINDOW_MINUTES);
        assert!(valid_key("event:1@2:3"));
        assert!(valid_key("task:1@2"));
        assert!(!valid_key("mail:1"));
        assert!(!valid_key("task:\n1"));
        assert!(!valid_key(&format!("task:{}", "9".repeat(MAX_KEY_LEN))));
    }

    #[test]
    fn routes_do_not_conflict() {
        let _ = super::super::router();
    }
}
