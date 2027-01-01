//! Stateless shortcut profile import and export. POST a bindings list inside
//! {"bindings":[{"keys":"g x","action":"inbox"}]}. Save the returned profile
//! as JSON and POST it unchanged to revalidate it against current defaults.

use std::{collections::HashMap, sync::Arc};

use axum::{
    extract::DefaultBodyLimit,
    http::{header::CACHE_CONTROL, HeaderValue},
    middleware::map_response,
    response::Response,
    routing::post,
    Json, Router,
};
use serde::{Deserialize, Serialize};

use crate::mail_routes::MailAppState;

const BODY_LIMIT: usize = 64 * 1024;
const VERSION: u32 = 1;

pub fn routes() -> Router<Arc<MailAppState>> {
    shortcut_router()
}

fn shortcut_router<S: Clone + Send + Sync + 'static>() -> Router<S> {
    Router::new()
        .route("/api/shortcuts/validate", post(validate))
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        .layer(map_response(no_store))
}

async fn no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Profile {
    #[serde(default = "initial_version")]
    version: u32,
    bindings: Vec<Binding>,
}

fn initial_version() -> u32 {
    1
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Binding {
    keys: Keys,
    action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
enum Keys {
    Sequence(String),
    Pair([String; 2]),
}

impl Keys {
    fn normalized(&self) -> Option<String> {
        let (first, second) = match self {
            Self::Sequence(s) => {
                let mut parts = s.split_whitespace();
                let pair = (parts.next()?, parts.next()?);
                if parts.next().is_some() {
                    return None;
                }
                pair
            }
            Self::Pair([a, b]) => (a.as_str(), b.as_str()),
        };
        Some(format!("{} {}", token(first)?, token(second)?))
    }
}

// Match normalizeChordKey in frontend/src/utils/chordShortcuts.js.
fn token(raw: &str) -> Option<char> {
    let mut chars = raw.chars();
    let key = chars.next()?;
    if chars.next().is_some() || key.is_control() || key.is_whitespace() {
        return None;
    }
    match key {
        'ı' | 'İ' => Some('i'),
        _ => key.to_lowercase().next(),
    }
}

#[derive(Serialize)]
struct Report {
    valid: bool,
    errors: Vec<Issue>,
    profile: Option<Profile>,
}

#[derive(Serialize)]
#[serde(tag = "code", rename_all = "snake_case")]
enum Issue {
    UnsupportedVersion,
    InvalidAction {
        index: usize,
    },
    InvalidKeys {
        index: usize,
    },
    BuiltinCollision {
        index: usize,
        shortcut: &'static str,
    },
    Duplicate {
        index: usize,
        first_index: usize,
    },
}

// Union of DEFAULT_CHORDS and enabled keyboardShortcuts.js defaults.
// A bare shortcut consumes the prefix. A shared two-step prefix is fine.
fn reserved(keys: &str) -> Option<&'static str> {
    const SHORTCUTS: &[&str] = &[
        "g i", "g s", "g d", "g a", "g c", "g k", "g t", "g r", "g v", "g h", "g ,", "c", "r", "a",
        "f", "#", "e", "s", "j", "k", "z",
    ];
    let (prefix, _) = keys.split_once(' ')?;
    SHORTCUTS
        .iter()
        .copied()
        .find(|&s| s == keys || s == prefix)
}

async fn validate(Json(profile): Json<Profile>) -> Json<Report> {
    Json(check(profile))
}

fn check(mut profile: Profile) -> Report {
    let mut errors = Vec::new();
    if profile.version != VERSION {
        return Report {
            valid: false,
            errors: vec![Issue::UnsupportedVersion],
            profile: None,
        };
    }
    let mut seen = HashMap::new();
    for (index, binding) in profile.bindings.iter_mut().enumerate() {
        binding.action = binding.action.trim().to_owned();
        if binding.action.is_empty() || binding.action.chars().any(char::is_control) {
            errors.push(Issue::InvalidAction { index });
        }
        let Some(keys) = binding.keys.normalized() else {
            errors.push(Issue::InvalidKeys { index });
            continue;
        };
        if let Some(shortcut) = reserved(&keys) {
            errors.push(Issue::BuiltinCollision { index, shortcut });
        }
        let first_index = *seen.entry(keys.clone()).or_insert(index);
        if first_index != index {
            errors.push(Issue::Duplicate { index, first_index });
        }
        binding.keys = Keys::Sequence(keys);
    }
    let valid = errors.is_empty();
    Report {
        valid,
        errors,
        profile: valid.then_some(profile),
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

    fn report(input: Value) -> Value {
        serde_json::to_value(check(serde_json::from_value(input).unwrap())).unwrap()
    }

    #[test]
    fn export_is_canonical_and_reimports_losslessly() {
        let result = report(json!({"bindings":[
            {"keys":"  G  x  ","action":" inbox ","label":"Gelen kutusu"},
            {"keys":["X","İ"],"action":"sent"},
            {"keys":"x ,","action":"settings"}
        ]}));
        assert_eq!(
            result,
            json!({"valid":true,"errors":[],"profile":{"version":1,"bindings":[
                {"keys":"g x","action":"inbox","label":"Gelen kutusu"},
                {"keys":"x i","action":"sent"},
                {"keys":"x ,","action":"settings"}
            ]}})
        );
        assert_eq!(report(result["profile"].clone()), result);
    }

    #[test]
    fn duplicates_point_to_first_binding() {
        let result = report(json!({"bindings":[
            {"keys":"x I","action":"one"},
            {"keys":["X","ı"],"action":"two"},
            {"keys":"x İ","action":"one"}
        ]}));
        assert_eq!(
            result["errors"],
            json!([
                {"code":"duplicate","index":1,"first_index":0},
                {"code":"duplicate","index":2,"first_index":0}
            ])
        );
        assert_eq!(result["valid"], false);
        assert!(result["profile"].is_null());
    }

    #[test]
    fn rejects_reserved_sequences_and_shadowed_prefixes() {
        for suffix in "ısdacktrvh,".chars() {
            let keys = format!("G {suffix}");
            let result = report(json!({"bindings":[{"keys":keys,"action":"other"}]}));
            assert_eq!(result["errors"][0]["code"], "builtin_collision");
        }
        for prefix in "craf#esjkz".chars() {
            assert_eq!(
                reserved(&format!("{prefix} x")),
                Some(prefix.to_string().as_str())
            );
        }
        assert_eq!(reserved("x j"), None);
    }

    #[test]
    fn collects_bad_keys_and_actions_without_partial_export() {
        for keys in ["", "g", "g a b", "Ctrl+X i", "x Escape", "x \0"] {
            let result = report(json!({"bindings":[
                {"keys":"x y","action":"ok"},
                {"keys":keys,"action":"  "}
            ]}));
            assert_eq!(
                result["errors"],
                json!([
                    {"code":"invalid_action","index":1},
                    {"code":"invalid_keys","index":1}
                ])
            );
            assert!(result["profile"].is_null());
        }
        assert!(Keys::Pair([" ".into(), "x".into()]).normalized().is_none());
    }

    #[test]
    fn empty_profile_is_portable_but_unknown_versions_fail_closed() {
        assert_eq!(report(json!({"bindings":[]}))["valid"], true);
        assert_eq!(
            report(json!({"version":2,"bindings":[]})),
            json!({
                "valid":false,"errors":[{"code":"unsupported_version"}],"profile":null
            })
        );
        for bad in [
            json!({}),
            json!({"bindings":[],"extra":true}),
            json!({"bindings":[{"keys":["x"],"action":"a"}]}),
        ] {
            assert!(serde_json::from_value::<Profile>(bad).is_err());
        }
    }

    async fn post_profile(body: String, expected: StatusCode) -> Response {
        let request = Request::post("/api/shortcuts/validate")
            .header("content-type", "application/json")
            .body(Body::from(body))
            .unwrap();
        let response = shortcut_router::<()>().oneshot(request).await.unwrap();
        assert_eq!(response.status(), expected);
        assert_eq!(response.headers()[CACHE_CONTROL], "no-store");
        response
    }

    #[tokio::test]
    async fn route_limits_input_and_never_caches() {
        let response = post_profile(json!({"bindings":[]}).to_string(), StatusCode::OK).await;
        let bytes = to_bytes(response.into_body(), BODY_LIMIT).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap()["valid"],
            true
        );
        post_profile("{".into(), StatusCode::BAD_REQUEST).await;
        post_profile(" ".repeat(BODY_LIMIT + 1), StatusCode::PAYLOAD_TOO_LARGE).await;
    }
}
