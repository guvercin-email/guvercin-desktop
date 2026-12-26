//! Two-way sync between the local calendar store and a CalDAV server (RFC 4791).
//!
//! This mirrors [`crate::google_sync`] but speaks CalDAV instead of the Calendar v3
//! REST API. Connection details (a discovery/base URL, username and password — the
//! last usually an app-specific password) are stored on the account row and entered
//! through a dedicated form; there is no OAuth. The transport, the discovery chain
//! (`current-user-principal` → `calendar-home-set` → the calendar collections) and
//! the XML reader live in [`crate::dav`], shared with the CardDAV contacts sync and
//! the CalDAV task sync. The same credentials serve
//! [`crate::caldav_tasks`], which syncs VTODOs from the same server.
//!
//! CalDAV has no simple per-item `updated` timestamp, so change detection is
//! ETag-based: the reconcile mirrors the contacts (People) path in `google_sync`
//! rather than the timestamp-driven [`crate::sync_reconcile::reconcile_matched`].
//! Events are exchanged as iCalendar, reusing the calendar module's ICS
//! builder/parser so CalDAV round-trips exactly like Import/Export. Deletes stay
//! conservative and are scoped to CalDAV-mirrored calendars so a second backend
//! (e.g. Google) configured on the same account is never touched.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use axum::{
    extract::{Path, State},
    Json,
};
use chrono::Duration;
use reqwest::Url;
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::{Row, SqlitePool};

use crate::{
    calendar_routes as cal,
    dav::{self, DavConfig, DavKind},
    db,
    db::AppState,
    error::AppError,
    sync_reconcile::{reconcile_orphan, LocalState, OrphanAction},
};

const DAY_MS: i64 = 86_400_000;

// ─────────────────────────── config storage ───────────────────────────

/// Load a complete CalDAV config for the account, or `None` if not fully set up.
/// Shared with [`crate::caldav_tasks`] — one CalDAV account serves both stores.
pub async fn load_config(
    state: &Arc<AppState>,
    account_id: i64,
) -> Result<Option<DavConfig>, AppError> {
    let general = state.ensure_ready(false).await?.general_pool.clone();
    let row = sqlx::query(
        "SELECT caldav_url, caldav_username, caldav_password FROM accounts WHERE account_id = ?",
    )
    .bind(account_id)
    .fetch_optional(&general)
    .await?;
    Ok(row.as_ref().and_then(config_from_row))
}

/// `None` unless the row holds a URL, a username and a password.
fn config_from_row(row: &sqlx::sqlite::SqliteRow) -> Option<DavConfig> {
    let text = |column: &str| -> String {
        row.try_get::<Option<String>, _>(column)
            .ok()
            .flatten()
            .unwrap_or_default()
    };
    let url = text("caldav_url");
    let username = text("caldav_username");
    let password = text("caldav_password");
    if url.trim().is_empty() || username.trim().is_empty() || password.is_empty() {
        return None;
    }
    Some(DavConfig {
        kind: DavKind::CalDav,
        url: url.trim().to_string(),
        username,
        password,
    })
}

pub async fn caldav_status(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<Value>, AppError> {
    let general = state.ensure_ready(false).await?.general_pool.clone();
    let row = sqlx::query(
        "SELECT caldav_url, caldav_username, caldav_password FROM accounts WHERE account_id = ?",
    )
    .bind(account_id)
    .fetch_optional(&general)
    .await?;
    let configured = row.as_ref().and_then(config_from_row).is_some();
    let (url, username) = row
        .map(|r| {
            (
                r.try_get::<Option<String>, _>("caldav_url")
                    .ok()
                    .flatten()
                    .unwrap_or_default(),
                r.try_get::<Option<String>, _>("caldav_username")
                    .ok()
                    .flatten()
                    .unwrap_or_default(),
            )
        })
        .unwrap_or_default();
    Ok(Json(json!({
        "configured": configured,
        "available": configured,
        "url": url,
        "username": username,
    })))
}

pub async fn caldav_get_config(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<Value>, AppError> {
    let general = state.ensure_ready(false).await?.general_pool.clone();
    let row = sqlx::query(
        "SELECT caldav_url, caldav_username, caldav_password, email_address FROM accounts WHERE account_id = ?",
    )
    .bind(account_id)
    .fetch_optional(&general)
    .await?;
    let (url, username, has_password, suggested) = row
        .map(|r| {
            let pw: Option<String> = r.try_get("caldav_password").ok().flatten();
            (
                r.try_get::<Option<String>, _>("caldav_url")
                    .ok()
                    .flatten()
                    .unwrap_or_default(),
                r.try_get::<Option<String>, _>("caldav_username")
                    .ok()
                    .flatten()
                    .unwrap_or_default(),
                pw.map(|p| !p.is_empty()).unwrap_or(false),
                r.try_get::<Option<String>, _>("email_address")
                    .ok()
                    .flatten()
                    .unwrap_or_default(),
            )
        })
        .unwrap_or_default();
    Ok(Json(json!({
        "url": url,
        "username": username,
        "hasPassword": has_password,
        // Pre-fill hint for an empty form: most servers use the email address.
        "suggestedUsername": suggested,
    })))
}

#[derive(Deserialize, Default)]
pub struct ConfigBody {
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    password: Option<String>,
}

/// Save (or clear) the CalDAV config. A non-empty URL is validated by running
/// discovery with the resolved credentials before it is persisted, so the form
/// gets immediate feedback; an empty URL disconnects and clears all three fields.
pub async fn caldav_put_config(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Json(body): Json<ConfigBody>,
) -> Result<Json<Value>, AppError> {
    let general = state.ensure_ready(false).await?.general_pool.clone();
    let url = body.url.unwrap_or_default().trim().to_string();
    let username = body.username.unwrap_or_default().trim().to_string();

    if url.is_empty() {
        sqlx::query(
            "UPDATE accounts SET caldav_url = NULL, caldav_username = NULL, caldav_password = NULL WHERE account_id = ?",
        )
        .bind(account_id)
        .execute(&general)
        .await?;
        return Ok(Json(json!({ "configured": false })));
    }

    let saved = if body.password.as_deref().is_none_or(str::is_empty) {
        load_config(&state, account_id).await?
    } else {
        None
    };
    let password = dav::config_password(body.password, saved, &url, &username, DavKind::CalDav)?;
    if username.is_empty() || password.is_empty() {
        return Err(AppError::BadRequest(
            "CalDAV needs a server URL, a username and a password.".into(),
        ));
    }

    let cfg = DavConfig {
        kind: DavKind::CalDav,
        url: url.clone(),
        username: username.clone(),
        password: password.clone(),
    };
    let http = dav::dav_client()?;
    let calendars = dav::discover(&http, &cfg, &dav::EVENT_CALENDARS).await?;
    // A tasks-only CalDAV account is legitimate, so accept the connection when
    // either kind of collection is there.
    let tasks = dav::discover(&http, &cfg, &dav::TASK_CALENDARS).await?;
    if calendars.is_empty() && tasks.is_empty() {
        return Err(AppError::BadRequest(
            "Connected, but no calendars were found at that URL.".into(),
        ));
    }

    sqlx::query(
        "UPDATE accounts SET caldav_url = ?, caldav_username = ?, caldav_password = ? WHERE account_id = ?",
    )
    .bind(&url)
    .bind(&username)
    .bind(&password)
    .bind(account_id)
    .execute(&general)
    .await?;

    Ok(Json(json!({
        "configured": true,
        "calendars": calendars.len() as i64,
        "taskLists": tasks.len() as i64,
    })))
}

// ─────────────────────────── events ───────────────────────────

/// Fetch events in a calendar collection within [start, end] via calendar-query.
async fn fetch_events(
    http: &reqwest::Client,
    cfg: &DavConfig,
    collection: &Url,
    start: &str,
    end: &str,
) -> Result<dav::CalendarReport, AppError> {
    let body = format!(
        r#"<?xml version="1.0" encoding="utf-8"?><c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="{start}" end="{end}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>"#
    );
    let resp = dav::dav_request(
        http,
        cfg,
        dav::report(),
        collection.as_str(),
        Some("1"),
        Some(dav::XML_CT),
        &[],
        Some(body),
    )
    .await?;
    let mut report = dav::calendar_report(resp, collection)?;
    for href in std::mem::take(&mut report.missing_etags) {
        if let Some((etag, ics)) = dav::get_versioned_resource(http, cfg, &href).await {
            report.items.push(dav::CalendarResource {
                href: href.to_string(),
                etag,
                ics,
            });
        }
    }
    Ok(report)
}

// ─────────────────────────── local rows ───────────────────────────

struct LocalRow {
    id: i64,
    remote_id: Option<String>,
    uid: String,
    etag: Option<String>,
    state: LocalState,
    card_json: String,
    calendar_id: i64,
    start_ms: i64,
    recurs: bool,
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

struct SeriesResource<'a> {
    href: &'a str,
    etag: Option<&'a str>,
    original: Option<(&'a str, &'a cal::EventCard)>,
}

async fn push_series(
    http: &reqwest::Client,
    cfg: &DavConfig,
    pool: &SqlitePool,
    local: &LocalRow,
    card: &cal::EventCard,
    changes: &[cal::OccurrenceChange],
    resource: SeriesResource<'_>,
) -> Result<(), dav::DavWriteError> {
    let SeriesResource {
        href,
        etag,
        original,
    } = resource;
    let payload = if let Some((original, remote_card)) = original {
        cal::patch_ics_occurrences(
            original,
            card,
            changes,
            local.state.dirty.then_some(remote_card),
        )
        .ok_or_else(|| {
            AppError::BadRequest("Could not locate the event series in the CalDAV resource".into())
        })?
    } else {
        cal::build_ics_series(card, changes)
    };
    let new_etag = dav::put_resource(http, cfg, href, dav::ICAL_CT, &payload, etag).await?;
    cal::sync_mark_pushed(
        pool,
        "events",
        "event_id",
        (local.id, local.state.local_updated_ms, &local.card_json),
        href,
        new_etag.as_deref(),
        0,
    )
    .await?;
    for change in changes.iter().filter(|change| change.revision != 0) {
        cal::mark_occurrence_pushed(pool, local.id, change).await?;
    }
    Ok(())
}

// ─────────────────────────── sync ───────────────────────────

pub async fn sync_caldav(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<Value>, AppError> {
    let lock = state.workspace_sync_lock(account_id, "calendar").await;
    let _guard = lock.lock().await;
    let Some(cfg) = load_config(&state, account_id).await? else {
        return Err(AppError::BadRequest(
            "CalDAV is not configured for this account.".into(),
        ));
    };
    let pool = db::get_user_db_pool(&state, account_id).await?;
    let http = dav::dav_client()?;

    Ok(Json(run_sync(&http, &cfg, &pool).await?))
}

pub(crate) async fn run_sync(
    http: &reqwest::Client,
    cfg: &DavConfig,
    pool: &SqlitePool,
) -> Result<Value, AppError> {
    // Fetch window (±1 year), mirroring the Google integration.
    let now = chrono::Utc::now();
    let time_start = (now - Duration::days(365))
        .format("%Y%m%dT%H%M%SZ")
        .to_string();
    let time_end = (now + Duration::days(365))
        .format("%Y%m%dT%H%M%SZ")
        .to_string();
    let naive_now = chrono::Local::now()
        .naive_local()
        .and_utc()
        .timestamp_millis();
    let win_from = naive_now - 365 * DAY_MS;
    let win_to = naive_now + 365 * DAY_MS;

    // 1. Discover + mirror calendars, remembering which local ids are CalDAV-backed.
    let collections = dav::discover(http, cfg, &dav::EVENT_CALENDARS).await?;
    let mut verified_collections = HashSet::new();
    let mut col_by_local: HashMap<i64, Url> = HashMap::new();
    let mut remote = Vec::new();
    for col in &collections {
        let local_cal = ensure_collection_calendar(pool, col).await?;
        col_by_local.insert(local_cal, col.url.clone());
        let report = fetch_events(http, cfg, &col.url, &time_start, &time_end).await?;
        if report.complete {
            verified_collections.insert((local_cal, &col.url));
        }
        remote.extend(
            report
                .items
                .into_iter()
                .map(|item| (local_cal, &col.url, item)),
        );
    }

    // 2. Load local events.
    let rows = sqlx::query(
        "SELECT event_id, calendar_id, event_json, uid, remote_id, etag, dirty, deleted, remote_updated_ms, local_updated_ms, start_ms, recurs FROM events",
    )
    .fetch_all(pool)
    .await?;
    let locals: Vec<LocalRow> = rows
        .iter()
        .map(|r| LocalRow {
            id: r.try_get("event_id").unwrap_or_default(),
            remote_id: r.try_get("remote_id").ok().flatten(),
            uid: r
                .try_get::<Option<String>, _>("uid")
                .ok()
                .flatten()
                .unwrap_or_default(),
            etag: r.try_get("etag").ok().flatten(),
            state: parse_state(r),
            card_json: r
                .try_get::<Option<String>, _>("event_json")
                .ok()
                .flatten()
                .unwrap_or_default(),
            calendar_id: r
                .try_get::<Option<i64>, _>("calendar_id")
                .ok()
                .flatten()
                .unwrap_or(0),
            start_ms: r.try_get::<i64, _>("start_ms").unwrap_or(0),
            recurs: r.try_get::<i64, _>("recurs").unwrap_or(0) != 0,
        })
        .collect();

    let mut by_remote: HashMap<String, usize> = HashMap::new();
    let mut by_uid: HashMap<(i64, &str), usize> = HashMap::new();
    for (i, l) in locals.iter().enumerate() {
        if let Some(rid) = l.remote_id.as_deref().filter(|s| !s.is_empty()) {
            by_remote.insert(rid.to_string(), i);
        } else if !l.uid.is_empty() {
            by_uid.entry((l.calendar_id, &l.uid)).or_insert(i);
        }
    }

    let mut seen: HashSet<usize> = HashSet::new();
    let mut pulled = 0i64;
    let mut pushed = 0i64;
    let mut deleted_remote = 0i64;

    let mut conflicts = Vec::new();

    // 3. Reconcile each remote event against local (ETag drives change detection).
    for (local_cal, collection, ev) in &remote {
        let cards = cal::parse_ics(&ev.ics);
        let mut masters = cards.iter().filter(|card| card.recurrence_id.is_none());
        let Some(mut card) = masters
            .next()
            .filter(|card| {
                cal::parse_iso_ms(&card.start).is_some()
                    && !card.uid.trim().is_empty()
                    && masters.next().is_none()
            })
            .cloned()
        else {
            verified_collections.remove(&(*local_cal, *collection));
            continue;
        };
        card.calendar_id = Some(*local_cal);
        let remote_etag = Some(ev.etag.as_str());
        let remote_changes = cal::ics_occurrences(&card, &cards);

        let idx = by_remote
            .get(&ev.href)
            .or_else(|| {
                by_uid
                    .get(&(*local_cal, card.uid.as_str()))
                    .filter(|i| !seen.contains(*i))
            })
            .copied();
        match idx {
            None => {
                cal::receive_dav_series(pool, None, &card, &ev.href, &ev.etag, &remote_changes)
                    .await?;
                pulled += 1;
            }
            Some(i) => {
                seen.insert(i);
                let local = &locals[i];
                if local.state.deleted {
                    let Some(etag) = dav::record_conflict(
                        dav::matching_etag(cfg.kind, local.etag.as_deref(), remote_etag),
                        &ev.href,
                        &mut conflicts,
                    )?
                    else {
                        continue;
                    };
                    if dav::record_conflict(
                        dav::delete_resource(http, cfg, &ev.href, etag).await,
                        &ev.href,
                        &mut conflicts,
                    )?
                    .is_none()
                    {
                        continue;
                    }
                    cal::dav_delete_if_unchanged(
                        pool,
                        "events",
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
                } else {
                    let master = if local.state.dirty {
                        serde_json::from_str::<cal::EventCard>(&local.card_json).map_err(|_| {
                            AppError::BadRequest(
                                "Could not read a pending local calendar edit.".into(),
                            )
                        })?
                    } else {
                        card.clone()
                    };
                    let edits = cal::occurrence_changes(pool, local.id, &master).await?;
                    if local.state.dirty || edits.iter().any(|change| change.revision != 0) {
                        let Some(etag) = dav::record_conflict(
                            dav::matching_etag(cfg.kind, local.etag.as_deref(), remote_etag),
                            &ev.href,
                            &mut conflicts,
                        )?
                        else {
                            continue;
                        };
                        let mut merged: std::collections::BTreeMap<_, _> = remote_changes
                            .into_iter()
                            .map(|change| (change.occurrence_start, change))
                            .collect();
                        for change in edits.into_iter().filter(|change| change.revision != 0) {
                            merged.insert(change.occurrence_start, change);
                        }
                        let changes: Vec<_> = merged.into_values().collect();
                        if dav::record_conflict(
                            push_series(
                                http,
                                cfg,
                                pool,
                                local,
                                &master,
                                &changes,
                                SeriesResource {
                                    href: &ev.href,
                                    etag: Some(etag),
                                    original: Some((&ev.ics, &card)),
                                },
                            )
                            .await,
                            &ev.href,
                            &mut conflicts,
                        )?
                        .is_none()
                        {
                            continue;
                        }
                        pushed += 1;
                    } else if (local.etag.as_deref() != remote_etag
                        || local.calendar_id != *local_cal)
                        && cal::receive_dav_series(
                            pool,
                            Some(local.id),
                            &card,
                            &ev.href,
                            &ev.etag,
                            &remote_changes,
                        )
                        .await?
                    {
                        pulled += 1;
                    }
                }
            }
        }
    }

    // 4. Orphans: local events with no matching remote item this round. Deletions
    //    are confined to CalDAV-backed calendars so a co-configured backend
    //    (e.g. Google) is never disturbed.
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
                    *id == local.calendar_id && dav::calendar_member(collection, &href)
                })
            });
        // A timed event may be expressed in a different timezone from the REPORT
        // bounds. Keep boundary rows unless their start is safely inside the window.
        let in_scope = is_caldav
            && !local.recurs
            && local.start_ms >= win_from + DAY_MS
            && local.start_ms < win_to - DAY_MS;
        match reconcile_orphan(local.state, in_scope) {
            OrphanAction::Noop => {}
            OrphanAction::DropLocal => {
                // A tombstone we never pushed (or belongs to us): safe to drop.
                if !local.state.has_remote_id || is_caldav {
                    cal::dav_delete_if_unchanged(
                        pool,
                        "events",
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
                        "events",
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
                // Only push brand-new local events, or recreate events that live in
                // a CalDAV calendar; never re-home another backend's rows.
                if local.state.has_remote_id && !is_caldav {
                    continue;
                }
                if let Ok(lcard) = serde_json::from_str::<cal::EventCard>(&local.card_json) {
                    let Some(collection) = col_by_local
                        .get(&local.calendar_id)
                        .cloned()
                        .or_else(|| collections.first().map(|c| c.url.clone()))
                    else {
                        continue;
                    };
                    let mut lcard = lcard;
                    if lcard.uid.trim().is_empty() {
                        lcard.uid = cal::new_uid();
                    }
                    let uid = &lcard.uid;
                    let name = dav::sanitize_name(uid, "event");
                    let Ok(href) = collection.join(&format!("{name}.ics")) else {
                        continue;
                    };
                    let edits = cal::occurrence_changes(pool, local.id, &lcard).await?;
                    if dav::record_conflict(
                        push_series(
                            http,
                            cfg,
                            pool,
                            local,
                            &lcard,
                            &edits,
                            SeriesResource {
                                href: href.as_str(),
                                etag: None,
                                original: None,
                            },
                        )
                        .await,
                        href.as_str(),
                        &mut conflicts,
                    )?
                    .is_none()
                    {
                        continue;
                    }
                    pushed += 1;
                }
            }
        }
    }

    Ok(json!({
        "pulled": pulled, "pushed": pushed, "deletedRemote": deleted_remote, "conflicts": conflicts
    }))
}

async fn ensure_collection_calendar(
    pool: &SqlitePool,
    collection: &dav::Collection,
) -> Result<i64, AppError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let href = collection.url.as_str();
    let color = &collection.color;
    let existing = sqlx::query_scalar::<_, i64>(
        "SELECT calendar_id FROM calendars WHERE remote_id IN (?, ?) ORDER BY calendar_id LIMIT 1",
    )
    .bind(href)
    .bind(href.trim_end_matches('/'))
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(id) = existing {
        sqlx::query("UPDATE calendars SET remote_id = ?, color = ? WHERE calendar_id = ?")
            .bind(href)
            .bind(color)
            .bind(id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        return Ok(id);
    }

    let names: HashSet<String> = sqlx::query_scalar("SELECT name FROM calendars")
        .fetch_all(&mut *tx)
        .await?
        .into_iter()
        .collect();
    let label = &collection.display_name;
    let mut name = format!("{label} (CalDAV)");
    for suffix in 2..=names.len() + 1 {
        if !names.contains(&name) {
            break;
        }
        name = format!("{label} (CalDAV {suffix})");
    }
    let id = sqlx::query(
        "INSERT INTO calendars (name, color, is_visible, is_default, sort_order, remote_id)
         VALUES (?, ?, 1, 0, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM calendars), ?)",
    )
    .bind(name)
    .bind(color)
    .bind(href)
    .execute(&mut *tx)
    .await?
    .last_insert_rowid();
    tx.commit().await?;
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn an_event_conflict_and_missing_etag_do_not_block_other_events() {
        use axum::{extract::Request, routing::any, Router};

        let start = chrono::Utc::now().format("%Y%m%dT%H%M%SZ");
        let event = |uid: &str, title: &str| {
            format!("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:{uid}\r\nDTSTART:{start}\r\nSUMMARY:{title}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n")
        };
        let mut report = String::from(
            r#"<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">"#,
        );
        for (uid, etag) in [
            ("conflict", r#"<d:getetag>"base"</d:getetag>"#),
            ("missing", ""),
            ("recovered", ""),
            ("remote", r#"<d:getetag>"remote"</d:getetag>"#),
        ] {
            report.push_str(&format!(
                r#"<d:response><d:href>/calendar/{uid}.ics</d:href><d:propstat><d:prop>{etag}<c:calendar-data>{}</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"#,
                event(uid, "Remote copy"),
            ));
        }
        report.push_str("</d:multistatus>");
        let recovered = event("recovered", "Remote copy");
        let app = Router::new().fallback(any(move |request: Request| {
            let report = report.clone();
            let recovered = recovered.clone();
            async move {
                let mut headers = reqwest::header::HeaderMap::new();
                let (status, body) = match (request.method().as_str(), request.uri().path()) {
                    ("PROPFIND", _) => (
                        207,
                        r#"<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
                        <d:response><d:href>/calendar/</d:href><d:propstat><d:prop>
                        <d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
                        <d:displayname>Fixture</d:displayname>
                        </d:prop></d:propstat></d:response></d:multistatus>"#
                            .to_owned(),
                    ),
                    ("REPORT", "/calendar/") => (207, report),
                    ("GET", "/calendar/missing.ics") => (404, String::new()),
                    ("GET", "/calendar/recovered.ics") => {
                        headers.insert("etag", r#""base""#.parse().unwrap());
                        (200, recovered)
                    }
                    ("PUT", "/calendar/conflict.ics") => {
                        assert_eq!(request.headers()["if-match"], "\"base\"");
                        (412, String::new())
                    }
                    ("PUT", "/calendar/recovered.ics") => {
                        assert_eq!(request.headers()["if-match"], "\"base\"");
                        let payload = axum::body::to_bytes(request.into_body(), 16384)
                            .await
                            .unwrap();
                        assert!(std::str::from_utf8(&payload)
                            .unwrap()
                            .contains("SUMMARY:Local edit"));
                        headers.insert("etag", r#""updated""#.parse().unwrap());
                        (204, String::new())
                    }
                    _ => panic!(
                        "unexpected DAV request: {} {}",
                        request.method(),
                        request.uri()
                    ),
                };
                (
                    reqwest::StatusCode::from_u16(status).unwrap(),
                    headers,
                    body,
                )
            }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = Url::parse(&format!(
            "http://{}/calendar/",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let cfg = DavConfig {
            kind: DavKind::CalDav,
            url: url.to_string(),
            username: "u".into(),
            password: "p".into(),
        };
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        db::init_user_db(&pool).await.unwrap();
        let calendar_id = ensure_collection_calendar(
            &pool,
            &dav::Collection {
                url: url.clone(),
                display_name: "Fixture".into(),
                color: "#246bce".into(),
            },
        )
        .await
        .unwrap();

        for uid in ["conflict", "missing", "recovered"] {
            let mut card = cal::parse_ics(&event(uid, "Local edit")).remove(0);
            card.calendar_id = Some(calendar_id);
            cal::receive_dav_series(
                &pool,
                None,
                &card,
                url.join(&format!("{uid}.ics")).unwrap().as_str(),
                "\"base\"",
                &[],
            )
            .await
            .unwrap();
        }
        sqlx::query("UPDATE events SET dirty = 1")
            .execute(&pool)
            .await
            .unwrap();
        let stats = run_sync(&dav::dav_client().unwrap(), &cfg, &pool)
            .await
            .unwrap();
        assert_eq!(stats["pulled"], 1);
        assert_eq!(stats["pushed"], 1);
        assert_eq!(
            stats["conflicts"],
            json!([url.join("conflict.ics").unwrap().as_str()])
        );
        let pending: Vec<(String, String)> =
            sqlx::query_as("SELECT uid, title FROM events WHERE dirty = 1 ORDER BY uid")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(
            pending,
            [
                ("conflict".into(), "Local edit".into()),
                ("missing".into(), "Local edit".into())
            ]
        );
        let etag: String = sqlx::query_scalar("SELECT etag FROM events WHERE uid = 'recovered'")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(etag, "\"updated\"");
        server.abort();
    }

    #[tokio::test]
    async fn caldav_collection_identity_survives_duplicate_names_and_renames() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query(
            "CREATE TABLE calendars (calendar_id INTEGER PRIMARY KEY, name TEXT, color TEXT,
            is_visible INTEGER, is_default INTEGER, sort_order INTEGER, remote_id TEXT)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let collection = |path: &str, name: &str| dav::Collection {
            url: Url::parse(&format!("https://example.test/{path}/")).unwrap(),
            display_name: name.into(),
            color: "#246bce".into(),
        };
        let first = ensure_collection_calendar(&pool, &collection("a", "Work"))
            .await
            .unwrap();
        let second = ensure_collection_calendar(&pool, &collection("b", "Work"))
            .await
            .unwrap();
        assert_ne!(first, second);
        assert_eq!(
            ensure_collection_calendar(&pool, &collection("a", "Renamed"))
                .await
                .unwrap(),
            first
        );
        assert_eq!(
            ensure_collection_calendar(&pool, &collection("b", "Work"))
                .await
                .unwrap(),
            second
        );
    }
}
