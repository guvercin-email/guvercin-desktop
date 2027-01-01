//! Fetch a public feed for an existing account. Only the feed URL is fetched.
//! Item links are data, and all display fields are plain text.

use std::{borrow::Cow, sync::Arc, time::Duration};

use axum::{
    extract::{DefaultBodyLimit, Path, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use url::Url;

use crate::{
    error::AppError,
    mail_routes::MailAppState,
    safe_fetch::{self, FetchError},
};
use FeedParseError::InvalidXml;

const REQUEST_LIMIT: usize = 8 * 1024;
const FETCH_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_FEED_BYTES: usize = 5 * 1024 * 1024;
const MAX_ITEMS: usize = 200;
const MAX_DEPTH: usize = 32;
const MAX_FIELD_BYTES: usize = 16 * 1024;
const PREVIEW_CHARS: usize = 512;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FetchRequest {
    url: String,
}

#[derive(Debug, Default, Serialize)]
pub struct ParsedFeed {
    pub title: String,
    pub link: Option<String>,
    pub items: Vec<FeedItem>,
}

#[derive(Debug, Default, Serialize)]
pub struct FeedItem {
    pub id: Option<String>,
    pub title: String,
    pub link: Option<String>,
    pub published: Option<String>,
    pub preview: String,
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum FeedParseError {
    #[error("Feed exceeds 5 MiB")]
    TooLarge,
    #[error("XML declarations for DTDs and entities are forbidden")]
    ForbiddenDeclaration,
    #[error("Invalid feed XML")]
    InvalidXml,
    #[error("Expected an RSS channel or Atom feed")]
    UnsupportedFeed,
}

pub fn routes() -> Router<Arc<MailAppState>> {
    Router::new().route(
        "/api/rss/{account_id}/fetch",
        post(fetch).layer(DefaultBodyLimit::max(REQUEST_LIMIT)),
    )
}

fn public_url(raw: &str) -> Option<Url> {
    let raw = raw.trim();
    if raw.len() > REQUEST_LIMIT
        || raw
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '\\' | '<' | '>'))
    {
        return None;
    }
    // Avoid the URL parser's repair of missing slashes and empty authorities.
    let (scheme, rest) = raw.split_once(':')?;
    let authority = rest.strip_prefix("//")?.split(['/', '?', '#']).next()?;
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    if !scheme.eq_ignore_ascii_case(url.scheme())
        || !safe_fetch::is_public_image_url(&url)
        || safe_fetch::is_tracking_pixel_url(&url)
    {
        return None;
    }
    if let Some(domain) = url.domain() {
        let host = domain.trim_end_matches('.');
        if !host.contains('.')
            || host == "home.arpa"
            || [".localhost", ".local", ".internal", ".home.arpa"]
                .iter()
                .any(|suffix| host.ends_with(suffix))
        {
            return None;
        }
    }
    Some(url)
}

async fn read_feed(response: reqwest::Response) -> Result<Vec<u8>, FetchError> {
    // reqwest has no compression features here. Refuse any remaining content
    // coding so read_limited always counts the actual XML bytes.
    for value in response.headers().get_all(header::CONTENT_ENCODING) {
        if !value.as_bytes().eq_ignore_ascii_case(b"identity") {
            return Err(FetchError::Blocked);
        }
    }
    safe_fetch::read_limited(response, MAX_FEED_BYTES).await
}

fn failure(status: StatusCode, message: &str) -> Response {
    (
        status,
        Json(serde_json::json!({"status": "error", "message": message})),
    )
        .into_response()
}

async fn fetch(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(request): Json<FetchRequest>,
) -> Response {
    let Some(url) = public_url(&request.url) else {
        return AppError::BadRequest("Invalid or blocked feed URL".into()).into_response();
    };
    let pool = match state._db.require_general_pool().await {
        Ok(pool) => pool,
        Err(error) => return error.into_response(),
    };
    match sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM accounts WHERE account_id = ?)",
    )
    .bind(account_id)
    .fetch_one(&pool)
    .await
    {
        Ok(true) => {}
        Ok(false) => return AppError::NotFound("Account not found".into()).into_response(),
        Err(error) => return AppError::from(error).into_response(),
    }

    // One deadline covers DNS, all redirects and the complete streamed body.
    // safe_fetch also filters the addresses actually used for each connection.
    let download = async { read_feed(safe_fetch::get(url).await?).await };
    let bytes = match tokio::time::timeout(FETCH_TIMEOUT, download).await {
        Ok(Ok(bytes)) => bytes,
        Ok(Err(FetchError::TooLarge)) => {
            return failure(StatusCode::PAYLOAD_TOO_LARGE, "Feed exceeds 5 MiB");
        }
        Ok(Err(_)) => return failure(StatusCode::BAD_GATEWAY, "Feed fetch failed"),
        Err(_) => return failure(StatusCode::GATEWAY_TIMEOUT, "Feed fetch timed out"),
    };
    match tokio::task::spawn_blocking(move || parse_feed_xml(&bytes)).await {
        Ok(Ok(feed)) => Json(feed).into_response(),
        Ok(Err(error)) => failure(StatusCode::UNPROCESSABLE_ENTITY, &error.to_string()),
        Err(_) => failure(StatusCode::INTERNAL_SERVER_ERROR, "Feed processing failed"),
    }
}

fn xml_char(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\r') || (c >= ' ' && !matches!(c, '\u{fffe}' | '\u{ffff}'))
}

// Only the five predefined XML entities and numeric references, exactly once.
// Never resolve a name from the document or reparse a replacement as XML.
fn unescape(mut s: &str) -> Result<Cow<'_, str>, FeedParseError> {
    if !s.contains('&') {
        return Ok(Cow::Borrowed(s));
    }
    let mut text = String::with_capacity(s.len());
    while let Some((literal, tail)) = s.split_once('&') {
        text.push_str(literal);
        let (entity, rest) = tail.split_once(';').ok_or(InvalidXml)?;
        text.push(match entity {
            "amp" => '&',
            "lt" => '<',
            "gt" => '>',
            "apos" => '\'',
            "quot" => '"',
            _ => {
                let number = entity.strip_prefix('#').ok_or(InvalidXml)?;
                let (digits, base) = number
                    .strip_prefix('x')
                    .map_or((number, 10), |hex| (hex, 16));
                if digits.starts_with('+') {
                    return Err(InvalidXml);
                }
                u32::from_str_radix(digits, base)
                    .ok()
                    .and_then(char::from_u32)
                    .filter(|&c| xml_char(c))
                    .ok_or(InvalidXml)?
            }
        });
        s = rest;
    }
    text.push_str(s);
    Ok(Cow::Owned(text))
}

fn take_name<'a>(input: &mut &'a str) -> Result<&'a str, FeedParseError> {
    let end = input
        .find(|c: char| !(c.is_alphanumeric() || "_:-.".contains(c)))
        .unwrap_or(input.len());
    let (name, rest) = input.split_at(end);
    if !name.starts_with(|c: char| c == '_' || c.is_alphabetic()) {
        return Err(InvalidXml);
    }
    *input = rest;
    Ok(name)
}

struct Tag<'a> {
    name: &'a str,
    empty: bool,
    href: Option<Cow<'a, str>>,
    alternate: bool,
}

impl<'a> Tag<'a> {
    fn read(input: &mut &'a str) -> Result<Self, FeedParseError> {
        *input = input.strip_prefix('<').ok_or(InvalidXml)?;
        let mut tag = Self {
            name: take_name(input)?,
            empty: false,
            href: None,
            alternate: true,
        };
        let mut keys = Vec::new();
        loop {
            let rest = input.trim_start();
            if let Some(tail) = rest.strip_prefix("/>") {
                tag.empty = true;
                *input = tail;
                return Ok(tag);
            }
            if let Some(tail) = rest.strip_prefix('>') {
                *input = tail;
                return Ok(tag);
            }
            if rest.len() == input.len() || keys.len() >= 64 {
                return Err(InvalidXml);
            }
            *input = rest;
            let key = take_name(input)?;
            if keys.contains(&key) {
                return Err(InvalidXml);
            }
            keys.push(key);
            let attr = input
                .trim_start()
                .strip_prefix('=')
                .ok_or(InvalidXml)?
                .trim_start();
            let quote = attr
                .chars()
                .next()
                .filter(|c| matches!(c, '\'' | '"'))
                .ok_or(InvalidXml)?;
            let (value, tail) = attr[1..].split_once(quote).ok_or(InvalidXml)?;
            if value.contains('<') {
                return Err(InvalidXml);
            }
            let value = unescape(value)?;
            match key {
                "href" => tag.href = Some(value),
                "rel" => tag.alternate = value == "alternate",
                _ => {}
            }
            *input = tail;
        }
    }
}

fn hidden(name: &str) -> bool {
    let local = name.rsplit(':').next().unwrap_or(name);
    ["script", "style", "template", "noscript"]
        .iter()
        .any(|tag| local.eq_ignore_ascii_case(tag))
}

fn visible_text(element: scraper::ElementRef<'_>, depth: usize, text: &mut String) {
    if depth >= MAX_DEPTH || hidden(element.value().name()) {
        return;
    }
    for node in element.children() {
        if let Some(value) = node.value().as_text() {
            text.push_str(value);
            text.push(' ');
        } else if let Some(child) = scraper::ElementRef::wrap(node) {
            visible_text(child, depth + 1, text);
        }
    }
}

fn plain_text(source: &str) -> String {
    // HTML in CDATA and escaped HTML both reach this point as text. Limit the
    // fragment before building a DOM, and omit the contents of hidden elements.
    let mut visible = String::new();
    let text = if source.contains(['<', '&']) {
        let fragment = scraper::Html::parse_fragment(source);
        visible_text(fragment.root_element(), 0, &mut visible);
        visible.as_str()
    } else {
        source
    };
    // Even nested character references must not leave markup in a preview.
    text.split(|c: char| c.is_whitespace() || c.is_control() || matches!(c, '<' | '>'))
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(PREVIEW_CHARS)
        .collect()
}

#[derive(Clone, Copy)]
enum Scope {
    Document,
    Rss,
    Channel,
    Feed,
    Item,
    Entry,
    Field,
    Inline,
    Skip,
}

#[derive(Default)]
struct Reader<'xml> {
    feed: ParsedFeed,
    atom_prefix: Option<&'xml str>,
    channel_seen: bool,
    text: String,
}

impl<'xml> Reader<'xml> {
    // Keep only one field and the first MAX_ITEMS entries. Continue checking
    // the XML after the limit so malformed tails cannot bypass validation.
    fn start(&mut self, parent: Scope, name: &str) -> Result<Scope, FeedParseError> {
        use Scope::*;
        Ok(match (parent, name) {
            (Document, "rss") => Rss,
            (Document, "feed") => Feed,
            (Document, _) => return Err(FeedParseError::UnsupportedFeed),
            (Rss, "channel") if !self.channel_seen => {
                self.channel_seen = true;
                Channel
            }
            (Rss, "channel") => return Err(InvalidXml),
            (Channel, "item") | (Feed, "entry") if self.feed.items.len() < MAX_ITEMS => {
                self.feed.items.push(FeedItem::default());
                if name == "item" {
                    Item
                } else {
                    Entry
                }
            }
            (Channel | Feed | Item | Entry, "title" | "link")
            | (Item, "guid" | "pubDate" | "dc:date" | "description" | "content:encoded")
            | (Entry, "id" | "published" | "updated" | "summary" | "content") => {
                self.text.clear();
                Field
            }
            (Field | Inline, _) if !hidden(name) => Inline,
            _ => Skip,
        })
    }

    fn append(&mut self, scope: Scope, value: &str) {
        if matches!(scope, Scope::Field | Scope::Inline) {
            let remaining = MAX_FIELD_BYTES - self.text.len();
            self.text
                .push_str(&value[..value.floor_char_boundary(remaining)]);
        }
    }

    fn finish_field(&mut self, parent: Scope, name: &str, tag: &Tag<'_>) {
        let text = self.text.trim();
        let link = || {
            if matches!(parent, Scope::Feed | Scope::Entry) {
                tag.href
                    .as_deref()
                    .filter(|_| tag.alternate)
                    .and_then(public_url)
            } else {
                public_url(text)
            }
            .map(|url| url.to_string())
        };
        if matches!(parent, Scope::Channel | Scope::Feed) {
            match name {
                "title" if self.feed.title.is_empty() => self.feed.title = plain_text(text),
                "link" if self.feed.link.is_none() => self.feed.link = link(),
                _ => {}
            }
            return;
        }
        let Some(item) = self.feed.items.last_mut() else {
            return;
        };
        match name {
            "title" if item.title.is_empty() => item.title = plain_text(text),
            "link" if item.link.is_none() => item.link = link(),
            "guid" | "id" if !text.is_empty() => item.id = Some(plain_text(text)),
            "pubDate" | "published" if !text.is_empty() => item.published = Some(plain_text(text)),
            "updated" | "dc:date" if item.published.is_none() && !text.is_empty() => {
                item.published = Some(plain_text(text));
            }
            "description" | "summary" if !text.is_empty() => item.preview = plain_text(text),
            "content" | "content:encoded" if item.preview.is_empty() => {
                item.preview = plain_text(text)
            }
            _ => {}
        }
    }

    fn element(
        &mut self,
        input: &mut &'xml str,
        parent: Scope,
        depth: usize,
    ) -> Result<(), FeedParseError> {
        if depth >= MAX_DEPTH {
            return Err(InvalidXml);
        }
        let tag = Tag::read(input)?;
        // Follow the root Atom prefix without treating unrelated extensions
        // such as media:content or media:title as entry fields.
        if matches!(parent, Scope::Document) && tag.name.ends_with(":feed") {
            self.atom_prefix = tag.name.strip_suffix("feed");
        }
        let name = self
            .atom_prefix
            .and_then(|prefix| tag.name.strip_prefix(prefix))
            .unwrap_or(tag.name);
        let scope = self.start(parent, name)?;
        if !tag.empty {
            loop {
                if let Some(close) = input.strip_prefix("</") {
                    let (end, rest) = close.split_once('>').ok_or(InvalidXml)?;
                    if end.trim_end() != tag.name {
                        return Err(InvalidXml);
                    }
                    *input = rest;
                    break;
                }
                if skip_misc(input)? {
                    continue;
                }
                if let Some(cdata) = input.strip_prefix("<![CDATA[") {
                    let (text, rest) = cdata.split_once("]]>").ok_or(InvalidXml)?;
                    self.append(scope, text);
                    *input = rest;
                } else if input.starts_with('<') {
                    self.append(scope, " ");
                    self.element(input, scope, depth + 1)?;
                    self.append(scope, " ");
                } else {
                    let end = input.find('<').ok_or(InvalidXml)?;
                    let text = &input[..end];
                    if text.contains("]]>") {
                        return Err(InvalidXml);
                    }
                    self.append(scope, &unescape(text)?);
                    *input = &input[end..];
                }
            }
        }
        match scope {
            Scope::Rss if !self.channel_seen => return Err(FeedParseError::UnsupportedFeed),
            Scope::Field => self.finish_field(parent, name, &tag),
            _ => {}
        }
        Ok(())
    }
}

fn skip_misc(input: &mut &str) -> Result<bool, FeedParseError> {
    if let Some(comment) = input.strip_prefix("<!--") {
        *input = comment.split_once("-->").ok_or(InvalidXml)?.1;
    } else if let Some(pi) = input.strip_prefix("<?") {
        *input = pi.split_once("?>").ok_or(InvalidXml)?.1;
    } else {
        return Ok(false);
    }
    Ok(true)
}

/// Extract RSS 2.0 or Atom from bounded UTF-8 XML without building a feed DOM.
pub fn parse_feed_xml(bytes: &[u8]) -> Result<ParsedFeed, FeedParseError> {
    if bytes.len() > MAX_FEED_BYTES {
        return Err(FeedParseError::TooLarge);
    }
    let xml = std::str::from_utf8(bytes).map_err(|_| InvalidXml)?;
    if !xml.chars().all(xml_char) {
        return Err(InvalidXml);
    }
    for tail in xml.split("<!").skip(1) {
        if tail
            .get(..6)
            .is_some_and(|s| s.eq_ignore_ascii_case("ENTITY"))
            || tail
                .get(..7)
                .is_some_and(|s| s.eq_ignore_ascii_case("DOCTYPE"))
        {
            return Err(FeedParseError::ForbiddenDeclaration);
        }
    }
    let mut input = xml.strip_prefix('\u{feff}').unwrap_or(xml).trim();
    while skip_misc(&mut input)? {
        input = input.trim_start();
    }
    let mut reader = Reader::default();
    reader.element(&mut input, Scope::Document, 0)?;
    input = input.trim_start();
    while skip_misc(&mut input)? {
        input = input.trim_start();
    }
    if !input.is_empty() {
        return Err(InvalidXml);
    }
    Ok(reader.feed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rss_channel_and_items_are_separate_and_markup_is_removed() {
        let xml = r#"<?xml version="1.0"?>
            <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
            <channel>
                <image><title>Not the title</title></image>
                <title>News &amp; Notes</title><link>https://example.org/</link>
                <!-- <item><title>Ignored</title></item> -->
                <item>
                    <guid isPermaLink="false">id-1</guid>
                    <title>&lt;b&gt;Caf&#233;&lt;/b&gt; &#x2605;</title>
                    <link>https://example.org/story?a=1&amp;b=2</link>
                    <pubDate>Tue, 03 Jun 2003 09:39:21 GMT</pubDate>
                    <description><![CDATA[<p>Hello <b>there</b></p>
                        <ScRiPt>alert(1)</ScRiPt><style>bad</style>
                        <img src="x" onerror="bad()">A&nbsp;&amp; B]]></description>
                </item>
                <item><content:encoded><![CDATA[<p>Second</p>]]></content:encoded></item>
            </channel></rss>"#;
        let feed = parse_feed_xml(xml.as_bytes()).unwrap();
        assert_eq!(feed.title, "News & Notes");
        assert_eq!(feed.link.as_deref(), Some("https://example.org/"));
        assert_eq!(feed.items.len(), 2);
        let item = &feed.items[0];
        assert_eq!(item.id.as_deref(), Some("id-1"));
        assert_eq!(item.title, "Café ★");
        assert_eq!(
            item.link.as_deref(),
            Some("https://example.org/story?a=1&b=2")
        );
        assert_eq!(
            item.published.as_deref(),
            Some("Tue, 03 Jun 2003 09:39:21 GMT")
        );
        assert_eq!(item.preview, "Hello there A & B");
        assert_eq!(feed.items[1].preview, "Second");
        assert!(feed.items[1].link.is_none());
    }

    #[test]
    fn atom_prefers_alternate_summary_and_publication_date() {
        let xml = br#"<feed xmlns="http://www.w3.org/2005/Atom">
            <title>Journal</title>
            <link rel="self" href="https://example.org/feed" />
            <link href='https://example.org/'/>
            <entry><id>urn:article:1</id><title>Story</title>
                <link href="https://example.org/file" rel="enclosure"/>
                <link title="a > b" href='https://example.org/?a=1&amp;b=2' rel='alternate'/>
                <updated>2026-06-02T00:00:00Z</updated>
                <published>2026-06-01T00:00:00Z</published>
                <content>Body</content>
                <summary type="html">&lt;p&gt;Safe&lt;/p&gt;&lt;script&gt;bad&lt;/script&gt;</summary>
            </entry>
            <entry><content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml">
                Next <script>danger</script><b>story</b></div></content>
                <updated>2026-05-01T00:00:00Z</updated>
            </entry></feed>"#;
        let feed = parse_feed_xml(xml).unwrap();
        assert_eq!(feed.title, "Journal");
        assert_eq!(feed.link.as_deref(), Some("https://example.org/"));
        assert_eq!(feed.items.len(), 2);
        let item = &feed.items[0];
        assert_eq!(item.id.as_deref(), Some("urn:article:1"));
        assert_eq!(item.title, "Story");
        assert_eq!(item.link.as_deref(), Some("https://example.org/?a=1&b=2"));
        assert_eq!(item.published.as_deref(), Some("2026-06-01T00:00:00Z"));
        assert_eq!(item.preview, "Safe");
        assert_eq!(feed.items[1].preview, "Next story");
        assert_eq!(
            feed.items[1].published.as_deref(),
            Some("2026-05-01T00:00:00Z")
        );
    }

    #[test]
    fn prefixed_atom_blocks_unsafe_links_and_bounds_unicode_previews() {
        let xml = format!(
            "\u{feff}<a:feed xmlns:a='http://www.w3.org/2005/Atom'>
             <a:link href='file:///etc/passwd'/>
             <a:entry><a:link href='javascript:alert(1)'/>
             <a:link href='http://127.0.0.1/'/>
             <a:summary>{}</a:summary></a:entry></a:feed>",
            "界".repeat(MAX_FIELD_BYTES)
        );
        let feed = parse_feed_xml(xml.as_bytes()).unwrap();
        assert!(feed.link.is_none());
        assert!(feed.items[0].link.is_none());
        assert_eq!(feed.items[0].preview, "界".repeat(PREVIEW_CHARS));
    }

    #[test]
    fn caps_both_formats_and_checks_the_tail() {
        for (start, item, end) in [
            ("<feed>", "<entry/>", "</feed>"),
            ("<rss><channel>", "<item/>", "</channel></rss>"),
        ] {
            let entries = item.repeat(201);
            let xml = format!("{start}{entries}{end}");
            assert_eq!(parse_feed_xml(xml.as_bytes()).unwrap().items.len(), 200);
            let malformed = format!("{start}{entries}<bad>{end}");
            assert!(parse_feed_xml(malformed.as_bytes()).is_err());
        }
    }

    #[test]
    fn accepts_exactly_five_mib_and_rejects_one_more_byte() {
        let mut bytes = b"<feed/>".to_vec();
        bytes.resize(5 * 1024 * 1024, b' ');
        assert!(parse_feed_xml(&bytes).is_ok());
        bytes.push(b' ');
        assert_eq!(
            parse_feed_xml(&bytes).unwrap_err(),
            FeedParseError::TooLarge
        );
    }

    #[tokio::test]
    async fn streaming_limit_and_content_encoding_are_enforced_before_parsing() {
        use axum::http::Response as HttpResponse;
        let chunks = futures_util::stream::iter([
            Ok::<_, std::io::Error>(vec![b' '; MAX_FEED_BYTES]),
            Ok(vec![b'!']),
        ]);
        let response = HttpResponse::new(reqwest::Body::wrap_stream(chunks));
        assert!(matches!(
            read_feed(response.into()).await,
            Err(FetchError::TooLarge)
        ));

        let response = HttpResponse::builder()
            .header(header::CONTENT_ENCODING, "identity")
            .header(header::CONTENT_ENCODING, "gzip")
            .body("<feed/>")
            .unwrap();
        assert!(matches!(
            read_feed(response.into()).await,
            Err(FetchError::Blocked)
        ));
        let response = HttpResponse::new("<feed/>");
        assert_eq!(read_feed(response.into()).await.unwrap(), b"<feed/>");
    }

    #[test]
    fn rejects_external_entities_dtds_and_expansion_bombs() {
        for xml in [
            r#"<!DOCTYPE feed SYSTEM "http://169.254.169.254/"><feed/>"#,
            r#"<!DOCTYPE rss [<!ENTITY x SYSTEM "file:///etc/passwd">]><rss><channel/></rss>"#,
            r#"<!ENTITY a "bomb"><!ENTITY b "&a;&a;&a;"><feed><title>&b;</title></feed>"#,
            "<feed><!eNtItY x 'bad'></feed>",
        ] {
            assert_eq!(
                parse_feed_xml(xml.as_bytes()).unwrap_err(),
                FeedParseError::ForbiddenDeclaration
            );
        }
    }

    #[test]
    fn rejects_malformed_xml_and_deep_nesting() {
        for xml in [
            "",
            "<html/>",
            "<rss/>",
            "<feed><entry></feed>",
            "<feed/><feed/>",
            "<feed><title>&unknown;</title></feed>",
            "<feed>&#x0;</feed>",
            "<feed a='1' a='2'/>",
            "<feed><![CDATA[unclosed</feed>",
            "<feed>\0</feed>",
        ] {
            assert!(parse_feed_xml(xml.as_bytes()).is_err(), "{xml}");
        }
        assert!(parse_feed_xml(b"<feed>\xff</feed>").is_err());
        let deep = format!(
            "<feed>{}{}</feed>",
            "<div>".repeat(MAX_DEPTH),
            "</div>".repeat(MAX_DEPTH)
        );
        assert_eq!(parse_feed_xml(deep.as_bytes()).unwrap_err(), InvalidXml);
    }

    #[test]
    fn rejects_ssrf_targets_before_network_access() {
        for raw in [
            "file:///etc/passwd",
            "ftp://example.org/feed",
            "data:text/plain,x",
            "https://user:secret@example.org/",
            "http://localhost./",
            "http://foo.localhost/",
            "http://intranet/",
            "http://router.home.arpa/",
            "http://metadata.google.internal/",
            "http:example.org/path://example.org/",
            "http://127.1/",
            "http://2130706433/",
            "http://0x7f000001/",
            "http://0.0.0.0/",
            "http://10.0.0.1/",
            "http://172.16.1.2/",
            "http://192.168.1.2/",
            "http://169.254.169.254/latest/meta-data/",
            "http://100.100.100.200/",
            "http://[::1]/",
            "http://[::ffff:127.0.0.1]/",
            "http://[fd00:ec2::254]/",
            "http://[fe80::1]/",
            "https://mailtrack.io/feed",
            "https:///example.org/",
        ] {
            assert!(public_url(raw).is_none(), "{raw}");
        }
        for raw in [
            "https://example.org/feed",
            "http://8.8.8.8/rss",
            "https://[2606:4700:4700::1111]/",
        ] {
            assert!(public_url(raw).is_some(), "{raw}");
        }
    }

    #[tokio::test]
    async fn route_checks_request_size_url_and_account_before_fetching() {
        use axum::{body::Body, http::Request};
        use tower::ServiceExt;

        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let db = crate::db::AppState::initialize(Some(dir.path().to_path_buf()))
            .await
            .unwrap();
        let router: Router = routes().with_state(Arc::new(MailAppState {
            _db: Arc::new(db),
            imap: Arc::new(crate::imap_session::ImapState::new()),
            sync_locks: Default::default(),
        }));
        for (url, expected) in [
            ("x".repeat(REQUEST_LIMIT), StatusCode::PAYLOAD_TOO_LARGE),
            ("http://127.0.0.1/".into(), StatusCode::BAD_REQUEST),
            ("https://example.org/".into(), StatusCode::NOT_FOUND),
        ] {
            let request = Request::post("/api/rss/1/fetch")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(serde_json::json!({"url": url}).to_string()))
                .unwrap();
            assert_eq!(
                router.clone().oneshot(request).await.unwrap().status(),
                expected
            );
        }
    }
}
