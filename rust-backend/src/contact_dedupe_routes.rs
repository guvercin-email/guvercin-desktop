//! Local, read-only suggestions. Both endpoints take {"contacts":[...]} with
//! ContactCard objects or ContactRecord wrappers. Source indices are zero-based
//! so even cards with missing or repeated UIDs can be traced unambiguously.
//! Preview prefers the first populated scalar. Keep the diff alongside the
//! merged card: it retains every original, including conflicting extensions.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::Arc,
};

use axum::{extract::DefaultBodyLimit, routing::post, Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::{error::AppError, mail_routes::MailAppState, offline_search_helpers::fold_for_search};

const BODY_LIMIT: usize = 2 * 1024 * 1024;
const MAX_CONTACTS: usize = 500;

pub fn routes() -> Router<Arc<MailAppState>> {
    dedupe_router()
}

fn dedupe_router<S: Clone + Send + Sync + 'static>() -> Router<S> {
    Router::new()
        .route("/api/contacts/dedupe/scan", post(scan))
        .route("/api/contacts/dedupe/merge-preview", post(merge_preview))
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
}

// Keep extension properties and labels that a typed ContactCard round trip
// would discard. Only the card portion of a record participates in merging.
type Card = Map<String, Value>;

#[derive(Debug, Deserialize)]
struct Request {
    contacts: Vec<Card>,
}

impl Request {
    fn cards(&self, minimum: usize) -> Result<Vec<&Card>, AppError> {
        if !(minimum..=MAX_CONTACTS).contains(&self.contacts.len()) {
            return Err(AppError::BadRequest(format!(
                "Expected {minimum} to {MAX_CONTACTS} contacts."
            )));
        }
        self.contacts
            .iter()
            .map(|record| {
                let card = match record.get("card") {
                    Some(value) => value.as_object().ok_or_else(|| {
                        AppError::BadRequest("Expected a contact card object.".into())
                    })?,
                    None => record,
                };
                for key in [
                    "emails",
                    "phones",
                    "addresses",
                    "categories",
                    "tags",
                    "groups",
                ] {
                    if card.get(key).is_some_and(|v| !v.is_array() && !v.is_null()) {
                        return Err(AppError::BadRequest(format!(
                            "Expected an array for {key}."
                        )));
                    }
                }
                Ok(card)
            })
            .collect()
    }
}

fn email(raw: &str) -> Option<String> {
    let lower = raw.trim().to_lowercase();
    let (local, domain) = lower.split_once('@')?;
    if domain.is_empty() || domain.contains('@') || lower.contains(char::is_whitespace) {
        return None;
    }
    if matches!(domain, "gmail.com" | "googlemail.com") {
        let base = local.split('+').next()?.replace('.', "");
        return (!base.is_empty()).then(|| format!("{base}@gmail.com"));
    }
    (!local.is_empty()).then_some(lower)
}

fn phone(raw: &str) -> Option<String> {
    let raw = raw.trim();
    let raw = raw.strip_prefix("tel:").unwrap_or(raw).trim();
    let number = raw.strip_prefix('+').unwrap_or(raw);
    if !number
        .chars()
        .all(|c| c.is_ascii_digit() || c.is_whitespace() || "().-".contains(c))
    {
        return None;
    }
    let digits: String = number.chars().filter(char::is_ascii_digit).collect();
    let digits = digits.strip_prefix("00").unwrap_or(&digits);
    // Never guess a country code or match only the tail of a number.
    (7..=15).contains(&digits.len()).then(|| digits.to_owned())
}

fn name(card: &Card) -> Vec<char> {
    let parts = card.get("name").unwrap_or(&Value::Null);
    let display = [
        card.get("displayName"),
        card.get("display_name"),
        Some(parts),
        parts.get("fileAs"),
    ]
    .into_iter()
    .flatten()
    .filter_map(Value::as_str)
    .find(|s| !s.trim().is_empty());
    let full = display.map(str::to_owned).unwrap_or_else(|| {
        ["first", "middle", "last"]
            .iter()
            .filter_map(|k| parts.get(*k)?.as_str())
            .collect::<Vec<_>>()
            .join(" ")
    });
    let folded = fold_for_search(&full);
    let mut tokens: Vec<_> = folded
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .collect();
    tokens.sort_unstable();
    tokens.join(" ").chars().collect()
}

// Linear one-edit comparison, including adjacent transpositions. Short names
// must match exactly. Bound work on long display names without truncating them.
fn similar(a: &[char], b: &[char]) -> bool {
    let (a, b) = if a.len() <= b.len() { (a, b) } else { (b, a) };
    if a.len() < 3 || b.len() > 128 || b.len() - a.len() > 1 || !a.iter().any(|c| c.is_alphabetic())
    {
        return false;
    }
    let i = a.iter().zip(b).take_while(|(x, y)| x == y).count();
    if i == b.len() {
        return true;
    }
    if a.len() < 5 {
        return false;
    }
    if a.len() != b.len() {
        return a[i..] == b[i + 1..];
    }
    a[i + 1..] == b[i + 1..]
        || (i + 1 < a.len() && a[i] == b[i + 1] && a[i + 1] == b[i] && a[i + 2..] == b[i + 2..])
}

#[derive(Debug, Serialize)]
struct Cluster {
    members: Vec<usize>,
    confidence: f32,
    reasons: Vec<&'static str>,
}

#[derive(Debug, Serialize)]
struct Scan {
    clusters: Vec<Cluster>,
}

async fn scan(Json(body): Json<Request>) -> Result<Json<Scan>, AppError> {
    Ok(Json(detect(&body.cards(0)?)))
}

fn detect(cards: &[&Card]) -> Scan {
    // Join strongest evidence first. The weakest link needed to connect
    // the component determines its confidence, even for transitive matches.
    let mut roots: Vec<_> = (0..cards.len()).collect();
    let mut reasons = vec![Vec::new(); cards.len()];
    let mut scores = vec![100u8; cards.len()];
    let mut join = |i: usize, j: usize, reason: &'static str, score: u8| {
        let (left, right) = (roots[i], roots[j]);
        if left != right {
            for root in &mut roots {
                if *root == right {
                    *root = left;
                }
            }
            scores[left] = score;
            let inherited = std::mem::take(&mut reasons[right]);
            for r in inherited {
                if !reasons[left].contains(&r) {
                    reasons[left].push(r);
                }
            }
        }
        if !reasons[left].contains(&reason) {
            reasons[left].push(reason);
        }
    };
    type Normalize = fn(&str) -> Option<String>;
    for (field, reason, normalize, score) in [
        ("emails", "email", email as Normalize, 100),
        ("phones", "phone", phone as Normalize, 95),
    ] {
        let mut seen = HashMap::new();
        for (i, card) in cards.iter().enumerate() {
            for entry in card
                .get(field)
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                let value = entry.get("value").unwrap_or(entry);
                if let Some(key) = value.as_str().and_then(normalize) {
                    let other = *seen.entry(key).or_insert(i);
                    if other != i {
                        join(other, i, reason, score);
                    }
                }
            }
        }
    }
    let names: Vec<_> = cards.iter().map(|c| name(c)).collect();
    for (i, a) in names.iter().enumerate() {
        for (j, b) in names[..i].iter().enumerate() {
            if similar(a, b) {
                join(j, i, "name", 80);
            }
        }
    }
    let mut groups = BTreeMap::<usize, Vec<usize>>::new();
    for (i, root) in roots.into_iter().enumerate() {
        groups.entry(root).or_default().push(i);
    }
    let mut clusters: Vec<_> = groups
        .into_iter()
        .filter(|(_, m)| m.len() > 1)
        .map(|(root, members)| Cluster {
            members,
            confidence: f32::from(scores[root]) / 100.0,
            reasons: std::mem::take(&mut reasons[root]),
        })
        .collect();
    clusters.sort_by(|a, b| {
        b.confidence
            .total_cmp(&a.confidence)
            .then(a.members[0].cmp(&b.members[0]))
    });
    Scan { clusters }
}

#[derive(Debug, Serialize)]
struct Preview {
    merged: Card,
    // Each key in merged has its original values here, in request order.
    diff: BTreeMap<String, Vec<Source>>,
}

#[derive(Debug, Serialize)]
struct Source {
    index: usize,
    value: Value,
}

async fn merge_preview(Json(body): Json<Request>) -> Result<Json<Preview>, AppError> {
    Ok(Json(preview(&body.cards(2)?)))
}

fn preview(cards: &[&Card]) -> Preview {
    let mut diff = BTreeMap::<String, Vec<Source>>::new();
    for (index, card) in cards.iter().enumerate() {
        for (key, value) in *card {
            diff.entry(key.clone()).or_default().push(Source {
                index,
                value: value.clone(),
            });
        }
    }
    let merged = diff
        .iter()
        .map(|(key, sources)| {
            let values = sources.iter().map(|s| &s.value).collect();
            (key.clone(), merge_field(key, values))
        })
        .collect();
    Preview { merged, diff }
}

fn merge_field(key: &str, mut values: Vec<&Value>) -> Value {
    let first = values[0];
    values.retain(|v| !v.is_null() && !v.as_str().is_some_and(|s| s.trim().is_empty()));
    let Some(&preferred) = values.first() else {
        return first.clone();
    };

    if values.iter().all(|v| v.is_array()) {
        // Match exact entries only. Aliases, formatting, labels and extension
        // metadata may carry information even when scan keys are identical.
        let mut seen = HashSet::new();
        let mut result = Vec::new();
        for item in values.into_iter().filter_map(Value::as_array).flatten() {
            if seen.insert(item) {
                result.push(item.clone());
            }
        }
        return Value::Array(result);
    }
    if values.iter().all(|v| v.is_object()) {
        let mut fields = BTreeMap::<&str, Vec<&Value>>::new();
        for object in values.into_iter().filter_map(Value::as_object) {
            for (field, value) in object {
                fields.entry(field).or_default().push(value);
            }
        }
        return Value::Object(
            fields
                .into_iter()
                .map(|(field, items)| (field.to_owned(), merge_field(field, items)))
                .collect(),
        );
    }
    if key == "notes" && values.iter().all(|v| v.is_string()) {
        let mut seen = HashSet::new();
        let notes: Vec<_> = values
            .into_iter()
            .filter_map(Value::as_str)
            .filter(|s| seen.insert(*s))
            .collect();
        return Value::String(notes.join("\n\n"));
    }
    if key == "isFavorite" {
        return Value::Bool(values.iter().any(|v| v.as_bool() == Some(true)));
    }
    preferred.clone()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn request(contacts: Value) -> Request {
        serde_json::from_value(json!({"contacts": contacts})).unwrap()
    }

    #[test]
    fn aliases_are_provider_specific() {
        assert_eq!(email(" A.B+shop@GoogleMail.com "), email("ab@gmail.com"));
        assert_eq!(
            email("A.B+shop@Example.org").as_deref(),
            Some("a.b+shop@example.org")
        );
        for bad in ["", "@x", "a@", "a@@x", "a b@x", ".+x@gmail.com"] {
            assert_eq!(email(bad), None);
        }
    }

    #[test]
    fn phones_keep_country_codes() {
        assert_eq!(phone("tel:+90 (212) 555-0123"), phone("00902125550123"));
        assert_ne!(phone("+90 212 5550123"), phone("2125550123"));
        for bad in ["123", "----", "1234567 ext 8", "1234567890123456"] {
            assert_eq!(phone(bad), None);
        }
    }

    #[test]
    fn names_support_reordering_and_typos() {
        let body = request(json!([
            {"name":{"first":"İpek","last":"Kaya"}},
            {"displayName":"Kaya, Ipek"},
            {"name":"Ipek Kayaa"},
            {"name":"Ipek Kyaa"},
            {"name":"Ipek Kaza"},
            {"name":"Ann"},{"name":"Ana"},{},{}
        ]));
        let result = detect(&body.cards(0).unwrap());
        assert_eq!(result.clusters.len(), 1);
        assert_eq!(result.clusters[0].members, [0, 1, 2, 3, 4]);
        assert_eq!(result.clusters[0].reasons, ["name"]);
    }

    #[test]
    fn ranked_components_include_indirect_matches_and_ignore_self_matches() {
        let body = request(json!([
            {"emails":["a@gmail.com"],"displayName":"Alice Smith"},
            {"card":{"emails":[{"value":"A+x@gmail.com"}],"phones":["+1 202 555 0123"]}},
            {"phones":[{"value":"12025550123"}]},
            {"emails":["z@x","z@x"]},
            {"emails":["Z@x"]},
            {"phones":["9876543","9876543"]},
            {"name":"Alice Smyth"}
        ]));
        let result = detect(&body.cards(0).unwrap());
        assert_eq!(result.clusters.len(), 2);
        assert_eq!(result.clusters[0].members, [3, 4]);
        assert_eq!(result.clusters[0].confidence, 1.0);
        assert_eq!(result.clusters[1].members, [0, 1, 2, 6]);
        assert_eq!(result.clusters[1].confidence, 0.8);
        assert_eq!(result.clusters[1].reasons, ["email", "phone", "name"]);
    }

    #[test]
    fn preview_retains_labels_aliases_extensions_and_scalar_conflicts() {
        let body = request(json!([
            {"id":42,"card":{"uid":"one","name":{"first":"Alice","last":""},
             "emails":[{"value":"a@gmail.com","label":"home"}],"phones":["1234567"],
             "addresses":[{"city":"Paris","street":"A"}],"categories":["a"],"tags":["one"],"groups":["x"],
             "personal":{"notes":"First","birthday":"2000"},"isFavorite":false}},
            {"uid":"two","name":{"first":"Al","last":"Smith"},
             "emails":[{"value":"a@gmail.com","label":"home"},{"value":"a@gmail.com","label":"work"},"a+tag@gmail.com"],
             "phones":["1234567","123-4567"],"addresses":[{"city":"Paris","street":"B"}],
             "categories":["b","a"],"groups":["y"],"tags":["two"],"personal":{"notes":"Second"},
             "isFavorite":true,"X-CUSTOM":{"data":[1,2]}},
            {"personal":{"notes":"First"}}
        ]));
        let result = preview(&body.cards(2).unwrap());
        let m = result.merged;
        assert!(!m.contains_key("id"));
        assert_eq!(m["uid"], "one");
        assert_eq!(m["name"], json!({"first":"Alice","last":"Smith"}));
        assert_eq!(m["emails"].as_array().unwrap().len(), 3);
        assert_eq!(m["phones"], json!(["1234567", "123-4567"]));
        assert_eq!(m["addresses"].as_array().unwrap().len(), 2);
        assert_eq!(m["categories"], json!(["a", "b"]));
        assert_eq!(m["tags"], json!(["one", "two"]));
        assert_eq!(m["groups"], json!(["x", "y"]));
        assert_eq!(
            m["personal"],
            json!({"birthday":"2000","notes":"First\n\nSecond"})
        );
        assert_eq!(m["isFavorite"], true);
        assert_eq!(m["X-CUSTOM"]["data"], json!([1, 2]));
        assert_eq!(result.diff["uid"][1].value, "two");
        assert_eq!(result.diff["name"][1].value["first"], "Al");
        assert_eq!(result.diff["tags"][1].index, 1);
        assert_eq!(result.diff["personal"].len(), 3);
    }

    #[test]
    fn validates_batch_and_card_shapes() {
        assert!(request(json!([])).cards(0).unwrap().is_empty());
        assert!(request(json!([{}])).cards(2).is_err());
        assert!(request(json!([{"card":null}])).cards(0).is_err());
        assert!(request(json!([{"phones":"bad"}])).cards(0).is_err());
        assert!(Request {
            contacts: vec![Card::new(); MAX_CONTACTS + 1]
        }
        .cards(0)
        .is_err());
    }

    #[tokio::test]
    async fn routes_enforce_limits_and_return_validation_errors_as_json() {
        use axum::{
            body::{to_bytes, Body},
            http::{Request as HttpRequest, StatusCode},
        };
        use tower::ServiceExt;
        async fn send(path: &str, body: String) -> axum::response::Response {
            dedupe_router::<()>()
                .oneshot(
                    HttpRequest::post(format!("/api/contacts/dedupe/{path}"))
                        .header("content-type", "application/json")
                        .body(Body::from(body))
                        .unwrap(),
                )
                .await
                .unwrap()
        }
        let response = send("merge-preview", json!({"contacts":[{}]}).to_string()).await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
        let error: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(error["status"], "error");
        assert!(error["message"].is_string());
        for path in ["scan", "merge-preview"] {
            let ok = send(path, json!({"contacts":[{},{}]}).to_string()).await;
            assert_eq!(ok.status(), StatusCode::OK);
            let large = send(path, " ".repeat(BODY_LIMIT + 1)).await;
            assert_eq!(large.status(), StatusCode::PAYLOAD_TOO_LARGE);
        }
    }
}
