//! Two-way sync between the local task store and a CalDAV server's to-do
//! collections (VTODO, RFC 5545 §3.6.2 over RFC 4791).
//!
//! Tasks ride on the same CalDAV account as the calendar — one URL, one username,
//! one password, stored by [`crate::caldav_sync`] and loaded here through
//! [`crate::caldav_sync::load_config`]. Discovery only differs in the component it
//! asks for (`VTODO` instead of `VEVENT`), so a server that keeps to-dos in their
//! own collection (Nextcloud "Tasks", iCloud Reminders) and a server that mixes
//! both in one calendar are handled the same way.
//!
//! Change detection is ETag-based, exactly like the events path: CalDAV has no
//! usable per-item `updated` timestamp. Local edits win over a changed remote (the
//! user just typed them), remote changes win when the local row is clean, and
//! deletions are conservative — confined to CalDAV-mirrored task lists so a
//! co-configured Google Tasks account is never disturbed.
//!
//! `TaskCard` carries two fields iCalendar has no home for — `starred` and
//! `subtasks` — so they travel in `X-GUVERCIN-*` properties. Other clients ignore
//! them; round-tripping through this app keeps them intact.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use axum::{
    extract::{Path, State},
    Json,
};
use reqwest::Url;
use serde_json::{json, Value};
use sqlx::{Row, SqlitePool};

use crate::{
    caldav_sync, calendar_routes as cal,
    dav::{self, DavConfig},
    db,
    db::AppState,
    error::AppError,
    sync_reconcile::{reconcile_orphan, LocalState, OrphanAction},
    todo_routes as todo,
};

// ─────────────────────────── VTODO ↔ TaskCard ───────────────────────────

const STARRED_PROP: &str = "X-GUVERCIN-STARRED";
const SUBTASKS_PROP: &str = "X-GUVERCIN-SUBTASKS";

/// iCalendar PRIORITY (1 = highest … 9 = lowest, 0 = undefined) → our buckets.
fn priority_from_ics(value: &str) -> &'static str {
    match value.trim().parse::<i64>().unwrap_or(0) {
        1..=4 => "high",
        5 => "medium",
        6..=9 => "low",
        _ => "none",
    }
}

fn priority_to_ics(priority: &str) -> Option<i64> {
    match priority {
        "high" => Some(1),
        "medium" => Some(5),
        "low" => Some(9),
        _ => None,
    }
}

fn ics_date_compact(iso: &str) -> String {
    iso.chars().filter(|c| c.is_ascii_digit()).collect()
}

/// Render a task's due date as an iCalendar DUE property, or `None` when unset.
/// Times are floating local, matching the event builder in `calendar_routes`.
fn due_property(card: &todo::TaskCard) -> Option<String> {
    let due = card.due.trim();
    if due.is_empty() {
        return None;
    }
    match due.split_once('T') {
        Some((date, time)) => {
            let d = ics_date_compact(date);
            let mut t: String = time.chars().filter(|c| c.is_ascii_digit()).collect();
            while t.len() < 6 {
                t.push('0');
            }
            t.truncate(6);
            if d.len() == 8 {
                Some(format!("DUE:{d}T{t}"))
            } else {
                None
            }
        }
        None => {
            let d = ics_date_compact(due);
            if d.len() == 8 {
                Some(format!("DUE;VALUE=DATE:{d}"))
            } else {
                None
            }
        }
    }
}

/// Build a single-VTODO iCalendar body for `card`.
pub fn card_to_vtodo(card: &todo::TaskCard) -> String {
    let mut out = String::new();
    out.push_str("BEGIN:VCALENDAR\r\n");
    out.push_str("VERSION:2.0\r\n");
    out.push_str("PRODID:-//guvercin//Tasks//EN\r\n");
    out.push_str("CALSCALE:GREGORIAN\r\n");
    out.push_str("BEGIN:VTODO\r\n");

    let uid = if card.uid.trim().is_empty() {
        new_uid()
    } else {
        card.uid.trim().to_string()
    };
    cal::fold_line(&mut out, &format!("UID:{}", cal::escape_text(&uid)));
    cal::fold_line(&mut out, &format!("DTSTAMP:{}", cal::ics_utc_now()));
    if !card.title.trim().is_empty() {
        cal::fold_line(
            &mut out,
            &format!("SUMMARY:{}", cal::escape_text(&card.title)),
        );
    }
    if !card.notes.trim().is_empty() {
        cal::fold_line(
            &mut out,
            &format!("DESCRIPTION:{}", cal::escape_text(&card.notes)),
        );
    }
    if let Some(due) = due_property(card) {
        cal::fold_line(&mut out, &due);
    }
    if let Some(p) = priority_to_ics(&card.priority) {
        cal::fold_line(&mut out, &format!("PRIORITY:{p}"));
    }
    if card.completed {
        cal::fold_line(&mut out, "STATUS:COMPLETED");
        cal::fold_line(&mut out, "PERCENT-COMPLETE:100");
        cal::fold_line(&mut out, &format!("COMPLETED:{}", cal::ics_utc_now()));
    } else {
        cal::fold_line(&mut out, "STATUS:NEEDS-ACTION");
    }
    if card.starred {
        cal::fold_line(&mut out, &format!("{STARRED_PROP}:1"));
    }
    if !card.subtasks.is_empty() {
        if let Ok(json) = serde_json::to_string(&card.subtasks) {
            cal::fold_line(
                &mut out,
                &format!("{SUBTASKS_PROP}:{}", cal::escape_text(&json)),
            );
        }
    }

    out.push_str("END:VTODO\r\n");
    out.push_str("END:VCALENDAR\r\n");
    out
}

/// Parse every VTODO in an iCalendar body into task cards.
pub fn parse_vtodos(input: &str) -> Vec<todo::TaskCard> {
    let mut out: Vec<todo::TaskCard> = Vec::new();
    let mut current: Option<todo::TaskCard> = None;
    let mut components = cal::IcsComponents::default();
    for line in cal::ics_unfold(input) {
        let Some(prop) = cal::parse_prop(&line) else {
            continue;
        };
        if prop.name == "BEGIN" {
            if components.begin(&prop.value, "VTODO") {
                current = Some(todo::TaskCard::default());
            }
            continue;
        }
        if prop.name == "END" {
            let Some(todo_ended) = components.end(&prop.value, "VTODO") else {
                return Vec::new();
            };
            if todo_ended {
                if let Some(card) = current.take() {
                    out.push(card);
                }
            }
            continue;
        }
        let Some(card) = current.as_mut().filter(|_| components.in_object("VTODO")) else {
            continue;
        };
        let value = prop.value.trim().to_string();
        match prop.name.as_str() {
            "UID" => card.uid = cal::unescape_text(&value),
            "SUMMARY" => card.title = cal::unescape_text(&value),
            "DESCRIPTION" => card.notes = cal::unescape_text(&value),
            "DUE" | "DTSTART" => {
                // DTSTART is a fallback: some clients only set a start date. Never
                // let it overwrite a real DUE.
                if prop.name == "DTSTART" && !card.due.is_empty() {
                    continue;
                }
                let is_date = prop
                    .params
                    .iter()
                    .any(|(k, v)| k == "VALUE" && v.eq_ignore_ascii_case("DATE"));
                if let Some((iso, date_only)) = cal::parse_ics_datetime(&value, is_date) {
                    card.due = iso;
                    card.has_due_time = !date_only;
                }
            }
            "PRIORITY" => card.priority = priority_from_ics(&value).to_string(),
            "STATUS" => {
                let v = value.to_uppercase();
                if v == "COMPLETED" {
                    card.completed = true;
                }
            }
            "PERCENT-COMPLETE" => {
                if value.trim().parse::<i64>().unwrap_or(0) >= 100 {
                    card.completed = true;
                }
            }
            "COMPLETED" => card.completed = true,
            _ if prop.name == STARRED_PROP => {
                let v = value.to_uppercase();
                card.starred = !(v.is_empty() || v == "0" || v == "FALSE");
            }
            _ if prop.name == SUBTASKS_PROP => {
                if let Ok(subs) =
                    serde_json::from_str::<Vec<todo::Subtask>>(&cal::unescape_text(&value))
                {
                    card.subtasks = subs;
                }
            }
            _ => {}
        }
    }
    if !components.is_empty() {
        return Vec::new();
    }
    out.retain(|c| {
        !c.uid.trim().is_empty() || !c.title.trim().is_empty() || !c.notes.trim().is_empty()
    });
    out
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

// ─────────────────────────── remote fetch ───────────────────────────

/// Fetch every VTODO in a collection. Unlike events there is no time window —
/// a to-do with no due date still matters, and lists stay small.
async fn fetch_todos(
    http: &reqwest::Client,
    cfg: &DavConfig,
    collection: &Url,
) -> Result<dav::CalendarReport, AppError> {
    const BODY: &str = r#"<?xml version="1.0" encoding="utf-8"?><c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VTODO"/></c:comp-filter></c:filter></c:calendar-query>"#;
    let resp = dav::dav_request(
        http,
        cfg,
        dav::report(),
        collection.as_str(),
        Some("1"),
        Some(dav::XML_CT),
        &[],
        Some(BODY.to_string()),
    )
    .await?;
    dav::calendar_report(resp, collection)
}

// ─────────────────────────── local rows ───────────────────────────

struct LocalRow {
    id: i64,
    remote_id: Option<String>,
    uid: String,
    etag: Option<String>,
    state: LocalState,
    card_json: String,
    list_id: i64,
}

fn parse_state(row: &sqlx::sqlite::SqliteRow) -> LocalState {
    let remote_id: Option<String> = row.try_get("remote_id").ok().flatten();
    LocalState {
        dirty: row.try_get::<i64, _>("dirty").unwrap_or(0) != 0,
        deleted: row.try_get::<i64, _>("deleted").unwrap_or(0) != 0,
        has_remote_id: remote_id.as_deref().map(|s| !s.is_empty()).unwrap_or(false),
        remote_updated_ms: row
            .try_get::<Option<i64>, _>("remote_updated_ms")
            .ok()
            .flatten()
            .unwrap_or(0),
        local_updated_ms: row
            .try_get::<Option<i64>, _>("local_updated_ms")
            .ok()
            .flatten()
            .unwrap_or(0),
    }
}

async fn ensure_collection_list(pool: &SqlitePool, col: &dav::Collection) -> Result<i64, AppError> {
    let href = col.url.as_str();
    if let Some(id) = sqlx::query_scalar("SELECT list_id FROM task_lists WHERE remote_id = ?")
        .bind(href)
        .fetch_optional(pool)
        .await?
    {
        return Ok(id);
    }

    for suffix in 1.. {
        let name = if suffix == 1 {
            format!("{} (CalDAV)", col.display_name)
        } else {
            format!("{} (CalDAV {suffix})", col.display_name)
        };
        let id = todo::ensure_named_list(pool, &name).await?;
        let updated = sqlx::query(
            "UPDATE task_lists SET remote_id = ? WHERE list_id = ?
             AND (remote_id IS NULL OR remote_id = '' OR remote_id = ?)",
        )
        .bind(href)
        .bind(id)
        .bind(href)
        .execute(pool)
        .await?;
        if updated.rows_affected() != 0 {
            return Ok(id);
        }
    }
    unreachable!("exhausted CalDAV list names")
}

// ─────────────────────────── sync ───────────────────────────

pub async fn sync_caldav_tasks(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<Value>, AppError> {
    let lock = state.workspace_sync_lock(account_id, "tasks").await;
    let _guard = lock.lock().await;
    let Some(cfg) = caldav_sync::load_config(&state, account_id).await? else {
        return Err(AppError::BadRequest(
            "CalDAV is not configured for this account.".into(),
        ));
    };
    let pool = db::get_user_db_pool(&state, account_id).await?;
    let http = dav::dav_client()?;
    Ok(Json(run_sync(&http, &cfg, &pool).await?))
}

/// One full reconcile pass. Split from the handler so it can be driven against a
/// stand-in server with a real (in-memory) task store — see the tests below.
async fn run_sync(
    http: &reqwest::Client,
    cfg: &DavConfig,
    pool: &SqlitePool,
) -> Result<Value, AppError> {
    // 1. Discover + mirror to-do collections as local task lists.
    let collections = dav::discover(http, cfg, &dav::TASK_CALENDARS).await?;
    if collections.is_empty() {
        return Err(AppError::BadRequest(
            "No task lists were found on that CalDAV server.".into(),
        ));
    }
    let mut verified_collections = HashSet::new();
    let mut col_by_local: HashMap<i64, Url> = HashMap::new();
    let mut remote = Vec::new();
    for col in &collections {
        let local_list = ensure_collection_list(pool, col).await?;
        col_by_local.insert(local_list, col.url.clone());
        let report = fetch_todos(http, cfg, &col.url).await?;
        let mut complete = report.complete;
        for item in report.items {
            let mut cards = parse_vtodos(&item.ics).into_iter();
            if let Some(mut card) = cards
                .next()
                .filter(|card| !card.uid.trim().is_empty() && cards.next().is_none())
            {
                card.list_id = Some(local_list);
                remote.push((local_list, &col.url, item, card));
            } else {
                complete = false;
            }
        }
        if complete {
            verified_collections.insert((local_list, &col.url));
        }
    }

    // 2. Load local tasks.
    let rows = sqlx::query(
        "SELECT task_id, list_id, task_json, uid, remote_id, etag, dirty, deleted, remote_updated_ms, local_updated_ms FROM tasks",
    )
    .fetch_all(pool)
    .await?;
    let locals: Vec<LocalRow> = rows
        .iter()
        .map(|r| LocalRow {
            id: r.try_get("task_id").unwrap_or_default(),
            remote_id: r.try_get("remote_id").ok().flatten(),
            uid: r
                .try_get::<Option<String>, _>("uid")
                .ok()
                .flatten()
                .unwrap_or_default(),
            etag: r.try_get("etag").ok().flatten(),
            state: parse_state(r),
            card_json: r
                .try_get::<Option<String>, _>("task_json")
                .ok()
                .flatten()
                .unwrap_or_default(),
            list_id: r
                .try_get::<Option<i64>, _>("list_id")
                .ok()
                .flatten()
                .unwrap_or(0),
        })
        .collect();

    let mut by_remote = HashMap::new();
    let mut by_uid = HashMap::new();
    for (i, local) in locals.iter().enumerate() {
        if let Some(href) = local.remote_id.as_deref().filter(|href| !href.is_empty()) {
            by_remote.insert(href, i);
        }
        if !local.uid.is_empty() {
            by_uid
                .entry((local.list_id, local.uid.as_str()))
                .and_modify(|unique| *unique = None)
                .or_insert(Some(i));
        }
    }
    let mut remote_uid_counts = HashMap::new();
    let mut remote_hrefs = HashSet::new();
    for (list, _, item, card) in &remote {
        *remote_uid_counts
            .entry((*list, card.uid.as_str()))
            .or_insert(0) += 1;
        remote_hrefs.insert(item.href.as_str());
    }

    let mut seen: HashSet<usize> = HashSet::new();
    let (mut pulled, mut pushed, mut deleted_remote) = (0i64, 0i64, 0i64);

    // 3. Reconcile each remote to-do against local (ETag drives change detection).
    for (local_list, collection, td, card) in &remote {
        let remote_etag = Some(td.etag.as_str());
        let uid_key = (*local_list, card.uid.as_str());
        let idx = by_remote.get(td.href.as_str()).copied().or_else(|| {
            if remote_uid_counts[&uid_key] != 1 {
                return None;
            }
            by_uid.get(&uid_key).copied().flatten().filter(|&i| {
                let local = &locals[i];
                !local.state.has_remote_id
                    || (verified_collections.contains(&(*local_list, *collection))
                        && local.remote_id.as_deref().is_some_and(|id| {
                            !remote_hrefs.contains(id)
                                && Url::parse(id)
                                    .is_ok_and(|href| dav::calendar_member(collection, &href))
                        }))
            })
        });
        match idx {
            None => {
                todo::sync_write_task(pool, None, card, &td.href, remote_etag, 0).await?;
                pulled += 1;
            }
            Some(i) => {
                seen.insert(i);
                let local = &locals[i];
                if local.state.deleted {
                    let etag = dav::matching_etag(cfg.kind, local.etag.as_deref(), remote_etag)?;
                    dav::delete_resource(http, cfg, &td.href, etag).await?;
                    cal::dav_delete_if_unchanged(
                        pool,
                        "tasks",
                        (
                            local.id,
                            local.state.local_updated_ms,
                            &local.card_json,
                            local.remote_id.as_deref(),
                        ),
                        local.state.deleted,
                    )
                    .await?;
                    deleted_remote += 1;
                } else if local.state.dirty {
                    if let Ok(lcard) = serde_json::from_str::<todo::TaskCard>(&local.card_json) {
                        let new_etag = dav::put_resource(
                            http,
                            cfg,
                            &td.href,
                            dav::ICAL_CT,
                            &card_to_vtodo(&lcard),
                            Some(dav::matching_etag(
                                cfg.kind,
                                local.etag.as_deref(),
                                remote_etag,
                            )?),
                        )
                        .await?;
                        cal::sync_mark_pushed(
                            pool,
                            "tasks",
                            "task_id",
                            (local.id, local.state.local_updated_ms, &local.card_json),
                            &td.href,
                            new_etag.as_deref(),
                            0,
                        )
                        .await?;
                        pushed += 1;
                    }
                } else if (local.etag.as_deref() != remote_etag || local.list_id != *local_list)
                    && todo::receive_dav_task(pool, local.id, card, &td.href, &td.etag).await?
                {
                    pulled += 1;
                }
            }
        }
    }

    // 4. Orphans: local tasks with no matching remote item this round. Confined to
    //    CalDAV-mirrored lists so a co-configured Google Tasks account is safe.
    for (i, local) in locals.iter().enumerate() {
        if seen.contains(&i) {
            continue;
        }
        let is_caldav = local
            .remote_id
            .as_deref()
            .and_then(|id| Url::parse(id).ok())
            .is_some_and(|href| {
                verified_collections.iter().any(|(id, collection)| {
                    *id == local.list_id && dav::calendar_member(collection, &href)
                })
            });
        match reconcile_orphan(local.state, is_caldav) {
            OrphanAction::Noop => {}
            OrphanAction::DropLocal => {
                if !local.state.has_remote_id || is_caldav {
                    cal::dav_delete_if_unchanged(
                        pool,
                        "tasks",
                        (
                            local.id,
                            local.state.local_updated_ms,
                            &local.card_json,
                            local.remote_id.as_deref(),
                        ),
                        local.state.deleted,
                    )
                    .await?;
                }
            }
            OrphanAction::DeleteLocal => {
                if is_caldav {
                    cal::dav_delete_if_unchanged(
                        pool,
                        "tasks",
                        (
                            local.id,
                            local.state.local_updated_ms,
                            &local.card_json,
                            local.remote_id.as_deref(),
                        ),
                        local.state.deleted,
                    )
                    .await?;
                }
            }
            OrphanAction::CreateRemote | OrphanAction::RecreateRemote => {
                // A UID that could not be matched uniquely is still present in
                // this collection. Keep the unmatched local task for resolution.
                if (local.state.has_remote_id && !is_caldav)
                    || remote_uid_counts.contains_key(&(local.list_id, local.uid.as_str()))
                {
                    continue;
                }
                if let Ok(mut lcard) = serde_json::from_str::<todo::TaskCard>(&local.card_json) {
                    let Some(collection) = col_by_local
                        .get(&local.list_id)
                        .cloned()
                        .or_else(|| collections.first().map(|c| c.url.clone()))
                    else {
                        continue;
                    };
                    if lcard.uid.trim().is_empty() {
                        lcard.uid = new_uid();
                    }
                    let name = dav::sanitize_name(&lcard.uid, "task");
                    let Ok(href) = collection.join(&format!("{name}.ics")) else {
                        continue;
                    };
                    let new_etag = dav::put_resource(
                        http,
                        cfg,
                        href.as_str(),
                        dav::ICAL_CT,
                        &card_to_vtodo(&lcard),
                        None,
                    )
                    .await?;
                    cal::sync_mark_pushed(
                        pool,
                        "tasks",
                        "task_id",
                        (local.id, local.state.local_updated_ms, &local.card_json),
                        href.as_str(),
                        new_etag.as_deref(),
                        0,
                    )
                    .await?;
                    pushed += 1;
                }
            }
        }
    }

    Ok(json!({ "pulled": pulled, "pushed": pushed, "deletedRemote": deleted_remote }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn card() -> todo::TaskCard {
        todo::TaskCard {
            uid: "task-1".into(),
            list_id: None,
            title: "Buy milk, and bread".into(),
            notes: "Line one\nline two".into(),
            due: "2026-07-30".into(),
            has_due_time: false,
            priority: "high".into(),
            completed: false,
            starred: true,
            subtasks: vec![
                todo::Subtask {
                    title: "semi; comma,".into(),
                    done: true,
                    ..Default::default()
                },
                todo::Subtask {
                    title: "second".into(),
                    done: false,
                    ..Default::default()
                },
            ],
        }
    }

    #[test]
    fn vtodo_round_trips_every_field() {
        let ics = card_to_vtodo(&card());
        let back = parse_vtodos(&ics);
        assert_eq!(back.len(), 1);
        let got = &back[0];
        assert_eq!(got.uid, "task-1");
        assert_eq!(got.title, "Buy milk, and bread");
        assert_eq!(got.notes, "Line one\nline two");
        assert_eq!(got.due, "2026-07-30");
        assert!(!got.has_due_time);
        assert_eq!(got.priority, "high");
        assert!(!got.completed);
        assert!(got.starred);
        assert_eq!(got.subtasks.len(), 2);
        assert_eq!(got.subtasks[0].title, "semi; comma,");
        assert!(got.subtasks[0].done);
    }

    #[test]
    fn vtodo_uid_round_trips_without_creating_another_property() {
        let mut task = card();
        task.uid = "task,1\nSUMMARY:unrelated".into();
        task.title.clear();
        task.notes.clear();
        let ics = card_to_vtodo(&task);
        let back = parse_vtodos(&ics);
        assert_eq!(back[0].uid, task.uid);
        assert!(back[0].title.is_empty());
    }

    #[test]
    fn timed_due_round_trips() {
        let mut c = card();
        c.due = "2026-07-30T14:05".into();
        c.has_due_time = true;
        let ics = card_to_vtodo(&c);
        assert!(ics.contains("DUE:20260730T140500"), "{ics}");
        let got = parse_vtodos(&ics).remove(0);
        assert_eq!(got.due, "2026-07-30T14:05");
        assert!(got.has_due_time);
    }

    #[test]
    fn completion_maps_both_ways() {
        let mut c = card();
        c.completed = true;
        let ics = card_to_vtodo(&c);
        assert!(ics.contains("STATUS:COMPLETED"));
        assert!(parse_vtodos(&ics)[0].completed);
        let open = card_to_vtodo(&card());
        assert!(open.contains("STATUS:NEEDS-ACTION"));
        assert!(!parse_vtodos(&open)[0].completed);
    }

    #[test]
    fn foreign_vtodo_is_understood() {
        // A minimal to-do from another client: no X- properties, priority 5,
        // percent-complete instead of STATUS.
        let ics = "BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:abc\r\nSUMMARY:Water plants\r\nDUE;VALUE=DATE:20260801\r\nPRIORITY:5\r\nPERCENT-COMPLETE:100\r\nEND:VTODO\r\nEND:VCALENDAR\r\n";
        let got = parse_vtodos(ics);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].uid, "abc");
        assert_eq!(got[0].title, "Water plants");
        assert_eq!(got[0].due, "2026-08-01");
        assert_eq!(got[0].priority, "medium");
        assert!(got[0].completed);
        assert!(!got[0].starred);
        assert!(got[0].subtasks.is_empty());
    }

    #[test]
    fn dtstart_only_fills_the_due_date() {
        let ics = "BEGIN:VTODO\r\nUID:x\r\nSUMMARY:s\r\nDTSTART;VALUE=DATE:20260801\r\nEND:VTODO";
        assert_eq!(parse_vtodos(ics)[0].due, "2026-08-01");
        // A real DUE wins over DTSTART regardless of order.
        let both = "BEGIN:VTODO\r\nUID:x\r\nSUMMARY:s\r\nDUE;VALUE=DATE:20260805\r\nDTSTART;VALUE=DATE:20260801\r\nEND:VTODO";
        assert_eq!(parse_vtodos(both)[0].due, "2026-08-05");
    }

    #[test]
    fn priority_buckets_cover_the_whole_range() {
        assert_eq!(priority_from_ics("1"), "high");
        assert_eq!(priority_from_ics("4"), "high");
        assert_eq!(priority_from_ics("5"), "medium");
        assert_eq!(priority_from_ics("9"), "low");
        assert_eq!(priority_from_ics("0"), "none");
        assert_eq!(priority_from_ics(""), "none");
    }

    #[test]
    fn a_uid_only_task_is_a_valid_remote_member() {
        let ics = "BEGIN:VTODO\r\nUID:x\r\nEND:VTODO";
        assert_eq!(parse_vtodos(ics)[0].uid, "x");
    }

    // ── Full reconcile against a stand-in CalDAV server ──
    //
    // Proves the wire format a real server would see (a VTODO it stores and hands
    // back), that to-do collections become local lists, and that a completed-here
    // task lands on the server as STATUS:COMPLETED.

    use axum::{extract::Request, response::Response, routing::any, Router};
    use sqlx::sqlite::SqlitePoolOptions;
    use std::sync::Mutex;

    #[derive(Default)]
    struct Server {
        todos: std::collections::BTreeMap<String, (String, String)>,
        puts: usize,
        pause_put: Option<(Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>,
        reports: Option<(u16, String)>,
    }
    type Shared = Arc<Mutex<Server>>;

    const LIST: &str = "/cal/tasks/";
    const EVENTS: &str = "/cal/events/";

    fn xml(body: String) -> Response {
        Response::builder()
            .status(207)
            .header("Content-Type", "application/xml; charset=utf-8")
            .body(axum::body::Body::from(body))
            .unwrap()
    }

    async fn mock_caldav(
        axum::extract::State(state): axum::extract::State<Shared>,
        req: Request,
    ) -> Response {
        let path = req.uri().path().to_string();
        let method = req.method().as_str().to_string();
        let body = axum::body::to_bytes(req.into_body(), 256 * 1024)
            .await
            .unwrap();
        let body = String::from_utf8_lossy(&body).to_string();
        if method == "PUT" {
            let pause = state.lock().unwrap().pause_put.take();
            if let Some((started, resume)) = pause {
                started.notify_one();
                resume.notified().await;
            }
        }
        let mut srv = state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match (method.as_str(), path.as_str()) {
            ("PROPFIND", "/") => xml(r#"<d:multistatus xmlns:d="DAV:"><d:response><d:href>/</d:href><d:propstat><d:prop>
                <d:current-user-principal><d:href>/p/</d:href></d:current-user-principal>
                </d:prop></d:propstat></d:response></d:multistatus>"#.into()),
            ("PROPFIND", "/p/") => xml(r#"<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/p/</d:href>
                <d:propstat><d:prop><c:calendar-home-set><d:href>/cal/</d:href></c:calendar-home-set>
                </d:prop></d:propstat></d:response></d:multistatus>"#.into()),
            ("PROPFIND", "/cal/") => xml(format!(
                r#"<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
                   <d:response><d:href>{EVENTS}</d:href><d:propstat><d:prop>
                     <d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>Events</d:displayname>
                     <c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>
                   </d:prop></d:propstat></d:response>
                   <d:response><d:href>{LIST}</d:href><d:propstat><d:prop>
                     <d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>Errands</d:displayname>
                     <c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set>
                   </d:prop></d:propstat></d:response></d:multistatus>"#
            )),
            ("REPORT", LIST | EVENTS) if srv.reports.is_some() => {
                let (status, body) = srv.reports.as_ref().unwrap();
                let component = if path == LIST { "VTODO" } else { "VEVENT" };
                Response::builder().status(*status).body(axum::body::Body::from(body.replace("TEST_COMPONENT", component))).unwrap()
            }
            ("REPORT", p) if p == LIST => {
                let mut out = String::from(r#"<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">"#);
                for (name, (ics, etag)) in &srv.todos {
                    out.push_str(&format!(
                        r#"<d:response><d:href>{LIST}{name}</d:href><d:propstat><d:prop><d:getetag>{etag}</d:getetag>
                           <c:calendar-data>{}</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"#,
                        ics.replace('&', "&amp;").replace('<', "&lt;")
                    ));
                }
                out.push_str("</d:multistatus>");
                xml(out)
            }
            ("PUT", p) if p.starts_with(LIST) => {
                srv.puts += 1;
                let etag = format!("\"p{}\"", srv.puts);
                srv.todos.insert(p.trim_start_matches(LIST).to_string(), (body, etag.clone()));
                Response::builder().status(201).header("ETag", etag).body(axum::body::Body::empty()).unwrap()
            }
            ("DELETE", p) if p.starts_with(LIST) => {
                srv.todos.remove(p.trim_start_matches(LIST));
                Response::builder().status(204).body(axum::body::Body::empty()).unwrap()
            }
            _ => Response::builder().status(404).body(axum::body::Body::empty()).unwrap(),
        }
    }

    async fn spawn(state: Shared) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = Router::new().fallback(any(mock_caldav)).with_state(state);
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        format!("http://127.0.0.1:{port}/")
    }

    async fn test_pool() -> SqlitePool {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        for stmt in [
            r#"CREATE TABLE task_lists (
                list_id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE,
                color TEXT, is_default INTEGER NOT NULL DEFAULT 0, sort_order INTEGER DEFAULT 0,
                remote_id TEXT)"#,
            r#"CREATE TABLE tasks (
                task_id INTEGER PRIMARY KEY AUTOINCREMENT, list_id INTEGER, uid TEXT,
                title TEXT, notes TEXT, due_ms INTEGER, has_due_time INTEGER DEFAULT 0,
                priority INTEGER DEFAULT 0, completed INTEGER DEFAULT 0, starred INTEGER DEFAULT 0,
                completed_at DATETIME, position INTEGER DEFAULT 0, task_json TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                remote_id TEXT, etag TEXT, dirty INTEGER NOT NULL DEFAULT 0,
                deleted INTEGER NOT NULL DEFAULT 0, remote_updated_ms INTEGER, local_updated_ms INTEGER)"#,
        ] {
            sqlx::query(stmt).execute(&pool).await.unwrap();
        }
        pool
    }

    #[test]
    fn valarm_fields_do_not_overwrite_event_or_todo_fields() {
        let alarm = "BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT5M\r\nSUMMARY:Alarm title\r\nDESCRIPTION:Alarm notes\r\nEND:VALARM\r\n";
        let task = card();
        let source = card_to_vtodo(&task).replace("END:VTODO", &format!("{alarm}END:VTODO"));
        let parsed = parse_vtodos(&source).remove(0);
        let roundtrip = parse_vtodos(&card_to_vtodo(&parsed)).remove(0);
        assert_eq!((roundtrip.title, roundtrip.notes), (task.title, task.notes));

        let source = format!(
            "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:event\r\nDTSTART:20261217T150000Z\r\nSUMMARY:Parent title\r\nDESCRIPTION:Parent notes\r\n{alarm}END:VEVENT\r\nEND:VCALENDAR\r\n"
        );
        let parsed = cal::parse_ics(&source).remove(0);
        let roundtrip = cal::parse_ics(&cal::build_ics_series(&parsed, &[])).remove(0);
        assert_eq!(roundtrip.title, "Parent title");
        assert_eq!(roundtrip.description, "Parent notes");
    }

    #[tokio::test]
    async fn remote_update_and_deletion_leave_a_newer_local_task_edit_pending() {
        let pool = test_pool().await;
        let original = card();
        let href = "https://example.test/tasks/task-1.ics";
        let id = todo::sync_write_task(&pool, None, &original, href, Some("\"one\""), 0)
            .await
            .unwrap();
        let json: String = sqlx::query_scalar("SELECT task_json FROM tasks WHERE task_id = ?")
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap();
        sqlx::query(
            "UPDATE tasks SET dirty = 1, local_updated_ms = 1, title = 'edited' WHERE task_id = ?",
        )
        .bind(id)
        .execute(&pool)
        .await
        .unwrap();
        assert!(
            !todo::receive_dav_task(&pool, id, &original, href, "\"two\"")
                .await
                .unwrap()
        );
        assert!(
            !cal::dav_delete_if_unchanged(&pool, "tasks", (id, 0, &json, Some(href)), false)
                .await
                .unwrap()
        );
        let live: (String, i64) =
            sqlx::query_as("SELECT title, dirty FROM tasks WHERE task_id = ?")
                .bind(id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(live, ("edited".into(), 1));
    }

    #[tokio::test]
    async fn unverified_reports_preserve_local_tasks_and_events() {
        let srv: Shared = Arc::new(Mutex::new(Server::default()));
        let base = spawn(srv.clone()).await;
        let cfg = DavConfig {
            kind: dav::DavKind::CalDav,
            url: base.clone(),
            username: "u".into(),
            password: "p".into(),
        };
        let http = dav::dav_client().unwrap();
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        db::init_user_db(&pool).await.unwrap();
        let list = todo::ensure_named_list(&pool, "Errands (CalDAV)")
            .await
            .unwrap();
        let calendar =
            sqlx::query("INSERT INTO calendars (name, remote_id) VALUES ('Events (CalDAV)', ?)")
                .bind(format!("{}{EVENTS}", base.trim_end_matches('/')))
                .execute(&pool)
                .await
                .unwrap()
                .last_insert_rowid();
        for uid in ["unreadable", "omitted"] {
            sqlx::query(
                "INSERT INTO tasks (list_id, uid, title, remote_id, dirty) VALUES (?, ?, ?, ?, 0)",
            )
            .bind(list)
            .bind(uid)
            .bind(uid)
            .bind(format!("{}{LIST}{uid}.ics", base.trim_end_matches('/')))
            .execute(&pool)
            .await
            .unwrap();
            sqlx::query("INSERT INTO events (calendar_id, uid, title, remote_id, start_ms, dirty) VALUES (?, ?, ?, ?, ?, 0)")
                .bind(calendar).bind(uid).bind(uid)
                .bind(format!("{}{EVENTS}{uid}.ics", base.trim_end_matches('/')))
                .bind(chrono::Utc::now().timestamp_millis())
                .execute(&pool).await.unwrap();
        }

        let valid_item = r#"<d:response><d:href>present.ics</d:href><d:propstat><d:prop><d:getetag>etag</d:getetag><c:calendar-data><![CDATA[BEGIN:VCALENDAR
BEGIN:TEST_COMPONENT
UID:present
SUMMARY:Read from REPORT
DTSTART:20261217T150000Z
END:TEST_COMPONENT
END:VCALENDAR]]></c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"#;
        let multistatus = |items: &str| {
            format!(
                r#"<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">{items}</d:multistatus>"#
            )
        };
        let partial = multistatus(&format!(
            r#"{valid_item}<d:response><d:href>unreadable.ics</d:href><d:propstat><d:prop><c:calendar-data/></d:prop><d:status>HTTP/1.1 500 Failed</d:status></d:propstat></d:response>"#
        ));
        for (status, body, expect_error) in [
            (500, "", true),
            (207, "", true),
            (207, r#"<d:multistatus xmlns:d="DAV:"/>"#, false),
            (207, r#"<d:multistatus xmlns:d="DAV:"><d:response>"#, true),
            (
                207,
                r#"<d:multistatus xmlns:d="DAV:"><d:response><d:href>unreadable.ics</d:href><d:propstat><d:prop><calendar-data/></d:prop><d:status>HTTP/1.1 500 Failed</d:status></d:propstat></d:response></d:multistatus>"#,
                false,
            ),
            (
                207,
                r#"<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>unreadable.ics</d:href><d:propstat><d:prop><d:getetag>etag</d:getetag><c:calendar-data>Unreadable ICS</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>"#,
                false,
            ),
        ] {
            srv.lock().unwrap().reports = Some((status, body.into()));
            assert_eq!(
                run_sync(&http, &cfg, &pool).await.is_err(),
                expect_error,
                "{status}: {body}"
            );
            assert_eq!(
                crate::caldav_sync::run_sync(&http, &cfg, &pool)
                    .await
                    .is_err(),
                expect_error,
                "{status}: {body}"
            );
            for table in ["tasks", "events"] {
                let uids: Vec<String> =
                    sqlx::query_scalar(&format!("SELECT uid FROM {table} ORDER BY uid"))
                        .fetch_all(&pool)
                        .await
                        .unwrap();
                assert_eq!(uids, ["omitted", "unreadable"], "{table}: {status}: {body}");
            }
        }
        for (body, expected) in [
            (partial, vec!["omitted", "present", "unreadable"]),
            (multistatus(valid_item), vec!["present"]),
        ] {
            srv.lock().unwrap().reports = Some((207, body));
            run_sync(&http, &cfg, &pool).await.unwrap();
            crate::caldav_sync::run_sync(&http, &cfg, &pool)
                .await
                .unwrap();
            for table in ["tasks", "events"] {
                let uids: Vec<String> =
                    sqlx::query_scalar(&format!("SELECT uid FROM {table} ORDER BY uid"))
                        .fetch_all(&pool)
                        .await
                        .unwrap();
                assert_eq!(uids, expected, "{table}");
            }
        }
    }

    #[tokio::test]
    async fn tasks_pull_into_a_mirrored_list_and_local_edits_push_back() {
        let srv: Shared = Arc::new(Mutex::new(Server::default()));
        {
            let mut s = srv
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            s.todos.insert(
                "shopping.ics".into(),
                (
                    "BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:shopping\r\nSUMMARY:Buy bread\r\nDUE;VALUE=DATE:20260801\r\nPRIORITY:1\r\nSTATUS:NEEDS-ACTION\r\nEND:VTODO\r\nEND:VCALENDAR\r\n".into(),
                    "\"t1\"".into(),
                ),
            );
        }
        let base = spawn(srv.clone()).await;
        let pool = test_pool().await;
        let cfg = DavConfig {
            kind: dav::DavKind::CalDav,
            url: base.clone(),
            username: "u".into(),
            password: "p".into(),
        };
        let http = dav::dav_client().unwrap();

        // First pass: the VTODO collection becomes a local list holding the task.
        let stats = run_sync(&http, &cfg, &pool).await.unwrap();
        assert_eq!(stats["pulled"], 1, "{stats}");
        let (name, remote): (String, Option<String>) =
            sqlx::query_as("SELECT name, remote_id FROM task_lists")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(name, "Errands (CalDAV)");
        assert!(
            remote.unwrap().ends_with(LIST),
            "the list should remember its collection"
        );
        let (title, priority, due): (String, i64, i64) =
            sqlx::query_as("SELECT title, priority, due_ms FROM tasks WHERE uid = 'shopping'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(title, "Buy bread");
        assert_eq!(priority, 3, "PRIORITY:1 is our 'high' bucket");
        assert!(due > 0);

        // Nothing changed ⇒ a second pass is a no-op (ETags match).
        let idle = run_sync(&http, &cfg, &pool).await.unwrap();
        assert_eq!(
            (idle["pulled"].as_i64(), idle["pushed"].as_i64()),
            (Some(0), Some(0)),
            "{idle}"
        );

        // Complete it locally, as the UI does, then sync: the server sees COMPLETED.
        sqlx::query(
            "UPDATE tasks SET completed = 1, task_json = ?, dirty = 1 WHERE uid = 'shopping'",
        )
        .bind(
            serde_json::to_string(&todo::TaskCard {
                uid: "shopping".into(),
                title: "Buy bread".into(),
                due: "2026-08-01".into(),
                priority: "high".into(),
                completed: true,
                ..Default::default()
            })
            .unwrap(),
        )
        .execute(&pool)
        .await
        .unwrap();
        let pushed = run_sync(&http, &cfg, &pool).await.unwrap();
        assert_eq!(pushed["pushed"], 1, "{pushed}");
        let stored = srv
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .todos["shopping.ics"]
            .0
            .clone();
        assert!(stored.contains("STATUS:COMPLETED"), "{stored}");
        assert!(stored.contains("SUMMARY:Buy bread"), "{stored}");

        // A brand-new local task is created in the mirrored collection.
        sqlx::query("INSERT INTO tasks (list_id, uid, title, task_json, dirty) VALUES ((SELECT list_id FROM task_lists), 'fresh', 'Call plumber', ?, 1)")
            .bind(serde_json::to_string(&todo::TaskCard {
                uid: "fresh".into(),
                title: "Call plumber".into(),
                ..Default::default()
            }).unwrap())
            .execute(&pool)
            .await
            .unwrap();
        let created = run_sync(&http, &cfg, &pool).await.unwrap();
        assert_eq!(created["pushed"], 1, "{created}");
        let s = srv
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        assert!(
            s.todos.contains_key("fresh.ics"),
            "{:?}",
            s.todos.keys().collect::<Vec<_>>()
        );
        assert!(s.todos["fresh.ics"].0.contains("SUMMARY:Call plumber"));
    }

    #[tokio::test]
    async fn newer_task_edit_remains_dirty_after_push_completes() {
        let srv: Shared = Arc::new(Mutex::new(Server::default()));
        let base = spawn(srv.clone()).await;
        let cfg = DavConfig {
            kind: dav::DavKind::CalDav,
            url: base,
            username: "u".into(),
            password: "p".into(),
        };
        let http = dav::dav_client().unwrap();
        let pool = test_pool().await;
        run_sync(&http, &cfg, &pool).await.unwrap();
        let first = card();
        let first_json = serde_json::to_string(&first).unwrap();
        sqlx::query(
            "INSERT INTO tasks (list_id, uid, task_json, dirty, local_updated_ms)
             VALUES ((SELECT list_id FROM task_lists), ?, ?, 1, 1000)",
        )
        .bind(&first.uid)
        .bind(&first_json)
        .execute(&pool)
        .await
        .unwrap();

        let started = Arc::new(tokio::sync::Notify::new());
        let resume = Arc::new(tokio::sync::Notify::new());
        srv.lock().unwrap().pause_put = Some((started.clone(), resume.clone()));
        let mut newer = first;
        newer.title = "Newer local edit".into();
        let newer_json = serde_json::to_string(&newer).unwrap();
        let edit = async {
            started.notified().await;
            sqlx::query("UPDATE tasks SET task_json = ?, local_updated_ms = 2000 WHERE uid = ?")
                .bind(&newer_json)
                .bind(&newer.uid)
                .execute(&pool)
                .await
                .unwrap();
            resume.notify_one();
        };
        let (stats, ()) = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            tokio::join!(run_sync(&http, &cfg, &pool), edit)
        })
        .await
        .expect("the push should reach the server");
        assert_eq!(stats.unwrap()["pushed"], 1);
        let (payload, dirty, revision, href): (String, i64, i64, String) =
            sqlx::query_as("SELECT task_json, dirty, local_updated_ms, remote_id FROM tasks")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!((payload, dirty, revision), (newer_json, 1, 2000));
        assert!(href.ends_with("task-1.ics"));
        assert_eq!(run_sync(&http, &cfg, &pool).await.unwrap()["pushed"], 1);
        assert!(srv.lock().unwrap().todos["task-1.ics"]
            .0
            .contains("Newer local edit"));
    }

    #[tokio::test]
    async fn uid_fallback_stays_in_its_collection_and_requires_a_unique_local_match() {
        let srv: Shared = Arc::new(Mutex::new(Server::default()));
        let base = spawn(srv.clone()).await;
        let cfg = DavConfig {
            kind: dav::DavKind::CalDav,
            url: base.clone(),
            username: "u".into(),
            password: "p".into(),
        };
        let http = dav::dav_client().unwrap();
        let pool = test_pool().await;
        run_sync(&http, &cfg, &pool).await.unwrap();
        let other = dav::Collection {
            url: Url::parse(&base).unwrap().join("cal/other/").unwrap(),
            display_name: "Errands".into(),
            color: String::new(),
        };
        let other_list = ensure_collection_list(&pool, &other).await.unwrap();
        let list: i64 = sqlx::query_scalar("SELECT list_id FROM task_lists WHERE remote_id = ?")
            .bind(Url::parse(&base).unwrap().join(LIST).unwrap().as_str())
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_ne!(list, other_list);

        let mut task = card();
        for (list_id, uid) in [
            (other_list, "shared"),
            (list, "ambiguous"),
            (list, "ambiguous"),
        ] {
            task.uid = uid.into();
            sqlx::query(
                "INSERT INTO tasks (list_id, uid, task_json, remote_id) VALUES (?, ?, ?, ?)",
            )
            .bind(list_id)
            .bind(uid)
            .bind(serde_json::to_string(&task).unwrap())
            .bind(
                (list_id == other_list).then(|| other.url.join("shared.ics").unwrap().to_string()),
            )
            .execute(&pool)
            .await
            .unwrap();
        }
        for uid in ["shared", "ambiguous"] {
            task.uid = uid.into();
            srv.lock().unwrap().todos.insert(
                format!("{uid}.ics"),
                (card_to_vtodo(&task), String::from("\"remote\"")),
            );
        }
        let stats = run_sync(&http, &cfg, &pool).await.unwrap();
        assert_eq!(stats["pulled"], 2);
        assert_eq!(stats["pushed"], 0);
        let rows: Vec<(i64, String, bool)> = sqlx::query_as(
            "SELECT list_id, uid, remote_id IS NOT NULL FROM tasks ORDER BY task_id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            rows,
            vec![
                (other_list, "shared".into(), true),
                (list, "ambiguous".into(), false),
                (list, "ambiguous".into(), false),
                (list, "ambiguous".into(), true),
                (list, "shared".into(), true),
            ]
        );
    }

    #[tokio::test]
    async fn a_local_tombstone_deletes_the_remote_todo() {
        let srv: Shared = Arc::new(Mutex::new(Server::default()));
        {
            let mut s = srv
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            s.todos.insert(
                "doomed.ics".into(),
                ("BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:doomed\r\nSUMMARY:Old thing\r\nEND:VTODO\r\nEND:VCALENDAR\r\n".into(), "\"t1\"".into()),
            );
        }
        let base = spawn(srv.clone()).await;
        let pool = test_pool().await;
        let cfg = DavConfig {
            kind: dav::DavKind::CalDav,
            url: base.clone(),
            username: "u".into(),
            password: "p".into(),
        };
        let http = dav::dav_client().unwrap();
        run_sync(&http, &cfg, &pool).await.unwrap();
        sqlx::query("UPDATE tasks SET deleted = 1 WHERE uid = 'doomed'")
            .execute(&pool)
            .await
            .unwrap();

        let stats = run_sync(&http, &cfg, &pool).await.unwrap();
        assert_eq!(stats["deletedRemote"], 1, "{stats}");
        assert!(srv
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .todos
            .is_empty());
        let left: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM tasks")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(
            left, 0,
            "the tombstone row should be dropped once the remote is gone"
        );
    }
}
