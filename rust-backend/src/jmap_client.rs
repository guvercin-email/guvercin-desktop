//! Read-only JMAP mail client (RFC 8620 and RFC 8621).
//!
//! The builders and parsers work offline. The transport accepts a trusted session
//! URL and confines the bearer token to that HTTPS origin. Blob URL templates are
//! retained as advertised, but never used for authenticated requests here.

use std::{
    collections::{HashMap, HashSet},
    fmt,
    net::IpAddr,
    num::NonZeroU32,
    sync::Arc,
    time::Duration,
};

use chrono::{DateTime, NaiveDateTime, Utc};
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use reqwest::{
    header::{HeaderValue, ACCEPT, AUTHORIZATION},
    StatusCode,
};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use url::{Host, Url};
use zeroize::Zeroizing;

pub const CORE_CAPABILITY: &str = "urn:ietf:params:jmap:core";
pub const MAIL_CAPABILITY: &str = "urn:ietf:params:jmap:mail";
pub const DEFAULT_MAX_CHANGES_PAGES: usize = 100;
const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
const MAX_TOKEN_BYTES: usize = 8192;

/// RFC 3986 unreserved characters (ALPHA / DIGIT / "-" / "." / "_" / "~") stay
/// unescaped; everything else is percent-encoded when expanding URI templates.
const URI_TEMPLATE_ENCODE_SET: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

#[derive(Debug, thiserror::Error)]
pub enum JmapError {
    #[error("JMAP requires a public HTTPS endpoint without credentials or fragments")]
    UnsafeUrl,
    #[error("JMAP API origin differs from the trusted session origin")]
    UntrustedOrigin,
    #[error("Invalid bearer token")]
    InvalidToken,
    #[error("JMAP core or mail capability unavailable")]
    MissingCapability,
    #[error("No primary JMAP mail account")]
    MissingAccount,
    #[error("JMAP HTTP status {0}")]
    Status(reqwest::StatusCode),
    #[error("JMAP HTTP request failed")]
    Transport(#[source] reqwest::Error),
    #[error("JMAP response too large")]
    TooLarge,
    #[error("Malformed JMAP JSON")]
    Json(#[from] serde_json::Error),
    #[error("Invalid JMAP response: {0}")]
    InvalidResponse(&'static str),
    #[error("JMAP method {method} failed: {kind}")]
    Method { method: &'static str, kind: String },
    #[error("Email history unavailable; a full sync is required")]
    CannotCalculateChanges,
}

impl JmapError {
    /// True when the server cannot compute incremental changes and the caller
    /// must discard its Email state and perform a full resync.
    pub fn requires_full_resync(&self) -> bool {
        matches!(self, Self::CannotCalculateChanges)
            || matches!(self, Self::Method { kind, .. } if kind == "cannotCalculateChanges")
    }

    /// True when the failure is transient and safe to retry with backoff.
    pub fn is_retryable(&self) -> bool {
        match self {
            Self::Transport(_) => true,
            Self::Status(code) => matches!(code.as_u16(), 408 | 429 | 500 | 502 | 503 | 504),
            Self::Method { kind, .. } => matches!(
                kind.as_str(),
                "serverUnavailable" | "serverFail" | "serverPartialFail" | "rateLimit"
            ),
            _ => false,
        }
    }

    /// True when credentials or permissions are invalid and re-authentication is required.
    pub fn is_auth_expired(&self) -> bool {
        matches!(
            self,
            Self::InvalidToken | Self::Status(StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN)
        )
    }
}

/// Parsed Retry-After throttling metadata for HTTP 429 / 503 responses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct JmapRateLimit {
    pub status: StatusCode,
    pub retry_after: Option<Duration>,
}

/// Parse an HTTP `Retry-After` header (RFC 9110 §10.2.3) as either delay-seconds
/// or an HTTP-date relative to `now`. Past dates yield `Duration::ZERO`.
pub fn parse_retry_after(header_value: Option<&str>, now: DateTime<Utc>) -> Option<Duration> {
    let value = header_value?.trim();
    if value.is_empty() {
        return None;
    }
    if value.bytes().all(|byte| byte.is_ascii_digit()) {
        return value.parse::<u64>().ok().map(Duration::from_secs);
    }
    if let Ok(date) = DateTime::parse_from_rfc2822(value) {
        return Some(date.signed_duration_since(now).to_std().unwrap_or_default());
    }
    // Some JMAP proxies emit IMF-fixdate with a trailing "UTC" instead of "GMT".
    if let Ok(naive) = NaiveDateTime::parse_from_str(value, "%a, %d %b %Y %H:%M:%S UTC") {
        let date = naive.and_utc();
        return Some(date.signed_duration_since(now).to_std().unwrap_or_default());
    }
    None
}

impl JmapRateLimit {
    pub fn parse(
        status: StatusCode,
        retry_after: Option<&str>,
        now: DateTime<Utc>,
    ) -> Option<Self> {
        if !matches!(
            status,
            StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE
        ) {
            return None;
        }
        Some(Self {
            status,
            retry_after: parse_retry_after(retry_after, now),
        })
    }

    /// Compute the bounded delay to wait before retrying. Honors `Retry-After`
    /// (clamped to `max`) when present, otherwise applies saturating exponential backoff.
    pub fn effective_backoff(&self, attempt: u32, base: Duration, max: Duration) -> Duration {
        if let Some(delay) = self.retry_after {
            return delay.min(max);
        }
        let shift = attempt.min(62);
        let factor = 1u32.checked_shl(shift).unwrap_or(u32::MAX);
        base.saturating_mul(factor).min(max)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JmapSession {
    pub api_url: String,
    pub download_url: String,
    pub upload_url: String,
    pub primary_accounts: HashMap<String, String>,
    pub capabilities: HashMap<String, Value>,
    pub state: Option<String>,
}

impl JmapSession {
    pub fn primary_mail_account(&self) -> Result<&str, JmapError> {
        self.primary_accounts
            .get(MAIL_CAPABILITY)
            .map(String::as_str)
            .filter(|id| !id.is_empty())
            .ok_or(JmapError::MissingAccount)
    }
}

pub fn parse_session(bytes: &[u8]) -> Result<JmapSession, JmapError> {
    let session: JmapSession = serde_json::from_slice(bytes)?;
    for capability in [CORE_CAPABILITY, MAIL_CAPABILITY] {
        if !session
            .capabilities
            .get(capability)
            .is_some_and(Value::is_object)
        {
            return Err(JmapError::MissingCapability);
        }
    }
    session.primary_mail_account()?;
    validate_session_url(&session.api_url)?;
    // Validate without reserializing the URI templates (which would escape braces).
    validate_session_url(&session.upload_url)?;
    validate_session_url(&session.download_url)?;
    Ok(session)
}

/// RFC 8620 Invocation, encoded as [method name, arguments, method call id].
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JmapMethodCall(pub String, pub Value, pub String);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JmapRequest {
    pub using: Vec<String>,
    pub method_calls: Vec<JmapMethodCall>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JmapResponse {
    pub method_responses: Vec<JmapMethodCall>,
    pub session_state: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JmapMailbox {
    pub id: String,
    pub name: String,
    pub parent_id: Option<String>,
    pub role: Option<String>,
    pub total_emails: u64,
    pub unread_emails: u64,
}

impl JmapMailbox {
    /// Use the server's role even for localized names. Keep new registry values intact.
    pub fn special_use_role(&self) -> Option<&str> {
        match self.role.as_deref() {
            Some("spam") => Some("junk"),
            role => role,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JmapEmailAddress {
    pub name: Option<String>,
    pub email: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JmapEmailHeader {
    pub id: String,
    pub thread_id: String,
    pub mailbox_ids: HashMap<String, bool>,
    pub subject: Option<String>,
    pub from: Option<Vec<JmapEmailAddress>>,
    pub to: Option<Vec<JmapEmailAddress>>,
    pub received_at: String,
    pub preview: String,
    pub has_attachment: bool,
    pub keywords: HashMap<String, bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JmapGet<T> {
    pub account_id: String,
    /// Object state for this data type. Only an Email state can seed Email/changes.
    pub state: String,
    pub list: Vec<T>,
    pub not_found: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JmapEmailQuery {
    pub account_id: String,
    pub query_state: String,
    pub can_calculate_changes: bool,
    pub position: u64,
    pub ids: Vec<String>,
    pub total: Option<u64>,
    pub limit: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JmapEmailChanges {
    pub account_id: String,
    pub old_state: String,
    pub new_state: String,
    pub has_more_changes: bool,
    pub created: Vec<String>,
    pub updated: Vec<String>,
    pub destroyed: Vec<String>,
}

impl JmapEmailChanges {
    /// After committing this page and its new_state together, continue if needed.
    pub fn next_since_state(&self) -> Option<&str> {
        self.has_more_changes.then_some(self.new_state.as_str())
    }
}

/// Result of parsing `Email/changes` with explicit full-resync recovery on
/// RFC 8620 `cannotCalculateChanges`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JmapChangesOutcome {
    Delta(JmapEmailChanges),
    FullResyncRequired,
}

/// Guards a multi-page `Email/changes` sync loop against unbounded pagination
/// and cyclic state transitions (`s1 -> s2 -> s1`).
#[derive(Debug, Clone)]
pub struct JmapPaginationGuard {
    current_state: String,
    max_pages: usize,
    pages_seen: usize,
    visited_states: HashSet<String>,
    finished: bool,
}

impl JmapPaginationGuard {
    pub fn new(initial_state: &str, max_pages: usize) -> Result<Self, JmapError> {
        if initial_state.trim().is_empty()
            || initial_state.chars().any(char::is_control)
            || max_pages == 0
        {
            return Err(JmapError::InvalidResponse(
                "invalid JMAP pagination guard parameters",
            ));
        }
        let mut visited_states = HashSet::new();
        visited_states.insert(initial_state.to_owned());
        Ok(Self {
            current_state: initial_state.to_owned(),
            max_pages,
            pages_seen: 0,
            visited_states,
            finished: false,
        })
    }

    /// Validate and record one `Email/changes` page. Returns `Ok(Some(next_state))`
    /// when another page should be fetched, or `Ok(None)` when the round is complete.
    pub fn record_page(&mut self, page: &JmapEmailChanges) -> Result<Option<&str>, JmapError> {
        if self.finished {
            return Err(JmapError::InvalidResponse(
                "JMAP pagination already completed",
            ));
        }
        if page.old_state != self.current_state
            || page.new_state.trim().is_empty()
            || page.new_state.chars().any(char::is_control)
        {
            return Err(JmapError::InvalidResponse(
                "mismatched or invalid Email/changes state",
            ));
        }
        let unchanged =
            page.created.is_empty() && page.updated.is_empty() && page.destroyed.is_empty();
        if page.new_state == self.current_state {
            if page.has_more_changes || !unchanged {
                return Err(JmapError::InvalidResponse(
                    "mismatched or stalled Email/changes cursor",
                ));
            }
            self.pages_seen += 1;
            self.finished = true;
            return Ok(None);
        }
        if self.visited_states.contains(&page.new_state) {
            return Err(JmapError::InvalidResponse(
                "cyclic Email/changes state detected",
            ));
        }
        let next_count = self.pages_seen + 1;
        if next_count > self.max_pages || (page.has_more_changes && next_count >= self.max_pages) {
            return Err(JmapError::InvalidResponse(
                "JMAP pagination max_pages limit exceeded",
            ));
        }
        self.pages_seen = next_count;
        self.visited_states.insert(page.new_state.clone());
        self.current_state = page.new_state.clone();
        if page.has_more_changes {
            Ok(Some(self.current_state.as_str()))
        } else {
            self.finished = true;
            Ok(None)
        }
    }

    pub fn current_state(&self) -> &str {
        &self.current_state
    }

    pub fn pages_seen(&self) -> usize {
        self.pages_seen
    }

    pub fn is_finished(&self) -> bool {
        self.finished
    }
}

const MAILBOX_GET: &str = "Mailbox/get";
const EMAIL_QUERY: &str = "Email/query";
const EMAIL_GET: &str = "Email/get";
const EMAIL_CHANGES: &str = "Email/changes";
const MAILBOX_CALL: &str = "m1";
const QUERY_CALL: &str = "q1";
const GET_CALL: &str = "g1";
const CHANGES_CALL: &str = "c1";

fn request(method: &str, args: Value, call_id: &str) -> JmapRequest {
    JmapRequest {
        using: vec![CORE_CAPABILITY.into(), MAIL_CAPABILITY.into()],
        method_calls: vec![JmapMethodCall(method.into(), args, call_id.into())],
    }
}

pub fn build_mailbox_get(account_id: &str) -> JmapRequest {
    request(
        MAILBOX_GET,
        json!({
            "accountId": account_id,
            "ids": null,
            "properties": ["id", "name", "parentId", "role", "totalEmails", "unreadEmails"]
        }),
        MAILBOX_CALL,
    )
}

/// Query newest first, optionally restricted to one mailbox.
pub fn build_email_query(
    account_id: &str,
    mailbox_id: Option<&str>,
    position: u64,
    limit: u32,
) -> JmapRequest {
    request(
        EMAIL_QUERY,
        json!({
            "accountId": account_id,
            "filter": mailbox_id.map(|id| json!({"inMailbox": id})),
            "sort": [{"property": "receivedAt", "isAscending": false}],
            "position": position,
            "limit": limit
        }),
        QUERY_CALL,
    )
}

fn header_args(account_id: &str) -> Value {
    json!({
        "accountId": account_id,
        "properties": ["id", "threadId", "mailboxIds", "subject", "from", "to",
                       "receivedAt", "preview", "hasAttachment", "keywords"]
    })
}

pub fn build_email_get(account_id: &str, ids: &[String]) -> JmapRequest {
    let mut args = header_args(account_id);
    args["ids"] = json!(ids);
    request(EMAIL_GET, args, GET_CALL)
}

/// Resolve the ids on the server via RFC 8620 §3.7 result references.
pub fn build_email_query_get(
    account_id: &str,
    mailbox_id: Option<&str>,
    position: u64,
    limit: u32,
) -> JmapRequest {
    let mut batch = build_email_query(account_id, mailbox_id, position, limit);
    let mut args = header_args(account_id);
    args["#ids"] = json!({"resultOf": QUERY_CALL, "name": EMAIL_QUERY, "path": "/ids"});
    batch
        .method_calls
        .push(JmapMethodCall(EMAIL_GET.into(), args, GET_CALL.into()));
    batch
}

pub fn build_email_changes(
    account_id: &str,
    since_state: &str,
    max_changes: Option<NonZeroU32>,
) -> JmapRequest {
    let mut args = json!({"accountId": account_id, "sinceState": since_state});
    if let Some(limit) = max_changes {
        args["maxChanges"] = json!(limit.get());
    }
    request(EMAIL_CHANGES, args, CHANGES_CALL)
}

pub fn parse_response(bytes: &[u8]) -> Result<JmapResponse, JmapError> {
    Ok(serde_json::from_slice(bytes)?)
}

impl JmapResponse {
    // These read methods each produce exactly one response per call id. A method
    // error can arrive in an otherwise successful HTTP 200 batch.
    fn result<T: DeserializeOwned>(
        &self,
        method: &'static str,
        call_id: &str,
        account_id: &str,
    ) -> Result<T, JmapError> {
        let mut matches = self
            .method_responses
            .iter()
            .filter(|call| call.2 == call_id);
        let Some(JmapMethodCall(name, args, _)) = matches.next() else {
            return Err(JmapError::InvalidResponse("missing call id"));
        };
        if matches.next().is_some() {
            return Err(JmapError::InvalidResponse("duplicate call id"));
        }
        if name == "error" {
            let kind = args["type"]
                .as_str()
                .ok_or(JmapError::InvalidResponse("missing error type"))?;
            if method == EMAIL_CHANGES && kind == "cannotCalculateChanges" {
                return Err(JmapError::CannotCalculateChanges);
            }
            return Err(JmapError::Method {
                method,
                kind: kind.into(),
            });
        }
        if name != method || args["accountId"].as_str() != Some(account_id) {
            return Err(JmapError::InvalidResponse("wrong method or account"));
        }
        Ok(T::deserialize(args)?)
    }
}

pub fn parse_mailbox_get(
    response: &JmapResponse,
    account_id: &str,
) -> Result<JmapGet<JmapMailbox>, JmapError> {
    response.result(MAILBOX_GET, MAILBOX_CALL, account_id)
}

pub fn parse_email_query(
    response: &JmapResponse,
    account_id: &str,
) -> Result<JmapEmailQuery, JmapError> {
    response.result(EMAIL_QUERY, QUERY_CALL, account_id)
}

pub fn parse_email_get(
    response: &JmapResponse,
    account_id: &str,
    ids: &[String],
) -> Result<JmapGet<JmapEmailHeader>, JmapError> {
    let page: JmapGet<JmapEmailHeader> = response.result(EMAIL_GET, GET_CALL, account_id)?;
    // RFC 8621 §4.1.1 represents membership and keywords as true-valued sets.
    for email in &page.list {
        if email.mailbox_ids.is_empty()
            || email
                .mailbox_ids
                .values()
                .chain(email.keywords.values())
                .any(|&value| !value)
        {
            return Err(JmapError::InvalidResponse("invalid mailbox or keyword set"));
        }
    }
    // Every distinct requested id must be accounted for exactly once (§5.1).
    let mut missing: HashSet<_> = ids.iter().collect();
    for id in page
        .list
        .iter()
        .map(|email| &email.id)
        .chain(&page.not_found)
    {
        if !missing.remove(id) {
            return Err(JmapError::InvalidResponse(
                "duplicate or unrequested email id",
            ));
        }
    }
    if !missing.is_empty() {
        return Err(JmapError::InvalidResponse("incomplete Email/get"));
    }
    Ok(page)
}

pub fn parse_email_query_get(
    response: &JmapResponse,
    account_id: &str,
) -> Result<(JmapEmailQuery, JmapGet<JmapEmailHeader>), JmapError> {
    let query = parse_email_query(response, account_id)?;
    let headers = parse_email_get(response, account_id, &query.ids)?;
    Ok((query, headers))
}

pub fn parse_email_changes(
    response: &JmapResponse,
    account_id: &str,
    since_state: &str,
) -> Result<JmapEmailChanges, JmapError> {
    if since_state.trim().is_empty() || since_state.chars().any(char::is_control) {
        return Err(JmapError::InvalidResponse("empty Email/changes state"));
    }
    let page: JmapEmailChanges = response.result(EMAIL_CHANGES, CHANGES_CALL, account_id)?;
    if page.new_state.trim().is_empty() || page.new_state.chars().any(char::is_control) {
        return Err(JmapError::InvalidResponse("empty Email/changes state"));
    }
    let unchanged = page.created.is_empty() && page.updated.is_empty() && page.destroyed.is_empty();
    if page.old_state != since_state
        || (page.new_state == since_state && (page.has_more_changes || !unchanged))
    {
        return Err(JmapError::InvalidResponse(
            "mismatched or stalled Email/changes cursor",
        ));
    }
    validate_email_change_ids(&page)?;
    Ok(page)
}

/// Parse `Email/changes` and convert RFC 8620 `cannotCalculateChanges` into an
/// explicit `JmapChangesOutcome::FullResyncRequired` recovery signal.
pub fn parse_email_changes_or_resync(
    response: &JmapResponse,
    account_id: &str,
    since_state: &str,
) -> Result<JmapChangesOutcome, JmapError> {
    match parse_email_changes(response, account_id, since_state) {
        Ok(page) => Ok(JmapChangesOutcome::Delta(page)),
        Err(JmapError::CannotCalculateChanges) => Ok(JmapChangesOutcome::FullResyncRequired),
        Err(err) => Err(err),
    }
}

/// RFC 8620 §5.2: every ID in `created`, `updated`, and `destroyed` must be
/// non-empty and must appear at most once across all three arrays.
pub fn validate_email_change_ids(page: &JmapEmailChanges) -> Result<(), JmapError> {
    let mut seen =
        HashSet::with_capacity(page.created.len() + page.updated.len() + page.destroyed.len());
    for id in page
        .created
        .iter()
        .chain(&page.updated)
        .chain(&page.destroyed)
    {
        if id.trim().is_empty() || id.chars().any(char::is_control) {
            return Err(JmapError::InvalidResponse(
                "invalid email id in Email/changes",
            ));
        }
        if !seen.insert(id.as_str()) {
            return Err(JmapError::InvalidResponse(
                "duplicate or conflicting email id in Email/changes",
            ));
        }
    }
    Ok(())
}

// Mirror safe_fetch's public-address policy for both literal hosts and DNS.
// A URL check alone cannot protect against a name resolving to a private IP.
fn public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            !matches!(
                (a, b, c),
                (0 | 10 | 127 | 224..=255, _, _)
                    | (100, 64..=127, _)
                    | (169, 254, _)
                    | (172, 16..=31, _)
                    | (192, 0, 0 | 2)
                    | (192, 88, 99)
                    | (192, 168, _)
                    | (198, 18 | 19, _)
                    | (198, 51, 100)
                    | (203, 0, 113)
            )
        }
        IpAddr::V6(ip) => {
            let [first, second, ..] = ip.segments();
            first & 0xe000 == 0x2000
                && !(first == 0x2001 && (second < 0x0200 || second == 0x0db8))
                && first != 0x2002
                && first != 0x3fff
        }
    }
}

/// Validate syntax and literals before handing the URL to the DNS-filtered client.
pub fn validate_session_url(raw: &str) -> Result<Url, JmapError> {
    let (scheme, rest) = raw.split_once("://").ok_or(JmapError::UnsafeUrl)?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if !scheme.eq_ignore_ascii_case("https")
        || authority.is_empty()
        || authority.contains('@')
        || authority.contains('{')
        || authority.contains('}')
        || raw.contains('\\')
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(JmapError::UnsafeUrl);
    }
    // Reject raw dot-segments ("." / ".." or percent-encoded equivalents) in the
    // path so normalization cannot silently shift an endpoint across scopes.
    let path_and_query = rest.get(authority.len()..).unwrap_or_default();
    let raw_path = path_and_query.split(['?', '#']).next().unwrap_or_default();
    for segment in raw_path.split('/') {
        let lower = segment.to_ascii_lowercase();
        let decoded = lower.replace("%2e", ".");
        if matches!(decoded.as_str(), "." | "..") {
            return Err(JmapError::UnsafeUrl);
        }
    }
    let url = Url::parse(raw).map_err(|_| JmapError::UnsafeUrl)?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.port() == Some(0)
    {
        return Err(JmapError::UnsafeUrl);
    }
    let allowed = match url.host() {
        Some(Host::Ipv4(ip)) => public_ip(ip.into()),
        Some(Host::Ipv6(ip)) => public_ip(ip.into()),
        Some(Host::Domain(host)) => {
            let domain = host.trim_end_matches('.');
            domain.contains('.')
                && !domain.split('.').any(str::is_empty)
                && !["localhost", "local", "localdomain", "internal", "home.arpa"]
                    .iter()
                    .any(|suffix| {
                        domain
                            .strip_suffix(*suffix)
                            .is_some_and(|prefix| prefix.is_empty() || prefix.ends_with('.'))
                    })
        }
        None => false,
    };
    if !allowed {
        return Err(JmapError::UnsafeUrl);
    }
    Ok(url)
}

struct PublicDns;

impl reqwest::dns::Resolve for PublicDns {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        Box::pin(async move {
            let addresses: Vec<_> = tokio::net::lookup_host((name.as_str(), 0))
                .await?
                .filter(|address| public_ip(address.ip()))
                .collect();
            if addresses.is_empty() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "No public JMAP address",
                )
                .into());
            }
            Ok(Box::new(addresses.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

/// Validate that `raw_url` is a safe public HTTPS URL sharing the exact
/// scheme, host, and port origin of `session_url`.
pub fn validate_same_origin(session_url: &Url, raw_url: &str) -> Result<Url, JmapError> {
    let target = validate_session_url(raw_url)?;
    if target.origin() != session_url.origin() {
        return Err(JmapError::UntrustedOrigin);
    }
    Ok(target)
}

pub fn trusted_api_url(session_url: &Url, session: &JmapSession) -> Result<Url, JmapError> {
    validate_same_origin(session_url, &session.api_url)
}

/// Strictly verify that `session.download_url` shares the exact trusted origin
/// of `session_url` before any authenticated blob request may target it.
pub fn trusted_download_url(session_url: &Url, session: &JmapSession) -> Result<Url, JmapError> {
    validate_same_origin(session_url, &session.download_url)
}

/// Strictly verify that `session.upload_url` shares the exact trusted origin
/// of `session_url`.
pub fn trusted_upload_url(session_url: &Url, session: &JmapSession) -> Result<Url, JmapError> {
    validate_same_origin(session_url, &session.upload_url)
}

/// Expand the RFC 8620 §6.2 `downloadUrl` URI template with strict percent-encoding
/// and double same-origin verification (both before and after substitution).
pub fn expand_trusted_download_url(
    session_url: &Url,
    session: &JmapSession,
    account_id: &str,
    blob_id: &str,
    name: &str,
    content_type: &str,
) -> Result<Url, JmapError> {
    trusted_download_url(session_url, session)?;
    for value in [account_id, blob_id, name, content_type] {
        if value.trim().is_empty() || value.chars().any(char::is_control) {
            return Err(JmapError::UnsafeUrl);
        }
    }
    let encode = |v: &str| utf8_percent_encode(v, URI_TEMPLATE_ENCODE_SET).to_string();
    let expanded = session
        .download_url
        .replace("{accountId}", &encode(account_id))
        .replace("{blobId}", &encode(blob_id))
        .replace("{name}", &encode(name))
        .replace("{type}", &encode(content_type));
    if expanded.contains('{') || expanded.contains('}') {
        return Err(JmapError::UnsafeUrl);
    }
    validate_same_origin(session_url, &expanded)
}

fn build_bearer_header(token: &str) -> Result<Zeroizing<String>, JmapError> {
    if token.is_empty()
        || token.len() > MAX_TOKEN_BYTES
        || !token.bytes().all(|byte| byte.is_ascii_graphic())
    {
        return Err(JmapError::InvalidToken);
    }
    let mut bearer = Zeroizing::new(String::with_capacity("Bearer ".len() + token.len()));
    bearer.push_str("Bearer ");
    bearer.push_str(token);
    HeaderValue::from_str(&bearer).map_err(|_| JmapError::InvalidToken)?;
    Ok(bearer)
}

fn sensitive_header(bearer: &Zeroizing<String>) -> Result<HeaderValue, JmapError> {
    let mut value = HeaderValue::from_str(bearer).map_err(|_| JmapError::InvalidToken)?;
    value.set_sensitive(true);
    Ok(value)
}

fn transport_error(error: reqwest::Error) -> JmapError {
    JmapError::Transport(error.without_url())
}

async fn read_json_body(request: reqwest::RequestBuilder) -> Result<Vec<u8>, JmapError> {
    let mut response = request
        .header(ACCEPT, "application/json")
        .send()
        .await
        .map_err(transport_error)?;
    if response.status() != reqwest::StatusCode::OK {
        return Err(JmapError::Status(response.status()));
    }
    if response
        .content_length()
        .is_some_and(|n| n > MAX_RESPONSE_BYTES as u64)
    {
        return Err(JmapError::TooLarge);
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(transport_error)? {
        if chunk.len() > MAX_RESPONSE_BYTES - body.len() {
            return Err(JmapError::TooLarge);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

/// A pooled, authenticated client bound to the primary mail account.
/// Bearer credentials are stored in `Zeroizing<String>` and wiped on drop.
pub struct JmapClient {
    http: reqwest::Client,
    authorization: Zeroizing<String>,
    session_url: Url,
    api_url: Url,
    session: JmapSession,
}

impl fmt::Debug for JmapClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("JmapClient")
            .field("session_url", &self.session_url.as_str())
            .field("api_url", &self.api_url.as_str())
            .field("authorization", &"[redacted]")
            .finish()
    }
}

impl JmapClient {
    /// Supply the provider's HTTPS session resource. Redirects require a separate
    /// trust decision and are never followed automatically.
    pub async fn connect(session_url: &str, token: &str) -> Result<Self, JmapError> {
        let url = validate_session_url(session_url)?;
        let authorization = build_bearer_header(token)?;
        let auth_header = sensitive_header(&authorization)?;
        let http = reqwest::Client::builder()
            .https_only(true)
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .dns_resolver(Arc::new(PublicDns))
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .user_agent("guvercin/1.0")
            .build()
            .map_err(transport_error)?;
        let request = http.get(url.clone()).header(AUTHORIZATION, auth_header);
        let session = parse_session(&read_json_body(request).await?)?;
        let api_url = trusted_api_url(&url, &session)?;
        Ok(Self {
            http,
            authorization,
            session_url: url,
            api_url,
            session,
        })
    }

    pub fn session(&self) -> &JmapSession {
        &self.session
    }

    pub fn trusted_download_url(&self) -> Result<Url, JmapError> {
        trusted_download_url(&self.session_url, &self.session)
    }

    pub fn trusted_upload_url(&self) -> Result<Url, JmapError> {
        trusted_upload_url(&self.session_url, &self.session)
    }

    pub fn expand_download_url(
        &self,
        blob_id: &str,
        name: &str,
        content_type: &str,
    ) -> Result<Url, JmapError> {
        let account_id = self.session.primary_mail_account()?;
        expand_trusted_download_url(
            &self.session_url,
            &self.session,
            account_id,
            blob_id,
            name,
            content_type,
        )
    }

    async fn execute(&self, request: JmapRequest) -> Result<JmapResponse, JmapError> {
        let auth_header = sensitive_header(&self.authorization)?;
        let post = self
            .http
            .post(self.api_url.clone())
            .header(AUTHORIZATION, auth_header)
            .json(&request);
        parse_response(&read_json_body(post).await?)
    }

    pub async fn mailbox_get(&self) -> Result<JmapGet<JmapMailbox>, JmapError> {
        let account = self.session.primary_mail_account()?;
        let response = self.execute(build_mailbox_get(account)).await?;
        parse_mailbox_get(&response, account)
    }

    pub async fn email_query(
        &self,
        mailbox_id: Option<&str>,
        position: u64,
        limit: u32,
    ) -> Result<JmapEmailQuery, JmapError> {
        let account = self.session.primary_mail_account()?;
        let response = self
            .execute(build_email_query(account, mailbox_id, position, limit))
            .await?;
        parse_email_query(&response, account)
    }

    pub async fn email_get(&self, ids: &[String]) -> Result<JmapGet<JmapEmailHeader>, JmapError> {
        let account = self.session.primary_mail_account()?;
        let response = self.execute(build_email_get(account, ids)).await?;
        parse_email_get(&response, account, ids)
    }

    pub async fn email_query_get(
        &self,
        mailbox_id: Option<&str>,
        position: u64,
        limit: u32,
    ) -> Result<(JmapEmailQuery, JmapGet<JmapEmailHeader>), JmapError> {
        let account = self.session.primary_mail_account()?;
        let response = self
            .execute(build_email_query_get(account, mailbox_id, position, limit))
            .await?;
        parse_email_query_get(&response, account)
    }

    /// Fetch one page so the caller can atomically persist data and new_state.
    /// Start from Email/get's state and repeat while next_since_state() is Some.
    pub async fn email_changes(
        &self,
        since_state: &str,
        max_changes: Option<NonZeroU32>,
    ) -> Result<JmapEmailChanges, JmapError> {
        let account = self.session.primary_mail_account()?;
        let response = self
            .execute(build_email_changes(account, since_state, max_changes))
            .await?;
        parse_email_changes(&response, account, since_state)
    }

    /// Fetch up to `max_pages` of `Email/changes`, enforcing cyclic-state and
    /// max-page pagination guards. Returns `Ok(None)` when `cannotCalculateChanges`
    /// requires a full resync.
    pub async fn email_changes_bounded(
        &self,
        since_state: &str,
        max_changes: Option<NonZeroU32>,
        max_pages: usize,
    ) -> Result<Option<Vec<JmapEmailChanges>>, JmapError> {
        let mut guard = JmapPaginationGuard::new(since_state, max_pages)?;
        let mut pages = Vec::new();
        loop {
            let cursor = guard.current_state().to_owned();
            match self.email_changes(&cursor, max_changes).await {
                Ok(page) => {
                    let has_next = guard.record_page(&page)?.is_some();
                    pages.push(page);
                    if !has_next {
                        return Ok(Some(pages));
                    }
                }
                Err(JmapError::CannotCalculateChanges) => return Ok(None),
                Err(err) => return Err(err),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session_data() -> Value {
        json!({
            "capabilities": {
                "urn:ietf:params:jmap:core": {"maxObjectsInGet": 500},
                "urn:ietf:params:jmap:mail": {},
                "urn:example:extension": {"v": 1}
            },
            "accounts": {"a": {"name": "Personal", "accountCapabilities": {
                "urn:ietf:params:jmap:mail": {}
            }}},
            "primaryAccounts": {
                "urn:ietf:params:jmap:mail": "a",
                "urn:ietf:params:jmap:submission": "b"
            },
            "apiUrl": "https://mail.example.org/jmap/api",
            "downloadUrl": "https://files.example.org/{accountId}/{blobId}/{name}?type={type}",
            "uploadUrl": "https://mail.example.org/upload/{accountId}/",
            "state": "session-1"
        })
    }

    fn response(calls: Value) -> JmapResponse {
        let envelope = json!({"methodResponses": calls, "sessionState": "session-1"});
        parse_response(&serde_json::to_vec(&envelope).unwrap()).unwrap()
    }

    #[test]
    fn session_selects_mail_and_preserves_templates_and_extensions() {
        let data = session_data();
        let session = parse_session(&serde_json::to_vec(&data).unwrap()).unwrap();
        assert_eq!(session.primary_mail_account().unwrap(), "a");
        assert_eq!(session.state.as_deref(), Some("session-1"));
        assert_eq!(
            session.capabilities[CORE_CAPABILITY]["maxObjectsInGet"],
            500
        );
        assert_eq!(session.capabilities["urn:example:extension"]["v"], 1);
        assert_eq!(data["downloadUrl"], session.download_url);
        assert_eq!(data["uploadUrl"], session.upload_url);
        let url = validate_session_url("https://mail.example.org:443/.well-known/jmap").unwrap();
        assert_eq!(trusted_api_url(&url, &session).unwrap().path(), "/jmap/api");
    }

    #[test]
    fn missing_capability_or_primary_account_is_actionable() {
        for key in [CORE_CAPABILITY, MAIL_CAPABILITY] {
            let mut data = session_data();
            data["capabilities"].as_object_mut().unwrap().remove(key);
            assert!(matches!(
                parse_session(data.to_string().as_bytes()),
                Err(JmapError::MissingCapability)
            ));
        }
        let mut data = session_data();
        data["primaryAccounts"][MAIL_CAPABILITY] = json!("");
        assert!(matches!(
            parse_session(data.to_string().as_bytes()),
            Err(JmapError::MissingAccount)
        ));
    }

    #[test]
    fn mailbox_roles_are_independent_of_names_and_hierarchy() {
        let request = serde_json::to_value(build_mailbox_get("a")).unwrap();
        assert_eq!(request["using"], json!([CORE_CAPABILITY, MAIL_CAPABILITY]));
        assert_eq!(
            request["methodCalls"],
            json!([["Mailbox/get", {
                "accountId": "a", "ids": null,
                "properties": ["id", "name", "parentId", "role", "totalEmails", "unreadEmails"]
            }, "m1"]])
        );
        let result = response(json!([["Mailbox/get", {
            "accountId": "a", "state": "mb-7", "notFound": [],
            "list": [
                {"id":"i","name":"Gelen","parentId":null,"role":"inbox","totalEmails":19,"unreadEmails":2},
                {"id":"s","name":"Gönderilen","parentId":null,"role":"sent","totalEmails":5,"unreadEmails":0},
                {"id":"x","name":"Trash","parentId":"i","role":null,"totalEmails":0,"unreadEmails":0},
                {"id":"j","name":"Spam","parentId":null,"role":"spam","totalEmails":1,"unreadEmails":0}
            ]
        }, "m1"]]));
        let page = parse_mailbox_get(&result, "a").unwrap();
        assert_eq!(page.state, "mb-7");
        assert_eq!(page.list[0].special_use_role(), Some("inbox"));
        assert_eq!(page.list[0].total_emails, 19);
        assert_eq!(page.list[0].unread_emails, 2);
        assert_eq!(page.list[1].special_use_role(), Some("sent"));
        assert_eq!(page.list[2].special_use_role(), None);
        assert_eq!(page.list[2].parent_id.as_deref(), Some("i"));
        assert_eq!(page.list[3].special_use_role(), Some("junk"));
    }

    #[test]
    fn batch_uses_result_reference_while_direct_get_uses_explicit_ids() {
        let batch = serde_json::to_value(build_email_query_get("a", Some("i"), 10, 25)).unwrap();
        let calls = batch["methodCalls"].as_array().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(
            calls[0],
            json!(["Email/query", {
                "accountId": "a", "filter": {"inMailbox": "i"},
                "position": 10, "limit": 25, "sort": [{"property":"receivedAt","isAscending":false}]
            }, "q1"])
        );
        assert_eq!(calls[1][0], "Email/get");
        assert_eq!(calls[1][2], "g1");
        let args = &calls[1][1];
        assert!(args.get("ids").is_none());
        assert_eq!(
            args["#ids"],
            json!({"resultOf":"q1","name":"Email/query","path":"/ids"})
        );
        let direct = serde_json::to_value(build_email_get("a", &["e".into()])).unwrap();
        let direct_args = &direct["methodCalls"][0][1];
        assert_eq!(direct_args["ids"], json!(["e"]));
        assert!(direct_args.get("#ids").is_none());
        assert_eq!(direct_args["properties"], args["properties"]);
    }

    #[test]
    fn batch_matches_calls_and_preserves_both_states_and_all_memberships() {
        let result = response(json!([
            ["Email/query", {"accountId":"a","queryState":"q-state","canCalculateChanges":true,
                "position":0,"ids":["e","gone"],"total":2}, "q1"],
            ["Email/get", {"accountId":"a","state":"object-state","notFound":["gone"],"list":[{
                "id":"e","threadId":"t","mailboxIds":{"i":true,"work":true},
                "subject":null,"from":[{"name":null,"email":"sender@example.org"}],"to":null,
                "receivedAt":"2026-12-01T10:00:00Z","preview":"Merhaba","hasAttachment":true,
                "keywords":{"$seen":true,"work":true}
            }]}, "g1"]
        ]));
        let (query, page) = parse_email_query_get(&result, "a").unwrap();
        assert_eq!(query.query_state, "q-state");
        assert_eq!(query.total, Some(2));
        assert_eq!(page.state, "object-state");
        assert_eq!(page.not_found, ["gone"]);
        let email = &page.list[0];
        assert_eq!(email.thread_id, "t");
        assert!(email.mailbox_ids["i"] && email.mailbox_ids["work"]);
        assert!(email.subject.is_none() && email.to.is_none());
        assert_eq!(email.from.as_ref().unwrap()[0].email, "sender@example.org");
        assert!(email.has_attachment && email.keywords["$seen"]);
        assert_eq!(email.preview, "Merhaba");
        assert!(parse_email_query_get(&result, "other").is_err());
        assert!(parse_email_get(&result, "a", &["e".into()]).is_err());
    }

    #[test]
    fn email_get_requires_nonempty_membership_and_true_valued_sets() {
        let ids = ["e".to_string()];
        let result = response(json!([["Email/get", {
            "accountId":"a","state":"s","notFound":[],"list":[{
                "id":"e","threadId":"t","mailboxIds":{"i":true},"keywords":{},
                "subject":"Hello","from":null,"to":[{"name":"Ada","email":"ada@example.org"}],
                "receivedAt":"2026-12-01T10:00:00Z","preview":"","hasAttachment":false
            }]
        }, "g1"]]));
        assert!(parse_email_get(&result, "a", &ids).is_ok());
        for (key, value) in [
            ("mailboxIds", json!({})),
            ("mailboxIds", json!({"i":false})),
            ("keywords", json!({"$seen":false})),
        ] {
            let mut invalid = result.clone();
            invalid.method_responses[0].1["list"][0][key] = value;
            assert!(parse_email_get(&invalid, "a", &ids).is_err());
        }
    }

    #[test]
    fn invalid_or_failed_batch_does_not_become_an_empty_page() {
        let mut result = response(json!([
            ["Email/query", {"accountId":"a","queryState":"q","canCalculateChanges":false,
                "position":0,"ids":["e"]}, "q1"],
            ["error", {"type":"invalidResultReference"}, "g1"]
        ]));
        assert!(matches!(parse_email_query_get(&result, "a"),
            Err(JmapError::Method {method: "Email/get", kind}) if kind == "invalidResultReference"));
        result.method_responses.pop();
        assert!(parse_email_query_get(&result, "a").is_err());
        result
            .method_responses
            .push(result.method_responses[0].clone());
        assert!(parse_email_query(&result, "a").is_err());
        result.method_responses.pop();
        result.method_responses[0].0 = "Mailbox/get".into();
        assert!(parse_email_query(&result, "a").is_err());
        let incomplete = response(json!([["Email/get",
            {"accountId":"a","state":"s","list":[],"notFound":[]}, "g1"]]));
        assert!(parse_email_get(&incomplete, "a", &["missing".into()]).is_err());
    }

    #[test]
    fn changes_round_trip_opaque_states_across_pages() {
        let request = build_email_changes("a", "s/1=", NonZeroU32::new(3));
        assert_eq!(
            serde_json::to_value(request).unwrap()["methodCalls"],
            json!([
                ["Email/changes", {"accountId":"a","sinceState":"s/1=","maxChanges":3}, "c1"]
            ])
        );
        let first = response(json!([["Email/changes", {
            "accountId":"a","oldState":"s/1=","newState":"middle","hasMoreChanges":true,
            "created":["x"],"updated":["y"],"destroyed":["z"]
        }, "c1"]]));
        let page = parse_email_changes(&first, "a", "s/1=").unwrap();
        assert_eq!(page.created, ["x"]);
        assert_eq!(page.updated, ["y"]);
        assert_eq!(page.destroyed, ["z"]);
        let cursor = page.next_since_state().unwrap();
        let next = build_email_changes("a", cursor, None);
        assert_eq!(
            next.method_calls[0].1,
            json!({"accountId":"a","sinceState":"middle"})
        );
        let last = response(json!([["Email/changes", {
            "accountId":"a","oldState":"middle","newState":"last","hasMoreChanges":false,
            "created":[],"updated":["x"],"destroyed":[]
        }, "c1"]]));
        let done = parse_email_changes(&last, "a", cursor).unwrap();
        assert_eq!(done.new_state, "last");
        assert_eq!(done.next_since_state(), None);
    }

    #[test]
    fn changes_distinguish_no_op_stale_stalled_and_expired_states() {
        let mut result = response(json!([["Email/changes", {
            "accountId":"a","oldState":"s","newState":"s","hasMoreChanges":false,
            "created":[],"updated":[],"destroyed":[]
        }, "c1"]]));
        assert!(parse_email_changes(&result, "a", "s").is_ok());
        assert!(parse_email_changes(&result, "a", "wrong").is_err());
        result.method_responses[0].1["hasMoreChanges"] = json!(true);
        assert!(parse_email_changes(&result, "a", "s").is_err());
        result.method_responses[0].1["hasMoreChanges"] = json!(false);
        result.method_responses[0].1["created"] = json!(["x"]);
        assert!(parse_email_changes(&result, "a", "s").is_err());
        let expired = response(json!([["error", {"type":"cannotCalculateChanges"}, "c1"]]));
        assert!(matches!(
            parse_email_changes(&expired, "a", "s"),
            Err(JmapError::CannotCalculateChanges)
        ));
    }

    #[test]
    fn only_public_https_endpoints_are_accepted() {
        for url in [
            "http://mail.example.org",
            "file:///etc/passwd",
            "//mail.example.org",
            "https:mail.example.org/?url=https://elsewhere.example.org",
            "https:///missing-authority.example.org",
            "https://user:pass@mail.example.org",
            "https://mail.example.org/#fragment",
            "https://mail.example.org:0",
            "https://LOCALHOST.",
            "https://imap.localhost",
            "https://server.local",
            "https://metadata.google.internal",
            "https://intranet",
            "https://0.0.0.0",
            "https://127.1",
            "https://2130706433",
            "https://0x7f000001",
            "https://10.1.2.3",
            "https://172.31.1.2",
            "https://192.168.1.2",
            "https://100.64.0.1",
            "https://169.254.169.254/latest/",
            "https://[::1]",
            "https://[::ffff:127.0.0.1]",
            "https://[fd00::1]",
            "https://[fe80::10]",
            "https://[2002:7f00:1::]",
            "https://[::]",
        ] {
            assert!(
                matches!(validate_session_url(url), Err(JmapError::UnsafeUrl)),
                "{url}"
            );
        }
        for url in [
            "https://mail.example.org:8443/jmap/session",
            "https://8.8.8.8",
            "https://[2606:4700:4700::1111]",
        ] {
            assert!(validate_session_url(url).is_ok(), "{url}");
        }
    }

    #[test]
    fn session_cannot_redirect_credentials_or_supply_private_endpoints() {
        for field in ["apiUrl", "uploadUrl", "downloadUrl"] {
            let mut data = session_data();
            data[field] = json!("https://127.0.0.1/");
            assert!(matches!(
                parse_session(data.to_string().as_bytes()),
                Err(JmapError::UnsafeUrl)
            ));
        }
        let session = parse_session(session_data().to_string().as_bytes()).unwrap();
        for origin in ["https://other.example.org", "https://mail.example.org:8443"] {
            let url = validate_session_url(origin).unwrap();
            assert!(matches!(
                trusted_api_url(&url, &session),
                Err(JmapError::UntrustedOrigin)
            ));
        }
    }

    #[tokio::test]
    async fn connection_rejects_unsafe_inputs_before_network_io() {
        assert!(matches!(
            JmapClient::connect("https://localhost", "secret").await,
            Err(JmapError::UnsafeUrl)
        ));
        assert!(matches!(
            JmapClient::connect("https://mail.example.org", "bad\r\ntoken").await,
            Err(JmapError::InvalidToken)
        ));
    }

    fn changes_page(
        old_state: &str,
        new_state: &str,
        has_more_changes: bool,
        created: &[&str],
    ) -> JmapEmailChanges {
        JmapEmailChanges {
            account_id: "a".into(),
            old_state: old_state.into(),
            new_state: new_state.into(),
            has_more_changes,
            created: created.iter().map(|s| (*s).into()).collect(),
            updated: vec![],
            destroyed: vec![],
        }
    }

    #[test]
    fn cannot_calculate_changes_recovers_to_full_resync_outcome() {
        let expired = response(json!([["error", {"type":"cannotCalculateChanges"}, "c1"]]));
        assert_eq!(
            parse_email_changes_or_resync(&expired, "a", "s1").unwrap(),
            JmapChangesOutcome::FullResyncRequired
        );

        let valid = response(json!([["Email/changes", {
            "accountId":"a","oldState":"s1","newState":"s2","hasMoreChanges":false,
            "created":["e1"],"updated":[],"destroyed":[]
        }, "c1"]]));
        assert!(matches!(
            parse_email_changes_or_resync(&valid, "a", "s1").unwrap(),
            JmapChangesOutcome::Delta(ref p) if p.new_state == "s2" && p.created == ["e1"]
        ));

        let other_err = response(json!([["error", {"type":"serverUnavailable"}, "c1"]]));
        assert!(matches!(
            parse_email_changes_or_resync(&other_err, "a", "s1"),
            Err(JmapError::Method { method: "Email/changes", ref kind }) if kind == "serverUnavailable"
        ));
    }

    #[test]
    fn pagination_guard_tracks_multi_page_advance_and_stops_at_completion() {
        let mut guard = JmapPaginationGuard::new("s0", 5).unwrap();
        assert_eq!(guard.current_state(), "s0");
        assert_eq!(guard.pages_seen(), 0);
        assert!(!guard.is_finished());

        let next = guard
            .record_page(&changes_page("s0", "s1", true, &["m1"]))
            .unwrap();
        assert_eq!(next, Some("s1"));
        assert_eq!(guard.pages_seen(), 1);
        assert!(!guard.is_finished());

        let next = guard
            .record_page(&changes_page("s1", "s2", true, &["m2"]))
            .unwrap();
        assert_eq!(next, Some("s2"));
        assert_eq!(guard.pages_seen(), 2);

        let next = guard
            .record_page(&changes_page("s2", "s3", false, &["m3"]))
            .unwrap();
        assert_eq!(next, None);
        assert_eq!(guard.current_state(), "s3");
        assert_eq!(guard.pages_seen(), 3);
        assert!(guard.is_finished());

        // Further pages after completion must be rejected.
        assert!(guard
            .record_page(&changes_page("s3", "s4", false, &[]))
            .is_err());
    }

    #[test]
    fn pagination_guard_blocks_max_pages_overflow_and_invalid_init() {
        assert!(JmapPaginationGuard::new("", 5).is_err());
        assert!(JmapPaginationGuard::new("   ", 5).is_err());
        assert!(JmapPaginationGuard::new("s\n1", 5).is_err());
        assert!(JmapPaginationGuard::new("s0", 0).is_err());

        let mut guard = JmapPaginationGuard::new("s0", 2).unwrap();
        assert_eq!(
            guard
                .record_page(&changes_page("s0", "s1", true, &["m1"]))
                .unwrap(),
            Some("s1")
        );
        // Second page still asking for more exceeds max_pages = 2.
        assert!(matches!(
            guard.record_page(&changes_page("s1", "s2", true, &["m2"])),
            Err(JmapError::InvalidResponse(
                "JMAP pagination max_pages limit exceeded"
            ))
        ));
        // Failed record_page leaves guard state intact so a terminal 2nd page still succeeds.
        assert_eq!(guard.pages_seen(), 1);
        assert_eq!(
            guard
                .record_page(&changes_page("s1", "s2", false, &["m2"]))
                .unwrap(),
            None
        );
        assert!(guard.is_finished());
    }

    #[test]
    fn pagination_guard_detects_multi_step_state_cycles() {
        let mut guard = JmapPaginationGuard::new("s0", 10).unwrap();
        guard
            .record_page(&changes_page("s0", "s1", true, &["m1"]))
            .unwrap();
        guard
            .record_page(&changes_page("s1", "s2", true, &["m2"]))
            .unwrap();
        // Cycle back to s1 or s0 must be rejected.
        assert!(matches!(
            guard.record_page(&changes_page("s2", "s1", true, &["m3"])),
            Err(JmapError::InvalidResponse(
                "cyclic Email/changes state detected"
            ))
        ));
        assert!(matches!(
            guard.record_page(&changes_page("s2", "s0", false, &[])),
            Err(JmapError::InvalidResponse(
                "cyclic Email/changes state detected"
            ))
        ));
        assert_eq!(guard.current_state(), "s2");
        assert_eq!(guard.pages_seen(), 2);
    }

    #[test]
    fn pagination_guard_allows_single_page_noop_without_advancing() {
        let mut guard = JmapPaginationGuard::new("s0", 1).unwrap();
        assert_eq!(
            guard
                .record_page(&changes_page("s0", "s0", false, &[]))
                .unwrap(),
            None
        );
        assert!(guard.is_finished());
        assert_eq!(guard.pages_seen(), 1);

        let mut guard2 = JmapPaginationGuard::new("s0", 5).unwrap();
        assert!(guard2
            .record_page(&changes_page("s0", "s0", true, &[]))
            .is_err());
        assert!(guard2
            .record_page(&changes_page("s0", "s0", false, &["m1"]))
            .is_err());
    }

    #[test]
    fn parse_email_changes_rejects_empty_states_and_conflicting_or_duplicate_ids() {
        let ok_resp = response(json!([["Email/changes", {
            "accountId":"a","oldState":"s1","newState":"s2","hasMoreChanges":false,
            "created":["e1"],"updated":["e2"],"destroyed":["e3"]
        }, "c1"]]));
        assert!(parse_email_changes(&ok_resp, "a", "s1").is_ok());
        assert!(parse_email_changes(&ok_resp, "a", "").is_err());
        assert!(parse_email_changes(&ok_resp, "a", "  ").is_err());
        assert!(parse_email_changes(&ok_resp, "a", "s1\r\n").is_err());

        for bad in [
            json!({"accountId":"a","oldState":"s1","newState":"","hasMoreChanges":false,"created":[],"updated":[],"destroyed":[]}),
            json!({"accountId":"a","oldState":"s1","newState":"   ","hasMoreChanges":false,"created":[],"updated":[],"destroyed":[]}),
            json!({"accountId":"a","oldState":"s1","newState":"s2\n","hasMoreChanges":false,"created":[],"updated":[],"destroyed":[]}),
            json!({"accountId":"a","oldState":"s1","newState":"s2","hasMoreChanges":false,"created":[""],"updated":[],"destroyed":[]}),
            json!({"accountId":"a","oldState":"s1","newState":"s2","hasMoreChanges":false,"created":["e1","e1"],"updated":[],"destroyed":[]}),
            json!({"accountId":"a","oldState":"s1","newState":"s2","hasMoreChanges":false,"created":["e1"],"updated":["e1"],"destroyed":[]}),
            json!({"accountId":"a","oldState":"s1","newState":"s2","hasMoreChanges":false,"created":["e1"],"updated":[],"destroyed":["e1"]}),
            json!({"accountId":"a","oldState":"s1","newState":"s2","hasMoreChanges":false,"created":[],"updated":["e2"],"destroyed":["e2"]}),
        ] {
            let r = response(json!([["Email/changes", bad, "c1"]]));
            assert!(parse_email_changes(&r, "a", "s1").is_err(), "{bad}");
        }
    }

    #[test]
    fn retry_after_parses_delay_seconds_http_dates_utc_and_rejects_invalid() {
        let now = DateTime::parse_from_rfc3339("2026-05-01T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        assert_eq!(
            parse_retry_after(Some(" 45 "), now),
            Some(Duration::from_secs(45))
        );
        assert_eq!(
            parse_retry_after(Some("0"), now),
            Some(Duration::from_secs(0))
        );
        assert_eq!(
            parse_retry_after(Some("Fri, 01 May 2026 12:01:30 GMT"), now),
            Some(Duration::from_secs(90))
        );
        assert_eq!(
            parse_retry_after(Some("Fri, 01 May 2026 12:02:00 UTC"), now),
            Some(Duration::from_secs(120))
        );
        assert_eq!(
            parse_retry_after(Some("Fri, 01 May 2026 11:59:00 GMT"), now),
            Some(Duration::ZERO)
        );
        for invalid in [
            None,
            Some(""),
            Some("   "),
            Some("-10"),
            Some("+10"),
            Some("1.5"),
            Some("99999999999999999999999"),
            Some("soon"),
        ] {
            assert_eq!(parse_retry_after(invalid, now), None, "{invalid:?}");
        }
        assert!(JmapRateLimit::parse(StatusCode::TOO_MANY_REQUESTS, Some("30"), now).is_some());
        assert!(JmapRateLimit::parse(StatusCode::SERVICE_UNAVAILABLE, None, now).is_some());
        assert!(JmapRateLimit::parse(StatusCode::OK, Some("30"), now).is_none());
        assert!(JmapRateLimit::parse(StatusCode::UNAUTHORIZED, Some("30"), now).is_none());
    }

    #[test]
    fn rate_limit_effective_backoff_caps_retry_after_and_scales_exponentially() {
        let base = Duration::from_secs(2);
        let max = Duration::from_secs(60);

        let with_hint = JmapRateLimit {
            status: StatusCode::TOO_MANY_REQUESTS,
            retry_after: Some(Duration::from_secs(15)),
        };
        assert_eq!(
            with_hint.effective_backoff(0, base, max),
            Duration::from_secs(15)
        );

        let huge_hint = JmapRateLimit {
            status: StatusCode::SERVICE_UNAVAILABLE,
            retry_after: Some(Duration::from_secs(99_999)),
        };
        assert_eq!(huge_hint.effective_backoff(0, base, max), max);

        let no_hint = JmapRateLimit {
            status: StatusCode::TOO_MANY_REQUESTS,
            retry_after: None,
        };
        assert_eq!(
            no_hint.effective_backoff(0, base, max),
            Duration::from_secs(2)
        );
        assert_eq!(
            no_hint.effective_backoff(1, base, max),
            Duration::from_secs(4)
        );
        assert_eq!(
            no_hint.effective_backoff(2, base, max),
            Duration::from_secs(8)
        );
        assert_eq!(no_hint.effective_backoff(10, base, max), max);
        assert_eq!(no_hint.effective_backoff(200, base, max), max);
    }

    #[test]
    fn strict_same_origin_validates_api_download_and_upload_urls() {
        let mut data = session_data();
        data["downloadUrl"] =
            json!("https://mail.example.org/jmap/download/{accountId}/{blobId}/{name}?type={type}");
        let session = parse_session(data.to_string().as_bytes()).unwrap();
        let session_url =
            validate_session_url("https://mail.example.org:443/.well-known/jmap").unwrap();

        assert!(trusted_api_url(&session_url, &session).is_ok());
        assert!(trusted_download_url(&session_url, &session).is_ok());
        assert!(trusted_upload_url(&session_url, &session).is_ok());

        // Cross-origin downloadUrl (from default session_data) must be rejected by trusted_download_url.
        let cross_origin_session = parse_session(session_data().to_string().as_bytes()).unwrap();
        assert!(matches!(
            trusted_download_url(&session_url, &cross_origin_session),
            Err(JmapError::UntrustedOrigin)
        ));

        // Different port or trailing-dot host mismatch must also fail strict origin validation.
        for other in [
            "https://mail.example.org:8443/jmap/api",
            "https://mail.example.org./jmap/api",
            "https://sub.mail.example.org/jmap/api",
        ] {
            assert!(matches!(
                validate_same_origin(&session_url, other),
                Err(JmapError::UntrustedOrigin)
            ));
        }
    }

    #[test]
    fn expand_trusted_download_url_encodes_params_and_blocks_origin_or_path_escape() {
        let mut data = session_data();
        data["downloadUrl"] =
            json!("https://mail.example.org/download/{accountId}/{blobId}/{name}?type={type}");
        let session = parse_session(data.to_string().as_bytes()).unwrap();
        let session_url =
            validate_session_url("https://mail.example.org/.well-known/jmap").unwrap();

        let url = expand_trusted_download_url(
            &session_url,
            &session,
            "acc-1",
            "blob/42",
            "my report.pdf",
            "application/pdf",
        )
        .unwrap();
        assert_eq!(url.origin(), session_url.origin());
        assert_eq!(
            url.as_str(),
            "https://mail.example.org/download/acc-1/blob%2F42/my%20report.pdf?type=application%2Fpdf"
        );

        // Parameter containing "@evil.example" stays percent-encoded inside path, same origin.
        let encoded = expand_trusted_download_url(
            &session_url,
            &session,
            "u@evil.example",
            "b1",
            "a.txt",
            "text/plain",
        )
        .unwrap();
        assert_eq!(encoded.origin(), session_url.origin());
        assert!(encoded.as_str().contains("u%40evil.example"));

        // Dot-segment filename ".." must be blocked after expansion.
        assert!(matches!(
            expand_trusted_download_url(&session_url, &session, "a", "b1", "..", "text/plain"),
            Err(JmapError::UnsafeUrl)
        ));
        // Empty or control parameter rejected.
        assert!(expand_trusted_download_url(&session_url, &session, "a", "", "f", "t/p").is_err());
        assert!(
            expand_trusted_download_url(&session_url, &session, "a", "b", "f\r\n", "t/p").is_err()
        );
        // Unexpanded placeholder rejected.
        let mut leftover = session.clone();
        leftover.download_url =
            "https://mail.example.org/download/{accountId}/{blobId}/{unknown}".into();
        assert!(matches!(
            expand_trusted_download_url(&session_url, &leftover, "a", "b", "f", "t/p"),
            Err(JmapError::UnsafeUrl)
        ));
    }

    #[test]
    fn validate_session_url_rejects_dot_segments_and_template_braces_in_authority() {
        for bad in [
            "https://{accountId}.example.org/jmap/api",
            "https://mail.example.org/jmap/../admin",
            "https://mail.example.org/jmap/%2e%2e/admin",
            "https://mail.example.org/jmap/%2E/api",
            "https://mail.example.org/./api",
        ] {
            assert!(
                matches!(validate_session_url(bad), Err(JmapError::UnsafeUrl)),
                "{bad}"
            );
        }
        // RFC 8620 discovery path .well-known must remain allowed.
        assert!(validate_session_url("https://mail.example.org/.well-known/jmap").is_ok());
    }

    #[test]
    fn bearer_token_validation_enforces_printable_ascii_length_and_zeroizing_header() {
        for bad in [
            "",
            " ",
            "tok en",
            "tok\ten",
            "tok\nen",
            "tok\x00en",
            "tok\x7fen",
            "tökén",
        ] {
            assert!(
                matches!(build_bearer_header(bad), Err(JmapError::InvalidToken)),
                "{bad:?}"
            );
        }
        let oversized = "a".repeat(MAX_TOKEN_BYTES + 1);
        assert!(matches!(
            build_bearer_header(&oversized),
            Err(JmapError::InvalidToken)
        ));

        let bearer = build_bearer_header("valid-fastmail-token-123").unwrap();
        assert_eq!(&*bearer, "Bearer valid-fastmail-token-123");
        let header = sensitive_header(&bearer).unwrap();
        assert!(header.is_sensitive());
        assert_eq!(header, "Bearer valid-fastmail-token-123");
    }

    #[test]
    fn jmap_error_classification_helpers_distinguish_resync_retryable_and_auth() {
        assert!(JmapError::CannotCalculateChanges.requires_full_resync());
        assert!(!JmapError::CannotCalculateChanges.is_retryable());
        assert!(!JmapError::CannotCalculateChanges.is_auth_expired());

        let method_resync = JmapError::Method {
            method: "Email/queryChanges",
            kind: "cannotCalculateChanges".into(),
        };
        assert!(method_resync.requires_full_resync());

        for status in [
            StatusCode::REQUEST_TIMEOUT,
            StatusCode::TOO_MANY_REQUESTS,
            StatusCode::INTERNAL_SERVER_ERROR,
            StatusCode::BAD_GATEWAY,
            StatusCode::SERVICE_UNAVAILABLE,
            StatusCode::GATEWAY_TIMEOUT,
        ] {
            assert!(JmapError::Status(status).is_retryable(), "{status}");
            assert!(!JmapError::Status(status).is_auth_expired(), "{status}");
        }
        for kind in [
            "serverUnavailable",
            "serverFail",
            "serverPartialFail",
            "rateLimit",
        ] {
            assert!(
                JmapError::Method {
                    method: "Email/changes",
                    kind: kind.into(),
                }
                .is_retryable(),
                "{kind}"
            );
        }
        for err in [
            JmapError::InvalidToken,
            JmapError::Status(StatusCode::UNAUTHORIZED),
            JmapError::Status(StatusCode::FORBIDDEN),
        ] {
            assert!(err.is_auth_expired());
            assert!(!err.is_retryable());
        }
        assert!(!JmapError::UnsafeUrl.is_retryable());
        assert!(!JmapError::UnsafeUrl.is_auth_expired());
        assert!(!JmapError::UnsafeUrl.requires_full_resync());
    }
}
