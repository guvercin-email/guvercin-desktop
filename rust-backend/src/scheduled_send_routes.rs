//! Local projections of the compose queue, matching scheduledSendManager.js.
//! Offsets are fixed minutes east of UTC. Neither endpoint dispatches mail.

use std::{collections::HashSet, sync::Arc};

use axum::{routing::post, Json, Router};
use chrono::{DateTime, SecondsFormat, Utc};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::mail_routes::MailAppState;

const MINUTE: i64 = 60_000;
const HOUR: i64 = 60 * MINUTE;
const DAY: i64 = 24 * HOUR;

pub fn routes() -> Router<Arc<MailAppState>> {
    Router::new()
        .route("/api/compose/schedule/validate", post(validate))
        .route("/api/compose/schedule/group", post(group))
}

fn now_ms() -> Value {
    Utc::now().timestamp_millis().into()
}

fn timestamp(value: &Value) -> Option<i64> {
    let ms = match value {
        Value::String(s) => {
            let s = s.trim();
            s.parse().ok().or_else(|| {
                DateTime::parse_from_rfc3339(s)
                    .ok()
                    .map(|dt| dt.timestamp_millis())
            })?
        }
        _ => value.as_i64()?,
    };
    // Bound arithmetic to representable calendar dates.
    DateTime::<Utc>::from_timestamp_millis(ms).map(|_| ms)
}

fn offset(minutes: Option<i64>) -> Option<i64> {
    minutes.filter(|m| (-720..=840).contains(m))
}

fn midnight(now: i64, minutes: i64) -> i64 {
    now - (now + minutes * MINUTE).rem_euclid(DAY)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ValidationRequest {
    #[serde(default = "now_ms")]
    now_ms: Value,
    #[serde(default, alias = "scheduledAtMs", alias = "scheduledAt")]
    target_ms: Value,
    user_tz_offset_min: Option<i64>,
    recipient_tz_offset_min: Option<i64>,
    min_lead_ms: Option<i64>,
    max_horizon_days: Option<i64>,
}

async fn validate(Json(request): Json<ValidationRequest>) -> Json<Value> {
    Json(validation(request))
}

fn validation(request: ValidationRequest) -> Value {
    let now = timestamp(&request.now_ms);
    let target = now.and_then(|_| timestamp(&request.target_ms));
    let lead = now.zip(target).map(|(n, t)| t - n);
    let min = request.min_lead_ms.filter(|&m| m >= 0).unwrap_or(MINUTE);
    let days = request.max_horizon_days.filter(|&d| d > 0).unwrap_or(365);
    let max = days.saturating_mul(DAY);
    let reason = match lead {
        None if now.is_none() => Some("INVALID_NOW"),
        None => Some("INVALID_TIMESTAMP"),
        Some(ms) if ms <= 0 => Some("IN_PAST"),
        Some(ms) if ms < min => Some("TOO_SOON"),
        Some(ms) if ms > max => Some("TOO_FAR"),
        _ => None,
    };
    let presets = now
        .map(|n| {
            presets(
                n,
                offset(request.user_tz_offset_min).unwrap_or(0),
                offset(request.recipient_tz_offset_min),
                min,
                max,
            )
        })
        .unwrap_or_default();
    json!({"valid":reason.is_none(), "reason":reason, "targetMs":target, "leadMs":lead,
        "minLeadMs":min, "maxHorizonDays":days, "presets":presets})
}

fn presets(now: i64, user: i64, recipient: Option<i64>, min: i64, max: i64) -> Vec<Value> {
    let mut result = Vec::new();
    let mut add = |id: &str, label: &str, target: i64, zone: i64| {
        if !(min.max(1)..=max).contains(&(target - now)) {
            return;
        }
        if let Some(date) = DateTime::<Utc>::from_timestamp_millis(target) {
            result.push(json!({"id":id,"label":label,"targetMs":target,
                "iso":date.to_rfc3339_opts(SecondsFormat::Millis,true),
                "tzOffsetMin":zone,"isRecipientTz":zone!=user}));
        }
    };
    let today = midnight(now, user);
    // Epoch day zero was Thursday, three days after Monday.
    let until_monday = 7 - ((now + user * MINUTE).div_euclid(DAY) + 3).rem_euclid(7);
    add("in_1_hour", "In 1 hour", now + HOUR, user);
    add("later_today", "Later today 17:00", today + 17 * HOUR, user);
    add(
        "tomorrow_morning",
        "Tomorrow morning 09:00",
        today + DAY + 9 * HOUR,
        user,
    );
    add(
        "monday_morning",
        "Monday morning 09:00",
        today + until_monday * DAY + 9 * HOUR,
        user,
    );
    if let Some(zone) = recipient.filter(|&z| z != user) {
        let earliest = now.saturating_add(min.max(1));
        if DateTime::<Utc>::from_timestamp_millis(earliest).is_some() {
            let morning = midnight(earliest, zone) + 9 * HOUR;
            add(
                "recipient_morning",
                "Recipient morning 09:00",
                if morning < earliest {
                    morning + DAY
                } else {
                    morning
                },
                zone,
            );
        }
    }
    result
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GroupRequest {
    #[serde(default = "now_ms")]
    now_ms: Value,
    user_tz_offset_min: Option<i64>,
    is_online: Option<bool>,
    #[serde(alias = "messages")]
    items: Vec<Value>,
}

async fn group(Json(request): Json<GroupRequest>) -> Json<Value> {
    Json(group_queue(request))
}

fn group_queue(request: GroupRequest) -> Value {
    let now = timestamp(&request.now_ms).unwrap_or(0);
    let tomorrow = midnight(now, offset(request.user_tz_offset_min).unwrap_or(0)) + DAY;
    let online = request.is_online.unwrap_or(true);
    let mut groups = json!({"due_now":[],"upcoming_today":[],"upcoming_week":[],"later":[]});
    let mut overdue = Vec::new();
    let mut offline = Vec::new();
    let mut affected = Vec::new();
    let mut seen = HashSet::new();
    let mut active = 0usize;
    let mut rows = Vec::new();
    for item in request.items.into_iter().filter(Value::is_object) {
        let status = item["status"]
            .as_str()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if matches!(status.as_str(), "sent" | "done" | "cancelled") {
            continue;
        }
        let time = [
            "scheduledAt",
            "scheduledAtMs",
            "scheduled_at",
            "scheduled_send_at",
        ]
        .iter()
        .find_map(|&key| item.get(key).filter(|v| !v.is_null()))
        .and_then(timestamp);
        let due = time.is_some_and(|t| t <= now)
            || matches!(
                status.as_str(),
                "due_now" | "due" | "pending_retry" | "failed"
            );
        let bucket = match time {
            _ if due || matches!(status.as_str(), "offline_pending" | "sending") => "due_now",
            Some(t) if t < tomorrow => "upcoming_today",
            Some(t) if t <= now + 7 * DAY => "upcoming_week",
            _ => "later",
        };
        let id = &item["id"];
        // Paused rows remain visible but cannot trigger a dispatch warning.
        if status != "paused" && item["paused"] != true {
            active += 1;
            let flagged =
                !online || item["scheduledWhileOffline"] == true || status == "offline_pending";
            if due {
                overdue.push(id.clone());
            }
            if flagged {
                offline.push(id.clone());
            }
            if (due || flagged) && seen.insert(id.to_string()) {
                affected.push(id.clone());
            }
        }
        let key = id
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| id.to_string());
        rows.push((time.unwrap_or(i64::MAX), key, bucket, item));
    }
    rows.sort_by(|a, b| (a.0, &a.1).cmp(&(b.0, &b.1)));
    for (_, _, bucket, item) in rows {
        groups[bucket].as_array_mut().unwrap().push(item);
    }
    let reason = match (online, !overdue.is_empty(), !offline.is_empty()) {
        (false, true, _) => Some("offline_with_overdue"),
        (false, _, true) => Some("offline_with_queue"),
        (true, true, _) => Some("overdue_pending"),
        (true, _, true) => Some("scheduled_while_offline"),
        _ => None,
    };
    json!({"groups":groups,"risk":{"hasRisk":reason.is_some(),"reason":reason,"isOnline":online,
        "overdueIds":overdue,"offlineAtRiskIds":offline,"affectedIds":affected,
        "overdueCount":overdue.len(),"offlineAtRiskCount":offline.len(),
        "totalActiveCount":active,"requiresAppOpenNotice":active>0}})
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(input: Value) -> Value {
        validation(serde_json::from_value(input).unwrap())
    }

    fn queue(input: Value) -> Value {
        group_queue(serde_json::from_value(input).unwrap())
    }

    #[test]
    fn inclusive_limits_and_reason_codes() {
        for (target, reason) in [
            (-1, Some("IN_PAST")),
            (0, Some("IN_PAST")),
            (MINUTE - 1, Some("TOO_SOON")),
            (MINUTE, None),
            (365 * DAY, None),
            (365 * DAY + 1, Some("TOO_FAR")),
        ] {
            let v = check(json!({"nowMs":0,"targetMs":target}));
            assert_eq!(v["reason"], json!(reason));
            assert_eq!(v["valid"], reason.is_none());
            assert_eq!(v["leadMs"], target);
        }
    }

    #[test]
    fn malformed_and_out_of_range_dates() {
        for value in [json!(null), json!("bad"), json!(i64::MAX), json!(i64::MIN)] {
            let v = check(json!({"nowMs":value}));
            assert_eq!(v["reason"], "INVALID_NOW");
            assert_eq!(v["presets"], json!([]));
            let v = check(json!({"nowMs":0,"targetMs":value}));
            assert_eq!(v["reason"], "INVALID_TIMESTAMP");
            assert!(v["leadMs"].is_null());
        }
    }

    #[test]
    fn custom_limits_also_constrain_presets() {
        let v = check(json!({"nowMs":0,"targetMs":HOUR,"minLeadMs":2*HOUR,"maxHorizonDays":1}));
        assert_eq!(v["reason"], "TOO_SOON");
        assert_eq!(v["presets"].as_array().unwrap().len(), 1);
        assert_eq!(v["presets"][0]["id"], "later_today");
        assert_eq!(
            check(json!({"nowMs":0,"targetMs":DAY+1,"maxHorizonDays":1}))["reason"],
            "TOO_FAR"
        );
        assert!(
            check(
                json!({"nowMs":"0","targetMs":"1970-01-01T00:01:00Z","minLeadMs":-1,"maxHorizonDays":0})
            )["valid"]
                == true
        );
    }

    #[test]
    fn local_monday_and_recipient_rollover() {
        // Sunday 23:00 UTC is Monday in UTC+05:30.
        let v = check(
            json!({"nowMs":"2025-01-05T23:00:00Z","userTzOffsetMin":330,"recipientTzOffsetMin":-300}),
        );
        let p = &v["presets"];
        assert_eq!(p[0]["iso"], "2025-01-06T00:00:00.000Z");
        assert_eq!(p[1]["iso"], "2025-01-06T11:30:00.000Z");
        assert_eq!(p[2]["iso"], "2025-01-07T03:30:00.000Z");
        assert_eq!(p[3]["iso"], "2025-01-13T03:30:00.000Z");
        assert_eq!(p[4]["id"], "recipient_morning");
        assert_eq!(p[4]["iso"], "2025-01-06T14:00:00.000Z");
        assert_eq!(p[4]["isRecipientTz"], true);
    }

    #[test]
    fn preset_cutoffs_and_offset_fallbacks() {
        for delta in [0, 1] {
            let v = check(json!({"nowMs":17*HOUR-MINUTE+delta,"recipientTzOffsetMin":-480}));
            let p = v["presets"].as_array().unwrap();
            assert_eq!(p.iter().any(|row| row["id"] == "later_today"), delta == 0);
            assert_eq!(p.last().unwrap()["targetMs"], 17 * HOUR + delta * DAY);
        }
        for zone in [0, -721, 841] {
            let v = check(json!({"nowMs":0,"userTzOffsetMin":999,"recipientTzOffsetMin":zone}));
            assert_eq!(v["presets"].as_array().unwrap().len(), 4);
        }
    }

    #[test]
    fn sorted_local_buckets_keep_payloads_and_unknown_times_last() {
        let v = queue(json!({"nowMs":0,"userTzOffsetMin":180,"items":[
            {"id":"unknown"},{"id":"week","scheduledAt":7*DAY},
            {"id":"b","scheduledAtMs":2},{"id":"due","scheduled_at":0},
            {"id":"later","scheduledAt":7*DAY+1},
            {"id":"a","scheduled_send_at":"2"},{"id":"first","scheduledAt":1,"subject":"keep"},
            {"id":"midnight","scheduledAt":21*HOUR}
        ]}));
        let g = &v["groups"];
        for (name, expected) in [
            ("due_now", vec!["due"]),
            ("upcoming_today", vec!["first", "a", "b"]),
            ("upcoming_week", vec!["midnight", "week"]),
            ("later", vec!["later", "unknown"]),
        ] {
            let ids: Vec<_> = g[name]
                .as_array()
                .unwrap()
                .iter()
                .map(|row| row["id"].as_str().unwrap())
                .collect();
            assert_eq!(ids, expected);
        }
        assert_eq!(g["upcoming_today"][0]["subject"], "keep");
        assert_eq!(v["risk"]["reason"], "overdue_pending");
    }

    #[test]
    fn offline_risk_excludes_paused_and_terminal_rows() {
        let v = queue(json!({"nowMs":0,"isOnline":false,"items":[
            {"id":1,"status":" Pending_Retry ","scheduledAt":DAY},
            {"id":2,"scheduledAt":DAY},{"id":3,"paused":true,"scheduledAt":0},
            {"id":4,"status":"paused"},{"status":"sent"},{"status":"done"},{"status":"cancelled"}
        ]}));
        assert_eq!(v["groups"]["due_now"].as_array().unwrap().len(), 2);
        assert_eq!(v["groups"]["later"].as_array().unwrap().len(), 1);
        let r = &v["risk"];
        assert_eq!(r["reason"], "offline_with_overdue");
        assert_eq!(r["overdueIds"], json!([1]));
        assert_eq!(r["offlineAtRiskIds"], json!([1, 2]));
        assert_eq!(r["affectedIds"], json!([1, 2]));
        assert_eq!(r["totalActiveCount"], 2);
    }

    #[test]
    fn dispatch_status_is_distinct_from_overdue() {
        let v = queue(
            json!({"nowMs":0,"items":[{"id":"a","status":"offline_pending"},
            {"id":"b","status":"sending"},{"id":"c","scheduledWhileOffline":true}]}),
        );
        assert_eq!(v["groups"]["due_now"].as_array().unwrap().len(), 2);
        assert_eq!(v["risk"]["overdueCount"], 0);
        assert_eq!(v["risk"]["offlineAtRiskIds"], json!(["a", "c"]));
        assert_eq!(v["risk"]["reason"], "scheduled_while_offline");
        for online in [true, false] {
            let v = queue(json!({"nowMs":0,"isOnline":online,"items":[{"id":1,"scheduledAt":1}]}));
            assert_eq!(v["risk"]["hasRisk"], !online);
            assert_eq!(v["risk"]["requiresAppOpenNotice"], true);
            if !online {
                assert_eq!(v["risk"]["reason"], "offline_with_queue");
            }
        }
        let empty = queue(json!({"items":[],"isOnline":false}));
        assert_eq!(empty["risk"]["requiresAppOpenNotice"], false);
        assert_eq!(empty["risk"]["hasRisk"], false);
    }
}
