//! Stateless summary of local privacy counters. Each sample describes a batch
//! at a Unix millisecond timestamp. For each category, protected means blocked
//! (tracker/image), stripped (EXIF), or warned (impersonation).
use std::{collections::BTreeMap, sync::Arc};

use axum::{
    extract::{rejection::JsonRejection, DefaultBodyLimit},
    http::{header::CACHE_CONTROL, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};

use crate::mail_routes::MailAppState;

const BODY_LIMIT: usize = 512 * 1024;
const DAY_MS: i64 = 86_400_000;
const TOP_LIMIT: usize = 5;

// Mirror safe_fetch's dedicated pixel hosts. Only these static strings can
// reach the response, even if a caller supplies a recipient-specific hostname.
const TRACKING_PIXEL_HOSTS: &[&str] = &[
    "bl-1.com",
    "ct.sendgrid.net",
    "getnotify.com",
    "google-analytics.com",
    "list-manage.com",
    "mailfoogae.appspot.com",
    "mailstat.us",
    "mailtrack.io",
    "mandrillapp.com",
    "mltrk.io",
    "pstmrk.it",
    "r.superhuman.com",
    "t.sidekickopen01.com",
    "t.yesware.com",
    "track.customer.io",
    "track.hubspot.com",
    "tracking.cirrusinsight.com",
];

pub fn routes() -> Router<Arc<MailAppState>> {
    report_router().with_state(())
}

fn report_router() -> Router {
    Router::new()
        .route("/api/privacy/report/summarize", post(report))
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    samples: Vec<Sample>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Sample {
    timestamp_ms: i64,
    tracker_domain: Option<String>,
    #[serde(default)]
    trackers: Counts,
    #[serde(default)]
    remote_images: Counts,
    #[serde(default)]
    exif: Counts,
    #[serde(default)]
    impersonation: Counts,
}

// The body limit bounds the number of u32 counters well below u64 overflow.
#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct Counts {
    detected: u32,
    protected: u32,
}

#[derive(Default, Serialize)]
struct Totals {
    detected: u64,
    protected: u64,
}

impl Totals {
    fn add(&mut self, counts: &Counts) {
        self.detected += u64::from(counts.detected);
        self.protected += u64::from(counts.protected);
    }
}

#[derive(Serialize)]
struct Report {
    windows: [Window; 3],
}

#[derive(Default, Serialize)]
struct Window {
    days: u8,
    trackers: Totals,
    remote_images: Totals,
    exif: Totals,
    impersonation: Totals,
    top_tracker_domains: Vec<Tracker>,
    protection_score: u8,
}

#[derive(Serialize)]
struct Tracker {
    domain: &'static str,
    count: u64,
}

fn known_domain(input: &str) -> Option<&'static str> {
    let host = input.trim().trim_end_matches('.').to_ascii_lowercase();
    if host.len() > 253
        || host.split('.').any(|label| {
            label.is_empty()
                || label.len() > 63
                || label.starts_with('-')
                || label.ends_with('-')
                || !label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
    {
        return None;
    }
    TRACKING_PIXEL_HOSTS.iter().copied().find(|&domain| {
        host.strip_suffix(domain)
            .is_some_and(|prefix| prefix.is_empty() || prefix.ends_with('.'))
    })
}

fn summarize(request: Request, now: i64) -> Option<Report> {
    let mut windows = [7, 30, 90].map(|days| Window {
        days,
        ..Window::default()
    });
    let mut rankings = [(); 3].map(|_| BTreeMap::new());
    for sample in request.samples {
        if sample.timestamp_ms < 0
            || [
                &sample.trackers,
                &sample.remote_images,
                &sample.exif,
                &sample.impersonation,
            ]
            .iter()
            .any(|c| c.protected > c.detected)
        {
            return None;
        }
        let age = now - sample.timestamp_ms;
        if !(0..90 * DAY_MS).contains(&age) {
            continue;
        }
        let domain = sample.tracker_domain.as_deref().and_then(known_domain);
        for (window, ranking) in windows.iter_mut().zip(&mut rankings) {
            if age >= i64::from(window.days) * DAY_MS {
                continue;
            }
            window.trackers.add(&sample.trackers);
            window.remote_images.add(&sample.remote_images);
            window.exif.add(&sample.exif);
            window.impersonation.add(&sample.impersonation);
            if let Some(domain) = domain.filter(|_| sample.trackers.detected > 0) {
                *ranking.entry(domain).or_insert(0_u64) += u64::from(sample.trackers.detected);
            }
        }
    }
    for (window, ranking) in windows.iter_mut().zip(rankings) {
        let top = &mut window.top_tracker_domains;
        top.extend(
            ranking
                .into_iter()
                .map(|(domain, count)| Tracker { domain, count }),
        );
        top.sort_by_key(|t| (std::cmp::Reverse(t.count), t.domain));
        top.truncate(TOP_LIMIT);

        // Round the share of protected detections, weighting each detection
        // equally. No detections means no missed protections.
        let mut detected = 0;
        let mut protected = 0;
        for total in [
            &window.trackers,
            &window.remote_images,
            &window.exif,
            &window.impersonation,
        ] {
            detected += total.detected;
            protected += total.protected;
        }
        window.protection_score = if detected == 0 {
            100
        } else {
            ((100 * protected + detected / 2) / detected) as u8
        };
    }
    Some(Report { windows })
}

async fn report(body: Result<Json<Request>, JsonRejection>) -> Response {
    // Extractor diagnostics may contain arbitrary input. Return fixed errors.
    let result = match body {
        Ok(Json(request)) => {
            summarize(request, Utc::now().timestamp_millis()).ok_or(StatusCode::BAD_REQUEST)
        }
        Err(error) => Err(error.status()),
    };
    let response = match result {
        Ok(report) => Json(report).into_response(),
        Err(status) => (
            status,
            Json(serde_json::json!({"error":"invalid privacy report request"})),
        )
            .into_response(),
    };
    ([(CACHE_CONTROL, "no-store")], response).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::{to_bytes, Body};
    use serde_json::{json, Value};
    use tower::ServiceExt;

    const NOW: i64 = 100 * DAY_MS;

    fn run(samples: Value) -> Report {
        summarize(
            serde_json::from_value(json!({"samples": samples})).unwrap(),
            NOW,
        )
        .unwrap()
    }

    fn tracker(age: i64, domain: &str, count: u32) -> Value {
        json!({"timestamp_ms": NOW-age, "tracker_domain":domain,
            "trackers":{"detected":count,"protected":0}})
    }

    #[test]
    fn rolling_windows_exclude_lower_boundary_and_future() {
        let samples = [
            -1,
            0,
            7 * DAY_MS - 1,
            7 * DAY_MS,
            30 * DAY_MS - 1,
            30 * DAY_MS,
            90 * DAY_MS - 1,
            90 * DAY_MS,
        ]
        .map(|age| tracker(age, "mailtrack.io", 1));
        for (window, (days, count)) in
            run(json!(samples))
                .windows
                .into_iter()
                .zip([(7, 2), (30, 4), (90, 6)])
        {
            assert_eq!(window.days, days);
            assert_eq!(window.trackers.detected, count);
            assert_eq!(window.top_tracker_domains[0].count, count);
            assert_eq!(window.protection_score, 0);
        }
    }

    #[test]
    fn score_weights_detections_and_rounds() {
        let report = run(json!([{"timestamp_ms":NOW,
            "trackers":{"detected":1,"protected":1},
            "remote_images":{"detected":2,"protected":1},
            "exif":{"detected":1,"protected":0},
            "impersonation":{"detected":2,"protected":2}}]));
        let w = &report.windows[0];
        assert_eq!(w.remote_images.detected, 2);
        assert_eq!(w.exif.protected, 0);
        assert_eq!(w.impersonation.protected, 2);
        assert_eq!(w.protection_score, 67);
        assert!(w.top_tracker_domains.is_empty());
        for w in run(json!([])).windows {
            assert_eq!(w.protection_score, 100);
            assert_eq!(w.trackers.detected, 0);
        }
    }

    #[test]
    fn rankings_are_bounded_stable_and_use_wide_counts() {
        let mut samples: Vec<_> = TRACKING_PIXEL_HOSTS
            .iter()
            .rev()
            .map(|host| tracker(0, host, 1))
            .collect();
        samples.push(tracker(0, " Unique.MAILTRACK.IO. ", u32::MAX));
        let report = run(json!(samples));
        let top = &report.windows[0].top_tracker_domains;
        assert_eq!(top.len(), 5);
        assert_eq!(top[0].domain, "mailtrack.io");
        assert_eq!(top[0].count, 1u64 << 32);
        assert_eq!(top[1].domain, "bl-1.com");
        assert_eq!(top[2].domain, "ct.sendgrid.net");
    }

    #[test]
    fn unknown_hosts_count_without_disclosing_input() {
        let samples = [
            "alice@example.org",
            "alice.mailtrack.io",
            "alicemailtrack.io",
            "https://alice.mailtrack.io",
            "alice.example.org",
            "alice@x.mailtrack.io",
        ]
        .map(|domain| tracker(0, domain, 1));
        let report = run(json!(samples));
        let w = &report.windows[0];
        assert_eq!(w.trackers.detected, 6);
        assert_eq!(w.top_tracker_domains.len(), 1);
        assert_eq!(w.top_tracker_domains[0].count, 1);
        let output = serde_json::to_string(&report).unwrap();
        assert!(!output.contains("alice"));
        assert!(!output.contains("timestamp_ms"));
    }

    async fn check(body: String, expected: StatusCode) {
        let request = axum::http::Request::post("/api/privacy/report/summarize")
            .header("content-type", "application/json")
            .body(Body::from(body))
            .unwrap();
        let response = report_router().oneshot(request).await.unwrap();
        assert_eq!(response.status(), expected);
        assert_eq!(response.headers()[CACHE_CONTROL], "no-store");
        let bytes = to_bytes(response.into_body(), 8192).await.unwrap();
        let value: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(!value.to_string().contains("alice"));
        if expected.is_success() {
            assert_eq!(value["windows"].as_array().unwrap().len(), 3);
        } else {
            assert!(value["error"].is_string());
        }
    }

    #[tokio::test]
    async fn endpoint_limits_input_and_never_echoes_errors() {
        check(json!({"samples":[]}).to_string(), StatusCode::OK).await;
        check(
            json!({"samples":[{"timestamp_ms":NOW,"exif":{"protected":2,"detected":1}}]})
                .to_string(),
            StatusCode::BAD_REQUEST,
        )
        .await;
        check(
            json!({"samples":[],"alice@example.org":1}).to_string(),
            StatusCode::UNPROCESSABLE_ENTITY,
        )
        .await;
        check(" ".repeat(BODY_LIMIT + 1), StatusCode::PAYLOAD_TOO_LARGE).await;
    }
}
