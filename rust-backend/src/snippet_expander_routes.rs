//! Local plain-text compose snippets. Cursor positions use UTF-16 code units
//! to agree with the editor even when the draft contains emoji.

use std::{
    collections::HashSet,
    sync::{Arc, LazyLock},
};

use axum::{
    extract::DefaultBodyLimit,
    http::{header::CACHE_CONTROL, HeaderValue, StatusCode},
    middleware::map_response,
    response::Response,
    routing::post,
    Json, Router,
};
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::mail_routes::MailAppState;

const REQUEST_LIMIT: usize = 256 * 1024;
const MAX_SHORTCUT: usize = 32;
const MAX_OUTPUT: usize = 256 * 1024;

pub fn routes() -> Router<Arc<MailAppState>> {
    snippet_routes().with_state(())
}

fn snippet_routes() -> Router {
    Router::new()
        .route("/api/snippets/expand", post(expand))
        .route("/api/snippets/match", post(match_shortcuts))
        .layer(DefaultBodyLimit::max(REQUEST_LIMIT))
        .layer(map_response(|mut response: Response| async move {
            response
                .headers_mut()
                .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
            response
        }))
}

type Invalid = (StatusCode, Json<serde_json::Value>);

fn invalid(reason: &'static str) -> Invalid {
    (
        StatusCode::BAD_REQUEST,
        Json(serde_json::json!({"error": reason})),
    )
}

fn shortcut_char(byte: u8) -> bool {
    byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'-' | b'_')
}

fn validate_shortcut(value: &str) -> Result<(), Invalid> {
    if !(2..=MAX_SHORTCUT).contains(&value.len()) || !value.bytes().all(shortcut_char) {
        return Err(invalid("invalid_shortcut"));
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MatchRequest {
    text: String,
    cursor_pos: usize,
    #[serde(default)]
    shortcuts: Vec<String>,
}

#[derive(Debug, Serialize)]
struct Trigger<'a> {
    start: usize,
    end: usize,
    raw: &'a str,
    query: String,
}

fn detect_trigger(text: &str, end: usize) -> Option<Trigger<'_>> {
    let mut remaining = end;
    let mut bytes = 0;
    for ch in text.chars() {
        if remaining == 0 {
            break;
        }
        remaining = remaining.checked_sub(ch.len_utf16())?;
        bytes += ch.len_utf8();
    }
    if remaining != 0 {
        return None;
    }
    let raw = text[..bytes].rsplit(char::is_whitespace).next()?;
    let query = raw.strip_prefix('/')?;
    if query.len() > MAX_SHORTCUT || !query.bytes().all(|b| shortcut_char(b.to_ascii_lowercase())) {
        return None;
    }
    // The validated token is ASCII, so its byte and UTF-16 lengths agree.
    Some(Trigger {
        start: end - raw.len(),
        end,
        raw,
        query: query.to_ascii_lowercase(),
    })
}

async fn match_shortcuts(
    Json(req): Json<MatchRequest>,
) -> Result<Json<serde_json::Value>, Invalid> {
    if req.shortcuts.len() > 500 {
        return Err(invalid("too_many_shortcuts"));
    }
    let mut seen = HashSet::new();
    for shortcut in &req.shortcuts {
        validate_shortcut(shortcut)?;
        if !seen.insert(shortcut) {
            return Err(invalid("duplicate_shortcut"));
        }
    }
    let trigger = detect_trigger(&req.text, req.cursor_pos);
    let mut matches: Vec<&String> = Vec::new();
    if let Some(active) = &trigger {
        matches.extend(
            req.shortcuts
                .iter()
                .filter(|s| s.starts_with(active.query.as_str())),
        );
        matches.sort_unstable();
    }
    Ok(Json(
        serde_json::json!({"trigger": trigger, "matches": matches}),
    ))
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Context {
    recipient_first_name: String,
    sender_name: String,
    today: Option<String>,
}

#[derive(Deserialize)]
struct ExpandRequest {
    body: String,
    shortcut: Option<String>,
    #[serde(default)]
    context: Context,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Expansion {
    text: String,
    cursor_offset: usize,
}

fn inline(value: &str) -> String {
    static BREAKS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\r\n\t]+").unwrap());
    BREAKS
        .replace_all(value, " ")
        .chars()
        .filter(|c| !c.is_ascii_control())
        .collect::<String>()
        .trim()
        .to_owned()
}

async fn expand(Json(req): Json<ExpandRequest>) -> Result<Json<Expansion>, Invalid> {
    if let Some(shortcut) = &req.shortcut {
        validate_shortcut(shortcut)?;
    }
    expand_body(&req.body, req.context).map(Json)
}

fn expand_body(body: &str, context: Context) -> Result<Expansion, Invalid> {
    static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\{\{[ \t]*(recipientFirstName|senderName|today|cursor)[ \t]*\}\}").unwrap()
    });
    if body.encode_utf16().count() > 16_000 {
        return Err(invalid("body_too_long"));
    }
    let recipient = inline(&context.recipient_first_name);
    let sender = inline(&context.sender_name);
    let today = context
        .today
        .map(|s| inline(&s))
        .unwrap_or_else(|| chrono::Local::now().date_naive().to_string());
    let mut text = String::with_capacity(body.len());
    let mut cursor = None;
    let mut last = 0;
    // Only scan the template. Values that resemble tokens remain literal.
    for captures in TOKEN.captures_iter(body) {
        let token = captures.get(0).unwrap();
        text.push_str(&body[last..token.start()]);
        last = token.end();
        let value = match &captures[1] {
            "recipientFirstName" => &recipient,
            "senderName" => &sender,
            "today" => &today,
            "cursor" => {
                cursor.get_or_insert_with(|| text.encode_utf16().count());
                continue;
            }
            _ => unreachable!(),
        };
        if text.len() + value.len() > MAX_OUTPUT {
            return Err(invalid("expansion_too_long"));
        }
        text.push_str(value);
    }
    text.push_str(&body[last..]);
    if text.len() > MAX_OUTPUT {
        return Err(invalid("expansion_too_long"));
    }
    let cursor_offset = cursor.unwrap_or_else(|| text.encode_utf16().count());
    Ok(Expansion {
        text,
        cursor_offset,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::{to_bytes, Body},
        http::Request,
    };
    use serde_json::{json, Value};
    use tower::ServiceExt;

    #[test]
    fn accepts_partial_queries_and_preserves_editor_offsets() {
        let slash = detect_trigger("/", 1).unwrap();
        assert_eq!((slash.start, slash.query.as_str()), (0, ""));
        let t = detect_trigger("🙂\n/Hi_2-X more", 10).unwrap();
        assert_eq!(
            (t.start, t.end, t.raw, t.query.as_str()),
            (3, 10, "/Hi_2-X", "hi_2-x")
        );
        assert!(detect_trigger(&format!("/{}", "a".repeat(32)), 33).is_some());
    }

    #[test]
    fn rejects_unsafe_tokens_and_invalid_positions() {
        for text in [
            "",
            "plain",
            "https://example.org/foo",
            "foo/bar",
            "//comment",
            "/etc/hosts",
            "/a.b",
            "/é",
            "/a ",
            "(/hi",
            "/a@b",
            "/a\0",
        ] {
            assert!(
                detect_trigger(text, text.encode_utf16().count()).is_none(),
                "{text:?}"
            );
        }
        assert!(detect_trigger(&format!("/{}", "a".repeat(33)), 34).is_none());
        for end in [0, 1, usize::MAX] {
            assert!(detect_trigger("🙂 /hi", end).is_none());
        }
    }

    #[test]
    fn stored_shortcuts_are_stricter_than_queries() {
        for s in ["", "a", "AB", "/hi", "hi ", "a.b", "a/b", "şş"] {
            assert!(validate_shortcut(s).is_err());
        }
        assert!(validate_shortcut(&"a".repeat(33)).is_err());
        for s in ["ab", "0_-9", &"a".repeat(32)] {
            validate_shortcut(s).unwrap();
        }
    }

    #[test]
    fn context_is_inline_literal_and_first_cursor_wins() {
        let ctx = Context {
            recipient_first_name: " Ada\r\n\tL.\0 ".into(),
            sender_name: "{{cursor}} $& {{today}}".into(),
            today: Some("2026-04-01".into()),
        };
        let result = expand_body("🙂 {{ recipientFirstName }}{{cursor}}\n{{senderName}} {{today}}{{ cursor }} {{unknown}}",ctx).unwrap();
        assert_eq!(result.cursor_offset, 9);
        assert_eq!(
            result.text,
            "🙂 Ada L.\n{{cursor}} $& {{today}} 2026-04-01 {{unknown}}"
        );
    }

    #[test]
    fn missing_names_are_empty_and_cursor_defaults_to_end() {
        let result = expand_body(
            "{{senderName}}🙂{{recipientFirstName}}{{today}}",
            Context::default(),
        )
        .unwrap();
        assert_eq!(result.cursor_offset, 12);
        assert!(chrono::NaiveDate::parse_from_str(
            result.text.strip_prefix('🙂').unwrap(),
            "%Y-%m-%d"
        )
        .is_ok());
        assert_eq!(
            expand_body("{{cursor}}abc", Context::default())
                .unwrap()
                .cursor_offset,
            0
        );
    }

    #[test]
    fn bounds_template_and_repeated_substitutions() {
        assert!(expand_body(&"🙂".repeat(8001), Context::default()).is_err());
        assert!(expand_body(&"a".repeat(16000), Context::default()).is_ok());
        let ctx = Context {
            sender_name: "a".repeat(1024),
            ..Default::default()
        };
        assert!(expand_body(&"{{senderName}}".repeat(257), ctx).is_err());
    }

    async fn post_json(path: &str, payload: Value, status: StatusCode) -> Value {
        let request = Request::post(format!("/api/snippets/{path}"))
            .header("content-type", "application/json")
            .body(Body::from(payload.to_string()))
            .unwrap();
        let response = snippet_routes().oneshot(request).await.unwrap();
        assert_eq!(response.status(), status);
        assert_eq!(response.headers()[CACHE_CONTROL], "no-store");
        if status == StatusCode::PAYLOAD_TOO_LARGE {
            return Value::Null;
        }
        serde_json::from_slice(&to_bytes(response.into_body(), REQUEST_LIMIT).await.unwrap())
            .unwrap()
    }

    #[tokio::test]
    async fn endpoints_return_editor_json() {
        let result = post_json(
            "match",
            json!({"text":"/Hi","cursorPos":3,"shortcuts":["hill","bye","hi"]}),
            StatusCode::OK,
        )
        .await;
        assert_eq!(
            result,
            json!({"trigger":{"start":0,"end":3,"raw":"/Hi","query":"hi"},"matches":["hi","hill"]})
        );
        assert_eq!(
            post_json(
                "match",
                json!({"text":"a/b","cursorPos":3,"shortcuts":["bye"]}),
                StatusCode::OK
            )
            .await,
            json!({"trigger":null,"matches":[]})
        );
        let result = post_json(
            "expand",
            json!({"body":"Hi {{recipientFirstName}}","context":{"recipientFirstName":"Ada"}}),
            StatusCode::OK,
        )
        .await;
        assert_eq!(result, json!({"text":"Hi Ada","cursorOffset":6}));
    }

    #[tokio::test]
    async fn rejects_duplicates_bad_shortcuts_and_large_requests_without_caching() {
        post_json(
            "match",
            json!({"text":"/","cursorPos":1,"shortcuts":["hi","hi"]}),
            StatusCode::BAD_REQUEST,
        )
        .await;
        post_json(
            "expand",
            json!({"body":"hello","shortcut":"BAD"}),
            StatusCode::BAD_REQUEST,
        )
        .await;
        for path in ["expand", "match"] {
            post_json(
                path,
                json!({"body":"x".repeat(REQUEST_LIMIT)}),
                StatusCode::PAYLOAD_TOO_LARGE,
            )
            .await;
        }
    }
}
