//! Read-only JMAP mail client (RFC 8620 and RFC 8621).
//!
//! The builders and parsers work offline. The transport accepts a trusted session
//! URL and confines the bearer token to that HTTPS origin. Blob URL templates are
//! retained as advertised, but never used for authenticated requests here.

use std::{
    collections::{HashMap, HashSet},
    net::IpAddr,
    num::NonZeroU32,
    sync::Arc,
    time::Duration,
};

use reqwest::header::{HeaderValue, ACCEPT, AUTHORIZATION};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use url::{Host, Url};

pub const CORE_CAPABILITY: &str = "urn:ietf:params:jmap:core";
pub const MAIL_CAPABILITY: &str = "urn:ietf:params:jmap:mail";
const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;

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

#[derive(Debug, Clone, Serialize, Deserialize)]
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
    let page: JmapEmailChanges = response.result(EMAIL_CHANGES, CHANGES_CALL, account_id)?;
    let unchanged = page.created.is_empty() && page.updated.is_empty() && page.destroyed.is_empty();
    if page.old_state != since_state
        || (page.new_state == since_state && (page.has_more_changes || !unchanged))
    {
        return Err(JmapError::InvalidResponse(
            "mismatched or stalled Email/changes cursor",
        ));
    }
    Ok(page)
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
        || raw.contains('\\')
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(JmapError::UnsafeUrl);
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

fn trusted_api_url(session_url: &Url, session: &JmapSession) -> Result<Url, JmapError> {
    let api = validate_session_url(&session.api_url)?;
    if api.origin() != session_url.origin() {
        return Err(JmapError::UntrustedOrigin);
    }
    Ok(api)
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
pub struct JmapClient {
    http: reqwest::Client,
    authorization: HeaderValue,
    api_url: Url,
    session: JmapSession,
}

impl JmapClient {
    /// Supply the provider's HTTPS session resource. Redirects require a separate
    /// trust decision and are never followed automatically.
    pub async fn connect(session_url: &str, token: &str) -> Result<Self, JmapError> {
        let url = validate_session_url(session_url)?;
        if token.is_empty() || token.chars().any(char::is_whitespace) {
            return Err(JmapError::InvalidToken);
        }
        let mut authorization = HeaderValue::from_str(&format!("Bearer {token}"))
            .map_err(|_| JmapError::InvalidToken)?;
        authorization.set_sensitive(true);
        let http = reqwest::Client::builder()
            .https_only(true)
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .dns_resolver(Arc::new(PublicDns))
            .timeout(Duration::from_secs(30))
            .user_agent("guvercin/1.0")
            .build()
            .map_err(transport_error)?;
        let request = http
            .get(url.clone())
            .header(AUTHORIZATION, authorization.clone());
        let session = parse_session(&read_json_body(request).await?)?;
        let api_url = trusted_api_url(&url, &session)?;
        Ok(Self {
            http,
            authorization,
            api_url,
            session,
        })
    }

    pub fn session(&self) -> &JmapSession {
        &self.session
    }

    async fn execute(&self, request: JmapRequest) -> Result<JmapResponse, JmapError> {
        let post = self
            .http
            .post(self.api_url.clone())
            .header(AUTHORIZATION, self.authorization.clone())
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
}
