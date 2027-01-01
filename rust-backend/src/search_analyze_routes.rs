//! Analyze a search draft locally without opening an account or running a search.

use std::sync::Arc;

use axum::{
    extract::{DefaultBodyLimit, Path},
    routing::post,
    Json, Router,
};
use serde::Deserialize;

use crate::{
    error::AppError,
    mail_routes::MailAppState,
    search_analyze::{self, SearchAnalyzeResponse},
};

const MAX_QUERY_BYTES: usize = 2 * 1024;
// JSON can encode each ASCII byte as a six-byte Unicode escape.
const BODY_LIMIT: usize = 16 * 1024;

pub fn routes() -> Router<Arc<MailAppState>> {
    Router::new().route(
        "/api/search/{account_id}/analyze",
        post(analyze).layer(DefaultBodyLimit::max(BODY_LIMIT)),
    )
}

#[derive(Debug, Deserialize)]
struct SearchAnalyzeRequest {
    query: String,
    cursor_utf8: Option<usize>,
}

async fn analyze(
    Path(_account_id): Path<i64>,
    Json(body): Json<SearchAnalyzeRequest>,
) -> Result<Json<SearchAnalyzeResponse>, AppError> {
    let len = body.query.len();
    if len > MAX_QUERY_BYTES {
        return Err(AppError::BadRequest(format!(
            "Search query must be at most {MAX_QUERY_BYTES} bytes."
        )));
    }

    // Leave offsets inside a code point for the analyzer's invalid_cursor diagnostic.
    let cursor = body.cursor_utf8.unwrap_or(len).min(len);
    Ok(Json(search_analyze::analyze_search_query(
        &body.query,
        cursor,
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::{to_bytes, Body},
        http::{header, Request, StatusCode},
        response::Response,
    };
    use serde_json::{json, Value};
    use tower::ServiceExt;

    use crate::{db::AppState, imap_session::ImapState, search_analyze::QueryTokenKind};

    const URI: &str = "/api/search/42/analyze";

    async fn send(uri: &str, body: impl Into<Body>) -> Response {
        let dir = tempfile::tempdir().unwrap();
        let db = AppState::initialize(Some(dir.path().to_path_buf()))
            .await
            .unwrap();
        let app = routes().with_state(Arc::new(MailAppState {
            _db: Arc::new(db),
            imap: Arc::new(ImapState::new()),
            sync_locks: Default::default(),
        }));
        let request = Request::post(uri)
            .header(header::CONTENT_TYPE, "application/json")
            .body(body.into())
            .unwrap();
        app.oneshot(request).await.unwrap()
    }

    async fn analysis(payload: Value) -> SearchAnalyzeResponse {
        let response = send(URI, payload.to_string()).await;
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn rejects_invalid_account_id_and_malformed_requests() {
        let response = send("/api/search/abc/analyze", r#"{"query":"fr"}"#).await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert_eq!(send(URI, "{").await.status(), StatusCode::BAD_REQUEST);
        for payload in [
            json!({}),
            json!({ "query": 42 }),
            json!({ "query": "fr", "cursor_utf8": -1 }),
            json!({ "query": "fr", "cursor_utf8": "2" }),
        ] {
            let response = send(URI, payload.to_string()).await;
            assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
        }
    }

    #[tokio::test]
    async fn accepts_empty_and_incomplete_drafts() {
        let empty = analysis(json!({ "query": "" })).await;
        assert!(empty.tokens.is_empty());
        assert!(!empty.suggestions.is_empty());

        let incomplete = analysis(json!({ "query": "from:" })).await;
        assert_eq!(incomplete.diagnostics[0].code, "missing_value");
    }

    #[tokio::test]
    async fn limits_decoded_query_by_utf8_bytes() {
        let query = "ş".repeat(1024);
        let result = analysis(json!({ "query": query })).await;
        assert_eq!(result.tokens[0].end, 2048);

        let payload = json!({ "query": format!("{query}x") });
        let response = send(URI, payload.to_string()).await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let error: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(error["status"], "error");
    }

    #[tokio::test]
    async fn rejects_oversized_body_even_with_a_short_query() {
        let mut body = json!({ "query": "fr" }).to_string();
        body.push_str(&" ".repeat(BODY_LIMIT));
        let response = send(URI, body).await;
        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[tokio::test]
    async fn defaults_and_clamps_cursor_to_end_of_draft() {
        let query = "İş fr";
        for payload in [
            json!({ "query": query }),
            json!({ "query": query, "cursor_utf8": null }),
            json!({ "query": query, "cursor_utf8": usize::MAX }),
        ] {
            let result = analysis(payload).await;
            assert!(result.diagnostics.is_empty());
            let suggestion = &result.suggestions[0];
            assert_eq!(suggestion.insert, "from:");
            assert_eq!(
                (suggestion.start, suggestion.end),
                ("İş ".len(), query.len())
            );
        }
    }

    #[tokio::test]
    async fn passes_through_byte_offsets_and_cursor_diagnostics() {
        let query = "İş froops";
        let result = analysis(json!({ "query": query, "cursor_utf8": "İş fr".len() })).await;
        assert_eq!(result.suggestions[0].insert, "from:");
        assert_eq!(result.suggestions[0].end, query.len());

        let result = analysis(json!({ "query": query, "cursor_utf8": 1 })).await;
        assert_eq!(result.diagnostics[0].code, "invalid_cursor");
        assert!(result.suggestions.is_empty());
    }

    #[tokio::test]
    async fn preserves_quoted_literals_and_original_ranges() {
        let query = r#"  "from:ali" "NOT" "-is:starred"  "#;
        let result = analysis(json!({ "query": query, "cursor_utf8": 5 })).await;
        assert!(result.diagnostics.is_empty());
        assert!(result.suggestions.is_empty());
        assert_eq!(result.positive_terms, ["from:ali", "NOT", "-is:starred"]);
        assert_eq!(result.tokens.len(), 3);
        for token in result.tokens {
            assert_eq!(token.kind, QueryTokenKind::Term);
            assert!(!token.negated);
            assert_eq!(&query[token.value_start..token.value_end], token.value);
        }
    }
}
