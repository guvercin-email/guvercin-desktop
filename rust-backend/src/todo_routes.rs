//! Tasks (the "Todo" tab): lists of to-do items with due dates, priorities,
//! starring, subtasks and completion — mirroring the Contacts/Calendar design.
//!
//! The canonical task is [`TaskCard`], serialized into `tasks.task_json`. Flat
//! columns (title, due, priority, completed, …) are kept in sync on every write so
//! listing, sorting and the overdue/today/upcoming bucketing the frontend does
//! stay cheap. `due_ms` is naive wall-clock epoch millis, matching the calendar.

use crate::offline_search_helpers::fold_for_search;
use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    Json,
};
use chrono::{Days, Local, Months, NaiveDate, NaiveDateTime};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};
use sqlx::{Executor, QueryBuilder, Row, Sqlite, SqliteConnection, SqlitePool};

use crate::{db, db::AppState, error::AppError};

// ─────────────────────────── Data model ───────────────────────────

const DAY_MS: i64 = 86_400_000;

#[derive(Serialize, Deserialize, Default, Clone, PartialEq)]
pub struct Subtask {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub done: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<Subtask>,
    #[serde(default, rename = "googleId", skip_serializing_if = "Option::is_none")]
    pub google_id: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct TaskCard {
    #[serde(default)]
    pub uid: String,
    #[serde(default, rename = "listId")]
    pub list_id: Option<i64>,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub notes: String,
    /// "" | "YYYY-MM-DD" | "YYYY-MM-DDTHH:MM"
    #[serde(default)]
    pub due: String,
    #[serde(default, rename = "hasDueTime")]
    pub has_due_time: bool,
    /// "none" | "low" | "medium" | "high"
    #[serde(default)]
    pub priority: String,
    #[serde(default)]
    pub completed: bool,
    #[serde(default)]
    pub starred: bool,
    #[serde(default)]
    pub subtasks: Vec<Subtask>,
}

impl Default for TaskCard {
    fn default() -> Self {
        TaskCard {
            uid: String::new(),
            list_id: None,
            title: String::new(),
            notes: String::new(),
            due: String::new(),
            has_due_time: false,
            priority: "none".to_string(),
            completed: false,
            starred: false,
            subtasks: Vec::new(),
        }
    }
}

impl TaskCard {
    fn priority_int(&self) -> i64 {
        match self.priority.as_str() {
            "low" => 1,
            "medium" => 2,
            "high" => 3,
            _ => 0,
        }
    }
    fn due_ms(&self) -> Option<i64> {
        parse_iso_ms(&self.due)
    }
    fn has_time(&self) -> bool {
        self.due.contains('T')
    }
}

#[derive(Serialize)]
pub struct TaskRecord {
    pub id: i64,
    pub position: i64,
    pub card: TaskView,
    #[serde(rename = "createdAt")]
    pub created_at: Option<String>,
    #[serde(rename = "updatedAt")]
    pub updated_at: Option<String>,
    #[serde(skip)]
    recurrence_advanced: bool,
}

#[derive(Serialize)]
pub struct TaskView {
    #[serde(flatten)]
    task: TaskCard,
    #[serde(flatten)]
    details: TaskDetails,
}

#[derive(Clone, Default, Serialize)]
struct TaskDetails {
    source_mailbox: Option<String>,
    source_uid: Option<String>,
    source_subject: Option<String>,
    source_from: Option<String>,
    recurrence: Option<String>,
}

// Older clients omit these fields when editing a task. An explicit null
// clears the corresponding value.
#[derive(Deserialize)]
pub struct TaskWrite {
    #[serde(flatten)]
    task: TaskCard,
    #[serde(default, deserialize_with = "optional_change")]
    source_mailbox: Option<Option<String>>,
    #[serde(default, deserialize_with = "optional_change")]
    source_uid: Option<Option<String>>,
    #[serde(default, deserialize_with = "optional_change")]
    source_subject: Option<Option<String>>,
    #[serde(default, deserialize_with = "optional_change")]
    source_from: Option<Option<String>>,
    #[serde(default, deserialize_with = "optional_change")]
    recurrence: Option<Option<String>>,
}

fn optional_change<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<String>>, D::Error> {
    Option::deserialize(deserializer).map(Some)
}

impl TaskWrite {
    fn into_parts(self, previous: TaskDetails) -> Result<(TaskCard, TaskDetails), AppError> {
        let recurrence = self.recurrence.unwrap_or(previous.recurrence);
        if let Some(rule) = recurrence.as_deref() {
            if !matches!(rule, "daily" | "weekly" | "monthly") {
                return Err(AppError::BadRequest(
                    "Recurrence must be daily, weekly, monthly, or null".into(),
                ));
            }
            if !self.task.due.trim().is_empty() && self.task.due_ms().is_none() {
                return Err(AppError::BadRequest(
                    "Invalid due date for recurring task".into(),
                ));
            }
        }
        Ok((
            self.task,
            TaskDetails {
                source_mailbox: self.source_mailbox.unwrap_or(previous.source_mailbox),
                source_uid: self.source_uid.unwrap_or(previous.source_uid),
                source_subject: self.source_subject.unwrap_or(previous.source_subject),
                source_from: self.source_from.unwrap_or(previous.source_from),
                recurrence,
            },
        ))
    }
}

#[derive(Serialize)]
pub struct TaskListSummary {
    #[serde(rename = "listId")]
    pub list_id: i64,
    pub name: String,
    pub color: String,
    #[serde(rename = "isDefault")]
    pub is_default: bool,
    /// Count of incomplete tasks.
    pub count: i64,
}

fn parse_iso_ms(s: &str) -> Option<i64> {
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    for fmt in ["%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%M"] {
        if let Ok(dt) = NaiveDateTime::parse_from_str(s, fmt) {
            return Some(dt.and_utc().timestamp_millis());
        }
    }
    if let Ok(d) = NaiveDate::parse_from_str(s, "%Y-%m-%d") {
        return d
            .and_hms_opt(0, 0, 0)
            .map(|dt| dt.and_utc().timestamp_millis());
    }
    None
}

// ─────────────────────────── DB helpers ───────────────────────────

const SELECT_COLS: &str =
    "task_id, list_id, uid, title, notes, due_ms, has_due_time, priority, completed, starred,
     position, task_json, created_at, updated_at, source_mailbox, source_uid, source_subject,
     source_from, recurrence, recurrence_advanced";

const TASK_COLUMNS: [(&str, &str); 6] = [
    ("source_mailbox", "TEXT"),
    ("source_uid", "TEXT"),
    ("source_subject", "TEXT"),
    ("source_from", "TEXT"),
    ("recurrence", "TEXT"),
    ("recurrence_advanced", "INTEGER NOT NULL DEFAULT 0"),
];

async fn task_columns<'e>(
    executor: impl Executor<'e, Database = Sqlite>,
) -> Result<Vec<String>, sqlx::Error> {
    sqlx::query_scalar("SELECT name FROM pragma_table_info('tasks')")
        .fetch_all(executor)
        .await
}

async fn ensure_task_columns(pool: &SqlitePool) -> Result<(), AppError> {
    let columns = task_columns(pool).await?;
    if TASK_COLUMNS
        .iter()
        .all(|(name, _)| columns.iter().any(|col| col == name))
    {
        return Ok(());
    }

    // Recheck under the write lock so simultaneous first requests can migrate
    // the same database safely. Commit columns and index together.
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let columns = task_columns(&mut *tx).await?;
    for (name, kind) in TASK_COLUMNS {
        if !columns.iter().any(|column| column == name) {
            sqlx::query(&format!("ALTER TABLE tasks ADD COLUMN {name} {kind}"))
                .execute(&mut *tx)
                .await?;
        }
    }
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_tasks_source_uid
         ON tasks (source_uid, source_mailbox) WHERE deleted = 0",
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

fn row_to_record(row: &sqlx::sqlite::SqliteRow) -> TaskRecord {
    let id: i64 = row.try_get("task_id").unwrap_or_default();
    let task_json: Option<String> = row.try_get("task_json").ok().flatten();
    let mut card = task_json
        .as_deref()
        .and_then(|s| serde_json::from_str::<TaskCard>(s).ok())
        .unwrap_or_default();
    // The indexed columns remain authoritative even for legacy or corrupt JSON.
    if let Ok(Some(title)) = row.try_get::<Option<String>, _>("title") {
        card.title = title;
    }
    if let Ok(Some(notes)) = row.try_get::<Option<String>, _>("notes") {
        card.notes = notes;
    }
    card.completed = row.try_get("completed").unwrap_or(card.completed);
    card.starred = row.try_get("starred").unwrap_or(card.starred);
    if let Ok(lid) = row.try_get::<Option<i64>, _>("list_id") {
        card.list_id = lid;
    }
    TaskRecord {
        id,
        position: row.try_get("position").unwrap_or_default(),
        card: TaskView {
            task: card,
            details: TaskDetails {
                source_mailbox: row.try_get("source_mailbox").ok().flatten(),
                source_uid: row.try_get("source_uid").ok().flatten(),
                source_subject: row.try_get("source_subject").ok().flatten(),
                source_from: row.try_get("source_from").ok().flatten(),
                recurrence: row.try_get("recurrence").ok().flatten(),
            },
        },
        created_at: row.try_get("created_at").ok().flatten(),
        updated_at: row.try_get("updated_at").ok().flatten(),
        recurrence_advanced: row.try_get("recurrence_advanced").unwrap_or(false),
    }
}

async fn ensure_default_list(pool: &SqlitePool) -> Result<i64, AppError> {
    let select = "SELECT list_id FROM task_lists ORDER BY is_default DESC, list_id ASC LIMIT 1";
    if let Some(id) = sqlx::query_scalar::<_, i64>(select)
        .fetch_optional(pool)
        .await?
    {
        return Ok(id);
    }
    sqlx::query(
        "INSERT INTO task_lists (name, color, is_default, sort_order)
         SELECT 'Tasks', '#246bce', 1, 0 WHERE NOT EXISTS (SELECT 1 FROM task_lists)",
    )
    .execute(pool)
    .await?;
    Ok(sqlx::query_scalar(select).fetch_one(pool).await?)
}

async fn resolve_list_id(pool: &SqlitePool, requested: Option<i64>) -> Result<i64, AppError> {
    if let Some(id) = requested {
        let exists = sqlx::query_scalar::<_, i64>("SELECT 1 FROM task_lists WHERE list_id = ?")
            .bind(id)
            .fetch_optional(pool)
            .await?;
        if exists.is_some() {
            return Ok(id);
        }
    }
    ensure_default_list(pool).await
}

async fn upsert_task<'e>(
    executor: impl Executor<'e, Database = Sqlite>,
    id: Option<i64>,
    card: &TaskCard,
) -> Result<i64, AppError> {
    let task_json = serde_json::to_string(card).unwrap_or_else(|_| "{}".to_string());
    let due_ms = card.due_ms();
    let has_time = card.has_time() as i64;
    let priority = card.priority_int();
    // Local edits mark the row dirty so two-way sync pushes it to Google.
    let now_ms = chrono::Utc::now().timestamp_millis();

    if let Some(id) = id {
        sqlx::query(
            r#"
            UPDATE tasks SET
                list_id = ?, uid = ?, title = ?, notes = ?, due_ms = ?, has_due_time = ?,
                priority = ?, completed = ?, starred = ?, task_json = ?,
                completed_at = CASE WHEN ? = 1 AND completed = 0 THEN CURRENT_TIMESTAMP
                                    WHEN ? = 0 THEN NULL ELSE completed_at END,
                dirty = 1, local_updated_ms = ?, updated_at = CURRENT_TIMESTAMP
            WHERE task_id = ?
            "#,
        )
        .bind(card.list_id)
        .bind(&card.uid)
        .bind(&card.title)
        .bind(&card.notes)
        .bind(due_ms)
        .bind(has_time)
        .bind(priority)
        .bind(card.completed as i64)
        .bind(card.starred as i64)
        .bind(&task_json)
        .bind(card.completed as i64)
        .bind(card.completed as i64)
        .bind(now_ms)
        .bind(id)
        .execute(executor)
        .await?;
        Ok(id)
    } else {
        let res = sqlx::query(
            r#"
            INSERT INTO tasks
                (list_id, uid, title, notes, due_ms, has_due_time, priority, completed, starred,
                 completed_at, position, task_json, dirty, deleted, local_updated_ms, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                    (SELECT COALESCE(MAX(position), 0) + 1 FROM tasks), ?, 1, 0, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
            "#,
        )
        .bind(card.list_id)
        .bind(&card.uid)
        .bind(&card.title)
        .bind(&card.notes)
        .bind(due_ms)
        .bind(has_time)
        .bind(priority)
        .bind(card.completed as i64)
        .bind(card.starred as i64)
        .bind(if card.completed { Some(chrono::Utc::now().to_rfc3339()) } else { None })
        .bind(&task_json)
        .bind(now_ms)
        .execute(executor)
        .await?;
        Ok(res.last_insert_rowid())
    }
}

async fn fetch_record<'e>(
    executor: impl Executor<'e, Database = Sqlite>,
    id: i64,
) -> Result<Option<TaskRecord>, AppError> {
    let row = sqlx::query(&format!(
        "SELECT {SELECT_COLS} FROM tasks WHERE task_id = ? AND deleted = 0"
    ))
    .bind(id)
    .fetch_optional(executor)
    .await?;
    Ok(row.map(|r| row_to_record(&r)))
}

async fn write_task_details(
    conn: &mut SqliteConnection,
    id: i64,
    details: &TaskDetails,
) -> Result<(), AppError> {
    sqlx::query(
        "UPDATE tasks SET source_mailbox = ?, source_uid = ?, source_subject = ?,
                          source_from = ?, recurrence = ? WHERE task_id = ?",
    )
    .bind(&details.source_mailbox)
    .bind(&details.source_uid)
    .bind(&details.source_subject)
    .bind(&details.source_from)
    .bind(&details.recurrence)
    .bind(id)
    .execute(conn)
    .await?;
    Ok(())
}

fn next_task_due(due: &str, recurrence: &str, today: NaiveDate) -> Option<String> {
    let due = due.trim();
    let (date, time) = due.split_once('T').unwrap_or((due, ""));
    let date = if due.is_empty() {
        today
    } else {
        NaiveDate::parse_from_str(date, "%Y-%m-%d").ok()?
    };
    let next = match recurrence {
        "daily" => date.checked_add_days(Days::new(1)),
        "weekly" => date.checked_add_days(Days::new(7)),
        // Advance one calendar month, using the last day when the target
        // month is shorter. Each occurrence becomes the next anchor.
        "monthly" => date.checked_add_months(Months::new(1)),
        _ => None,
    }?;
    Some(if time.is_empty() {
        next.to_string()
    } else {
        format!("{next}T{time}")
    })
}

fn reset_subtasks(subtasks: &mut [Subtask]) {
    for subtask in subtasks {
        subtask.done = false;
        subtask.google_id = None;
        reset_subtasks(&mut subtask.children);
    }
}

async fn advance_recurrence(
    conn: &mut SqliteConnection,
    existing: &TaskRecord,
    card: &TaskCard,
    details: &TaskDetails,
) -> Result<(), AppError> {
    if existing.card.task.completed || existing.recurrence_advanced || !card.completed {
        return Ok(());
    }
    let Some(due) = details
        .recurrence
        .as_deref()
        .and_then(|rule| next_task_due(&card.due, rule, Local::now().date_naive()))
    else {
        return Ok(());
    };

    let mut next = card.clone();
    next.uid = new_uid();
    next.due = due;
    next.has_due_time = next.has_time();
    next.completed = false;
    reset_subtasks(&mut next.subtasks);
    let id = upsert_task(&mut *conn, None, &next).await?;
    write_task_details(&mut *conn, id, details).await?;
    sqlx::query("UPDATE tasks SET recurrence_advanced = 1 WHERE task_id = ?")
        .bind(existing.id)
        .execute(conn)
        .await?;
    Ok(())
}

/// Insert or overwrite a task from an authoritative remote (Google) copy — clean
/// (dirty = 0, deleted = 0) with its remote identity recorded.
pub async fn sync_write_task(
    pool: &SqlitePool,
    id: Option<i64>,
    card: &TaskCard,
    remote_id: &str,
    etag: Option<&str>,
    remote_ms: i64,
) -> Result<i64, AppError> {
    if let Some(id) = id.filter(|_| card.completed) {
        ensure_task_columns(pool).await?;
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        if let Some(existing) = fetch_record(&mut *tx, id).await? {
            advance_recurrence(&mut tx, &existing, card, &existing.card.details).await?;
        }
        write_remote_task(&mut tx, Some(id), card, remote_id, etag, remote_ms).await?;
        tx.commit().await?;
        return Ok(id);
    }
    let mut conn = pool.acquire().await?;
    write_remote_task(&mut conn, id, card, remote_id, etag, remote_ms).await
}

pub(crate) async fn receive_dav_task(
    pool: &SqlitePool,
    id: i64,
    card: &TaskCard,
    remote_id: &str,
    etag: &str,
) -> Result<bool, AppError> {
    if card.completed {
        ensure_task_columns(pool).await?;
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let clean: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM tasks WHERE task_id = ? AND dirty = 0 AND deleted = 0)",
    )
    .bind(id)
    .fetch_one(&mut *tx)
    .await?;
    if !clean {
        return Ok(false);
    }
    if card.completed {
        if let Some(existing) = fetch_record(&mut *tx, id).await? {
            advance_recurrence(&mut tx, &existing, card, &existing.card.details).await?;
        }
    }
    write_remote_task(&mut tx, Some(id), card, remote_id, Some(etag), 0).await?;
    tx.commit().await?;
    Ok(true)
}

async fn write_remote_task(
    conn: &mut sqlx::SqliteConnection,
    id: Option<i64>,
    card: &TaskCard,
    remote_id: &str,
    etag: Option<&str>,
    remote_ms: i64,
) -> Result<i64, AppError> {
    let task_json = serde_json::to_string(card).unwrap_or_else(|_| "{}".to_string());
    let due_ms = card.due_ms();
    let has_time = card.has_time() as i64;
    let priority = card.priority_int();
    let completed_at = if card.completed {
        Some(chrono::Utc::now().to_rfc3339())
    } else {
        None
    };
    if let Some(id) = id {
        sqlx::query(
            r#"
            UPDATE tasks SET
                list_id = ?, uid = ?, title = ?, notes = ?, due_ms = ?, has_due_time = ?,
                priority = ?, completed = ?, starred = ?, task_json = ?,
                completed_at = CASE WHEN ? IS NULL THEN NULL
                                    WHEN completed = 1 THEN COALESCE(completed_at, ?)
                                    ELSE ? END,
                remote_id = ?, etag = ?, remote_updated_ms = ?, local_updated_ms = ?,
                dirty = 0, deleted = 0, updated_at = CURRENT_TIMESTAMP
            WHERE task_id = ?
            "#,
        )
        .bind(card.list_id)
        .bind(&card.uid)
        .bind(&card.title)
        .bind(&card.notes)
        .bind(due_ms)
        .bind(has_time)
        .bind(priority)
        .bind(card.completed as i64)
        .bind(card.starred as i64)
        .bind(&task_json)
        .bind(&completed_at)
        .bind(&completed_at)
        .bind(&completed_at)
        .bind(remote_id)
        .bind(etag)
        .bind(remote_ms)
        .bind(remote_ms)
        .bind(id)
        .execute(&mut *conn)
        .await?;
        Ok(id)
    } else {
        let res = sqlx::query(
            r#"
            INSERT INTO tasks
                (list_id, uid, title, notes, due_ms, has_due_time, priority, completed, starred,
                 completed_at, position, task_json, remote_id, etag, remote_updated_ms,
                 local_updated_ms, dirty, deleted, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                    (SELECT COALESCE(MAX(position), 0) + 1 FROM tasks), ?, ?, ?, ?, ?, 0, 0,
                    CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
            "#,
        )
        .bind(card.list_id)
        .bind(&card.uid)
        .bind(&card.title)
        .bind(&card.notes)
        .bind(due_ms)
        .bind(has_time)
        .bind(priority)
        .bind(card.completed as i64)
        .bind(card.starred as i64)
        .bind(&completed_at)
        .bind(&task_json)
        .bind(remote_id)
        .bind(etag)
        .bind(remote_ms)
        .bind(remote_ms)
        .execute(&mut *conn)
        .await?;
        Ok(res.last_insert_rowid())
    }
}

/// Find or create a task list by name (used to mirror Google task lists).
pub async fn ensure_named_list(pool: &SqlitePool, name: &str) -> Result<i64, AppError> {
    if let Some(id) =
        sqlx::query_scalar::<_, i64>("SELECT list_id FROM task_lists WHERE name = ? LIMIT 1")
            .bind(name)
            .fetch_optional(pool)
            .await?
    {
        return Ok(id);
    }
    let res = sqlx::query(
        "INSERT INTO task_lists (name, color, is_default, sort_order) VALUES (?, '#2e7d32', 0, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM task_lists))",
    )
    .bind(name)
    .execute(pool)
    .await?;
    Ok(res.last_insert_rowid())
}

fn sanitize_color(input: &str) -> String {
    let s = input.trim();
    if s.starts_with('#')
        && (s.len() == 7 || s.len() == 4)
        && s[1..].chars().all(|c| c.is_ascii_hexdigit())
    {
        s.to_string()
    } else {
        "#246bce".to_string()
    }
}

fn new_uid() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    format!(
        "guvercin-task-{}-{:08x}",
        chrono::Utc::now().timestamp_millis(),
        nanos
    )
}

// ─────────────────────────── Backend preference ───────────────────────────
//
// Which sync backend the account uses for its tasks: "", "google", "caldav"
// (VTODO — see [`crate::caldav_tasks`]) or "local". Mirrors the calendar's pair of
// routes — see [`crate::db::get_backend_pref`].

#[derive(Deserialize)]
pub struct BackendBody {
    #[serde(default)]
    pub backend: String,
}

pub async fn get_tasks_backend(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<Value>, AppError> {
    let backend = db::get_backend_pref(&state, account_id, "tasks_backend", "caldav").await?;
    Ok(Json(json!({ "backend": backend })))
}

pub async fn set_tasks_backend(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Json(body): Json<BackendBody>,
) -> Result<Json<Value>, AppError> {
    let backend =
        db::set_backend_pref(&state, account_id, "tasks_backend", "caldav", &body.backend).await?;
    Ok(Json(json!({ "backend": backend })))
}

// ─────────────────────────── Task handlers ───────────────────────────

#[derive(Deserialize)]
pub struct ListQuery {
    #[serde(default)]
    pub list: Option<i64>,
    #[serde(default)]
    pub completed: Option<bool>,
    #[serde(default)]
    pub starred: Option<bool>,
    #[serde(default)]
    pub search: Option<String>,
    pub source_uid: Option<String>,
    pub source_mailbox: Option<String>,
}

#[derive(Deserialize)]
pub struct ReorderTask {
    source: i64,
    before: i64,
    #[serde(default)]
    after: bool,
}

pub async fn reorder_task(
    State(state): State<Arc<AppState>>,
    Path((account_id, list_id)): Path<(i64, i64)>,
    Json(order): Json<ReorderTask>,
) -> Result<Json<serde_json::Value>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let mut ids: Vec<i64> = sqlx::query_scalar(
        "SELECT task_id FROM tasks WHERE list_id = ? AND deleted = 0 AND completed = 0
         ORDER BY position, task_id",
    )
    .bind(list_id)
    .fetch_all(&mut *tx)
    .await?;
    if !ids.contains(&order.source) || !ids.contains(&order.before) || order.source == order.before
    {
        return Err(AppError::BadRequest(
            "Select two open tasks in the same list.".into(),
        ));
    }
    ids.retain(|id| *id != order.source);
    let target = ids
        .iter()
        .position(|id| *id == order.before)
        .unwrap_or(ids.len());
    ids.insert(target + usize::from(order.after), order.source);
    for (position, id) in ids.into_iter().enumerate() {
        sqlx::query("UPDATE tasks SET position = ? WHERE task_id = ?")
            .bind(position as i64)
            .bind(id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

pub async fn list_tasks(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Query(q): Query<ListQuery>,
) -> Result<Json<Vec<TaskRecord>>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    ensure_task_columns(&pool).await?;
    ensure_default_list(&pool).await?;

    let mut sql =
        QueryBuilder::<Sqlite>::new(format!("SELECT {SELECT_COLS} FROM tasks WHERE deleted = 0"));
    if let Some(list_id) = q.list {
        sql.push(" AND list_id = ").push_bind(list_id);
    }
    if let Some(done) = q.completed {
        sql.push(" AND completed = ").push_bind(done);
    }
    if q.starred.unwrap_or(false) {
        sql.push(" AND starred = 1");
    }
    if let Some(uid) = q.source_uid {
        sql.push(" AND source_uid = ").push_bind(uid);
    }
    if let Some(mailbox) = q.source_mailbox {
        sql.push(" AND source_mailbox = ").push_bind(mailbox);
    }
    // Incomplete first; dated before undated; earliest due first; higher priority first.
    sql.push(
        " ORDER BY completed ASC, (due_ms IS NULL) ASC, due_ms ASC, priority DESC, position ASC, LOWER(COALESCE(title,'')) ASC",
    );

    let mut rows = sql.build().fetch_all(&pool).await?;
    // Matched here because SQLite folds only ASCII case.
    let needle = fold_for_search(q.search.as_deref().unwrap_or("").trim());
    if !needle.is_empty() {
        rows.retain(|row| {
            ["title", "notes"].iter().any(|column| {
                row.try_get::<Option<String>, _>(*column)
                    .ok()
                    .flatten()
                    .is_some_and(|value| fold_for_search(&value).contains(&needle))
            })
        });
    }
    Ok(Json(rows.iter().map(row_to_record).collect()))
}

pub async fn get_task(
    State(state): State<Arc<AppState>>,
    Path((account_id, task_id)): Path<(i64, i64)>,
) -> Result<Json<TaskRecord>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    ensure_task_columns(&pool).await?;
    let rec = fetch_record(&pool, task_id)
        .await?
        .ok_or_else(|| AppError::BadRequest("Task not found".into()))?;
    Ok(Json(rec))
}

pub async fn create_task(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Json(body): Json<TaskWrite>,
) -> Result<Json<TaskRecord>, AppError> {
    let (mut card, details) = body.into_parts(TaskDetails::default())?;
    let pool = db::get_user_db_pool(&state, account_id).await?;
    ensure_task_columns(&pool).await?;
    if card.uid.trim().is_empty() {
        card.uid = new_uid();
    }
    card.list_id = Some(resolve_list_id(&pool, card.list_id).await?);
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let id = upsert_task(&mut *tx, None, &card).await?;
    write_task_details(&mut tx, id, &details).await?;
    let rec = fetch_record(&mut *tx, id)
        .await?
        .ok_or_else(|| AppError::BadRequest("Failed to load created task".into()))?;
    tx.commit().await?;
    Ok(Json(rec))
}

pub async fn update_task(
    State(state): State<Arc<AppState>>,
    Path((account_id, task_id)): Path<(i64, i64)>,
    Json(body): Json<TaskWrite>,
) -> Result<Json<TaskRecord>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    ensure_task_columns(&pool).await?;
    let list_id = resolve_list_id(&pool, body.task.list_id).await?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let existing = fetch_record(&mut *tx, task_id)
        .await?
        .ok_or_else(|| AppError::BadRequest("Task not found".into()))?;
    let (mut card, details) = body.into_parts(existing.card.details.clone())?;
    if card.uid.trim().is_empty() {
        card.uid = if existing.card.task.uid.trim().is_empty() {
            new_uid()
        } else {
            existing.card.task.uid.clone()
        };
    }
    card.list_id = Some(list_id);
    upsert_task(&mut *tx, Some(task_id), &card).await?;
    write_task_details(&mut tx, task_id, &details).await?;
    advance_recurrence(&mut tx, &existing, &card, &details).await?;
    let rec = fetch_record(&mut *tx, task_id)
        .await?
        .ok_or_else(|| AppError::BadRequest("Failed to load updated task".into()))?;
    tx.commit().await?;
    Ok(Json(rec))
}

pub async fn delete_task(
    State(state): State<Arc<AppState>>,
    Path((account_id, task_id)): Path<(i64, i64)>,
) -> Result<Json<Value>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    crate::calendar_routes::soft_or_hard_delete(&pool, "tasks", "task_id", task_id).await?;
    Ok(Json(json!({ "status": "success" })))
}

#[derive(Deserialize)]
pub struct ClearBody {
    #[serde(default)]
    pub task_ids: Vec<i64>,
}

/// Removes exactly the given completed tasks (one transaction). IDs that don't
/// exist or aren't completed are ignored, so out-of-scope tasks are never touched.
pub async fn clear_completed(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Json(body): Json<ClearBody>,
) -> Result<Json<Value>, AppError> {
    if body.task_ids.is_empty() {
        return Err(AppError::BadRequest("task_ids must not be empty".into()));
    }
    let pool = db::get_user_db_pool(&state, account_id).await?;
    let removed = clear_completed_ids(&pool, &body.task_ids).await?;
    Ok(Json(json!({ "status": "success", "removed": removed })))
}

async fn clear_completed_ids(pool: &SqlitePool, ids: &[i64]) -> Result<u64, sqlx::Error> {
    let now_ms = chrono::Utc::now().timestamp_millis();
    let mut tx = pool.begin().await?;
    let mut removed = 0;
    for id in ids {
        // Linked tasks are tombstoned (so the deletion syncs); local-only ones are dropped.
        removed += sqlx::query(
            "UPDATE tasks SET deleted = 1, dirty = 1, local_updated_ms = ? WHERE task_id = ? AND completed = 1 AND deleted = 0 AND remote_id IS NOT NULL AND remote_id <> ''",
        )
        .bind(now_ms)
        .bind(id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        removed += sqlx::query(
            "DELETE FROM tasks WHERE task_id = ? AND completed = 1 AND (remote_id IS NULL OR remote_id = '')",
        )
        .bind(id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    }
    tx.commit().await?;
    Ok(removed)
}

// ─────────────────────────── List handlers ───────────────────────────

pub async fn get_lists(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<Value>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    ensure_default_list(&pool).await?;

    let rows = sqlx::query(
        r#"
        SELECT l.list_id, l.name, l.color, l.is_default,
               (SELECT COUNT(*) FROM tasks t WHERE t.list_id = l.list_id AND t.completed = 0 AND t.deleted = 0) AS cnt
        FROM task_lists l
        ORDER BY l.is_default DESC, l.sort_order ASC, LOWER(l.name) ASC
        "#,
    )
    .fetch_all(&pool)
    .await?;

    let mut lists: Vec<TaskListSummary> = Vec::new();
    for r in &rows {
        lists.push(TaskListSummary {
            list_id: r.try_get("list_id").unwrap_or_default(),
            name: r.try_get("name").unwrap_or_default(),
            color: r.try_get("color").unwrap_or_default(),
            is_default: r.try_get::<i64, _>("is_default").unwrap_or(0) != 0,
            count: r.try_get("cnt").unwrap_or_default(),
        });
    }

    // Cross-cutting counters used by the sidebar's smart views.
    let now = chrono::Utc::now().timestamp_millis();
    let today_end = (now / DAY_MS) * DAY_MS + DAY_MS;
    let total: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM tasks WHERE completed = 0 AND deleted = 0")
            .fetch_one(&pool)
            .await
            .unwrap_or(0);
    let today: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM tasks WHERE completed = 0 AND deleted = 0 AND due_ms IS NOT NULL AND due_ms < ?")
            .bind(today_end)
            .fetch_one(&pool)
            .await
            .unwrap_or(0);
    let starred: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM tasks WHERE completed = 0 AND deleted = 0 AND starred = 1",
    )
    .fetch_one(&pool)
    .await
    .unwrap_or(0);

    Ok(Json(json!({
        "lists": lists,
        "total": total,
        "today": today,
        "starred": starred,
    })))
}

#[derive(Deserialize)]
pub struct ListBody {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
}

pub async fn create_list(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Json(body): Json<ListBody>,
) -> Result<Json<TaskListSummary>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    let name = body
        .name
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if name.is_empty() {
        return Err(AppError::BadRequest("List name is required".into()));
    }
    let color = sanitize_color(body.color.as_deref().unwrap_or("#8e44ad"));
    let res = sqlx::query(
        "INSERT INTO task_lists (name, color, is_default, sort_order) VALUES (?, ?, 0, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM task_lists))",
    )
    .bind(&name)
    .bind(&color)
    .execute(&pool)
    .await?;
    Ok(Json(TaskListSummary {
        list_id: res.last_insert_rowid(),
        name,
        color,
        is_default: false,
        count: 0,
    }))
}

pub async fn update_list(
    State(state): State<Arc<AppState>>,
    Path((account_id, list_id)): Path<(i64, i64)>,
    Json(body): Json<ListBody>,
) -> Result<Json<Value>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    if let Some(name) = body.name.as_deref().map(str::trim) {
        if !name.is_empty() {
            sqlx::query("UPDATE task_lists SET name = ? WHERE list_id = ?")
                .bind(name)
                .bind(list_id)
                .execute(&pool)
                .await?;
        }
    }
    if let Some(color) = body.color.as_deref() {
        sqlx::query("UPDATE task_lists SET color = ? WHERE list_id = ?")
            .bind(sanitize_color(color))
            .bind(list_id)
            .execute(&pool)
            .await?;
    }
    Ok(Json(json!({ "status": "success" })))
}

pub async fn delete_list(
    State(state): State<Arc<AppState>>,
    Path((account_id, list_id)): Path<(i64, i64)>,
) -> Result<Json<Value>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM task_lists")
        .fetch_one(&mut *tx)
        .await?;
    if count <= 1 {
        return Err(AppError::BadRequest(
            "You can't delete your only list.".into(),
        ));
    }
    sqlx::query("DELETE FROM tasks WHERE list_id = ?")
        .bind(list_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM task_lists WHERE list_id = ?")
        .bind(list_id)
        .execute(&mut *tx)
        .await?;
    let has_default: Option<i64> =
        sqlx::query_scalar("SELECT list_id FROM task_lists WHERE is_default = 1 LIMIT 1")
            .fetch_optional(&mut *tx)
            .await?;
    if has_default.is_none() {
        sqlx::query(
            "UPDATE task_lists SET is_default = 1 WHERE list_id = (SELECT list_id FROM task_lists ORDER BY list_id ASC LIMIT 1)",
        )
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(Json(json!({ "status": "success" })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn mail_links_survive_legacy_edits_and_filter_by_exact_message() {
        let directory = tempfile::tempdir().unwrap();
        std::fs::write(
            directory.path().join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let state = Arc::new(
            AppState::initialize(Some(directory.path().to_owned()))
                .await
                .unwrap(),
        );
        let pool = db::get_user_db_pool(&state, 1).await.unwrap();
        let list_id = ensure_default_list(&pool).await.unwrap();
        let legacy_id = upsert_task(
            &pool,
            None,
            &TaskCard {
                list_id: Some(list_id),
                title: "Legacy task".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        sqlx::query("ALTER TABLE tasks ADD COLUMN source_subject TEXT")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("UPDATE tasks SET source_subject = 'Legacy subject' WHERE task_id = ?")
            .bind(legacy_id)
            .execute(&pool)
            .await
            .unwrap();
        let migrations =
            futures_util::future::join_all((0..4).map(|_| ensure_task_columns(&pool))).await;
        for migration in migrations {
            migration.unwrap();
        }
        let legacy = fetch_record(&pool, legacy_id).await.unwrap().unwrap();
        assert_eq!(legacy.card.task.title, "Legacy task");
        assert_eq!(
            legacy.card.details.source_subject.as_deref(),
            Some("Legacy subject")
        );
        assert!(legacy.card.details.source_uid.is_none());

        let create = |mailbox| {
            create_task(
                State(state.clone()),
                Path(1),
                Json(
                    serde_json::from_value(json!({
                        "title": "Review", "source_mailbox": mailbox, "source_uid": "42",
                        "source_subject": "Proposal", "source_from": "ann@example.test",
                        "recurrence": "weekly"
                    }))
                    .unwrap(),
                ),
            )
        };
        let Json(inbox) = create("INBOX").await.unwrap();
        let Json(sent) = create("Sent").await.unwrap();
        let card = serde_json::to_value(&inbox.card).unwrap();
        assert_eq!(card["source_mailbox"], "INBOX");
        assert_eq!(card["source_uid"], "42");
        assert_eq!(card["source_subject"], "Proposal");
        assert_eq!(card["source_from"], "ann@example.test");
        assert_eq!(card["recurrence"], "weekly");
        let list = |uid: &str, mailbox: Option<&str>| {
            list_tasks(
                State(state.clone()),
                Path(1),
                Query(
                    serde_json::from_value(json!({
                        "source_uid": uid, "source_mailbox": mailbox
                    }))
                    .unwrap(),
                ),
            )
        };
        assert_eq!(list("42", None).await.unwrap().0.len(), 2);
        assert_eq!(list("42", Some("Sent")).await.unwrap().0[0].id, sent.id);
        assert!(list("42' OR 1=1 --", None).await.unwrap().0.is_empty());

        let update = |body: Value| {
            update_task(
                State(state.clone()),
                Path((1, inbox.id)),
                Json(serde_json::from_value(body).unwrap()),
            )
        };
        let Json(edited) = update(json!({"title": "Revised"})).await.unwrap();
        assert_eq!(edited.card.task.title, "Revised");
        assert_eq!(edited.card.details.source_uid.as_deref(), Some("42"));
        assert_eq!(edited.card.details.recurrence.as_deref(), Some("weekly"));
        let invalid = update(json!({"title": "Revised", "recurrence": "hourly"})).await;
        assert!(matches!(invalid, Err(AppError::BadRequest(_))));
        let Json(detached) = update(json!({
            "title": "Revised", "source_uid": null, "source_mailbox": null,
            "source_from": null, "source_subject": null, "recurrence": null
        }))
        .await
        .unwrap();
        assert!(detached.card.details.recurrence.is_none());
        assert!(list("42", Some("INBOX")).await.unwrap().0.is_empty());
        let deleted = delete_task(State(state.clone()), Path((1, sent.id)))
            .await
            .unwrap();
        assert_eq!(deleted.0["status"], "success");
        assert!(list("42", None).await.unwrap().0.is_empty());
    }

    #[test]
    fn recurring_due_dates_preserve_wall_time_and_clamp_short_months() {
        let today = NaiveDate::from_ymd_opt(2026, 12, 31).unwrap();
        for (due, rule, next) in [
            ("", "daily", "2027-01-01"),
            ("2028-02-28", "daily", "2028-02-29"),
            ("2026-12-31", "weekly", "2027-01-07"),
            ("2026-01-31T08:15", "monthly", "2026-02-28T08:15"),
            ("2028-01-31T08:15:30", "monthly", "2028-02-29T08:15:30"),
        ] {
            assert_eq!(next_task_due(due, rule, today).as_deref(), Some(next));
        }
    }

    #[tokio::test]
    async fn recurring_completion_spawns_once_and_preserves_local_mail_links() {
        let directory = tempfile::tempdir().unwrap();
        std::fs::write(
            directory.path().join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let state = Arc::new(
            AppState::initialize(Some(directory.path().to_owned()))
                .await
                .unwrap(),
        );
        let pool = db::get_user_db_pool(&state, 1).await.unwrap();
        let new_card = json!({
            "title": "Review", "due": "2026-01-31T08:15", "hasDueTime": true,
            "source_mailbox": "INBOX", "source_uid": "42", "recurrence": "monthly",
            "subtasks": [{"title": "Parent", "done": true, "googleId": "remote-parent",
                          "children": [{"title": "Child", "done": true}]}]
        });
        let Json(first) = create_task(
            State(state.clone()),
            Path(1),
            Json(serde_json::from_value(new_card.clone()).unwrap()),
        )
        .await
        .unwrap();
        let update = |completed| {
            let mut body = new_card.clone();
            body.as_object_mut().unwrap().remove("recurrence");
            body["completed"] = json!(completed);
            update_task(
                State(state.clone()),
                Path((1, first.id)),
                Json(serde_json::from_value(body).unwrap()),
            )
        };
        let (one, two) = tokio::join!(update(true), update(true));
        assert!(one.unwrap().0.card.task.completed);
        assert!(two.unwrap().0.card.task.completed);
        assert!(!update(false).await.unwrap().0.card.task.completed);
        assert!(update(true).await.unwrap().0.card.task.completed);

        let open_ids = || async {
            sqlx::query_scalar::<_, i64>("SELECT task_id FROM tasks WHERE completed = 0")
                .fetch_all(&pool)
                .await
                .unwrap()
        };
        let ids = open_ids().await;
        assert_eq!(ids.len(), 1);
        let next = fetch_record(&pool, ids[0]).await.unwrap().unwrap();
        assert_ne!(next.card.task.uid, first.card.task.uid);
        assert_eq!(next.card.task.due, "2026-02-28T08:15");
        assert!(next.card.task.has_due_time);
        assert_eq!(next.card.task.list_id, first.card.task.list_id);
        assert_eq!(next.card.details.source_uid.as_deref(), Some("42"));
        assert_eq!(next.card.details.recurrence.as_deref(), Some("monthly"));
        let subtask = &next.card.task.subtasks[0];
        assert!(!subtask.done && subtask.google_id.is_none() && !subtask.children[0].done);

        let mut remote = next.card.task;
        remote.completed = true;
        for version in [1, 2] {
            sync_write_task(&pool, Some(next.id), &remote, "remote", None, version)
                .await
                .unwrap();
        }
        let ids = open_ids().await;
        assert_eq!(ids.len(), 1);
        let successor = fetch_record(&pool, ids[0]).await.unwrap().unwrap();
        assert_eq!(successor.card.task.due, "2026-03-28T08:15");
        assert_eq!(successor.card.details.source_uid.as_deref(), Some("42"));
        let synced = fetch_record(&pool, next.id).await.unwrap().unwrap();
        assert_eq!(synced.card.details.source_uid.as_deref(), Some("42"));
    }

    #[tokio::test]
    async fn task_search_folds_turkish_case() {
        let directory =
            std::env::temp_dir().join(format!("guvercin-tasks-{}", rand::random::<u64>()));
        std::fs::create_dir(&directory).unwrap();
        std::fs::write(
            directory.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let state = Arc::new(AppState::initialize(Some(directory.clone())).await.unwrap());
        let pool = db::get_user_db_pool(&state, 1).await.unwrap();
        ensure_default_list(&pool).await.unwrap();
        let card = TaskCard {
            uid: "a".into(),
            list_id: Some(resolve_list_id(&pool, None).await.unwrap()),
            title: "IŞIK İşleri".into(),
            ..Default::default()
        };
        upsert_task(&pool, None, &card).await.unwrap();
        for (search, expected) in [("ışık", 1), ("işleri", 1), ("yok", 0)] {
            let query = ListQuery {
                list: None,
                completed: None,
                starred: None,
                search: Some(search.into()),
                source_uid: None,
                source_mailbox: None,
            };
            let Json(found) = list_tasks(State(state.clone()), Path(1), Query(query))
                .await
                .unwrap();
            assert_eq!(found.len(), expected, "{search}");
        }
        pool.close().await;
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn concurrent_default_list_resolution_and_task_completion_are_stable() {
        let dir =
            std::env::temp_dir().join(format!("guvercin-task-sync-{:016x}", rand::random::<u64>()));
        tokio::fs::create_dir(&dir).await.unwrap();
        tokio::fs::write(
            dir.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .await
        .unwrap();
        let state = AppState::initialize(Some(dir.clone())).await.unwrap();
        let pool = db::get_user_db_pool(&state, 1).await.unwrap();
        let defaults =
            futures_util::future::join_all((0..8).map(|_| ensure_default_list(&pool))).await;
        let list = defaults[0].as_ref().copied().unwrap();
        assert!(defaults.into_iter().all(|result| result.unwrap() == list));
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM task_lists")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(count, 1);

        let mut card = TaskCard {
            list_id: Some(list),
            completed: true,
            ..Default::default()
        };
        let id = sync_write_task(&pool, None, &card, "remote", Some("1"), 10)
            .await
            .unwrap();
        let old_completion = "2025-01-01T10:00:00Z";
        sqlx::query("UPDATE tasks SET completed_at = ? WHERE task_id = ?")
            .bind(old_completion)
            .bind(id)
            .execute(&pool)
            .await
            .unwrap();
        sync_write_task(&pool, Some(id), &card, "remote", Some("2"), 20)
            .await
            .unwrap();
        let completed_at = async || {
            sqlx::query_scalar::<_, Option<String>>(
                "SELECT completed_at FROM tasks WHERE task_id = ?",
            )
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap()
        };
        assert_eq!(completed_at().await.as_deref(), Some(old_completion));

        card.completed = false;
        sync_write_task(&pool, Some(id), &card, "remote", Some("3"), 30)
            .await
            .unwrap();
        assert!(completed_at().await.is_none());
        drop((state, pool));
        tokio::fs::remove_dir_all(dir).await.unwrap();
    }

    #[tokio::test]
    async fn clear_completed_only_removes_given_ids() {
        let directory =
            std::env::temp_dir().join(format!("guvercin-tasks-{}", rand::random::<u64>()));
        std::fs::create_dir(&directory).unwrap();
        std::fs::write(
            directory.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let state = Arc::new(AppState::initialize(Some(directory.clone())).await.unwrap());
        let pool = db::get_user_db_pool(&state, 1).await.unwrap();
        let other_pool = db::get_user_db_pool(&state, 2).await.unwrap();
        ensure_default_list(&pool).await.unwrap();
        ensure_default_list(&other_pool).await.unwrap();
        let list = resolve_list_id(&pool, None).await.unwrap();
        let other_list = resolve_list_id(&other_pool, None).await.unwrap();
        for (uid, done) in [("a", true), ("b", true), ("c", true), ("d", false)] {
            let card = TaskCard {
                uid: uid.into(),
                list_id: Some(list),
                title: uid.into(),
                completed: done,
                ..Default::default()
            };
            upsert_task(&pool, None, &card).await.unwrap();
        }
        // Remote-linked completed tasks: "r_in" is cleared (tombstoned), "r_out" stays untouched.
        for uid in ["r_in", "r_out"] {
            let card = TaskCard {
                uid: uid.into(),
                list_id: Some(list),
                title: uid.into(),
                completed: true,
                ..Default::default()
            };
            sync_write_task(&pool, None, &card, &format!("remote-{uid}"), None, 1_000)
                .await
                .unwrap();
        }
        // Completed task in another account with overlapping task_id must remain untouched.
        upsert_task(
            &other_pool,
            None,
            &TaskCard {
                uid: "other-acct".into(),
                list_id: Some(other_list),
                title: "other".into(),
                completed: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();

        let ids: Vec<(i64, String)> = sqlx::query_as("SELECT task_id, uid FROM tasks ORDER BY uid")
            .fetch_all(&pool)
            .await
            .unwrap();
        let id_of = |u: &str| ids.iter().find(|(_, x)| x == u).unwrap().0;
        // "d" is not completed, "c" and "r_out" are out of scope; duplicate "a" must count once.
        let Json(resp) = clear_completed(
            State(state.clone()),
            Path(1),
            Json(ClearBody {
                task_ids: vec![
                    id_of("a"),
                    id_of("a"),
                    id_of("b"),
                    id_of("d"),
                    id_of("r_in"),
                ],
            }),
        )
        .await
        .unwrap();
        assert_eq!(resp["status"], "success");
        assert_eq!(resp["removed"], 3);

        let visible: Vec<String> =
            sqlx::query_scalar("SELECT uid FROM tasks WHERE deleted = 0 ORDER BY uid")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(visible, vec!["c", "d", "r_out"]);
        let tombstoned: Vec<String> = sqlx::query_scalar(
            "SELECT uid FROM tasks WHERE deleted = 1 AND dirty = 1 ORDER BY uid",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(tombstoned, vec!["r_in"]);
        let other_left: Vec<String> =
            sqlx::query_scalar("SELECT uid FROM tasks WHERE deleted = 0 ORDER BY uid")
                .fetch_all(&other_pool)
                .await
                .unwrap();
        assert_eq!(other_left, vec!["other-acct"]);

        let empty = clear_completed(
            State(state.clone()),
            Path(1),
            Json(ClearBody { task_ids: vec![] }),
        )
        .await;
        assert!(empty.is_err());
        pool.close().await;
        other_pool.close().await;
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn delete_list_cannot_remove_last_list_even_concurrently() {
        let directory =
            std::env::temp_dir().join(format!("guvercin-tasks-{}", rand::random::<u64>()));
        std::fs::create_dir(&directory).unwrap();
        std::fs::write(
            directory.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let state = Arc::new(AppState::initialize(Some(directory.clone())).await.unwrap());
        let pool = db::get_user_db_pool(&state, 1).await.unwrap();
        let default_list = ensure_default_list(&pool).await.unwrap();

        // Deleting the only list must be rejected and leave it intact.
        let err = delete_list(State(state.clone()), Path((1, default_list)))
            .await
            .unwrap_err();
        assert!(matches!(err, AppError::BadRequest(_)));
        let remaining: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM task_lists")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(remaining, 1);

        // Add a second list and attach one task to each list.
        let Json(second) = create_list(
            State(state.clone()),
            Path(1),
            Json(ListBody {
                name: Some("Work".into()),
                color: Some("#27ae60".into()),
            }),
        )
        .await
        .unwrap();
        let second_list = second.list_id;

        upsert_task(
            &pool,
            None,
            &TaskCard {
                uid: "task-default".into(),
                list_id: Some(default_list),
                title: "Keep or delete A".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        upsert_task(
            &pool,
            None,
            &TaskCard {
                uid: "task-second".into(),
                list_id: Some(second_list),
                title: "Keep or delete B".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        // Concurrently deleting both lists must serialize via BEGIN IMMEDIATE so
        // exactly one succeeds, one fails with BadRequest, and the survivor is default.
        let (res_a, res_b) = tokio::join!(
            delete_list(State(state.clone()), Path((1, default_list))),
            delete_list(State(state.clone()), Path((1, second_list))),
        );
        let outcomes = [res_a.is_ok(), res_b.is_ok()];
        assert_eq!(
            outcomes.iter().filter(|&&ok| ok).count(),
            1,
            "exactly one concurrent delete_list must succeed"
        );
        for err in [res_a, res_b].into_iter().filter_map(Result::err) {
            assert!(matches!(err, AppError::BadRequest(_)));
        }

        let survivors: Vec<(i64, i64)> =
            sqlx::query_as("SELECT list_id, is_default FROM task_lists")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(survivors.len(), 1);
        let (survivor_id, is_default) = survivors[0];
        assert_eq!(is_default, 1, "surviving list must be marked default");

        let surviving_tasks: Vec<(i64, String)> =
            sqlx::query_as("SELECT list_id, uid FROM tasks WHERE deleted = 0")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(surviving_tasks.len(), 1);
        assert_eq!(surviving_tasks[0].0, survivor_id);

        // Deleting the last surviving list afterwards must also fail.
        let final_err = delete_list(State(state.clone()), Path((1, survivor_id)))
            .await
            .unwrap_err();
        assert!(matches!(final_err, AppError::BadRequest(_)));

        pool.close().await;
        std::fs::remove_dir_all(directory).unwrap();
    }
    #[tokio::test]
    async fn legacy_task_rows_return_the_indexed_display_fields() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        let row = sqlx::query(
            "SELECT 4 AS task_id, 2 AS list_id, 'İş' AS title, 'Not' AS notes,
            1 AS completed, 1 AS starred, 'broken' AS task_json",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        let record = row_to_record(&row);
        assert_eq!(record.card.task.title, "İş");
        assert_eq!(record.card.task.notes, "Not");
        assert!(record.card.task.completed && record.card.task.starred);
    }
}
