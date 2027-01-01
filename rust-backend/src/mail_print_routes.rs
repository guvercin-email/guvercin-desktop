//! Local print preview. Only explicitly selected message fields reach the document.
use std::{fmt::Write, sync::Arc};

use axum::{
    extract::DefaultBodyLimit,
    http::header,
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use chrono::{DateTime, NaiveDate, Utc};
use scraper::{ElementRef, Html};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{mail_routes::MailAppState, offline_send_helpers::escape_html_basic as escape};

const BODY_LIMIT: usize = 1024 * 1024;

pub fn routes() -> Router<Arc<MailAppState>> {
    print_router()
}

fn print_router<S: Clone + Send + Sync + 'static>() -> Router<S> {
    Router::new().route(
        "/api/mail/print/build",
        post(build).layer(DefaultBodyLimit::max(BODY_LIMIT)),
    )
}

#[derive(Deserialize)]
struct PrintRequest {
    messages: Vec<Message>,
    #[serde(default)]
    options: Options,
}

#[derive(Default, Deserialize)]
struct Options {
    #[serde(default, alias = "compactMode")]
    compact_mode: bool,
    #[serde(alias = "includeHeaders")]
    include_headers: Option<bool>,
    #[serde(alias = "includeAttachmentsList")]
    include_attachments_list: Option<bool>,
    #[serde(alias = "pageTitle")]
    page_title: Option<String>,
}

#[derive(Deserialize)]
struct Message {
    subject: Option<String>,
    #[serde(default)]
    from: Value,
    from_address: Option<String>,
    from_name: Option<String>,
    #[serde(default, alias = "recipient_to")]
    to: Value,
    #[serde(default)]
    cc: Value,
    #[serde(alias = "dateMs")]
    date_ms: Option<i64>,
    date: Option<String>,
    #[serde(alias = "html", alias = "bodyHtml", alias = "htmlBody")]
    html_body: Option<String>,
    #[serde(alias = "plainBody", alias = "text", alias = "body")]
    plain_body: Option<String>,
    attachments: Option<Vec<Value>>,
}

#[derive(Serialize)]
struct PrintDocument {
    html: String,
    page_count: usize,
}

async fn build(Json(request): Json<PrintRequest>) -> Response {
    ([(header::CACHE_CONTROL, "no-store")], Json(render(request))).into_response()
}

fn address(name: Option<&str>, email: Option<&str>) -> String {
    match (name, email) {
        (Some(name), Some(email)) => format!("{name} <{email}>"),
        _ => name.or(email).unwrap_or_default().to_owned(),
    }
}

fn label(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(label).collect::<Vec<_>>().join(", "),
        Value::Object(_) => address(
            value["name"].as_str(),
            value["address"]
                .as_str()
                .or_else(|| value["email"].as_str()),
        ),
        _ => String::new(),
    }
}

impl Message {
    fn timestamp(&self) -> Option<i64> {
        if self.date_ms.is_some() {
            return self.date_ms;
        }
        let date = self.date.as_deref()?;
        DateTime::parse_from_rfc3339(date)
            .or_else(|_| DateTime::parse_from_rfc2822(date))
            .map(|dt| dt.timestamp_millis())
            .ok()
            .or_else(|| {
                Some(
                    NaiveDate::parse_from_str(date, "%Y-%m-%d")
                        .ok()?
                        .and_hms_opt(0, 0, 0)?
                        .and_utc()
                        .timestamp_millis(),
                )
            })
    }

    fn article(&self, options: &Options, out: &mut String) {
        let subject = self
            .subject
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or("(No subject)");
        write!(out, "<article><header><h2>{}</h2>", escape(subject)).unwrap();
        if options.include_headers != Some(false) {
            let from = if self.from.is_null() {
                address(self.from_name.as_deref(), self.from_address.as_deref())
            } else {
                label(&self.from)
            };
            let date = self
                .date_ms
                .and_then(DateTime::<Utc>::from_timestamp_millis)
                .map(|d| d.to_rfc3339())
                .or_else(|| self.date.clone())
                .unwrap_or_default();
            for (key, value) in [
                ("From", from),
                ("To", label(&self.to)),
                ("Cc", label(&self.cc)),
                ("Date", date),
            ] {
                if !value.is_empty() {
                    write!(out, "<div><strong>{key}:</strong> {}</div>", escape(&value)).unwrap();
                }
            }
        }
        out.push_str("</header><section>");
        if let Some(html) = self.html_body.as_deref().filter(|s| !s.is_empty()) {
            formatting(Html::parse_fragment(html).root_element(), 0, out);
        } else {
            write!(
                out,
                "<pre>{}</pre>",
                escape(self.plain_body.as_deref().unwrap_or_default())
            )
            .unwrap();
        }
        out.push_str("</section>");
        if options.include_attachments_list != Some(false) {
            let mut files = String::new();
            for file in self.attachments.as_deref().unwrap_or_default() {
                if let Some(name) = file
                    .as_str()
                    .or_else(|| file["filename"].as_str())
                    .or_else(|| file["name"].as_str())
                {
                    write!(files, "<li>{}</li>", escape(name)).unwrap();
                }
            }
            if !files.is_empty() {
                write!(out, "<aside>Attachments<ul>{files}</ul></aside>").unwrap();
            }
        }
        out.push_str("</article>");
    }
}

// Rebuild inert tags without attributes. No image sources, links or styles survive.
fn formatting(element: ElementRef<'_>, depth: usize, out: &mut String) {
    if depth >= 64 {
        return;
    }
    let tag = element.value().name();
    let keep = match tag {
        "script" | "style" | "iframe" | "object" | "embed" | "form" | "template" | "noscript"
        | "head" | "title" | "audio" | "video" | "svg" | "math" | "img" | "picture" | "canvas" => {
            return
        }
        "br" | "hr" => {
            write!(out, "<{tag}>").unwrap();
            return;
        }
        "p" | "div" | "span" | "b" | "strong" | "em" | "i" | "u" | "s" | "small" | "sub"
        | "sup" | "blockquote" | "pre" | "code" | "ul" | "ol" | "li" | "h1" | "h2" | "h3"
        | "h4" | "h5" | "h6" | "table" | "caption" | "thead" | "tbody" | "tfoot" | "tr" | "th"
        | "td" => true,
        _ => false,
    };
    if keep {
        write!(out, "<{tag}>").unwrap();
    }
    for node in element.children() {
        if let Some(text) = node.value().as_text() {
            out.push_str(&escape(text));
        } else if let Some(child) = ElementRef::wrap(node) {
            formatting(child, depth + 1, out);
        }
    }
    if keep {
        write!(out, "</{tag}>").unwrap();
    }
}

// Count wrapped lines in the generated body only, before adding CSS and title.
fn pages(body: &str, compact: bool) -> usize {
    let (width, height) = if compact { (95, 56) } else { (80, 40) };
    let breaks = regex::Regex::new(r"<br>|</(?:div|p|li|h2|tr|pre|article)>").unwrap();
    let tags = regex::Regex::new(r"<[^>]*>").unwrap();
    let entities = regex::Regex::new(r"&(?:amp|lt|gt|quot|#39);").unwrap();
    let lines = breaks.replace_all(body, "\n");
    let text = tags.replace_all(&lines, "");
    let visible = entities.replace_all(&text, "x");
    visible
        .split('\n')
        .map(|line| line.chars().count().div_ceil(width).max(1))
        .sum::<usize>()
        .div_ceil(height)
}

fn render(
    PrintRequest {
        mut messages,
        options,
    }: PrintRequest,
) -> PrintDocument {
    if messages.iter().all(|m| m.timestamp().is_some()) {
        messages.sort_by_cached_key(Message::timestamp);
    }
    let title = options
        .page_title
        .as_deref()
        .or_else(|| messages.first()?.subject.as_deref())
        .unwrap_or("guvercin");
    let mut body = String::new();
    for message in &messages {
        message.article(&options, &mut body);
    }
    body.push_str("<footer>guvercin</footer>");
    let page_count = pages(&body, options.compact_mode);
    let class = if options.compact_mode { "compact" } else { "" };
    let html = format!(
        r#"<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer"><title>{}</title>
<style>
@page {{ size: A4; margin: 18mm }}
body {{ margin: auto; max-width: 48rem; font: 12pt/1.5 Georgia, serif; overflow-wrap: anywhere }}
.compact {{ font: 10pt/1.25 Georgia, serif }}
header,aside,footer {{ font: 10pt/1.45 system-ui, sans-serif }}
header,tr {{ break-inside: avoid }}
header {{ break-after: avoid }}
article + article,aside,footer {{ border-top: 1px solid gray; margin-top: 1em; padding-top: 1em }}
pre {{ white-space: pre-wrap; font: inherit }}
table {{ width: 100%; table-layout: fixed }}
</style></head><body class="{class}">{body}</body></html>"#,
        escape(title)
    );
    PrintDocument { html, page_count }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::{to_bytes, Body},
        http::{Request, StatusCode},
    };
    use serde_json::json;
    use tower::ServiceExt;

    fn document(input: Value) -> PrintDocument {
        render(serde_json::from_value(input).unwrap())
    }

    #[test]
    fn keeps_only_inert_formatting() {
        let html = r#"<ScRiPt>bad</ScRiPt><iframe srcdoc="bad">bad</iframe><style>@import 'bad'</style><object>bad</object><form>bad</form><svg><text>bad</text></svg><math>bad</math><!--bad--><p style="background:url(bad)" onclick="bad"><a href="javascript:bad"><b>A &amp; B</b></a><br>&lt;script&gt;</p>"#;
        let doc = document(json!({"messages":[{"html_body":html}]}));
        assert!(doc
            .html
            .contains("<section><p><b>A &amp; B</b><br>&lt;script&gt;</p></section>"));
        assert!(!doc.html.contains("bad"));
        assert!(doc.html.contains("default-src 'none'"));
    }

    #[test]
    fn removes_pixels_and_fetches_even_with_remote_option() {
        let html = r#"<img src="https&#58;//bad/a"><img src="//bad/b" width=1 height=1><img style="height:1px" srcset="bad"><picture><source srcset="bad"></picture><link rel=stylesheet href=bad><meta http-equiv=refresh content="0;url=bad"><video poster=bad></video>ok"#;
        let doc =
            document(json!({"messages":[{"html":html}],"options":{"allowRemoteImages":true}}));
        assert!(doc.html.contains("<section>ok</section>"));
        assert!(!doc.html.contains("bad"));
    }

    #[test]
    fn only_selected_metadata_and_escaped_plain_text_are_printed() {
        let message = json!({"subject":"</title><script>", "from_name":"Ada","from_address":"a@example.org",
            "to":[{"email":"recipient"},"other"],"cc":"copy","bcc":"secret","Bcc":"secret","headers":{"BCC":"secret"},
            "private_notes":"secret","plain_body":"<img> & text","attachments":[{"filename":"<file>","data":"secret"}]});
        let doc = document(json!({"messages":[message]}));
        for expected in [
            "Ada &lt;a@example.org&gt;",
            "recipient, other",
            "copy",
            "&lt;file&gt;",
            "&lt;img&gt; &amp; text",
            "&lt;/title&gt;&lt;script&gt;",
        ] {
            assert!(doc.html.contains(expected), "{expected}");
        }
        for forbidden in ["secret", "bcc", "<script>", "<img>"] {
            assert!(!doc.html.to_lowercase().contains(forbidden));
        }
        let hidden = document(
            json!({"messages":[message],"options":{"include_headers":false,"includeAttachmentsList":false}}),
        );
        assert!(!hidden.html.contains("Ada"));
        assert!(!hidden.html.contains("Attachments"));
    }

    #[test]
    fn dated_threads_are_stable_and_incomplete_threads_keep_input_order() {
        let mut messages = vec![
            json!({"dateMs":2000,"text":"later"}),
            json!({"date":"1970-01-01","text":"first"}),
            json!({"date_ms":0,"text":"second"}),
        ];
        let html = document(json!({"messages":messages})).html;
        assert!(html.find("first").unwrap() < html.find("second").unwrap());
        assert!(html.find("second").unwrap() < html.find("later").unwrap());
        messages.push(json!({}));
        let html = document(json!({"messages":messages})).html;
        assert!(html.find("later").unwrap() < html.find("first").unwrap());
    }

    #[test]
    fn estimate_counts_visible_characters_and_line_breaks() {
        assert_eq!(pages(&"é".repeat(3200), false), 1);
        assert_eq!(pages(&"&amp;".repeat(3201), false), 2);
        assert_eq!(pages(&"<br>".repeat(40), false), 2);
        assert_eq!(document(json!({"messages":[]})).page_count, 1);
        let long = json!({"text":"x".repeat(20000)});
        let normal = document(json!({"messages":[long]}));
        assert_eq!(
            normal.page_count,
            document(json!({"messages":[long]})).page_count
        );
        assert!(
            normal.page_count
                > document(json!({"messages":[long],"options":{"compactMode":true}})).page_count
        );
        assert!(normal.page_count < document(json!({"messages":[long,long]})).page_count);
        assert_eq!(
            document(
                json!({"messages":[{"html":format!("<script>{}</script>","x".repeat(20000))}]})
            )
            .page_count,
            1
        );
    }

    async fn send(body: String) -> Response {
        print_router::<()>()
            .oneshot(
                Request::post("/api/mail/print/build")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn json_response_is_standalone_and_uncacheable() {
        let response = send(r#"{"messages":[{"subject":"hello"}]}"#.into()).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        let bytes = to_bytes(response.into_body(), BODY_LIMIT).await.unwrap();
        let result: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(result["page_count"], 1);
        let html = result["html"].as_str().unwrap();
        assert!(html.starts_with("<!doctype html>"));
        assert!(html.contains("<title>hello</title>"));
        assert!(html.ends_with("</body></html>"));
    }

    #[tokio::test]
    async fn rejects_missing_messages_and_oversized_input() {
        assert_eq!(
            send("{}".into()).await.status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
        assert_eq!(
            send(" ".repeat(BODY_LIMIT + 1)).await.status(),
            StatusCode::PAYLOAD_TOO_LARGE
        );
    }
}
