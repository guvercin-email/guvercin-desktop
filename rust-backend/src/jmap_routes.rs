//! Read-only JMAP (RFC 8620 / RFC 8621) HTTP routes for guvercin.
//!
//! Exposes capability discovery, mailbox listing, incremental sync state
//! queries, message preview/fetch endpoints, and offline request-builder and
//! response-validation endpoints backed by `crate::jmap_client`.
//!
//! Security guarantees:
//! - Every session/API URL is strictly validated (HTTPS only, public hosts
//!   only, no credentials/fragments/loopback/private/metadata SSRF targets).
//! - Session `apiUrl` must share the exact trusted origin of `sessionUrl`.
//! - Bearer tokens are held in `Zeroizing<String>`, never logged, and never
//!   echoed in error responses.
//! - Every response carries `Cache-Control: no-store`.

use std::{
    collections::{HashMap, HashSet},
    num::NonZeroU32,
    sync::Arc,
};

use axum::{
    extract::DefaultBodyLimit,
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;
use zeroize::Zeroizing;

use crate::{
    jmap_client::{
        self, JmapClient, JmapEmailChanges, JmapEmailHeader, JmapEmailQuery, JmapError, JmapGet,
        JmapMailbox, JmapRequest, JmapSession, CORE_CAPABILITY, MAIL_CAPABILITY,
    },
    mail_routes::MailAppState,
};

const CONTROL_BODY_LIMIT: usize = 32 * 1024;
const PAYLOAD_BODY_LIMIT: usize = 2 * 1024 * 1024;

const MAX_URL_BYTES: usize = 2048;
const MAX_TOKEN_BYTES: usize = 8192;
const MAX_IDENTIFIER_BYTES: usize = 256;
const MAX_STATE_BYTES: usize = 512;
const DEFAULT_QUERY_LIMIT: u32 = 50;
const MAX_QUERY_LIMIT: u32 = 200;
const MAX_EMAIL_GET_IDS: usize = 200;
const MAX_CHANGES_LIMIT: u32 = 500;

pub fn routes() -> Router<Arc<MailAppState>> {
    router()
}

fn router<S: Clone + Send + Sync + 'static>() -> Router<S> {
    Router::new()
        .route(
            "/api/jmap/validate-url",
            post(validate_url).layer(DefaultBodyLimit::max(CONTROL_BODY_LIMIT)),
        )
        .route(
            "/api/jmap/discover",
            post(discover).layer(DefaultBodyLimit::max(PAYLOAD_BODY_LIMIT)),
        )
        .route(
            "/api/jmap/mailboxes",
            post(list_mailboxes).layer(DefaultBodyLimit::max(CONTROL_BODY_LIMIT)),
        )
        .route(
            "/api/jmap/sync/changes",
            post(sync_changes).layer(DefaultBodyLimit::max(CONTROL_BODY_LIMIT)),
        )
        .route(
            "/api/jmap/messages/preview",
            post(preview_messages).layer(DefaultBodyLimit::max(CONTROL_BODY_LIMIT)),
        )
        .route(
            "/api/jmap/requests/build",
            post(build_request).layer(DefaultBodyLimit::max(CONTROL_BODY_LIMIT)),
        )
        .route(
            "/api/jmap/responses/validate",
            post(validate_response).layer(DefaultBodyLimit::max(PAYLOAD_BODY_LIMIT)),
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
struct JmapRouteError {
    status: StatusCode,
    code: &'static str,
    message: String,
    requires_full_sync: bool,
    upstream_status: Option<u16>,
    method: Option<&'static str>,
    method_error_kind: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JmapErrorBody {
    status: &'static str,
    code: &'static str,
    message: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    requires_full_sync: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    upstream_status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    method: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    method_error_kind: Option<String>,
}

impl JmapRouteError {
    fn bad_request(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code,
            message: message.into(),
            requires_full_sync: false,
            upstream_status: None,
            method: None,
            method_error_kind: None,
        }
    }

    fn from_jmap(err: JmapError, client_supplied_payload: bool) -> Self {
        match err {
            JmapError::UnsafeUrl => Self::bad_request(
                "unsafe_url",
                "JMAP requires a public HTTPS endpoint without credentials, fragments, or private/loopback hosts.",
            ),
            JmapError::UntrustedOrigin => Self::bad_request(
                "untrusted_origin",
                "JMAP apiUrl origin does not match the trusted sessionUrl origin.",
            ),
            JmapError::InvalidToken => Self::bad_request(
                "invalid_token",
                "JMAP bearer token must be non-empty printable ASCII without whitespace.",
            ),
            JmapError::MissingCapability => Self {
                status: StatusCode::UNPROCESSABLE_ENTITY,
                code: "missing_capability",
                message: "JMAP session is missing required core or mail capabilities.".into(),
                requires_full_sync: false,
                upstream_status: None,
                method: None,
                method_error_kind: None,
            },
            JmapError::MissingAccount => Self {
                status: StatusCode::UNPROCESSABLE_ENTITY,
                code: "missing_account",
                message: "JMAP session does not advertise a primary mail account.".into(),
                requires_full_sync: false,
                upstream_status: None,
                method: None,
                method_error_kind: None,
            },
            JmapError::CannotCalculateChanges => Self {
                status: StatusCode::CONFLICT,
                code: "cannot_calculate_changes",
                message: "JMAP email change history is unavailable; a full sync is required."
                    .into(),
                requires_full_sync: true,
                upstream_status: None,
                method: None,
                method_error_kind: None,
            },
            JmapError::Status(code) => match code.as_u16() {
                401 => Self {
                    status: StatusCode::UNAUTHORIZED,
                    code: "upstream_unauthorized",
                    message: "JMAP server rejected the bearer token.".into(),
                    requires_full_sync: false,
                    upstream_status: Some(401),
                    method: None,
                    method_error_kind: None,
                },
                403 => Self {
                    status: StatusCode::FORBIDDEN,
                    code: "upstream_forbidden",
                    message: "JMAP server denied access to the requested resource.".into(),
                    requires_full_sync: false,
                    upstream_status: Some(403),
                    method: None,
                    method_error_kind: None,
                },
                429 => Self {
                    status: StatusCode::TOO_MANY_REQUESTS,
                    code: "upstream_rate_limited",
                    message: "JMAP server rate-limited the request.".into(),
                    requires_full_sync: false,
                    upstream_status: Some(429),
                    method: None,
                    method_error_kind: None,
                },
                upstream => Self {
                    status: StatusCode::BAD_GATEWAY,
                    code: "upstream_http_error",
                    message: format!("JMAP server returned HTTP {upstream}."),
                    requires_full_sync: false,
                    upstream_status: Some(upstream),
                    method: None,
                    method_error_kind: None,
                },
            },
            JmapError::Transport(_) => Self {
                status: StatusCode::BAD_GATEWAY,
                code: "upstream_transport_error",
                message: "Failed to reach the JMAP server over HTTPS.".into(),
                requires_full_sync: false,
                upstream_status: None,
                method: None,
                method_error_kind: None,
            },
            JmapError::TooLarge => Self {
                status: StatusCode::BAD_GATEWAY,
                code: "upstream_response_too_large",
                message: "JMAP server response exceeded the maximum allowed size.".into(),
                requires_full_sync: false,
                upstream_status: None,
                method: None,
                method_error_kind: None,
            },
            JmapError::Json(_) => Self {
                status: if client_supplied_payload {
                    StatusCode::BAD_REQUEST
                } else {
                    StatusCode::BAD_GATEWAY
                },
                code: "malformed_jmap_json",
                message: "Malformed JMAP JSON payload.".into(),
                requires_full_sync: false,
                upstream_status: None,
                method: None,
                method_error_kind: None,
            },
            JmapError::InvalidResponse(detail) => Self {
                status: if client_supplied_payload {
                    StatusCode::UNPROCESSABLE_ENTITY
                } else {
                    StatusCode::BAD_GATEWAY
                },
                code: "invalid_jmap_response",
                message: format!("Invalid JMAP response: {detail}."),
                requires_full_sync: false,
                upstream_status: None,
                method: None,
                method_error_kind: None,
            },
            JmapError::Method { method, kind } => Self {
                status: if client_supplied_payload {
                    StatusCode::UNPROCESSABLE_ENTITY
                } else {
                    StatusCode::BAD_GATEWAY
                },
                code: "jmap_method_error",
                message: format!("JMAP method {method} failed: {kind}."),
                requires_full_sync: false,
                upstream_status: None,
                method: Some(method),
                method_error_kind: Some(kind),
            },
        }
    }
}

impl IntoResponse for JmapRouteError {
    fn into_response(self) -> Response {
        let body = JmapErrorBody {
            status: "error",
            code: self.code,
            message: self.message,
            requires_full_sync: self.requires_full_sync,
            upstream_status: self.upstream_status,
            method: self.method,
            method_error_kind: self.method_error_kind,
        };
        (self.status, Json(body)).into_response()
    }
}

/* ─── Input validation helpers ───────────────────────────────────── */

fn validate_public_https_url(raw: &str) -> Result<Url, JmapRouteError> {
    if raw.is_empty() || raw.len() > MAX_URL_BYTES {
        return Err(JmapRouteError::bad_request(
            "unsafe_url",
            "JMAP URL must be non-empty and at most 2048 bytes.",
        ));
    }
    jmap_client::validate_session_url(raw).map_err(|e| JmapRouteError::from_jmap(e, true))
}

fn validate_same_origin(session_url: &Url, api_url_raw: &str) -> Result<Url, JmapRouteError> {
    let api_url = validate_public_https_url(api_url_raw)?;
    if api_url.origin() != session_url.origin() {
        return Err(JmapRouteError::from_jmap(JmapError::UntrustedOrigin, true));
    }
    Ok(api_url)
}

fn validate_bearer_token(token: &str) -> Result<(), JmapRouteError> {
    if token.is_empty()
        || token.len() > MAX_TOKEN_BYTES
        || !token.bytes().all(|byte| byte.is_ascii_graphic())
    {
        return Err(JmapRouteError::from_jmap(JmapError::InvalidToken, true));
    }
    Ok(())
}

fn validate_identifier(value: &str, field: &str) -> Result<(), JmapRouteError> {
    if value.trim().is_empty()
        || value.len() > MAX_IDENTIFIER_BYTES
        || value.chars().any(char::is_control)
    {
        return Err(JmapRouteError::bad_request(
            "invalid_identifier",
            format!("{field} must be non-empty, at most {MAX_IDENTIFIER_BYTES} bytes, and free of control characters."),
        ));
    }
    Ok(())
}

fn validate_state_token(value: &str, field: &str) -> Result<(), JmapRouteError> {
    if value.trim().is_empty()
        || value.len() > MAX_STATE_BYTES
        || value.chars().any(char::is_control)
    {
        return Err(JmapRouteError::bad_request(
            "invalid_state",
            format!("{field} must be non-empty, at most {MAX_STATE_BYTES} bytes, and free of control characters."),
        ));
    }
    Ok(())
}

fn validate_limit(limit: Option<u32>) -> Result<u32, JmapRouteError> {
    let resolved = limit.unwrap_or(DEFAULT_QUERY_LIMIT);
    if !(1..=MAX_QUERY_LIMIT).contains(&resolved) {
        return Err(JmapRouteError::bad_request(
            "invalid_limit",
            format!("limit must be between 1 and {MAX_QUERY_LIMIT}."),
        ));
    }
    Ok(resolved)
}

fn validate_max_changes(max_changes: Option<u32>) -> Result<Option<NonZeroU32>, JmapRouteError> {
    match max_changes {
        None => Ok(None),
        Some(value) if (1..=MAX_CHANGES_LIMIT).contains(&value) => Ok(NonZeroU32::new(value)),
        Some(_) => Err(JmapRouteError::bad_request(
            "invalid_max_changes",
            format!("maxChanges must be between 1 and {MAX_CHANGES_LIMIT}."),
        )),
    }
}

fn validate_email_ids(ids: &[String]) -> Result<(), JmapRouteError> {
    if ids.is_empty() || ids.len() > MAX_EMAIL_GET_IDS {
        return Err(JmapRouteError::bad_request(
            "invalid_email_ids",
            format!("ids must contain between 1 and {MAX_EMAIL_GET_IDS} message IDs."),
        ));
    }
    let mut seen = HashSet::with_capacity(ids.len());
    for id in ids {
        validate_identifier(id, "emailId")?;
        if !seen.insert(id.as_str()) {
            return Err(JmapRouteError::bad_request(
                "duplicate_email_id",
                "ids must not contain duplicate message IDs.",
            ));
        }
    }
    Ok(())
}

async fn connect_client(session_url: &str, token: &str) -> Result<JmapClient, JmapRouteError> {
    let _ = validate_public_https_url(session_url)?;
    validate_bearer_token(token)?;
    JmapClient::connect(session_url, token)
        .await
        .map_err(|e| JmapRouteError::from_jmap(e, false))
}

/* ─── Response DTOs ──────────────────────────────────────────────── */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ValidateUrlResponse {
    valid: bool,
    scheme: String,
    host: String,
    port: u16,
    origin: String,
    normalized_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    same_origin: Option<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JmapDiscoveryResponse {
    primary_mail_account: String,
    api_url: String,
    download_url: String,
    upload_url: String,
    state: Option<String>,
    core_capability: bool,
    mail_capability: bool,
    capabilities: Vec<String>,
    capability_details: HashMap<String, Value>,
}

impl JmapDiscoveryResponse {
    fn from_session(session: &JmapSession) -> Result<Self, JmapRouteError> {
        let primary_mail_account = session
            .primary_mail_account()
            .map_err(|e| JmapRouteError::from_jmap(e, true))?
            .to_owned();
        let mut capabilities: Vec<String> = session.capabilities.keys().cloned().collect();
        capabilities.sort();
        Ok(Self {
            primary_mail_account,
            api_url: session.api_url.clone(),
            download_url: session.download_url.clone(),
            upload_url: session.upload_url.clone(),
            state: session.state.clone(),
            core_capability: session.capabilities.contains_key(CORE_CAPABILITY),
            mail_capability: session.capabilities.contains_key(MAIL_CAPABILITY),
            capabilities,
            capability_details: session.capabilities.clone(),
        })
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JmapMailboxSummary {
    #[serde(flatten)]
    mailbox: JmapMailbox,
    special_use_role: Option<String>,
}

impl From<JmapMailbox> for JmapMailboxSummary {
    fn from(mailbox: JmapMailbox) -> Self {
        let special_use_role = mailbox.special_use_role().map(str::to_owned);
        Self {
            mailbox,
            special_use_role,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JmapMailboxListResponse {
    account_id: String,
    state: String,
    mailboxes: Vec<JmapMailboxSummary>,
    not_found: Vec<String>,
}

impl From<JmapGet<JmapMailbox>> for JmapMailboxListResponse {
    fn from(page: JmapGet<JmapMailbox>) -> Self {
        Self {
            account_id: page.account_id,
            state: page.state,
            mailboxes: page
                .list
                .into_iter()
                .map(JmapMailboxSummary::from)
                .collect(),
            not_found: page.not_found,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JmapChangesResponse {
    account_id: String,
    old_state: String,
    new_state: String,
    has_more_changes: bool,
    next_since_state: Option<String>,
    created: Vec<String>,
    updated: Vec<String>,
    destroyed: Vec<String>,
    requires_full_sync: bool,
}

impl From<JmapEmailChanges> for JmapChangesResponse {
    fn from(changes: JmapEmailChanges) -> Self {
        let next_since_state = changes.next_since_state().map(str::to_owned);
        Self {
            account_id: changes.account_id,
            old_state: changes.old_state,
            new_state: changes.new_state,
            has_more_changes: changes.has_more_changes,
            next_since_state,
            created: changes.created,
            updated: changes.updated,
            destroyed: changes.destroyed,
            requires_full_sync: false,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JmapPreviewResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    query: Option<JmapEmailQuery>,
    emails: JmapGet<JmapEmailHeader>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BuiltJmapRequestResponse {
    operation: &'static str,
    using_count: usize,
    method_call_count: usize,
    request: JmapRequest,
}

#[derive(Serialize)]
#[serde(tag = "operation", rename_all = "snake_case")]
enum ValidatedJmapResponse {
    MailboxGet {
        result: JmapMailboxListResponse,
    },
    EmailQuery {
        result: JmapEmailQuery,
    },
    EmailGet {
        result: JmapGet<JmapEmailHeader>,
    },
    EmailQueryGet {
        query: JmapEmailQuery,
        emails: JmapGet<JmapEmailHeader>,
    },
    EmailChanges {
        result: JmapChangesResponse,
    },
}

/* ─── Request payloads ───────────────────────────────────────────── */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ValidateUrlRequest {
    session_url: String,
    api_url: Option<String>,
}

/// Do not derive `Debug`: holds a sensitive bearer token when live discovery is used.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DiscoverRequest {
    session_url: String,
    token: Option<Zeroizing<String>>,
    session_document: Option<Value>,
}

/// Do not derive `Debug`: holds a sensitive bearer token.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MailboxesRequest {
    session_url: String,
    token: Zeroizing<String>,
}

/// Do not derive `Debug`: holds a sensitive bearer token.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SyncChangesRequest {
    session_url: String,
    token: Zeroizing<String>,
    since_state: String,
    max_changes: Option<u32>,
}

/// Do not derive `Debug`: holds a sensitive bearer token.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PreviewMessagesRequest {
    session_url: String,
    token: Zeroizing<String>,
    mailbox_id: Option<String>,
    #[serde(default)]
    position: u64,
    limit: Option<u32>,
    ids: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
enum BuildRequestPayload {
    MailboxGet {
        #[serde(rename = "accountId")]
        account_id: String,
    },
    EmailQuery {
        #[serde(rename = "accountId")]
        account_id: String,
        #[serde(rename = "mailboxId")]
        mailbox_id: Option<String>,
        #[serde(default)]
        position: u64,
        limit: Option<u32>,
    },
    EmailGet {
        #[serde(rename = "accountId")]
        account_id: String,
        ids: Vec<String>,
    },
    EmailQueryGet {
        #[serde(rename = "accountId")]
        account_id: String,
        #[serde(rename = "mailboxId")]
        mailbox_id: Option<String>,
        #[serde(default)]
        position: u64,
        limit: Option<u32>,
    },
    EmailChanges {
        #[serde(rename = "accountId")]
        account_id: String,
        #[serde(rename = "sinceState")]
        since_state: String,
        #[serde(rename = "maxChanges")]
        max_changes: Option<u32>,
    },
}

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
enum ValidateResponsePayload {
    MailboxGet {
        #[serde(rename = "accountId")]
        account_id: String,
        response: Value,
    },
    EmailQuery {
        #[serde(rename = "accountId")]
        account_id: String,
        response: Value,
    },
    EmailGet {
        #[serde(rename = "accountId")]
        account_id: String,
        ids: Vec<String>,
        response: Value,
    },
    EmailQueryGet {
        #[serde(rename = "accountId")]
        account_id: String,
        response: Value,
    },
    EmailChanges {
        #[serde(rename = "accountId")]
        account_id: String,
        #[serde(rename = "sinceState")]
        since_state: String,
        response: Value,
    },
}

/* ─── Handlers ───────────────────────────────────────────────────── */

async fn validate_url(
    Json(body): Json<ValidateUrlRequest>,
) -> Result<Json<ValidateUrlResponse>, JmapRouteError> {
    let session_url = validate_public_https_url(&body.session_url)?;
    let same_origin = match body.api_url.as_deref() {
        Some(api_url) => {
            validate_same_origin(&session_url, api_url)?;
            Some(true)
        }
        None => None,
    };

    let host = session_url
        .host_str()
        .ok_or_else(|| JmapRouteError::from_jmap(JmapError::UnsafeUrl, true))?
        .to_owned();
    let port = session_url.port_or_known_default().unwrap_or(443);

    Ok(Json(ValidateUrlResponse {
        valid: true,
        scheme: session_url.scheme().to_owned(),
        host,
        port,
        origin: session_url.origin().ascii_serialization(),
        normalized_url: session_url.as_str().to_owned(),
        same_origin,
    }))
}

async fn discover(
    Json(body): Json<DiscoverRequest>,
) -> Result<Json<JmapDiscoveryResponse>, JmapRouteError> {
    let session_url = validate_public_https_url(&body.session_url)?;

    match (body.token, body.session_document) {
        (Some(_), Some(_)) => Err(JmapRouteError::bad_request(
            "ambiguous_discovery_mode",
            "Provide either token for live discovery or sessionDocument for offline validation, not both.",
        )),
        (None, None) => Err(JmapRouteError::bad_request(
            "missing_discovery_input",
            "Provide either token for live discovery or sessionDocument for offline validation.",
        )),
        (Some(token), None) => {
            let client = connect_client(session_url.as_str(), token.as_str()).await?;
            Ok(Json(JmapDiscoveryResponse::from_session(client.session())?))
        }
        (None, Some(document)) => {
            let bytes = serde_json::to_vec(&document).map_err(|_| {
                JmapRouteError::bad_request("malformed_jmap_json", "Invalid JMAP session JSON.")
            })?;
            let session = jmap_client::parse_session(&bytes)
                .map_err(|e| JmapRouteError::from_jmap(e, true))?;
            validate_same_origin(&session_url, &session.api_url)?;
            Ok(Json(JmapDiscoveryResponse::from_session(&session)?))
        }
    }
}

async fn list_mailboxes(
    Json(body): Json<MailboxesRequest>,
) -> Result<Json<JmapMailboxListResponse>, JmapRouteError> {
    let client = connect_client(&body.session_url, body.token.as_str()).await?;
    let page = client
        .mailbox_get()
        .await
        .map_err(|e| JmapRouteError::from_jmap(e, false))?;
    Ok(Json(JmapMailboxListResponse::from(page)))
}

async fn sync_changes(
    Json(body): Json<SyncChangesRequest>,
) -> Result<Json<JmapChangesResponse>, JmapRouteError> {
    validate_state_token(&body.since_state, "sinceState")?;
    let max_changes = validate_max_changes(body.max_changes)?;
    let client = connect_client(&body.session_url, body.token.as_str()).await?;
    let changes = client
        .email_changes(&body.since_state, max_changes)
        .await
        .map_err(|e| JmapRouteError::from_jmap(e, false))?;
    Ok(Json(JmapChangesResponse::from(changes)))
}

async fn preview_messages(
    Json(body): Json<PreviewMessagesRequest>,
) -> Result<Json<JmapPreviewResponse>, JmapRouteError> {
    if let Some(ref ids) = body.ids {
        if body.mailbox_id.is_some() || body.position != 0 || body.limit.is_some() {
            return Err(JmapRouteError::bad_request(
                "ambiguous_preview_mode",
                "Specify either explicit ids or mailbox query parameters, not both.",
            ));
        }
        validate_email_ids(ids)?;
        let client = connect_client(&body.session_url, body.token.as_str()).await?;
        let emails = client
            .email_get(ids)
            .await
            .map_err(|e| JmapRouteError::from_jmap(e, false))?;
        return Ok(Json(JmapPreviewResponse {
            query: None,
            emails,
        }));
    }

    if let Some(ref mailbox_id) = body.mailbox_id {
        validate_identifier(mailbox_id, "mailboxId")?;
    }
    let limit = validate_limit(body.limit)?;
    let client = connect_client(&body.session_url, body.token.as_str()).await?;
    let (query, emails) = client
        .email_query_get(body.mailbox_id.as_deref(), body.position, limit)
        .await
        .map_err(|e| JmapRouteError::from_jmap(e, false))?;
    Ok(Json(JmapPreviewResponse {
        query: Some(query),
        emails,
    }))
}

async fn build_request(
    Json(body): Json<BuildRequestPayload>,
) -> Result<Json<BuiltJmapRequestResponse>, JmapRouteError> {
    let (operation, request) = match body {
        BuildRequestPayload::MailboxGet { account_id } => {
            validate_identifier(&account_id, "accountId")?;
            ("mailbox_get", jmap_client::build_mailbox_get(&account_id))
        }
        BuildRequestPayload::EmailQuery {
            account_id,
            mailbox_id,
            position,
            limit,
        } => {
            validate_identifier(&account_id, "accountId")?;
            if let Some(ref mb) = mailbox_id {
                validate_identifier(mb, "mailboxId")?;
            }
            let limit = validate_limit(limit)?;
            (
                "email_query",
                jmap_client::build_email_query(&account_id, mailbox_id.as_deref(), position, limit),
            )
        }
        BuildRequestPayload::EmailGet { account_id, ids } => {
            validate_identifier(&account_id, "accountId")?;
            validate_email_ids(&ids)?;
            ("email_get", jmap_client::build_email_get(&account_id, &ids))
        }
        BuildRequestPayload::EmailQueryGet {
            account_id,
            mailbox_id,
            position,
            limit,
        } => {
            validate_identifier(&account_id, "accountId")?;
            if let Some(ref mb) = mailbox_id {
                validate_identifier(mb, "mailboxId")?;
            }
            let limit = validate_limit(limit)?;
            (
                "email_query_get",
                jmap_client::build_email_query_get(
                    &account_id,
                    mailbox_id.as_deref(),
                    position,
                    limit,
                ),
            )
        }
        BuildRequestPayload::EmailChanges {
            account_id,
            since_state,
            max_changes,
        } => {
            validate_identifier(&account_id, "accountId")?;
            validate_state_token(&since_state, "sinceState")?;
            let max_changes = validate_max_changes(max_changes)?;
            (
                "email_changes",
                jmap_client::build_email_changes(&account_id, &since_state, max_changes),
            )
        }
    };

    Ok(Json(BuiltJmapRequestResponse {
        operation,
        using_count: request.using.len(),
        method_call_count: request.method_calls.len(),
        request,
    }))
}

async fn validate_response(
    Json(body): Json<ValidateResponsePayload>,
) -> Result<Json<ValidatedJmapResponse>, JmapRouteError> {
    match body {
        ValidateResponsePayload::MailboxGet {
            account_id,
            response,
        } => {
            validate_identifier(&account_id, "accountId")?;
            let parsed = parse_value_response(&response)?;
            let page = jmap_client::parse_mailbox_get(&parsed, &account_id)
                .map_err(|e| JmapRouteError::from_jmap(e, true))?;
            Ok(Json(ValidatedJmapResponse::MailboxGet {
                result: JmapMailboxListResponse::from(page),
            }))
        }
        ValidateResponsePayload::EmailQuery {
            account_id,
            response,
        } => {
            validate_identifier(&account_id, "accountId")?;
            let parsed = parse_value_response(&response)?;
            let result = jmap_client::parse_email_query(&parsed, &account_id)
                .map_err(|e| JmapRouteError::from_jmap(e, true))?;
            Ok(Json(ValidatedJmapResponse::EmailQuery { result }))
        }
        ValidateResponsePayload::EmailGet {
            account_id,
            ids,
            response,
        } => {
            validate_identifier(&account_id, "accountId")?;
            validate_email_ids(&ids)?;
            let parsed = parse_value_response(&response)?;
            let result = jmap_client::parse_email_get(&parsed, &account_id, &ids)
                .map_err(|e| JmapRouteError::from_jmap(e, true))?;
            Ok(Json(ValidatedJmapResponse::EmailGet { result }))
        }
        ValidateResponsePayload::EmailQueryGet {
            account_id,
            response,
        } => {
            validate_identifier(&account_id, "accountId")?;
            let parsed = parse_value_response(&response)?;
            let (query, emails) = jmap_client::parse_email_query_get(&parsed, &account_id)
                .map_err(|e| JmapRouteError::from_jmap(e, true))?;
            Ok(Json(ValidatedJmapResponse::EmailQueryGet { query, emails }))
        }
        ValidateResponsePayload::EmailChanges {
            account_id,
            since_state,
            response,
        } => {
            validate_identifier(&account_id, "accountId")?;
            validate_state_token(&since_state, "sinceState")?;
            let parsed = parse_value_response(&response)?;
            let changes = jmap_client::parse_email_changes(&parsed, &account_id, &since_state)
                .map_err(|e| JmapRouteError::from_jmap(e, true))?;
            Ok(Json(ValidatedJmapResponse::EmailChanges {
                result: JmapChangesResponse::from(changes),
            }))
        }
    }
}

fn parse_value_response(value: &Value) -> Result<jmap_client::JmapResponse, JmapRouteError> {
    let bytes = serde_json::to_vec(value).map_err(|_| {
        JmapRouteError::bad_request("malformed_jmap_json", "Invalid JMAP response JSON.")
    })?;
    jmap_client::parse_response(&bytes).map_err(|e| JmapRouteError::from_jmap(e, true))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::{to_bytes, Body},
        http::Request,
    };
    use serde_json::json;
    use tower::ServiceExt;

    fn test_app() -> Router {
        router::<()>().with_state(())
    }

    async fn post_json(path: &str, body: Value) -> (StatusCode, Value) {
        let app = test_app();
        let request = Request::post(format!("/api/jmap/{path}"))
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

    fn valid_session_doc() -> Value {
        json!({
            "capabilities": {
                "urn:ietf:params:jmap:core": {"maxObjectsInGet": 500},
                "urn:ietf:params:jmap:mail": {},
                "urn:example:extension": {"version": 1}
            },
            "accounts": {
                "acct-1": {
                    "name": "Primary",
                    "accountCapabilities": {"urn:ietf:params:jmap:mail": {}}
                }
            },
            "primaryAccounts": {
                "urn:ietf:params:jmap:mail": "acct-1"
            },
            "apiUrl": "https://mail.example.org/jmap/api",
            "downloadUrl": "https://files.example.org/download/{accountId}/{blobId}/{name}",
            "uploadUrl": "https://mail.example.org/upload/{accountId}/",
            "state": "sess-42"
        })
    }

    #[tokio::test]
    async fn validate_url_accepts_public_https_and_same_origin_api() {
        let (status, body) = post_json(
            "validate-url",
            json!({
                "sessionUrl": "https://mail.example.org/.well-known/jmap",
                "apiUrl": "https://mail.example.org:443/jmap/api"
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["valid"], true);
        assert_eq!(body["scheme"], "https");
        assert_eq!(body["host"], "mail.example.org");
        assert_eq!(body["port"], 443);
        assert_eq!(body["origin"], "https://mail.example.org");
        assert_eq!(body["sameOrigin"], true);
    }

    #[tokio::test]
    async fn validate_url_blocks_http_ssrf_loopback_private_and_cross_origin() {
        for bad_url in [
            "",
            "http://mail.example.org/.well-known/jmap",
            "file:///etc/passwd",
            "//mail.example.org/.well-known/jmap",
            "https://user:pass@mail.example.org/.well-known/jmap",
            "https://mail.example.org/.well-known/jmap#frag",
            "https://mail.example.org:0/.well-known/jmap",
            "https://localhost/.well-known/jmap",
            "https://LOCALHOST./.well-known/jmap",
            "https://api.localhost/.well-known/jmap",
            "https://printer.local/.well-known/jmap",
            "https://metadata.google.internal/computeMetadata/v1/",
            "https://router.home.arpa/.well-known/jmap",
            "https://intranet/.well-known/jmap",
            "https://127.0.0.1/.well-known/jmap",
            "https://127.1/.well-known/jmap",
            "https://2130706433/.well-known/jmap",
            "https://0x7f000001/.well-known/jmap",
            "https://0.0.0.0/.well-known/jmap",
            "https://10.0.0.1/.well-known/jmap",
            "https://172.16.0.1/.well-known/jmap",
            "https://192.168.1.10/.well-known/jmap",
            "https://100.64.0.1/.well-known/jmap",
            "https://169.254.169.254/latest/meta-data/",
            "https://[::1]/.well-known/jmap",
            "https://[::ffff:127.0.0.1]/.well-known/jmap",
            "https://[fd00::1]/.well-known/jmap",
            "https://[fe80::1]/.well-known/jmap",
        ] {
            let (status, body) = post_json("validate-url", json!({"sessionUrl": bad_url})).await;
            assert_eq!(
                status,
                StatusCode::BAD_REQUEST,
                "expected reject for {bad_url}"
            );
            assert_eq!(body["status"], "error");
            assert_eq!(body["code"], "unsafe_url");
        }

        let (status, body) = post_json(
            "validate-url",
            json!({
                "sessionUrl": "https://mail.example.org/.well-known/jmap",
                "apiUrl": "https://evil.example.org/jmap/api"
            }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["status"], "error");
        assert_eq!(body["code"], "untrusted_origin");
    }

    #[tokio::test]
    async fn discover_parses_offline_session_and_rejects_untrusted_origin_or_missing_caps() {
        let (status, body) = post_json(
            "discover",
            json!({
                "sessionUrl": "https://mail.example.org/.well-known/jmap",
                "sessionDocument": valid_session_doc()
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["primaryMailAccount"], "acct-1");
        assert_eq!(body["coreCapability"], true);
        assert_eq!(body["mailCapability"], true);
        assert_eq!(body["state"], "sess-42");
        assert_eq!(
            body["capabilities"],
            json!(["urn:example:extension", CORE_CAPABILITY, MAIL_CAPABILITY])
        );

        let (status, body) = post_json(
            "discover",
            json!({
                "sessionUrl": "https://other.example.org/.well-known/jmap",
                "sessionDocument": valid_session_doc()
            }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "untrusted_origin");

        let mut no_mail_cap = valid_session_doc();
        no_mail_cap["capabilities"]
            .as_object_mut()
            .unwrap()
            .remove(MAIL_CAPABILITY);
        let (status, body) = post_json(
            "discover",
            json!({
                "sessionUrl": "https://mail.example.org/.well-known/jmap",
                "sessionDocument": no_mail_cap
            }),
        )
        .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(body["code"], "missing_capability");

        let (status, body) = post_json(
            "discover",
            json!({
                "sessionUrl": "https://mail.example.org/.well-known/jmap"
            }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "missing_discovery_input");
    }

    #[tokio::test]
    async fn live_routes_reject_unsafe_urls_and_bad_tokens_before_network_and_never_echo_secrets() {
        let secret = "super-secret-jmap-token\r\nX-Evil: 1";
        for (path, payload) in [
            (
                "discover",
                json!({"sessionUrl": "https://mail.example.org/.well-known/jmap", "token": secret}),
            ),
            (
                "mailboxes",
                json!({"sessionUrl": "https://mail.example.org/.well-known/jmap", "token": secret}),
            ),
            (
                "sync/changes",
                json!({"sessionUrl": "https://mail.example.org/.well-known/jmap", "token": secret, "sinceState": "s1"}),
            ),
            (
                "messages/preview",
                json!({"sessionUrl": "https://mail.example.org/.well-known/jmap", "token": secret, "limit": 10}),
            ),
        ] {
            let (status, body) = post_json(path, payload).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{path}");
            assert_eq!(body["status"], "error");
            assert_eq!(body["code"], "invalid_token");
            assert!(!body.to_string().contains("super-secret-jmap-token"));
        }

        let (status, body) = post_json(
            "mailboxes",
            json!({"sessionUrl": "https://127.0.0.1/.well-known/jmap", "token": "valid-token"}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "unsafe_url");
        assert!(!body.to_string().contains("valid-token"));

        let (status, body) = post_json(
            "messages/preview",
            json!({
                "sessionUrl": "https://mail.example.org/.well-known/jmap",
                "token": "valid-token",
                "mailboxId": "mb-1",
                "ids": ["m-1"]
            }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "ambiguous_preview_mode");
    }

    #[tokio::test]
    async fn build_request_constructs_and_validates_all_jmap_operations() {
        let (status, body) = post_json(
            "requests/build",
            json!({"operation": "mailbox_get", "accountId": "acct-1"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["operation"], "mailbox_get");
        assert_eq!(body["usingCount"], 2);
        assert_eq!(body["methodCallCount"], 1);
        assert_eq!(body["request"]["methodCalls"][0][0], "Mailbox/get");

        let (status, body) = post_json(
            "requests/build",
            json!({
                "operation": "email_query_get",
                "accountId": "acct-1",
                "mailboxId": "inbox-1",
                "position": 5,
                "limit": 25
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["methodCallCount"], 2);
        assert_eq!(body["request"]["methodCalls"][0][0], "Email/query");
        assert_eq!(body["request"]["methodCalls"][1][0], "Email/get");
        assert_eq!(
            body["request"]["methodCalls"][1][1]["#ids"],
            json!({"resultOf": "q1", "name": "Email/query", "path": "/ids"})
        );

        let (status, body) = post_json(
            "requests/build",
            json!({
                "operation": "email_changes",
                "accountId": "acct-1",
                "sinceState": "state-10",
                "maxChanges": 100
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["request"]["methodCalls"][0][0], "Email/changes");
        assert_eq!(body["request"]["methodCalls"][0][1]["maxChanges"], 100);

        for invalid in [
            json!({"operation": "mailbox_get", "accountId": "   "}),
            json!({"operation": "email_query", "accountId": "acct-1", "limit": 0}),
            json!({"operation": "email_query", "accountId": "acct-1", "limit": 201}),
            json!({"operation": "email_get", "accountId": "acct-1", "ids": []}),
            json!({"operation": "email_get", "accountId": "acct-1", "ids": ["m1", "m1"]}),
            json!({"operation": "email_changes", "accountId": "acct-1", "sinceState": "", "maxChanges": 10}),
            json!({"operation": "email_changes", "accountId": "acct-1", "sinceState": "s1", "maxChanges": 0}),
            json!({"operation": "email_changes", "accountId": "acct-1", "sinceState": "s1", "maxChanges": 501}),
        ] {
            let (status, body) = post_json("requests/build", invalid).await;
            assert_eq!(status, StatusCode::BAD_REQUEST);
            assert_eq!(body["status"], "error");
        }
    }

    #[tokio::test]
    async fn validate_response_parses_mailboxes_batch_preview_and_changes() {
        let (status, body) = post_json(
            "responses/validate",
            json!({
                "operation": "mailbox_get",
                "accountId": "acct-1",
                "response": {
                    "sessionState": "sess-1",
                    "methodResponses": [[
                        "Mailbox/get",
                        {
                            "accountId": "acct-1",
                            "state": "mb-1",
                            "notFound": [],
                            "list": [
                                {"id": "i", "name": "Gelen", "parentId": null, "role": "inbox", "totalEmails": 12, "unreadEmails": 3},
                                {"id": "j", "name": "Spam", "parentId": null, "role": "spam", "totalEmails": 2, "unreadEmails": 0}
                            ]
                        },
                        "m1"
                    ]]
                }
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["result"]["mailboxes"][0]["specialUseRole"], "inbox");
        assert_eq!(body["result"]["mailboxes"][1]["specialUseRole"], "junk");

        let (status, body) = post_json(
            "responses/validate",
            json!({
                "operation": "email_query_get",
                "accountId": "acct-1",
                "response": {
                    "sessionState": "sess-2",
                    "methodResponses": [
                        [
                            "Email/query",
                            {
                                "accountId": "acct-1",
                                "queryState": "q-1",
                                "canCalculateChanges": true,
                                "position": 0,
                                "ids": ["e-1"],
                                "total": 1
                            },
                            "q1"
                        ],
                        [
                            "Email/get",
                            {
                                "accountId": "acct-1",
                                "state": "email-state-1",
                                "notFound": [],
                                "list": [{
                                    "id": "e-1",
                                    "threadId": "t-1",
                                    "mailboxIds": {"i": true},
                                    "subject": "Weekly update",
                                    "from": [{"name": "Ada", "email": "ada@example.org"}],
                                    "to": [{"name": null, "email": "team@example.org"}],
                                    "receivedAt": "2027-01-01T12:00:00Z",
                                    "preview": "Hello team",
                                    "hasAttachment": false,
                                    "keywords": {"$seen": true}
                                }]
                            },
                            "g1"
                        ]
                    ]
                }
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["query"]["ids"], json!(["e-1"]));
        assert_eq!(body["emails"]["state"], "email-state-1");
        assert_eq!(body["emails"]["list"][0]["subject"], "Weekly update");

        let (status, body) = post_json(
            "responses/validate",
            json!({
                "operation": "email_changes",
                "accountId": "acct-1",
                "sinceState": "s-1",
                "response": {
                    "sessionState": "sess-3",
                    "methodResponses": [[
                        "Email/changes",
                        {
                            "accountId": "acct-1",
                            "oldState": "s-1",
                            "newState": "s-2",
                            "hasMoreChanges": true,
                            "created": ["e-2"],
                            "updated": [],
                            "destroyed": ["e-0"]
                        },
                        "c1"
                    ]]
                }
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["result"]["nextSinceState"], "s-2");
        assert_eq!(body["result"]["requiresFullSync"], false);

        let (status, body) = post_json(
            "responses/validate",
            json!({
                "operation": "email_changes",
                "accountId": "acct-1",
                "sinceState": "s-expired",
                "response": {
                    "sessionState": "sess-4",
                    "methodResponses": [[
                        "error",
                        {"type": "cannotCalculateChanges"},
                        "c1"
                    ]]
                }
            }),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(body["status"], "error");
        assert_eq!(body["code"], "cannot_calculate_changes");
        assert_eq!(body["requiresFullSync"], true);
    }

    #[tokio::test]
    async fn maps_upstream_jmap_errors_cleanly_to_structured_json() {
        for (err, expected_status, expected_code) in [
            (
                JmapError::Status(reqwest::StatusCode::UNAUTHORIZED),
                StatusCode::UNAUTHORIZED,
                "upstream_unauthorized",
            ),
            (
                JmapError::Status(reqwest::StatusCode::FORBIDDEN),
                StatusCode::FORBIDDEN,
                "upstream_forbidden",
            ),
            (
                JmapError::Status(reqwest::StatusCode::TOO_MANY_REQUESTS),
                StatusCode::TOO_MANY_REQUESTS,
                "upstream_rate_limited",
            ),
            (
                JmapError::Status(reqwest::StatusCode::INTERNAL_SERVER_ERROR),
                StatusCode::BAD_GATEWAY,
                "upstream_http_error",
            ),
            (
                JmapError::TooLarge,
                StatusCode::BAD_GATEWAY,
                "upstream_response_too_large",
            ),
            (
                JmapError::MissingAccount,
                StatusCode::UNPROCESSABLE_ENTITY,
                "missing_account",
            ),
            (
                JmapError::Method {
                    method: "Email/get",
                    kind: "invalidArguments".into(),
                },
                StatusCode::BAD_GATEWAY,
                "jmap_method_error",
            ),
        ] {
            let response = JmapRouteError::from_jmap(err, false).into_response();
            assert_eq!(response.status(), expected_status);
            let bytes = to_bytes(response.into_body(), 16 * 1024).await.unwrap();
            let json: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(json["status"], "error");
            assert_eq!(json["code"], expected_code);
        }
    }

    #[tokio::test]
    async fn enforces_body_limits_and_denies_unknown_fields() {
        let oversized = json!({"sessionUrl": "x".repeat(CONTROL_BODY_LIMIT)});
        let (status, _) = post_json("validate-url", oversized).await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);

        let (status, _) = post_json(
            "validate-url",
            json!({"sessionUrl": "https://mail.example.org/.well-known/jmap", "extra": true}),
        )
        .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    }
}
