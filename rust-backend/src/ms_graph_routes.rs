//! Read-only Microsoft Graph v1.0 mail routes for guvercin.
//!
//! Exposes mail folder listing, delta-sync cursor handling, message metadata
//! and MIME fetch endpoints, plus offline validation and payload-parsing
//! endpoints backed by `crate::ms_graph_client`.
//!
//! Security guarantees:
//! - Access tokens are wrapped in `Zeroizing<String>`, validated as printable
//!   ASCII without whitespace, never logged, and never echoed in errors.
//! - Delegated OAuth scopes are strictly parsed and checked against each
//!   operation (for example, rejecting Outlook IMAP scopes or `Mail.ReadBasic`
//!   for raw MIME `$value` fetches).
//! - Continuation and delta cursor URLs must pass `GraphLink::parse`
//!   (`https://graph.microsoft.com/v1.0/...` only) and are never echoed in
//!   error responses.
//! - Every response carries `Cache-Control: no-store`.

use std::sync::Arc;

use axum::{
    extract::DefaultBodyLimit,
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use base64::{prelude::BASE64_STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;
use zeroize::Zeroizing;

use crate::{
    mail_routes::MailAppState,
    ms_graph_client::{
        GraphChange, GraphClient, GraphCursor, GraphDeltaPage, GraphEmailAddress, GraphError,
        GraphLink, GraphMailFolder, GraphMessageSummary, GraphPage, GraphRecipient,
    },
};

const CONTROL_BODY_LIMIT: usize = 32 * 1024;
const PAYLOAD_BODY_LIMIT: usize = 2 * 1024 * 1024;

const MAX_TOKEN_BYTES: usize = 8192;
const MAX_RESOURCE_ID_BYTES: usize = 512;
const MAX_CURSOR_BYTES: usize = 4096;
const MAX_SCOPE_COUNT: usize = 64;
const MAX_SCOPE_BYTES: usize = 256;
const DEFAULT_MIME_MAX_BYTES: usize = 10 * 1024 * 1024;
const HARD_MIME_MAX_BYTES: usize = 25 * 1024 * 1024;
const GRAPH_SCOPE_PREFIX: &str = "https://graph.microsoft.com/";

pub fn routes() -> Router<Arc<MailAppState>> {
    router()
}

fn router<S: Clone + Send + Sync + 'static>() -> Router<S> {
    Router::new()
        .route(
            "/api/ms-graph/validate",
            post(validate_inputs).layer(DefaultBodyLimit::max(CONTROL_BODY_LIMIT)),
        )
        .route(
            "/api/ms-graph/folders",
            post(list_folders).layer(DefaultBodyLimit::max(CONTROL_BODY_LIMIT)),
        )
        .route(
            "/api/ms-graph/folders/parse",
            post(parse_folders).layer(DefaultBodyLimit::max(PAYLOAD_BODY_LIMIT)),
        )
        .route(
            "/api/ms-graph/delta",
            post(delta_sync).layer(DefaultBodyLimit::max(CONTROL_BODY_LIMIT)),
        )
        .route(
            "/api/ms-graph/delta/parse",
            post(parse_delta).layer(DefaultBodyLimit::max(PAYLOAD_BODY_LIMIT)),
        )
        .route(
            "/api/ms-graph/messages/fetch",
            post(fetch_message).layer(DefaultBodyLimit::max(CONTROL_BODY_LIMIT)),
        )
        .route(
            "/api/ms-graph/messages/parse",
            post(parse_message).layer(DefaultBodyLimit::max(PAYLOAD_BODY_LIMIT)),
        )
        .layer(axum::middleware::map_response(no_store))
}

async fn no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/* ─── Structured error responses ─────────────────────────────────── */

#[derive(Debug)]
struct GraphRouteError {
    status: StatusCode,
    code: &'static str,
    message: String,
    requires_full_sync: bool,
    retry_after_secs: Option<u64>,
    upstream_status: Option<u16>,
    required_scopes: Option<Vec<&'static str>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GraphErrorBody {
    status: &'static str,
    code: &'static str,
    message: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    requires_full_sync: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    retry_after_secs: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    upstream_status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    required_scopes: Option<Vec<&'static str>>,
}

impl GraphRouteError {
    fn bad_request(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code,
            message: message.into(),
            requires_full_sync: false,
            retry_after_secs: None,
            upstream_status: None,
            required_scopes: None,
        }
    }

    fn insufficient_scope(operation: GraphOperation) -> Self {
        Self {
            status: StatusCode::FORBIDDEN,
            code: "insufficient_scope",
            message: format!(
                "Granted Microsoft Graph scopes do not satisfy {}.",
                operation.as_str()
            ),
            requires_full_sync: false,
            retry_after_secs: None,
            upstream_status: None,
            required_scopes: Some(operation.accepted_scopes().to_vec()),
        }
    }

    fn from_graph(err: GraphError, client_supplied_payload: bool) -> Self {
        match err {
            GraphError::InvalidUrl => Self::bad_request(
                "invalid_cursor_url",
                "Cursor URL must be an unmodified https://graph.microsoft.com/v1.0/ endpoint.",
            ),
            GraphError::InvalidId => Self::bad_request(
                "invalid_resource_id",
                "Microsoft Graph resource ID must be non-empty, not '.' or '..', and free of control characters.",
            ),
            GraphError::InvalidToken => Self::bad_request(
                "invalid_token",
                "Microsoft Graph access token must be non-empty printable ASCII without whitespace.",
            ),
            GraphError::Transport(_) => Self {
                status: StatusCode::BAD_GATEWAY,
                code: "upstream_transport_error",
                message: "Failed to reach Microsoft Graph over HTTPS.".into(),
                requires_full_sync: false,
                retry_after_secs: None,
                upstream_status: None,
                required_scopes: None,
            },
            GraphError::Http(code) => match code.as_u16() {
                401 => Self {
                    status: StatusCode::UNAUTHORIZED,
                    code: "upstream_unauthorized",
                    message: "Microsoft Graph rejected the access token.".into(),
                    requires_full_sync: false,
                    retry_after_secs: None,
                    upstream_status: Some(401),
                    required_scopes: None,
                },
                403 => Self {
                    status: StatusCode::FORBIDDEN,
                    code: "upstream_forbidden",
                    message: "Microsoft Graph denied access; check granted delegated scopes."
                        .into(),
                    requires_full_sync: false,
                    retry_after_secs: None,
                    upstream_status: Some(403),
                    required_scopes: None,
                },
                404 => Self {
                    status: StatusCode::NOT_FOUND,
                    code: "resource_not_found",
                    message: "Microsoft Graph resource was not found.".into(),
                    requires_full_sync: false,
                    retry_after_secs: None,
                    upstream_status: Some(404),
                    required_scopes: None,
                },
                410 => Self {
                    status: StatusCode::GONE,
                    code: "cursor_expired",
                    message:
                        "Microsoft Graph delta cursor has expired; a full folder sync is required."
                            .into(),
                    requires_full_sync: true,
                    retry_after_secs: None,
                    upstream_status: Some(410),
                    required_scopes: None,
                },
                upstream => Self {
                    status: StatusCode::BAD_GATEWAY,
                    code: "upstream_http_error",
                    message: format!("Microsoft Graph returned HTTP {upstream}."),
                    requires_full_sync: false,
                    retry_after_secs: None,
                    upstream_status: Some(upstream),
                    required_scopes: None,
                },
            },
            GraphError::RateLimited(limit) => {
                let status = match limit.status.as_u16() {
                    429 => StatusCode::TOO_MANY_REQUESTS,
                    503 => StatusCode::SERVICE_UNAVAILABLE,
                    _ => StatusCode::TOO_MANY_REQUESTS,
                };
                Self {
                    status,
                    code: "rate_limited",
                    message: "Microsoft Graph throttled the request; retry after cooldown.".into(),
                    requires_full_sync: false,
                    retry_after_secs: limit.retry_after.map(|d| d.as_secs()),
                    upstream_status: Some(limit.status.as_u16()),
                    required_scopes: None,
                }
            }
            GraphError::TooLarge => Self {
                status: StatusCode::BAD_GATEWAY,
                code: "upstream_response_too_large",
                message: "Microsoft Graph response exceeded the maximum allowed size.".into(),
                requires_full_sync: false,
                retry_after_secs: None,
                upstream_status: None,
                required_scopes: None,
            },
            GraphError::InvalidResponse => Self {
                status: if client_supplied_payload {
                    StatusCode::UNPROCESSABLE_ENTITY
                } else {
                    StatusCode::BAD_GATEWAY
                },
                code: "invalid_graph_response",
                message: "Microsoft Graph payload failed schema or cursor validation.".into(),
                requires_full_sync: false,
                retry_after_secs: None,
                upstream_status: None,
                required_scopes: None,
            },
        }
    }
}

impl IntoResponse for GraphRouteError {
    fn into_response(self) -> Response {
        let retry_after = self.retry_after_secs;
        let body = GraphErrorBody {
            status: "error",
            code: self.code,
            message: self.message,
            requires_full_sync: self.requires_full_sync,
            retry_after_secs: self.retry_after_secs,
            upstream_status: self.upstream_status,
            required_scopes: self.required_scopes,
        };
        let mut response = (self.status, Json(body)).into_response();
        if let Some(secs) = retry_after {
            if let Ok(value) = HeaderValue::from_str(&secs.to_string()) {
                response.headers_mut().insert(header::RETRY_AFTER, value);
            }
        }
        response
    }
}

/* ─── Scope, token, ID, and cursor validation ────────────────────── */

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum GraphOperation {
    ListFolders,
    DeltaSync,
    FetchMessage,
    FetchMessageMime,
}

impl GraphOperation {
    fn as_str(self) -> &'static str {
        match self {
            Self::ListFolders => "list_folders",
            Self::DeltaSync => "delta_sync",
            Self::FetchMessage => "fetch_message",
            Self::FetchMessageMime => "fetch_message_mime",
        }
    }

    fn accepted_scopes(self) -> &'static [&'static str] {
        match self {
            Self::ListFolders | Self::DeltaSync | Self::FetchMessage => {
                &["Mail.Read", "Mail.ReadBasic", "Mail.ReadWrite"]
            }
            // Raw MIME `$value` requires full Mail.Read or Mail.ReadWrite (not Mail.ReadBasic).
            Self::FetchMessageMime => &["Mail.Read", "Mail.ReadWrite"],
        }
    }
}

fn validate_access_token(token: &str) -> Result<(), GraphRouteError> {
    if token.is_empty()
        || token.len() > MAX_TOKEN_BYTES
        || !token.bytes().all(|byte| byte.is_ascii_graphic())
    {
        return Err(GraphRouteError::from_graph(GraphError::InvalidToken, true));
    }
    Ok(())
}

fn validate_resource_id(id: &str) -> Result<(), GraphRouteError> {
    if id.trim().is_empty()
        || id.len() > MAX_RESOURCE_ID_BYTES
        || matches!(id, "." | "..")
        || id.chars().any(char::is_control)
    {
        return Err(GraphRouteError::from_graph(GraphError::InvalidId, true));
    }
    Ok(())
}

fn parse_cursor_link(raw: &str) -> Result<GraphLink, GraphRouteError> {
    if raw.is_empty() || raw.len() > MAX_CURSOR_BYTES {
        return Err(GraphRouteError::from_graph(GraphError::InvalidUrl, true));
    }
    GraphLink::parse(raw).map_err(|e| GraphRouteError::from_graph(e, true))
}

fn classify_cursor_hint(link: &GraphLink) -> Option<DeltaCursorKind> {
    let url = Url::parse(link.as_str()).ok()?;
    let mut has_delta = false;
    let mut has_skip = false;
    for (key, _) in url.query_pairs() {
        if key.eq_ignore_ascii_case("$deltatoken") {
            has_delta = true;
        } else if key.eq_ignore_ascii_case("$skiptoken") {
            has_skip = true;
        }
    }
    match (has_delta, has_skip) {
        (true, false) => Some(DeltaCursorKind::Delta),
        (false, true) => Some(DeltaCursorKind::Next),
        _ => None,
    }
}

fn normalize_single_scope(raw: &str) -> Result<String, GraphRouteError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_SCOPE_BYTES
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'/' | b'-'))
    {
        return Err(GraphRouteError::bad_request(
            "invalid_scope",
            "OAuth scope contains invalid characters or exceeds length limits.",
        ));
    }

    if trimmed.contains("://") {
        let lower = trimmed.to_ascii_lowercase();
        if let Some(rest) = lower.strip_prefix(GRAPH_SCOPE_PREFIX) {
            if rest.is_empty() || rest.contains('/') {
                return Err(GraphRouteError::bad_request(
                    "invalid_scope",
                    "Microsoft Graph scope URI must specify a single permission name.",
                ));
            }
            let suffix = &trimmed[GRAPH_SCOPE_PREFIX.len()..];
            return Ok(suffix.to_owned());
        }
        return Err(GraphRouteError::bad_request(
            "wrong_scope_resource",
            "Scope URI targets a resource other than https://graph.microsoft.com/.",
        ));
    }

    if trimmed.contains('/') || trimmed.contains(':') {
        return Err(GraphRouteError::bad_request(
            "invalid_scope",
            "Short Microsoft Graph scope names must not contain '/' or ':'.",
        ));
    }

    Ok(trimmed.to_owned())
}

fn parse_and_validate_scopes(scopes: &[String]) -> Result<Vec<String>, GraphRouteError> {
    if scopes.is_empty() || scopes.len() > MAX_SCOPE_COUNT {
        return Err(GraphRouteError::bad_request(
            "invalid_scope",
            format!("scopes must contain between 1 and {MAX_SCOPE_COUNT} entries."),
        ));
    }
    let mut normalized = Vec::with_capacity(scopes.len());
    for scope in scopes {
        let item = normalize_single_scope(scope)?;
        if !normalized
            .iter()
            .any(|existing: &String| existing.eq_ignore_ascii_case(&item))
        {
            normalized.push(item);
        }
    }
    Ok(normalized)
}

fn enforce_scopes(
    scopes: Option<&[String]>,
    operation: GraphOperation,
) -> Result<(), GraphRouteError> {
    let Some(raw_scopes) = scopes else {
        return Ok(());
    };
    let normalized = parse_and_validate_scopes(raw_scopes)?;
    let accepted = operation.accepted_scopes();
    let satisfied = normalized
        .iter()
        .any(|granted| accepted.iter().any(|req| granted.eq_ignore_ascii_case(req)));
    if !satisfied {
        return Err(GraphRouteError::insufficient_scope(operation));
    }
    Ok(())
}

fn validate_mime_max_bytes(max_bytes: Option<usize>) -> Result<usize, GraphRouteError> {
    let resolved = max_bytes.unwrap_or(DEFAULT_MIME_MAX_BYTES);
    if !(1..=HARD_MIME_MAX_BYTES).contains(&resolved) {
        return Err(GraphRouteError::bad_request(
            "invalid_max_bytes",
            format!("maxMimeBytes must be between 1 and {HARD_MIME_MAX_BYTES}."),
        ));
    }
    Ok(resolved)
}

fn build_client(token: &str) -> Result<GraphClient, GraphRouteError> {
    validate_access_token(token)?;
    GraphClient::new(token).map_err(|e| GraphRouteError::from_graph(e, true))
}

/* ─── Serializable DTOs for ms_graph_client types ────────────────── */

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FolderDto {
    id: String,
    display_name: String,
    parent_folder_id: Option<String>,
    total_item_count: u32,
    unread_item_count: u32,
    child_folder_count: Option<u32>,
    well_known_name: Option<String>,
    role: Option<String>,
}

impl From<GraphMailFolder> for FolderDto {
    fn from(folder: GraphMailFolder) -> Self {
        let role = folder.role().map(str::to_owned);
        Self {
            id: folder.id,
            display_name: folder.display_name,
            parent_folder_id: folder.parent_folder_id,
            total_item_count: folder.total_item_count,
            unread_item_count: folder.unread_item_count,
            child_folder_count: folder.child_folder_count,
            well_known_name: folder.well_known_name,
            role,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FolderPageResponse {
    folders: Vec<FolderDto>,
    next_link: Option<String>,
    delta_link: Option<String>,
    has_more: bool,
}

impl From<GraphPage<GraphMailFolder>> for FolderPageResponse {
    fn from(page: GraphPage<GraphMailFolder>) -> Self {
        let next_link = page.next_link.map(|link| link.as_str().to_owned());
        let delta_link = page.delta_link.map(|link| link.as_str().to_owned());
        let has_more = next_link.is_some();
        Self {
            folders: page.value.into_iter().map(FolderDto::from).collect(),
            next_link,
            delta_link,
            has_more,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EmailAddressDto {
    name: Option<String>,
    address: Option<String>,
}

impl From<GraphEmailAddress> for EmailAddressDto {
    fn from(addr: GraphEmailAddress) -> Self {
        Self {
            name: addr.name,
            address: addr.address,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecipientDto {
    email_address: EmailAddressDto,
}

impl From<GraphRecipient> for RecipientDto {
    fn from(recipient: GraphRecipient) -> Self {
        Self {
            email_address: EmailAddressDto::from(recipient.email_address),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MessageSummaryDto {
    id: String,
    internet_message_id: Option<String>,
    conversation_id: Option<String>,
    subject: Option<String>,
    from: Option<RecipientDto>,
    to_recipients: Option<Vec<RecipientDto>>,
    received_date_time: Option<String>,
    is_read: Option<bool>,
    has_attachments: Option<bool>,
    body_preview: Option<String>,
}

impl From<GraphMessageSummary> for MessageSummaryDto {
    fn from(message: GraphMessageSummary) -> Self {
        Self {
            id: message.id,
            internet_message_id: message.internet_message_id,
            conversation_id: message.conversation_id,
            subject: message.subject,
            from: message.from.map(RecipientDto::from),
            to_recipients: message
                .to_recipients
                .map(|list| list.into_iter().map(RecipientDto::from).collect()),
            received_date_time: message.received_date_time,
            is_read: message.is_read,
            has_attachments: message.has_attachments,
            body_preview: message.body_preview,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum DeltaCursorKind {
    Next,
    Delta,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeltaCursorDto {
    kind: DeltaCursorKind,
    url: String,
    has_more: bool,
}

impl From<GraphCursor> for DeltaCursorDto {
    fn from(cursor: GraphCursor) -> Self {
        match cursor {
            GraphCursor::Next(link) => Self {
                kind: DeltaCursorKind::Next,
                url: link.as_str().to_owned(),
                has_more: true,
            },
            GraphCursor::Delta(link) => Self {
                kind: DeltaCursorKind::Delta,
                url: link.as_str().to_owned(),
                has_more: false,
            },
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum DeltaChangeDto {
    Upsert { message: MessageSummaryDto },
    Removed { id: String, reason: Option<String> },
}

impl From<GraphChange<GraphMessageSummary>> for DeltaChangeDto {
    fn from(change: GraphChange<GraphMessageSummary>) -> Self {
        match change {
            GraphChange::Upsert(message) => Self::Upsert {
                message: MessageSummaryDto::from(message),
            },
            GraphChange::Removed { id, reason } => Self::Removed { id, reason },
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeltaPageResponse {
    changes: Vec<DeltaChangeDto>,
    upsert_count: usize,
    removed_count: usize,
    cursor: DeltaCursorDto,
}

impl From<GraphDeltaPage<GraphMessageSummary>> for DeltaPageResponse {
    fn from(page: GraphDeltaPage<GraphMessageSummary>) -> Self {
        let mut upsert_count = 0;
        let mut removed_count = 0;
        let changes = page
            .changes
            .into_iter()
            .map(|change| {
                match &change {
                    GraphChange::Upsert(_) => upsert_count += 1,
                    GraphChange::Removed { .. } => removed_count += 1,
                }
                DeltaChangeDto::from(change)
            })
            .collect();
        Self {
            changes,
            upsert_count,
            removed_count,
            cursor: DeltaCursorDto::from(page.cursor),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ValidateInputsResponse {
    valid: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    token_valid: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    normalized_scopes: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    operation: Option<GraphOperation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cursor_valid: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cursor_kind_hint: Option<DeltaCursorKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    resource_id_valid: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    well_known_role: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct FetchMessageResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<MessageSummaryDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mime_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mime_bytes: Option<usize>,
}

/* ─── Request payloads ───────────────────────────────────────────── */

/// Do not derive `Debug`: may contain an access token and continuation cursor.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ValidateInputsRequest {
    access_token: Option<Zeroizing<String>>,
    scopes: Option<Vec<String>>,
    operation: Option<GraphOperation>,
    cursor_url: Option<String>,
    resource_id: Option<String>,
}

/// Do not derive `Debug`: holds a sensitive delegated access token.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListFoldersRequest {
    access_token: Zeroizing<String>,
    parent_id: Option<String>,
    folder_id: Option<String>,
    next_link: Option<String>,
    scopes: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ParsePayloadRequest {
    payload: Value,
}

/// Do not derive `Debug`: holds a sensitive delegated access token and cursor.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeltaSyncRequest {
    access_token: Zeroizing<String>,
    folder_id: Option<String>,
    cursor_url: Option<String>,
    scopes: Option<Vec<String>>,
}

/// Do not derive `Debug`: holds a sensitive delegated access token.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FetchMessageRequest {
    access_token: Zeroizing<String>,
    message_id: String,
    #[serde(default)]
    include_mime: bool,
    max_mime_bytes: Option<usize>,
    scopes: Option<Vec<String>>,
}

/* ─── Handlers ───────────────────────────────────────────────────── */

async fn validate_inputs(
    Json(body): Json<ValidateInputsRequest>,
) -> Result<Json<ValidateInputsResponse>, GraphRouteError> {
    if body.access_token.is_none()
        && body.scopes.is_none()
        && body.cursor_url.is_none()
        && body.resource_id.is_none()
    {
        return Err(GraphRouteError::bad_request(
            "empty_validation_request",
            "Provide at least one of accessToken, scopes, cursorUrl, or resourceId.",
        ));
    }

    let token_valid = match body.access_token.as_ref() {
        Some(token) => {
            validate_access_token(token.as_str())?;
            Some(true)
        }
        None => None,
    };

    let normalized_scopes = match body.scopes.as_deref() {
        Some(scopes) => {
            let normalized = parse_and_validate_scopes(scopes)?;
            if let Some(op) = body.operation {
                enforce_scopes(Some(scopes), op)?;
            }
            Some(normalized)
        }
        None => None,
    };

    let (cursor_valid, cursor_kind_hint) = match body.cursor_url.as_deref() {
        Some(raw) => {
            let link = parse_cursor_link(raw)?;
            (Some(true), classify_cursor_hint(&link))
        }
        None => (None, None),
    };

    let (resource_id_valid, well_known_role) = match body.resource_id.as_deref() {
        Some(id) => {
            validate_resource_id(id)?;
            (
                Some(true),
                GraphMailFolder::well_known_role(id).map(str::to_owned),
            )
        }
        None => (None, None),
    };

    Ok(Json(ValidateInputsResponse {
        valid: true,
        token_valid,
        normalized_scopes,
        operation: body.operation,
        cursor_valid,
        cursor_kind_hint,
        resource_id_valid,
        well_known_role,
    }))
}

async fn list_folders(
    Json(body): Json<ListFoldersRequest>,
) -> Result<Json<FolderPageResponse>, GraphRouteError> {
    enforce_scopes(body.scopes.as_deref(), GraphOperation::ListFolders)?;

    let mode_count = usize::from(body.parent_id.is_some())
        + usize::from(body.folder_id.is_some())
        + usize::from(body.next_link.is_some());
    if mode_count > 1 {
        return Err(GraphRouteError::bad_request(
            "ambiguous_folder_query",
            "Specify at most one of parentId, folderId, or nextLink.",
        ));
    }

    if let Some(ref parent_id) = body.parent_id {
        validate_resource_id(parent_id)?;
    }
    if let Some(ref folder_id) = body.folder_id {
        validate_resource_id(folder_id)?;
    }
    let next_link = body
        .next_link
        .as_deref()
        .map(parse_cursor_link)
        .transpose()?;

    let client = build_client(body.access_token.as_str())?;

    if let Some(link) = next_link {
        let page = client
            .next_page::<GraphMailFolder>(&link)
            .await
            .map_err(|e| GraphRouteError::from_graph(e, false))?;
        return Ok(Json(FolderPageResponse::from(page)));
    }

    if let Some(folder_id) = body.folder_id {
        let folder = client
            .get_folder(&folder_id)
            .await
            .map_err(|e| GraphRouteError::from_graph(e, false))?;
        return Ok(Json(FolderPageResponse {
            folders: vec![FolderDto::from(folder)],
            next_link: None,
            delta_link: None,
            has_more: false,
        }));
    }

    let page = client
        .list_folders(body.parent_id.as_deref())
        .await
        .map_err(|e| GraphRouteError::from_graph(e, false))?;
    Ok(Json(FolderPageResponse::from(page)))
}

async fn parse_folders(
    Json(body): Json<ParsePayloadRequest>,
) -> Result<Json<FolderPageResponse>, GraphRouteError> {
    let page: GraphPage<GraphMailFolder> = serde_json::from_value(body.payload)
        .map_err(|_| GraphRouteError::from_graph(GraphError::InvalidResponse, true))?;
    Ok(Json(FolderPageResponse::from(page)))
}

async fn delta_sync(
    Json(body): Json<DeltaSyncRequest>,
) -> Result<Json<DeltaPageResponse>, GraphRouteError> {
    enforce_scopes(body.scopes.as_deref(), GraphOperation::DeltaSync)?;

    match (body.folder_id, body.cursor_url) {
        (Some(_), Some(_)) => Err(GraphRouteError::bad_request(
            "ambiguous_delta_target",
            "Specify either folderId to start a delta sync or cursorUrl to resume, not both.",
        )),
        (None, None) => Err(GraphRouteError::bad_request(
            "missing_delta_target",
            "Specify either folderId or cursorUrl.",
        )),
        (Some(folder_id), None) => {
            validate_resource_id(&folder_id)?;
            let client = build_client(body.access_token.as_str())?;
            let page = client
                .message_delta(&folder_id)
                .await
                .map_err(|e| GraphRouteError::from_graph(e, false))?;
            Ok(Json(DeltaPageResponse::from(page)))
        }
        (None, Some(cursor_raw)) => {
            let link = parse_cursor_link(&cursor_raw)?;
            let client = build_client(body.access_token.as_str())?;
            let page = client
                .resume_message_delta(&link)
                .await
                .map_err(|e| GraphRouteError::from_graph(e, false))?;
            Ok(Json(DeltaPageResponse::from(page)))
        }
    }
}

async fn parse_delta(
    Json(body): Json<ParsePayloadRequest>,
) -> Result<Json<DeltaPageResponse>, GraphRouteError> {
    let page: GraphDeltaPage<GraphMessageSummary> = serde_json::from_value(body.payload)
        .map_err(|_| GraphRouteError::from_graph(GraphError::InvalidResponse, true))?;
    Ok(Json(DeltaPageResponse::from(page)))
}

async fn fetch_message(
    Json(body): Json<FetchMessageRequest>,
) -> Result<Json<FetchMessageResponse>, GraphRouteError> {
    let operation = if body.include_mime {
        GraphOperation::FetchMessageMime
    } else {
        GraphOperation::FetchMessage
    };
    enforce_scopes(body.scopes.as_deref(), operation)?;
    validate_resource_id(&body.message_id)?;
    let max_mime_bytes = if body.include_mime {
        Some(validate_mime_max_bytes(body.max_mime_bytes)?)
    } else if body.max_mime_bytes.is_some() {
        return Err(GraphRouteError::bad_request(
            "unexpected_max_mime_bytes",
            "maxMimeBytes is only valid when includeMime is true.",
        ));
    } else {
        None
    };

    let client = build_client(body.access_token.as_str())?;

    if let Some(limit) = max_mime_bytes {
        let raw = client
            .fetch_message_mime(&body.message_id, limit)
            .await
            .map_err(|e| GraphRouteError::from_graph(e, false))?;
        let mime_bytes = raw.len();
        return Ok(Json(FetchMessageResponse {
            message: None,
            mime_base64: Some(BASE64_STANDARD.encode(&raw)),
            mime_bytes: Some(mime_bytes),
        }));
    }

    let message = client
        .fetch_message(&body.message_id)
        .await
        .map_err(|e| GraphRouteError::from_graph(e, false))?;
    Ok(Json(FetchMessageResponse {
        message: Some(MessageSummaryDto::from(message)),
        mime_base64: None,
        mime_bytes: None,
    }))
}

async fn parse_message(
    Json(body): Json<ParsePayloadRequest>,
) -> Result<Json<MessageSummaryDto>, GraphRouteError> {
    let message: GraphMessageSummary = serde_json::from_value(body.payload)
        .map_err(|_| GraphRouteError::from_graph(GraphError::InvalidResponse, true))?;
    Ok(Json(MessageSummaryDto::from(message)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ms_graph_client::GraphRateLimit;
    use axum::{
        body::{to_bytes, Body},
        http::Request,
    };
    use serde_json::json;
    use std::time::Duration;
    use tower::ServiceExt;

    const NEXT_CURSOR: &str = "https://graph.microsoft.com/v1.0/me/mailFolders/AQ==/messages/delta?$skiptoken=A%2fb%2B+c%3D";
    const DELTA_CURSOR: &str =
        "https://graph.microsoft.com/v1.0/me/mailfolders('AQ==')/messages/delta?$deltatoken=abc%3D";

    fn test_app() -> Router {
        router::<()>().with_state(())
    }

    async fn post_json(path: &str, body: Value) -> (StatusCode, Value) {
        let app = test_app();
        let request = Request::post(format!("/api/ms-graph/{path}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let response = app.oneshot(request).await.unwrap();
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 2 * 1024 * 1024)
            .await
            .unwrap();
        let json = serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()));
        (status, json)
    }

    #[tokio::test]
    async fn validate_checks_tokens_scopes_cursors_and_well_known_folder_roles() {
        let (status, body) = post_json(
            "validate",
            json!({
                "accessToken": "opaque-graph-token-123",
                "scopes": ["openid", "https://graph.microsoft.com/Mail.Read", "mail.read"],
                "operation": "fetch_message_mime",
                "cursorUrl": DELTA_CURSOR,
                "resourceId": "sentItems"
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["valid"], true);
        assert_eq!(body["tokenValid"], true);
        assert_eq!(body["normalizedScopes"], json!(["openid", "Mail.Read"]));
        assert_eq!(body["cursorValid"], true);
        assert_eq!(body["cursorKindHint"], "delta");
        assert_eq!(body["resourceIdValid"], true);
        assert_eq!(body["wellKnownRole"], "sent");
        assert!(!body.to_string().contains("opaque-graph-token-123"));
        assert!(!body.to_string().contains("abc%3D"));

        let (status, body) = post_json("validate", json!({"cursorUrl": NEXT_CURSOR})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["cursorKindHint"], "next");
    }

    #[tokio::test]
    async fn rejects_bad_tokens_wrong_resource_scopes_and_insufficient_scopes_without_leaking_secrets(
    ) {
        let bad_secret = "secret-token\r\nX-Injected: yes";
        let (status, body) = post_json("validate", json!({"accessToken": bad_secret})).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["status"], "error");
        assert_eq!(body["code"], "invalid_token");
        assert!(!body.to_string().contains("secret-token"));

        // Outlook IMAP scope is NOT a Microsoft Graph scope.
        let (status, body) = post_json(
            "validate",
            json!({
                "scopes": ["https://outlook.office.com/IMAP.AccessAsUser.All"],
                "operation": "list_folders"
            }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "wrong_scope_resource");

        // Mail.ReadBasic is valid for metadata/delta, but insufficient for raw MIME `$value`.
        let (status, body) = post_json(
            "validate",
            json!({
                "scopes": ["Mail.ReadBasic"],
                "operation": "fetch_message"
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["valid"], true);

        // Short scope names with unexpected slashes/colons are rejected.
        let (status, body) = post_json(
            "validate",
            json!({
                "scopes": ["Mail.Read/extra"],
                "operation": "list_folders"
            }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "invalid_scope");

        let (status, body) = post_json(
            "messages/fetch",
            json!({
                "accessToken": "valid-secret-token",
                "messageId": "AQ+/==",
                "includeMime": true,
                "scopes": ["Mail.ReadBasic"]
            }),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(body["status"], "error");
        assert_eq!(body["code"], "insufficient_scope");
        assert_eq!(
            body["requiredScopes"],
            json!(["Mail.Read", "Mail.ReadWrite"])
        );
        assert!(!body.to_string().contains("valid-secret-token"));
    }

    #[tokio::test]
    async fn rejects_untrusted_cursor_urls_and_invalid_resource_ids_before_network() {
        for bad_cursor in [
            "",
            "http://graph.microsoft.com/v1.0/me/mailFolders",
            "https://graph.microsoft.com.evil.example/v1.0/me/mailFolders?$deltatoken=secret-cursor-val",
            "https://127.0.0.1/v1.0/me/mailFolders",
            "https://169.254.169.254/v1.0/me/mailFolders",
            "https://graph.microsoft.com/beta/me/mailFolders",
            "https://graph.microsoft.com/v1.0/../beta/me",
            "https://graph.microsoft.com/v1.0/me/mailFolders#frag",
            "https://user:pass@graph.microsoft.com/v1.0/me/mailFolders",
        ] {
            let (status, body) = post_json(
                "delta",
                json!({
                    "accessToken": "valid-token",
                    "cursorUrl": bad_cursor,
                    "scopes": ["Mail.Read"]
                }),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{bad_cursor}");
            assert_eq!(body["code"], "invalid_cursor_url");
            assert!(!body.to_string().contains("valid-token"));
            assert!(!body.to_string().contains("secret-cursor-val"));
            if !bad_cursor.is_empty() {
                assert!(!body.to_string().contains(bad_cursor));
            }
        }

        for bad_id in ["", "   ", ".", "..", "id\nwith-newline"] {
            let (status, body) = post_json(
                "messages/fetch",
                json!({
                    "accessToken": "valid-token",
                    "messageId": bad_id,
                    "scopes": ["Mail.Read"]
                }),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{bad_id:?}");
            assert_eq!(body["code"], "invalid_resource_id");
        }

        let (status, body) = post_json(
            "delta",
            json!({
                "accessToken": "valid-token",
                "folderId": "inbox",
                "cursorUrl": DELTA_CURSOR
            }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "ambiguous_delta_target");

        let (status, body) = post_json(
            "folders",
            json!({
                "accessToken": "valid-token",
                "parentId": "root",
                "nextLink": NEXT_CURSOR
            }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "ambiguous_folder_query");
    }

    #[tokio::test]
    async fn parse_folders_resolves_special_roles_and_validates_pagination_links() {
        let (status, body) = post_json(
            "folders/parse",
            json!({
                "payload": {
                    "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/mailFolders?$skip=10",
                    "value": [
                        {
                            "id": "AQCaseSensitive==",
                            "displayName": "Gönderilmiş Öğeler",
                            "parentFolderId": "root",
                            "totalItemCount": 42,
                            "unreadItemCount": 1,
                            "childFolderCount": 0,
                            "wellKnownName": "sentItems"
                        },
                        {
                            "id": "custom-1",
                            "displayName": "Sent Items",
                            "parentFolderId": null,
                            "totalItemCount": 3,
                            "unreadItemCount": 0
                        }
                    ]
                }
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["hasMore"], true);
        assert_eq!(body["folders"][0]["role"], "sent");
        assert_eq!(body["folders"][0]["displayName"], "Gönderilmiş Öğeler");
        assert!(body["folders"][1]["role"].is_null());

        let (status, body) = post_json(
            "folders/parse",
            json!({
                "payload": {
                    "@odata.nextLink": "https://evil.example/v1.0/me/mailFolders",
                    "value": []
                }
            }),
        )
        .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(body["code"], "invalid_graph_response");
    }

    #[tokio::test]
    async fn parse_delta_classifies_cursors_upserts_and_removed_tombstones() {
        let (status, body) = post_json(
            "delta/parse",
            json!({
                "payload": {
                    "@odata.nextLink": NEXT_CURSOR,
                    "value": [
                        {
                            "id": "msg-1",
                            "subject": "Quarterly review",
                            "isRead": false,
                            "hasAttachments": true
                        },
                        {
                            "id": "msg-2",
                            "@removed": {"reason": "deleted"}
                        }
                    ]
                }
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["upsertCount"], 1);
        assert_eq!(body["removedCount"], 1);
        assert_eq!(body["cursor"]["kind"], "next");
        assert_eq!(body["cursor"]["hasMore"], true);
        assert_eq!(body["changes"][0]["kind"], "upsert");
        assert_eq!(body["changes"][0]["message"]["id"], "msg-1");
        assert_eq!(body["changes"][1]["kind"], "removed");
        assert_eq!(body["changes"][1]["id"], "msg-2");
        assert_eq!(body["changes"][1]["reason"], "deleted");

        let (status, body) = post_json(
            "delta/parse",
            json!({
                "payload": {
                    "@odata.deltaLink": DELTA_CURSOR,
                    "value": []
                }
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["cursor"]["kind"], "delta");
        assert_eq!(body["cursor"]["hasMore"], false);

        // Missing cursor or both cursors present must fail the whole page.
        for bad_payload in [
            json!({"value": []}),
            json!({"value": [], "@odata.nextLink": NEXT_CURSOR, "@odata.deltaLink": DELTA_CURSOR}),
            json!({"value": [{"id": "msg-1", "@removed": "deleted"}], "@odata.deltaLink": DELTA_CURSOR}),
        ] {
            let (status, body) = post_json("delta/parse", json!({"payload": bad_payload})).await;
            assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
            assert_eq!(body["code"], "invalid_graph_response");
        }
    }

    #[tokio::test]
    async fn parse_message_and_error_mapping_preserve_metadata_and_rate_limit_headers() {
        let (status, body) = post_json(
            "messages/parse",
            json!({
                "payload": {
                    "id": "AQ+/==",
                    "internetMessageId": "<m1@example.org>",
                    "conversationId": "conv-9",
                    "subject": "Status",
                    "from": {"emailAddress": {"name": "Ada", "address": "ada@example.org"}},
                    "toRecipients": [{"emailAddress": {"address": "team@example.org"}}],
                    "receivedDateTime": "2027-01-01T09:00:00Z",
                    "isRead": true,
                    "hasAttachments": false,
                    "bodyPreview": "All green"
                }
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["id"], "AQ+/==");
        assert_eq!(body["from"]["emailAddress"]["address"], "ada@example.org");
        assert_eq!(
            body["toRecipients"][0]["emailAddress"]["address"],
            "team@example.org"
        );

        // Verify expired cursor (410 Gone) and rate limit (429 + Retry-After) error mapping.
        let expired =
            GraphRouteError::from_graph(GraphError::Http(reqwest::StatusCode::GONE), false)
                .into_response();
        assert_eq!(expired.status(), StatusCode::GONE);
        let expired_bytes = to_bytes(expired.into_body(), 16 * 1024).await.unwrap();
        let expired_json: Value = serde_json::from_slice(&expired_bytes).unwrap();
        assert_eq!(expired_json["code"], "cursor_expired");
        assert_eq!(expired_json["requiresFullSync"], true);

        let throttled = GraphRouteError::from_graph(
            GraphError::RateLimited(GraphRateLimit {
                status: reqwest::StatusCode::TOO_MANY_REQUESTS,
                retry_after: Some(Duration::from_secs(45)),
            }),
            false,
        )
        .into_response();
        assert_eq!(throttled.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(throttled.headers()[header::RETRY_AFTER], "45");
        let throttled_bytes = to_bytes(throttled.into_body(), 16 * 1024).await.unwrap();
        let throttled_json: Value = serde_json::from_slice(&throttled_bytes).unwrap();
        assert_eq!(throttled_json["code"], "rate_limited");
        assert_eq!(throttled_json["retryAfterSecs"], 45);
    }

    #[tokio::test]
    async fn enforces_body_limits_mime_bounds_and_denies_unknown_fields() {
        let (status, _) = post_json(
            "validate",
            json!({"resourceId": "x".repeat(CONTROL_BODY_LIMIT)}),
        )
        .await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);

        let (status, body) = post_json(
            "messages/fetch",
            json!({
                "accessToken": "valid-token",
                "messageId": "m-1",
                "includeMime": false,
                "maxMimeBytes": 1024
            }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "unexpected_max_mime_bytes");

        let (status, body) = post_json(
            "messages/fetch",
            json!({
                "accessToken": "valid-token",
                "messageId": "m-1",
                "includeMime": true,
                "maxMimeBytes": HARD_MIME_MAX_BYTES + 1
            }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "invalid_max_bytes");

        let (status, _) =
            post_json("validate", json!({"resourceId": "inbox", "unexpected": 1})).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    }
}
