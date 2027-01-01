//! Stateless scheduling over caller-supplied free/busy data. All intervals
//! are half-open UTC {start, end} pairs. Find searches [rangeStart, rangeEnd)
//! on a 15-minute grid anchored at workingHours.startMinute. Weekdays run
//! Sunday (0) through Saturday (6). Local time = UTC + timezoneOffsetMinutes.
//! Conflicts returns indices into busy. Summary accepts find's slots directly.

use crate::{db::AppState, error::AppError};
use axum::{
    extract::{rejection::JsonRejection, DefaultBodyLimit},
    routing::post,
    Json, Router,
};
use chrono::{DateTime, Datelike, Duration, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{cmp::Reverse, sync::Arc};

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/calendar/slots/find", post(find))
        .route("/api/calendar/slots/conflicts", post(conflicts))
        .route("/api/calendar/slots/summary", post(summary))
        .layer(DefaultBodyLimit::max(512 * 1024))
}

type Body<T> = Result<Json<T>, JsonRejection>;
type Reply = Result<Json<Value>, AppError>;
fn input<T>(body: Body<T>) -> Result<T, AppError> {
    body.map(|Json(data)| data)
        .map_err(|e| AppError::BadRequest(e.body_text()))
}
fn invalid(message: &str) -> AppError {
    AppError::BadRequest(message.into())
}

#[derive(Deserialize)]
struct Interval {
    start: String,
    end: String,
}
type Instant = DateTime<Utc>;
type Span = (Instant, Instant);

fn utc(s: &str) -> Result<Instant, AppError> {
    DateTime::parse_from_rfc3339(s)
        .ok()
        .filter(|t| t.offset().local_minus_utc() == 0 && (1..=9999).contains(&t.year()))
        .map(|t| t.with_timezone(&Utc))
        .ok_or_else(|| invalid("Expected an ISO-8601 UTC timestamp"))
}
impl Interval {
    fn parse(&self) -> Result<Span, AppError> {
        let span = (utc(&self.start)?, utc(&self.end)?);
        if span.0 >= span.1 {
            return Err(invalid("start must precede end"));
        }
        Ok(span)
    }
}
fn offset(minutes: i64) -> Result<Duration, AppError> {
    if !(-840..=840).contains(&minutes) {
        return Err(invalid("Invalid timezoneOffsetMinutes"));
    }
    Ok(Duration::minutes(minutes))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Hours {
    start_minute: i64,
    end_minute: i64,
    weekdays: Vec<u32>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Search {
    range_start: String,
    range_end: String,
    busy: Vec<Interval>,
    working_hours: Hours,
    duration_minutes: i64,
    #[serde(default)]
    buffer_minutes: i64,
    #[serde(default)]
    timezone_offset_minutes: i64,
    max_results: usize,
}

#[derive(Serialize)]
struct Slot {
    start: String,
    end: String,
    score: i64,
}

async fn find(body: Body<Search>) -> Reply {
    Ok(Json(json!({"slots": candidates(input(body)?)?})))
}

fn candidates(q: Search) -> Result<Vec<Slot>, AppError> {
    let start = utc(&q.range_start)?;
    let end = utc(&q.range_end)?;
    let shift = offset(q.timezone_offset_minutes)?;
    let h = q.working_hours;
    if start >= end || end - start > Duration::days(90) {
        return Err(invalid(
            "Search window must be positive and at most 90 days",
        ));
    }
    if h.start_minute < 0
        || h.end_minute > 1440
        || h.start_minute >= h.end_minute
        || h.weekdays.is_empty()
        || h.weekdays.len() > 7
        || h.weekdays.iter().any(|&d| d > 6)
    {
        return Err(invalid("Invalid workingHours"));
    }
    if !(1..=1440).contains(&q.duration_minutes)
        || !(0..=1440).contains(&q.buffer_minutes)
        || !(1..=100).contains(&q.max_results)
    {
        return Err(invalid(
            "Invalid durationMinutes, bufferMinutes or maxResults",
        ));
    }
    let buffer = Duration::minutes(q.buffer_minutes);
    let duration = Duration::minutes(q.duration_minutes);
    let mut busy = q
        .busy
        .iter()
        .map(Interval::parse)
        .collect::<Result<Vec<_>, _>>()?;
    busy.sort_unstable();
    // Sweep sorted starts once. The furthest buffered end covers nested events too.
    let mut events = busy.into_iter().peekable();
    let mut previous = None::<Instant>;
    let mut ranked = Vec::new();
    let mut midnight = (start + shift)
        .date_naive()
        .and_hms_opt(0, 0, 0)
        .unwrap()
        .and_utc();
    while midnight - shift < end {
        let day = midnight - shift;
        let weekday = midnight.weekday().num_days_from_sunday();
        midnight += Duration::days(1);
        if !h.weekdays.contains(&weekday) {
            continue;
        }
        let open = day + Duration::minutes(h.start_minute);
        let close = day + Duration::minutes(h.end_minute);
        for minute in (h.start_minute..h.end_minute).step_by(15) {
            let t = day + Duration::minutes(minute);
            if t < start {
                continue;
            }
            if t + duration > close.min(end) {
                break;
            }
            while let Some((_, until)) = events.next_if(|(from, _)| *from - buffer <= t) {
                previous = Some(previous.map_or(until + buffer, |p| p.max(until + buffer)));
            }
            let left = previous.unwrap_or(open).max(open);
            let right = events
                .peek()
                .map_or(close, |(from, _)| close.min(*from - buffer));
            if t < left || t + duration > right {
                continue;
            }
            let score = quality(minute, t - left, right - (t + duration));
            ranked.push((Reverse(score), t));
        }
    }
    ranked.sort_unstable();
    let iso = |t: Instant| t.to_rfc3339_opts(SecondsFormat::AutoSi, true);
    Ok(ranked
        .into_iter()
        .take(q.max_results)
        .map(|(Reverse(score), t)| Slot {
            start: iso(t),
            end: iso(t + duration),
            score,
        })
        .collect())
}

// Peak at 10:00 and 14:00. Dock each unusable sliver of free time.
fn quality(minute: i64, before: Duration, after: Duration) -> i64 {
    let distance = (minute - 600).abs().min((minute - 840).abs());
    let mut score = 100 - distance / 10;
    for gap in [before, after] {
        if gap > Duration::zero() && gap <= Duration::minutes(15) {
            score -= 20
        }
    }
    score
}

#[derive(Deserialize)]
struct Check {
    proposed: Interval,
    busy: Vec<Interval>,
}
async fn conflicts(body: Body<Check>) -> Reply {
    let q = input(body)?;
    let (start, end) = q.proposed.parse()?;
    let mut overlaps = Vec::new();
    let mut pressure = Vec::new();
    for (index, event) in q.busy.iter().enumerate() {
        let (a, b) = event.parse()?;
        if a < end && b > start {
            overlaps.push(index)
        } else if (a - end).max(start - b) < Duration::minutes(15) {
            pressure.push(index)
        }
    }
    Ok(Json(json!({"overlaps":overlaps,"pressure":pressure})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Summary {
    slots: Vec<Interval>,
    locale: String,
    #[serde(default)]
    timezone_offset_minutes: i64,
}
async fn summary(body: Body<Summary>) -> Reply {
    let q = input(body)?;
    let n = q.timezone_offset_minutes;
    let shift = offset(n)?;
    let (title, days) = match q.locale.as_str() {
        "en" => (
            "Meeting options",
            ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
        ),
        "tr" => (
            "Toplantı seçenekleri",
            ["Paz", "Pzt", "Sal", "Çar", "Per", "Cum", "Cmt"],
        ),
        _ => return Err(invalid("locale must be en or tr")),
    };
    if !(1..=100).contains(&q.slots.len()) {
        return Err(invalid("Select 1 to 100 slots"));
    }
    let mut lines = vec![format!(
        "{title} (UTC{}{:02}:{:02})",
        if n < 0 { '-' } else { '+' },
        n.abs() / 60,
        n.abs() % 60
    )];
    let label = |t: Instant| {
        format!(
            "{} {}",
            days[t.weekday().num_days_from_sunday() as usize],
            t.format("%d.%m.%Y %H:%M")
        )
    };
    for slot in q.slots {
        let (a, b) = slot.parse()?;
        let (a, b) = (a + shift, b + shift);
        let until = if a.date_naive() == b.date_naive() {
            b.format("%H:%M").to_string()
        } else {
            label(b)
        };
        lines.push(format!("• {}–{}", label(a), until));
    }
    Ok(Json(json!({"text":lines.join("\n")})))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn interval(a: &str, b: &str) -> Interval {
        Interval {
            start: format!("2026-06-01T{a}Z"),
            end: format!("2026-06-01T{b}Z"),
        }
    }

    fn search() -> Search {
        serde_json::from_value(json!({
        "rangeStart":"2026-06-01T00:00:00Z","rangeEnd":"2026-06-02T00:00:00Z",
        "workingHours":{"startMinute":540,"endMinute":1020,"weekdays":[1]},
        "durationMinutes":30,"bufferMinutes":0,"timezoneOffsetMinutes":0,
        "maxResults":100,"busy":[]
        }))
        .unwrap()
    }

    #[test]
    fn ranks_both_peaks_and_breaks_ties_chronologically() {
        let mut q = search();
        q.max_results = 2;
        let slots = candidates(q).unwrap();
        assert_eq!(slots.len(), 2);
        assert_eq!(slots[0].start, "2026-06-01T10:00:00Z");
        assert_eq!(slots[1].start, "2026-06-01T14:00:00Z");
        assert_eq!(slots[1].score, 100);
    }

    #[test]
    fn fragments_cost_more_than_touching_a_boundary() {
        let m = Duration::minutes;
        assert_eq!(quality(600, m(0), m(16)), 100);
        assert_eq!(quality(600, m(15), m(1)), 60);
    }

    #[test]
    fn nested_unsorted_events_preserve_both_buffer_edges() {
        let mut q = search();
        q.busy = vec![
            interval("11:00:00", "12:00:00"),
            interval("09:45:00", "16:15:00"),
        ];
        q.buffer_minutes = 15;
        let slots = candidates(q).unwrap();
        assert_eq!(slots.len(), 2);
        assert!(slots.iter().any(|s| s.end.ends_with("09:30:00Z")));
        assert!(slots.iter().any(|s| s.start.ends_with("16:30:00Z")));
    }

    #[test]
    fn local_weekday_and_partial_window() {
        let mut q = search();
        q.timezone_offset_minutes = -240;
        q.working_hours = Hours {
            start_minute: 1200,
            end_minute: 1440,
            weekdays: vec![0],
        };
        q.range_start = "2026-06-01T00:01:00Z".into();
        q.range_end = "2026-06-01T00:45:00Z".into();
        let slots = candidates(q).unwrap();
        assert_eq!(slots.len(), 1);
        assert_eq!(slots[0].start, "2026-06-01T00:15:00Z");
    }

    #[test]
    fn closed_day_and_fully_booked_day() {
        let mut q = search();
        q.working_hours.weekdays = vec![2];
        assert!(candidates(q).unwrap().is_empty());
        let mut q = search();
        q.busy.push(interval("08:00:00", "18:00:00"));
        assert!(candidates(q).unwrap().is_empty());
    }

    #[test]
    fn rejects_invalid_times_and_unsafe_bounds() {
        assert!(utc("2026-06-01T10:00:00+01:00").is_err());
        assert!(utc("bad").is_err());
        assert!(interval("10:00:00", "10:00:00").parse().is_err());
        let mut q = search();
        q.duration_minutes = 0;
        assert!(candidates(q).is_err());
        let mut q = search();
        q.buffer_minutes = i64::MAX;
        assert!(candidates(q).is_err());
        let mut q = search();
        q.working_hours.end_minute = 1441;
        assert!(candidates(q).is_err());
        let mut q = search();
        q.range_end = "2027-06-01T00:00:00Z".into();
        assert!(candidates(q).is_err());
        assert!(offset(i64::MIN).is_err());
    }

    #[tokio::test]
    async fn pressure_is_disjoint_from_overlap_and_strictly_under_fifteen_minutes() {
        let q = Check {
            proposed: interval("10:00:00", "11:00:00"),
            busy: vec![
                interval("09:00:00", "09:45:00"),
                interval("09:00:00", "09:45:01"),
                interval("09:00:00", "10:00:00"),
                interval("09:00:00", "10:00:00.001"),
                interval("10:00:00", "11:00:00"),
                interval("11:00:00", "12:00:00"),
                interval("11:15:00", "12:00:00"),
            ],
        };
        assert_eq!(
            conflicts(Ok(Json(q))).await.unwrap().0,
            json!({"overlaps":[3,4],"pressure":[1,2,5]})
        );
    }

    #[tokio::test]
    async fn localized_summary_handles_midnight_and_fractional_offsets() {
        let request = |locale: &str| {
            Ok(Json(Summary {
                slots: vec![interval("18:00:00", "19:00:00")],
                locale: locale.into(),
                timezone_offset_minutes: 330,
            }))
        };
        let en = summary(request("en")).await.unwrap();
        assert_eq!(
            en.0["text"],
            "Meeting options (UTC+05:30)\n• Mon 01.06.2026 23:30–Tue 02.06.2026 00:30"
        );
        let tr = summary(request("tr")).await.unwrap();
        assert_eq!(
            tr.0["text"],
            "Toplantı seçenekleri (UTC+05:30)\n• Pzt 01.06.2026 23:30–Sal 02.06.2026 00:30"
        );
        assert!(summary(request("fr")).await.is_err());
    }
}
