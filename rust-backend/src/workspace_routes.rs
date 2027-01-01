//! Account-local workspace API. References are opaque IDs issued by the account's
//! resolver. Clients cannot register locators or mark records live here.
//!
//! List links with `?ref=...` and create one with `left`, `right` and `relation`.
//! A note draft uses `expectedRev` zero for creation and the last saved revision
//! for edits. Radar accepts inclusive `from` and `through` ISO dates and `limit`,
//! defaulting to today through 30 days later and up to 50 items.

use std::{future::Future, sync::Arc};

use axum::{
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response, Result as ApiResult},
    routing::get,
    Json, Router,
};
use chrono::{Days, Local, NaiveDate};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{Row, SqlitePool};

use crate::{
    db::{self, AppState},
    error::AppError,
    workspace_links::{
        self, LinkedRecord, NoteDraft, NoteLine, RadarItem, SavedNote, WorkspaceError,
    },
};

const LINK_BODY_LIMIT: usize = 4 * 1024;
// Allow JSON escaping and line metadata around the store's 64 KiB text limit.
const NOTE_BODY_LIMIT: usize = 512 * 1024;

pub fn routes() -> Router<Arc<AppState>> {
    workspace_router::<AppState>()
}

fn workspace_router<S: Accounts>() -> Router<Arc<S>> {
    Router::new()
        .route(
            "/api/workspace/{account_id}/links",
            get(list_links::<S>)
                .post(create_link::<S>)
                .layer(DefaultBodyLimit::max(LINK_BODY_LIMIT)),
        )
        .route(
            "/api/workspace/{account_id}/meeting-notes/{event_ref}",
            get(get_note::<S>)
                .put(put_note::<S>)
                .layer(DefaultBodyLimit::max(NOTE_BODY_LIMIT)),
        )
        .route("/api/workspace/{account_id}/radar", get(radar::<S>))
        .layer(axum::middleware::map_response(no_store))
}

async fn no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

// Keep account selection separate so route tests can use keyed pools without
// opening the platform keychain.
trait Accounts: Send + Sync + 'static {
    fn account_pool(
        &self,
        account_id: i64,
    ) -> impl Future<Output = Result<SqlitePool, AppError>> + Send;
}

impl Accounts for AppState {
    async fn account_pool(&self, account_id: i64) -> Result<SqlitePool, AppError> {
        if account_id <= 0 {
            return Err(AppError::BadRequest("Invalid account ID".into()));
        }
        // get_existing_user_db_pool may otherwise prompt for an unlock.
        if !self.encryption_enabled || self.ready_or_none().await.is_none() {
            return Err(AppError::KeyringUnavailable(
                WorkspaceError::Locked.to_string(),
            ));
        }
        db::get_existing_user_db_pool(self, account_id).await
    }
}

// Writes initialize the schema in their own transaction. A read can also be
// the first workspace request for this account.
async fn read_pool(state: &impl Accounts, account_id: i64) -> ApiResult<SqlitePool> {
    let pool = state.account_pool(account_id).await?;
    workspace_links::init_workspace_schema(&pool).await?;
    Ok(pool)
}

impl IntoResponse for WorkspaceError {
    fn into_response(self) -> Response {
        match self {
            Self::Locked => AppError::KeyringUnavailable(self.to_string()).into_response(),
            Self::Invalid(_) => AppError::BadRequest(self.to_string()).into_response(),
            Self::NotFound => AppError::NotFound(self.to_string()).into_response(),
            Self::Conflict(rev) => (
                StatusCode::CONFLICT,
                Json(json!({
                    "status": "error", "message": self.to_string(), "currentRev": rev
                })),
            )
                .into_response(),
            Self::Schema(_) | Self::Random | Self::Database(_) | Self::Json(_) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({"status": "error", "message": "Workspace storage error"})),
            )
                .into_response(),
        }
    }
}

fn validate_ref(id: &str) -> Result<(), AppError> {
    if id.len() != 32
        || !id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return Err(AppError::BadRequest("Invalid record reference".into()));
    }
    Ok(())
}

#[derive(Deserialize)]
struct LinksQuery {
    #[serde(rename = "ref")]
    record_ref: String,
}

async fn list_links<S: Accounts>(
    State(state): State<Arc<S>>,
    Path(account_id): Path<i64>,
    Query(query): Query<LinksQuery>,
) -> ApiResult<Json<Vec<LinkedRecord>>> {
    validate_ref(&query.record_ref)?;
    let pool = read_pool(state.as_ref(), account_id).await?;
    Ok(Json(
        workspace_links::list_linked_records(&pool, &query.record_ref).await?,
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateLink {
    left: String,
    right: String,
    relation: String,
}

async fn create_link<S: Accounts>(
    State(state): State<Arc<S>>,
    Path(account_id): Path<i64>,
    Json(body): Json<CreateLink>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    validate_ref(&body.left)?;
    validate_ref(&body.right)?;
    let pool = state.account_pool(account_id).await?;
    let created =
        workspace_links::link_records(&pool, &body.left, &body.right, &body.relation).await?;
    let status = if created {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((status, Json(json!({ "created": created }))))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MeetingNote {
    event_ref: String,
    #[serde(flatten)]
    saved: SavedNote,
    agenda: String,
    decisions: String,
    lines: Vec<NoteLine>,
}

async fn load_note(pool: &SqlitePool, event_ref: String) -> Result<MeetingNote, WorkspaceError> {
    let row = sqlx::query(
        "SELECT note_ref, rev, updated_ms, agenda, decisions, lines
         FROM meeting_note WHERE event_ref = ?",
    )
    .bind(&event_ref)
    .fetch_optional(pool)
    .await?
    .ok_or(WorkspaceError::NotFound)?;
    Ok(MeetingNote {
        event_ref,
        saved: SavedNote {
            note_ref: row.try_get("note_ref")?,
            rev: row.try_get("rev")?,
            updated_ms: row.try_get("updated_ms")?,
        },
        agenda: row.try_get("agenda")?,
        decisions: row.try_get("decisions")?,
        lines: serde_json::from_str(row.try_get("lines")?)?,
    })
}

async fn get_note<S: Accounts>(
    State(state): State<Arc<S>>,
    Path((account_id, event_ref)): Path<(i64, String)>,
) -> ApiResult<Json<MeetingNote>> {
    validate_ref(&event_ref)?;
    let pool = read_pool(state.as_ref(), account_id).await?;
    Ok(Json(load_note(&pool, event_ref).await?))
}

async fn put_note<S: Accounts>(
    State(state): State<Arc<S>>,
    Path((account_id, event_ref)): Path<(i64, String)>,
    Json(draft): Json<NoteDraft>,
) -> ApiResult<Json<SavedNote>> {
    validate_ref(&event_ref)?;
    let pool = state.account_pool(account_id).await?;
    Ok(Json(
        workspace_links::save_meeting_note(&pool, &event_ref, &draft).await?,
    ))
}

#[derive(Deserialize)]
struct RadarQuery {
    from: Option<String>,
    through: Option<String>,
    limit: Option<u32>,
}

fn parse_day(day: String) -> Result<NaiveDate, AppError> {
    day.parse::<NaiveDate>()
        .ok()
        .filter(|date| day.len() == 10 && date.to_string() == day)
        .ok_or_else(|| AppError::BadRequest("Expected a YYYY-MM-DD date".into()))
}

async fn radar<S: Accounts>(
    State(state): State<Arc<S>>,
    Path(account_id): Path<i64>,
    Query(query): Query<RadarQuery>,
) -> ApiResult<Json<Vec<RadarItem>>> {
    let from = query
        .from
        .map(parse_day)
        .transpose()?
        .unwrap_or_else(|| Local::now().date_naive());
    let through = match query.through {
        Some(day) => parse_day(day)?,
        None => from
            .checked_add_days(Days::new(30))
            .ok_or(WorkspaceError::Invalid("radar range"))?,
    };
    let limit = query.limit.unwrap_or(50);
    if from > through || !(1..=100).contains(&limit) {
        return Err(WorkspaceError::Invalid("radar range").into());
    }
    let pool = read_pool(state.as_ref(), account_id).await?;
    Ok(Json(
        workspace_links::list_upcoming_radar_items(&pool, from, through, limit).await?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace_links::{upsert_radar_item, upsert_record_ref, RecordKey};
    use axum::{
        body::{to_bytes, Body},
        http::{Method, Request},
    };
    use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
    use std::collections::HashMap;
    use tower::ServiceExt;

    type TestAccounts = HashMap<i64, SqlitePool>;

    impl Accounts for TestAccounts {
        async fn account_pool(&self, account_id: i64) -> Result<SqlitePool, AppError> {
            self.get(&account_id)
                .cloned()
                .ok_or_else(|| AppError::BadRequest("Account not found".into()))
        }
    }

    async fn account() -> SqlitePool {
        let options = SqliteConnectOptions::new()
            .filename(":memory:")
            .foreign_keys(true)
            .pragma("key", "'workspace-test'");
        SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .unwrap()
    }

    async fn fixture() -> (Api, SqlitePool) {
        let pool = account().await;
        let accounts = TestAccounts::from([(1, pool.clone()), (2, account().await)]);
        (
            Api(workspace_router::<TestAccounts>().with_state(Arc::new(accounts))),
            pool,
        )
    }

    async fn records(pool: &SqlitePool) -> (String, String) {
        let event = RecordKey::Event {
            calendar_id: 1,
            uid: "event",
            original_ms: Some(1234),
        };
        let mail = RecordKey::Mail {
            mailbox: "INBOX",
            uid: "42",
            uid_validity: Some(4),
            message_id: None,
        };
        (
            upsert_record_ref(pool, event, "live").await.unwrap().id,
            upsert_record_ref(pool, mail, "live").await.unwrap().id,
        )
    }

    struct Api(Router);

    impl Api {
        async fn get(&self, path: &str, expected: StatusCode) -> Value {
            self.request(Method::GET, path, Value::Null, expected).await
        }

        async fn post(&self, path: &str, body: Value, expected: StatusCode) -> Value {
            self.request(Method::POST, path, body, expected).await
        }

        async fn put(&self, path: &str, body: Value, expected: StatusCode) -> Value {
            self.request(Method::PUT, path, body, expected).await
        }

        async fn request(
            &self,
            method: Method,
            path: &str,
            body: Value,
            expected: StatusCode,
        ) -> Value {
            let request = Request::builder()
                .method(method)
                .uri(format!("/api/workspace/{path}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(if body.is_null() {
                    Body::empty()
                } else {
                    Body::from(body.to_string())
                })
                .unwrap();
            let response = self.0.clone().oneshot(request).await.unwrap();
            assert_eq!(response.status(), expected, "{path}");
            assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
            let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
            // Axum's extractor rejections use plain text.
            serde_json::from_slice(&bytes)
                .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
        }
    }

    fn draft(rev: i64, agenda: &str) -> Value {
        json!({
            "expectedRev": rev, "agenda": agenda, "decisions": "Approved",
            "lines": [{"id": "x", "text": "Send quote", "done": false}]
        })
    }

    #[tokio::test]
    async fn locked_and_plaintext_profiles_do_not_open_account_databases() {
        for plaintext in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            if plaintext {
                std::fs::write(
                    dir.path().join("security_settings.json"),
                    r#"{"data_encrypted":false}"#,
                )
                .unwrap();
            }
            let state = AppState::initialize(Some(dir.path().to_owned()))
                .await
                .unwrap();
            let app = Api(routes().with_state(Arc::new(state)));
            app.get("0/radar", StatusCode::BAD_REQUEST).await;
            let error = app.get("1/radar", StatusCode::PRECONDITION_REQUIRED).await;
            assert_eq!(error["status"], "error");
            assert!(!dir.path().join("1.db").exists());
        }
    }

    #[tokio::test]
    async fn links_are_idempotent_bidirectional_and_account_local() {
        let (app, pool) = fixture().await;
        let (event, mail) = records(&pool).await;
        let edge = json!({"left": event, "right": mail, "relation": "source"});
        let created = app.post("1/links", edge.clone(), StatusCode::CREATED).await;
        assert_eq!(created["created"], true);
        let reverse = json!({"left": mail, "right": event, "relation": "source"});
        let retry = app.post("1/links", reverse, StatusCode::OK).await;
        assert_eq!(retry["created"], false);

        for (id, other) in [(&event, &mail), (&mail, &event)] {
            let links = app.get(&format!("1/links?ref={id}"), StatusCode::OK).await;
            assert_eq!(links.as_array().unwrap().len(), 1);
            assert_eq!(links[0]["ref"], other.as_str());
            assert_eq!(links[0]["relation"], "source");
            assert!(links[0].get("locator").is_none());
        }
        let empty = app
            .get(&format!("2/links?ref={event}"), StatusCode::OK)
            .await;
        assert_eq!(empty, json!([]));
        app.post("2/links", edge, StatusCode::NOT_FOUND).await;
    }

    #[tokio::test]
    async fn rejects_invalid_references_relations_and_oversized_link_requests() {
        let (app, pool) = fixture().await;
        let (event, mail) = records(&pool).await;
        for path in [
            "1/links",
            "1/links?ref=short",
            "1/meeting-notes/bad",
            "bad/radar",
        ] {
            app.get(path, StatusCode::BAD_REQUEST).await;
        }
        for body in [
            json!({"left": event, "right": "A".repeat(32), "relation": "related"}),
            json!({"left": event, "right": event, "relation": "related"}),
            json!({"left": event, "right": mail, "relation": "action"}),
            json!({"left": event, "right": mail, "relation": "unknown"}),
        ] {
            app.post("1/links", body, StatusCode::BAD_REQUEST).await;
        }
        let large = json!({"left": event, "right": mail, "relation": "x".repeat(LINK_BODY_LIMIT)});
        app.post("1/links", large, StatusCode::PAYLOAD_TOO_LARGE)
            .await;
    }

    #[tokio::test]
    async fn notes_require_the_current_revision_and_stay_in_the_event_account() {
        let (app, pool) = fixture().await;
        let (event, _) = records(&pool).await;
        let path = format!("1/meeting-notes/{event}");
        let other = format!("2/meeting-notes/{event}");
        app.get(&path, StatusCode::NOT_FOUND).await;
        let first = app.put(&path, draft(0, "First"), StatusCode::OK).await;
        assert_eq!(first["rev"], 1);
        let conflict = app
            .put(&path, draft(0, "Duplicate"), StatusCode::CONFLICT)
            .await;
        assert_eq!(conflict["currentRev"], 1);
        let revised = app.put(&path, draft(1, "Revised"), StatusCode::OK).await;
        assert_eq!(revised["noteRef"], first["noteRef"]);
        assert_eq!(revised["rev"], 2);
        let stale = app
            .put(&path, draft(1, "Lost update"), StatusCode::CONFLICT)
            .await;
        assert_eq!(stale["currentRev"], 2);

        app.get(&other, StatusCode::NOT_FOUND).await;
        app.put(&other, draft(0, "Foreign"), StatusCode::NOT_FOUND)
            .await;
        let saved = app.get(&path, StatusCode::OK).await;
        assert_eq!(saved["eventRef"], event);
        assert_eq!(saved["noteRef"], first["noteRef"]);
        assert_eq!(saved["rev"], 2);
        assert_eq!(saved["updatedMs"], revised["updatedMs"]);
        assert_eq!(saved["agenda"], "Revised");
        assert_eq!(saved["decisions"], "Approved");
        assert_eq!(saved["lines"], draft(1, "Revised")["lines"]);
    }

    #[tokio::test]
    async fn invalid_drafts_leave_no_note() {
        let (app, pool) = fixture().await;
        let (event, mail) = records(&pool).await;
        let path = format!("1/meeting-notes/{event}");
        let mut duplicate = draft(0, "");
        duplicate["lines"] = json!([duplicate["lines"][0], duplicate["lines"][0]]);
        for body in [draft(-1, ""), duplicate, draft(0, &"ü".repeat(32769))] {
            app.put(&path, body, StatusCode::BAD_REQUEST).await;
        }
        app.put(
            &format!("1/meeting-notes/{mail}"),
            draft(0, ""),
            StatusCode::BAD_REQUEST,
        )
        .await;
        let missing_rev = json!({"agenda": "", "decisions": "", "lines": []});
        app.put(&path, missing_rev, StatusCode::UNPROCESSABLE_ENTITY)
            .await;
        app.put(
            &path,
            draft(0, &"x".repeat(NOTE_BODY_LIMIT)),
            StatusCode::PAYLOAD_TOO_LARGE,
        )
        .await;
        app.get(&path, StatusCode::NOT_FOUND).await;
    }

    #[tokio::test]
    async fn unreadable_note_data_is_not_returned_to_the_client() {
        let (app, pool) = fixture().await;
        let (event, _) = records(&pool).await;
        let path = format!("1/meeting-notes/{event}");
        app.put(&path, draft(0, "Private"), StatusCode::OK).await;
        // A valid JSON array can still contain an invalid NoteLine.
        sqlx::query(r#"UPDATE meeting_note SET lines = '["private line"]'"#)
            .execute(&pool)
            .await
            .unwrap();
        let error = app.get(&path, StatusCode::INTERNAL_SERVER_ERROR).await;
        assert_eq!(
            error,
            json!({"status": "error", "message": "Workspace storage error"})
        );
    }

    #[tokio::test]
    async fn radar_filters_by_local_day_status_limit_and_account() {
        let (app, pool) = fixture().await;
        let (_, mail) = records(&pool).await;
        for (kind, day, status) in [
            ("trial", "2027-01-05", "suggested"),
            ("renewal", "2027-01-03", "confirmed"),
            ("receipt", "2027-01-02", "suggested"),
            ("trial", "2027-01-04", "dismissed"),
            ("renewal", "2027-01-01", "confirmed"),
        ] {
            let item = RadarItem {
                mail_ref: mail.clone(),
                kind: kind.into(),
                item_key: day.into(),
                amount_minor: None,
                currency: None,
                due_day: Some(day.into()),
                source_span: ("body".into(), 0, 10),
                source_hash: "hash".into(),
                extractor_v: 1,
                status: status.into(),
                task_ref: None,
                rev: 0,
            };
            upsert_radar_item(&pool, &item).await.unwrap();
        }
        let query = "radar?from=2027-01-02&through=2027-01-05";
        let items = app.get(&format!("1/{query}"), StatusCode::OK).await;
        assert_eq!(items.as_array().unwrap().len(), 3);
        assert_eq!(items[0]["kind"], "receipt");
        assert_eq!(items[1]["kind"], "renewal");
        assert_eq!(items[2]["kind"], "trial");
        let limited = app.get(&format!("1/{query}&limit=1"), StatusCode::OK).await;
        assert_eq!(limited, json!([items[0]]));
        let empty = app.get(&format!("2/{query}"), StatusCode::OK).await;
        assert_eq!(empty, json!([]));
    }

    #[tokio::test]
    async fn radar_validates_ranges_and_defaults_on_first_read() {
        let (app, _) = fixture().await;
        for query in [
            "from=2027-02-29",
            "through=2027-2-01",
            "from=2027-02-01&through=2027-01-31",
            "limit=0",
            "limit=101",
            "limit=-1",
        ] {
            app.get(&format!("1/radar?{query}"), StatusCode::BAD_REQUEST)
                .await;
        }
        let empty = app.get("1/radar", StatusCode::OK).await;
        assert_eq!(empty, json!([]));
    }
}
