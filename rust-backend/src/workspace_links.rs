//! Account-local workspace storage. Initialize on the existing, unlocked account
//! pool before use. The caller owns account selection, source resolution (including
//! recurring occurrences), cancellation on lock and consent to sync a task.
//! There is no network access, mail scanning or provider write here.

use std::collections::HashSet;

use chrono::{NaiveDate, Utc};
use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sqlx::{Executor, FromRow, Row, Sqlite, SqliteConnection, SqlitePool, Transaction};

#[derive(Debug, thiserror::Error)]
pub enum WorkspaceError {
    #[error("an unlocked encrypted account is required")]
    Locked,
    #[error("unsupported workspace schema version {0}")]
    Schema(i64),
    #[error("invalid {0}")]
    Invalid(&'static str),
    #[error("record not found")]
    NotFound,
    #[error("revision conflict (current revision {0})")]
    Conflict(i64),
    #[error("random identifier generation failed")]
    Random,
    #[error(transparent)]
    Database(#[from] sqlx::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
}

use WorkspaceError::{Conflict, Invalid, NotFound};
type Result<T> = std::result::Result<T, WorkspaceError>;

const SCHEMA: &str = r#"
CREATE TABLE record_ref(
    ref TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('mail','event','task','contact','note')),
    locator TEXT NOT NULL CHECK(json_valid(locator) AND json_type(locator)='array'),
    state TEXT NOT NULL CHECK(state IN ('live','missing','ambiguous')),
    rev INTEGER NOT NULL DEFAULT 1 CHECK(rev > 0),
    UNIQUE(kind,locator)
) WITHOUT ROWID;
CREATE TABLE record_edge(
    a TEXT NOT NULL REFERENCES record_ref(ref),
    b TEXT NOT NULL REFERENCES record_ref(ref),
    relation TEXT NOT NULL CHECK(relation IN ('related','source','attendee','action')),
    created_ms INTEGER NOT NULL,
    PRIMARY KEY(a,b,relation), CHECK(a < b)
) WITHOUT ROWID;
CREATE INDEX edge_reverse ON record_edge(b,a,relation);
CREATE TABLE meeting_note(
    note_ref TEXT PRIMARY KEY REFERENCES record_ref(ref),
    event_ref TEXT NOT NULL UNIQUE REFERENCES record_ref(ref),
    agenda TEXT NOT NULL DEFAULT '',
    decisions TEXT NOT NULL DEFAULT '',
    lines TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(lines) AND json_type(lines)='array'),
    rev INTEGER NOT NULL CHECK(rev > 0),
    updated_ms INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE note_action(
    note_ref TEXT NOT NULL REFERENCES meeting_note(note_ref) ON DELETE CASCADE,
    line_id TEXT NOT NULL,
    task_ref TEXT NOT NULL REFERENCES record_ref(ref),
    PRIMARY KEY(note_ref,line_id)
) WITHOUT ROWID;
CREATE TABLE radar_item(
    mail_ref TEXT NOT NULL REFERENCES record_ref(ref),
    kind TEXT NOT NULL CHECK(kind IN ('receipt','renewal','trial')),
    item_key TEXT NOT NULL,
    amount_minor INTEGER, currency TEXT, due_day TEXT,
    source_span TEXT NOT NULL CHECK(json_valid(source_span) AND json_array_length(source_span)=3),
    source_hash TEXT NOT NULL, extractor_v INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('suggested','confirmed','dismissed','stale')),
    task_ref TEXT REFERENCES record_ref(ref),
    rev INTEGER NOT NULL DEFAULT 1 CHECK(rev > 0),
    PRIMARY KEY(mail_ref,kind,item_key),
    CHECK((amount_minor IS NULL) = (currency IS NULL))
) WITHOUT ROWID;
CREATE INDEX radar_due ON radar_item(status,due_day,kind);
"#;

// The cache reuses (folder,uid) across UIDVALIDITY changes. Invalidate the
// reference in the source transaction, keeping its edges and user decisions.
const MAIL_TRIGGERS: &str = r#"
CREATE INDEX mail_ref_lookup ON record_ref(json_extract(locator,'$[0]'),json_extract(locator,'$[1]'))
    WHERE kind='mail';
CREATE TRIGGER workspace_mail_delete AFTER DELETE ON local_mail_cache
BEGIN
    UPDATE record_ref SET state='missing', rev=rev+1
    WHERE kind='mail' AND state='live'
      AND json_extract(locator,'$[0]')=CASE WHEN lower(OLD.folder)='inbox' THEN 'INBOX' ELSE OLD.folder END
      AND json_extract(locator,'$[1]')=OLD.uid;
END;
CREATE TRIGGER workspace_mail_change
AFTER UPDATE OF uid,folder,uid_validity,message_id ON local_mail_cache
WHEN OLD.uid IS NOT NEW.uid OR OLD.folder IS NOT NEW.folder
  OR OLD.uid_validity IS NOT NEW.uid_validity OR OLD.message_id IS NOT NEW.message_id
BEGIN
    UPDATE record_ref SET state='missing', rev=rev+1
    WHERE kind='mail' AND state='live'
      AND json_extract(locator,'$[0]')=CASE WHEN lower(OLD.folder)='inbox' THEN 'INBOX' ELSE OLD.folder END
      AND json_extract(locator,'$[1]')=OLD.uid
      AND (OLD.uid IS NOT NEW.uid OR OLD.folder IS NOT NEW.folder
        OR json_extract(locator,'$[2]') IS NOT NEW.uid_validity
        OR (json_extract(locator,'$[3]') IS NOT NULL AND json_extract(locator,'$[3]') IS NOT NEW.message_id));
END;
"#;

async fn require_key(conn: &mut SqliteConnection) -> Result<()> {
    // The bundled SQLCipher returns a cipher page size only for a keyed
    // connection. cipher_version alone succeeds even on a plaintext profile.
    if sqlx::query("PRAGMA main.cipher_page_size")
        .fetch_optional(conn)
        .await?
        .is_none()
    {
        return Err(WorkspaceError::Locked);
    }
    Ok(())
}

async fn begin_write(pool: &SqlitePool) -> Result<Transaction<'static, Sqlite>> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    require_key(&mut tx).await?;
    ensure_v1(&mut tx).await?;
    Ok(tx)
}

async fn commit(pool: &SqlitePool, tx: Transaction<'_, Sqlite>) -> Result<()> {
    // Closing an account pool can race a writer waiting for the SQLite lock.
    if pool.is_closed() {
        return Err(WorkspaceError::Locked);
    }
    tx.commit().await?;
    Ok(())
}

async fn ensure_v1(conn: &mut SqliteConnection) -> Result<()> {
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS feature_schema(
            feature TEXT PRIMARY KEY, version INTEGER NOT NULL CHECK(version>0)
        ) WITHOUT ROWID",
    )
    .execute(&mut *conn)
    .await?;
    match sqlx::query_scalar::<_, i64>("SELECT version FROM feature_schema WHERE feature='links'")
        .fetch_optional(&mut *conn)
        .await?
    {
        Some(1) => return Ok(()),
        Some(v) => return Err(WorkspaceError::Schema(v)),
        None => {}
    }
    // RawSql::execute on a borrowed connection is not Send, which route handlers need.
    Executor::execute(&mut *conn, sqlx::raw_sql(SCHEMA)).await?;
    if sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='local_mail_cache')",
    )
    .fetch_one(&mut *conn)
    .await?
    {
        Executor::execute(&mut *conn, sqlx::raw_sql(MAIL_TRIGGERS)).await?;
    }
    sqlx::query("INSERT INTO feature_schema(feature,version) VALUES('links',1)")
        .execute(conn)
        .await?;
    Ok(())
}

pub async fn init_workspace_schema(pool: &SqlitePool) -> Result<()> {
    commit(pool, begin_write(pool).await?).await
}

fn random_id() -> Result<String> {
    let mut bytes = [0_u8; 16];
    OsRng
        .try_fill_bytes(&mut bytes)
        .map_err(|_| WorkspaceError::Random)?;
    Ok(hex::encode(bytes))
}

/// Stable identity from an account-local resolver. Only local imports can
/// have a live mail reference without a known UIDVALIDITY.
pub enum RecordKey<'a> {
    Mail {
        mailbox: &'a str,
        uid: &'a str,
        uid_validity: Option<u32>,
        message_id: Option<&'a str>,
    },
    Event {
        calendar_id: i64,
        uid: &'a str,
        original_ms: Option<i64>,
    },
    Task {
        list_id: i64,
        uid: &'a str,
    },
    Contact {
        address_book: Option<&'a str>,
        uid: &'a str,
    },
    Note {
        uuid: &'a str,
    },
}

impl RecordKey<'_> {
    fn locator(&self, state: &str) -> Result<(&'static str, String)> {
        use serde_json::to_string;
        match *self {
            Self::Mail {
                mailbox,
                uid,
                uid_validity,
                message_id,
            } => {
                let imported = uid.strip_prefix("local-import-").is_some_and(|id| {
                    id.bytes().all(|b| b.is_ascii_digit()) && id.parse::<i64>().is_ok_and(|n| n > 0)
                });
                if mailbox.trim().is_empty()
                    || uid.trim().is_empty()
                    || uid_validity == Some(0)
                    || (state == "live" && uid_validity.is_none() && !imported)
                {
                    return Err(Invalid("mail identity"));
                }
                let folder = if mailbox.eq_ignore_ascii_case("inbox") {
                    "INBOX"
                } else {
                    mailbox
                };
                Ok(("mail", to_string(&(folder, uid, uid_validity, message_id))?))
            }
            Self::Event {
                calendar_id,
                uid,
                original_ms,
            } if calendar_id > 0 && !uid.trim().is_empty() => {
                Ok(("event", to_string(&(calendar_id, uid, original_ms))?))
            }
            Self::Task { list_id, uid } if list_id > 0 && !uid.trim().is_empty() => {
                Ok(("task", to_string(&(list_id, uid))?))
            }
            Self::Contact { address_book, uid } if !uid.trim().is_empty() => {
                Ok(("contact", to_string(&(address_book, uid))?))
            }
            Self::Note { uuid } if !uuid.trim().is_empty() => Ok(("note", to_string(&[uuid])?)),
            _ => Err(Invalid("record identity")),
        }
    }
}

#[derive(Debug, Serialize, FromRow)]
pub struct RecordRef {
    #[serde(rename = "ref")]
    #[sqlx(rename = "ref")]
    pub id: String,
    pub kind: String,
    pub state: String,
    pub rev: i64,
}

async fn register(
    conn: &mut SqliteConnection,
    key: RecordKey<'_>,
    state: &str,
) -> Result<RecordRef> {
    if !matches!(state, "live" | "missing" | "ambiguous") {
        return Err(Invalid("state"));
    }
    let (kind, locator) = key.locator(state)?;
    Ok(sqlx::query_as(
        "INSERT INTO record_ref(ref,kind,locator,state) VALUES(?,?,?,?)
         ON CONFLICT(kind,locator) DO UPDATE SET
            rev=record_ref.rev+(record_ref.state<>excluded.state), state=excluded.state
         RETURNING ref,kind,state,rev",
    )
    .bind(random_id()?)
    .bind(kind)
    .bind(locator)
    .bind(state)
    .fetch_one(conn)
    .await?)
}

pub async fn upsert_record_ref(
    pool: &SqlitePool,
    key: RecordKey<'_>,
    state: &str,
) -> Result<RecordRef> {
    let mut tx = begin_write(pool).await?;
    let record = register(&mut tx, key, state).await?;
    commit(pool, tx).await?;
    Ok(record)
}

async fn live_kind(conn: &mut SqliteConnection, id: &str) -> Result<String> {
    sqlx::query_scalar("SELECT kind FROM record_ref WHERE ref=? AND state='live'")
        .bind(id)
        .fetch_optional(conn)
        .await?
        .ok_or(NotFound)
}

async fn insert_edge(
    conn: &mut SqliteConnection,
    left: &str,
    right: &str,
    relation: &str,
) -> Result<bool> {
    if left == right {
        return Err(Invalid("self link"));
    }
    let (a, b) = if left < right {
        (left, right)
    } else {
        (right, left)
    };
    let result = sqlx::query(
        "INSERT INTO record_edge(a,b,relation,created_ms) VALUES(?,?,?,?)
         ON CONFLICT(a,b,relation) DO NOTHING",
    )
    .bind(a)
    .bind(b)
    .bind(relation)
    .bind(Utc::now().timestamp_millis())
    .execute(conn)
    .await?;
    Ok(result.rows_affected() == 1)
}

/// Returns true only on the first insertion of this undirected relation.
pub async fn link_records(
    pool: &SqlitePool,
    left: &str,
    right: &str,
    relation: &str,
) -> Result<bool> {
    let mut tx = begin_write(pool).await?;
    let l = live_kind(&mut tx, left).await?;
    let r = live_kind(&mut tx, right).await?;
    let pair = if l < r {
        (l.as_str(), r.as_str())
    } else {
        (r.as_str(), l.as_str())
    };
    let valid = match relation {
        "related" => true,
        "source" => matches!(
            pair,
            ("event", "note") | ("event", "mail") | ("mail", "task")
        ),
        "attendee" => matches!(pair, ("contact", "event" | "note")),
        "action" => pair == ("note", "task"),
        _ => false,
    };
    if !valid {
        return Err(Invalid("relation"));
    }
    let created = insert_edge(&mut tx, left, right, relation).await?;
    commit(pool, tx).await?;
    Ok(created)
}

#[derive(Debug, Serialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct LinkedRecord {
    #[sqlx(flatten)]
    #[serde(flatten)]
    pub record: RecordRef,
    pub relation: String,
    pub created_ms: i64,
}

/// Include unresolved neighbors so their links remain visible.
pub async fn list_linked_records(pool: &SqlitePool, id: &str) -> Result<Vec<LinkedRecord>> {
    let mut conn = pool.acquire().await?;
    require_key(&mut conn).await?;
    Ok(sqlx::query_as(
        "SELECT r.ref,r.kind,r.state,r.rev,e.relation,e.created_ms
         FROM record_edge e JOIN record_ref r ON r.ref=e.b WHERE e.a=?1
         UNION ALL
         SELECT r.ref,r.kind,r.state,r.rev,e.relation,e.created_ms
         FROM record_edge e JOIN record_ref r ON r.ref=e.a WHERE e.b=?1
         ORDER BY created_ms DESC,ref,relation",
    )
    .bind(id)
    .fetch_all(&mut *conn)
    .await?)
}

#[derive(Serialize, Deserialize)]
pub struct NoteLine {
    pub id: String,
    pub text: String,
    pub done: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteDraft {
    pub expected_rev: i64,
    pub agenda: String,
    pub decisions: String,
    pub lines: Vec<NoteLine>,
}

#[derive(Debug, Serialize, FromRow)]
#[serde(rename_all = "camelCase")]
pub struct SavedNote {
    pub note_ref: String,
    pub rev: i64,
    pub updated_ms: i64,
}

/// Revision zero creates the unique note for this event or occurrence.
/// Action mappings survive edits, reordering and removal of individual lines.
pub async fn save_meeting_note(
    pool: &SqlitePool,
    event_ref: &str,
    draft: &NoteDraft,
) -> Result<SavedNote> {
    if draft.lines.len() > 200 || draft.expected_rev < 0 {
        return Err(Invalid("note"));
    }
    let mut ids = HashSet::new();
    let mut bytes = draft.agenda.len() + draft.decisions.len();
    for line in &draft.lines {
        if line.id.trim().is_empty() || !ids.insert(&line.id) {
            return Err(Invalid("line id"));
        }
        bytes += line.id.len() + line.text.len();
    }
    if bytes > 64 * 1024 {
        return Err(Invalid("note size"));
    }
    let lines = serde_json::to_string(&draft.lines)?;
    let mut tx = begin_write(pool).await?;
    if live_kind(&mut tx, event_ref).await? != "event" {
        return Err(Invalid("event ref"));
    }
    let current = sqlx::query_as::<_, (String, i64)>(
        "SELECT note_ref,rev FROM meeting_note WHERE event_ref=?",
    )
    .bind(event_ref)
    .fetch_optional(&mut *tx)
    .await?;
    let rev = current.as_ref().map_or(0, |(_, rev)| *rev);
    if rev != draft.expected_rev {
        return Err(Conflict(rev));
    }
    let note_ref = match current {
        Some((id, _)) => id,
        None => {
            let uuid = random_id()?;
            register(&mut tx, RecordKey::Note { uuid: &uuid }, "live")
                .await?
                .id
        }
    };
    let saved = sqlx::query_as(
        "INSERT INTO meeting_note(note_ref,event_ref,agenda,decisions,lines,rev,updated_ms)
         VALUES(?,?,?,?,?,1,?)
         ON CONFLICT(event_ref) DO UPDATE SET agenda=excluded.agenda,
           decisions=excluded.decisions, lines=excluded.lines, updated_ms=excluded.updated_ms,
           rev=meeting_note.rev+1 WHERE meeting_note.rev=?
         RETURNING note_ref,rev,updated_ms",
    )
    .bind(&note_ref)
    .bind(event_ref)
    .bind(&draft.agenda)
    .bind(&draft.decisions)
    .bind(lines)
    .bind(Utc::now().timestamp_millis())
    .bind(draft.expected_rev)
    .fetch_one(&mut *tx)
    .await?;
    insert_edge(&mut tx, event_ref, &note_ref, "source").await?;
    commit(pool, tx).await?;
    Ok(saved)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionTask {
    pub task_ref: String,
    pub created: bool,
}

/// Create a task from just the selected line. The account's task tables must
/// already exist. due_ms follows the task store's naive wall-clock convention.
/// A retry returns the original reference even after an edit or task deletion.
pub async fn link_note_action_to_task(
    pool: &SqlitePool,
    note_ref: &str,
    line_id: &str,
    expected_rev: i64,
    list_id: i64,
    due_ms: Option<i64>,
) -> Result<ActionTask> {
    let mut tx = begin_write(pool).await?;
    if let Some(task_ref) =
        sqlx::query_scalar("SELECT task_ref FROM note_action WHERE note_ref=? AND line_id=?")
            .bind(note_ref)
            .bind(line_id)
            .fetch_optional(&mut *tx)
            .await?
    {
        commit(pool, tx).await?;
        return Ok(ActionTask {
            task_ref,
            created: false,
        });
    }
    let (rev, lines) = sqlx::query_as::<_, (i64, String)>(
        "SELECT n.rev,n.lines FROM meeting_note n JOIN record_ref r ON r.ref=n.note_ref
         WHERE n.note_ref=? AND r.kind='note' AND r.state='live'",
    )
    .bind(note_ref)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(NotFound)?;
    if rev != expected_rev {
        return Err(Conflict(rev));
    }
    let line = serde_json::from_str::<Vec<NoteLine>>(&lines)?
        .into_iter()
        .find(|l| l.id == line_id)
        .ok_or(NotFound)?;
    let title = line.text.trim();
    if title.is_empty() {
        return Err(Invalid("task title"));
    }
    let due = match due_ms {
        None => String::new(),
        Some(ms) if ms % 60_000 == 0 => chrono::DateTime::from_timestamp_millis(ms)
            .ok_or(Invalid("due time"))?
            .format("%Y-%m-%dT%H:%M")
            .to_string(),
        Some(_) => return Err(Invalid("due time")),
    };
    let uid = format!("guvercin-task-{}", random_id()?);
    // Match todo_routes' TaskCard and indexed columns. Never include the
    // agenda, decisions, other lines, or any provider invite fields.
    let card = serde_json::json!({
        "uid": uid, "listId": list_id, "title": title, "notes": "",
        "due": due, "hasDueTime": due_ms.is_some(), "priority": "none",
        "completed": false, "starred": false, "subtasks": []
    });
    let inserted = sqlx::query(
        "INSERT INTO tasks(list_id,uid,title,notes,due_ms,has_due_time,
                           position,task_json,dirty,local_updated_ms)
         SELECT list_id,?,?,'',?,?,(SELECT COALESCE(MAX(position),0)+1 FROM tasks),?,1,?
         FROM task_lists WHERE list_id=?",
    )
    .bind(&uid)
    .bind(title)
    .bind(due_ms)
    .bind(due_ms.is_some())
    .bind(card.to_string())
    .bind(Utc::now().timestamp_millis())
    .bind(list_id)
    .execute(&mut *tx)
    .await?;
    if inserted.rows_affected() != 1 {
        return Err(NotFound);
    }
    let task_ref = register(&mut tx, RecordKey::Task { list_id, uid: &uid }, "live")
        .await?
        .id;
    sqlx::query("INSERT INTO note_action(note_ref,line_id,task_ref) VALUES(?,?,?)")
        .bind(note_ref)
        .bind(line_id)
        .bind(&task_ref)
        .execute(&mut *tx)
        .await?;
    insert_edge(&mut tx, note_ref, &task_ref, "action").await?;
    commit(pool, tx).await?;
    Ok(ActionTask {
        task_ref,
        created: true,
    })
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RadarItem {
    pub mail_ref: String,
    pub kind: String,
    pub item_key: String,
    pub amount_minor: Option<i64>,
    pub currency: Option<String>,
    /// ISO calendar date (YYYY-MM-DD), independent of the system time zone.
    pub due_day: Option<String>,
    pub source_span: (String, i64, i64),
    pub source_hash: String,
    pub extractor_v: i64,
    pub status: String,
    pub task_ref: Option<String>,
    /// Expected revision on write. Use zero for a new item.
    pub rev: i64,
}

impl RadarItem {
    fn validate(&self) -> Result<()> {
        let (field, start, end) = &self.source_span;
        if field.trim().is_empty()
            || *start < 0
            || end <= start
            || *end > 256 * 1024
            || self.source_hash.trim().is_empty()
            || self.extractor_v <= 0
        {
            return Err(Invalid("source"));
        }
        if self.item_key.trim().is_empty()
            || self.rev < 0
            || !matches!(self.kind.as_str(), "receipt" | "renewal" | "trial")
            || !matches!(
                self.status.as_str(),
                "suggested" | "confirmed" | "dismissed" | "stale"
            )
        {
            return Err(Invalid("radar item"));
        }
        if self.amount_minor.is_some() != self.currency.is_some()
            || self
                .currency
                .as_ref()
                .is_some_and(|c| c.len() != 3 || !c.bytes().all(|b| b.is_ascii_uppercase()))
        {
            return Err(Invalid("currency"));
        }
        if let Some(day) = &self.due_day {
            let date = day.parse::<NaiveDate>().map_err(|_| Invalid("due day"))?;
            if day.len() != 10 || date.to_string() != *day {
                return Err(Invalid("due day"));
            }
        }
        Ok(())
    }

    fn read(row: &sqlx::sqlite::SqliteRow) -> Result<Self> {
        Ok(Self {
            mail_ref: row.try_get("mail_ref")?,
            kind: row.try_get("kind")?,
            item_key: row.try_get("item_key")?,
            amount_minor: row.try_get("amount_minor")?,
            currency: row.try_get("currency")?,
            due_day: row.try_get("due_day")?,
            source_span: serde_json::from_str(row.try_get("source_span")?)?,
            source_hash: row.try_get("source_hash")?,
            extractor_v: row.try_get("extractor_v")?,
            status: row.try_get("status")?,
            task_ref: row.try_get("task_ref")?,
            rev: row.try_get("rev")?,
        })
    }
}

/// Returns the stored revision. A rescan cannot replace a user decision with
/// a suggestion. Only show a source span if its hash still matches the text.
pub async fn upsert_radar_item(pool: &SqlitePool, item: &RadarItem) -> Result<i64> {
    item.validate()?;
    let mut tx = begin_write(pool).await?;
    if live_kind(&mut tx, &item.mail_ref).await? != "mail" {
        return Err(Invalid("mail ref"));
    }
    if let Some(task) = &item.task_ref {
        if live_kind(&mut tx, task).await? != "task" {
            return Err(Invalid("task ref"));
        }
    }
    let current = sqlx::query_as::<_, (i64, String)>(
        "SELECT rev,status FROM radar_item WHERE mail_ref=? AND kind=? AND item_key=?",
    )
    .bind(&item.mail_ref)
    .bind(&item.kind)
    .bind(&item.item_key)
    .fetch_optional(&mut *tx)
    .await?;
    let (rev, status) = current.unwrap_or_default();
    if matches!(status.as_str(), "confirmed" | "dismissed")
        && matches!(item.status.as_str(), "suggested" | "stale")
    {
        commit(pool, tx).await?;
        return Ok(rev);
    }
    if rev != item.rev {
        return Err(Conflict(rev));
    }
    let saved = sqlx::query_scalar(
        "INSERT INTO radar_item(mail_ref,kind,item_key,amount_minor,currency,due_day,
            source_span,source_hash,extractor_v,status,task_ref)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(mail_ref,kind,item_key) DO UPDATE SET
            amount_minor=excluded.amount_minor,currency=excluded.currency,due_day=excluded.due_day,
            source_span=excluded.source_span,source_hash=excluded.source_hash,
            extractor_v=excluded.extractor_v,status=excluded.status,task_ref=excluded.task_ref,
            rev=radar_item.rev+1 WHERE radar_item.rev=?
         RETURNING rev",
    )
    .bind(&item.mail_ref)
    .bind(&item.kind)
    .bind(&item.item_key)
    .bind(item.amount_minor)
    .bind(item.currency.as_deref())
    .bind(item.due_day.as_deref())
    .bind(serde_json::to_string(&item.source_span)?)
    .bind(&item.source_hash)
    .bind(item.extractor_v)
    .bind(&item.status)
    .bind(item.task_ref.as_deref())
    .bind(item.rev)
    .fetch_one(&mut *tx)
    .await?;
    commit(pool, tx).await?;
    Ok(saved)
}

/// Inclusive local calendar days, earliest first. Undated items, stale
/// suggestions, dismissed items and unresolved sources stay out of the list.
pub async fn list_upcoming_radar_items(
    pool: &SqlitePool,
    from: NaiveDate,
    through: NaiveDate,
    limit: u32,
) -> Result<Vec<RadarItem>> {
    if from > through || !(1..=100).contains(&limit) {
        return Err(Invalid("radar range"));
    }
    let mut conn = pool.acquire().await?;
    require_key(&mut conn).await?;
    sqlx::query(
        "SELECT i.* FROM radar_item i JOIN record_ref r ON r.ref=i.mail_ref
         WHERE i.status IN ('suggested','confirmed') AND i.due_day BETWEEN ? AND ?
           AND r.kind='mail' AND r.state='live'
         ORDER BY i.due_day,i.kind,i.mail_ref,i.item_key LIMIT ?",
    )
    .bind(from.to_string())
    .bind(through.to_string())
    .bind(i64::from(limit))
    .fetch_all(&mut *conn)
    .await?
    .iter()
    .map(RadarItem::read)
    .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};

    async fn memory() -> Result<SqlitePool> {
        let options = SqliteConnectOptions::new()
            .filename(":memory:")
            .foreign_keys(true)
            .pragma("key", "'workspace-test'");
        Ok(SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await?)
    }

    async fn account() -> Result<SqlitePool> {
        let pool = memory().await?;
        // Only the columns used from the account schema in db.rs.
        sqlx::raw_sql(
            "CREATE TABLE local_mail_cache(uid TEXT,folder TEXT,uid_validity INTEGER,
                message_id TEXT,UNIQUE(uid,folder));
             CREATE TABLE task_lists(list_id INTEGER PRIMARY KEY);
             INSERT INTO task_lists VALUES(7);
             CREATE TABLE tasks(task_id INTEGER PRIMARY KEY, list_id INTEGER REFERENCES task_lists,
                uid TEXT, title TEXT, notes TEXT, due_ms INTEGER, has_due_time INTEGER,
                position INTEGER, task_json TEXT, dirty INTEGER, local_updated_ms INTEGER);",
        )
        .execute(&pool)
        .await?;
        init_workspace_schema(&pool).await?;
        Ok(pool)
    }

    fn event(original_ms: Option<i64>) -> RecordKey<'static> {
        RecordKey::Event {
            calendar_id: 1,
            uid: "event",
            original_ms,
        }
    }

    fn mail(mailbox: &str, uid_validity: Option<u32>) -> RecordKey<'_> {
        RecordKey::Mail {
            mailbox,
            uid: "42",
            uid_validity,
            message_id: None,
        }
    }

    fn draft() -> NoteDraft {
        NoteDraft {
            expected_rev: 0,
            agenda: "private agenda".into(),
            decisions: "private decisions".into(),
            lines: vec![
                NoteLine {
                    id: "a".into(),
                    text: "Send quote".into(),
                    done: false,
                },
                NoteLine {
                    id: "b".into(),
                    text: "private follow-up".into(),
                    done: false,
                },
            ],
        }
    }

    #[tokio::test]
    async fn schema_is_repeatable_and_rejects_future_versions() -> Result<()> {
        let pool = memory().await?;
        init_workspace_schema(&pool).await?;
        init_workspace_schema(&pool).await?;
        let tables: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN
             ('meeting_note','note_action','record_ref','record_edge','radar_item')",
        )
        .fetch_one(&pool)
        .await?;
        assert_eq!(tables, 5);
        sqlx::query("UPDATE feature_schema SET version=2 WHERE feature='links'")
            .execute(&pool)
            .await?;
        assert!(matches!(
            upsert_record_ref(&pool, event(None), "live").await,
            Err(WorkspaceError::Schema(2))
        ));
        Ok(())
    }

    #[tokio::test]
    async fn plaintext_is_rejected_and_failed_migration_rolls_back() -> Result<()> {
        let plain = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await?;
        assert!(matches!(
            init_workspace_schema(&plain).await,
            Err(WorkspaceError::Locked)
        ));
        let pool = memory().await?;
        sqlx::query("CREATE TABLE note_action(dummy TEXT)")
            .execute(&pool)
            .await?;
        assert!(init_workspace_schema(&pool).await.is_err());
        let left: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM sqlite_schema WHERE name IN ('feature_schema','record_ref')",
        )
        .fetch_one(&pool)
        .await?;
        assert_eq!(left, 0);
        Ok(())
    }

    #[tokio::test]
    async fn canonical_edges_are_bidirectional_and_account_local() -> Result<()> {
        let pool = account().await?;
        let a = upsert_record_ref(&pool, event(None), "live").await?.id;
        let b = upsert_record_ref(&pool, mail("inbox", Some(4)), "live")
            .await?
            .id;
        let again = upsert_record_ref(&pool, mail("INBOX", Some(4)), "live").await?;
        assert_eq!(again.id, b);
        assert_eq!(again.rev, 1);
        assert_eq!(a.len(), 32);
        assert!(a
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        assert!(link_records(&pool, &a, &b, "source").await?);
        assert!(!link_records(&pool, &b, &a, "source").await?);
        for (id, other) in [(&a, &b), (&b, &a)] {
            let links = list_linked_records(&pool, id).await?;
            assert_eq!(links.len(), 1);
            assert_eq!(&links[0].record.id, other);
            assert_eq!(links[0].relation, "source");
        }
        assert!(link_records(&pool, &a, &a, "related").await.is_err());
        assert!(link_records(&pool, &a, &b, "action").await.is_err());
        assert!(
            sqlx::query("INSERT INTO record_edge SELECT b,a,'related',0 FROM record_edge")
                .execute(&pool)
                .await
                .is_err()
        );
        assert!(link_records(&pool, &b, &a, "related").await?);
        assert_eq!(list_linked_records(&pool, &b).await?.len(), 2);
        let other_pool = account().await?;
        let other = upsert_record_ref(&other_pool, mail("INBOX", Some(4)), "live").await?;
        assert!(matches!(
            link_records(&other_pool, &other.id, &a, "related").await,
            Err(NotFound)
        ));
        Ok(())
    }

    #[tokio::test]
    async fn task_identity_includes_the_list_and_state_changes_keep_the_ref() -> Result<()> {
        let pool = account().await?;
        let task = |list_id| RecordKey::Task {
            list_id,
            uid: "shared",
        };
        let first = upsert_record_ref(&pool, task(7), "live").await?;
        let other = upsert_record_ref(&pool, task(8), "live").await?;
        assert_ne!(first.id, other.id);
        let ambiguous = upsert_record_ref(&pool, task(7), "ambiguous").await?;
        assert_eq!(ambiguous.id, first.id);
        assert_eq!(ambiguous.rev, 2);
        assert!(matches!(
            link_records(&pool, &first.id, &other.id, "related").await,
            Err(NotFound)
        ));
        Ok(())
    }

    #[tokio::test]
    async fn reused_uid_or_deleted_mail_does_not_retarget_links() -> Result<()> {
        let pool = account().await?;
        sqlx::query("INSERT INTO local_mail_cache VALUES('42','INBOX',4,NULL)")
            .execute(&pool)
            .await?;
        assert!(upsert_record_ref(&pool, mail("INBOX", None), "live")
            .await
            .is_err());
        let old = upsert_record_ref(&pool, mail("INBOX", Some(4)), "live").await?;
        let e = upsert_record_ref(&pool, event(None), "live").await?;
        link_records(&pool, &old.id, &e.id, "related").await?;
        sqlx::query("UPDATE local_mail_cache SET uid_validity=5")
            .execute(&pool)
            .await?;
        let new = upsert_record_ref(&pool, mail("INBOX", Some(5)), "live").await?;
        assert_ne!(old.id, new.id);
        assert!(list_linked_records(&pool, &new.id).await?.is_empty());
        let links = list_linked_records(&pool, &e.id).await?;
        assert_eq!(links[0].record.state, "missing");
        assert_eq!(links[0].record.rev, 2);
        link_records(&pool, &new.id, &e.id, "related").await?;
        sqlx::query("DELETE FROM local_mail_cache")
            .execute(&pool)
            .await?;
        assert!(list_linked_records(&pool, &e.id)
            .await?
            .iter()
            .all(|l| l.record.state == "missing"));
        Ok(())
    }

    #[tokio::test]
    async fn notes_use_compare_and_swap_per_occurrence() -> Result<()> {
        let pool = account().await?;
        let series = upsert_record_ref(&pool, event(None), "live").await?;
        let occurrence = upsert_record_ref(&pool, event(Some(1234)), "live").await?;
        let mut edit = draft();
        let first = save_meeting_note(&pool, &series.id, &edit).await?;
        assert_eq!(first.rev, 1);
        assert!(matches!(
            save_meeting_note(&pool, &series.id, &edit).await,
            Err(Conflict(1))
        ));
        let other = save_meeting_note(&pool, &occurrence.id, &edit).await?;
        assert_ne!(first.note_ref, other.note_ref);
        edit.expected_rev = 1;
        edit.agenda = "revised".into();
        let second = save_meeting_note(&pool, &series.id, &edit).await?;
        assert_eq!(first.note_ref, second.note_ref);
        assert_eq!(second.rev, 2);
        edit.agenda = "lost update".into();
        assert!(matches!(
            save_meeting_note(&pool, &series.id, &edit).await,
            Err(Conflict(2))
        ));
        let stored: String = sqlx::query_scalar("SELECT agenda FROM meeting_note WHERE note_ref=?")
            .bind(&first.note_ref)
            .fetch_one(&pool)
            .await?;
        assert_eq!(stored, "revised");
        assert_eq!(list_linked_records(&pool, &series.id).await?.len(), 1);
        Ok(())
    }

    #[tokio::test]
    async fn note_limits_and_unique_line_ids_are_enforced() -> Result<()> {
        let pool = account().await?;
        let e = upsert_record_ref(&pool, event(None), "live").await?;
        let mut bad = draft();
        bad.lines[1].id = "a".into();
        assert!(matches!(
            save_meeting_note(&pool, &e.id, &bad).await,
            Err(Invalid("line id"))
        ));
        bad.lines.clear();
        bad.agenda = "ü".repeat(32769);
        assert!(matches!(
            save_meeting_note(&pool, &e.id, &bad).await,
            Err(Invalid("note size"))
        ));
        bad.agenda.clear();
        bad.lines = (0..201)
            .map(|i| NoteLine {
                id: i.to_string(),
                text: String::new(),
                done: false,
            })
            .collect();
        assert!(save_meeting_note(&pool, &e.id, &bad).await.is_err());
        Ok(())
    }

    #[tokio::test]
    async fn retries_edits_and_deletion_never_duplicate_a_task() -> Result<()> {
        let pool = account().await?;
        let e = upsert_record_ref(&pool, event(None), "live").await?;
        let mut edit = draft();
        let note = save_meeting_note(&pool, &e.id, &edit).await?.note_ref;
        let create = || link_note_action_to_task(&pool, &note, "a", 1, 7, Some(60_000));
        let (one, two) = tokio::join!(create(), create());
        let (one, two) = (one?, two?);
        assert_ne!(one.created, two.created);
        assert_eq!(one.task_ref, two.task_ref);
        let tasks: Vec<(String, String, i64)> =
            sqlx::query_as("SELECT title,task_json,dirty FROM tasks")
                .fetch_all(&pool)
                .await?;
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].0, "Send quote");
        assert!(!tasks[0].1.contains("private"));
        assert_eq!(tasks[0].2, 1);
        assert!(list_linked_records(&pool, &note)
            .await?
            .iter()
            .any(|l| l.relation == "action" && l.record.id == one.task_ref));
        edit.expected_rev = 1;
        edit.lines[0].text = "Renamed".into();
        save_meeting_note(&pool, &e.id, &edit).await?;
        sqlx::query("DELETE FROM tasks").execute(&pool).await?;
        let retry = create().await?;
        assert!(!retry.created);
        assert_eq!(one.task_ref, retry.task_ref);
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM tasks")
                .fetch_one(&pool)
                .await?,
            0
        );
        Ok(())
    }

    #[tokio::test]
    async fn action_failures_leave_no_task_or_mapping() -> Result<()> {
        let pool = account().await?;
        let e = upsert_record_ref(&pool, event(None), "live").await?;
        let note = save_meeting_note(&pool, &e.id, &draft()).await?.note_ref;
        assert!(matches!(
            link_note_action_to_task(&pool, &note, "a", 0, 7, None).await,
            Err(Conflict(1))
        ));
        assert!(matches!(
            link_note_action_to_task(&pool, &note, "x", 1, 7, None).await,
            Err(NotFound)
        ));
        assert!(matches!(
            link_note_action_to_task(&pool, &note, "a", 1, 99, None).await,
            Err(NotFound)
        ));
        sqlx::query(
            "CREATE TRIGGER fail_action BEFORE INSERT ON record_edge WHEN NEW.relation='action'
             BEGIN SELECT RAISE(ABORT,'forced edge failure'); END",
        )
        .execute(&pool)
        .await?;
        assert!(matches!(
            link_note_action_to_task(&pool, &note, "a", 1, 7, None).await,
            Err(WorkspaceError::Database(_))
        ));
        let counts: (i64, i64, i64) = sqlx::query_as(
            "SELECT (SELECT count(*) FROM tasks), (SELECT count(*) FROM note_action),
                    (SELECT count(*) FROM record_ref WHERE kind='task')",
        )
        .fetch_one(&pool)
        .await?;
        assert_eq!(counts, (0, 0, 0));
        Ok(())
    }

    fn radar(mail_ref: &str, key: &str, day: &str, status: &str) -> RadarItem {
        RadarItem {
            mail_ref: mail_ref.into(),
            kind: "renewal".into(),
            item_key: key.into(),
            amount_minor: Some(124990),
            currency: Some("TRY".into()),
            due_day: Some(day.into()),
            source_span: ("body".into(), 0, 10),
            source_hash: "hash".into(),
            extractor_v: 1,
            status: status.into(),
            task_ref: None,
            rev: 0,
        }
    }

    #[tokio::test]
    async fn radar_is_ordered_bounded_and_preserves_user_decisions() -> Result<()> {
        let pool = account().await?;
        let m = upsert_record_ref(&pool, mail("INBOX", Some(4)), "live").await?;
        let from = NaiveDate::from_ymd_opt(2027, 1, 2).unwrap();
        let through = NaiveDate::from_ymd_opt(2027, 1, 5).unwrap();
        for (key, day, status) in [
            ("later", "2027-01-05", "suggested"),
            ("past", "2027-01-01", "confirmed"),
            ("future", "2027-01-06", "suggested"),
            ("hidden", "2027-01-03", "dismissed"),
            ("old", "2027-01-04", "stale"),
        ] {
            assert_eq!(
                upsert_radar_item(&pool, &radar(&m.id, key, day, status)).await?,
                1
            );
        }
        let mut item = radar(&m.id, "first", "2027-01-02", "suggested");
        item.rev = upsert_radar_item(&pool, &item).await?;
        item.status = "confirmed".into();
        item.amount_minor = Some(150000);
        assert_eq!(upsert_radar_item(&pool, &item).await?, 2);
        assert!(matches!(
            upsert_radar_item(&pool, &item).await,
            Err(Conflict(2))
        ));
        for key in ["first", "hidden"] {
            upsert_radar_item(&pool, &radar(&m.id, key, "2027-01-04", "suggested")).await?;
        }
        let items = list_upcoming_radar_items(&pool, from, through, 50).await?;
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].item_key, "first");
        assert_eq!(items[0].amount_minor, Some(150000));
        assert_eq!(items[0].status, "confirmed");
        assert_eq!(items[0].rev, 2);
        assert_eq!(items[1].item_key, "later");
        assert_eq!(
            list_upcoming_radar_items(&pool, from, through, 1)
                .await?
                .len(),
            1
        );
        upsert_record_ref(&pool, mail("INBOX", Some(4)), "missing").await?;
        assert!(list_upcoming_radar_items(&pool, from, through, 50)
            .await?
            .is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn radar_rejects_invalid_dates_incomplete_money_and_wrong_sources() -> Result<()> {
        let pool = account().await?;
        let m = upsert_record_ref(&pool, mail("INBOX", Some(4)), "live").await?;
        let mut item = radar(&m.id, "item", "2027-02-29", "suggested");
        assert!(matches!(
            upsert_radar_item(&pool, &item).await,
            Err(Invalid("due day"))
        ));
        item.due_day = None;
        item.amount_minor = None;
        assert!(matches!(
            upsert_radar_item(&pool, &item).await,
            Err(Invalid("currency"))
        ));
        item.currency = None;
        item.mail_ref = upsert_record_ref(&pool, event(None), "live").await?.id;
        assert!(matches!(
            upsert_radar_item(&pool, &item).await,
            Err(Invalid("mail ref"))
        ));
        Ok(())
    }
}
