//! Calendar: a full personal calendar with multiple colored calendars, recurring
//! events, reminders, attendees and iCalendar (.ics) import/export.
//!
//! The canonical representation of an event is [`EventCard`], serialized into the
//! `events.event_json` column. A handful of flat columns (title, start/end, all-day
//! and recurrence flags) are kept in sync on every write so range queries and
//! sorting stay cheap and never have to parse JSON per row.
//!
//! Times are stored as **naive wall-clock epoch millis**: the ISO-local string
//! (`2026-07-23T09:00`) is parsed as if it were UTC. The frontend computes its
//! query window the same way, so month/week/day views line up without any
//! timezone drift regardless of the machine's locale.
//!
//! Recurring events keep a single master row (`recurs = 1`) plus an `RRULE`-style
//! [`Recurrence`]; the concrete occurrences are expanded on read, only within the
//! requested window, and returned as individual [`EventInstance`]s.

use crate::offline_search_helpers::fold_for_search;
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, LazyLock, Mutex},
};

use axum::{
    body::Bytes,
    extract::{FromRequest, Path, Query, Request, State},
    http::{header::CONTENT_DISPOSITION, header::CONTENT_TYPE},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{
    DateTime, Datelike, Duration, FixedOffset, Local, Months, NaiveDate, NaiveDateTime, Offset,
    TimeZone, Utc,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{Row, SqliteConnection, SqlitePool};

use crate::{db, db::AppState, error::AppError};

/// Event/task reminders with persistent de-duplication, plus the background sync
/// health summary. Lives beside the calendar so it can reuse occurrence expansion.
#[path = "reminders.rs"]
pub mod reminders;

/// Calendar routes owned by this module. Merge into the `Arc<AppState>` router
/// with `.merge(calendar_routes::router())`.
pub(crate) fn router() -> axum::Router<Arc<AppState>> {
    reminders::routes().route(
        "/api/calendar/{account_id}/free-slots",
        axum::routing::get(free_slots),
    )
}

// ─────────────────────────── Data model ───────────────────────────

fn default_interval() -> i64 {
    1
}
fn default_true() -> bool {
    true
}

#[derive(Serialize, Deserialize, Default, Clone)]
pub struct Attendee {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub email: String,
    #[serde(default)]
    pub status: String, // "", "accepted", "declined", "tentative", "needs-action", "delegated"
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Recurrence {
    /// "none" | "daily" | "weekly" | "monthly" | "yearly"
    #[serde(default)]
    pub freq: String,
    #[serde(default = "default_interval")]
    pub interval: i64,
    /// Inclusive end date "YYYY-MM-DD", or "" for open-ended.
    #[serde(default)]
    pub until: String,
    /// Original iCalendar DATE-TIME bound, if imported.
    #[serde(default, rename = "untilIcal", skip_serializing_if = "Option::is_none")]
    until_ical: Option<String>,
    /// Max number of occurrences, 0 = unlimited.
    #[serde(default)]
    pub count: i64,
    /// Weekly BYDAY, 0 = Sunday .. 6 = Saturday.
    #[serde(default, rename = "byWeekday")]
    pub by_weekday: Vec<i64>,
    #[serde(default, rename = "weekStart", skip_serializing_if = "Option::is_none")]
    week_start: Option<i64>,
}

impl Default for Recurrence {
    fn default() -> Self {
        Recurrence {
            freq: "none".to_string(),
            interval: 1,
            until: String::new(),
            until_ical: None,
            count: 0,
            by_weekday: Vec::new(),
            week_start: None,
        }
    }
}

impl Recurrence {
    pub(crate) fn is_active(&self) -> bool {
        matches!(
            self.freq.as_str(),
            "daily" | "weekly" | "monthly" | "yearly"
        )
    }
    fn step(&self) -> i64 {
        self.interval.max(1)
    }
}

#[derive(Serialize, Deserialize, Clone)]
pub(crate) struct ZoneObservance {
    onset: String,
    from: i32,
    to: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    daylight: Option<bool>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    transitions: Vec<(String, String)>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct EventCard {
    #[serde(default)]
    pub uid: String,
    #[serde(default, rename = "calendarId")]
    pub calendar_id: Option<i64>,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub location: String,
    #[serde(default)]
    pub description: String,
    #[serde(default, rename = "allDay")]
    pub all_day: bool,
    #[serde(default, rename = "timeZone")]
    pub time_zone: String,
    #[serde(default, rename = "endTimeZone")]
    pub end_time_zone: String,
    #[serde(
        default,
        rename = "zoneObservances",
        skip_serializing_if = "std::collections::BTreeMap::is_empty"
    )]
    pub(crate) zone_observances: std::collections::BTreeMap<String, Vec<ZoneObservance>>,
    #[serde(skip)]
    pub(crate) recurrence_id: Option<i64>,
    #[serde(skip)]
    pub(crate) exclusions: Vec<i64>,
    /// ISO local start: "YYYY-MM-DDTHH:MM" (timed) or "YYYY-MM-DD" (all-day).
    #[serde(default)]
    pub start: String,
    /// ISO local end. For all-day events this is the inclusive last day.
    #[serde(default)]
    pub end: String,
    /// Optional per-event color override; empty falls back to the calendar color.
    #[serde(default)]
    pub color: String,
    /// "confirmed" | "tentative" | "cancelled"
    #[serde(default)]
    pub status: String,
    #[serde(default = "default_true")]
    pub busy: bool,
    #[serde(default)]
    pub attendees: Vec<Attendee>,
    /// Minutes-before reminders.
    #[serde(default)]
    pub reminders: Vec<i64>,
    #[serde(default)]
    pub recurrence: Recurrence,
}

impl Default for EventCard {
    fn default() -> Self {
        EventCard {
            uid: String::new(),
            calendar_id: None,
            title: String::new(),
            location: String::new(),
            description: String::new(),
            all_day: false,
            time_zone: String::new(),
            end_time_zone: String::new(),
            zone_observances: std::collections::BTreeMap::new(),
            recurrence_id: None,
            exclusions: Vec::new(),
            start: String::new(),
            end: String::new(),
            color: String::new(),
            status: "confirmed".to_string(),
            busy: true,
            attendees: Vec::new(),
            reminders: Vec::new(),
            recurrence: Recurrence::default(),
        }
    }
}

/// One concrete occurrence handed to the frontend. `card.start`/`card.end` are the
/// occurrence's own times; `start_ms`/`end_ms` are the naive-UTC millis used for
/// positioning; `id` always refers to the stored master row.
#[derive(Serialize)]
pub struct EventInstance {
    pub id: i64,
    #[serde(rename = "calendarId")]
    pub calendar_id: Option<i64>,
    #[serde(rename = "calendarName")]
    pub calendar_name: String,
    #[serde(rename = "calendarColor")]
    pub calendar_color: String,
    pub card: EventCard,
    #[serde(rename = "startMs")]
    pub start_ms: i64,
    #[serde(rename = "endMs")]
    pub end_ms: i64,
    #[serde(rename = "isRecurring")]
    pub is_recurring: bool,
    /// Stable key for an individual occurrence, e.g. "12@1753254000000".
    #[serde(rename = "instanceKey")]
    pub instance_key: String,
}

#[derive(Serialize)]
pub struct CalendarSummary {
    #[serde(rename = "calendarId")]
    pub calendar_id: i64,
    pub name: String,
    pub color: String,
    #[serde(rename = "isVisible")]
    pub is_visible: bool,
    #[serde(rename = "isDefault")]
    pub is_default: bool,
    #[serde(rename = "googleCalendar")]
    pub google_calendar: bool,
    pub count: i64,
}

// ─────────────────────────── Time helpers ───────────────────────────

const DAY_MS: i64 = 86_400_000;
const MINUTE_MS: i64 = 60_000;

#[derive(Clone)]
enum CalendarZone {
    Local,
    Fixed(FixedOffset),
    Named(Arc<ZoneTransitions>),
}

impl CalendarZone {
    fn named(name: &str) -> Option<Self> {
        if matches!(name, "UTC" | "Etc/UTC" | "GMT" | "Etc/GMT") {
            return Some(Self::Fixed(FixedOffset::east_opt(0)?));
        }
        if !valid_zone_id(name)
            || name
                .split('/')
                .any(|part| part.is_empty() || matches!(part, "." | ".."))
        {
            return None;
        }
        type ZoneCache = HashMap<String, Option<Arc<ZoneTransitions>>>;
        static ZONES: LazyLock<Mutex<ZoneCache>> = LazyLock::new(Mutex::default);
        let mut zones = ZONES.lock().ok()?;
        if let Some(zone) = zones.get(name) {
            return zone.clone().map(Self::Named);
        }
        if zones.len() >= 64 {
            zones.clear();
        }
        let zone = ZoneTransitions::load(name).map(Arc::new);
        zones.insert(name.to_owned(), zone.clone());
        zone.map(Self::Named)
    }

    fn offset_at(&self, instant: i64) -> Option<FixedOffset> {
        match self {
            Self::Local => {
                let utc = DateTime::from_timestamp_millis(instant)?;
                Some(Local.offset_from_utc_datetime(&utc.naive_utc()).fix())
            }
            Self::Fixed(offset) => Some(*offset),
            Self::Named(zone) => FixedOffset::east_opt(zone.offset_at(instant.div_euclid(1000))?),
        }
    }

    fn timestamp(&self, wall: i64, allow_gap: bool) -> Option<i64> {
        let offset_ms = |offset: FixedOffset| i64::from(offset.local_minus_utc()) * 1000;
        let instant = match self {
            Self::Local => Local
                .from_local_datetime(&dt_from_ms(wall))
                .earliest()
                .map(|dt| dt.timestamp_millis()),
            Self::Fixed(offset) => Some(wall - offset_ms(*offset)),
            Self::Named(zone) => zone
                .offsets
                .iter()
                .filter_map(|&offset| {
                    let instant = wall - i64::from(offset) * 1000;
                    (zone.offset_at(instant.div_euclid(1000))? == offset).then_some(instant)
                })
                .min(),
        };
        // Explicit DATE-TIME values in a spring gap use the pre-transition
        // offset. Generated recurrence starts and slot starts skip gaps.
        instant.or_else(|| {
            allow_gap.then_some(())?;
            Some(wall - offset_ms(self.offset_at(wall - 2 * DAY_MS)?))
        })
    }

    fn at(&self, instant: i64) -> Option<DateTime<FixedOffset>> {
        Some(DateTime::from_timestamp_millis(instant)?.with_timezone(&self.offset_at(instant)?))
    }
}

/// Read the installed IANA zoneinfo table when a TZID differs from the
/// machine's local zone. TZif stores UTC transition instants and their offsets.
struct ZoneTransitions {
    offsets: Vec<i32>,
    transitions: Vec<(i64, usize)>,
    future: Option<PosixZone>,
}

impl ZoneTransitions {
    fn load(name: &str) -> Option<Self> {
        use std::io::Read;

        let file = ["/usr/share/zoneinfo", "/usr/share/lib/zoneinfo"]
            .iter()
            .find_map(|root| std::fs::File::open(std::path::Path::new(root).join(name)).ok())?;
        if !file.metadata().ok()?.is_file() {
            return None;
        }
        let mut bytes = Vec::new();
        file.take(1024 * 1024).read_to_end(&mut bytes).ok()?;
        Self::parse(&bytes)
    }

    fn parse(bytes: &[u8]) -> Option<Self> {
        let header = |bytes: &[u8]| {
            let counts = [28, 32, 36, 40, 20, 24]
                .map(|i| u32::from_be_bytes(bytes[i..i + 4].try_into().unwrap()) as usize);
            counts
                .iter()
                .all(|&count| count <= bytes.len())
                .then_some(counts)
        };
        let length = |[leap, transitions, offsets, chars, utc, std]: [usize; 6], width| {
            44 + transitions * (width + 1) + offsets * 6 + chars + leap * (width + 4) + utc + std
        };
        if bytes.len() < 44 || !bytes.starts_with(b"TZif") {
            return None;
        }
        let (table, width) = if matches!(bytes[4], b'2' | b'3' | b'4') {
            (bytes.get(length(header(bytes)?, 4)..)?, 8)
        } else {
            (bytes, 4)
        };
        if table.len() < 44 || !table.starts_with(b"TZif") {
            return None;
        }
        let counts = header(table)?;
        let [_, transition_count, offset_count, ..] = counts;
        let data_end = length(counts, width);
        if data_end > table.len() || offset_count == 0 || offset_count > 256 {
            return None;
        }
        let indexes_start = 44 + transition_count * width;
        let offsets_start = indexes_start + transition_count;
        let mut offsets = table[offsets_start..offsets_start + 6 * offset_count]
            .as_chunks::<6>()
            .0
            .iter()
            .map(|entry| i32::from_be_bytes(entry[..4].try_into().unwrap()))
            .collect::<Vec<_>>();
        let mut transitions = Vec::with_capacity(transition_count);
        for (instant, &index) in table[44..indexes_start]
            .chunks_exact(width)
            .zip(&table[indexes_start..offsets_start])
        {
            let index = usize::from(index);
            let instant = if width == 8 {
                i64::from_be_bytes(instant.try_into().unwrap())
            } else {
                i64::from(i32::from_be_bytes(instant.try_into().unwrap()))
            };
            if index >= offset_count || transitions.last().is_some_and(|&(last, _)| last >= instant)
            {
                return None;
            }
            transitions.push((instant, index));
        }
        let future = std::str::from_utf8(&table[data_end..])
            .ok()
            .and_then(|tail| PosixZone::parse(tail.trim()));
        if let Some(rule) = &future {
            offsets.push(rule.standard);
            if let Some((daylight, _, _)) = rule.daylight {
                offsets.push(daylight);
            }
        }
        Some(Self {
            offsets,
            transitions,
            future,
        })
    }

    fn offset_at(&self, instant: i64) -> Option<i32> {
        let index = self
            .transitions
            .partition_point(|&(start, _)| start <= instant);
        if index == self.transitions.len() {
            if let Some(rule) = &self.future {
                return rule.offset_at(instant);
            }
        }
        Some(
            self.offsets[self
                .transitions
                .get(index.wrapping_sub(1))
                .map_or(0, |&(_, entry)| entry)],
        )
    }
}

// TZif v2+ appends a POSIX rule for dates beyond its explicit transition table.
struct PosixZone {
    standard: i32,
    daylight: Option<(i32, PosixTransition, PosixTransition)>,
}

#[derive(Clone, Copy)]
struct PosixTransition {
    day: PosixDay,
    seconds: i32,
}

#[derive(Clone, Copy)]
enum PosixDay {
    MonthWeekday(u32, u32, u32),
    Julian(u32),
    Ordinal(u32),
}

impl PosixZone {
    fn parse(value: &str) -> Option<Self> {
        fn after_name(value: &str) -> Option<&str> {
            if let Some(value) = value.strip_prefix('<') {
                return value.split_once('>').map(|(_, rest)| rest);
            }
            let end = value.bytes().take_while(u8::is_ascii_alphabetic).count();
            (end >= 3).then_some(&value[end..])
        }
        fn offset(value: &str) -> Option<(i32, &str)> {
            let end = value
                .bytes()
                .take_while(|b| b.is_ascii_digit() || matches!(b, b'+' | b'-' | b':'))
                .count();
            Some((-posix_seconds(&value[..end])?, &value[end..]))
        }
        let (standard, rest) = offset(after_name(value)?)?;
        let daylight = if rest.is_empty() {
            None
        } else {
            let (value, transitions) = after_name(rest)?.split_once(',')?;
            let daylight = if value.is_empty() {
                standard + 3600
            } else {
                -posix_seconds(value)?
            };
            let (start, end) = transitions.split_once(',')?;
            Some((
                daylight,
                PosixTransition::parse(start)?,
                PosixTransition::parse(end)?,
            ))
        };
        FixedOffset::east_opt(standard)?;
        if let Some((offset, _, _)) = daylight {
            FixedOffset::east_opt(offset)?;
        }
        Some(Self { standard, daylight })
    }

    fn offset_at(&self, instant: i64) -> Option<i32> {
        let Some((daylight, start, end)) = self.daylight else {
            return Some(self.standard);
        };
        let year = DateTime::from_timestamp(instant + i64::from(self.standard), 0)?.year();
        let start = start.instant(year, self.standard)?;
        let end = end.instant(year, daylight)?;
        let during_daylight = if start < end {
            (start..end).contains(&instant)
        } else {
            instant >= start || instant < end
        };
        Some(if during_daylight {
            daylight
        } else {
            self.standard
        })
    }
}

fn posix_seconds(value: &str) -> Option<i32> {
    let mut parts = value.trim_start_matches(['-', '+']).split(':');
    let hours = parts.next()?.parse::<i32>().ok()?;
    let minutes = parts.next().unwrap_or("0").parse::<i32>().ok()?;
    let seconds = parts.next().unwrap_or("0").parse::<i32>().ok()?;
    if !(0..=167).contains(&hours)
        || !(0..60).contains(&minutes)
        || !(0..60).contains(&seconds)
        || parts.next().is_some()
    {
        return None;
    }
    let seconds = hours * 3600 + minutes * 60 + seconds;
    Some(if value.starts_with('-') {
        -seconds
    } else {
        seconds
    })
}

impl PosixTransition {
    fn parse(value: &str) -> Option<Self> {
        let (day, seconds) = value.split_once('/').unwrap_or((value, "2"));
        let day = if let Some(day) = day.strip_prefix('M') {
            let (month, rest) = day.split_once('.')?;
            let (week, weekday) = rest.split_once('.')?;
            let (month, week, weekday) = (
                month.parse().ok()?,
                week.parse().ok()?,
                weekday.parse().ok()?,
            );
            if !(1..=12).contains(&month) || !(1..=5).contains(&week) || weekday > 6 {
                return None;
            }
            PosixDay::MonthWeekday(month, week, weekday)
        } else if let Some(day) = day.strip_prefix('J') {
            let day = day.parse().ok()?;
            if !(1..=365).contains(&day) {
                return None;
            }
            PosixDay::Julian(day)
        } else {
            let day = day.parse().ok()?;
            if day > 365 {
                return None;
            }
            PosixDay::Ordinal(day)
        };
        Some(Self {
            day,
            seconds: posix_seconds(seconds)?,
        })
    }

    fn instant(self, year: i32, before: i32) -> Option<i64> {
        let (first, days) = match self.day {
            PosixDay::MonthWeekday(month, week, weekday) => {
                let first = NaiveDate::from_ymd_opt(year, month, 1)?;
                let shift = (weekday + 7 - first.weekday().num_days_from_sunday()) % 7;
                let days = shift + (week - 1) * 7;
                (
                    first,
                    if NaiveDate::from_ymd_opt(year, month, days + 1).is_some() {
                        days
                    } else {
                        days - 7
                    },
                )
            }
            PosixDay::Julian(day) => (
                NaiveDate::from_ymd_opt(year, 1, 1)?,
                day - 1 + u32::from(day >= 60 && NaiveDate::from_ymd_opt(year, 2, 29).is_some()),
            ),
            PosixDay::Ordinal(day) => (NaiveDate::from_ymd_opt(year, 1, 1)?, day),
        };
        Some(
            first.and_hms_opt(0, 0, 0)?.and_utc().timestamp()
                + i64::from(days) * 86400
                + i64::from(self.seconds - before),
        )
    }
}

/// Parse an ISO-local date or datetime as naive-UTC epoch millis.
pub(crate) fn parse_iso_ms(s: &str) -> Option<i64> {
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    for fmt in [
        "%Y-%m-%dT%H:%M:%S",
        "%Y-%m-%dT%H:%M",
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%d %H:%M",
    ] {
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

fn dt_from_ms(ms: i64) -> NaiveDateTime {
    DateTime::from_timestamp_millis(ms)
        .map(|d| d.naive_utc())
        .unwrap_or_default()
}

fn format_iso_datetime(dt: NaiveDateTime) -> String {
    let format = if dt.and_utc().timestamp() % 60 == 0 {
        "%Y-%m-%dT%H:%M"
    } else {
        "%Y-%m-%dT%H:%M:%S"
    };
    dt.format(format).to_string()
}

fn iso_datetime(ms: i64) -> String {
    format_iso_datetime(dt_from_ms(ms))
}

fn iso_date(ms: i64) -> String {
    dt_from_ms(ms).format("%Y-%m-%d").to_string()
}

/// Resolve a card's start/end into a naive-UTC millis range.
/// Timed events use their exact bounds (min 1h). All-day events span whole days:
/// start = start-date 00:00, end = (end-date + 1 day) 00:00, i.e. end-exclusive.
fn compute_bounds(card: &EventCard) -> (i64, i64) {
    let start = parse_iso_ms(&card.start).unwrap_or(0);
    if card.all_day {
        let end_day = parse_iso_ms(&card.end).unwrap_or(start);
        // Snap to midnight and make the end exclusive (last day fully included).
        let start_day = start.div_euclid(DAY_MS) * DAY_MS;
        let mut end = (end_day.div_euclid(DAY_MS) * DAY_MS) + DAY_MS;
        if end <= start_day {
            end = start_day + DAY_MS;
        }
        (start_day, end)
    } else {
        let mut end = parse_iso_ms(&card.end).unwrap_or(start);
        if end <= start {
            end = start + 3_600_000; // default 1h
        }
        (start, end)
    }
}

fn recur_until_ms(card: &EventCard) -> Option<i64> {
    if !card.recurrence.is_active() {
        return None;
    }
    let u = card.recurrence.until.trim();
    if u.is_empty() {
        return None;
    }
    if let Some(raw) = imported_until(&card.recurrence) {
        let (value, _) = parse_ics_datetime(raw, false)?;
        let ms = parse_iso_ms(&value)?;
        if !raw.ends_with('Z') || card.all_day {
            return Some(ms);
        }
        if let Some(zone) = event_zone(card, &card.time_zone, ms) {
            if let Some(local) = zone.at(ms) {
                return Some(local.naive_local().and_utc().timestamp_millis());
            }
        }
        // The display zone used for a floating series can differ per caller.
        return Some(ms + DAY_MS);
    }
    // Inclusive UNTIL date → end of that day.
    parse_iso_ms(u).map(|ms| ms.div_euclid(DAY_MS) * DAY_MS + DAY_MS - 1)
}

fn event_zone(card: &EventCard, name: &str, at: i64) -> Option<CalendarZone> {
    if name.is_empty() {
        return None;
    }
    if name == card.time_zone {
        if let Some(offset) =
            fixed_zone_offset(card, at).and_then(|offset| FixedOffset::east_opt(offset * 60))
        {
            return Some(CalendarZone::Fixed(offset));
        }
    }
    CalendarZone::named(name)
}

/// Advance a naive datetime by `k` periods of the given recurrence frequency.
fn advance(base: NaiveDateTime, freq: &str, step: i64, k: i64) -> Option<NaiveDateTime> {
    let n = step.checked_mul(k)?;
    match freq {
        "daily" => base.checked_add_signed(Duration::try_days(n)?),
        "weekly" => base.checked_add_signed(Duration::try_weeks(n)?),
        "monthly" => base.checked_add_months(Months::new(u32::try_from(n).ok()?)),
        "yearly" => base.checked_add_months(Months::new(u32::try_from(n.checked_mul(12)?).ok()?)),
        _ => Some(base),
    }
}

/// Expand a master event into concrete occurrences overlapping the window
/// `[from, to)` (naive-UTC millis). Non-recurring events yield at most one.
fn expand_occurrences(card: &EventCard, from: i64, to: i64) -> Vec<(i64, i64)> {
    let zone = (!card.all_day && card.recurrence.is_active())
        .then(|| event_zone(card, &card.time_zone, compute_bounds(card).0))
        .flatten();
    expand_in_zone(card, from, to, zone.as_ref())
}

fn expand_in_zone(
    card: &EventCard,
    from: i64,
    to: i64,
    zone: Option<&CalendarZone>,
) -> Vec<(i64, i64)> {
    if from >= to {
        return Vec::new();
    }
    // Keep window arithmetic within chrono's supported timestamp range.
    let from = from.max(DateTime::<Utc>::MIN_UTC.timestamp_millis());
    let to = to.min(DateTime::<Utc>::MAX_UTC.timestamp_millis());
    if from >= to {
        return Vec::new();
    }
    let (start_ms, end_ms) = compute_bounds(card);
    let duration = (end_ms - start_ms).max(0);
    let rec = &card.recurrence;

    if !rec.is_active() {
        if start_ms < to && end_ms > from {
            return vec![(start_ms, end_ms)];
        }
        return Vec::new();
    }

    let utc_until = imported_until(rec)
        .filter(|raw| !card.all_day && raw.ends_with('Z'))
        .and_then(|raw| parse_ics_datetime(raw, false))
        .and_then(|(value, _)| parse_iso_ms(&value));
    let until = if let Some(utc) = utc_until.filter(|_| zone.is_some()) {
        // A fall-back can make a wall time after the projected UNTIL occur
        // before it in UTC. Keep the coarse limit conservative.
        utc + DAY_MS
    } else if let Some(utc) = utc_until.filter(|_| card.time_zone.is_empty()) {
        // Legacy floating callers compare naive time and have no policy zone.
        utc
    } else {
        recur_until_ms(card).unwrap_or(i64::MAX)
    };
    let hard_to = to.min(until.saturating_add(1));
    let base = dt_from_ms(start_ms);
    let step = rec.step();
    let mut out: Vec<(i64, i64)> = Vec::new();
    let cap = 2000; // safety bound on iterations

    let mut weekdays = rec.by_weekday.clone();
    weekdays.retain(|d| (0..=6).contains(d));
    weekdays.sort_unstable();
    weekdays.dedup();
    let weekly_by_days = rec.freq == "weekly" && !weekdays.is_empty();
    let week_start = rec
        .week_start
        .filter(|day| (0..=6).contains(day))
        .unwrap_or(1);
    let week_offset = |day: i64| (day - week_start).rem_euclid(7);
    let base_offset = week_offset(i64::from(base.weekday().num_days_from_sunday()));
    let mut weekdays: Vec<_> = weekdays.into_iter().map(week_offset).collect();
    weekdays.sort_unstable();

    // Start far enough back to include occurrences still in progress. Use
    // calendar months for month/year rules so the estimate doesn't drift.
    let earliest = from.saturating_sub(duration).max(start_ms);
    let elapsed = earliest - start_ms;
    let month_index = |dt: NaiveDateTime| i64::from(dt.year()) * 12 + i64::from(dt.month0());
    let periods = match rec.freq.as_str() {
        "daily" => elapsed / DAY_MS,
        "weekly" => elapsed / (7 * DAY_MS),
        "monthly" => month_index(dt_from_ms(earliest)) - month_index(base),
        "yearly" => (month_index(dt_from_ms(earliest)) - month_index(base)) / 12,
        _ => 0,
    };
    let needs_count_scan =
        rec.count > 0 && zone.is_some_and(|zone| !matches!(zone, CalendarZone::Fixed(_)));
    let mut k = if needs_count_scan {
        0
    } else {
        (periods / step - 2).max(0)
    };
    let mut produced = if weekly_by_days && k > 0 {
        let first_week = weekdays.iter().filter(|&&day| day >= base_offset).count() as i64;
        first_week + (k - 1) * weekdays.len() as i64
    } else if rec.count > 0 && base.day() > 28 && matches!(rec.freq.as_str(), "monthly" | "yearly")
    {
        // Gregorian month lengths repeat every 400 years. Count at most one
        // cycle when fast-forwarding a series whose date skips some periods.
        let cycle = if rec.freq == "monthly" { 4800 } else { 400 };
        let normalized_base = base
            .with_year(base.year().rem_euclid(400) + 2000)
            .expect("equivalent Gregorian year");
        let cycle_step = step % cycle;
        let mut a = cycle;
        let mut b = cycle_step;
        while b != 0 {
            (a, b) = (b, a % b);
        }
        let periods_per_cycle = cycle / a;
        let valid = |periods| {
            (0..periods)
                .filter(|&index| {
                    advance(normalized_base, &rec.freq, cycle_step, index)
                        .is_some_and(|date| date.day() == base.day())
                })
                .count() as i64
        };
        let full_cycles = k / periods_per_cycle;
        full_cycles
            * if full_cycles > 0 {
                valid(periods_per_cycle)
            } else {
                0
            }
            + valid(k % periods_per_cycle)
    } else {
        k
    };
    if rec.count > 0 && produced >= rec.count {
        return out;
    }

    let mut iterations = 0;
    // Counted zoned series must resolve earlier candidates so a DST gap
    // never consumes COUNT. Allow long histories while bounding the work.
    let cap = if needs_count_scan { 200_000 } else { cap };
    loop {
        iterations += 1;
        if iterations > cap {
            break;
        }
        let Some(occ_base) = advance(base, &rec.freq, step, k) else {
            break;
        };
        let occ_base_ms = occ_base.and_utc().timestamp_millis();
        if matches!(rec.freq.as_str(), "monthly" | "yearly") && occ_base.day() != base.day() {
            if occ_base_ms >= hard_to {
                break;
            }
            k += 1;
            continue;
        }

        // Candidate occurrence start times for this period.
        let candidates: Vec<i64> = if weekly_by_days {
            let week_start_ms = occ_base_ms - base_offset * DAY_MS;
            weekdays
                .iter()
                .map(|d| week_start_ms + d * DAY_MS)
                .collect()
        } else {
            vec![occ_base_ms]
        };

        // Stop once even the earliest candidate is past the window.
        let min_candidate = candidates.iter().copied().min().unwrap_or(occ_base_ms);
        if min_candidate >= hard_to {
            break;
        }

        for cand in candidates {
            if cand < start_ms {
                continue; // never emit before the series start
            }
            if cand > until {
                continue;
            }
            if let Some(zone) = zone {
                let Some(instant) = zone.timestamp(cand, cand == start_ms) else {
                    continue;
                };
                if utc_until.is_some_and(|until| instant > until) {
                    continue;
                }
            }
            let occ_start = cand;
            let occ_end = occ_start + duration;
            if occ_start < to && occ_end > from {
                out.push((occ_start, occ_end));
            }
            // COUNT limits total occurrences produced across the whole series,
            // not just the windowed ones, so count every candidate at/after start.
            produced += 1;
            if rec.count > 0 && produced >= rec.count {
                return dedup_sorted(out);
            }
        }
        k += 1;
    }
    dedup_sorted(out)
}

fn dedup_sorted(mut v: Vec<(i64, i64)>) -> Vec<(i64, i64)> {
    v.sort_unstable();
    v.dedup();
    v
}

// ─────────────────────────── DB helpers ───────────────────────────

const SELECT_COLS: &str =
    "event_id, calendar_id, uid, title, location, all_day, start_ms, end_ms, recurs, recur_until_ms, event_json, created_at, updated_at";

fn row_to_card(row: &sqlx::sqlite::SqliteRow) -> (i64, EventCard) {
    let id: i64 = row.try_get("event_id").unwrap_or_default();
    let card_json: Option<String> = row.try_get("event_json").ok().flatten();
    let mut card = card_json
        .as_deref()
        .and_then(|s| serde_json::from_str::<EventCard>(s).ok())
        .unwrap_or_else(|| {
            let all_day = row.try_get("all_day").unwrap_or(false);
            let start = row.try_get("start_ms").unwrap_or_default();
            let end: i64 = row.try_get("end_ms").unwrap_or_default();
            EventCard {
                all_day,
                uid: row.try_get("uid").unwrap_or_default(),
                title: row.try_get("title").unwrap_or_default(),
                location: row.try_get("location").unwrap_or_default(),
                start: if all_day {
                    iso_date(start)
                } else {
                    iso_datetime(start)
                },
                end: if all_day {
                    iso_date(end.saturating_sub(1).max(start))
                } else {
                    iso_datetime(end)
                },
                ..EventCard::default()
            }
        });
    // Trust the stored calendar_id column as authoritative.
    if let Ok(cid) = row.try_get::<Option<i64>, _>("calendar_id") {
        card.calendar_id = cid;
    }
    (id, card)
}

async fn ensure_default_calendar(pool: &SqlitePool) -> Result<i64, AppError> {
    let mut conn = pool.acquire().await?;
    default_calendar(&mut conn).await
}

async fn default_calendar(conn: &mut SqliteConnection) -> Result<i64, AppError> {
    let select =
        "SELECT calendar_id FROM calendars ORDER BY is_default DESC, calendar_id ASC LIMIT 1";
    if let Some(id) = sqlx::query_scalar::<_, i64>(select)
        .fetch_optional(&mut *conn)
        .await?
    {
        return Ok(id);
    }
    sqlx::query(
        "INSERT INTO calendars (name, color, is_visible, is_default, sort_order)
         SELECT 'My Calendar', '#246bce', 1, 1, 0 WHERE NOT EXISTS (SELECT 1 FROM calendars)",
    )
    .execute(&mut *conn)
    .await?;
    Ok(sqlx::query_scalar(select).fetch_one(conn).await?)
}

async fn calendar_lookup(pool: &SqlitePool) -> std::collections::HashMap<i64, (String, String)> {
    let mut map = std::collections::HashMap::new();
    if let Ok(rows) = sqlx::query("SELECT calendar_id, name, color FROM calendars")
        .fetch_all(pool)
        .await
    {
        for r in rows {
            let id: i64 = r.try_get("calendar_id").unwrap_or_default();
            let name: String = r.try_get("name").unwrap_or_default();
            let color: String = r.try_get("color").unwrap_or_default();
            map.insert(id, (name, color));
        }
    }
    map
}

async fn upsert_event(
    pool: &SqlitePool,
    id: Option<i64>,
    card: &EventCard,
) -> Result<i64, AppError> {
    let mut conn = pool.acquire().await?;
    write_event(&mut conn, id, card).await
}

async fn write_event(
    conn: &mut SqliteConnection,
    id: Option<i64>,
    card: &EventCard,
) -> Result<i64, AppError> {
    let (start_ms, end_ms) = compute_bounds(card);
    let recurs = card.recurrence.is_active();
    let until_ms = recur_until_ms(card);
    let event_json = serde_json::to_string(card).unwrap_or_else(|_| "{}".to_string());
    // Local edits mark the row dirty so two-way sync pushes it to Google.
    let now_ms = chrono::Utc::now().timestamp_millis();

    if let Some(id) = id {
        sqlx::query(
            r#"
            UPDATE events SET
                calendar_id = ?, uid = ?, title = ?, location = ?, all_day = ?,
                start_ms = ?, end_ms = ?, recurs = ?, recur_until_ms = ?,
                event_json = ?, dirty = 1, local_updated_ms = MAX(?, COALESCE(local_updated_ms, 0) + 1),
                updated_at = CURRENT_TIMESTAMP
            WHERE event_id = ?
            "#,
        )
        .bind(card.calendar_id)
        .bind(&card.uid)
        .bind(&card.title)
        .bind(&card.location)
        .bind(card.all_day as i64)
        .bind(start_ms)
        .bind(end_ms)
        .bind(recurs as i64)
        .bind(until_ms)
        .bind(&event_json)
        .bind(now_ms)
        .bind(id)
        .execute(conn)
        .await?;
        Ok(id)
    } else {
        let res = sqlx::query(
            r#"
            INSERT INTO events
                (calendar_id, uid, title, location, all_day, start_ms, end_ms,
                 recurs, recur_until_ms, event_json, dirty, deleted, local_updated_ms,
                 created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
            "#,
        )
        .bind(card.calendar_id)
        .bind(&card.uid)
        .bind(&card.title)
        .bind(&card.location)
        .bind(card.all_day as i64)
        .bind(start_ms)
        .bind(end_ms)
        .bind(recurs as i64)
        .bind(until_ms)
        .bind(&event_json)
        .bind(now_ms)
        .execute(conn)
        .await?;
        Ok(res.last_insert_rowid())
    }
}

async fn fetch_card(pool: &SqlitePool, id: i64) -> Result<Option<(i64, EventCard)>, AppError> {
    let row = sqlx::query(&format!(
        "SELECT {SELECT_COLS} FROM events WHERE event_id = ? AND deleted = 0"
    ))
    .bind(id)
    .fetch_optional(pool)
    .await?;
    Ok(row.map(|r| row_to_card(&r)))
}

// ─────────────────────────── Event handlers ───────────────────────────

#[derive(Deserialize)]
pub struct RangeQuery {
    #[serde(default)]
    pub from: Option<i64>,
    #[serde(default)]
    pub to: Option<i64>,
    #[serde(default)]
    pub search: Option<String>,
    /// Comma-separated calendar ids to include (visible ones). Empty = all.
    #[serde(default)]
    pub calendars: Option<String>,
}

fn parse_id_csv(s: &Option<String>) -> Vec<i64> {
    s.as_deref()
        .map(|raw| {
            raw.split(',')
                .filter_map(|x| x.trim().parse::<i64>().ok())
                .collect()
        })
        .unwrap_or_default()
}

#[derive(sqlx::FromRow)]
struct OccurrenceOverride {
    event_id: i64,
    occurrence_start: i64,
    start_ms: i64,
    end_ms: i64,
    override_json: Option<String>,
    is_deleted: bool,
}

struct CalendarRange {
    cards: Vec<(i64, EventCard)>,
    moves: HashMap<i64, Vec<OccurrenceOverride>>,
}

async fn load_calendar_range(
    pool: &SqlitePool,
    from: i64,
    to: i64,
    cal_ids: &[i64],
    visible_only: bool,
) -> Result<CalendarRange, AppError> {
    let mut sql = format!("SELECT {SELECT_COLS} FROM events WHERE deleted = 0 AND ");
    // Overlap for one-off events, or a live recurrence that could reach the window.
    sql.push_str(
        "((recurs = 0 AND start_ms < ? AND end_ms > ?) \
          OR (recurs = 1 AND start_ms < ? AND (recur_until_ms IS NULL OR recur_until_ms + (end_ms - start_ms) > ?))
          OR (recurs = 1 AND EXISTS (SELECT 1 FROM calendar_occurrence_moves AS moved
              WHERE moved.event_id = events.event_id AND moved.start_ms < ? AND moved.end_ms > ?)))",
    );
    if visible_only {
        sql.push_str(
            " AND COALESCE((SELECT is_visible FROM calendars WHERE calendar_id = COALESCE(
                events.calendar_id, (SELECT calendar_id FROM calendars WHERE is_default = 1 LIMIT 1)
             )), events.calendar_id IS NULL) = 1",
        );
    }
    if !cal_ids.is_empty() {
        let placeholders = cal_ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
        sql.push_str(&format!(" AND calendar_id IN ({placeholders})"));
    }
    sql.push_str(" ORDER BY start_ms ASC");

    let mut query = sqlx::query(&sql)
        .bind(to)
        .bind(from)
        .bind(to)
        // Older databases may contain a UTC UNTIL projected to a civil date.
        .bind(from.saturating_sub(DAY_MS))
        .bind(to)
        .bind(from);
    for id in cal_ids {
        query = query.bind(id);
    }

    let mut tx = pool.begin().await?;
    let rows = query.fetch_all(&mut *tx).await?;
    let moves: Vec<OccurrenceOverride> = sqlx::query_as(
        "SELECT m.event_id, m.occurrence_start, m.start_ms, m.end_ms, m.override_json, m.is_deleted
         FROM calendar_occurrence_moves m JOIN events e ON e.event_id = m.event_id
         WHERE e.deleted = 0 AND ((m.start_ms < ? AND m.end_ms > ?)
           OR (m.occurrence_start < ? AND m.occurrence_start + (e.end_ms - e.start_ms) > ?))",
    )
    .bind(to)
    .bind(from)
    .bind(to)
    .bind(from)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let mut moves_by_event = HashMap::<i64, Vec<OccurrenceOverride>>::new();
    for entry in moves {
        moves_by_event
            .entry(entry.event_id)
            .or_default()
            .push(entry);
    }
    Ok(CalendarRange {
        cards: rows.iter().map(row_to_card).collect(),
        moves: moves_by_event,
    })
}

struct CalendarOccurrence<'a> {
    original: i64,
    start: i64,
    end: i64,
    moved: bool,
    override_json: Option<&'a str>,
}

fn calendar_occurrences<'a>(
    card: &EventCard,
    from: i64,
    to: i64,
    moves: &'a [OccurrenceOverride],
    zone: Option<&CalendarZone>,
) -> Vec<CalendarOccurrence<'a>> {
    let recurring = card.recurrence.is_active();
    let expanded = if zone.is_some() {
        expand_in_zone(card, from, to, zone)
    } else {
        expand_occurrences(card, from, to)
    };
    let mut result: Vec<_> = expanded
        .into_iter()
        .filter(|(start, _)| {
            !recurring || !moves.iter().any(|entry| entry.occurrence_start == *start)
        })
        .map(|(start, end)| CalendarOccurrence {
            original: start,
            start,
            end,
            moved: false,
            override_json: None,
        })
        .collect();
    if recurring {
        result.extend(
            moves
                .iter()
                .filter(|entry| {
                    let original = entry.occurrence_start;
                    !entry.is_deleted
                        && entry.start_ms < to
                        && entry.end_ms > from
                        && if zone.is_some() {
                            expand_in_zone(card, original, original.saturating_add(1), zone)
                                .iter()
                                .any(|(start, _)| *start == original)
                        } else {
                            occurrence_exists(card, original)
                        }
                })
                .map(|entry| CalendarOccurrence {
                    original: entry.occurrence_start,
                    start: entry.start_ms,
                    end: entry.end_ms,
                    moved: true,
                    override_json: entry.override_json.as_deref(),
                }),
        );
    }
    result
}

pub async fn list_events(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Query(q): Query<RangeQuery>,
) -> Result<Json<Vec<EventInstance>>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    ensure_default_calendar(&pool).await?;
    // Default window: a broad ± range so a bare request still returns something.
    let now = Utc::now().timestamp_millis();
    let from = q.from.unwrap_or(now - 365 * DAY_MS);
    let to = q.to.unwrap_or(now + 365 * DAY_MS);
    let range = load_calendar_range(&pool, from, to, &parse_id_csv(&q.calendars), false).await?;
    let needle = fold_for_search(q.search.as_deref().unwrap_or("").trim());
    let cals = calendar_lookup(&pool).await;
    let mut out: Vec<EventInstance> = Vec::new();
    for (id, card) in range.cards {
        let (name, color) = card
            .calendar_id
            .and_then(|cid| cals.get(&cid).cloned())
            .unwrap_or_else(|| (String::new(), "#246bce".to_string()));
        let is_recurring = card.recurrence.is_active();
        let moved = range.moves.get(&id).map(Vec::as_slice).unwrap_or_default();
        for occurrence in calendar_occurrences(&card, from, to, moved, None) {
            let CalendarOccurrence {
                original,
                start: occ_start,
                end: occ_end,
                override_json,
                ..
            } = occurrence;
            let mut inst_card = override_json
                .and_then(|value| serde_json::from_str::<EventCard>(value).ok())
                .unwrap_or_else(|| card.clone());
            if !needle.is_empty()
                && ![
                    &inst_card.title,
                    &inst_card.location,
                    &inst_card.description,
                ]
                .into_iter()
                .chain(
                    inst_card
                        .attendees
                        .iter()
                        .flat_map(|attendee| [&attendee.name, &attendee.email]),
                )
                .any(|value| fold_for_search(value).contains(&needle))
            {
                continue;
            }
            inst_card.calendar_id = card.calendar_id;
            inst_card.zone_observances.clear();
            if inst_card.all_day {
                inst_card.start = iso_date(occ_start);
                // stored end is inclusive last day → subtract the exclusive day
                inst_card.end = iso_date((occ_end - 1).max(occ_start));
            } else if (is_recurring && override_json.is_none())
                || compute_bounds(&inst_card) != (occ_start, occ_end)
            {
                inst_card.start = iso_datetime(occ_start);
                inst_card.end = iso_datetime(occ_end);
            }
            out.push(EventInstance {
                id,
                calendar_id: card.calendar_id,
                calendar_name: name.clone(),
                calendar_color: color.clone(),
                card: inst_card,
                start_ms: occ_start,
                end_ms: occ_end,
                is_recurring,
                instance_key: format!("{id}@{original}"),
            });
        }
    }
    out.sort_by_key(|e| e.start_ms);
    Ok(Json(out))
}

#[derive(Deserialize)]
#[serde(default)]
struct FreeSlotQuery {
    days: u32,
    duration_mins: u32,
    start_hour: u32,
    end_hour: u32,
    time_zone: Option<String>,
    calendars: Option<String>,
}

impl Default for FreeSlotQuery {
    fn default() -> Self {
        Self {
            days: 5,
            duration_mins: 30,
            start_hour: 9,
            end_hour: 17,
            time_zone: None,
            calendars: None,
        }
    }
}

#[derive(Debug, PartialEq, Eq, Serialize)]
struct FreeSlot {
    start: String,
    end: String,
}

/// Suggest starts on a 15-minute civil grid within weekday work windows.
/// Busy intervals and the requested duration are measured in elapsed time.
fn compute_free_slots(
    now: i64,
    query: &FreeSlotQuery,
    zone: &CalendarZone,
    mut busy: Vec<(i64, i64)>,
) -> Vec<FreeSlot> {
    busy.sort_unstable();
    let mut merged: Vec<(i64, i64)> = Vec::new();
    for (start, end) in busy {
        match merged.last_mut() {
            Some((_, last_end)) if start <= *last_end => *last_end = (*last_end).max(end),
            _ => merged.push((start, end)),
        }
    }
    let mut slots = Vec::new();
    let Some(today) = zone.at(now).map(|local| local.date_naive()) else {
        return slots;
    };
    for offset in 0..query.days {
        let Some(day) = today.checked_add_days(chrono::Days::new(u64::from(offset))) else {
            break;
        };
        if day.weekday().number_from_monday() > 5 {
            continue;
        }
        let midnight = day
            .and_time(chrono::NaiveTime::MIN)
            .and_utc()
            .timestamp_millis();
        let end_wall = midnight + i64::from(query.end_hour) * 60 * MINUTE_MS;
        let Some(end_of_work) = zone.timestamp(end_wall, true) else {
            continue;
        };
        for minute in (query.start_hour * 60..query.end_hour * 60).step_by(15) {
            let wall = midnight + i64::from(minute) * MINUTE_MS;
            let Some(start) = zone.timestamp(wall, false) else {
                continue;
            };
            let end = start + i64::from(query.duration_mins) * MINUTE_MS;
            if start < now || end > end_of_work {
                continue;
            }
            let index = merged.partition_point(|&(_, busy_end)| busy_end <= start);
            if merged
                .get(index)
                .is_some_and(|&(busy_start, _)| busy_start < end)
            {
                continue;
            }
            if let (Some(start), Some(end)) = (zone.at(start), zone.at(end)) {
                slots.push(FreeSlot {
                    start: start.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
                    end: end.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
                });
            }
        }
    }
    slots
}

fn availability_zone(
    card: &EventCard,
    name: &str,
    wall: i64,
    display: &CalendarZone,
) -> Option<CalendarZone> {
    if card.all_day || name.is_empty() {
        Some(display.clone())
    } else {
        event_zone(card, name, wall)
    }
}

fn busy_interval(
    card: &EventCard,
    occurrence: &CalendarOccurrence<'_>,
    display: &CalendarZone,
    identities: &[String],
) -> Option<(i64, i64)> {
    let override_card = occurrence
        .override_json
        .and_then(|raw| serde_json::from_str::<EventCard>(raw).ok());
    let effective = override_card.as_ref().unwrap_or(card);
    if !effective.busy
        || effective.status.eq_ignore_ascii_case("cancelled")
        || effective.attendees.iter().any(|attendee| {
            attendee.status.eq_ignore_ascii_case("declined")
                && identities
                    .iter()
                    .any(|address| address.trim().eq_ignore_ascii_case(attendee.email.trim()))
        })
    {
        return None;
    }
    let start_zone = availability_zone(effective, &effective.time_zone, occurrence.start, display)?;
    let end_zone = if effective.end_time_zone.is_empty() {
        start_zone.clone()
    } else {
        availability_zone(effective, &effective.end_time_zone, occurrence.end, display)?
    };
    let start = start_zone.timestamp(occurrence.start, true)?;
    let project_end = |stored: i64| {
        let wall = if !effective.all_day
            && !effective.end_time_zone.is_empty()
            && effective.end_time_zone != effective.time_zone
            && (!occurrence.moved || override_card.is_some())
        {
            parse_iso_ms(&effective.end).unwrap_or(stored)
        } else {
            stored
        };
        end_zone.timestamp(wall, true)
    };
    let end = if card.recurrence.is_active()
        && !occurrence.moved
        && !card.all_day
        && !card.time_zone.is_empty()
    {
        // Preserve the elapsed duration of the master DTEND while keeping
        // each start in the series' local wall-clock time.
        let (base_start, base_end) = compute_bounds(card);
        let base_instant = start_zone.timestamp(base_start, true)?;
        start + (project_end(base_end)? - base_instant).max(0)
    } else {
        project_end(occurrence.end)?
    };
    (end > start).then_some((start, end))
}

async fn free_slots(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Query(query): Query<FreeSlotQuery>,
) -> Result<Json<Vec<FreeSlot>>, AppError> {
    if !(1..=31).contains(&query.days)
        || !(1..=24 * 60).contains(&query.duration_mins)
        || query.start_hour >= query.end_hour
        || query.end_hour > 24
    {
        return Err(AppError::BadRequest(
            "Invalid free-slot search range or duration.".into(),
        ));
    }
    let display = match query.time_zone.as_deref() {
        Some(name) => CalendarZone::named(name)
            .ok_or_else(|| AppError::BadRequest("Unknown calendar time zone.".into()))?,
        None => CalendarZone::Local,
    };
    let pool = db::get_existing_user_db_pool(&state, account_id).await?;
    let general = state.require_general_pool().await?;
    let address: Option<String> =
        sqlx::query_scalar("SELECT email_address FROM accounts WHERE account_id = ?")
            .bind(account_id)
            .fetch_one(&general)
            .await?;
    let mut identities: Vec<String> = sqlx::query_scalar("SELECT address FROM identities")
        .fetch_all(&pool)
        .await?;
    identities.extend(address);
    identities.retain(|address| !address.trim().is_empty());

    let now = Utc::now().timestamp_millis();
    // The cache indexes wall times. Allow both display and event offsets,
    // including events whose wall date differs from their display date.
    let from = now - 2 * DAY_MS;
    let to = now + (i64::from(query.days) + 2) * DAY_MS;
    let range = load_calendar_range(&pool, from, to, &parse_id_csv(&query.calendars), true).await?;
    let mut busy = Vec::new();
    for (id, card) in range.cards {
        let moves = range.moves.get(&id).map_or(&[][..], Vec::as_slice);
        let zone = (!card.all_day)
            .then(|| availability_zone(&card, &card.time_zone, compute_bounds(&card).0, &display))
            .flatten();
        for occurrence in calendar_occurrences(&card, from, to, moves, zone.as_ref()) {
            busy.extend(busy_interval(&card, &occurrence, &display, &identities));
        }
    }
    Ok(Json(compute_free_slots(now, &query, &display, busy)))
}

pub async fn get_event(
    State(state): State<Arc<AppState>>,
    Path((account_id, event_id)): Path<(i64, i64)>,
) -> Result<Json<EventInstance>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    let (id, card) = fetch_card(&pool, event_id)
        .await?
        .ok_or_else(|| AppError::BadRequest("Event not found".into()))?;
    let cals = calendar_lookup(&pool).await;
    let (name, color) = card
        .calendar_id
        .and_then(|cid| cals.get(&cid).cloned())
        .unwrap_or_else(|| (String::new(), "#246bce".to_string()));
    let (start_ms, end_ms) = compute_bounds(&card);
    let is_recurring = card.recurrence.is_active();
    Ok(Json(EventInstance {
        id,
        calendar_id: card.calendar_id,
        calendar_name: name,
        calendar_color: color,
        card,
        start_ms,
        end_ms,
        is_recurring,
        instance_key: format!("{id}@{start_ms}"),
    }))
}

async fn resolve_calendar_id(pool: &SqlitePool, requested: Option<i64>) -> Result<i64, AppError> {
    let mut conn = pool.acquire().await?;
    resolve_calendar(&mut conn, requested).await
}

async fn resolve_calendar(
    conn: &mut SqliteConnection,
    requested: Option<i64>,
) -> Result<i64, AppError> {
    if let Some(cid) = requested {
        let exists = sqlx::query_scalar::<_, i64>("SELECT 1 FROM calendars WHERE calendar_id = ?")
            .bind(cid)
            .fetch_optional(&mut *conn)
            .await?;
        if exists.is_some() {
            return Ok(cid);
        }
    }
    default_calendar(conn).await
}

pub async fn create_event(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Json(mut card): Json<EventCard>,
) -> Result<Json<EventInstance>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    if card.uid.trim().is_empty() {
        card.uid = new_uid();
    }
    card.calendar_id = Some(resolve_calendar_id(&pool, card.calendar_id).await?);
    let id = upsert_event(&pool, None, &card).await?;
    load_instance(&pool, id).await
}

pub async fn update_event(
    State(state): State<Arc<AppState>>,
    Path((account_id, event_id)): Path<(i64, i64)>,
    Json(mut card): Json<EventCard>,
) -> Result<Json<EventInstance>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    let existing = fetch_card(&pool, event_id)
        .await?
        .ok_or_else(|| AppError::BadRequest("Event not found".into()))?;
    if card.uid.trim().is_empty() {
        card.uid = if existing.1.uid.trim().is_empty() {
            new_uid()
        } else {
            existing.1.uid.clone()
        };
    }
    card.calendar_id = Some(resolve_calendar_id(&pool, card.calendar_id).await?);
    upsert_event(&pool, Some(event_id), &card).await?;
    load_instance(&pool, event_id).await
}

#[derive(Clone, sqlx::FromRow)]
pub(crate) struct OccurrenceChange {
    pub occurrence_start: i64,
    pub start_ms: i64,
    pub end_ms: i64,
    pub override_json: Option<String>,
    pub is_deleted: bool,
    pub revision: i64,
}

impl OccurrenceChange {
    pub(crate) fn from_remote(
        master: &EventCard,
        original: i64,
        card: Option<EventCard>,
    ) -> Option<Self> {
        if !master.recurrence.is_active() || !occurrence_exists(master, original) {
            return None;
        }
        let (start_ms, end_ms, override_json, is_deleted) = match card {
            Some(mut card) => {
                card.uid = master.uid.clone();
                card.calendar_id = master.calendar_id;
                card.recurrence = Recurrence::default();
                let (start, end) = compute_bounds(&card);
                (start, end, Some(serde_json::to_string(&card).ok()?), false)
            }
            None => (original, original, None, true),
        };
        Some(Self {
            occurrence_start: original,
            start_ms,
            end_ms,
            override_json,
            is_deleted,
            revision: 0,
        })
    }

    pub(crate) fn card(&self, master: &EventCard) -> EventCard {
        let mut card: EventCard = self
            .override_json
            .as_deref()
            .and_then(|raw| serde_json::from_str(raw).ok())
            .unwrap_or_else(|| master.clone());
        card.uid = master.uid.clone();
        card.recurrence = Recurrence::default();
        if self.override_json.is_none() || compute_bounds(&card) != (self.start_ms, self.end_ms) {
            card.start = if card.all_day {
                iso_date(self.start_ms)
            } else {
                iso_datetime(self.start_ms)
            };
            card.end = if card.all_day {
                iso_date(self.end_ms - 1)
            } else {
                iso_datetime(self.end_ms)
            };
        }
        card
    }
}

pub(crate) async fn occurrence_changes(
    pool: &SqlitePool,
    event_id: i64,
    master: &EventCard,
) -> Result<Vec<OccurrenceChange>, AppError> {
    let mut rows: Vec<OccurrenceChange> = sqlx::query_as(
        "SELECT occurrence_start, start_ms, end_ms, override_json, is_deleted, revision
         FROM calendar_occurrence_moves WHERE event_id = ? ORDER BY occurrence_start",
    )
    .bind(event_id)
    .fetch_all(pool)
    .await?;
    rows.retain(|change| {
        master.recurrence.is_active() && occurrence_exists(master, change.occurrence_start)
    });
    Ok(rows)
}

pub(crate) async fn receive_occurrences(
    pool: &SqlitePool,
    event_id: i64,
    changes: &[OccurrenceChange],
    replace: bool,
) -> Result<(), AppError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    write_occurrences(&mut tx, event_id, changes, replace).await?;
    tx.commit().await?;
    Ok(())
}

async fn write_occurrences(
    conn: &mut sqlx::SqliteConnection,
    event_id: i64,
    changes: &[OccurrenceChange],
    replace: bool,
) -> Result<(), AppError> {
    if replace {
        sqlx::query("DELETE FROM calendar_occurrence_moves WHERE event_id = ? AND revision = 0")
            .bind(event_id)
            .execute(&mut *conn)
            .await?;
    }
    for change in changes {
        sqlx::query(
            "INSERT INTO calendar_occurrence_moves (event_id, occurrence_start, start_ms, end_ms, override_json, is_deleted, revision)
             VALUES (?, ?, ?, ?, ?, ?, 0) ON CONFLICT(event_id, occurrence_start)
             DO UPDATE SET start_ms = excluded.start_ms, end_ms = excluded.end_ms,
                           override_json = excluded.override_json, is_deleted = excluded.is_deleted
             WHERE calendar_occurrence_moves.revision = 0",
        ).bind(event_id).bind(change.occurrence_start).bind(change.start_ms).bind(change.end_ms)
            .bind(&change.override_json).bind(change.is_deleted).execute(&mut *conn).await?;
    }
    Ok(())
}

pub(crate) async fn mark_occurrence_pushed(
    pool: &SqlitePool,
    event_id: i64,
    change: &OccurrenceChange,
) -> Result<(), AppError> {
    sqlx::query("UPDATE calendar_occurrence_moves SET revision = 0 WHERE event_id = ? AND occurrence_start = ? AND revision = ?")
        .bind(event_id).bind(change.occurrence_start).bind(change.revision).execute(pool).await?;
    Ok(())
}

pub(crate) fn occurrence_key(value: &str) -> Option<i64> {
    parse_iso_ms(value)
}

fn occurrence_exists(card: &EventCard, original: i64) -> bool {
    expand_occurrences(card, original, original.saturating_add(1))
        .iter()
        .any(|(start, _)| *start == original)
}

#[derive(Deserialize)]
pub struct MoveOccurrence {
    original: i64,
    start: String,
    end: String,
}

pub async fn move_occurrence(
    State(state): State<Arc<AppState>>,
    Path((account_id, event_id)): Path<(i64, i64)>,
    Json(change): Json<MoveOccurrence>,
) -> Result<Json<serde_json::Value>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    let mut card = fetch_card(&pool, event_id)
        .await?
        .map(|(_, card)| card)
        .ok_or_else(|| AppError::BadRequest("Event not found".into()))?;
    if !card.recurrence.is_active() || !occurrence_exists(&card, change.original) {
        return Err(AppError::BadRequest(
            "The event occurrence is no longer available.".into(),
        ));
    }
    if parse_iso_ms(&change.start).is_none() || parse_iso_ms(&change.end).is_none() {
        return Err(AppError::BadRequest("Invalid occurrence dates.".into()));
    }
    card.start = change.start;
    card.end = change.end;
    let (start, end) = compute_bounds(&card);
    sqlx::query(
        "INSERT INTO calendar_occurrence_moves (event_id, occurrence_start, start_ms, end_ms)
         VALUES (?, ?, ?, ?) ON CONFLICT(event_id, occurrence_start)
         DO UPDATE SET start_ms = excluded.start_ms, end_ms = excluded.end_ms,
                       revision = calendar_occurrence_moves.revision + 1
         WHERE calendar_occurrence_moves.is_deleted = 0",
    )
    .bind(event_id)
    .bind(change.original)
    .bind(start)
    .bind(end)
    .execute(&pool)
    .await?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct ChangeOccurrence {
    original: i64,
    card: Option<EventCard>,
}

pub async fn change_occurrence(
    State(state): State<Arc<AppState>>,
    Path((account_id, event_id)): Path<(i64, i64)>,
    Json(change): Json<ChangeOccurrence>,
) -> Result<Json<serde_json::Value>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    let master = fetch_card(&pool, event_id)
        .await?
        .map(|(_, card)| card)
        .ok_or_else(|| AppError::BadRequest("Event not found".into()))?;
    if !master.recurrence.is_active() || !occurrence_exists(&master, change.original) {
        return Err(AppError::BadRequest(
            "The event occurrence is no longer available.".into(),
        ));
    }
    let (start, end, json, deleted) = match change.card {
        Some(mut card) => {
            if parse_iso_ms(&card.start).is_none() || parse_iso_ms(&card.end).is_none() {
                return Err(AppError::BadRequest("Invalid occurrence dates.".into()));
            }
            card.calendar_id = master.calendar_id;
            card.uid = master.uid;
            card.recurrence = Recurrence::default();
            let (start, end) = compute_bounds(&card);
            let json = serde_json::to_string(&card)
                .map_err(|error| AppError::BadRequest(error.to_string()))?;
            (start, end, Some(json), false)
        }
        None => (change.original, change.original, None, true),
    };
    sqlx::query(
        "INSERT INTO calendar_occurrence_moves (event_id, occurrence_start, start_ms, end_ms, override_json, is_deleted)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(event_id, occurrence_start)
         DO UPDATE SET start_ms = excluded.start_ms, end_ms = excluded.end_ms,
                       override_json = excluded.override_json, is_deleted = excluded.is_deleted,
                       revision = calendar_occurrence_moves.revision + 1",
    ).bind(event_id).bind(change.original).bind(start).bind(end).bind(json).bind(deleted)
      .execute(&pool).await?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

async fn load_instance(pool: &SqlitePool, id: i64) -> Result<Json<EventInstance>, AppError> {
    let (id, card) = fetch_card(pool, id)
        .await?
        .ok_or_else(|| AppError::BadRequest("Failed to load event".into()))?;
    let cals = calendar_lookup(pool).await;
    let (name, color) = card
        .calendar_id
        .and_then(|cid| cals.get(&cid).cloned())
        .unwrap_or_else(|| (String::new(), "#246bce".to_string()));
    let (start_ms, end_ms) = compute_bounds(&card);
    let is_recurring = card.recurrence.is_active();
    Ok(Json(EventInstance {
        id,
        calendar_id: card.calendar_id,
        calendar_name: name,
        calendar_color: color,
        card,
        start_ms,
        end_ms,
        is_recurring,
        instance_key: format!("{id}@{start_ms}"),
    }))
}

pub async fn delete_event(
    State(state): State<Arc<AppState>>,
    Path((account_id, event_id)): Path<(i64, i64)>,
) -> Result<Json<serde_json::Value>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    soft_or_hard_delete(&pool, "events", "event_id", event_id).await?;
    Ok(Json(json!({ "status": "success" })))
}

/// Tombstone a row if it is linked to a remote (Google) item so the deletion can
/// be pushed; otherwise remove it outright. Shared shape across the syncable
/// stores.
pub async fn soft_or_hard_delete(
    pool: &SqlitePool,
    table: &str,
    id_col: &str,
    id: i64,
) -> Result<(), AppError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let remote_id: Option<String> =
        sqlx::query_scalar(&format!("SELECT remote_id FROM {table} WHERE {id_col} = ?"))
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?
            .flatten();
    if remote_id.as_deref().map(|s| !s.is_empty()).unwrap_or(false) {
        let now_ms = chrono::Utc::now().timestamp_millis();
        sqlx::query(&format!(
            "UPDATE {table} SET deleted = 1, dirty = 1, local_updated_ms = ? WHERE {id_col} = ?"
        ))
        .bind(now_ms)
        .bind(id)
        .execute(&mut *tx)
        .await?;
    } else {
        sqlx::query(&format!("DELETE FROM {table} WHERE {id_col} = ?"))
            .bind(id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(())
}

/// Hard-remove a row (used by sync for confirmed remote deletions / drops).
pub async fn sync_hard_delete(
    pool: &SqlitePool,
    table: &str,
    id_col: &str,
    id: i64,
) -> Result<(), AppError> {
    sqlx::query(&format!("DELETE FROM {table} WHERE {id_col} = ?"))
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}

/// Delete only the row that was inspected before the remote operation.
pub(crate) async fn dav_delete_if_unchanged(
    pool: &SqlitePool,
    table: &str,
    snapshot: (i64, i64, &str, Option<&str>),
    deleted: bool,
) -> Result<bool, AppError> {
    let (id, local_ms, payload, remote_id) = snapshot;
    let (id_col, payload_col, guard) = match table {
        "events" => (
            "event_id",
            "event_json",
            "AND (deleted = 1 OR NOT EXISTS (
                SELECT 1 FROM calendar_occurrence_moves
                WHERE event_id = events.event_id AND revision <> 0
            ))",
        ),
        "tasks" => ("task_id", "task_json", ""),
        "contacts" => ("contact_id", "card_json", ""),
        _ => unreachable!("unknown sync table"),
    };
    let result = sqlx::query(&format!(
        "DELETE FROM {table} WHERE {id_col} = ?
         AND COALESCE(local_updated_ms, 0) = ? AND COALESCE({payload_col}, '') = ?
         AND remote_id IS ? AND deleted = ? AND (deleted = 1 OR dirty = 0) {guard}"
    ))
    .bind(id)
    .bind(local_ms)
    .bind(payload)
    .bind(remote_id)
    .bind(deleted)
    .execute(pool)
    .await?;
    Ok(result.rows_affected() != 0)
}

/// Record the server's identity and version even if a newer local edit is pending.
pub(crate) async fn sync_mark_pushed(
    pool: &SqlitePool,
    table: &str,
    id_col: &str,
    snapshot: (i64, i64, &str),
    remote_id: &str,
    etag: Option<&str>,
    remote_ms: i64,
) -> Result<(), AppError> {
    let (id, local_ms, payload) = snapshot;
    let payload_col = match table {
        "events" => "event_json",
        "tasks" => "task_json",
        "contacts" => "card_json",
        _ => unreachable!("unknown sync table"),
    };
    sqlx::query(&format!(
        "UPDATE {table} SET remote_id = ?, etag = ?, remote_updated_ms = ?,
            dirty = CASE WHEN deleted = 0 AND COALESCE(local_updated_ms, 0) = ?
                AND COALESCE({payload_col}, '') = ? THEN 0 ELSE dirty END
         WHERE {id_col} = ?"
    ))
    .bind(remote_id)
    .bind(etag)
    .bind(remote_ms)
    .bind(local_ms)
    .bind(payload)
    .bind(id)
    .execute(pool)
    .await?;
    Ok(())
}

/// Insert or overwrite an event from an authoritative remote (Google) copy. The
/// row is written clean (dirty = 0, deleted = 0) with its remote identity.
pub async fn sync_write_event(
    pool: &SqlitePool,
    id: Option<i64>,
    card: &EventCard,
    remote_id: &str,
    etag: Option<&str>,
    remote_ms: i64,
) -> Result<i64, AppError> {
    let mut conn = pool.acquire().await?;
    write_remote_event(&mut conn, id, card, remote_id, etag, remote_ms).await
}

pub(crate) async fn receive_dav_series(
    pool: &SqlitePool,
    id: Option<i64>,
    card: &EventCard,
    remote_id: &str,
    etag: &str,
    changes: &[OccurrenceChange],
) -> Result<bool, AppError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(id) = id {
        let clean: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM events WHERE event_id = ? AND dirty = 0 AND deleted = 0)",
        )
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
        if !clean {
            return Ok(false);
        }
    }
    let id = write_remote_event(&mut tx, id, card, remote_id, Some(etag), 0).await?;
    write_occurrences(&mut tx, id, changes, true).await?;
    tx.commit().await?;
    Ok(true)
}

async fn write_remote_event(
    conn: &mut sqlx::SqliteConnection,
    id: Option<i64>,
    card: &EventCard,
    remote_id: &str,
    etag: Option<&str>,
    remote_ms: i64,
) -> Result<i64, AppError> {
    let (start_ms, end_ms) = compute_bounds(card);
    let recurs = card.recurrence.is_active();
    let until_ms = recur_until_ms(card);
    let event_json = serde_json::to_string(card).unwrap_or_else(|_| "{}".to_string());
    if let Some(id) = id {
        sqlx::query(
            r#"
            UPDATE events SET
                calendar_id = ?, uid = ?, title = ?, location = ?, all_day = ?,
                start_ms = ?, end_ms = ?, recurs = ?, recur_until_ms = ?, event_json = ?,
                remote_id = ?, etag = ?, remote_updated_ms = ?, local_updated_ms = ?,
                dirty = 0, deleted = 0, updated_at = CURRENT_TIMESTAMP
            WHERE event_id = ?
            "#,
        )
        .bind(card.calendar_id)
        .bind(&card.uid)
        .bind(&card.title)
        .bind(&card.location)
        .bind(card.all_day as i64)
        .bind(start_ms)
        .bind(end_ms)
        .bind(recurs as i64)
        .bind(until_ms)
        .bind(&event_json)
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
            INSERT INTO events
                (calendar_id, uid, title, location, all_day, start_ms, end_ms, recurs,
                 recur_until_ms, event_json, remote_id, etag, remote_updated_ms, local_updated_ms,
                 dirty, deleted, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
            "#,
        )
        .bind(card.calendar_id).bind(&card.uid).bind(&card.title).bind(&card.location)
        .bind(card.all_day as i64).bind(start_ms).bind(end_ms).bind(recurs as i64).bind(until_ms)
        .bind(&event_json).bind(remote_id).bind(etag).bind(remote_ms).bind(remote_ms)
        .execute(&mut *conn).await?;
        Ok(res.last_insert_rowid())
    }
}

// ─────────────────────────── Backend preference ───────────────────────────
//
// Which sync backend the account uses for the calendar: "", "google", "caldav" or
// "local". See [`crate::db::get_backend_pref`] for how (and where) the choice is
// stored; contacts and tasks have the same pair of routes.

pub async fn get_calendar_backend(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<serde_json::Value>, AppError> {
    let backend = db::get_backend_pref(&state, account_id, "calendar_backend", "caldav").await?;
    Ok(Json(json!({ "backend": backend })))
}

#[derive(Deserialize)]
pub struct BackendBody {
    #[serde(default)]
    pub backend: String,
}

pub async fn set_calendar_backend(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Json(body): Json<BackendBody>,
) -> Result<Json<serde_json::Value>, AppError> {
    let backend = db::set_backend_pref(
        &state,
        account_id,
        "calendar_backend",
        "caldav",
        &body.backend,
    )
    .await?;
    Ok(Json(json!({ "backend": backend })))
}

// ─────────────────────────── Calendar handlers ───────────────────────────

pub async fn get_calendars(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<serde_json::Value>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    ensure_default_calendar(&pool).await?;

    let rows = sqlx::query(
        r#"
        SELECT c.calendar_id, c.name, c.color, c.is_visible, c.is_default, c.remote_id,
               (SELECT COUNT(*) FROM events e WHERE e.calendar_id = c.calendar_id) AS cnt
        FROM calendars c
        ORDER BY c.is_default DESC, c.sort_order ASC, LOWER(c.name) ASC
        "#,
    )
    .fetch_all(&pool)
    .await?;

    let mut calendars: Vec<CalendarSummary> = Vec::new();
    let mut total: i64 = 0;
    for r in &rows {
        let cnt: i64 = r.try_get("cnt").unwrap_or_default();
        total += cnt;
        calendars.push(CalendarSummary {
            calendar_id: r.try_get("calendar_id").unwrap_or_default(),
            name: r.try_get("name").unwrap_or_default(),
            color: r.try_get("color").unwrap_or_default(),
            is_visible: r.try_get::<i64, _>("is_visible").unwrap_or(1) != 0,
            is_default: r.try_get::<i64, _>("is_default").unwrap_or(0) != 0,
            google_calendar: r
                .try_get::<Option<String>, _>("remote_id")
                .ok()
                .flatten()
                .is_some_and(|id| !id.is_empty() && !id.contains("://")),
            count: cnt,
        });
    }

    Ok(Json(json!({ "calendars": calendars, "total": total })))
}

#[derive(Deserialize)]
pub struct CalendarBody {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default, rename = "isVisible")]
    pub is_visible: Option<bool>,
}

pub async fn create_calendar(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Json(body): Json<CalendarBody>,
) -> Result<Json<CalendarSummary>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    let name = body
        .name
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if name.is_empty() {
        return Err(AppError::BadRequest("Calendar name is required".into()));
    }
    let color = sanitize_color(body.color.as_deref().unwrap_or("#8e44ad"));
    let res = sqlx::query(
        "INSERT INTO calendars (name, color, is_visible, is_default, sort_order) VALUES (?, ?, 1, 0, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM calendars))",
    )
    .bind(&name)
    .bind(&color)
    .execute(&pool)
    .await?;
    Ok(Json(CalendarSummary {
        calendar_id: res.last_insert_rowid(),
        name,
        color,
        is_visible: true,
        is_default: false,
        google_calendar: false,
        count: 0,
    }))
}

pub async fn update_calendar(
    State(state): State<Arc<AppState>>,
    Path((account_id, calendar_id)): Path<(i64, i64)>,
    Json(body): Json<CalendarBody>,
) -> Result<Json<serde_json::Value>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    if let Some(name) = body.name.as_deref().map(str::trim) {
        if !name.is_empty() {
            sqlx::query("UPDATE calendars SET name = ? WHERE calendar_id = ?")
                .bind(name)
                .bind(calendar_id)
                .execute(&pool)
                .await?;
        }
    }
    if let Some(color) = body.color.as_deref() {
        sqlx::query("UPDATE calendars SET color = ? WHERE calendar_id = ?")
            .bind(sanitize_color(color))
            .bind(calendar_id)
            .execute(&pool)
            .await?;
    }
    if let Some(vis) = body.is_visible {
        sqlx::query("UPDATE calendars SET is_visible = ? WHERE calendar_id = ?")
            .bind(vis as i64)
            .bind(calendar_id)
            .execute(&pool)
            .await?;
    }
    Ok(Json(json!({ "status": "success" })))
}

pub async fn delete_calendar(
    State(state): State<Arc<AppState>>,
    Path((account_id, calendar_id)): Path<(i64, i64)>,
) -> Result<Json<serde_json::Value>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    delete_calendar_in_db(&pool, calendar_id).await?;
    Ok(Json(json!({ "status": "success" })))
}

async fn delete_calendar_in_db(pool: &SqlitePool, calendar_id: i64) -> Result<(), AppError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM calendars")
        .fetch_one(&mut *tx)
        .await?;
    if count <= 1 {
        return Err(AppError::BadRequest(
            "You can't delete your only calendar.".into(),
        ));
    }
    sqlx::query("DELETE FROM events WHERE calendar_id = ?")
        .bind(calendar_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM calendars WHERE calendar_id = ?")
        .bind(calendar_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "UPDATE calendars SET is_default = 1
         WHERE calendar_id = (SELECT MIN(calendar_id) FROM calendars)
           AND NOT EXISTS (SELECT 1 FROM calendars WHERE is_default = 1)",
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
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

// ─────────────────────────── ICS import / export ───────────────────────────

#[derive(Deserialize)]
pub struct ImportBody {
    #[serde(default)]
    pub ics: String,
    #[serde(default, rename = "calendarId")]
    pub calendar_id: Option<i64>,
}

pub async fn import_events(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    request: Request,
) -> Result<Json<serde_json::Value>, Response> {
    let raw_calendar = request
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| {
            value
                .split(';')
                .next()
                .unwrap_or_default()
                .trim()
                .eq_ignore_ascii_case("text/calendar")
        });
    let (calendar_id, cards) = if raw_calendar {
        let Query(query) = Query::<ImportBody>::try_from_uri(request.uri())
            .map_err(IntoResponse::into_response)?;
        let bytes = Bytes::from_request(request, &state)
            .await
            .map_err(IntoResponse::into_response)?;
        let lines = unfold_ics_bytes(&bytes).map_err(|_| {
            AppError::BadRequest("The calendar file contains invalid UTF-8.".into()).into_response()
        })?;
        (query.calendar_id, parse_ics_lines(&lines))
    } else {
        let Json(body) = Json::<ImportBody>::from_request(request, &state)
            .await
            .map_err(IntoResponse::into_response)?;
        (body.calendar_id, parse_ics(&body.ics))
    };
    let pool = db::get_user_db_pool(&state, account_id)
        .await
        .map_err(IntoResponse::into_response)?;
    import_calendar_cards(&pool, calendar_id, cards)
        .await
        .map(Json)
        .map_err(IntoResponse::into_response)
}

async fn import_calendar_cards(
    pool: &SqlitePool,
    calendar_id: Option<i64>,
    cards: Vec<EventCard>,
) -> Result<serde_json::Value, AppError> {
    if cards.is_empty() {
        return Err(AppError::BadRequest(
            "No calendar events found in this file. Choose an .ics file exported from another calendar app.".into(),
        ));
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let target = resolve_calendar(&mut tx, calendar_id).await?;
    // A local or remote edit of the occurrence itself relinquishes file
    // ownership. A sync acknowledgement only changes the revision.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS calendar_imported_occurrences (
            event_id INTEGER NOT NULL,
            occurrence_start INTEGER NOT NULL,
            PRIMARY KEY (event_id, occurrence_start),
            FOREIGN KEY (event_id, occurrence_start)
                REFERENCES calendar_occurrence_moves(event_id, occurrence_start) ON DELETE CASCADE
         )",
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "CREATE TRIGGER IF NOT EXISTS calendar_occurrence_edited
         AFTER UPDATE OF start_ms, end_ms, override_json, is_deleted ON calendar_occurrence_moves
         BEGIN
             DELETE FROM calendar_imported_occurrences
             WHERE event_id = OLD.event_id AND occurrence_start = OLD.occurrence_start;
         END",
    )
    .execute(&mut *tx)
    .await?;
    let mut seen = HashSet::new();
    let mut imported = 0;
    let mut updated = 0;
    for mut card in cards
        .iter()
        .filter(|card| card.recurrence_id.is_none())
        .cloned()
    {
        if card.uid.trim().is_empty() {
            card.uid = new_uid();
        }
        if !seen.insert(card.uid.clone()) {
            return Err(AppError::BadRequest(format!(
                "The calendar file contains more than one event with UID {}.",
                card.uid
            )));
        }
        card.calendar_id = Some(target);
        let rows = sqlx::query(&format!(
            "SELECT {SELECT_COLS}, deleted FROM events WHERE calendar_id = ? AND uid = ? LIMIT 2"
        ))
        .bind(target)
        .bind(&card.uid)
        .fetch_all(&mut *tx)
        .await?;
        let changes = ics_occurrences(&card, &cards);
        match rows.as_slice() {
            [] => {
                let id = write_event(&mut tx, None, &card).await?;
                import_occurrences(&mut tx, id, &changes).await?;
            }
            [row] if !row.try_get::<bool, _>("deleted")? => {
                let (id, existing) = row_to_card(row);
                let changed_card = serde_json::to_value(&card).ok()
                    != serde_json::to_value(&existing).ok();
                let changed_occurrences = import_occurrences(&mut tx, id, &changes).await?;
                if changed_card || changed_occurrences {
                    write_event(&mut tx, Some(id), &card).await?;
                    updated += 1;
                }
            }
            _ => return Err(AppError::BadRequest(format!(
                "Event UID {} matches multiple events or a pending deletion in this calendar. Resolve the matching events before importing again.",
                card.uid
            ))),
        }
        imported += 1;
    }
    tx.commit().await?;
    Ok(json!({ "imported": imported, "updated": updated, "skipped": 0 }))
}

async fn import_occurrences(
    conn: &mut SqliteConnection,
    event_id: i64,
    changes: &[OccurrenceChange],
) -> Result<bool, AppError> {
    let owned: Vec<i64> = sqlx::query_scalar(
        "SELECT occurrence_start FROM calendar_imported_occurrences WHERE event_id = ?",
    )
    .bind(event_id)
    .fetch_all(&mut *conn)
    .await?;
    let incoming: HashSet<_> = changes
        .iter()
        .map(|change| change.occurrence_start)
        .collect();
    let mut changed = false;
    for key in owned.into_iter().filter(|key| !incoming.contains(key)) {
        sqlx::query(
            "DELETE FROM calendar_occurrence_moves WHERE event_id = ? AND occurrence_start = ?",
        )
        .bind(event_id)
        .bind(key)
        .execute(&mut *conn)
        .await?;
        changed = true;
    }
    for change in changes {
        let result = sqlx::query(
            "INSERT INTO calendar_occurrence_moves
                (event_id, occurrence_start, start_ms, end_ms, override_json, is_deleted, revision)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1) ON CONFLICT(event_id, occurrence_start)
             DO UPDATE SET start_ms = excluded.start_ms, end_ms = excluded.end_ms,
                 override_json = excluded.override_json, is_deleted = excluded.is_deleted,
                 revision = calendar_occurrence_moves.revision + 1
             WHERE EXISTS (SELECT 1 FROM calendar_imported_occurrences
                           WHERE event_id = ?1 AND occurrence_start = ?2)
                 AND (start_ms, end_ms, override_json, is_deleted) IS NOT (?3, ?4, ?5, ?6)",
        )
        .bind(event_id)
        .bind(change.occurrence_start)
        .bind(change.start_ms)
        .bind(change.end_ms)
        .bind(&change.override_json)
        .bind(change.is_deleted)
        .execute(&mut *conn)
        .await?;
        if result.rows_affected() > 0 {
            sqlx::query(
                "INSERT INTO calendar_imported_occurrences (event_id, occurrence_start) VALUES (?, ?)",
            )
            .bind(event_id)
            .bind(change.occurrence_start)
            .execute(&mut *conn)
            .await?;
            changed = true;
        }
    }
    Ok(changed)
}

#[derive(Deserialize)]
pub struct ExportQuery {
    #[serde(default)]
    pub ids: Option<String>,
    #[serde(default)]
    pub calendars: Option<String>,
}

pub async fn export_events(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Query(q): Query<ExportQuery>,
) -> Result<Response, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;

    let ids = parse_id_csv(&q.ids);
    let cal_ids = parse_id_csv(&q.calendars);
    let mut sql = format!("SELECT {SELECT_COLS} FROM events");
    let mut clauses: Vec<String> = vec!["deleted = 0".to_string()];
    if !ids.is_empty() {
        clauses.push(format!(
            "event_id IN ({})",
            ids.iter()
                .map(|i| i.to_string())
                .collect::<Vec<_>>()
                .join(",")
        ));
    }
    if !cal_ids.is_empty() {
        clauses.push(format!(
            "calendar_id IN ({})",
            cal_ids
                .iter()
                .map(|i| i.to_string())
                .collect::<Vec<_>>()
                .join(",")
        ));
    }
    if !clauses.is_empty() {
        sql.push_str(" WHERE ");
        sql.push_str(&clauses.join(" AND "));
    }
    sql.push_str(" ORDER BY start_ms ASC");

    let rows = sqlx::query(&sql).fetch_all(&pool).await?;
    let mut ics = ics_header();
    let mut zones = std::collections::HashSet::new();
    for row in &rows {
        let (id, card) = row_to_card(row);
        let changes = occurrence_changes(&pool, id, &card).await?;
        push_series_zones(&mut ics, &card, &changes, &mut zones);
        push_series(&mut ics, &card, &changes);
    }
    ics.push_str("END:VCALENDAR\r\n");

    let mut resp = Response::new(ics.into());
    resp.headers_mut().insert(
        CONTENT_TYPE,
        axum::http::HeaderValue::from_static("text/calendar; charset=utf-8"),
    );
    resp.headers_mut().insert(
        CONTENT_DISPOSITION,
        axum::http::HeaderValue::from_static("attachment; filename=\"guvercin.ics\""),
    );
    Ok(resp)
}

// ── ICS writing ──

fn ics_header() -> String {
    "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//guvercin//Calendar//EN\r\nCALSCALE:GREGORIAN\r\n"
        .into()
}

pub(crate) fn build_ics_series(card: &EventCard, changes: &[OccurrenceChange]) -> String {
    let mut out = ics_header();
    push_series_zones(
        &mut out,
        card,
        changes,
        &mut std::collections::HashSet::new(),
    );
    push_series(&mut out, card, changes);
    out.push_str("END:VCALENDAR\r\n");
    out
}

fn changed_event_properties(
    original: &EventCard,
    edited: &EventCard,
) -> std::collections::BTreeMap<String, Vec<String>> {
    let properties = |card: &EventCard| {
        let mut output = String::new();
        push_vevent(&mut output, card, &[]);
        let mut properties = std::collections::BTreeMap::<_, Vec<_>>::new();
        let mut components = IcsComponents::default();
        for line in ics_unfold(&output) {
            if let Some(prop) = parse_prop(&line) {
                match prop.name.as_str() {
                    "BEGIN" => {
                        components.begin(&prop.value, "VEVENT");
                    }
                    "END" => {
                        components.end(&prop.value, "VEVENT");
                    }
                    "UID" | "DTSTAMP" => {}
                    _ if components.in_object("VEVENT") => {
                        properties.entry(prop.name).or_default().push(line);
                    }
                    _ => {}
                }
            }
        }
        properties
    };
    let mut before = properties(original);
    let mut after = properties(edited);
    for name in before.keys() {
        after.entry(name.clone()).or_default();
    }
    after.retain(|name, lines| before.remove(name).unwrap_or_default() != *lines);
    if after.contains_key("DTEND") {
        // DTEND and DURATION are mutually exclusive.
        after.entry("DURATION".into()).or_default();
    }
    after
}

/// Apply instance changes to the server's original resource so organizer
/// data, custom properties, timezone definitions, and other exceptions survive.
pub(crate) fn patch_ics_occurrences(
    source: &str,
    master: &EventCard,
    changes: &[OccurrenceChange],
    original_master: Option<&EventCard>,
) -> Option<String> {
    let replacements = original_master
        .map(|original| changed_event_properties(original, master))
        .unwrap_or_default();
    let replace_alarms = original_master.is_some_and(|original| {
        reminder_minutes(&original.reminders).ne(reminder_minutes(&master.reminders))
    });
    let edits: std::collections::BTreeMap<_, _> = changes
        .iter()
        .filter(|change| change.revision != 0)
        .map(|change| (change.occurrence_start, change))
        .collect();
    let lines = ics_unfold(source);
    let mut zones: std::collections::HashSet<_> = lines
        .iter()
        .filter_map(|line| {
            let prop = parse_prop(line)?;
            (prop.name == "TZID").then_some(prop.value)
        })
        .collect();
    let original_property = |property: &str, original: i64| {
        if master.all_day {
            format!("{property};VALUE=DATE:{}", ics_date(original))
        } else {
            time_property(property, original, &master.time_zone)
        }
    };
    let key = |value: &str| {
        parse_ics_datetime(value, master.all_day).and_then(|(iso, _)| parse_iso_ms(&iso))
    };
    let mut output = String::new();
    let mut event = Vec::new();
    let mut keep = Vec::new();
    let (mut in_event, mut master_found, mut wrote_calendar_end) = (false, false, false);
    for line in &lines {
        if line.eq_ignore_ascii_case("BEGIN:VEVENT") {
            in_event = true;
            event.clear();
        }
        if in_event {
            event.push(line.as_str());
            if !line.eq_ignore_ascii_case("END:VEVENT") {
                continue;
            }
            in_event = false;
            let properties: Vec<_> = event.iter().filter_map(|line| parse_prop(line)).collect();
            let matches = properties
                .iter()
                .any(|prop| prop.name == "UID" && unescape_text(&prop.value) == master.uid);
            let recurrence_id = properties.iter().find(|prop| prop.name == "RECURRENCE-ID");
            if matches
                && recurrence_id
                    .is_some_and(|prop| key(&prop.value).is_some_and(|id| edits.contains_key(&id)))
            {
                continue;
            }
            if matches && recurrence_id.is_none() {
                master_found = true;
                let mut depth = 0usize;
                let mut alarm = None;
                let mut alarm_lines = Vec::new();
                for line in &event {
                    let prop = parse_prop(line);
                    if let Some(prop) = &prop {
                        if replace_alarms
                            && depth == 1
                            && prop.name == "BEGIN"
                            && prop.value.trim().eq_ignore_ascii_case("VALARM")
                        {
                            alarm = Some(DisplayAlarm::default());
                        }
                    }
                    let property_depth = depth;
                    match prop.as_ref().map(|prop| prop.name.as_str()) {
                        Some("BEGIN") => depth += 1,
                        Some("END") => depth = depth.checked_sub(1)?,
                        _ => {}
                    }
                    if let Some(active) = &mut alarm {
                        alarm_lines.push(*line);
                        if depth == 1 {
                            if active.minutes().is_none() {
                                for still_used in &alarm_lines {
                                    fold_line(&mut output, still_used);
                                }
                            }
                            alarm_lines.clear();
                            alarm = None;
                        } else if property_depth == 2 {
                            if let Some(prop) = &prop {
                                active.read(prop);
                            }
                        }
                        continue;
                    }
                    if depth > 1 {
                        fold_line(&mut output, line);
                        continue;
                    }
                    match prop.as_ref().map(|prop| prop.name.as_str()) {
                        Some(name) if replacements.contains_key(name) => continue,
                        Some("EXDATE") => {
                            let prop = parse_prop(line)?;
                            let values = prop
                                .value
                                .split(',')
                                .filter(|value| {
                                    !key(value).is_some_and(|id| edits.contains_key(&id))
                                })
                                .collect::<Vec<_>>();
                            if !values.is_empty() {
                                let head = line.split_once(':')?.0;
                                fold_line(&mut output, &format!("{head}:{}", values.join(",")));
                            }
                        }
                        Some("ORGANIZER" | "SEQUENCE") => {
                            keep.push((*line).to_owned());
                            fold_line(&mut output, line);
                        }
                        _ => {
                            if line.eq_ignore_ascii_case("END:VEVENT") {
                                for replacement in replacements.values().flatten() {
                                    fold_line(&mut output, replacement);
                                }
                                for change in edits.values().filter(|change| change.is_deleted) {
                                    fold_line(
                                        &mut output,
                                        &original_property("EXDATE", change.occurrence_start),
                                    );
                                }
                                if replace_alarms {
                                    push_display_alarms(&mut output, master);
                                }
                            }
                            fold_line(&mut output, line);
                        }
                    }
                }
            } else {
                for line in &event {
                    fold_line(&mut output, line);
                }
            }
            continue;
        }
        if line.eq_ignore_ascii_case("END:VCALENDAR") {
            push_zones(&mut output, master, &mut zones);
            for change in edits.values().filter(|change| !change.is_deleted) {
                let card = change.card(master);
                push_zones(&mut output, &card, &mut zones);
                let mut extra = vec![original_property("RECURRENCE-ID", change.occurrence_start)];
                extra.extend(keep.iter().cloned());
                push_vevent(&mut output, &card, &extra);
            }
            wrote_calendar_end = true;
        }
        fold_line(&mut output, line);
    }
    (master_found && wrote_calendar_end).then_some(output)
}

fn push_series_zones(
    out: &mut String,
    master: &EventCard,
    changes: &[OccurrenceChange],
    written: &mut std::collections::HashSet<String>,
) {
    push_zones(out, master, written);
    for change in changes
        .iter()
        .filter(|change| !change.is_deleted && change.override_json.is_some())
    {
        push_zones(out, &change.card(master), written);
    }
}

fn push_zones(out: &mut String, card: &EventCard, written: &mut std::collections::HashSet<String>) {
    if card.all_day {
        return;
    }
    for zone in [&card.time_zone, &card.end_time_zone] {
        if zone == "UTC" || !valid_zone_id(zone) || written.contains(zone) {
            continue;
        }
        let Some(observances) = card.zone_observances.get(zone) else {
            continue;
        };
        let mut lines = Vec::new();
        for rule in observances.iter().take(128) {
            let Some(onset) = parse_iso_ms(&rule.onset) else {
                continue;
            };
            let (Some(from), Some(to)) = (ical_offset(rule.from), ical_offset(rule.to)) else {
                continue;
            };
            let kind = if rule.daylight.unwrap_or(rule.to > rule.from) {
                "DAYLIGHT"
            } else {
                "STANDARD"
            };
            lines.extend([
                format!("BEGIN:{kind}"),
                format!("DTSTART:{}", ics_datetime(onset)),
                format!("TZOFFSETFROM:{from}"),
                format!("TZOFFSETTO:{to}"),
            ]);
            for (property, value) in &rule.transitions {
                if valid_zone_transition(property, value) {
                    lines.push(format!("{property}:{value}"));
                }
            }
            lines.push(format!("END:{kind}"));
        }
        if lines.is_empty() {
            continue;
        }
        written.insert(zone.clone());
        fold_line(out, "BEGIN:VTIMEZONE");
        fold_line(out, &format!("TZID:{zone}"));
        for line in &lines {
            fold_line(out, line);
        }
        fold_line(out, "END:VTIMEZONE");
    }
}

fn ical_offset(minutes: i32) -> Option<String> {
    if !(-1439..=1439).contains(&minutes) {
        return None;
    }
    let sign = if minutes < 0 { '-' } else { '+' };
    let absolute = minutes.abs();
    Some(format!("{sign}{:02}{:02}", absolute / 60, absolute % 60))
}

fn push_series(out: &mut String, master: &EventCard, changes: &[OccurrenceChange]) {
    let original_property = |property: &str, original: i64| {
        if master.all_day {
            format!("{property};VALUE=DATE:{}", ics_date(original))
        } else {
            time_property(property, original, &master.time_zone)
        }
    };
    let mut master_extra = Vec::new();
    for change in changes.iter().filter(|change| change.is_deleted) {
        master_extra.push(original_property("EXDATE", change.occurrence_start));
    }
    push_vevent(out, master, &master_extra);
    for change in changes.iter().filter(|change| !change.is_deleted) {
        push_vevent(
            out,
            &change.card(master),
            &[original_property("RECURRENCE-ID", change.occurrence_start)],
        );
    }
}

pub(crate) fn ics_occurrences(master: &EventCard, cards: &[EventCard]) -> Vec<OccurrenceChange> {
    let mut changes = std::collections::BTreeMap::new();
    for original in &master.exclusions {
        if let Some(change) = OccurrenceChange::from_remote(master, *original, None) {
            changes.insert(*original, change);
        }
    }
    for card in cards.iter().filter(|card| card.uid == master.uid) {
        if let Some(original) = card.recurrence_id {
            let override_card =
                (card.status != "cancelled" && !card.start.is_empty()).then(|| card.clone());
            if let Some(change) = OccurrenceChange::from_remote(master, original, override_card) {
                changes.insert(original, change);
            }
        }
    }
    changes.into_values().collect()
}

#[cfg(test)]
fn build_ics(cards: &[EventCard]) -> String {
    let mut out = ics_header();
    for card in cards {
        push_vevent(&mut out, card, &[]);
    }
    out.push_str("END:VCALENDAR\r\n");
    out
}

fn valid_zone_id(zone: &str) -> bool {
    !zone.is_empty()
        && zone.len() <= 128
        && zone.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'_' | b'-' | b'+' | b'.')
        })
}

fn time_property(property: &str, ms: i64, zone: &str) -> String {
    let date = ics_datetime(ms);
    if zone == "UTC" {
        format!("{property}:{date}Z")
    } else if valid_zone_id(zone) {
        format!("{property};TZID={zone}:{date}")
    } else {
        format!("{property}:{date}")
    }
}

fn prop_time_zone(prop: &IcsProp) -> String {
    if prop.value.ends_with('Z') {
        return "UTC".into();
    }
    prop.params
        .iter()
        .find(|(name, _)| name == "TZID")
        .map(|(_, zone)| zone.trim_matches('"'))
        .filter(|zone| valid_zone_id(zone))
        .unwrap_or_default()
        .to_owned()
}

fn push_vevent(out: &mut String, card: &EventCard, extra: &[String]) {
    out.push_str("BEGIN:VEVENT\r\n");
    let uid = if card.uid.trim().is_empty() {
        new_uid()
    } else {
        card.uid.clone()
    };
    fold_line(out, &format!("UID:{}", escape_text(&uid)));
    for property in extra {
        fold_line(out, property);
    }
    fold_line(out, &format!("DTSTAMP:{}", ics_utc_now()));

    let (start_ms, end_ms) = compute_bounds(card);
    if card.all_day {
        fold_line(out, &format!("DTSTART;VALUE=DATE:{}", ics_date(start_ms)));
        // ICS all-day DTEND is exclusive — our end_ms is already exclusive.
        fold_line(out, &format!("DTEND;VALUE=DATE:{}", ics_date(end_ms)));
    } else {
        let end_zone = if card.end_time_zone.is_empty() {
            &card.time_zone
        } else {
            &card.end_time_zone
        };
        fold_line(out, &time_property("DTSTART", start_ms, &card.time_zone));
        let end = if end_zone != &card.time_zone {
            parse_iso_ms(&card.end).unwrap_or(end_ms)
        } else {
            end_ms
        };
        fold_line(out, &time_property("DTEND", end, end_zone));
    }
    if !card.title.trim().is_empty() {
        fold_line(out, &format!("SUMMARY:{}", escape_text(&card.title)));
    }
    if !card.location.trim().is_empty() {
        fold_line(out, &format!("LOCATION:{}", escape_text(&card.location)));
    }
    if !card.description.trim().is_empty() {
        fold_line(
            out,
            &format!("DESCRIPTION:{}", escape_text(&card.description)),
        );
    }
    match card.status.as_str() {
        "tentative" => fold_line(out, "STATUS:TENTATIVE"),
        "cancelled" => fold_line(out, "STATUS:CANCELLED"),
        _ => {}
    }
    for a in &card.attendees {
        // A line break in the address would start a new property.
        let email: String = a.email.trim().chars().filter(|c| !c.is_control()).collect();
        if email.is_empty() {
            continue;
        }
        let cn = if a.name.trim().is_empty() {
            String::new()
        } else {
            // Parameter values take no backslash escapes. Quote the name so
            // `:`, `;` and `,` stay inside it.
            format!(";CN=\"{}\"", encode_param_value(&a.name))
        };
        let partstat = attendee_partstat(&a.status)
            .map(|status| format!(";PARTSTAT={status}"))
            .unwrap_or_default();
        fold_line(out, &format!("ATTENDEE{cn}{partstat}:mailto:{email}"));
    }
    if let Some(rrule) = build_rrule(card) {
        fold_line(out, &format!("RRULE:{rrule}"));
    }
    push_display_alarms(out, card);
    out.push_str("END:VEVENT\r\n");
}

fn attendee_partstat(value: &str) -> Option<&'static str> {
    [
        "ACCEPTED",
        "DECLINED",
        "TENTATIVE",
        "NEEDS-ACTION",
        "DELEGATED",
    ]
    .into_iter()
    .find(|status| value.trim().eq_ignore_ascii_case(status))
}

fn reminder_minutes(values: &[i64]) -> impl Iterator<Item = i64> + '_ {
    let mut seen = HashSet::new();
    values
        .iter()
        .copied()
        .filter(move |&value| value >= 0 && seen.insert(value))
}

fn push_display_alarms(out: &mut String, card: &EventCard) {
    let description = if card.title.trim().is_empty() {
        "Reminder"
    } else {
        &card.title
    };
    for minutes in reminder_minutes(&card.reminders) {
        out.push_str("BEGIN:VALARM\r\nACTION:DISPLAY\r\n");
        fold_line(out, &format!("DESCRIPTION:{}", escape_text(description)));
        let sign = if minutes == 0 { "" } else { "-" };
        fold_line(out, &format!("TRIGGER:{sign}PT{minutes}M"));
        out.push_str("END:VALARM\r\n");
    }
}

fn imported_until(rule: &Recurrence) -> Option<&str> {
    let raw = rule.until_ical.as_deref()?;
    let (parsed, is_date) = parse_ics_datetime(raw, false)?;
    (!is_date && parsed.split_once('T')?.0 == rule.until).then_some(raw)
}

fn fixed_zone_offset(card: &EventCard, at: i64) -> Option<i32> {
    let rules = card.zone_observances.get(&card.time_zone)?;
    if rules.iter().any(|rule| !rule.transitions.is_empty()) {
        return None;
    }
    rules
        .iter()
        .filter_map(|rule| Some((parse_iso_ms(&rule.onset)?, rule.to)))
        .filter(|(onset, _)| *onset <= at)
        .max_by_key(|(onset, _)| *onset)
        .map(|(_, offset)| offset)
}

pub fn build_rrule(card: &EventCard) -> Option<String> {
    let r = &card.recurrence;
    if !r.is_active() {
        return None;
    }
    let mut parts = vec![format!("FREQ={}", r.freq.to_uppercase())];
    if r.interval > 1 {
        parts.push(format!("INTERVAL={}", r.interval));
    }
    if r.count > 0 {
        parts.push(format!("COUNT={}", r.count));
    }
    if let Some(raw) = imported_until(r).filter(|_| !card.all_day) {
        // Reformat parsed input to keep deserialized values inside the property.
        if let Some((iso, _)) = parse_ics_datetime(raw, false) {
            let ms = parse_iso_ms(&iso)?;
            let suffix = if raw.ends_with('Z') { "Z" } else { "" };
            parts.push(format!("UNTIL={}{suffix}", ics_datetime(ms)));
        }
    } else if !r.until.trim().is_empty() {
        if let Some(ms) = parse_iso_ms(r.until.trim()) {
            let end = ms.saturating_add(DAY_MS - 1000);
            let until = if card.all_day {
                ics_date(ms)
            } else if card.time_zone == "UTC" {
                format!("{}Z", ics_datetime(end))
            } else if let Some(offset) = fixed_zone_offset(card, end) {
                format!(
                    "{}Z",
                    ics_datetime(end.saturating_sub(i64::from(offset) * 60000))
                )
            } else {
                ics_datetime(end)
            };
            parts.push(format!("UNTIL={until}"));
        }
    }
    if r.freq == "weekly" && !r.by_weekday.is_empty() {
        let days: Vec<&str> = r
            .by_weekday
            .iter()
            .filter_map(|d| weekday_to_ics(*d))
            .collect();
        if !days.is_empty() {
            parts.push(format!("BYDAY={}", days.join(",")));
        }
    }
    if let Some(day) = r
        .week_start
        .and_then(weekday_to_ics)
        .filter(|&day| day != "MO")
    {
        parts.push(format!("WKST={day}"));
    }
    Some(parts.join(";"))
}

fn weekday_to_ics(d: i64) -> Option<&'static str> {
    match d {
        0 => Some("SU"),
        1 => Some("MO"),
        2 => Some("TU"),
        3 => Some("WE"),
        4 => Some("TH"),
        5 => Some("FR"),
        6 => Some("SA"),
        _ => None,
    }
}

fn ics_from_weekday(s: &str) -> Option<i64> {
    match s.trim().to_uppercase().as_str() {
        "SU" => Some(0),
        "MO" => Some(1),
        "TU" => Some(2),
        "WE" => Some(3),
        "TH" => Some(4),
        "FR" => Some(5),
        "SA" => Some(6),
        _ => None,
    }
}

fn ics_date(ms: i64) -> String {
    dt_from_ms(ms).format("%Y%m%d").to_string()
}
fn ics_datetime(ms: i64) -> String {
    dt_from_ms(ms).format("%Y%m%dT%H%M%S").to_string()
}
pub(crate) fn ics_utc_now() -> String {
    chrono::Utc::now().format("%Y%m%dT%H%M%SZ").to_string()
}

pub(crate) fn escape_text(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\n', "\\n")
        .replace(',', "\\,")
        .replace(';', "\\;")
}

/// RFC 6868 encoding for a quoted parameter value: `^` → `^^`, `"` → `^'`,
/// line break → `^n`. Other control characters are dropped.
fn encode_param_value(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.replace("\r\n", "\n").chars() {
        match c {
            '^' => out.push_str("^^"),
            '"' => out.push_str("^'"),
            '\n' | '\r' => out.push_str("^n"),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
}

/// Reads a parameter value. A quoted value uses RFC 6868 escapes; an
/// unquoted one may carry the backslash escapes older exports wrote.
fn decode_param_value(raw: &str) -> String {
    let Some(inner) = raw
        .strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'))
    else {
        return unescape_text(raw);
    };
    let mut out = String::with_capacity(inner.len());
    let mut chars = inner.chars();
    while let Some(c) = chars.next() {
        if c != '^' {
            out.push(c);
            continue;
        }
        match chars.next() {
            Some('^') => out.push('^'),
            Some('\'') => out.push('"'),
            Some('n') => out.push('\n'),
            Some(other) => {
                out.push('^');
                out.push(other);
            }
            None => out.push('^'),
        }
    }
    out
}

pub(crate) fn unescape_text(s: &str) -> String {
    let mut out = String::new();
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                Some('n') | Some('N') => out.push('\n'),
                Some(other @ ('\\' | ',' | ';')) => out.push(other),
                Some(other) => {
                    out.push('\\');
                    out.push(other);
                }
                None => out.push('\\'),
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// Fold a logical line at 74 octets per RFC 5545 (continuation lines start with a space).
pub(crate) fn fold_line(out: &mut String, line: &str) {
    let bytes = line.as_bytes();
    if bytes.len() <= 74 {
        out.push_str(line);
        out.push_str("\r\n");
        return;
    }
    let mut start = 0;
    let mut first = true;
    while start < bytes.len() {
        // Respect UTF-8 boundaries when slicing.
        let mut end = (start + if first { 74 } else { 73 }).min(bytes.len());
        while end < bytes.len() && (bytes[end] & 0xC0) == 0x80 {
            end -= 1;
        }
        if !first {
            out.push(' ');
        }
        out.push_str(&line[start..end]);
        out.push_str("\r\n");
        start = end;
        first = false;
    }
}

// ── ICS parsing ──

pub(crate) fn ics_unfold(input: &str) -> Vec<String> {
    unfold_ics_bytes(input.as_bytes())
        .expect("unfolding valid UTF-8 preserves character boundaries")
        .split('\n')
        .map(str::to_owned)
        .collect()
}

fn unfold_ics_bytes(input: &[u8]) -> Result<String, std::string::FromUtf8Error> {
    let input = input.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(input);
    let mut logical = Vec::with_capacity(input.len());
    for (index, raw) in input.split(|&byte| byte == b'\n').enumerate() {
        let line = raw.strip_suffix(b"\r").unwrap_or(raw);
        if index > 0 && matches!(line.first(), Some(b' ' | b'\t')) {
            logical.extend_from_slice(&line[1..]);
        } else {
            if index > 0 {
                logical.push(b'\n');
            }
            logical.extend_from_slice(line);
        }
    }
    String::from_utf8(logical)
}

pub(crate) struct IcsProp {
    pub name: String,
    pub params: Vec<(String, String)>,
    pub value: String,
}

pub(crate) fn property_delimiter(separator: char) -> impl FnMut(char) -> bool {
    let mut quoted = false;
    move |character| {
        if character == '"' {
            quoted = !quoted;
        }
        character == separator && !quoted
    }
}

pub(crate) fn parse_prop(line: &str) -> Option<IcsProp> {
    let (head, value) = line.split_once(property_delimiter(':'))?;
    let mut segs = head.split(property_delimiter(';'));
    let name = segs.next()?.trim().to_uppercase();
    let mut params = Vec::new();
    for seg in segs {
        if let Some(eq) = seg.find('=') {
            params.push((
                seg[..eq].trim().to_uppercase(),
                seg[eq + 1..].trim().to_string(),
            ));
        } else {
            params.push((seg.trim().to_uppercase(), String::new()));
        }
    }
    Some(IcsProp {
        name,
        params,
        value: value.to_string(),
    })
}

/// Convert an ICS DATE/DATE-TIME value into (iso_string, is_date_only).
pub(crate) fn parse_ics_datetime(value: &str, is_date: bool) -> Option<(String, bool)> {
    let v = value.trim().trim_end_matches('Z');
    if is_date || (v.len() == 8 && !v.contains('T')) {
        // YYYYMMDD
        let d = NaiveDate::parse_from_str(v, "%Y%m%d").ok()?;
        return Some((d.format("%Y-%m-%d").to_string(), true));
    }
    // YYYYMMDDTHHMMSS or YYYYMMDDTHHMM
    for fmt in ["%Y%m%dT%H%M%S", "%Y%m%dT%H%M"] {
        if let Ok(dt) = NaiveDateTime::parse_from_str(v, fmt) {
            return Some((format_iso_datetime(dt), false));
        }
    }
    // Fall back to date-only if it looks like a bare date.
    if let Ok(d) = NaiveDate::parse_from_str(v, "%Y%m%d") {
        return Some((d.format("%Y-%m-%d").to_string(), true));
    }
    None
}

pub fn parse_rrule(value: &str) -> Recurrence {
    let mut r = Recurrence::default();
    for part in value.split(';') {
        let mut kv = part.splitn(2, '=');
        let key = kv.next().unwrap_or("").trim().to_uppercase();
        let val = kv.next().unwrap_or("").trim();
        match key.as_str() {
            "FREQ" => {
                r.freq = match val.to_uppercase().as_str() {
                    "DAILY" => "daily",
                    "WEEKLY" => "weekly",
                    "MONTHLY" => "monthly",
                    "YEARLY" => "yearly",
                    _ => "none",
                }
                .to_string();
            }
            "INTERVAL" => r.interval = val.parse().unwrap_or(1).max(1),
            "COUNT" => r.count = val.parse().unwrap_or(0).max(0),
            "UNTIL" => {
                if let Some((iso, is_date)) = parse_ics_datetime(val, false) {
                    r.until = iso.split('T').next().unwrap_or("").to_string();
                    r.until_ical = (!is_date).then(|| val.to_owned());
                }
            }
            "WKST" => r.week_start = ics_from_weekday(val),
            "BYDAY" => {
                r.by_weekday = val
                    .split(',')
                    .filter_map(|tok| {
                        // Strip any leading ordinal like "2MO" → "MO".
                        let t = tok.trim_start_matches(|c: char| {
                            c == '+' || c == '-' || c.is_ascii_digit()
                        });
                        ics_from_weekday(t)
                    })
                    .collect();
            }
            _ => {}
        }
    }
    r
}

fn valid_zone_transition(property: &str, value: &str) -> bool {
    matches!(property, "RRULE" | "RDATE")
        && !value.is_empty()
        && value.len() <= 4096
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"+-=;,".contains(&byte))
}

fn read_zone_observances(lines: &str) -> std::collections::BTreeMap<String, Vec<ZoneObservance>> {
    fn read_offset(value: &str) -> Option<i32> {
        let sign = match value.as_bytes().first()? {
            b'-' => -1,
            b'+' => 1,
            _ => return None,
        };
        let digits = value.get(1..)?;
        if digits.len() != 4 || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        let hours = digits.get(..2)?.parse::<i32>().ok()?;
        let minutes = digits.get(2..)?.parse::<i32>().ok()?;
        (hours < 24 && minutes < 60).then_some(sign * (hours * 60 + minutes))
    }
    let mut zones = std::collections::BTreeMap::new();
    let mut inside = false;
    let mut zone = String::new();
    let mut rules = Vec::new();
    let (mut onset, mut from, mut to) = (None, None, None);
    let mut transitions = Vec::new();
    let mut observance_kind = None;
    for line in lines.split('\n') {
        let Some(prop) = parse_prop(line) else {
            continue;
        };
        match (prop.name.as_str(), prop.value.as_str()) {
            ("BEGIN", "VTIMEZONE") => {
                inside = true;
                observance_kind = None;
                rules.clear();
                zone.clear();
            }
            ("END", "VTIMEZONE") if inside => {
                inside = false;
                if valid_zone_id(&zone) && !rules.is_empty() && zones.len() < 128 {
                    zones.insert(std::mem::take(&mut zone), std::mem::take(&mut rules));
                }
            }
            ("BEGIN", kind @ ("STANDARD" | "DAYLIGHT")) if inside => {
                (onset, from, to) = (None, None, None);
                transitions.clear();
                observance_kind = Some(kind == "DAYLIGHT");
            }
            ("END", kind @ ("STANDARD" | "DAYLIGHT"))
                if observance_kind == Some(kind == "DAYLIGHT") =>
            {
                let daylight = observance_kind.take();
                if let (Some(onset), Some(from), Some(to)) = (onset.take(), from, to) {
                    if rules.len() < 128 {
                        rules.push(ZoneObservance {
                            onset,
                            from,
                            to,
                            daylight,
                            transitions: std::mem::take(&mut transitions),
                        });
                    }
                }
            }
            ("TZID", value) if inside => zone = value.to_owned(),
            ("DTSTART", value) if inside => {
                onset = parse_ics_datetime(value, false).map(|(iso, _)| iso)
            }
            ("TZOFFSETFROM", value) if inside => from = read_offset(value),
            ("TZOFFSETTO", value) if inside => to = read_offset(value),
            (property @ ("RRULE" | "RDATE"), value)
                if observance_kind.is_some()
                    && transitions.len() < 128
                    && valid_zone_transition(property, value) =>
            {
                transitions.push((property.to_owned(), value.to_owned()));
            }
            _ => (),
        }
    }
    zones
}

/// Active iCalendar components, shared by the event and task readers.
#[derive(Default)]
pub(crate) struct IcsComponents(Vec<String>);

impl IcsComponents {
    pub(crate) fn begin(&mut self, component: &str, target: &str) -> bool {
        self.0.push(component.trim().to_ascii_uppercase());
        self.in_object(target)
    }

    pub(crate) fn end(&mut self, component: &str, target: &str) -> Option<bool> {
        if !self.inside(&component.trim().to_ascii_uppercase()) {
            return None;
        }
        let is_target = self.in_object(target);
        self.0.pop();
        Some(is_target)
    }

    pub(crate) fn in_object(&self, target: &str) -> bool {
        self.inside(target)
            && (self.0.len() == 1 || (self.0.len() == 2 && self.0[0] == "VCALENDAR"))
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    fn inside(&self, component: &str) -> bool {
        self.0.last().is_some_and(|current| current == component)
    }

    fn in_event_alarm(&self) -> bool {
        self.inside("VALARM")
            && (matches!(self.0.as_slice(), [event, _] if event == "VEVENT")
                || matches!(self.0.as_slice(), [calendar, event, _] if calendar == "VCALENDAR" && event == "VEVENT"))
    }
}

#[derive(Default)]
struct DisplayAlarm {
    display: bool,
    trigger: Option<i64>,
    unsupported: bool,
}

impl DisplayAlarm {
    fn read(&mut self, prop: &IcsProp) {
        match prop.name.as_str() {
            "ACTION" if !self.display && prop.value.trim().eq_ignore_ascii_case("DISPLAY") => {
                self.display = true;
            }
            "TRIGGER" if self.trigger.is_none() => {
                let relative = prop.params.iter().all(|(key, value)| match key.as_str() {
                    "RELATED" => decode_param_value(value).eq_ignore_ascii_case("START"),
                    "VALUE" => decode_param_value(value).eq_ignore_ascii_case("DURATION"),
                    _ => true,
                });
                self.trigger = relative.then(|| trigger_minutes(&prop.value)).flatten();
                self.unsupported |= self.trigger.is_none();
            }
            "ACTION" | "TRIGGER" | "REPEAT" | "DURATION" => self.unsupported = true,
            _ => {}
        }
    }

    fn minutes(&self) -> Option<i64> {
        self.trigger.filter(|_| self.display && !self.unsupported)
    }
}

fn trigger_minutes(value: &str) -> Option<i64> {
    let value = value.trim().to_ascii_uppercase();
    let negative = value.starts_with('-');
    let duration = value.trim_start_matches(['-', '+']);
    // Only a single sign is valid.
    if value.len() - duration.len() > 1 {
        return None;
    }
    let duration = duration.strip_prefix('P')?;
    let number = |digits: &str| -> Option<i128> {
        digits
            .bytes()
            .all(|digit| digit.is_ascii_digit())
            .then(|| digits.parse().ok())
            .flatten()
    };
    let seconds = if let Some(weeks) = duration.strip_suffix('W') {
        number(weeks)?.checked_mul(604_800)?
    } else {
        let (date, time) = duration.split_once('T').unwrap_or((duration, ""));
        if duration.is_empty() || (duration.contains('T') && time.is_empty()) {
            return None;
        }
        let mut seconds = if date.is_empty() {
            0
        } else {
            number(date.strip_suffix('D')?)?.checked_mul(86_400)?
        };
        let mut remaining = time;
        for (unit, scale) in [('H', 3600), ('M', 60), ('S', 1)] {
            if let Some((digits, rest)) = remaining.split_once(unit) {
                seconds = seconds.checked_add(number(digits)?.checked_mul(scale)?)?;
                remaining = rest;
            }
        }
        if !remaining.is_empty() {
            return None;
        }
        seconds
    };
    if (!negative && seconds != 0) || seconds % 60 != 0 {
        return None;
    }
    i64::try_from(seconds / 60).ok()
}

pub fn parse_ics(input: &str) -> Vec<EventCard> {
    let lines = unfold_ics_bytes(input.as_bytes())
        .expect("unfolding valid UTF-8 preserves character boundaries");
    parse_ics_lines(&lines)
}

fn parse_ics_lines(lines: &str) -> Vec<EventCard> {
    let observances = read_zone_observances(lines);
    let mut cards: Vec<EventCard> = Vec::new();
    let mut cur: Option<EventCard> = None;
    let mut end_is_date = false;
    let mut alarm = None;
    let mut reminders = HashSet::new();

    let mut components = IcsComponents::default();
    for line in lines.split('\n') {
        let Some(prop) = parse_prop(line) else {
            continue;
        };
        if prop.name == "BEGIN" {
            if components.begin(&prop.value, "VEVENT") {
                cur = Some(EventCard::default());
                end_is_date = false;
                reminders.clear();
            } else if components.in_event_alarm() {
                alarm = Some(DisplayAlarm::default());
            }
            continue;
        }
        if prop.name == "END" {
            let alarm_ended = components.in_event_alarm();
            let Some(event_ended) = components.end(&prop.value, "VEVENT") else {
                return Vec::new();
            };
            if alarm_ended {
                if let Some(minutes) = alarm.take().and_then(|alarm| alarm.minutes()) {
                    if let Some(card) = cur.as_mut().filter(|_| reminders.insert(minutes)) {
                        card.reminders.push(minutes);
                    }
                }
            }
            if !event_ended {
                continue;
            }
            if let Some(mut card) = cur.take() {
                if card.status.is_empty() {
                    card.status = "confirmed".to_string();
                }
                // For all-day events the ICS DTEND is exclusive; convert back to
                // our inclusive last-day representation.
                if card.all_day && end_is_date {
                    if let (Some(s), Some(e)) = (parse_iso_ms(&card.start), parse_iso_ms(&card.end))
                    {
                        if e > s {
                            card.end = iso_date(e - DAY_MS);
                        }
                    }
                }
                for zone in [&card.time_zone, &card.end_time_zone] {
                    if let Some(rules) = observances.get(zone) {
                        card.zone_observances.insert(zone.clone(), rules.clone());
                    }
                }
                if !card.start.is_empty() {
                    cards.push(card);
                }
            }
            continue;
        }
        if let Some(alarm) = alarm.as_mut().filter(|_| components.in_event_alarm()) {
            alarm.read(&prop);
            continue;
        }
        let Some(card) = cur.as_mut().filter(|_| components.in_object("VEVENT")) else {
            continue;
        };
        let is_date_param = prop
            .params
            .iter()
            .any(|(k, v)| k == "VALUE" && v.eq_ignore_ascii_case("DATE"));
        match prop.name.as_str() {
            "UID" => card.uid = unescape_text(prop.value.trim()),
            "SUMMARY" => card.title = unescape_text(&prop.value),
            "LOCATION" => card.location = unescape_text(&prop.value),
            "DESCRIPTION" => card.description = unescape_text(&prop.value),
            "DTSTART" => {
                if let Some((iso, is_date)) = parse_ics_datetime(&prop.value, is_date_param) {
                    card.start = iso;
                    card.time_zone = prop_time_zone(&prop);
                    if is_date {
                        card.all_day = true;
                    }
                }
            }
            "DTEND" | "DTEND;VALUE=DATE" => {
                if let Some((iso, is_date)) = parse_ics_datetime(&prop.value, is_date_param) {
                    card.end = iso;
                    card.end_time_zone = prop_time_zone(&prop);
                    end_is_date = is_date;
                }
            }
            "STATUS" => {
                card.status = match prop.value.trim().to_uppercase().as_str() {
                    "TENTATIVE" => "tentative",
                    "CANCELLED" => "cancelled",
                    _ => "confirmed",
                }
                .to_string();
            }
            "RRULE" => card.recurrence = parse_rrule(&prop.value),
            "RECURRENCE-ID" => {
                card.recurrence_id = parse_ics_datetime(&prop.value, is_date_param)
                    .and_then(|(iso, _)| parse_iso_ms(&iso));
            }
            "EXDATE" => {
                card.exclusions.extend(
                    prop.value
                        .split(',')
                        .filter_map(|value| parse_ics_datetime(value, is_date_param))
                        .filter_map(|(iso, _)| parse_iso_ms(&iso)),
                );
            }
            "ATTENDEE" => {
                let email = prop
                    .value
                    .trim()
                    .trim_start_matches("mailto:")
                    .trim_start_matches("MAILTO:")
                    .trim()
                    .to_string();
                let name = prop
                    .params
                    .iter()
                    .find(|(k, _)| k == "CN")
                    .map(|(_, v)| decode_param_value(v.trim()))
                    .unwrap_or_default();
                let status = prop
                    .params
                    .iter()
                    .find(|(key, _)| key == "PARTSTAT")
                    .and_then(|(_, value)| attendee_partstat(&decode_param_value(value)))
                    .map(str::to_ascii_lowercase)
                    .unwrap_or_default();
                if !email.is_empty() {
                    card.attendees.push(Attendee {
                        name,
                        email,
                        status,
                    });
                }
            }
            _ => {}
        }
    }
    if !components.is_empty() {
        return Vec::new();
    }
    cards
}

// ─────────────────────────── misc ───────────────────────────

pub fn new_uid() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    format!(
        "guvercin-{}-{:08x}",
        chrono::Utc::now().timestamp_millis(),
        nanos
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::{self, Body},
        extract::DefaultBodyLimit,
        http::StatusCode,
        routing::{get, post},
        Router,
    };
    use tower::ServiceExt;

    async fn import_test_state(dir: &std::path::Path) -> Arc<AppState> {
        tokio::fs::write(
            dir.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .await
        .unwrap();
        Arc::new(AppState::initialize(Some(dir.to_owned())).await.unwrap())
    }

    #[tokio::test]
    async fn free_slot_route_uses_visible_cached_calendars_and_occurrence_overrides() {
        let dir = tempfile::tempdir().unwrap();
        let state = import_test_state(dir.path()).await;
        let general = state.require_general_pool().await.unwrap();
        sqlx::query("INSERT INTO accounts (account_id, email_address) VALUES (1, 'me@example.test'), (2, 'other@example.test')")
            .execute(&general).await.unwrap();
        let pool = db::get_existing_user_db_pool(&state, 1).await.unwrap();
        let visible = ensure_default_calendar(&pool).await.unwrap();
        let hidden: i64 = sqlx::query_scalar(
            "INSERT INTO calendars (name, is_visible) VALUES ('Hidden', 0) RETURNING calendar_id",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        let today = Utc::now().date_naive();
        let monday =
            today + chrono::Days::new(u64::from(7 - today.weekday().num_days_from_monday()));
        let date = |day| (monday + chrono::Days::new(day)).to_string();
        let timed = |day, start, end| {
            let date = date(day);
            let mut card = ev(&format!("{date}T{start}"), &format!("{date}T{end}"), false);
            card.calendar_id = Some(visible);
            card.title = "Private event".into();
            card
        };
        let mut recurring = timed(0, "09:00", "10:00");
        recurring.recurrence.freq = "daily".into();
        recurring.recurrence.count = 3;
        let id = upsert_event(&pool, None, &recurring).await.unwrap();
        sqlx::query("INSERT INTO calendar_occurrence_moves (event_id, occurrence_start, start_ms, end_ms, is_deleted) VALUES (?, ?, ?, ?, 0), (?, ?, 0, 0, 1)")
            .bind(id)
            .bind(parse_iso_ms(&format!("{}T09:00", date(0))).unwrap())
            .bind(parse_iso_ms(&format!("{}T10:00", date(0))).unwrap())
            .bind(parse_iso_ms(&format!("{}T11:00", date(0))).unwrap())
            .bind(id)
            .bind(parse_iso_ms(&format!("{}T09:00", date(1))).unwrap())
            .execute(&pool).await.unwrap();
        let mut all_day = ev(&date(2), &date(2), true);
        all_day.calendar_id = Some(visible);
        upsert_event(&pool, None, &all_day).await.unwrap();
        let mut hidden_event = timed(0, "09:00", "12:00");
        hidden_event.calendar_id = Some(hidden);
        upsert_event(&pool, None, &hidden_event).await.unwrap();
        let mut transparent = timed(1, "09:00", "12:00");
        transparent.busy = false;
        upsert_event(&pool, None, &transparent).await.unwrap();
        let mut declined = timed(1, "09:00", "12:00");
        declined.attendees.push(Attendee {
            email: "ME@example.test".into(),
            status: "declined".into(),
            ..Default::default()
        });
        upsert_event(&pool, None, &declined).await.unwrap();
        let mut cancelled = timed(1, "09:00", "12:00");
        cancelled.status = "cancelled".into();
        upsert_event(&pool, None, &cancelled).await.unwrap();
        let other = db::get_existing_user_db_pool(&state, 2).await.unwrap();
        let other_calendar = ensure_default_calendar(&other).await.unwrap();
        let mut other_event = timed(1, "09:00", "12:00");
        other_event.calendar_id = Some(other_calendar);
        upsert_event(&other, None, &other_event).await.unwrap();

        let app = router().with_state(state);
        let response = app.clone().oneshot(
            Request::get("/api/calendar/1/free-slots?days=14&duration_mins=60&start_hour=9&end_hour=12&time_zone=UTC")
                .body(Body::empty()).unwrap(),
        ).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let raw = body::to_bytes(response.into_body(), 65536).await.unwrap();
        let slots: Vec<serde_json::Value> = serde_json::from_slice(&raw).unwrap();
        let on = |day| {
            slots
                .iter()
                .filter(|slot| slot["start"].as_str().unwrap().starts_with(&date(day)))
                .cloned()
                .collect::<Vec<_>>()
        };
        let slot = |day, start, end| {
            json!({
                "start": format!("{}T{start}:00Z", date(day)),
                "end": format!("{}T{end}:00Z", date(day)),
            })
        };
        assert_eq!(
            on(0),
            [slot(0, "09:00", "10:00"), slot(0, "11:00", "12:00")]
        );
        assert_eq!(on(1).len(), 9);
        assert!(on(2).is_empty());
        assert!(on(5).is_empty());
        let invalid = app
            .oneshot(
                Request::get("/api/calendar/1/free-slots?start_hour=17&end_hour=9")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(invalid.status(), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn slots_merge_busy_intervals_and_skip_past_starts() {
        let ms = |date| parse_iso_ms(date).unwrap();
        let zone = CalendarZone::named("UTC").unwrap();
        let query = FreeSlotQuery {
            days: 3,
            end_hour: 12,
            duration_mins: 60,
            ..Default::default()
        };
        let slots = compute_free_slots(
            ms("2026-03-06T09:10"),
            &query,
            &zone,
            vec![
                (ms("2026-03-06T10:30"), ms("2026-03-06T11:45")),
                (ms("2026-03-06T10:15"), ms("2026-03-06T10:45")),
            ],
        );
        assert_eq!(
            slots,
            [FreeSlot {
                start: "2026-03-06T09:15:00Z".into(),
                end: "2026-03-06T10:15:00Z".into(),
            }]
        );
    }

    #[test]
    fn zoned_recurrence_keeps_wall_time_across_spring_and_fall_transitions() {
        // The same rule is used by the system New York TZif footer. Inject it
        // here so these assertions also run on hosts without zoneinfo files.
        let zone = CalendarZone::Named(Arc::new(ZoneTransitions {
            offsets: vec![-5 * 3600, -4 * 3600],
            transitions: vec![],
            future: PosixZone::parse("EST5EDT,M3.2.0,M11.1.0"),
        }));
        let ms = |date| parse_iso_ms(date).unwrap();
        for (first, second, first_utc, second_utc) in [
            (
                "2026-03-01",
                "2026-03-08",
                "2026-03-01T14:00",
                "2026-03-08T13:00",
            ),
            (
                "2026-10-25",
                "2026-11-01",
                "2026-10-25T13:00",
                "2026-11-01T14:00",
            ),
        ] {
            let mut card = ev(&format!("{first}T09:00"), &format!("{first}T10:00"), false);
            card.recurrence.freq = "weekly".into();
            card.recurrence.count = 2;
            let starts: Vec<_> = expand_in_zone(&card, ms(first), ms(second) + DAY_MS, Some(&zone))
                .into_iter()
                .map(|(wall, _)| (iso_datetime(wall), zone.timestamp(wall, false).unwrap()))
                .collect();
            assert_eq!(
                starts,
                [
                    (format!("{first}T09:00"), ms(first_utc)),
                    (format!("{second}T09:00"), ms(second_utc))
                ]
            );
        }

        let mut gap = ev("2026-02-22T02:30", "2026-02-22T03:30", false);
        gap.recurrence.freq = "weekly".into();
        gap.recurrence.count = 4;
        let starts: Vec<_> = expand_in_zone(&gap, ms("2026-03-08"), ms("2026-04-01"), Some(&zone))
            .into_iter()
            .map(|(start, _)| iso_datetime(start))
            .collect();
        assert_eq!(starts, ["2026-03-15T02:30", "2026-03-22T02:30"]);
        assert_eq!(
            zone.timestamp(ms("2026-03-08T02:30"), true),
            Some(ms("2026-03-08T07:30"))
        );
        assert_eq!(
            zone.timestamp(ms("2026-11-01T01:30"), false),
            Some(ms("2026-11-01T05:30"))
        );

        let mut until = ev("2026-03-01T09:00", "2026-03-01T10:00", false);
        let from = ms("2026-03-08");
        for (value, count) in [("20260308T125959Z", 0), ("20260308T130000Z", 1)] {
            until.recurrence = parse_rrule(&format!("FREQ=WEEKLY;UNTIL={value}"));
            assert_eq!(
                expand_in_zone(&until, from, from + DAY_MS, Some(&zone)).len(),
                count
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn imported_iana_recurrence_uses_its_zone_for_utc_until_and_busy_intervals() {
        let source = concat!(
            "BEGIN:VEVENT\nDTSTART;TZID=America/New_York:20260301T090000\n",
            "DTEND;TZID=America/New_York:20260301T100000\n",
            "RRULE:FREQ=WEEKLY;UNTIL=20260308T130000Z\nEND:VEVENT\n",
        );
        let card = parse_ics(source).remove(0);
        let from = parse_iso_ms("2026-03-01").unwrap();
        let to = parse_iso_ms("2026-03-15").unwrap();
        let occurrences = calendar_occurrences(&card, from, to, &[], None);
        let utc = CalendarZone::named("UTC").unwrap();
        let starts: Vec<_> = occurrences
            .iter()
            .map(|occurrence| {
                let (start, end) = busy_interval(&card, occurrence, &utc, &[]).unwrap();
                assert_eq!(end - start, 60 * MINUTE_MS);
                iso_datetime(start)
            })
            .collect();
        assert_eq!(starts, ["2026-03-01T14:00", "2026-03-08T13:00"]);
    }

    #[tokio::test]
    async fn raw_ics_reimport_updates_the_scoped_uid_without_a_duplicate_revision() {
        let dir = tempfile::tempdir().unwrap();
        let state = import_test_state(dir.path()).await;
        let pool = db::get_user_db_pool(&state, 1).await.unwrap();
        let first = ensure_default_calendar(&pool).await.unwrap();
        let second: i64 = sqlx::query_scalar(
            "INSERT INTO calendars (name) VALUES ('Second') RETURNING calendar_id",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        let app = Router::new()
            .route(
                "/api/calendar/{account_id}/import",
                post(import_events).layer(DefaultBodyLimit::max(32 * 1024 * 1024)),
            )
            .route("/api/calendar/{account_id}/export", get(export_events))
            .with_state(state);
        let import = |account, calendar, content_type, contents| {
            app.clone().oneshot(
                Request::post(format!(
                    "/api/calendar/{account}/import?calendarId={calendar}"
                ))
                .header(CONTENT_TYPE, content_type)
                .body(Body::from(contents))
                .unwrap(),
            )
        };
        let damaged = concat!(
            "BEGIN:VEVENT\r\nUID:split-fold@example.test\r\n",
            "DTSTART:20260101T100000\r\nSUMMARY:Damaged\r\nEND:VEVENT\r\n"
        );
        let json = json!({ "ics": damaged, "calendarId": first }).to_string();
        let initial = import(1, first, "application/json", json.into_bytes())
            .await
            .unwrap();
        assert_eq!(initial.status(), StatusCode::OK);
        let stored = || {
            sqlx::query_as::<_, (i64, String, i64)>(
                "SELECT event_id, title, local_updated_ms FROM events WHERE calendar_id = ?",
            )
            .bind(first)
            .fetch_one(&pool)
        };
        let (original_id, _, original_revision) = stored().await.unwrap();

        let header = b"\xef\xbb\xbfBEGIN:VEVENT\r\nUID:split-fold@example.test\r\nDTSTART:20260101T100000\r\nSUMMARY:";
        let mut corrected = header.to_vec();
        corrected.extend_from_slice(
            b"T\xc3\xbcrk\xc3\xa7e \
            \xe4\r\n \xb8\xad\n\t\xe6\x96\x87\r\n  text\\,\\;\\nnext\\\\line\r\nEND:VEVENT\r\n",
        );
        let expected = "Türkçe 中文 text,;\nnext\\line";
        let request = || import(1, first, "text/calendar; charset=utf-8", corrected.clone());
        let (a, b) = tokio::join!(request(), request());
        let mut updated = 0;
        for response in [a.unwrap(), b.unwrap()] {
            assert_eq!(response.status(), StatusCode::OK);
            let body: serde_json::Value =
                serde_json::from_slice(&body::to_bytes(response.into_body(), 1024).await.unwrap())
                    .unwrap();
            assert_eq!(body["imported"], 1);
            updated += body["updated"].as_u64().unwrap();
        }
        assert_eq!(updated, 1);
        let (id, title, revision) = stored().await.unwrap();
        assert_eq!((id, title.as_str()), (original_id, expected));
        assert!(revision > original_revision);
        assert_eq!(
            import(1, second, "text/calendar", corrected.clone())
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            import(2, first, "text/calendar", corrected.clone())
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        let events: Vec<(i64, String)> =
            sqlx::query_as("SELECT calendar_id, title FROM events ORDER BY event_id")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(
            events,
            [(first, expected.into()), (second, expected.into())]
        );

        let mut invalid = header.to_vec();
        invalid.extend_from_slice(b"\xff\r\nEND:VEVENT\r\n");
        assert_eq!(
            import(1, first, "text/calendar", invalid)
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            import(1, first, "text/calendar", vec![0; 32 * 1024 * 1024 + 1])
                .await
                .unwrap()
                .status(),
            StatusCode::PAYLOAD_TOO_LARGE
        );
        assert_eq!(stored().await.unwrap(), (id, expected.into(), revision));

        let exported = app
            .clone()
            .oneshot(
                Request::get(format!("/api/calendar/1/export?calendars={first}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let bytes = body::to_bytes(exported.into_body(), 4096).await.unwrap();
        assert_eq!(
            parse_ics(std::str::from_utf8(&bytes).unwrap())[0].title,
            expected
        );
    }

    #[tokio::test]
    async fn reimport_updates_file_exceptions_and_keeps_local_edits() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        db::init_user_db(&pool).await.unwrap();
        let input = |title, exdate| {
            format!(concat!(
            "BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:series\nDTSTART:20260101T090000\nRRULE:FREQ=DAILY;COUNT=5\n",
            "{1}END:VEVENT\nBEGIN:VEVENT\nUID:series\nRECURRENCE-ID:20260102T090000\n",
            "DTSTART:20260102T100000\nSUMMARY:{0}\nEND:VEVENT\nEND:VCALENDAR\n"
        ), title, exdate)
        };
        let first = input("First move", "EXDATE:20260103T090000,20260104T090000\n");
        import_calendar_cards(&pool, None, parse_ics(&first))
            .await
            .unwrap();
        let event_id: i64 = sqlx::query_scalar("SELECT event_id FROM events")
            .fetch_one(&pool)
            .await
            .unwrap();
        let local_key = parse_iso_ms("2026-01-04T09:00").unwrap();
        sqlx::query(
            "UPDATE calendar_occurrence_moves SET start_ms = ?, end_ms = ?, is_deleted = 0, revision = revision + 1
             WHERE event_id = ? AND occurrence_start = ?",
        )
        .bind(local_key + 3_600_000).bind(local_key + 7_200_000)
        .bind(event_id).bind(local_key).execute(&pool).await.unwrap();

        // Sync can mark a local edit clean, but the file still no longer owns it.
        sqlx::query("UPDATE calendar_occurrence_moves SET revision = 0 WHERE event_id = ? AND occurrence_start = ?")
            .bind(event_id).bind(local_key).execute(&pool).await.unwrap();
        let second = input("Updated move", "EXDATE:20260104T090000\n");
        let result = import_calendar_cards(&pool, None, parse_ics(&second))
            .await
            .unwrap();
        assert_eq!(result, json!({ "imported": 1, "updated": 1, "skipped": 0 }));
        let (_, master) = fetch_card(&pool, event_id).await.unwrap().unwrap();
        let changes = occurrence_changes(&pool, event_id, &master).await.unwrap();
        assert_eq!(changes.len(), 2);
        assert_eq!(changes[0].card(&master).title, "Updated move");
        assert_eq!(changes[0].revision, 2);
        assert_eq!(changes[1].occurrence_start, local_key);
        assert_eq!(changes[1].start_ms, local_key + 3_600_000);
        assert!(!changes[1].is_deleted);
        assert_eq!(
            import_calendar_cards(&pool, None, parse_ics(&second))
                .await
                .unwrap()["updated"],
            0
        );

        sqlx::query("UPDATE events SET deleted = 1 WHERE event_id = ?")
            .bind(event_id)
            .execute(&pool)
            .await
            .unwrap();
        let new = "BEGIN:VEVENT\nUID:new\nDTSTART:20260101T090000\nEND:VEVENT\n";
        let result = import_calendar_cards(&pool, None, parse_ics(&format!("{new}{second}"))).await;
        assert!(
            matches!(result, Err(AppError::BadRequest(message)) if message.contains("pending deletion"))
        );
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM events")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(
            count, 1,
            "the earlier event from the same file must roll back"
        );

        sqlx::query("UPDATE events SET deleted = 0 WHERE event_id = ?")
            .bind(event_id)
            .execute(&pool)
            .await
            .unwrap();
        let result = import_calendar_cards(&pool, None, parse_ics(&format!("{new}{new}"))).await;
        assert!(
            matches!(result, Err(AppError::BadRequest(message)) if message.contains("more than one"))
        );
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM events")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(count, 1);
        sqlx::query(
            "CREATE TRIGGER reject_exception BEFORE INSERT ON calendar_occurrence_moves
             BEGIN SELECT RAISE(ABORT, 'fixture'); END",
        )
        .execute(&pool)
        .await
        .unwrap();
        let new_series = second.replace("UID:series", "UID:new-series");
        assert!(import_calendar_cards(&pool, None, parse_ics(&new_series))
            .await
            .is_err());
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM events")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(
            count, 1,
            "a failed exception write must roll back the master"
        );
    }

    #[tokio::test]
    async fn concurrent_calendar_discovery_and_recurring_overlap() {
        let dir =
            std::env::temp_dir().join(format!("guvercin-calendar-{:016x}", rand::random::<u64>()));
        tokio::fs::create_dir(&dir).await.unwrap();
        tokio::fs::write(
            dir.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .await
        .unwrap();
        let state = Arc::new(AppState::initialize(Some(dir.clone())).await.unwrap());
        let pool = db::get_user_db_pool(&state, 1).await.unwrap();
        let ids =
            futures_util::future::join_all((0..8).map(|_| ensure_default_calendar(&pool))).await;
        let calendar_id = ids[0].as_ref().copied().unwrap();
        assert!(ids.into_iter().all(|result| result.unwrap() == calendar_id));
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM calendars")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(count, 1);

        let mut card = ev("2025-01-01", "2025-01-04", true);
        card.calendar_id = Some(calendar_id);
        card.recurrence.freq = "weekly".into();
        card.recurrence.until = "2025-01-01".into();
        upsert_event(&pool, None, &card).await.unwrap();
        let Json(events) = list_events(
            State(state.clone()),
            Path(1),
            Query(RangeQuery {
                from: parse_iso_ms("2025-01-03"),
                to: parse_iso_ms("2025-01-04"),
                search: None,
                calendars: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(events.len(), 1);
        drop((state, pool));
        tokio::fs::remove_dir_all(dir).await.unwrap();
    }

    #[tokio::test]
    async fn simultaneous_calendar_deletes_keep_one_calendar_and_its_children() {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(2)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::raw_sql(
            "CREATE TABLE calendars (calendar_id INTEGER PRIMARY KEY, is_default INTEGER);
             CREATE TABLE events (calendar_id INTEGER);
             INSERT INTO calendars VALUES (1, 1), (2, 0), (3, 0);
             INSERT INTO events VALUES (1), (2), (3);",
        )
        .execute(&pool)
        .await
        .unwrap();
        delete_calendar_in_db(&pool, 1).await.unwrap();
        let default: i64 =
            sqlx::query_scalar("SELECT calendar_id FROM calendars WHERE is_default = 1")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(default, 2);

        let (first, second) = tokio::join!(
            delete_calendar_in_db(&pool, 2),
            delete_calendar_in_db(&pool, 3),
        );
        let rejected = match (first, second) {
            (Ok(()), Err(err)) | (Err(err), Ok(())) => err,
            other => panic!("expected exactly one deletion: {other:?}"),
        };
        assert!(matches!(rejected, AppError::BadRequest(error) if error.contains("only calendar")));
        let remaining: Vec<(i64, bool)> =
            sqlx::query_as("SELECT calendar_id, is_default FROM calendars")
                .fetch_all(&pool)
                .await
                .unwrap();
        let children: Vec<i64> = sqlx::query_scalar("SELECT calendar_id FROM events")
            .fetch_all(&pool)
            .await
            .unwrap();
        assert_eq!(remaining, vec![(children[0], true)]);
        assert_eq!(children.len(), 1);
    }

    #[tokio::test]
    async fn event_search_folds_turkish_case() {
        let directory =
            std::env::temp_dir().join(format!("guvercin-events-{}", rand::random::<u64>()));
        std::fs::create_dir(&directory).unwrap();
        std::fs::write(
            directory.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let state = Arc::new(AppState::initialize(Some(directory.clone())).await.unwrap());
        let pool = db::get_user_db_pool(&state, 1).await.unwrap();
        ensure_default_calendar(&pool).await.unwrap();
        sqlx::query(
            "INSERT INTO events (calendar_id, uid, title, start_ms, end_ms) \
             SELECT calendar_id, 'a', 'IŞIK Toplantısı', 1000, 2000 FROM calendars LIMIT 1",
        )
        .execute(&pool)
        .await
        .unwrap();
        for (search, expected) in [("ışık", 1), ("TOPLANTISI", 1), ("yok", 0)] {
            let query = RangeQuery {
                from: Some(0),
                to: Some(10_000),
                search: Some(search.into()),
                calendars: None,
            };
            let Json(found) = list_events(State(state.clone()), Path(1), Query(query))
                .await
                .unwrap();
            assert_eq!(found.len(), expected, "{search}");
        }
        pool.close().await;
        std::fs::remove_dir_all(directory).unwrap();
    }

    fn ev(start: &str, end: &str, all_day: bool) -> EventCard {
        EventCard {
            start: start.into(),
            end: end.into(),
            all_day,
            ..EventCard::default()
        }
    }

    #[test]
    fn series_ics_round_trips_moved_and_cancelled_occurrences() {
        let master = EventCard {
            uid: "agenda-42".into(),
            start: "2026-11-28T09:00".into(),
            end: "2026-11-28T10:00".into(),
            time_zone: "Europe/Istanbul".into(),
            recurrence: Recurrence {
                freq: "daily".into(),
                interval: 1,
                count: 4,
                ..Default::default()
            },
            ..Default::default()
        };
        let original = occurrence_key("2026-11-29T09:00").unwrap();
        let mut modified = master.clone();
        modified.start = "2026-11-29T13:00".into();
        modified.end = "2026-11-29T14:00".into();
        modified.title = "Moved and edited".into();
        let change = OccurrenceChange::from_remote(&master, original, Some(modified)).unwrap();
        let cancelled = OccurrenceChange::from_remote(
            &master,
            occurrence_key("2026-11-30T09:00").unwrap(),
            None,
        )
        .unwrap();
        let ics = build_ics_series(&master, &[change, cancelled]);
        assert!(ics.contains("RECURRENCE-ID;TZID=Europe/Istanbul:20261129T090000"));
        assert!(ics.contains("EXDATE;TZID=Europe/Istanbul:20261130T090000"));
        let cards = parse_ics(&ics);
        let changes = ics_occurrences(&cards[0], &cards);
        assert_eq!(changes.len(), 2);
        assert_eq!(changes[0].card(&cards[0]).title, "Moved and edited");
        assert_eq!(changes[0].card(&cards[0]).start, "2026-11-29T13:00");
        assert!(changes[1].is_deleted);

        let original = build_ics_series(&master, &[]).replace(
            "UID:agenda-42",
            "UID:agenda-42\r\nORGANIZER:mailto:owner@example.test\r\nX-MEETING-KEY:example",
        );
        let edits: Vec<_> = changes
            .into_iter()
            .map(|mut change| {
                change.revision = 1;
                change
            })
            .collect();
        let patched = patch_ics_occurrences(&original, &master, &edits, None).unwrap();
        assert!(patched.contains("ORGANIZER:mailto:owner@example.test"));
        assert!(patched.contains("X-MEETING-KEY:example"));
        let round_trip = parse_ics(&patched);
        assert_eq!(ics_occurrences(&round_trip[0], &round_trip).len(), 2);
    }

    #[test]
    fn timed_bounds_default_hour() {
        let (s, e) = compute_bounds(&ev("2026-07-23T09:00", "", false));
        assert_eq!(e - s, 3_600_000); // empty end → +1h
    }

    #[test]
    fn all_day_end_is_exclusive() {
        // A single all-day event should span exactly one day.
        let (s, e) = compute_bounds(&ev("2026-07-23", "2026-07-23", true));
        assert_eq!(e - s, DAY_MS);
    }

    #[test]
    fn non_recurring_in_window() {
        let c = ev("2026-07-23T09:00", "2026-07-23T10:00", false);
        let from = parse_iso_ms("2026-07-01T00:00").unwrap();
        let to = parse_iso_ms("2026-08-01T00:00").unwrap();
        assert_eq!(expand_occurrences(&c, from, to).len(), 1);
        // Outside the window → nothing.
        let from2 = parse_iso_ms("2026-09-01T00:00").unwrap();
        let to2 = parse_iso_ms("2026-10-01T00:00").unwrap();
        assert_eq!(expand_occurrences(&c, from2, to2).len(), 0);
    }

    #[test]
    fn daily_with_count() {
        let mut c = ev("2026-07-01T09:00", "2026-07-01T10:00", false);
        c.recurrence = Recurrence {
            freq: "daily".into(),
            interval: 1,
            count: 5,
            ..Default::default()
        };
        let from = parse_iso_ms("2026-07-01T00:00").unwrap();
        let to = parse_iso_ms("2026-08-01T00:00").unwrap();
        // COUNT=5 caps the series regardless of the (larger) window.
        assert_eq!(expand_occurrences(&c, from, to).len(), 5);
    }

    #[test]
    fn weekly_byweekday_within_window() {
        // Every Mon/Wed/Fri for one week.
        let mut c = ev("2026-07-06T09:00", "2026-07-06T10:00", false); // Monday
        c.recurrence = Recurrence {
            freq: "weekly".into(),
            interval: 1,
            by_weekday: vec![1, 3, 5],
            ..Default::default()
        };
        let from = parse_iso_ms("2026-07-06T00:00").unwrap();
        let to = parse_iso_ms("2026-07-13T00:00").unwrap();
        assert_eq!(expand_occurrences(&c, from, to).len(), 3);
    }

    #[test]
    fn recurrence_fast_forward_preserves_count_and_unique_weekdays() {
        let mut card = ev("2025-01-01T10:00", "2025-01-01T11:00", false);
        card.recurrence.freq = "weekly".into();
        card.recurrence.count = 3;
        card.recurrence.by_weekday = vec![3, 3, 5];
        let from = parse_iso_ms("2025-01-01").unwrap();
        let to = parse_iso_ms("2025-01-10").unwrap();
        let dates: Vec<_> = expand_occurrences(&card, from, to)
            .into_iter()
            .map(|(start, _)| iso_date(start))
            .collect();
        assert_eq!(dates, ["2025-01-01", "2025-01-03", "2025-01-08"]);
        let from = parse_iso_ms("2026-01-01").unwrap();
        assert!(expand_occurrences(&card, from, from + 14 * DAY_MS).is_empty());
    }

    #[test]
    fn recurrence_handles_large_intervals_and_overlapping_long_events() {
        let mut card = ev("2025-01-01T10:00", "2025-01-10T10:00", false);
        card.recurrence.freq = "daily".into();
        card.recurrence.interval = i64::MAX;
        let from = parse_iso_ms("2025-01-05").unwrap();
        assert_eq!(expand_occurrences(&card, from, from + DAY_MS).len(), 1);
        card.recurrence.interval = 1;
        let from = parse_iso_ms("2025-01-20").unwrap();
        assert_eq!(expand_occurrences(&card, from, from + DAY_MS).len(), 10);
    }

    #[test]
    fn all_day_bounds_floor_timestamps_before_the_epoch() {
        let card = ev("1969-12-31T10:00", "1969-12-31T11:00", true);
        assert_eq!(compute_bounds(&card), (-DAY_MS, 0));
        let mut card = card;
        card.recurrence.freq = "daily".into();
        card.recurrence.until = "1969-12-31T10:00".into();
        assert_eq!(recur_until_ms(&card), Some(-1));
    }

    #[test]
    fn recurrence_far_start_is_fast_forwarded() {
        // Master starts years before the window; expansion must still be cheap
        // and land the right daily occurrences inside a narrow window.
        let mut c = ev("2000-01-01T09:00", "2000-01-01T10:00", false);
        c.recurrence = Recurrence {
            freq: "daily".into(),
            interval: 1,
            ..Default::default()
        };
        let from = parse_iso_ms("2026-07-01T00:00").unwrap();
        let to = parse_iso_ms("2026-07-08T00:00").unwrap();
        assert_eq!(expand_occurrences(&c, from, to).len(), 7);
    }

    #[test]
    fn exported_attendee_names_with_delimiters_round_trip() {
        let mut c = ev("2026-07-23T09:00", "2026-07-23T10:30", false);
        c.uid = "attendees".into();
        for name in [
            "Doe: Ada; Lead",
            "Smith, J.",
            "Ayşe \"Boss\" ^Yılmaz",
            "Back\\slash",
        ] {
            c.attendees.push(Attendee {
                name: name.into(),
                email: "ada@example.test".into(),
                status: String::new(),
            });
        }
        c.attendees.push(Attendee {
            name: String::new(),
            email: "x@example.test\r\nBEGIN:VALARM".into(),
            status: String::new(),
        });
        let ics = build_ics(std::slice::from_ref(&c));
        assert!(!ics.contains("\r\nBEGIN:VALARM"), "{ics}");
        let parsed = parse_ics(&ics);
        let names: Vec<_> = parsed[0]
            .attendees
            .iter()
            .map(|a| a.name.as_str())
            .collect();
        assert_eq!(
            names,
            [
                "Doe: Ada; Lead",
                "Smith, J.",
                "Ayşe \"Boss\" ^Yılmaz",
                "Back\\slash",
                ""
            ]
        );
        assert!(parsed[0].attendees[..4]
            .iter()
            .all(|a| a.email == "ada@example.test"));
        assert_eq!(parsed[0].attendees[4].email, "x@example.testBEGIN:VALARM");

        // Older exports wrote backslash escapes into an unquoted CN.
        let legacy = parse_ics(concat!(
            "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART:20260101T100000\r\n",
            "ATTENDEE;CN=Smith\\, J.:mailto:j@example.test\r\n",
            "END:VEVENT\r\nEND:VCALENDAR\r\n"
        ));
        assert_eq!(legacy[0].attendees[0].name, "Smith, J.");
    }

    #[test]
    fn ics_quoted_parameter_delimiters_do_not_break_attendees() {
        let cards = parse_ics(concat!(
            "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\n",
            "DTSTART;TZID=\"Europe/Istanbul\":20260101T100000\r\n",
            "ATTENDEE;CN=\"Doe: Ada; Lead\":mailto:ada@example.test\r\n",
            "END:VEVENT\r\nEND:VCALENDAR\r\n"
        ));
        assert_eq!(cards[0].time_zone, "Europe/Istanbul");
        assert_eq!(cards[0].attendees[0].name, "Doe: Ada; Lead");
        assert_eq!(cards[0].attendees[0].email, "ada@example.test");
    }

    #[test]
    fn ics_roundtrip() {
        let mut c = ev("2026-07-23T09:00", "2026-07-23T10:30", false);
        c.title = "Team sync, weekly".into(); // comma must survive escaping
        c.location = "Room 5".into();
        c.uid = "abc-123".into();
        c.recurrence = Recurrence {
            freq: "weekly".into(),
            interval: 1,
            by_weekday: vec![1, 3],
            ..Default::default()
        };
        let ics = build_ics(std::slice::from_ref(&c));
        assert!(ics.contains("BEGIN:VEVENT"));
        assert!(ics.contains("RRULE:FREQ=WEEKLY"));
        let parsed = parse_ics(&ics);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].title, "Team sync, weekly");
        assert_eq!(parsed[0].start, "2026-07-23T09:00");
        assert_eq!(parsed[0].recurrence.freq, "weekly");
        assert_eq!(parsed[0].recurrence.by_weekday, vec![1, 3]);
    }

    #[test]
    fn ics_import_reads_partstat_and_valarm() {
        let source = concat!(
            "BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:berlin\n",
            "DTSTART;TZID=Europe/Berlin:20260327T090000\n",
            "DTEND;TZID=Europe/Berlin:20260327T100000\n",
            "RRULE:FREQ=DAILY;COUNT=4\nDESCRIPTION:Event description\n",
            "ATTENDEE;CN=\"Ops: Desk; West\";partstat=\"AcCePtEd\":mailto:ops@example.test\n",
            "BEGIN:VALARM\nTRIGGER:-PT15M\nACTION:DISPLAY\nDESCRIPTION:Alarm text\nEND:VALARM\n",
            "BEGIN:VALARM\nTRIGGER;VALUE=\"DURATION\";RELATED=START:-PT900S\nACTION:DISPLAY\nEND:VALARM\n",
            "BEGIN:VALARM\nTRIGGER:-PT10M\nACTION:EMAIL\nEND:VALARM\n",
            "BEGIN:VALARM\nTRIGGER;VALUE=DATE-TIME:20260327T090000Z\nACTION:DISPLAY\nEND:VALARM\n",
            "BEGIN:VALARM\nTRIGGER;RELATED=END:-PT7M\nACTION:DISPLAY\nEND:VALARM\n",
            "BEGIN:VALARM\nTRIGGER:-PT1S\nACTION:DISPLAY\nEND:VALARM\n",
            "BEGIN:VALARM\nTRIGGER:-PT9M\nACTION:DISPLAY\nREPEAT:2\nDURATION:PT1M\nEND:VALARM\n",
            "BEGIN:X-OTHER\nBEGIN:VALARM\nTRIGGER:-PT8M\nACTION:DISPLAY\nEND:VALARM\nEND:X-OTHER\n",
            "END:VEVENT\nEND:VCALENDAR\n",
        );
        let card = parse_ics(source).remove(0);
        assert_eq!(card.description, "Event description");
        assert_eq!(card.attendees[0].name, "Ops: Desk; West");
        assert_eq!(card.attendees[0].email, "ops@example.test");
        assert_eq!(card.attendees[0].status, "accepted");
        assert_eq!(card.reminders, [15]);
        let instances = expand_occurrences(
            &card,
            parse_iso_ms("2026-03-27").unwrap(),
            parse_iso_ms("2026-04-01").unwrap(),
        );
        assert_eq!(instances.len(), 4);
        for (offset, (start, end)) in instances.into_iter().enumerate() {
            assert_eq!(
                iso_datetime(start),
                format!("2026-03-{}T09:00", 27 + offset)
            );
            assert_eq!(end - start, 3_600_000);
        }
        for (value, expected) in [
            ("-P1W", Some(10_080)),
            ("-P1DT1H30M60S", Some(1531)),
            ("+PT0M", Some(0)),
            ("PT1M", None),
            ("-PT", None),
            ("-PT1M1H", None),
            ("-PT1M1S", None),
            ("--PT1M", None),
            ("-P99999999999999999999999999999999W", None),
        ] {
            assert_eq!(trigger_minutes(value), expected, "{value}");
        }
    }

    #[test]
    fn ics_export_round_trips_partstat_and_reminders() {
        let mut card = ev("2026-07-23T09:00", "2026-07-23T10:30", false);
        card.title = "Reminder, for the team; bring notes. 中文".repeat(3);
        let statuses = [
            "accepted",
            "declined",
            "tentative",
            "needs-action",
            "delegated",
            "",
            "unknown",
        ];
        card.attendees = statuses
            .iter()
            .map(|status| Attendee {
                status: (*status).into(),
                name: "Ops: Desk; West".into(),
                email: "ops@example.test".into(),
            })
            .collect();
        assert!(!build_ics(std::slice::from_ref(&card)).contains("BEGIN:VALARM"));
        card.reminders = vec![15, 0, 15, 1440, -1, i64::MAX];
        let exported = build_ics(std::slice::from_ref(&card));
        assert_eq!(exported.matches("BEGIN:VALARM").count(), 4);
        assert!(exported.contains("TRIGGER:PT0M\r\n"));
        assert!(exported.contains("TRIGGER:-PT1440M\r\n"));
        let parsed = parse_ics(&exported).remove(0);
        assert_eq!(parsed.title, card.title);
        assert!(parsed.description.is_empty());
        assert_eq!(parsed.reminders, [15, 0, 1440, i64::MAX]);
        let parsed_statuses: Vec<_> = parsed.attendees.iter().map(|a| a.status.as_str()).collect();
        assert_eq!(
            parsed_statuses,
            [
                "accepted",
                "declined",
                "tentative",
                "needs-action",
                "delegated",
                "",
                ""
            ]
        );
    }

    #[test]
    fn ics_all_day_roundtrip() {
        let c = ev("2026-07-23", "2026-07-24", true); // 2-day all-day event (inclusive 23–24)
        let ics = build_ics(std::slice::from_ref(&c));
        // DTEND should be exclusive (the 25th) in the ICS output.
        assert!(ics.contains("DTSTART;VALUE=DATE:20260723"));
        assert!(ics.contains("DTEND;VALUE=DATE:20260725"));
        let parsed = parse_ics(&ics);
        assert_eq!(parsed[0].start, "2026-07-23");
        assert_eq!(parsed[0].end, "2026-07-24"); // back to inclusive
        assert!(parsed[0].all_day);
    }
    #[test]
    fn monthly_and_yearly_count_skip_invalid_dates_when_fast_forwarding() {
        for (start, freq, from, dates) in [
            (
                "2024-01-31",
                "monthly",
                "2024-05-01",
                ["2024-05-31", "2024-07-31"],
            ),
            (
                "2020-02-29",
                "yearly",
                "2028-01-01",
                ["2028-02-29", "2032-02-29"],
            ),
        ] {
            let mut card = ev(start, start, true);
            card.recurrence.freq = freq.into();
            card.recurrence.count = 4;
            assert_eq!(
                expand_occurrences(
                    &card,
                    parse_iso_ms(from).unwrap(),
                    parse_iso_ms("2045-01-01").unwrap()
                )
                .into_iter()
                .map(|(start, _)| iso_date(start))
                .collect::<Vec<_>>(),
                dates,
            );
        }
    }

    #[test]
    fn editing_a_series_keeps_unmodeled_master_properties_and_alarms() {
        let source = concat!(
            "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:series\r\n",
            "DTSTART:20261216T120000Z\r\nRRULE:FREQ=MONTHLY;BYDAY=2WE\r\n",
            "ORGANIZER:mailto:organizer@example.test\r\nSUMMARY:Original\r\n",
            "BEGIN:VALARM\r\nSUMMARY:Alarm\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\n",
            "END:VEVENT\r\nEND:VCALENDAR\r\n"
        );
        let original = parse_ics(source).remove(0);
        let mut edited = original.clone();
        edited.title = "Edited title".into();
        let output = patch_ics_occurrences(source, &edited, &[], Some(&original)).unwrap();
        assert_eq!(parse_ics(&output)[0].title, "Edited title");
        assert!(output.contains("RRULE:FREQ=MONTHLY;BYDAY=2WE"));
        assert!(output.contains("ORGANIZER:mailto:organizer@example.test"));
        assert!(output.contains("BEGIN:VALARM\r\nSUMMARY:Alarm\r\nTRIGGER:-PT15M"));
        assert_eq!(output.matches("BEGIN:VALARM").count(), 1);
        assert!(!output.contains("SUMMARY:Original"));
    }

    #[test]
    fn editing_reminders_replaces_display_alarms_and_preserves_email_alarms() {
        let source = concat!(
            "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:series\r\n",
            "DTSTART:20261216T120000Z\r\nSUMMARY:Title\r\nDESCRIPTION:Details\r\n",
            "BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\n",
            "BEGIN:VALARM\r\nACTION:EMAIL\r\nTRIGGER:-PT20M\r\nEND:VALARM\r\n",
            "END:VEVENT\r\nEND:VCALENDAR\r\n"
        );
        let original = parse_ics(source).remove(0);
        let mut edited = original.clone();
        edited.reminders = vec![30, 30];
        let output = patch_ics_occurrences(source, &edited, &[], Some(&original)).unwrap();
        let parsed = parse_ics(&output).remove(0);
        assert_eq!(parsed.reminders, [30]);
        assert_eq!(parsed.description, "Details");
        assert_eq!(output.matches("BEGIN:VALARM").count(), 2);
        assert!(output.contains("ACTION:EMAIL\r\nTRIGGER:-PT20M"));
    }

    #[test]
    fn timed_recurrence_until_is_inclusive_to_the_second() {
        let mut card = ev("2026-07-05T09:00:01", "2026-07-05T10:00", false);
        card.time_zone = "UTC".into();
        let rule = "FREQ=DAILY;UNTIL=20260707T090000Z";
        card.recurrence = parse_rrule(rule);
        assert_eq!(build_rrule(&card).as_deref(), Some(rule));
        let instances = expand_occurrences(
            &card,
            parse_iso_ms("2026-07-05").unwrap(),
            parse_iso_ms("2026-07-08").unwrap(),
        );
        assert_eq!(instances.len(), 2);
        let ics = build_ics_series(&card, &[]);
        assert_eq!(parse_ics(&ics)[0].start, "2026-07-05T09:00:01");
    }

    #[test]
    fn weekly_intervals_respect_the_imported_week_start() {
        let mut card = ev("2026-07-05", "2026-07-05", true);
        let from = parse_iso_ms("2026-07-05").unwrap();
        let to = parse_iso_ms("2026-07-20").unwrap();
        for (rule, expected) in [
            (
                "FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,MO",
                ["2026-07-05", "2026-07-13", "2026-07-19"],
            ),
            (
                "FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,MO;WKST=SU",
                ["2026-07-05", "2026-07-06", "2026-07-19"],
            ),
        ] {
            card.recurrence = parse_rrule(rule);
            assert_eq!(build_rrule(&card).as_deref(), Some(rule));
            assert_eq!(
                expand_occurrences(&card, from, to)
                    .into_iter()
                    .map(|(start, _)| iso_date(start))
                    .collect::<Vec<_>>(),
                expected
            );
        }
    }

    #[test]
    fn recurring_timezone_transitions_survive_ics_round_trips() {
        let cards = parse_ics(concat!(
            "BEGIN:VCALENDAR\r\nBEGIN:VTIMEZONE\r\nTZID:Custom/Local\r\n",
            "BEGIN:STANDARD\r\nDTSTART:20260308T020000\r\nTZOFFSETFROM:+0000\r\n",
            "TZOFFSETTO:+0100\r\nRRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU\r\nEND:STANDARD\r\n",
            "END:VTIMEZONE\r\nBEGIN:VEVENT\r\nDTSTART;TZID=Custom/Local:20260309T080000\r\n",
            "END:VEVENT\r\nEND:VCALENDAR\r\n",
        ));
        let output = build_ics_series(&cards[0], &[]);
        assert!(output.contains("RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU"));
        assert!(output.contains("BEGIN:STANDARD"));
        assert!(output.contains("DTSTART;TZID=Custom/Local:20260309T080000"));
        assert!(parse_ics("BEGIN:VEVENT\r\nSUMMARY:Missing start\r\nEND:VEVENT").is_empty());
    }
    #[test]
    fn moving_an_edited_occurrence_preserves_its_fields_and_exports_its_new_time() {
        let mut master = ev("2026-03-20T08:00", "2026-03-20T09:00", false);
        master.recurrence.freq = "daily".into();
        let mut edited = master.clone();
        edited.title = "Updated title".into();
        let original = parse_iso_ms("2026-03-20T08:00").unwrap();
        let mut change = OccurrenceChange::from_remote(&master, original, Some(edited)).unwrap();
        change.start_ms = parse_iso_ms("2026-03-20T11:00").unwrap();
        change.end_ms = parse_iso_ms("2026-03-20T12:00").unwrap();
        let output = build_ics_series(&master, &[change]);
        let cards = parse_ics(&output);
        assert_eq!(cards[1].title, "Updated title");
        assert_eq!(cards[1].start, "2026-03-20T11:00");
        assert_eq!(cards[1].end, "2026-03-20T12:00");
    }
}
