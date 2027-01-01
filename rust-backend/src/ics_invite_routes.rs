//! Local invite inspection and RSVP generation. POST {ics} to parse the first
//! VEVENT. Reply takes {ics, attendeeEmail, partstat, comment?} and returns
//! {ics}. Dates retain their wire values and TZIDs without timezone conversion.

use crate::{error::AppError, mail_routes::MailAppState};
use axum::{
    extract::{rejection::JsonRejection, DefaultBodyLimit},
    routing::post,
    Json, Router,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;

pub fn routes() -> Router<Arc<MailAppState>> {
    Router::new()
        .route("/api/calendar/ics/parse", post(parse))
        .route("/api/calendar/ics/reply", post(reply))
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
struct ParseRequest {
    ics: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReplyRequest {
    ics: String,
    attendee_email: String,
    partstat: String,
    comment: Option<String>,
}

async fn parse(body: Body<ParseRequest>) -> Reply {
    Ok(Json(json!(invite(&input(body)?.ics)?)))
}

async fn reply(body: Body<ReplyRequest>) -> Reply {
    let request = input(body)?;
    let stamp = Utc::now().format("%Y%m%dT%H%M%SZ").to_string();
    Ok(Json(json!({"ics": build_reply(request, &stamp)?})))
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Invite {
    method: Option<String>,
    uid: String,
    sequence: i32,
    summary: Option<String>,
    organizer: Option<Person>,
    attendees: Vec<Person>,
    dtstart: Option<String>,
    dtstart_tzid: Option<String>,
    dtend: Option<String>,
    dtend_tzid: Option<String>,
    rrule: Option<String>,
    recurrence_id: Option<String>,
}

#[derive(Serialize)]
struct Person {
    email: String,
    cn: Option<String>,
    partstat: Option<String>,
}

fn unfold(ics: &str) -> Result<Vec<String>, AppError> {
    let mut lines: Vec<String> = Vec::new();
    for line in ics.trim_start_matches('\u{feff}').lines() {
        if line.chars().any(|c| c.is_control() && c != '\t') {
            return Err(invalid("Invalid control character"));
        }
        if let Some(rest) = line.strip_prefix(' ').or_else(|| line.strip_prefix('\t')) {
            lines
                .last_mut()
                .ok_or_else(|| invalid("Orphan line fold"))?
                .push_str(rest);
        } else if !line.is_empty() {
            lines.push(line.to_owned());
        }
    }
    Ok(lines)
}

// Colons and semicolons inside quoted parameter values are data.
fn split_outside_quotes(line: &str, delimiter: char) -> Option<(&str, &str)> {
    let mut quoted = false;
    for (i, c) in line.char_indices() {
        if c == '"' {
            quoted = !quoted;
        } else if !quoted && c == delimiter {
            return Some((&line[..i], &line[i + c.len_utf8()..]));
        }
    }
    None
}

fn param(mut head: &str, key: &str) -> Option<String> {
    while let Some((_, rest)) = split_outside_quotes(head, ';') {
        let field = split_outside_quotes(rest, ';').map_or(rest, |(first, _)| first);
        if let Some((name, value)) = field.split_once('=') {
            if name.eq_ignore_ascii_case(key) {
                return Some(value.trim_matches('"').to_owned());
            }
        }
        head = rest;
    }
    None
}

fn person(head: &str, value: &str) -> Person {
    let email = match value.split_once(':') {
        Some((scheme, address)) if scheme.eq_ignore_ascii_case("mailto") => address,
        _ => value,
    };
    Person {
        email: email.to_owned(),
        cn: param(head, "CN"),
        partstat: param(head, "PARTSTAT").map(|s| s.to_ascii_uppercase()),
    }
}

fn unescape(value: &str) -> String {
    let mut out = String::new();
    let mut chars = value.chars();
    while let Some(c) = chars.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        match chars.next() {
            Some('n' | 'N') => out.push('\n'),
            Some(c @ ('\\' | ',' | ';')) => out.push(c),
            other => {
                out.push('\\');
                out.extend(other);
            }
        }
    }
    out
}

fn invite(ics: &str) -> Result<Invite, AppError> {
    let mut event = Invite::default();
    let mut stack = Vec::new();
    let mut calendar = false;
    let mut selected = false;
    let mut found = false;
    for line in unfold(ics)? {
        let (head, value) =
            split_outside_quotes(&line, ':').ok_or_else(|| invalid("Malformed content line"))?;
        let name = head
            .split(';')
            .next()
            .unwrap_or_default()
            .to_ascii_uppercase();
        match name.as_str() {
            "BEGIN" => {
                let component = value.to_ascii_uppercase();
                if stack.is_empty() {
                    if calendar || component != "VCALENDAR" {
                        return Err(invalid("Expected one VCALENDAR"));
                    }
                    calendar = true;
                } else if stack.len() == 1 {
                    selected = component == "VEVENT" && !found;
                    found |= selected;
                }
                stack.push(component);
            }
            "END" => {
                if stack.pop().as_deref() != Some(value.to_ascii_uppercase().as_str()) {
                    return Err(invalid("Mismatched component"));
                }
            }
            _ if stack.is_empty() => return Err(invalid("Property outside calendar")),
            "METHOD" if stack.len() == 1 => event.method = Some(value.to_ascii_uppercase()),
            _ if !selected || stack.len() != 2 => continue,
            "UID" => {
                if !event.uid.is_empty() || value.trim().is_empty() {
                    return Err(invalid("Invalid UID"));
                }
                event.uid = unescape(value);
            }
            "SEQUENCE" => {
                event.sequence = value
                    .parse::<i32>()
                    .ok()
                    .filter(|n| *n >= 0)
                    .ok_or_else(|| invalid("Invalid SEQUENCE"))?;
            }
            "SUMMARY" => event.summary = Some(unescape(value)),
            "ORGANIZER" => {
                if event.organizer.is_some() {
                    return Err(invalid("Duplicate ORGANIZER"));
                }
                event.organizer = Some(person(head, value));
            }
            "ATTENDEE" => event.attendees.push(person(head, value)),
            "DTSTART" => {
                event.dtstart = Some(value.to_owned());
                event.dtstart_tzid = param(head, "TZID");
            }
            "DTEND" => {
                event.dtend = Some(value.to_owned());
                event.dtend_tzid = param(head, "TZID");
            }
            "RRULE" => event.rrule = Some(value.to_owned()),
            "RECURRENCE-ID" => event.recurrence_id = Some(line),
            _ => {}
        }
    }
    if !stack.is_empty() || event.uid.is_empty() {
        return Err(invalid("Expected a complete VEVENT with UID"));
    }
    Ok(event)
}

fn escape(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace(',', "\\,")
        .replace(';', "\\;")
        .replace("\r\n", "\n")
        .replace(['\r', '\n'], "\\n")
}

fn fold(out: &mut String, line: &str) {
    let mut width = 0;
    for c in line.chars() {
        if width + c.len_utf8() > 75 {
            out.push_str("\r\n ");
            width = 1;
        }
        out.push(c);
        width += c.len_utf8();
    }
    out.push_str("\r\n");
}

fn email(value: &str) -> Result<&str, AppError> {
    let (local, domain) = value
        .split_once('@')
        .ok_or_else(|| invalid("Expected email"))?;
    if local.is_empty()
        || domain.is_empty()
        || domain.contains('@')
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".-_+~@".contains(&b))
    {
        return Err(invalid("Invalid calendar email"));
    }
    Ok(value)
}

fn build_reply(request: ReplyRequest, stamp: &str) -> Result<String, AppError> {
    let event = invite(&request.ics)?;
    let organizer = event
        .organizer
        .ok_or_else(|| invalid("Missing ORGANIZER"))?;
    let to = email(&organizer.email)?;
    let from = email(&request.attendee_email)?;
    let status = request.partstat.to_ascii_uppercase();
    if !matches!(status.as_str(), "ACCEPTED" | "TENTATIVE" | "DECLINED") {
        return Err(invalid("Invalid PARTSTAT"));
    }
    let mut out = String::from("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//guvercin//Calendar//EN\r\nMETHOD:REPLY\r\nBEGIN:VEVENT\r\n");
    fold(&mut out, &format!("UID:{}", escape(&event.uid)));
    fold(&mut out, &format!("DTSTAMP:{stamp}"));
    fold(&mut out, &format!("SEQUENCE:{}", event.sequence));
    if let Some(line) = event.recurrence_id {
        fold(&mut out, &line);
    }
    fold(&mut out, &format!("ORGANIZER:mailto:{to}"));
    fold(
        &mut out,
        &format!("ATTENDEE;PARTSTAT={status}:mailto:{from}"),
    );
    if let Some(comment) = request.comment {
        let text = escape(&comment);
        if text.chars().any(|c| c.is_control() && c != '\t') {
            return Err(invalid("Invalid COMMENT"));
        }
        fold(&mut out, &format!("COMMENT:{text}"));
    }
    out.push_str("END:VEVENT\r\nEND:VCALENDAR\r\n");
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ICS: &str = concat!(
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nmethod:request\r\n",
        "BEGIN:VTIMEZONE\r\nBEGIN:STANDARD\r\nDTSTART:ignored\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\n",
        "BEGIN:VEVENT\r\nUID:a\\,b@example.org\r\nSEQUENCE:3\r\n",
        "SUMMARY:One\\, two\\; three\\Nfold\r\n ed\r\n\t text\\\\end\r\n",
        "ORGANIZER;cn=\"Team: East; West\":MAILTO:boss@example.org\r\n",
        "attendee;ROLE=REQ-PARTICIPANT;PARTSTAT=tentative:mailto:a@example.org\r\n",
        "ATTENDEE;CN=Bob:mailto:b@example.org\r\n",
        "DTSTART;TZID=Europe/Istanbul:20270101T090000\r\n",
        "DTEND;TZID=Europe/Istanbul:20270101T100000\r\n",
        "RRULE:FREQ=WEEKLY;COUNT=4\r\n",
        "BEGIN:VALARM\r\nSUMMARY:ignored\r\nATTENDEE:mailto:alarm@example.org\r\nEND:VALARM\r\n",
        "END:VEVENT\r\nBEGIN:VEVENT\r\nUID:other\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
    );
    const STAMP: &str = "20270101T010203Z";

    fn request() -> ReplyRequest {
        ReplyRequest {
            ics: ICS.into(),
            attendee_email: "a@example.org".into(),
            partstat: "accepted".into(),
            comment: None,
        }
    }

    #[test]
    fn extracts_only_first_event_and_calendar_method() {
        let e = invite(ICS).unwrap();
        assert_eq!(e.method.as_deref(), Some("REQUEST"));
        assert_eq!(e.uid, "a,b@example.org");
        assert_eq!(e.sequence, 3);
        assert_eq!(e.summary.unwrap(), "One, two; three\nfolded text\\end");
        let org = e.organizer.unwrap();
        assert_eq!(org.cn.unwrap(), "Team: East; West");
        assert_eq!(org.email, "boss@example.org");
        assert_eq!(e.attendees.len(), 2);
        assert_eq!(e.attendees[0].partstat.as_deref(), Some("TENTATIVE"));
        assert_eq!(e.attendees[1].cn.as_deref(), Some("Bob"));
        assert_eq!(e.dtstart.unwrap(), "20270101T090000");
        assert_eq!(e.dtend.unwrap(), "20270101T100000");
        assert_eq!(e.dtstart_tzid.unwrap(), "Europe/Istanbul");
        assert_eq!(e.dtend_tzid.unwrap(), "Europe/Istanbul");
        assert_eq!(e.rrule.unwrap(), "FREQ=WEEKLY;COUNT=4");
    }

    #[test]
    fn all_day_lf_and_defaults() {
        let e = invite("\u{feff}BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:x\nDTSTART;VALUE=DATE:20270101\nEND:VEVENT\nEND:VCALENDAR").unwrap();
        assert_eq!(e.dtstart.unwrap(), "20270101");
        assert!(e.dtstart_tzid.is_none() && e.dtend.is_none());
        assert_eq!(e.sequence, 0);
        assert!(e.attendees.is_empty());
    }

    #[test]
    fn rejects_malformed_input() {
        for bad in [
            String::new(),
            format!(" {ICS}"),
            ICS.replace("END:VCALENDAR", ""),
            ICS.replace("END:VALARM", "END:VEVENT"),
            ICS.replace("UID:", "X-UID:"),
            ICS.replace("SEQUENCE:3", "SEQUENCE:-1"),
            ICS.replace("SEQUENCE:3", "SEQUENCE:2147483648"),
            ICS.replace("SEQUENCE:3", "broken"),
            ICS.replace("SUMMARY:", "SUMMARY:\r"),
        ] {
            assert!(matches!(invite(&bad), Err(AppError::BadRequest(_))));
        }
    }

    #[test]
    fn reply_round_trip() {
        for status in ["accepted", "DECLINED", "tentative"] {
            let mut q = request();
            q.partstat = status.into();
            let wire = build_reply(q, STAMP).unwrap();
            assert!(wire.contains("PRODID:-//guvercin//Calendar//EN\r\n"));
            assert!(wire.contains("DTSTAMP:20270101T010203Z\r\n"));
            assert!(wire.ends_with("END:VEVENT\r\nEND:VCALENDAR\r\n"));
            assert!(!wire.replace("\r\n", "").contains(['\r', '\n']));
            let e = invite(&wire).unwrap();
            assert_eq!(e.method.unwrap(), "REPLY");
            assert_eq!(e.uid, "a,b@example.org");
            assert_eq!(e.sequence, 3);
            assert_eq!(e.organizer.unwrap().email, "boss@example.org");
            assert_eq!(e.attendees.len(), 1);
            assert_eq!(e.attendees[0].email, "a@example.org");
            assert_eq!(
                e.attendees[0].partstat.as_ref().unwrap(),
                &status.to_ascii_uppercase()
            );
            assert!(e.rrule.is_none());
        }
    }

    #[test]
    fn instance_reply_and_comment_escaping() {
        let mut q = request();
        q.ics = ICS.replace(
            "RRULE:FREQ=WEEKLY;COUNT=4",
            "RECURRENCE-ID:20270108T060000Z",
        );
        q.comment = Some("yes, thanks;\r\nATTENDEE:fake".into());
        let wire = build_reply(q, STAMP).unwrap();
        assert!(wire.contains("RECURRENCE-ID:20270108T060000Z\r\n"));
        assert!(wire.contains("COMMENT:yes\\, thanks\\;\\nATTENDEE:fake\r\n"));
        assert_eq!(invite(&wire).unwrap().attendees.len(), 1);
    }

    #[test]
    fn folds_by_bytes_including_continuation_space() {
        for line in [
            "a".repeat(75),
            "a".repeat(224),
            format!("{}{}", "a".repeat(74), "🙂ş".repeat(90)),
        ] {
            let mut wire = String::new();
            fold(&mut wire, &line);
            assert!(wire.lines().all(|s| s.len() <= 75));
            assert_eq!(wire.lines().count() > 1, line.len() > 75);
            assert_eq!(unfold(&wire).unwrap(), vec![line]);
        }
    }

    #[test]
    fn rejects_bad_reply_fields() {
        for address in ["", "bad", "a@b@c", "a@b\r\nUID:x", "a@b?subject=x"] {
            let mut q = request();
            q.attendee_email = address.into();
            assert!(build_reply(q, STAMP).is_err());
        }
        let mut q = request();
        q.partstat = "ACCEPTED;ROLE=CHAIR".into();
        assert!(build_reply(q, STAMP).is_err());
        let mut q = request();
        q.ics = ICS.replace("ORGANIZER", "X-ORGANIZER");
        assert!(build_reply(q, STAMP).is_err());
    }

    #[tokio::test]
    async fn json_handlers_interoperate() {
        let q = serde_json::from_value(
            json!({"ics": ICS, "attendeeEmail": "a@example.org", "partstat": "ACCEPTED"}),
        )
        .unwrap();
        let Json(result) = reply(Ok(Json(q))).await.unwrap();
        let Json(parsed) = parse(Ok(Json(ParseRequest {
            ics: result["ics"].as_str().unwrap().into(),
        })))
        .await
        .unwrap();
        assert_eq!(parsed["method"], "REPLY");
        assert_eq!(parsed["attendees"][0]["partstat"], "ACCEPTED");
    }
}
