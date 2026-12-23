use chrono::{DateTime, Duration, NaiveDate, Utc};
use sqlx::{QueryBuilder, Sqlite};

use crate::mail_models::{AdvancedSearchRequest, ReadStatus, SearchScope};

pub(crate) fn normalize_mailbox_list(values: &[String]) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    values
        .iter()
        .filter(|value| {
            !value.is_empty() && seen.insert(crate::mail_models::mailbox_identity(value))
        })
        .cloned()
        .collect()
}

pub(crate) fn parse_ymd(value: &str) -> Option<NaiveDate> {
    NaiveDate::parse_from_str(value.trim(), "%Y-%m-%d").ok()
}

fn start_of_day_ms(date: NaiveDate) -> Option<i64> {
    date.and_hms_opt(0, 0, 0)
        .map(|dt| DateTime::<Utc>::from_naive_utc_and_offset(dt, Utc).timestamp_millis())
}

const HAS_ATTACHMENT_SQL: &str = "(LOWER(COALESCE(content_type, '')) LIKE 'multipart/mixed%' \
     OR LOWER(COALESCE(content_type, '')) LIKE 'multipart/related%' \
     OR LOWER(COALESCE(content_type, '')) LIKE 'multipart/report%')";

/// Match all four Turkish forms of I, including decomposed dotted I.
pub(crate) fn fold_for_search(text: &str) -> String {
    text.chars()
        .flat_map(|c| match c {
            'I' | 'İ' | 'ı' => 'i'.to_lowercase(),
            other => other.to_lowercase(),
        })
        .filter(|c| *c != '\u{307}')
        .collect()
}

const TURKISH_SEARCH_REPLACEMENTS: [(char, &str); 8] = [
    ('İ', "i"),
    ('ı', "i"),
    ('\u{307}', ""),
    ('Ş', "ş"),
    ('Ç', "ç"),
    ('Ğ', "ğ"),
    ('Ö', "ö"),
    ('Ü', "ü"),
];

/// SQLite LOWER only handles ASCII. Use the same Turkish mappings for cached
/// text, preserving the accents on Turkish consonants and vowels in LIKE.
pub(crate) fn folded_mail_sql(column: &str) -> String {
    let mut expression = format!("LOWER({column})");
    for (from, to) in TURKISH_SEARCH_REPLACEMENTS {
        expression = format!("replace({expression}, '{from}', '{to}')");
    }
    expression
}

fn fold_for_sql_search(value: &str) -> String {
    TURKISH_SEARCH_REPLACEMENTS.iter().fold(
        value.to_ascii_lowercase().replace('\0', " "),
        |text, &(from, to)| text.replace(from, to),
    )
}

pub(crate) fn literal_search_pattern(value: &str) -> String {
    let escaped = fold_for_sql_search(value)
        .replace('!', "!!")
        .replace('%', "!%")
        .replace('_', "!_");
    format!("%{escaped}%")
}

/// Longest list preview, in characters, counting the trailing ellipsis.
pub(crate) const PREVIEW_SNIPPET_CHARS: usize = 160;
/// Only the start of an HTML body is parsed for its preview.
const PREVIEW_HTML_BYTES: usize = 256 * 1024;
/// Visible text gathered from HTML before the line filters run.
const PREVIEW_HTML_TEXT_BYTES: usize = 16 * 1024;

/// A short, single-line preview of a message body for mail lists.
///
/// The plain-text part wins when it has visible text; otherwise the HTML part
/// is reduced to its text. Quoted reply lines, reply attributions, signatures
/// and forwarded headers are dropped, whitespace is collapsed, and the result
/// is cut at a character boundary to at most [`PREVIEW_SNIPPET_CHARS`]
/// characters, ending in `…` when it was cut.
pub(crate) fn extract_preview_snippet(text: Option<&str>, html: Option<&str>) -> String {
    let plain = text.map(snippet_from_text).unwrap_or_default();
    if !plain.is_empty() {
        return plain;
    }
    html.map(|html| snippet_from_text(&html_preview_text(html)))
        .unwrap_or_default()
}

fn is_invisible(c: char) -> bool {
    matches!(
        c,
        '\u{00AD}' | '\u{034F}' | '\u{180E}' | '\u{200B}'..='\u{200F}' | '\u{2060}' | '\u{FEFF}'
    )
}

fn snippet_from_text(text: &str) -> String {
    let mut out = String::new();
    let mut chars = 0;
    let mut push_words = |line: &str, out: &mut String| {
        for word in line.split_whitespace() {
            if !out.is_empty() {
                out.push(' ');
                chars += 1;
            }
            out.push_str(word);
            chars += word.chars().count();
        }
        chars > PREVIEW_SNIPPET_CHARS
    };
    // "On Monday, Ana wrote:" is dropped only when a quote follows it.
    let mut attribution: Option<String> = None;
    for line in text.split(['\r', '\n']) {
        let line: String = line.chars().filter(|c| !is_invisible(*c)).collect();
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let quoted = trimmed.starts_with('>');
        if let Some(held) = attribution.take() {
            if !quoted && push_words(&held, &mut out) {
                break;
            }
        }
        // RFC 3676 signature separator, also when trailing space was trimmed.
        if line.trim_end() == "--" || is_forwarded_header(trimmed) {
            break;
        }
        if quoted {
            continue;
        }
        if is_reply_attribution(trimmed) {
            attribution = Some(trimmed.to_owned());
            continue;
        }
        if push_words(trimmed, &mut out) {
            break;
        }
    }
    if let Some(held) = attribution {
        push_words(&held, &mut out);
    }
    truncate_preview(out)
}

fn is_reply_attribution(line: &str) -> bool {
    let line = line.to_lowercase();
    [
        "wrote:",
        "yazdı:",
        "schrieb:",
        "a écrit :",
        "a écrit:",
        "escribió:",
    ]
    .iter()
    .any(|suffix| line.ends_with(suffix))
}

fn is_forwarded_header(line: &str) -> bool {
    let lower = line.to_lowercase();
    (line.len() >= 8 && line.chars().all(|c| c == '_'))
        || (lower.starts_with("-----")
            && [
                "original message",
                "forwarded message",
                "özgün ileti",
                "iletilen ileti",
            ]
            .iter()
            .any(|marker| lower.contains(marker)))
}

fn truncate_preview(text: String) -> String {
    let Some((cut, _)) = text.char_indices().nth(PREVIEW_SNIPPET_CHARS) else {
        return text;
    };
    // Leave room for the ellipsis, then prefer a nearby word boundary.
    let (cut, _) = text[..cut].char_indices().last().unwrap_or((0, ' '));
    let mut head = &text[..cut];
    if !text[cut..].starts_with(' ') {
        if let Some(space) = head.rfind(' ') {
            if head[space..].chars().count() <= 24 {
                head = &head[..space];
            }
        }
    }
    let head = head.trim_end_matches(|c: char| {
        c.is_whitespace() || matches!(c, ',' | ';' | ':' | '-' | '–' | '—' | '(' | '[')
    });
    format!("{head}…")
}

fn html_preview_text(html: &str) -> String {
    use scraper::{ElementRef, Html};

    enum Step<'a> {
        Element(ElementRef<'a>),
        Text(&'a str),
        Break,
    }
    const SKIPPED: [&str; 12] = [
        "head",
        "style",
        "script",
        "noscript",
        "template",
        "title",
        "blockquote",
        "svg",
        "math",
        "iframe",
        "object",
        "select",
    ];
    const SKIPPED_CLASSES: [&str; 4] = [
        "gmail_quote",
        "gmail_signature",
        "moz-cite-prefix",
        "moz-signature",
    ];
    const BLOCKS: [&str; 24] = [
        "address", "article", "aside", "br", "dd", "div", "dl", "dt", "footer", "h1", "h2", "h3",
        "h4", "h5", "h6", "header", "hr", "li", "p", "pre", "section", "td", "th", "tr",
    ];

    let mut end = html.len().min(PREVIEW_HTML_BYTES);
    while !html.is_char_boundary(end) {
        end -= 1;
    }
    let document = Html::parse_document(&html[..end]);
    let mut out = String::new();
    // An explicit stack: hostile mail can nest elements deeper than the call stack.
    let mut steps = vec![Step::Element(document.root_element())];
    while let Some(step) = steps.pop() {
        if out.len() > PREVIEW_HTML_TEXT_BYTES {
            break;
        }
        let element = match step {
            Step::Text(text) => {
                out.push_str(text);
                continue;
            }
            Step::Break => {
                push_line_break(&mut out);
                continue;
            }
            Step::Element(element) => element,
        };
        let value = element.value();
        if SKIPPED.contains(&value.name())
            || value.attr("hidden").is_some()
            || value
                .classes()
                .any(|class| SKIPPED_CLASSES.contains(&class))
            || value.id() == Some("divRplyFwdMsg")
        {
            continue;
        }
        let block = BLOCKS.contains(&value.name());
        if block {
            push_line_break(&mut out);
            steps.push(Step::Break);
        }
        let children: Vec<_> = element.children().collect();
        for child in children.into_iter().rev() {
            if let Some(text) = child.value().as_text() {
                steps.push(Step::Text(text));
            } else if let Some(child) = ElementRef::wrap(child) {
                steps.push(Step::Element(child));
            }
        }
    }
    out
}

fn push_line_break(out: &mut String) {
    if !out.is_empty() && !out.ends_with('\n') {
        out.push('\n');
    }
}

/// The terms of a free-text search as an FTS5 phrase. Quoting the whole
/// input makes every character safe: inside a phrase FTS5 only tokenizes, so
/// `@`, `.`, `-`, `+`, `*`, `:` and parentheses are plain separators and a
/// doubled `"` is a literal quote. `None` when nothing would be left to match.
pub(crate) fn fts5_phrase(text: &str, prefix: bool) -> Option<String> {
    let folded = fold_for_search(text).replace('\0', " ");
    if !folded.chars().any(char::is_alphanumeric) {
        return None;
    }
    let phrase = format!("\"{}\"", folded.replace('"', "\"\""));
    Some(if prefix { phrase + " *" } else { phrase })
}

/// How a free-text term is matched against cached mail.
#[derive(Debug, PartialEq)]
pub(crate) enum TextSearch {
    /// Words and word prefixes from the full-text index. With `literal`, the
    /// text must also appear as typed: the index reads `C++`, `foo-bar` and
    /// `foo@bar.com` as bare words, so it only narrows the rows to check.
    Indexed {
        query: String,
        literal: Option<String>,
    },
    /// A plain substring scan: input without letters or digits, or input
    /// starting with `*` (`*port` finds "report").
    Substring(String),
}

pub(crate) fn plan_text_search(text: &str) -> TextSearch {
    let normalized;
    let text = if text.contains('\0') {
        normalized = text.replace('\0', " ");
        normalized.trim()
    } else {
        text.trim()
    };
    if let Some(rest) = text.strip_prefix('*') {
        let rest = rest.trim_matches('*').trim();
        if !rest.is_empty() {
            return TextSearch::Substring(rest.to_owned());
        }
    }
    // Every word already matches as a prefix, so a trailing `*` adds nothing.
    let core = text.trim_end_matches('*').trim_end();
    let ends_in_word = core
        .trim_end_matches('\u{307}')
        .ends_with(char::is_alphanumeric);
    match fts5_phrase(core, ends_in_word) {
        Some(query) => {
            // Apostrophes, quotes and combining marks vary between how mail
            // is written and typed; any other symbol must match as typed.
            let words_only = core.chars().all(|c| {
                c.is_alphanumeric()
                    || c.is_whitespace()
                    || is_invisible(c)
                    || matches!(c, '\'' | '’' | '"' | '\u{300}'..='\u{36F}')
            });
            TextSearch::Indexed {
                query,
                literal: (!words_only).then(|| core.to_owned()),
            }
        }
        None => TextSearch::Substring(text.to_owned()),
    }
}

/// bm25 weights for the `local_mail_fts` columns, in schema order: subject,
/// sender name, sender address, To, Cc, plain body, HTML body.
const FTS_COLUMN_WEIGHTS: &str = "10.0, 6.0, 6.0, 2.0, 1.5, 1.0, 0.5";

/// An FTS5 query covering the positive free-text terms of a search, used to
/// order results by relevance. Terms under `NOT` never raise a rank.
pub(crate) fn fts_rank_query(req: &AdvancedSearchRequest) -> Option<String> {
    use crate::search_expression::{Field, SearchExpression};

    fn collect(expression: &SearchExpression, negated: bool, out: &mut Vec<String>) {
        match expression {
            SearchExpression::Term(Field::Text, text) if !negated => {
                if let TextSearch::Indexed { query, .. } = plan_text_search(text) {
                    out.push(query);
                }
            }
            SearchExpression::Term(Field::IndexedText, text) if !negated => {
                out.extend(fts5_phrase(text, false));
            }
            SearchExpression::Term(..) => {}
            SearchExpression::Not(inner) => collect(inner, !negated, out),
            SearchExpression::And(left, right) | SearchExpression::Or(left, right) => {
                collect(left, negated, out);
                collect(right, negated, out);
            }
        }
    }

    let keywords = req
        .keywords
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())?;
    let mut terms = Vec::new();
    collect(
        &crate::search_expression::keywords(keywords),
        false,
        &mut terms,
    );
    terms.dedup();
    (!terms.is_empty()).then(|| terms.join(" OR "))
}

/// Joins `local_mail_cache` to the relevance of `query`; order by
/// `COALESCE(ranked.relevance, 0)` ascending (bm25 is negative, best first).
pub(crate) fn push_relevance_join(qb: &mut QueryBuilder<'_, Sqlite>, query: String) {
    qb.push(format!(
        " LEFT JOIN (SELECT rowid AS ranked_id, bm25(local_mail_fts, {FTS_COLUMN_WEIGHTS}) AS relevance
           FROM local_mail_fts WHERE local_mail_fts MATCH "
    ))
    .push_bind(query)
    .push(") AS ranked ON ranked.ranked_id = local_mail_cache.id");
}

fn push_fts_match(qb: &mut QueryBuilder<'_, Sqlite>, query: String) {
    qb.push("local_mail_cache.id IN (SELECT rowid FROM local_mail_fts WHERE local_mail_fts MATCH ")
        .push_bind(query)
        .push(")");
}

const TEXT_SEARCH_COLUMNS: [&str; 7] = [
    "plain_body",
    "html_body",
    "subject",
    "sender_address",
    "sender_name",
    "recipient_to",
    "cc_value",
];

fn push_like_any(qb: &mut QueryBuilder<'_, Sqlite>, columns: &[&str], text: &str) {
    if text
        .trim_matches(|c: char| c.is_whitespace() || matches!(c, '\0' | '\u{307}'))
        .is_empty()
    {
        qb.push("0");
        return;
    }
    let pattern = literal_search_pattern(text);
    qb.push("(");
    let mut terms = qb.separated(" OR ");
    for column in columns {
        let value = folded_mail_sql(&format!("COALESCE({column}, '')"));
        terms
            .push(format!("{value} LIKE "))
            .push_bind_unseparated(pattern.clone())
            .push_unseparated(" ESCAPE '!'");
    }
    qb.push(")");
}

pub(crate) fn push_keyword_expression(
    qb: &mut QueryBuilder<'_, Sqlite>,
    expression: crate::search_expression::SearchExpression,
) {
    use crate::search_expression::{Field, SearchExpression::*};
    match expression {
        Term(Field::IndexedText, text) => match fts5_phrase(&text, false) {
            Some(phrase) => push_fts_match(qb, phrase),
            None => {
                qb.push("0");
            }
        },
        Term(Field::Text, text) => match plan_text_search(&text) {
            TextSearch::Indexed { query, literal } => {
                qb.push("(");
                push_fts_match(qb, query);
                if let Some(literal) = literal {
                    qb.push(" AND ");
                    push_like_any(qb, &TEXT_SEARCH_COLUMNS, &literal);
                }
                qb.push(")");
            }
            TextSearch::Substring(text) => push_like_any(qb, &TEXT_SEARCH_COLUMNS, &text),
        },
        Term(Field::HasAttachment, _) => {
            qb.push(HAS_ATTACHMENT_SQL);
        }
        Term(Field::Unread, _) => {
            qb.push("COALESCE(seen, 0) = 0");
        }
        Term(Field::Read, _) => {
            qb.push("COALESCE(seen, 0) != 0");
        }
        Term(field @ (Field::Before | Field::After), text) => {
            match parse_ymd(&text).and_then(start_of_day_ms) {
                Some(ms) => {
                    qb.push(if field == Field::Before {
                        "COALESCE(date_ms, 0) < "
                    } else {
                        "COALESCE(date_ms, 0) >= "
                    })
                    .push_bind(ms);
                }
                None => {
                    qb.push("0");
                }
            }
        }
        Term(Field::In, text) => {
            qb.push(folded_mail_sql("folder"))
                .push(" = ")
                .push_bind(fold_for_sql_search(&text));
        }
        // Header fields keep substring matching: `from:@example.com` must
        // find every sender at that domain.
        Term(field, text) => {
            let columns: &[&str] = match field {
                Field::From => &["sender_address", "sender_name"],
                Field::To => &["recipient_to"],
                Field::Cc => &["cc_value"],
                Field::Subject => &["subject"],
                // Text and flag, date and folder operators are handled above.
                _ => &TEXT_SEARCH_COLUMNS,
            };
            push_like_any(qb, columns, &text);
        }
        Not(inner) => {
            qb.push("NOT (");
            push_keyword_expression(qb, *inner);
            qb.push(")");
        }
        And(left, right) => push_boolean_keywords(qb, *left, *right, " AND "),
        Or(left, right) => push_boolean_keywords(qb, *left, *right, " OR "),
    }
}

fn push_boolean_keywords(
    qb: &mut QueryBuilder<'_, Sqlite>,
    left: crate::search_expression::SearchExpression,
    right: crate::search_expression::SearchExpression,
    operator: &'static str,
) {
    qb.push("(");
    push_keyword_expression(qb, left);
    qb.push(operator);
    push_keyword_expression(qb, right);
    qb.push(")");
}

pub(crate) fn apply_advanced_search_filters(
    qb: &mut QueryBuilder<Sqlite>,
    req: &AdvancedSearchRequest,
    normalized_mailboxes: &[String],
) {
    if matches!(req.scope, SearchScope::Mailboxes) {
        qb.push(" AND folder IN (");
        let mut separated = qb.separated(", ");
        for mailbox in normalized_mailboxes {
            separated.push_bind(mailbox.clone());
        }
        qb.push(")");
    }

    for (value, field) in [
        (&req.from, crate::search_expression::Field::From),
        (&req.to, crate::search_expression::Field::To),
        (&req.cc, crate::search_expression::Field::Cc),
        (&req.subject, crate::search_expression::Field::Subject),
    ] {
        if let Some(value) = value.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
            qb.push(" AND ");
            push_keyword_expression(
                qb,
                crate::search_expression::SearchExpression::Term(field, value.to_owned()),
            );
        }
    }

    if let Some(value) = req
        .keywords
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        qb.push(" AND ");
        push_keyword_expression(qb, crate::search_expression::keywords(value));
    }

    if let Some(date) = req
        .date_start
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .and_then(parse_ymd)
        .and_then(|d| d.and_hms_opt(0, 0, 0))
        .map(|dt| DateTime::<Utc>::from_naive_utc_and_offset(dt, Utc).timestamp_millis())
    {
        qb.push(" AND date_ms >= ").push_bind(date);
    }

    if let Some(date) = req
        .date_end
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .and_then(parse_ymd)
        .and_then(|d| d.checked_add_signed(Duration::days(1)))
        .and_then(|d| d.and_hms_opt(0, 0, 0))
        .map(|dt| DateTime::<Utc>::from_naive_utc_and_offset(dt, Utc).timestamp_millis())
    {
        qb.push(" AND date_ms < ").push_bind(date);
    }

    match req.read_status.unwrap_or(ReadStatus::All) {
        ReadStatus::Read => {
            qb.push(" AND COALESCE(seen, 0) != 0");
        }
        ReadStatus::Unread => {
            qb.push(" AND COALESCE(seen, 0) = 0");
        }
        ReadStatus::All => {}
    }

    if req.has_attachments {
        qb.push(" AND ").push(HAS_ATTACHMENT_SQL);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snippet(text: &str) -> String {
        extract_preview_snippet(Some(text), None)
    }

    #[test]
    fn preview_collapses_whitespace_and_skips_quotes_attributions_and_signatures() {
        assert_eq!(
            snippet("Hi Ana,\r\n\r\nThe   quarterly\treport\u{a0}is ready.\r\n"),
            "Hi Ana, The quarterly report is ready."
        );
        assert_eq!(
            snippet("Sounds good.\n\nOn Mon, 1 Jan 2024, Bob <bob@example.com> wrote:\n> Old text\n>> Older"),
            "Sounds good."
        );
        assert_eq!(
            snippet("> Can you join?\nYes.\n> And Friday?\nAlso yes."),
            "Yes. Also yes."
        );
        assert_eq!(
            snippet("Ali yazdı:\nBu bir alıntı değil."),
            "Ali yazdı: Bu bir alıntı değil."
        );
        assert_eq!(
            snippet("1 Ocak 2024 tarihinde Ayşe şunu yazdı:\n\n> eski\nYeni cevap"),
            "Yeni cevap"
        );
        assert_eq!(snippet("Thanks!\n-- \nBob\nCEO, Example"), "Thanks!");
        assert_eq!(snippet("Thanks!\n--\nBob"), "Thanks!");
        assert_eq!(
            snippet("Reply text\n\n________________________________\nFrom: Bob\nOld"),
            "Reply text"
        );
        assert_eq!(snippet("FYI\n-----Original Message-----\nFrom: Bob"), "FYI");
        assert_eq!(snippet("A -- B stays"), "A -- B stays");
        assert_eq!(
            snippet("> Old reply\rNew reply\r-- \rSignature"),
            "New reply"
        );
    }

    #[test]
    fn preview_reduces_html_to_visible_text() {
        let html = r#"<!doctype html><html><head><title>Ignored title</title>
            <style>p { color: red }</style></head><body>
            <script>alert("x")</script><noscript>no script</noscript>
            <p>Merhaba&nbsp;d&uuml;nya &amp; <b>herkese</b>&#33;</p><div>ikinci&#x263A;satır &lt;3</div>
            <blockquote>quoted</blockquote><div class="gmail_quote">old thread</div>
            <div class="gmail_signature">Signature</div></body></html>"#;
        assert_eq!(
            extract_preview_snippet(None, Some(html)),
            "Merhaba dünya & herkese! ikinci☺satır <3"
        );
        // Zero-width preheader padding and tags without text add nothing.
        assert_eq!(
            extract_preview_snippet(
                None,
                Some("<p>&zwnj;\u{200b}\u{feff}</p><img src=x><br>Hello")
            ),
            "Hello"
        );
        // Plain text wins; HTML is the fallback when it shows nothing.
        assert_eq!(
            extract_preview_snippet(Some("Plain"), Some("<p>Html</p>")),
            "Plain"
        );
        assert_eq!(
            extract_preview_snippet(Some(" \n> only a quote\n"), Some("<p>Html</p>")),
            "Html"
        );
        // A deeply nested document must not exhaust the stack.
        let deep = format!("{}deep{}", "<div>".repeat(20_000), "</div>".repeat(20_000));
        assert_eq!(extract_preview_snippet(None, Some(&deep)), "deep");
        let table =
            "<div hidden>Hidden header</div><table><tr><th>Balance</th><td>Due</td></tr></table>";
        assert_eq!(extract_preview_snippet(None, Some(table)), "Balance Due");
    }

    #[test]
    fn preview_truncates_at_character_boundaries() {
        for empty in [
            extract_preview_snippet(None, None),
            extract_preview_snippet(Some(""), Some("")),
            snippet(" \r\n\t "),
            snippet("\u{200c}\u{200b}"),
            extract_preview_snippet(None, Some("<style>x{}</style>")),
        ] {
            assert_eq!(empty, "");
        }

        let exact = "ğ".repeat(PREVIEW_SNIPPET_CHARS);
        assert_eq!(snippet(&exact), exact);

        let word = snippet(&"ş".repeat(500));
        assert_eq!(word.chars().count(), PREVIEW_SNIPPET_CHARS);
        assert_eq!(word, format!("{}…", "ş".repeat(PREVIEW_SNIPPET_CHARS - 1)));

        let words = snippet(&"Çalışma İçeriği ".repeat(40));
        assert!(words.chars().count() <= PREVIEW_SNIPPET_CHARS);
        assert!(words.ends_with("…"));
        let last = words.trim_end_matches('…').rsplit(' ').next().unwrap();
        assert!(["Çalışma", "İçeriği"].contains(&last), "{words}");

        let emoji = snippet(&"👩‍💻 ".repeat(200));
        assert!(emoji.chars().count() <= PREVIEW_SNIPPET_CHARS);
        assert!(emoji.ends_with("…"));
    }

    #[test]
    fn free_text_plans_quote_every_character_for_fts5() {
        use TextSearch::*;
        for (input, expected) in [
            (
                "budget",
                Indexed {
                    query: r#""budget" *"#.into(),
                    literal: None,
                },
            ),
            (
                "Budg*",
                Indexed {
                    query: r#""budg" *"#.into(),
                    literal: None,
                },
            ),
            (
                "İstanbul",
                Indexed {
                    query: r#""istanbul" *"#.into(),
                    literal: None,
                },
            ),
            (
                "İ I\u{307}",
                Indexed {
                    query: r#""i i" *"#.into(),
                    literal: None,
                },
            ),
            (
                "don't",
                Indexed {
                    query: r#""don't" *"#.into(),
                    literal: None,
                },
            ),
            (
                "foo@bar.com",
                Indexed {
                    query: r#""foo@bar.com" *"#.into(),
                    literal: Some("foo@bar.com".into()),
                },
            ),
            (
                "foo-bar",
                Indexed {
                    query: r#""foo-bar" *"#.into(),
                    literal: Some("foo-bar".into()),
                },
            ),
            (
                r#"say "hi""#,
                Indexed {
                    query: r#""say ""hi""""#.into(),
                    literal: None,
                },
            ),
            (
                "C++",
                Indexed {
                    query: r#""c++""#.into(),
                    literal: Some("C++".into()),
                },
            ),
            (
                "100%",
                Indexed {
                    query: r#""100%""#.into(),
                    literal: Some("100%".into()),
                },
            ),
            ("*port", Substring("port".into())),
            ("++", Substring("++".into())),
            ("*", Substring("*".into())),
        ] {
            assert_eq!(plan_text_search(input), expected, "{input}");
        }
        assert_eq!(fts5_phrase("@.-", false), None);
    }

    async fn mail_cache() -> sqlx::SqlitePool {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        crate::db::init_user_db(&pool).await.unwrap();
        pool
    }

    #[tokio::test]
    async fn searches_with_nul_separators_produce_valid_match_expressions() {
        let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
        crate::db::init_user_db(&pool).await.unwrap();
        sqlx::query("INSERT INTO local_mail_cache(uid, folder, subject) VALUES ('7', 'INBOX', 'weekly report')")
            .execute(&pool).await.unwrap();
        assert_eq!(
            search_uids(&pool, "text:\"weekly\0report\"").await.unwrap(),
            ["7"]
        );
        assert_eq!(search_uids(&pool, "weekly\0rep").await.unwrap(), ["7"]);
    }

    async fn search_uids(pool: &sqlx::SqlitePool, keywords: &str) -> sqlx::Result<Vec<String>> {
        let request = AdvancedSearchRequest {
            keywords: Some(keywords.into()),
            ..Default::default()
        };
        let mut query = QueryBuilder::<Sqlite>::new("SELECT uid FROM local_mail_cache");
        if let Some(rank) = fts_rank_query(&request) {
            push_relevance_join(&mut query, rank);
        }
        query.push(" WHERE 1 = 1");
        apply_advanced_search_filters(&mut query, &request, &[]);
        query.push(" ORDER BY CAST(uid AS INTEGER)");
        query.build_query_scalar().fetch_all(pool).await
    }

    #[tokio::test]
    async fn free_text_search_uses_the_index_safely_for_special_characters() {
        let pool = mail_cache().await;
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, folder, subject, sender_address, plain_body) VALUES
             ('1', 'INBOX', 'İstanbul toplantısı', 'foo@bar.com', 'Şehir merkezinde'),
             ('2', 'INBOX', 'ISTANBUL ofisi', 'foo@baz.com', 'Budget review'),
             ('3', 'INBOX', 'Languages', 'dev@example.com', 'I write C++ and foo-bar code'),
             ('4', 'INBOX', 'Other', 'dev@example.com', 'C# and plain c; a quoted phrase here'),
             ('5', 'INBOX', 'Résumé', 'hr@example.com', 'phrase quoted backwards, 100% done')",
        )
        .execute(&pool)
        .await
        .unwrap();

        for (keywords, expected) in [
            ("Istanbul", vec!["1", "2"]),
            ("istanbul", vec!["1", "2"]),
            ("İSTANBUL", vec!["1", "2"]),
            ("ıstanbul", vec!["1", "2"]),
            ("sehir", vec!["1"]),
            ("ŞEHİR", vec!["1"]),
            ("resume", vec!["5"]),
            ("budg", vec!["2"]),
            ("budg*", vec!["2"]),
            ("*udget", vec!["2"]),
            ("udget", vec![]),
            ("foo@bar.com", vec!["1"]),
            ("bar.com", vec!["1"]),
            ("foo-bar", vec!["3"]),
            ("C++", vec!["3"]),
            ("c#", vec!["4"]),
            ("100%", vec!["5"]),
            (r#""quoted phrase""#, vec!["4"]),
            ("quoted phrase", vec!["4"]),
            ("text:\"quoted phrase\"", vec!["4"]),
            ("budget OR resume", vec!["2", "5"]),
            ("istanbul NOT budget", vec!["1"]),
        ] {
            assert_eq!(
                search_uids(&pool, keywords).await.unwrap(),
                expected,
                "{keywords}"
            );
        }

        // Input that is FTS5 syntax must never reach FTS5 as syntax.
        for hostile in [
            "\"",
            "\"\"",
            "*",
            "**",
            "-",
            "+",
            "^",
            ":",
            "(",
            ")",
            "()",
            "{",
            "}",
            "[",
            "NEAR(a b)",
            "a OR",
            "OR",
            "AND",
            "NOT",
            "a AND",
            "subject:",
            "text:",
            "text:\"\"",
            "text:+",
            "{subject}: x",
            "subject : x",
            "foo\"bar",
            "foo*bar",
            "\"unterminated",
            "'",
            "\\",
            "%",
            "_",
            "!",
            "@",
            "x*y*",
            "-foo",
            "foo -bar",
            "\u{307}",
            "\u{200b}",
            "é\u{301}",
        ] {
            assert!(
                search_uids(&pool, hostile).await.is_ok(),
                "query {hostile:?} failed"
            );
        }
    }

    #[tokio::test]
    async fn relevance_ranks_subject_matches_before_body_mentions() {
        let pool = mail_cache().await;
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, folder, date_ms, subject, plain_body) VALUES
             ('1', 'INBOX', 300, 'Weekly notes', 'Lots of text, and an invoice somewhere in it.'),
             ('2', 'INBOX', 100, 'Invoice 42', 'Invoice attached.'),
             ('3', 'INBOX', 200, 'Unrelated', 'Nothing here')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let request = AdvancedSearchRequest {
            keywords: Some("invoice".into()),
            ..Default::default()
        };
        let mut query = QueryBuilder::<Sqlite>::new("SELECT uid FROM local_mail_cache");
        push_relevance_join(&mut query, fts_rank_query(&request).unwrap());
        query.push(" WHERE 1 = 1");
        apply_advanced_search_filters(&mut query, &request, &[]);
        query.push(" ORDER BY COALESCE(ranked.relevance, 0), date_ms DESC");
        let uids: Vec<String> = query.build_query_scalar().fetch_all(&pool).await.unwrap();
        assert_eq!(uids, ["2", "1"]);

        // Negated terms never contribute to the ranking.
        let negated = AdvancedSearchRequest {
            keywords: Some("NOT invoice".into()),
            ..Default::default()
        };
        assert_eq!(fts_rank_query(&negated), None);
        let mixed = AdvancedSearchRequest {
            keywords: Some("from:ana invoice OR text:\"weekly notes\" NOT spam".into()),
            ..Default::default()
        };
        assert_eq!(
            fts_rank_query(&mixed).as_deref(),
            Some(r#""invoice" * OR "weekly notes""#)
        );
    }

    #[tokio::test]
    async fn keyword_operators_filter_cached_mail() {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        for statement in [
            "CREATE TABLE mail (id INTEGER, folder TEXT, seen INTEGER, date_ms INTEGER, content_type TEXT)",
            // 2026-02-28T12:00Z and 2026-03-01T00:00Z
            "INSERT INTO mail VALUES (1, 'INBOX', 0, 1772280000000, 'multipart/mixed; boundary=a')",
            "INSERT INTO mail VALUES (2, 'Sent Items', 1, 1772323200000, 'text/plain')",
        ] {
            sqlx::query(statement).execute(&pool).await.unwrap();
        }

        for (input, expected) in [
            ("has:attachment", vec![1]),
            ("NOT has:attachment", vec![2]),
            ("is:unread", vec![1]),
            ("is:read", vec![2]),
            ("before:2026-03-01", vec![1]),
            ("after:2026-03-01", vec![2]),
            ("in:inbox", vec![1]),
            ("in:\"sent items\"", vec![2]),
            ("in:inbox OR is:read", vec![1, 2]),
            ("in:inbox is:read", vec![]),
        ] {
            let mut query = QueryBuilder::<Sqlite>::new("SELECT id FROM mail WHERE ");
            push_keyword_expression(&mut query, crate::search_expression::keywords(input));
            query.push(" ORDER BY id");
            let ids = query
                .build_query_scalar::<i64>()
                .fetch_all(&pool)
                .await
                .unwrap();
            assert_eq!(ids, expected, "{input}");
        }
    }
}
