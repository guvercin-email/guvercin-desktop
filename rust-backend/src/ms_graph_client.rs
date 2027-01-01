//! Read-only Microsoft Graph v1.0 client for guvercin.
//!
//! Supply a delegated Graph access token with the relevant read permissions.
//! Token refresh and storage belong to the account layer. Persist each delta
//! cursor with its changes in one transaction, keyed by account and folder.

use std::{fmt, time::Duration};

use chrono::{DateTime, Utc};
use reqwest::{header, redirect, Client, Request, StatusCode};
use serde::{de::DeserializeOwned, de::Error as _, Deserialize, Deserializer};
use serde_json::Value;
use thiserror::Error;
use url::Url;

const GRAPH_ROOT: &str = "https://graph.microsoft.com/v1.0/";
const MESSAGE_FIELDS: &str = "id,internetMessageId,conversationId,subject,from,toRecipients,receivedDateTime,isRead,hasAttachments,bodyPreview";
const MAX_JSON_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Error)]
pub enum GraphError {
    #[error("invalid Microsoft Graph v1.0 URL")]
    InvalidUrl,
    #[error("invalid Graph resource ID")]
    InvalidId,
    #[error("invalid Graph access token")]
    InvalidToken,
    #[error("Graph transport error")]
    Transport(#[source] reqwest::Error),
    #[error("Graph returned HTTP {0}")]
    Http(StatusCode),
    #[error("Graph request throttled ({0:?})")]
    RateLimited(GraphRateLimit),
    #[error("Graph response exceeds the size limit")]
    TooLarge,
    #[error("invalid Graph JSON response")]
    InvalidResponse,
}

impl From<reqwest::Error> for GraphError {
    fn from(error: reqwest::Error) -> Self {
        Self::Transport(error.without_url())
    }
}

/// An opaque continuation URL. Both JSON links and persisted cursors go
/// through the same check before they can reach the authenticated transport.
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(try_from = "String")]
pub struct GraphLink(Url);

impl fmt::Debug for GraphLink {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("GraphLink([redacted])")
    }
}

impl TryFrom<String> for GraphLink {
    type Error = GraphError;

    fn try_from(raw: String) -> Result<Self, Self::Error> {
        Self::parse(&raw)
    }
}

impl GraphLink {
    pub fn parse(raw: &str) -> Result<Self, GraphError> {
        let url = Url::parse(raw).map_err(|_| GraphError::InvalidUrl)?;
        // Require the literal origin and path boundary as well as the parsed
        // authority. Reject normalization (e.g. userinfo, dot segments, tabs,
        // backslashes or explicit ports) instead of rewriting a cursor.
        if !raw.starts_with(GRAPH_ROOT)
            || url.as_str() != raw
            || url.scheme() != "https"
            || url.host_str() != Some("graph.microsoft.com")
            || url.fragment().is_some()
            || url.path() == "/v1.0/"
            || url.path().starts_with("/v1.0//")
        {
            return Err(GraphError::InvalidUrl);
        }
        Ok(Self(url))
    }

    pub fn as_str(&self) -> &str {
        self.0.as_str()
    }

    fn endpoint(segments: &[&str], select: Option<&str>) -> Result<Self, GraphError> {
        // PathSegmentsMut silently skips dot segments. Never let a missing
        // or malformed ID change which resource is requested.
        if segments.iter().any(|s| !valid_segment(s)) {
            return Err(GraphError::InvalidId);
        }
        let mut url = Url::parse(GRAPH_ROOT).map_err(|_| GraphError::InvalidUrl)?;
        url.path_segments_mut()
            .map_err(|_| GraphError::InvalidUrl)?
            .pop_if_empty()
            .push("me")
            .extend(segments);
        if let Some(fields) = select {
            url.query_pairs_mut().append_pair("$select", fields);
        }
        Ok(Self(url))
    }
}

fn valid_segment(s: &str) -> bool {
    !s.trim().is_empty() && !matches!(s, "." | "..") && !s.chars().any(char::is_control)
}

fn resource_id<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    let id = String::deserialize(deserializer)?;
    if !valid_segment(&id) {
        return Err(D::Error::custom("invalid Graph resource ID"));
    }
    Ok(id)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphMailFolder {
    #[serde(deserialize_with = "resource_id")]
    pub id: String,
    pub display_name: String,
    pub parent_folder_id: Option<String>,
    pub total_item_count: u32,
    pub unread_item_count: u32,
    pub child_folder_count: Option<u32>,
    pub well_known_name: Option<String>,
}

impl GraphMailFolder {
    /// Match the local mailbox roles. For localized mailboxes, look up the
    /// aliases with get_folder and match their opaque IDs against list results.
    /// A user-created folder can have any display name, including "Sent Items".
    pub fn role(&self) -> Option<&'static str> {
        let name = self.well_known_name.as_deref().unwrap_or(&self.id);
        Self::well_known_role(name)
    }

    pub fn well_known_role(name: &str) -> Option<&'static str> {
        match name.to_ascii_lowercase().as_str() {
            "inbox" => Some("inbox"),
            "drafts" => Some("drafts"),
            "sentitems" => Some("sent"),
            "deleteditems" => Some("trash"),
            "junkemail" => Some("junk"),
            "archive" => Some("archive"),
            "outbox" => Some("outbox"),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct GraphEmailAddress {
    pub name: Option<String>,
    pub address: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphRecipient {
    pub email_address: GraphEmailAddress,
}

/// A delta may supply only an ID and the changed properties. In particular,
/// an absent flag must not clear the previous value during reconciliation.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphMessageSummary {
    #[serde(deserialize_with = "resource_id")]
    pub id: String,
    pub internet_message_id: Option<String>,
    pub conversation_id: Option<String>,
    pub subject: Option<String>,
    pub from: Option<GraphRecipient>,
    pub to_recipients: Option<Vec<GraphRecipient>>,
    pub received_date_time: Option<String>,
    pub is_read: Option<bool>,
    pub has_attachments: Option<bool>,
    pub body_preview: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphCalendar {
    #[serde(deserialize_with = "resource_id")]
    pub id: String,
    pub name: String,
    pub is_default_calendar: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphContact {
    #[serde(deserialize_with = "resource_id")]
    pub id: String,
    pub display_name: Option<String>,
    pub email_addresses: Option<Vec<GraphEmailAddress>>,
}

#[derive(Debug, Deserialize)]
pub struct GraphPage<T> {
    pub value: Vec<T>,
    #[serde(rename = "@odata.nextLink")]
    pub next_link: Option<GraphLink>,
    #[serde(rename = "@odata.deltaLink")]
    pub delta_link: Option<GraphLink>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum GraphCursor {
    /// More pages in this round, possibly even after an empty page.
    Next(GraphLink),
    /// This round is complete. Save the link to start the next round.
    Delta(GraphLink),
}

#[derive(Debug)]
pub enum GraphChange<T> {
    Upsert(T),
    /// Removal from this folder only. A move can produce the same tombstone.
    Removed {
        id: String,
        reason: Option<String>,
    },
}

impl<'de, T: DeserializeOwned> Deserialize<'de> for GraphChange<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        // Buffer just one item. A sparse upsert can also contain only an ID,
        // so a malformed removal must never fall through to the upsert parser.
        let Value::Object(mut item) = Value::deserialize(deserializer)? else {
            return Err(D::Error::custom("expected a Graph resource"));
        };
        let Some(removed) = item.remove("@removed") else {
            return serde_json::from_value(Value::Object(item))
                .map(Self::Upsert)
                .map_err(D::Error::custom);
        };
        let Value::Object(mut fields) = removed else {
            return Err(D::Error::custom("invalid Graph removal"));
        };
        let id = item
            .remove("id")
            .ok_or_else(|| D::Error::missing_field("id"))?;
        let id = resource_id(id).map_err(D::Error::custom)?;
        let reason = match fields.remove("reason") {
            None | Some(Value::Null) => None,
            Some(Value::String(reason)) => Some(reason),
            _ => return Err(D::Error::custom("invalid Graph removal reason")),
        };
        Ok(Self::Removed { id, reason })
    }
}

#[derive(Debug)]
pub struct GraphDeltaPage<T> {
    pub changes: Vec<GraphChange<T>>,
    pub cursor: GraphCursor,
}

impl<'de, T: DeserializeOwned> Deserialize<'de> for GraphDeltaPage<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let page = GraphPage::<GraphChange<T>>::deserialize(deserializer)?;
        let cursor = match (page.next_link, page.delta_link) {
            (Some(link), None) => GraphCursor::Next(link),
            (None, Some(link)) => GraphCursor::Delta(link),
            _ => return Err(D::Error::custom("expected exactly one Graph delta cursor")),
        };
        Ok(Self {
            changes: page.value,
            cursor,
        })
    }
}

/// Return the cooldown to the scheduler. Without a usable Retry-After the
/// caller should apply exponential backoff, including on a 503.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GraphRateLimit {
    pub status: StatusCode,
    pub retry_after: Option<Duration>,
}

impl GraphRateLimit {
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
        let retry_after = retry_after.map(str::trim).and_then(|value| {
            if value.bytes().all(|byte| byte.is_ascii_digit()) {
                return value.parse::<u64>().ok().map(Duration::from_secs);
            }
            let date = DateTime::parse_from_rfc2822(value).ok()?;
            Some(date.signed_duration_since(now).to_std().unwrap_or_default())
        });
        Some(Self {
            status,
            retry_after,
        })
    }
}

/// One delegated session. The private HTTP client cannot be replaced with a
/// client that follows redirects or sends credentials to a different origin.
#[derive(Clone)]
pub struct GraphClient {
    http: Client,
    authorization: header::HeaderValue,
}

impl GraphClient {
    pub fn new(token: &str) -> Result<Self, GraphError> {
        if token.is_empty() || !token.bytes().all(|byte| byte.is_ascii_graphic()) {
            return Err(GraphError::InvalidToken);
        }
        let mut authorization = header::HeaderValue::from_str(&format!("Bearer {token}"))
            .map_err(|_| GraphError::InvalidToken)?;
        authorization.set_sensitive(true);
        let http = Client::builder()
            .https_only(true)
            .redirect(redirect::Policy::none())
            .timeout(Duration::from_secs(30))
            .build()?;
        Ok(Self {
            http,
            authorization,
        })
    }

    fn request(&self, link: &GraphLink) -> Result<Request, GraphError> {
        Ok(self
            .http
            .get(link.0.clone())
            .header(header::AUTHORIZATION, self.authorization.clone())
            .header("Prefer", r#"IdType="ImmutableId""#)
            .build()?)
    }

    fn check_status(status: StatusCode, headers: &header::HeaderMap) -> Result<(), GraphError> {
        if status == StatusCode::OK {
            return Ok(());
        }
        let retry_after = headers
            .get(header::RETRY_AFTER)
            .and_then(|value| value.to_str().ok());
        if let Some(limit) = GraphRateLimit::parse(status, retry_after, Utc::now()) {
            return Err(GraphError::RateLimited(limit));
        }
        // Includes 3xx and expired delta cursors (410). Do not follow
        // Location or leak server-supplied bodies into error logs.
        Err(GraphError::Http(status))
    }

    async fn get(&self, link: &GraphLink, max_bytes: usize) -> Result<Vec<u8>, GraphError> {
        let mut response = self.http.execute(self.request(link)?).await?;
        Self::check_status(response.status(), response.headers())?;
        if response
            .content_length()
            .is_some_and(|len| len > max_bytes as u64)
        {
            return Err(GraphError::TooLarge);
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            if chunk.len() > max_bytes - bytes.len() {
                return Err(GraphError::TooLarge);
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    }

    async fn json<T: DeserializeOwned>(&self, link: &GraphLink) -> Result<T, GraphError> {
        let bytes = self.get(link, MAX_JSON_BYTES).await?;
        serde_json::from_slice(&bytes).map_err(|_| GraphError::InvalidResponse)
    }

    /// List the root folders, or the immediate children of a folder.
    pub async fn list_folders(
        &self,
        parent_id: Option<&str>,
    ) -> Result<GraphPage<GraphMailFolder>, GraphError> {
        let link = match parent_id {
            Some(id) => GraphLink::endpoint(&["mailFolders", id, "childFolders"], None)?,
            None => GraphLink::endpoint(&["mailFolders"], None)?,
        };
        self.json(&link).await
    }

    /// Accepts an opaque folder ID or a well-known alias such as "sentitems".
    pub async fn get_folder(&self, id: &str) -> Result<GraphMailFolder, GraphError> {
        let link = GraphLink::endpoint(&["mailFolders", id], None)?;
        let mut folder: GraphMailFolder = self.json(&link).await?;
        if folder.well_known_name.is_none() && GraphMailFolder::well_known_role(id).is_some() {
            folder.well_known_name = Some(id.to_owned());
        }
        Ok(folder)
    }

    pub async fn list_calendars(&self) -> Result<GraphPage<GraphCalendar>, GraphError> {
        let link = GraphLink::endpoint(&["calendars"], Some("id,name,isDefaultCalendar"))?;
        self.json(&link).await
    }

    /// Contacts in the user's default contacts folder.
    pub async fn list_contacts(&self) -> Result<GraphPage<GraphContact>, GraphError> {
        let link = GraphLink::endpoint(&["contacts"], Some("id,displayName,emailAddresses"))?;
        self.json(&link).await
    }

    /// Follow a collection's next_link without rebuilding its query string.
    pub async fn next_page<T: DeserializeOwned>(
        &self,
        link: &GraphLink,
    ) -> Result<GraphPage<T>, GraphError> {
        self.json(link).await
    }

    /// Start a new per-folder sync. Use resume_message_delta for both kinds
    /// of cursor, including the first request of subsequent sync rounds.
    pub async fn message_delta(
        &self,
        folder_id: &str,
    ) -> Result<GraphDeltaPage<GraphMessageSummary>, GraphError> {
        let link = GraphLink::endpoint(
            &["mailFolders", folder_id, "messages", "delta"],
            Some(MESSAGE_FIELDS),
        )?;
        self.resume_message_delta(&link).await
    }

    pub async fn resume_message_delta(
        &self,
        link: &GraphLink,
    ) -> Result<GraphDeltaPage<GraphMessageSummary>, GraphError> {
        self.json(link).await
    }

    pub async fn fetch_message(&self, id: &str) -> Result<GraphMessageSummary, GraphError> {
        let link = GraphLink::endpoint(&["messages", id], Some(MESSAGE_FIELDS))?;
        self.json(&link).await
    }

    /// Preserve the original MIME bytes, including non-UTF-8 bodies.
    pub async fn fetch_message_mime(
        &self,
        id: &str,
        max_bytes: usize,
    ) -> Result<Vec<u8>, GraphError> {
        let link = GraphLink::endpoint(&["messages", id, "$value"], None)?;
        self.get(&link, max_bytes).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    type MessagePage = GraphDeltaPage<GraphMessageSummary>;
    const NEXT: &str = "https://graph.microsoft.com/v1.0/me/mailFolders/AQ==/messages/delta?$skiptoken=A%2fb%2B+c%3D&x=1&x=2";
    const DELTA: &str =
        "https://graph.microsoft.com/v1.0/me/mailfolders('AQ==')/messages/delta?$deltatoken=abc%3D";

    #[test]
    fn folders_keep_opaque_ids_and_localized_names() {
        let page: GraphPage<GraphMailFolder> = serde_json::from_value(json!({
            "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/mailFolders?$skip=10",
            "value": [{
                "id": "AQCaseSensitive==", "displayName": "Gönderilmiş Öğeler",
                "parentFolderId": "root", "totalItemCount": 25, "unreadItemCount": 3,
                "childFolderCount": 2, "wellKnownName": "sentItems"
            }, {
                "id": "user-created", "displayName": "Sent Items",
                "parentFolderId": null, "totalItemCount": 0, "unreadItemCount": 0
            }]
        }))
        .unwrap();
        assert!(page.next_link.is_some());
        let sent = &page.value[0];
        assert_eq!(sent.id, "AQCaseSensitive==");
        assert_eq!(sent.display_name, "Gönderilmiş Öğeler");
        assert_eq!(sent.parent_folder_id.as_deref(), Some("root"));
        assert_eq!((sent.total_item_count, sent.unread_item_count), (25, 3));
        assert_eq!(sent.child_folder_count, Some(2));
        assert_eq!(sent.role(), Some("sent"));
        assert_eq!(page.value[1].role(), None);
        for (alias, role) in [
            ("inbox", "inbox"),
            ("Drafts", "drafts"),
            ("deletedItems", "trash"),
            ("JunkEmail", "junk"),
            ("archive", "archive"),
            ("outbox", "outbox"),
        ] {
            assert_eq!(GraphMailFolder::well_known_role(alias), Some(role));
        }
    }

    #[test]
    fn message_metadata_and_nested_recipients() {
        let message: GraphMessageSummary = serde_json::from_value(json!({
            "@odata.etag": "change", "id": "AQ+/==", "internetMessageId": "<1@example.org>",
            "conversationId": "thread", "subject": "Toplantı",
            "from": {"emailAddress": {"name": "Ada", "address": "ada@example.org"}},
            "toRecipients": [{"emailAddress": {"address": "a@example.org"}},
                             {"emailAddress": {"name": "B", "address": "b@example.org"}}],
            "receivedDateTime": "2026-12-29T20:00:00Z", "isRead": false,
            "hasAttachments": true, "bodyPreview": "Merhaba"
        }))
        .unwrap();
        assert_eq!(message.id, "AQ+/==");
        assert_eq!(
            message.internet_message_id.as_deref(),
            Some("<1@example.org>")
        );
        assert_eq!(message.conversation_id.as_deref(), Some("thread"));
        assert_eq!(message.subject.as_deref(), Some("Toplantı"));
        let sender = message.from.unwrap().email_address;
        assert_eq!(sender.name.as_deref(), Some("Ada"));
        assert_eq!(sender.address.as_deref(), Some("ada@example.org"));
        let recipients = message.to_recipients.unwrap();
        assert_eq!(recipients.len(), 2);
        assert_eq!(recipients[0].email_address.name, None);
        assert_eq!(
            recipients[1].email_address.address.as_deref(),
            Some("b@example.org")
        );
        assert_eq!(
            message.received_date_time.as_deref(),
            Some("2026-12-29T20:00:00Z")
        );
        assert_eq!(message.is_read, Some(false));
        assert_eq!(message.has_attachments, Some(true));
        assert_eq!(message.body_preview.as_deref(), Some("Merhaba"));
    }

    #[test]
    fn delta_keeps_order_and_distinguishes_partial_changes_from_removals() {
        let page: MessagePage = serde_json::from_value(json!({
            "@odata.nextLink": NEXT,
            "value": [
                {"id": "one", "isRead": true, "subject": null, "from": null},
                {"id": "one", "subject": "old", "@removed": {"reason": "deleted"}},
                {"id": "two", "@removed": {}},
                {"id": "three", "toRecipients": []}
            ]
        }))
        .unwrap();
        assert_eq!(
            page.cursor,
            GraphCursor::Next(GraphLink::parse(NEXT).unwrap())
        );
        let [GraphChange::Upsert(first), GraphChange::Removed { id, reason }, GraphChange::Removed {
            id: second,
            reason: None,
        }, GraphChange::Upsert(last)] = page.changes.as_slice()
        else {
            panic!("unexpected delta changes");
        };
        assert_eq!(first.id, "one");
        assert_eq!(first.is_read, Some(true));
        assert_eq!(first.has_attachments, None);
        assert!(first.to_recipients.is_none());
        assert_eq!(id, "one");
        assert_eq!(reason.as_deref(), Some("deleted"));
        assert_eq!(second, "two");
        assert!(last.to_recipients.as_ref().unwrap().is_empty());
    }

    #[test]
    fn empty_pages_still_carry_a_cursor() {
        let page: MessagePage = serde_json::from_value(json!({
            "value": [], "@odata.deltaLink": DELTA
        }))
        .unwrap();
        assert!(page.changes.is_empty());
        let GraphCursor::Delta(link) = page.cursor else {
            panic!("expected delta link")
        };
        assert_eq!(link.as_str(), DELTA);
        let page: MessagePage = serde_json::from_value(json!({
            "value": [], "@odata.nextLink": NEXT
        }))
        .unwrap();
        assert!(matches!(page.cursor, GraphCursor::Next(_)));
    }

    #[test]
    fn malformed_changes_or_missing_checkpoints_fail_the_entire_page() {
        for invalid in [
            json!({"value": []}),
            json!({"@odata.nextLink": NEXT}),
            json!({"value": [], "@odata.nextLink": NEXT, "@odata.deltaLink": DELTA}),
            json!({"value": [{"id":"valid"}, {"subject":"no id"}], "@odata.nextLink": NEXT}),
            json!({"value": [{"id":"  "}], "@odata.nextLink": NEXT}),
            json!({"value": [{"@removed":{}}], "@odata.deltaLink": DELTA}),
            json!({"value": [{"id":"one", "@removed":null}], "@odata.deltaLink": DELTA}),
            json!({"value": [{"id":"one", "@removed":["deleted"]}], "@odata.deltaLink": DELTA}),
            json!({"value": [{"id":"one", "@removed":{"reason":false}}], "@odata.deltaLink": DELTA}),
            json!({"value": [{"id":"one", "@removed":"deleted"}], "@odata.deltaLink": DELTA}),
        ] {
            assert!(serde_json::from_value::<MessagePage>(invalid).is_err());
        }
    }

    #[test]
    fn contacts_and_calendars_use_the_same_paging_transport() {
        let contacts: GraphPage<GraphContact> = serde_json::from_value(json!({
            "value": [{"id": "1", "displayName": "Ada", "emailAddresses": [{"address":"ada@example.org"}]}]
        })).unwrap();
        assert!(contacts.next_link.is_none());
        assert_eq!(contacts.value[0].email_addresses.as_ref().unwrap().len(), 1);
        let calendars: GraphPage<GraphCalendar> = serde_json::from_value(json!({
            "value": [{"id":"2", "name":"Work", "isDefaultCalendar":true}]
        }))
        .unwrap();
        assert_eq!(calendars.value[0].is_default_calendar, Some(true));
    }

    #[test]
    fn rejects_untrusted_stored_and_server_supplied_links() {
        for raw in [
            "",
            "/v1.0/me",
            "//graph.microsoft.com/v1.0/me",
            "http://graph.microsoft.com/v1.0/me",
            "https://graph.microsoft.com.evil.example/v1.0/me",
            "https://sub.graph.microsoft.com/v1.0/me",
            "https://graph.microsoft.com./v1.0/me",
            "https://graph%2emicrosoft.com/v1.0/me",
            "https://graph.microsoft.com@evil.example/v1.0/me",
            "https://user:pass@graph.microsoft.com/v1.0/me",
            "https://@graph.microsoft.com/v1.0/me",
            "https://graph.microsoft.com:8443/v1.0/me",
            "https://127.0.0.1/v1.0/me",
            "https://[::1]/v1.0/me",
            "https://169.254.169.254/v1.0/me",
            "https://evil.example/?https://graph.microsoft.com/v1.0/me",
            "https://graph.microsoft.com/beta/me",
            "https://graph.microsoft.com/v1.00/me",
            "https://graph.microsoft.com/v1.0",
            "https://graph.microsoft.com/v1.0/",
            "https://graph.microsoft.com/v1.0//evil.example",
            "https://graph.microsoft.com/v1.0/../beta/me",
            "https://graph.microsoft.com/v1.0/%2E%2e/beta/me",
            "https://graph.microsoft.com/v1.0/me\\..\\..\\beta",
            "https://graph.microsoft.com/v1.0/me#fragment",
            "https://graph.microsoft.com/v1.0/me\r\nInjected: yes",
        ] {
            assert!(GraphLink::parse(raw).is_err(), "{raw:?}");
            for key in ["@odata.nextLink", "@odata.deltaLink"] {
                let page = json!({"value": [], (key): raw});
                assert!(
                    serde_json::from_value::<MessagePage>(page).is_err(),
                    "{key}: {raw:?}"
                );
            }
        }
    }

    #[test]
    fn resource_ids_cannot_replace_paths_or_add_query_parameters() {
        let link = GraphLink::endpoint(&["messages", "id/part?#%2F", "$value"], None).unwrap();
        assert_eq!(
            link.as_str(),
            "https://graph.microsoft.com/v1.0/me/messages/id%2Fpart%3F%23%252F/$value"
        );
        let link = GraphLink::endpoint(
            &["mailFolders", "inbox", "messages", "delta"],
            Some(MESSAGE_FIELDS),
        )
        .unwrap();
        assert_eq!(link.0.path(), "/v1.0/me/mailFolders/inbox/messages/delta");
        let query = link.0.query_pairs().next().unwrap();
        assert_eq!(query.0, "$select");
        assert_eq!(query.1, MESSAGE_FIELDS);
        for id in ["", " ", ".", "..", "a\nb"] {
            assert!(GraphLink::endpoint(&["messages", id], None).is_err());
        }
    }

    #[test]
    fn authenticated_requests_preserve_cursors_and_use_immutable_ids() {
        for token in ["", " ", "abc\r\nX-Other: injected"] {
            assert!(matches!(
                GraphClient::new(token),
                Err(GraphError::InvalidToken)
            ));
        }
        let client = GraphClient::new("example-token").unwrap();
        for raw in [NEXT, DELTA] {
            let link = GraphLink::parse(raw).unwrap();
            assert!(!format!("{link:?}").contains("token="));
            let request = client.request(&link).unwrap();
            assert_eq!(request.url().as_str(), raw);
            assert_eq!(request.headers()["prefer"], r#"IdType="ImmutableId""#);
            let auth = &request.headers()[header::AUTHORIZATION];
            assert!(auth.is_sensitive());
            assert_eq!(auth, "Bearer example-token");
        }
    }

    #[test]
    fn rejects_redirects_and_reports_expired_cursors_and_throttling() {
        let mut headers = header::HeaderMap::new();
        headers.insert(
            header::LOCATION,
            header::HeaderValue::from_static("https://evil.example/"),
        );
        headers.insert(header::RETRY_AFTER, header::HeaderValue::from_static("60"));
        for status in [
            StatusCode::FOUND,
            StatusCode::TEMPORARY_REDIRECT,
            StatusCode::PERMANENT_REDIRECT,
            StatusCode::GONE,
            StatusCode::UNAUTHORIZED,
        ] {
            assert!(matches!(GraphClient::check_status(status, &headers),
                Err(GraphError::Http(code)) if code == status));
        }
        let status = StatusCode::SERVICE_UNAVAILABLE;
        let Err(GraphError::RateLimited(limit)) = GraphClient::check_status(status, &headers)
        else {
            panic!("expected cooldown");
        };
        assert_eq!(limit.retry_after, Some(Duration::from_secs(60)));
    }

    #[test]
    fn retry_after_accepts_seconds_and_http_dates_only_for_throttling() {
        let now = DateTime::parse_from_rfc3339("2015-10-21T07:27:00Z")
            .unwrap()
            .with_timezone(&Utc);
        for status in [
            StatusCode::TOO_MANY_REQUESTS,
            StatusCode::SERVICE_UNAVAILABLE,
        ] {
            for (header, seconds) in [
                (" 120 ", 120),
                ("0", 0),
                ("Wed, 21 Oct 2015 07:28:00 GMT", 60),
                ("Wed, 21 Oct 2015 07:26:59 GMT", 0),
            ] {
                let limit = GraphRateLimit::parse(status, Some(header), now).unwrap();
                assert_eq!(limit.status, status);
                assert_eq!(limit.retry_after, Some(Duration::from_secs(seconds)));
            }
            for invalid in [
                None,
                Some(""),
                Some("-1"),
                Some("+5"),
                Some("2.5"),
                Some("18446744073709551616"),
                Some("never"),
            ] {
                let limit = GraphRateLimit::parse(status, invalid, now).unwrap();
                assert_eq!(limit.retry_after, None);
            }
        }
        for status in [
            StatusCode::OK,
            StatusCode::FOUND,
            StatusCode::GONE,
            StatusCode::FORBIDDEN,
        ] {
            assert!(GraphRateLimit::parse(status, Some("5"), now).is_none());
        }
    }
}
