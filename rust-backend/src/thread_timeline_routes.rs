//! Local reader metrics. All indexes refer to the input array, including
//! current_index and next_unread_index. Message bodies stay out of the response.

use std::{collections::BTreeMap, sync::Arc};

use axum::{
    extract::DefaultBodyLimit, http::header::CACHE_CONTROL, response::IntoResponse, routing::post,
    Json, Router,
};
use serde::{Deserialize, Serialize};

use crate::mail_routes::MailAppState;

const PATH: &str = "/api/mail/thread/timeline";
const BODY_LIMIT: usize = 2 * 1024 * 1024;
const DAY_MS: i64 = 86_400_000;

pub fn routes() -> Router<Arc<MailAppState>> {
    timeline_router()
}

fn timeline_router<S: Clone + Send + Sync + 'static>() -> Router<S> {
    Router::new().route(
        PATH,
        post(timeline).layer(DefaultBodyLimit::max(BODY_LIMIT)),
    )
}

async fn timeline(Json(request): Json<TimelineRequest>) -> impl IntoResponse {
    ([(CACHE_CONTROL, "no-store")], Json(summarize(request)))
}

#[derive(Deserialize)]
struct TimelineRequest {
    messages: Vec<Message>,
    current_index: Option<usize>,
}

#[derive(Deserialize)]
struct Message {
    date_ms: i64,
    from: Sender,
    is_unread: bool,
    #[serde(default)]
    body: String,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Sender {
    Address(String),
    Participant { address: String },
}

#[derive(Serialize)]
struct Timeline {
    messages: Vec<Entry>,
    participants: Vec<Participant>,
    next_unread_index: Option<usize>,
}

#[derive(Serialize)]
struct Entry {
    index: usize,
    date_ms: i64,
    divider: Option<Divider>,
    quoted_text_ratio: f64,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Divider {
    Day,
    Week,
}

#[derive(Serialize)]
struct Participant {
    address: String,
    count: usize,
    share: f64,
}

// Fraction of nonblank plain-text lines prefixed by one or more quote markers.
fn quoted_text_ratio(body: &str) -> f64 {
    let mut total = 0_u32;
    let mut quoted = 0_u32;
    for line in body.lines().map(str::trim_start).filter(|s| !s.is_empty()) {
        total += 1;
        if line.starts_with('>') {
            quoted += 1;
        }
    }
    f64::from(quoted) / f64::from(total.max(1))
}

fn summarize(request: TimelineRequest) -> Timeline {
    let mut ordered: Vec<_> = request.messages.into_iter().enumerate().collect();
    ordered.sort_by_key(|(_, message)| message.date_ms);

    let mut counts = BTreeMap::<String, usize>::new();
    let mut messages = Vec::with_capacity(ordered.len());
    let mut previous = None;
    let mut next_unread_index = None;
    let mut searching = request.current_index.is_none();

    for (index, message) in ordered {
        if searching && message.is_unread && next_unread_index.is_none() {
            next_unread_index = Some(index);
        }
        // Start strictly after the current message, without wrapping.
        if request.current_index == Some(index) {
            searching = true;
        }

        let address = match message.from {
            Sender::Address(address) | Sender::Participant { address } => address,
        };
        *counts.entry(address.trim().to_lowercase()).or_default() += 1;

        let date_ms = message.date_ms;
        let divider = previous.and_then(|last| match date_ms.saturating_sub(last) {
            gap if gap > 7 * DAY_MS => Some(Divider::Week),
            gap if gap > DAY_MS => Some(Divider::Day),
            _ => None,
        });
        previous = Some(date_ms);
        messages.push(Entry {
            index,
            date_ms,
            divider,
            quoted_text_ratio: quoted_text_ratio(&message.body),
        });
    }

    let participants = counts
        .into_iter()
        .map(|(address, count)| Participant {
            address,
            count,
            share: count as f64 / messages.len() as f64,
        })
        .collect();
    Timeline {
        messages,
        participants,
        next_unread_index,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::{to_bytes, Body},
        http::{Request, StatusCode},
    };
    use serde_json::{json, Value};
    use tower::ServiceExt;

    fn sample(dates: &[i64], current_index: Option<usize>) -> Timeline {
        summarize(TimelineRequest {
            messages: dates
                .iter()
                .map(|&date_ms| Message {
                    date_ms,
                    from: Sender::Address("a@example.org".into()),
                    is_unread: true,
                    body: String::new(),
                })
                .collect(),
            current_index,
        })
    }

    #[test]
    fn empty_thread_has_no_metrics_or_target() {
        let result = sample(&[], None);
        assert!(result.messages.is_empty());
        assert!(result.participants.is_empty());
        assert_eq!(result.next_unread_index, None);
    }

    #[test]
    fn stable_order_and_forward_only_unread_navigation() {
        let dates = [30, 10, 10];
        let result = sample(&dates, None);
        assert_eq!(
            result.messages.iter().map(|m| m.index).collect::<Vec<_>>(),
            [1, 2, 0]
        );
        assert_eq!(result.next_unread_index, Some(1));
        assert_eq!(sample(&dates, Some(1)).next_unread_index, Some(2));
        assert_eq!(sample(&dates, Some(2)).next_unread_index, Some(0));
        assert_eq!(sample(&dates, Some(0)).next_unread_index, None);
        assert_eq!(sample(&dates, Some(3)).next_unread_index, None);
    }

    #[test]
    fn dividers_use_strict_adjacent_gaps_and_week_takes_priority() {
        use Divider::*;
        let result = sample(
            &[0, DAY_MS, 2 * DAY_MS + 1, 9 * DAY_MS + 1, 16 * DAY_MS + 2],
            None,
        );
        assert_eq!(
            result
                .messages
                .into_iter()
                .map(|m| m.divider)
                .collect::<Vec<_>>(),
            [None, None, Some(Day), Some(Day), Some(Week)]
        );
        assert_eq!(
            sample(&[i64::MAX, i64::MIN], None).messages[1].divider,
            Some(Week)
        );
    }

    #[test]
    fn quote_ratio_ignores_blank_lines_and_inline_markers() {
        assert_eq!(quoted_text_ratio(""), 0.0);
        assert_eq!(quoted_text_ratio(" \r\n\t"), 0.0);
        assert_eq!(
            quoted_text_ratio("a > b\n\n  >> old\r\n> older\nreply"),
            0.5
        );
        assert_eq!(quoted_text_ratio("> hello\n>> world"), 1.0);
    }

    async fn send(body: String) -> axum::response::Response {
        timeline_router::<()>()
            .oneshot(
                Request::post(PATH)
                    .header("content-type", "application/json")
                    .body(Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn post_normalizes_senders_skips_read_messages_and_omits_content() {
        let response = send(json!({"messages":[
            {"date_ms":3,"from":" A@example.org ","is_unread":true},
            {"date_ms":1,"from":{"address":"a@example.org"},"is_unread":true,"body":"private\n> old"},
            {"date_ms":2,"from":"b@example.org","is_unread":false}
        ], "current_index":1}).to_string()).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[CACHE_CONTROL], "no-store");
        let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
        let result: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(result["next_unread_index"], 0);
        assert_eq!(
            result["messages"][0],
            json!({"index":1,"date_ms":1,"divider":null,"quoted_text_ratio":0.5})
        );
        assert_eq!(
            result["participants"],
            json!([
                {"address":"a@example.org","count":2,"share":2.0/3.0},
                {"address":"b@example.org","count":1,"share":1.0/3.0}
            ])
        );
    }

    #[tokio::test]
    async fn rejects_missing_fields_and_oversized_payloads() {
        assert_eq!(
            send("{}".into()).await.status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
        assert_eq!(
            send(" ".repeat(BODY_LIMIT + 1)).await.status(),
            StatusCode::PAYLOAD_TOO_LARGE
        );
    }
}
