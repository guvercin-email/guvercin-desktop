//! Stateless compose helpers matching frontend/src/utils/signatureStudio.js.
//! Both endpoints operate exclusively on the supplied JSON.

use std::{cmp::Reverse, collections::HashMap, sync::Arc};

use axum::{routing::post, Json, Router};
use once_cell::sync::Lazy;
use regex::Regex;
use scraper::{ElementRef, Html};
use serde::{Deserialize, Serialize};
use url::Url;

use crate::{error::AppError, mail_routes::MailAppState};

pub fn routes() -> Router<Arc<MailAppState>> {
    Router::new()
        .route("/api/signatures/render", post(render))
        .route("/api/signatures/select", post(select))
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Template {
    html: String,
    #[serde(alias = "plainText", alias = "plain")]
    text: String,
}

#[derive(Deserialize)]
struct RenderRequest {
    #[serde(default)]
    signature: Option<Template>,
    #[serde(flatten)]
    inline: Template,
    #[serde(default, alias = "variables")]
    context: HashMap<String, String>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Rendered {
    html: String,
    text: String,
    plain_text: String,
}

async fn render(Json(request): Json<RenderRequest>) -> Result<Json<Rendered>, AppError> {
    render_template(request).map(Json)
}

// Bound expansion independently of Axum's input limit. A short repeated token
// can otherwise multiply a large context value many thousands of times.
const MAX_BYTES: usize = 512 * 1024;

fn too_large() -> AppError {
    AppError::BadRequest("Signature too large or deeply nested".into())
}

struct Variables {
    values: HashMap<String, String>,
    remaining: usize,
}

impl Variables {
    fn expand(&mut self, source: &str) -> Result<String, AppError> {
        static TOKEN: Lazy<Regex> = Lazy::new(|| {
            Regex::new(r"\{\{\s*(name|title|company|email|pgpFingerprint|pronouns)\s*\}\}").unwrap()
        });
        let mut output = String::new();
        let mut end = 0;
        for captures in TOKEN.captures_iter(source) {
            let token = captures.get(0).unwrap();
            output.push_str(&source[end..token.start()]);
            if let Some(value) = self.values.get(&captures[1]) {
                self.remaining = self
                    .remaining
                    .checked_sub(value.len())
                    .ok_or_else(too_large)?;
                output.push_str(value);
            }
            end = token.end();
        }
        output.push_str(&source[end..]);
        Ok(output)
    }
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn safe_href(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.chars().any(|c| c.is_control() || c.is_whitespace())
        || raw.contains(['<', '>', '"', '\'', '`', '\\'])
    {
        return None;
    }
    let lower = raw.to_ascii_lowercase();
    if lower.starts_with("https://") {
        let url = Url::parse(raw).ok()?;
        return url.has_host().then(|| url.to_string());
    }
    let address = lower.strip_prefix("mailto:")?;
    let (local, host) = address.split_once('@')?;
    if local.is_empty() || address.contains(['?', '#', '%']) || !valid_domain(host) {
        return None;
    }
    Some(format!("mailto:{}", &raw[7..]))
}

// Rebuild from parsed nodes. No source markup or unvalidated attributes are
// copied, and substitutions are never interpreted as HTML.
fn walk(
    element: ElementRef<'_>,
    depth: usize,
    vars: &mut Variables,
    out: &mut Rendered,
) -> Result<(), AppError> {
    if depth > 64 {
        return Err(too_large());
    }
    for node in element.children() {
        if let Some(text) = node.value().as_text() {
            let value = vars.expand(text)?;
            out.html.push_str(&escape(&value));
            out.text.push_str(&value);
            continue;
        }
        let Some(child) = ElementRef::wrap(node) else {
            continue;
        };
        let tag = child.value().name();
        let mut href = None;
        match tag {
            "script" | "style" | "iframe" | "object" | "embed" | "applet" | "svg" | "math"
            | "template" | "noscript" | "noframes" | "noembed" | "head" | "title" | "textarea"
            | "xmp" | "picture" | "video" | "audio" | "canvas" | "img" => continue,
            "br" => {
                out.html.push_str("<br>");
                out.text.push('\n');
                continue;
            }
            "a" => {
                if let Some(raw) = child.value().attr("href") {
                    href = safe_href(&vars.expand(raw)?);
                }
                let Some(url) = &href else {
                    walk(child, depth + 1, vars, out)?;
                    continue;
                };
                out.html.push_str(&format!(
                    "<a href=\"{}\">",
                    escape(url).replace('"', "&quot;")
                ));
            }
            "p" | "strong" | "em" | "span" | "small" | "ul" | "li" => {
                out.html.push_str(&format!("<{tag}>"));
                if tag == "li" {
                    out.text.push_str("- ");
                }
            }
            _ => {
                walk(child, depth + 1, vars, out)?;
                continue;
            }
        }
        let start = out.text.len();
        walk(child, depth + 1, vars, out)?;
        out.html.push_str(&format!("</{tag}>"));
        if let Some(url) = href {
            let target = url.strip_prefix("mailto:").unwrap_or(&url);
            let label = out.text[start..].trim();
            if label.is_empty() {
                out.text.push_str(target);
            } else if !label.eq_ignore_ascii_case(target) {
                out.text.push_str(&format!(" ({target})"));
            }
        }
        match tag {
            "p" => out.text.push_str("\n\n"),
            "li" | "ul" => out.text.push('\n'),
            _ => {}
        }
    }
    Ok(())
}

fn render_template(request: RenderRequest) -> Result<Rendered, AppError> {
    let template = request.signature.unwrap_or(request.inline);
    if template.html.len() + template.text.len() > MAX_BYTES {
        return Err(too_large());
    }
    let mut vars = Variables {
        values: request.context,
        remaining: MAX_BYTES,
    };
    for value in vars.values.values_mut() {
        value.retain(|c| !c.is_control() || matches!(c, '\n' | '\r' | '\t'));
    }
    let mut out = Rendered::default();
    let document = Html::parse_fragment(&template.html);
    walk(document.root_element(), 0, &mut vars, &mut out)?;
    if !template.text.trim().is_empty() {
        out.text = vars.expand(&template.text)?;
    }
    let normalized = out.text.replace("\r\n", "\n").replace('\r', "\n");
    let body = normalized.trim();
    out.text = if body.is_empty() || body.starts_with("-- \n") {
        body.to_owned()
    } else {
        format!("-- \n{body}")
    };
    out.plain_text.clone_from(&out.text);
    Ok(out)
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Account {
    Number(i64),
    Text(String),
}

fn account(id: Option<&Account>) -> Option<String> {
    match id? {
        Account::Number(n) => Some(n.to_string()),
        Account::Text(s) => Some(s.trim().to_owned()).filter(|s| !s.is_empty()),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Candidate {
    id: String,
    account_id: Option<Account>,
    enabled: Option<bool>,
    #[serde(default, alias = "domains")]
    recipient_domains: Vec<String>,
    #[serde(default)]
    is_account_default: bool,
    #[serde(default)]
    is_global_default: bool,
    #[serde(default)]
    is_default: bool,
    #[serde(default)]
    skip_on_reply: bool,
    reply_signature_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SelectRequest {
    signatures: Vec<Candidate>,
    account_id: Option<Account>,
    #[serde(default)]
    recipient_domains: Vec<String>,
    #[serde(default)]
    is_reply: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Selection {
    signature_id: Option<String>,
}

async fn select(Json(request): Json<SelectRequest>) -> Json<Selection> {
    Json(Selection {
        signature_id: choose(&request).map(str::to_owned),
    })
}

fn valid_domain(domain: &str) -> bool {
    domain.len() <= 253
        && domain.contains('.')
        && domain.split('.').all(|part| {
            (1..=63).contains(&part.len())
                && !part.starts_with('-')
                && !part.ends_with('-')
                && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

fn domain(raw: &str) -> Option<(String, bool)> {
    let raw = raw.trim();
    let address = raw
        .rsplit_once('<')
        .and_then(|(_, s)| s.strip_suffix('>'))
        .unwrap_or(raw);
    let host = address.rsplit('@').next()?.trim();
    let wildcard = host.starts_with("*.");
    let host = host
        .strip_prefix("*.")
        .unwrap_or(host)
        .trim_matches('.')
        .to_ascii_lowercase();
    valid_domain(&host).then_some((host, wildcard))
}

fn choose(request: &SelectRequest) -> Option<&str> {
    let target = account(request.account_id.as_ref());
    // Index first occurrences so matching many rules stays independent of
    // recipient count. A wildcard includes its base and whole-label suffixes.
    let mut exact = HashMap::new();
    let mut suffixes = HashMap::new();
    for (index, raw) in request.recipient_domains.iter().enumerate() {
        let Some((host, _)) = domain(raw) else {
            continue;
        };
        exact.entry(host.clone()).or_insert(index);
        let mut suffix = host.as_str();
        while let Some((_, rest)) = suffix.split_once('.') {
            suffixes.entry(suffix.to_owned()).or_insert(index);
            suffix = rest;
        }
    }
    let active = |s: &&Candidate| s.enabled != Some(false);
    let mut best = None;
    let mut account_default = None;
    let mut global_default = None;
    for sig in request.signatures.iter().filter(active) {
        let owner = account(sig.account_id.as_ref());
        let scoped = owner.is_some();
        if sig.is_global_default || (!scoped && sig.is_default) {
            global_default.get_or_insert(sig);
        }
        if scoped && owner != target {
            continue;
        }
        if scoped && (sig.is_account_default || sig.is_default) {
            account_default.get_or_insert(sig);
        }
        for raw in &sig.recipient_domains {
            let Some((host, wildcard)) = domain(raw) else {
                continue;
            };
            let lookup = if wildcard { &suffixes } else { &exact };
            if let Some(&index) = lookup.get(&host) {
                let rank = (scoped, !wildcard, Reverse(index));
                // Strict comparison retains the first signature on equal rank.
                if best.as_ref().map_or(true, |(prev, _)| rank > *prev) {
                    best = Some((rank, sig));
                }
            }
        }
    }
    let selected = best
        .map(|(_, sig)| sig)
        .or(account_default)
        .or(global_default)?;
    if request.is_reply {
        if selected.skip_on_reply {
            return None;
        }
        if let Some(id) = selected
            .reply_signature_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            if let Some(reply) = request
                .signatures
                .iter()
                .filter(active)
                .find(|s| s.id == id)
            {
                return Some(&reply.id);
            }
        }
    }
    Some(&selected.id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn rendered(input: Value) -> Rendered {
        render_template(serde_json::from_value(input).unwrap()).unwrap()
    }

    #[test]
    fn all_variables_are_text_and_expanded_once() {
        let result = rendered(json!({
            "signature":{"html":"<p><strong>{{ name }}</strong> {{pronouns}}<br>{{title}} &amp; {{company}}<br><a href='mailto:{{email}}'>{{email}}</a><br><small>{{pgpFingerprint}}</small></p>"},
            "context":{"name":"<Ada>","pronouns":"she/her","title":"Engineer","company":"{{name}}","email":"a@example.org","pgpFingerprint":"AB CD"}
        }));
        assert_eq!(
            result.html,
            r#"<p><strong>&lt;Ada&gt;</strong> she/her<br>Engineer &amp; {{name}}<br><a href="mailto:a@example.org">a@example.org</a><br><small>AB CD</small></p>"#
        );
        assert_eq!(
            result.text,
            "-- \n<Ada> she/her\nEngineer & {{name}}\na@example.org\nAB CD"
        );
        assert_eq!(result.plain_text, result.text);
    }

    #[test]
    fn drops_active_content_media_and_attributes() {
        let result = rendered(json!({"html":concat!(
            "<div><p style='background:url(x)' onclick='bad()'>Hi <em onmouseover='x'>there</em></p></div>",
            "<SCRIPT>secret</SCRIPT><style>secret</style><iframe>secret</iframe>",
            "<img width=1 height=1 src='https://evil.example/pixel'><picture><source srcset='x'><img src=x></picture>",
            "<svg><text>secret</text></svg><object>secret</object><!--hidden-->"
        )}));
        assert_eq!(result.html, "<p>Hi <em>there</em></p>");
        assert_eq!(result.text, "-- \nHi there");
    }

    #[test]
    fn rejects_unsafe_links_but_keeps_labels() {
        for href in [
            "java&#9;script:run()",
            "&#106;avascript:run()",
            "data:text/html,x",
            "//example.org",
            "http://example.org",
            "file:///tmp",
            "mailto:bad",
            "mailto:a@example.org%0abcc:x",
        ] {
            let result = rendered(json!({"html":format!("<a href='{href}'>label</a>")}));
            assert_eq!(result.html, "label", "{href}");
            assert_eq!(result.text, "-- \nlabel");
        }
    }

    #[test]
    fn variables_cannot_create_tags_or_attributes() {
        let result = rendered(json!({
            "html":"<a href='mailto:{{email}}'>{{name}}</a>{{unknown}}{{company}}",
            "variables":{"email":"a@example.org' onclick='x","name":"<img src=x>&","unknown":"secret"}
        }));
        assert_eq!(result.html, "&lt;img src=x&gt;&amp;{{unknown}}");
    }

    #[test]
    fn repairs_markup_and_preserves_readable_links_and_lists() {
        let result = rendered(
            json!({"html":"<ul><li><a ping='x' href='https://example.org/a?x=1&amp;y=2'>Site</a></li><li><span>B"}),
        );
        assert_eq!(
            result.html,
            r#"<ul><li><a href="https://example.org/a?x=1&amp;y=2">Site</a></li><li><span>B</span></li></ul>"#
        );
        assert_eq!(
            result.text,
            "-- \n- Site (https://example.org/a?x=1&y=2)\n- B"
        );
        assert_eq!(rendered(json!({"html":result.html})).html, result.html);
    }

    #[test]
    fn explicit_plain_text_normalizes_line_endings_without_duplicate_delimiter() {
        let result = rendered(
            json!({"html":"other","plainText":"-- \r\n{{name}}\rteam\n","context":{"name":"Ada"}}),
        );
        assert_eq!(result.text, "-- \nAda\nteam");
        assert_eq!(rendered(json!({"html":"<script>x</script>"})).text, "");
    }

    #[test]
    fn bounds_expansion_and_nesting() {
        for value in [
            json!({"html":"{{name}}{{name}}","context":{"name":"x".repeat(MAX_BYTES)}}),
            json!({"html":"<span>".repeat(70)}),
        ] {
            assert!(matches!(
                render_template(serde_json::from_value(value).unwrap()),
                Err(AppError::BadRequest(_))
            ));
        }
    }

    fn selected(input: Value) -> Option<String> {
        choose(&serde_json::from_value(input).unwrap()).map(str::to_owned)
    }

    #[test]
    fn scope_then_exactness_then_recipient_then_input_order() {
        let mut input = json!({"accountId":7,"recipientDomains":["Ada <a@ONE.example.>","two.example"],"signatures":[
            {"id":"global","domains":["one.example"]},
            {"id":"wild","accountId":" 7 ","domains":["*.example.org","*.one.example"]},
            {"id":"second","accountId":7,"domains":["two.example"]},
            {"id":"first","accountId":7,"recipientDomains":["one.example"]},
            {"id":"tie","accountId":7,"domains":["one.example"]}
        ]});
        for (len, id) in [(5, "first"), (3, "second"), (2, "wild"), (1, "global")] {
            input["signatures"].as_array_mut().unwrap().truncate(len);
            assert_eq!(selected(input.clone()).as_deref(), Some(id));
        }
    }

    #[test]
    fn wildcard_requires_label_boundary_and_valid_domain() {
        for (host, expected) in [
            ("example.org", Some("x")),
            ("a.b.example.org", Some("x")),
            ("badexample.org", None),
            ("a..example.org", None),
            ("-a.example.org", None),
        ] {
            assert_eq!(selected(json!({"recipientDomains":[host],"signatures":[{"id":"x","domains":["*.example.org"]}]})).as_deref(),expected);
        }
    }

    #[test]
    fn defaults_ignore_disabled_and_unrelated_accounts() {
        let mut input = json!({"accountId":2,"signatures":[
            {"id":"disabled","enabled":false,"isDefault":true},
            {"id":"global","isGlobalDefault":true},
            {"id":"other","accountId":1,"isAccountDefault":true},
            {"id":"mine","accountId":"2","isDefault":true}
        ]});
        assert_eq!(selected(input.clone()).as_deref(), Some("mine"));
        input["accountId"] = Value::Null;
        assert_eq!(selected(input.clone()).as_deref(), Some("global"));
        input["signatures"][1]["enabled"] = json!(false);
        assert_eq!(selected(input), None);
        assert_eq!(selected(json!({"signatures":[]})), None);
    }

    #[test]
    fn reply_override_is_one_hop_and_skip_is_terminal() {
        let mut input = json!({"accountId":1,"signatures":[
            {"id":"fallback","isDefault":true},
            {"id":"full","accountId":1,"isAccountDefault":true,"replySignatureId":" short "},
            {"id":"short","replySignatureId":"full"}
        ]});
        assert_eq!(selected(input.clone()).as_deref(), Some("full"));
        input["isReply"] = json!(true);
        assert_eq!(selected(input.clone()).as_deref(), Some("short"));
        input["signatures"][2]["enabled"] = json!(false);
        assert_eq!(selected(input.clone()).as_deref(), Some("full"));
        input["signatures"][1]["skipOnReply"] = json!(true);
        assert_eq!(selected(input), None);
    }
}
