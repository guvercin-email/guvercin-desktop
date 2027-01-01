//! Per-account first-sender decisions and quiet bundle preferences.
//! PUT upserts one entry. DELETE restores the sender's inherited decision.

use std::{collections::HashMap, sync::Arc};

use axum::{
    extract::{DefaultBodyLimit, Path, State},
    http::StatusCode,
    routing::{delete, get},
    Json, Router,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;

use crate::{db, error::AppError, mail_routes::MailAppState};

pub fn routes() -> Router<Arc<MailAppState>> {
    Router::new()
        .route(
            "/api/triage/{account_id}/decisions",
            get(list_decisions).put(put_decision),
        )
        .route(
            "/api/triage/{account_id}/decisions/{sender_key}",
            delete(delete_decision),
        )
        .route(
            "/api/triage/{account_id}/bundles",
            get(list_bundles).put(put_bundle),
        )
        .layer(DefaultBodyLimit::max(16 * 1024))
}

async fn open(state: &MailAppState, account_id: i64) -> Result<SqlitePool, AppError> {
    let pool = db::get_existing_user_db_pool(&state._db, account_id).await?;
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS sender_triage_decisions (
            sender_key TEXT PRIMARY KEY NOT NULL,
            scope TEXT NOT NULL CHECK (scope IN ('address', 'domain')),
            decision TEXT NOT NULL CHECK (decision IN ('inbox', 'feed', 'paper_trail', 'blocked')),
            updated_at INTEGER NOT NULL
        )",
    )
    .execute(&pool)
    .await?;
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS bundle_preferences (
            category TEXT PRIMARY KEY NOT NULL,
            bundled INTEGER NOT NULL CHECK (bundled IN (0, 1))
        )",
    )
    .execute(&pool)
    .await?;
    Ok(pool)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, sqlx::Type)]
#[serde(rename_all = "snake_case")]
#[sqlx(rename_all = "snake_case")]
pub enum Decision {
    Inbox,
    Feed,
    PaperTrail,
    Blocked,
    /// Computed only. Clients remove an override with DELETE.
    #[serde(skip_deserializing)]
    Pending,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(rename_all = "lowercase")]
enum Scope {
    Address,
    Domain,
}

#[derive(Deserialize)]
struct DecisionInput {
    sender_key: String,
    scope: Scope,
    decision: Decision,
}

#[derive(Serialize, sqlx::FromRow)]
struct SenderDecision {
    sender_key: String,
    scope: Scope,
    decision: Decision,
    /// Unix milliseconds, matching the screener's local timestamps.
    updated_at: i64,
}

#[derive(Serialize)]
struct DecisionList {
    decisions: Vec<SenderDecision>,
}

#[derive(Deserialize, Serialize, sqlx::FromRow)]
struct BundlePreference {
    category: String,
    bundled: bool,
}

#[derive(Serialize)]
struct BundleList {
    bundles: Vec<BundlePreference>,
}

fn normalize_address(raw: &str) -> String {
    let raw = raw.trim();
    let address = raw
        .strip_suffix('>')
        .and_then(|value| value.rsplit_once('<'))
        .map_or(raw, |(_, address)| address);
    address.trim().to_lowercase()
}

/// Keys are either full addresses or bare domains, so DELETE needs no scope.
fn sender_key(raw: &str) -> Result<(String, Scope), AppError> {
    let raw = raw.trim();
    let domain = raw.strip_prefix('@').unwrap_or(raw);
    if domain.contains('@') {
        let address = normalize_address(raw);
        if address.len() <= 320 && address.parse::<lettre::Address>().is_ok() {
            return Ok((address, Scope::Address));
        }
    } else if !domain.is_empty()
        && domain.len() <= 253
        && lettre::Address::new("sender", domain).is_ok()
    {
        return Ok((domain.to_lowercase(), Scope::Domain));
    }
    Err(AppError::BadRequest("Invalid sender key.".into()))
}

/// Look up canonical sender keys returned by the store. Contacts may still
/// have display names or mixed case. Only explicit rules override a contact.
#[allow(dead_code)]
pub fn resolve_sender_decision(
    addr: &str,
    decisions: &HashMap<String, Decision>,
    known_contacts: &[String],
) -> Decision {
    let address = normalize_address(addr);
    let Some((local, domain)) = address.split_once('@') else {
        return Decision::Pending;
    };
    if local.is_empty() || domain.is_empty() || domain.contains('@') {
        return Decision::Pending;
    }
    for key in [address.as_str(), domain] {
        match decisions.get(key) {
            None | Some(Decision::Pending) => continue,
            Some(&decision) => return decision,
        }
    }
    if known_contacts
        .iter()
        .any(|contact| normalize_address(contact) == address)
    {
        Decision::Inbox
    } else {
        Decision::Pending
    }
}

async fn list_decisions(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<DecisionList>, AppError> {
    let pool = open(&state, account_id).await?;
    let decisions = sqlx::query_as(
        "SELECT sender_key, scope, decision, updated_at
         FROM sender_triage_decisions ORDER BY sender_key",
    )
    .fetch_all(&pool)
    .await?;
    Ok(Json(DecisionList { decisions }))
}

async fn put_decision(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(input): Json<DecisionInput>,
) -> Result<Json<SenderDecision>, AppError> {
    let (key, scope) = sender_key(&input.sender_key)?;
    if scope != input.scope {
        return Err(AppError::BadRequest(
            "Sender key does not match scope.".into(),
        ));
    }
    let pool = open(&state, account_id).await?;
    let saved = sqlx::query_as(
        "INSERT INTO sender_triage_decisions (sender_key, scope, decision, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(sender_key) DO UPDATE SET
             scope = excluded.scope, decision = excluded.decision, updated_at = excluded.updated_at
         RETURNING sender_key, scope, decision, updated_at",
    )
    .bind(key)
    .bind(scope)
    .bind(input.decision)
    .bind(Utc::now().timestamp_millis())
    .fetch_one(&pool)
    .await?;
    Ok(Json(saved))
}

async fn delete_decision(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, raw)): Path<(i64, String)>,
) -> Result<StatusCode, AppError> {
    let (key, _) = sender_key(&raw)?;
    let pool = open(&state, account_id).await?;
    sqlx::query("DELETE FROM sender_triage_decisions WHERE sender_key = ?")
        .bind(key)
        .execute(&pool)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn list_bundles(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<BundleList>, AppError> {
    let pool = open(&state, account_id).await?;
    let bundles =
        sqlx::query_as("SELECT category, bundled FROM bundle_preferences ORDER BY category")
            .fetch_all(&pool)
            .await?;
    Ok(Json(BundleList { bundles }))
}

async fn put_bundle(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(input): Json<BundlePreference>,
) -> Result<Json<BundlePreference>, AppError> {
    let category = input.category.trim().to_lowercase();
    if category.is_empty() || category.len() > 128 || category.chars().any(char::is_control) {
        return Err(AppError::BadRequest("Invalid bundle category.".into()));
    }
    let pool = open(&state, account_id).await?;
    let saved = sqlx::query_as(
        "INSERT INTO bundle_preferences (category, bundled) VALUES (?, ?)
         ON CONFLICT(category) DO UPDATE SET bundled = excluded.bundled
         RETURNING category, bundled",
    )
    .bind(category)
    .bind(input.bundled)
    .fetch_one(&pool)
    .await?;
    Ok(Json(saved))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::{to_bytes, Body},
        http::{header, Request},
        response::Response,
    };
    use serde_json::{json, Value};
    use tower::ServiceExt;

    #[test]
    fn exact_address_wins_then_exact_domain_then_contact() {
        let mut decisions = HashMap::from([
            ("example.org".to_owned(), Decision::Blocked),
            ("alice@example.org".to_owned(), Decision::PaperTrail),
        ]);
        let contacts = ["Alice <ALICE@Example.org>".to_owned()];
        let addr = "  Alice@EXAMPLE.ORG ";
        assert_eq!(
            resolve_sender_decision(addr, &decisions, &contacts),
            Decision::PaperTrail
        );
        assert_eq!(
            resolve_sender_decision("Bob <bob@example.org>", &decisions, &contacts),
            Decision::Blocked
        );
        for other in [
            "bob@sub.example.org",
            "bob@anotherexample.org",
            "bob@@example.org",
            "example.org",
        ] {
            assert_eq!(
                resolve_sender_decision(other, &decisions, &contacts),
                Decision::Pending
            );
        }
        decisions.remove("alice@example.org");
        assert_eq!(
            resolve_sender_decision(addr, &decisions, &contacts),
            Decision::Blocked
        );
        decisions.clear();
        assert_eq!(
            resolve_sender_decision(addr, &decisions, &contacts),
            Decision::Inbox
        );
    }

    #[test]
    fn pending_never_overrides_contacts_or_explicit_rules() {
        let addr = "friend@example.org";
        let contacts = [addr.to_owned()];
        let mut decisions = HashMap::from([(addr.to_owned(), Decision::Pending)]);
        assert_eq!(
            resolve_sender_decision(addr, &decisions, &contacts),
            Decision::Inbox
        );
        assert_eq!(
            resolve_sender_decision(addr, &decisions, &[]),
            Decision::Pending
        );
        decisions.insert("example.org".into(), Decision::Feed);
        assert_eq!(
            resolve_sender_decision(addr, &decisions, &contacts),
            Decision::Feed
        );
        decisions.insert(addr.into(), Decision::Blocked);
        assert_eq!(
            resolve_sender_decision(addr, &decisions, &contacts),
            Decision::Blocked
        );
    }

    struct Api {
        router: Router,
        _dir: tempfile::TempDir,
    }

    impl Api {
        async fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            std::fs::write(
                dir.path().join("security_settings.json"),
                r#"{"data_encrypted":false}"#,
            )
            .unwrap();
            let db = db::AppState::initialize(Some(dir.path().to_path_buf()))
                .await
                .unwrap();
            let general = db.require_general_pool().await.unwrap();
            sqlx::query("INSERT INTO accounts (account_id) VALUES (1), (2)")
                .execute(&general)
                .await
                .unwrap();
            let router = routes().with_state(Arc::new(MailAppState {
                _db: Arc::new(db),
                imap: Arc::new(crate::imap_session::ImapState::new()),
                sync_locks: Default::default(),
            }));
            Self { router, _dir: dir }
        }

        async fn send(&self, method: &str, path: &str, body: Value) -> Response {
            let request = Request::builder()
                .method(method)
                .uri(format!("/api/triage/{path}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(body.to_string()))
                .unwrap();
            self.router.clone().oneshot(request).await.unwrap()
        }

        async fn get(&self, path: &str) -> Value {
            response_json(self.send("GET", path, Value::Null).await).await
        }

        async fn put(&self, path: &str, body: Value) -> Value {
            response_json(self.send("PUT", path, body).await).await
        }
    }

    async fn response_json(response: Response) -> Value {
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = to_bytes(response.into_body(), 16 * 1024).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn decisions_upsert_by_normalized_key_and_delete_only_the_requested_rule() {
        let api = Api::new().await;
        let path = "1/decisions";
        assert_eq!(api.get(path).await, json!({"decisions": []}));
        let domain = api
            .put(
                path,
                json!({
                    "sender_key": " @EXAMPLE.ORG ", "scope": "domain", "decision": "feed"
                }),
            )
            .await;
        assert_eq!(domain["sender_key"], "example.org");
        assert_eq!(domain["scope"], "domain");
        let original = api
            .put(
                path,
                json!({
                    "sender_key": " Alice+Work@Example.org ",
                    "scope": "address",
                    "decision": "inbox"
                }),
            )
            .await;
        assert_eq!(original["sender_key"], "alice+work@example.org");
        assert!(original["updated_at"].as_i64().unwrap() > 0);
        let updated = api
            .put(
                path,
                json!({
                    "sender_key": "alice+work@example.org",
                    "scope": "address",
                    "decision": "paper_trail"
                }),
            )
            .await;
        assert_eq!(updated["decision"], "paper_trail");
        assert!(
            updated["updated_at"].as_i64().unwrap() >= original["updated_at"].as_i64().unwrap()
        );
        assert_eq!(api.get(path).await, json!({"decisions": [updated, domain]}));
        assert_eq!(api.get("2/decisions").await, json!({"decisions": []}));

        for _ in 0..2 {
            let response = api
                .send(
                    "DELETE",
                    "1/decisions/Alice%2BWork%40Example.org",
                    Value::Null,
                )
                .await;
            assert_eq!(response.status(), StatusCode::NO_CONTENT);
        }
        assert_eq!(api.get(path).await, json!({"decisions": [domain]}));
    }

    #[tokio::test]
    async fn bundle_toggles_preserve_other_categories_and_stay_account_local() {
        let api = Api::new().await;
        let path = "1/bundles";
        assert_eq!(api.get(path).await, json!({"bundles": []}));
        let saved = api
            .put(path, json!({"category": " Newsletters ", "bundled": true}))
            .await;
        assert_eq!(saved, json!({"category": "newsletters", "bundled": true}));
        let receipts = json!({"category": "receipts", "bundled": true});
        api.put(path, receipts.clone()).await;
        let disabled = json!({"category": "newsletters", "bundled": false});
        api.put(path, disabled.clone()).await;
        assert_eq!(
            api.get(path).await,
            json!({"bundles": [disabled, receipts]})
        );
        assert_eq!(api.get("2/bundles").await, json!({"bundles": []}));
    }

    #[tokio::test]
    async fn invalid_rules_preferences_and_unknown_accounts_are_rejected() {
        let api = Api::new().await;
        for (key, scope, decision) in [
            ("", "domain", "feed"),
            ("a@@example.org", "address", "blocked"),
            ("example.org", "address", "inbox"),
            ("a@example.org", "domain", "blocked"),
            ("a@example.org", "address", "pending"),
            ("example.org", "domain", "unknown"),
            ("example.org", "wildcard", "inbox"),
        ] {
            let body = json!({"sender_key": key, "scope": scope, "decision": decision});
            let status = api.send("PUT", "1/decisions", body).await.status();
            assert!(
                status.is_client_error(),
                "{key} {scope} {decision}: {status}"
            );
        }
        for body in [
            json!({"category": "   ", "bundled": true}),
            json!({"category": "receipts", "bundled": 2}),
        ] {
            assert!(api
                .send("PUT", "1/bundles", body)
                .await
                .status()
                .is_client_error());
        }
        assert_eq!(api.get("1/decisions").await, json!({"decisions": []}));
        assert_eq!(api.get("1/bundles").await, json!({"bundles": []}));
        let unknown = api.send("GET", "99/decisions", Value::Null).await;
        assert_eq!(unknown.status(), StatusCode::BAD_REQUEST);
    }
}
