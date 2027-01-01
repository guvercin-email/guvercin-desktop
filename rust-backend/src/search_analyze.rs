//! Local analysis of a v2 search draft. All ranges are half-open UTF-8 byte
//! offsets into the original input, never offsets into decoded or folded text.

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

const MAX_TOKENS: usize = 64;
const MAX_SUGGESTIONS: usize = 8;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QueryTokenKind {
    Term,
    From,
    To,
    Cc,
    Subject,
    Text,
    Has,
    Is,
    Before,
    After,
    Larger,
    Smaller,
    Folder,
    In,
    And,
    Or,
    Not,
}

use self::QueryTokenKind as Kind;

// Also defines completion order. Keep the existing search fields alongside
// the v2 operators so that recognized fields and suggestions cannot drift.
const OPERATORS: &[(&str, Kind)] = &[
    ("has:attachment", Kind::Has),
    ("is:unread", Kind::Is),
    ("is:starred", Kind::Is),
    ("from:", Kind::From),
    ("to:", Kind::To),
    ("subject:", Kind::Subject),
    ("folder:", Kind::Folder),
    ("before:", Kind::Before),
    ("after:", Kind::After),
    ("larger:", Kind::Larger),
    ("smaller:", Kind::Smaller),
    ("is:read", Kind::Is),
    ("cc:", Kind::Cc),
    ("text:", Kind::Text),
    ("in:", Kind::In),
];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryTokenSpan {
    pub kind: QueryTokenKind,
    /// Includes the attached minus sign and any quotes.
    pub start: usize,
    pub end: usize,
    /// Excludes a single enclosing pair of quotes. Escapes retain their
    /// original width here, while `value` contains the decoded string.
    pub value_start: usize,
    pub value_end: usize,
    pub value: String,
    /// Effective polarity of the operand, including any preceding NOTs.
    pub negated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<i64>,
}

impl QueryTokenSpan {
    /// Strict size predicate shared by results and counts. Preserve SQL NULL
    /// for unknown message sizes even under negation.
    pub fn matches_size(&self, message_bytes: Option<i64>) -> Option<bool> {
        let bytes = message_bytes.filter(|&n| n > 0)?;
        let threshold = self.size_bytes?;
        let matches = match self.kind {
            Kind::Larger => bytes > threshold,
            Kind::Smaller => bytes < threshold,
            _ => return None,
        };
        Some(matches != self.negated)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct QueryDiagnostic {
    /// Stable localization key. Never includes user input.
    pub code: String,
    pub start: usize,
    pub end: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AutocompleteSuggestion {
    pub label: String,
    /// Replace `input[start..end]` with this text, including any stale suffix.
    pub insert: String,
    pub start: usize,
    pub end: usize,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchAnalyzeResponse {
    pub tokens: Vec<QueryTokenSpan>,
    pub diagnostics: Vec<QueryDiagnostic>,
    pub suggestions: Vec<AutocompleteSuggestion>,
    pub positive_terms: Vec<String>,
}

fn diagnostic(code: &str, start: usize, end: usize) -> QueryDiagnostic {
    QueryDiagnostic {
        code: code.to_owned(),
        start,
        end,
    }
}

fn parse_size(value: &str) -> Option<i64> {
    let (digits, factor) = match *value.as_bytes().last()? {
        b'k' | b'K' => (&value[..value.len() - 1], 1 << 10),
        b'm' | b'M' => (&value[..value.len() - 1], 1 << 20),
        b'g' | b'G' => (&value[..value.len() - 1], 1 << 30),
        _ => (value, 1),
    };
    if digits.starts_with('0') || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse::<i64>().ok()?.checked_mul(factor)
}

fn valid_date(value: &str) -> bool {
    // chrono accepts variable-width components. Require exactly YYYY-MM-DD.
    value.len() == 10
        && value.bytes().enumerate().all(|(i, b)| match i {
            4 | 7 => b == b'-',
            _ => b.is_ascii_digit(),
        })
        && NaiveDate::parse_from_str(value, "%Y-%m-%d").is_ok()
}

fn field_prefix(word: &str) -> Option<&str> {
    let colon = word.find(':')?;
    let prefix = &word[..=colon];
    (!prefix.contains('"')).then_some(prefix)
}

fn validate(token: &mut QueryTokenSpan) -> Option<QueryDiagnostic> {
    let value = &token.value;
    let code = match token.kind {
        _ if value.trim().is_empty() => "missing_value",
        Kind::Before | Kind::After if !valid_date(value) => "invalid_date",
        Kind::Larger | Kind::Smaller => {
            token.size_bytes = parse_size(value);
            if token.size_bytes.is_some() {
                return None;
            }
            "invalid_size"
        }
        Kind::Has | Kind::Is => {
            if OPERATORS.iter().any(|&(op, kind)| {
                kind == token.kind
                    && op
                        .split_once(':')
                        .is_some_and(|(_, v)| v.eq_ignore_ascii_case(value))
            }) {
                return None;
            }
            "invalid_operator"
        }
        _ => return None,
    };
    Some(diagnostic(code, token.value_start, token.value_end))
}

/// Read one word, keeping the raw spelling for syntax recognition. In
/// particular, stripping quotes before looking up the field would turn
/// `"from:ali"` or `"from":ali` into a sender filter.
fn scan_token(input: &str, start: usize) -> (QueryTokenSpan, Option<QueryDiagnostic>) {
    let minus = input[start..].starts_with('-');
    let body = start + usize::from(minus);
    let (field, mut value_start) = OPERATORS
        .iter()
        .find_map(|&(op, kind)| {
            let key = field_prefix(op)?;
            let candidate = input[body..].get(..key.len())?;
            candidate
                .eq_ignore_ascii_case(key)
                .then_some((kind, body + key.len()))
        })
        .unwrap_or((Kind::Term, body));
    let mut chars = input[value_start..].char_indices().peekable();
    let mut end = input.len();
    let mut quoted_from = None;
    let mut quotes = 0_usize;
    let mut value = String::new();
    while let Some((offset, ch)) = chars.next() {
        match ch {
            '"' => {
                quotes += 1;
                if quoted_from.take().is_none() {
                    quoted_from = Some(value_start + offset);
                }
            }
            '\\' if quoted_from.is_some() => {
                if let Some((_, escaped)) = chars.next_if(|&(_, c)| matches!(c, '"' | '\\')) {
                    value.push(escaped);
                } else {
                    value.push(ch);
                }
            }
            c if c.is_whitespace() && quoted_from.is_none() => {
                end = value_start + offset;
                break;
            }
            _ => value.push(ch),
        }
    }

    let kind = match &input[start..end] {
        "AND" => Kind::And,
        "OR" => Kind::Or,
        "NOT" => Kind::Not,
        _ => field,
    };
    let mut value_end = end;
    let source = &input[value_start..end];
    if source.starts_with('"') {
        if quotes == 2 && source.ends_with('"') {
            value_start += 1;
            value_end -= 1;
        } else if quotes == 1 {
            value_start += 1;
        }
    }

    let mut token = QueryTokenSpan {
        kind,
        start,
        end,
        value_start,
        value_end,
        value,
        negated: minus,
        size_bytes: None,
    };
    let issue = match quoted_from {
        Some(open) => Some(diagnostic("unclosed_quote", open, end)),
        None => validate(&mut token),
    };
    (token, issue)
}

fn completions(
    input: &str,
    cursor: usize,
    tokens: &[QueryTokenSpan],
) -> Vec<AutocompleteSuggestion> {
    let active = tokens.iter().find(|t| t.start <= cursor && cursor <= t.end);
    let (start, end) = match active {
        Some(t) => (
            t.start + usize::from(input[t.start..].starts_with('-')),
            t.end,
        ),
        None if tokens.len() == MAX_TOKENS => return Vec::new(),
        None => (cursor, cursor),
    };
    if cursor < start {
        return Vec::new();
    }
    let word = &input[start..end];
    let prefix = &input[start..cursor];
    // A field name edit ends at the colon. Leave the existing value
    // untouched, even if it is a quoted phrase or spans several words.
    let editing_field = field_prefix(word).filter(|field| prefix.len() < field.len());
    if editing_field.is_none() && word.contains('"') {
        return Vec::new();
    }
    let replace_end = editing_field.map_or(end, |field| start + field.len());
    let mut suggestions: Vec<AutocompleteSuggestion> = Vec::new();
    for &(op, _) in OPERATORS {
        let insert = if editing_field.is_some() {
            field_prefix(op).unwrap_or(op)
        } else {
            op
        };
        if insert.len() <= prefix.len()
            || !insert
                .get(..prefix.len())
                .is_some_and(|s| s.eq_ignore_ascii_case(prefix))
            || suggestions.iter().any(|s| s.insert == insert)
        {
            continue;
        }
        suggestions.push(AutocompleteSuggestion {
            label: insert.to_owned(),
            insert: insert.to_owned(),
            start,
            end: replace_end,
        });
        if suggestions.len() == MAX_SUGGESTIONS {
            break;
        }
    }
    suggestions
}

/// Analyze a draft without executing a search or looking up account data.
/// Diagnostics invalidate the query. Never run a truncated prefix as a search.
pub fn analyze_search_query(input: &str, cursor_utf8: usize) -> SearchAnalyzeResponse {
    let mut result = SearchAnalyzeResponse::default();
    let mut offset = 0;
    let mut negated = false;
    let mut needs_operand = true;
    loop {
        let start = input.len() - input[offset..].trim_start().len();
        if start == input.len() {
            break;
        }
        if result.tokens.len() == MAX_TOKENS {
            result
                .diagnostics
                .push(diagnostic("too_many_tokens", start, input.len()));
            break;
        }
        let (mut token, issue) = scan_token(input, start);
        offset = token.end;
        result.diagnostics.extend(issue);
        match token.kind {
            Kind::And | Kind::Or => {
                if needs_operand {
                    result
                        .diagnostics
                        .push(diagnostic("missing_operand", start, offset));
                }
                needs_operand = true;
                negated = false;
            }
            Kind::Not => {
                needs_operand = true;
                negated = !negated;
            }
            _ => {
                token.negated ^= negated;
                negated = false;
                needs_operand = false;
            }
        }
        result.tokens.push(token);
    }
    if needs_operand && !result.tokens.is_empty() && result.diagnostics.is_empty() {
        result
            .diagnostics
            .push(diagnostic("missing_operand", offset, offset));
    }

    if input.is_char_boundary(cursor_utf8) {
        result.suggestions = completions(input, cursor_utf8, &result.tokens);
    } else {
        let at = input.floor_char_boundary(cursor_utf8);
        result
            .diagnostics
            .push(diagnostic("invalid_cursor", at, at));
    }
    if result.diagnostics.is_empty() && !result.tokens.is_empty() {
        if !input.contains('"')
            && result
                .tokens
                .iter()
                .all(|t| t.kind == Kind::Term && !t.negated)
        {
            // Legacy unstructured searches are one phrase.
            result.positive_terms.push(input.trim().to_owned());
        } else {
            result.positive_terms.extend(
                result
                    .tokens
                    .iter()
                    .filter(|t| !t.negated && matches!(t.kind, Kind::Term | Kind::Text))
                    .map(|t| t.value.clone()),
            );
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn analyze(input: &str) -> SearchAnalyzeResponse {
        analyze_search_query(input, input.len())
    }

    #[test]
    fn quoted_syntax_is_literal_even_at_the_caret() {
        for (input, literal) in [
            (r#""from:ali""#, "from:ali"),
            (r#""from":ali"#, "from:ali"),
            (r#"fr"om":ali"#, "from:ali"),
            (r#""-is:starred""#, "-is:starred"),
            (r#""larger:0 before:tomorrow""#, "larger:0 before:tomorrow"),
            (r#""NOT""#, "NOT"),
        ] {
            for cursor in 0..=input.len() {
                let result = analyze_search_query(input, cursor);
                assert!(result.diagnostics.is_empty(), "{input}");
                assert!(result.suggestions.is_empty(), "{input} at {cursor}");
                assert_eq!(result.tokens.len(), 1);
                assert_eq!(result.tokens[0].kind, Kind::Term);
                assert!(!result.tokens[0].negated);
                assert_eq!(result.positive_terms, [literal]);
            }
        }
    }

    #[test]
    fn quoted_values_keep_original_byte_ranges_and_decode_only_known_escapes() {
        let input = r#"🕊 İZMİR  -from:"Ayşe \"İpek\" Işık" folder:"C:\iş\\Arşiv" to:çağrı"#;
        let result = analyze(input);
        assert!(result.diagnostics.is_empty());
        assert_eq!(result.tokens.len(), 5);
        let sender = &result.tokens[2];
        assert_eq!(sender.kind, Kind::From);
        assert!(sender.negated);
        assert_eq!(sender.start, "🕊 İZMİR  ".len());
        assert_eq!(
            &input[sender.start..sender.end],
            r#"-from:"Ayşe \"İpek\" Işık""#
        );
        assert_eq!(
            &input[sender.value_start..sender.value_end],
            r#"Ayşe \"İpek\" Işık"#
        );
        assert_eq!(sender.value, r#"Ayşe "İpek" Işık"#);
        assert_eq!(result.tokens[3].value, r"C:\iş\Arşiv");
        let recipient = &result.tokens[4];
        assert_eq!(&input[recipient.value_start..recipient.value_end], "çağrı");
        assert_eq!(recipient.end, input.len());
    }

    #[test]
    fn recognizes_fields_and_flags_case_insensitively() {
        let input = r#"FROM:ali to:ada Subject:"bir konu" has:ATTACHMENT is:Unread -is:starred before:2024-02-29 after:2025-01-01 larger:1 smaller:2 folder:"Gelen Kutusu" cc:a in:b is:read"#;
        let result = analyze(input);
        assert!(result.diagnostics.is_empty());
        assert_eq!(
            result.tokens.iter().map(|t| t.kind).collect::<Vec<_>>(),
            [
                Kind::From,
                Kind::To,
                Kind::Subject,
                Kind::Has,
                Kind::Is,
                Kind::Is,
                Kind::Before,
                Kind::After,
                Kind::Larger,
                Kind::Smaller,
                Kind::Folder,
                Kind::Cc,
                Kind::In,
                Kind::Is,
            ]
        );
        assert!(result.tokens[5].negated);
        assert_eq!(result.tokens[5].value, "starred");
        assert_eq!(result.tokens[10].value, "Gelen Kutusu");
        assert!(result.positive_terms.is_empty());
    }

    #[test]
    fn highlights_only_positive_body_terms_and_keeps_plain_phrases() {
        assert_eq!(analyze("  iki sözcük ").positive_terms, ["iki sözcük"]);
        let result = analyze(
            r#"teslim OR text:"ödeme günü" AND NOT iptal -text:gizli NOT -onay subject:konu"#,
        );
        assert!(result.diagnostics.is_empty());
        assert_eq!(result.positive_terms, ["teslim", "ödeme günü", "onay"]);
        assert_eq!(
            analyze("https://example.org").positive_terms,
            ["https://example.org"]
        );
        for input in ["OR konu", "konu AND", "NOT", "a OR AND b"] {
            assert_eq!(analyze(input).diagnostics[0].code, "missing_operand");
        }
    }

    #[test]
    fn five_mebibytes_is_a_strict_threshold_in_both_directions() {
        let sizes = [5_242_879, 5_242_880, 5_242_881];
        for (input, expected) in [
            ("larger:5m", [false, false, true]),
            ("smaller:5M", [true, false, false]),
            ("-larger:5242880", [true, true, false]),
            ("NOT smaller:5120k", [false, true, true]),
        ] {
            let result = analyze(input);
            assert!(result.diagnostics.is_empty());
            let token = result.tokens.last().unwrap();
            assert_eq!(token.size_bytes, Some(5_242_880));
            assert_eq!(
                sizes.map(|n| token.matches_size(Some(n))),
                expected.map(Some)
            );
            for missing in [None, Some(0), Some(-1)] {
                assert_eq!(token.matches_size(missing), None);
            }
        }
    }

    #[test]
    fn sizes_are_positive_binary_units_bounded_by_i64() {
        assert_eq!(parse_size("1"), Some(1));
        assert_eq!(parse_size("2K"), Some(2048));
        assert_eq!(parse_size("3g"), Some(3_i64 << 30));
        assert_eq!(parse_size("9223372036854775807"), Some(i64::MAX));
        for value in [
            "0",
            "0m",
            "-1",
            "+1",
            "01",
            "1.5m",
            "k",
            "5mb",
            "1t",
            "ı",
            "１",
            "9223372036854775808",
            "9007199254740992K",
            "8589934592G",
        ] {
            let input = format!("smaller:{value}");
            let result = analyze(&input);
            assert_eq!(
                result.diagnostics,
                [diagnostic("invalid_size", 8, input.len())],
                "{value}"
            );
            assert_eq!(result.tokens[0].size_bytes, None);
        }
    }

    #[test]
    fn invalid_dates_and_incomplete_fields_report_the_offending_bytes() {
        for invalid in [
            "2026-02-29",
            "2025-13-01",
            "2024-04-31",
            "2024-1-01",
            "tomorrow",
        ] {
            let input = format!("İş after:{invalid}");
            assert_eq!(
                analyze(&input).diagnostics,
                [diagnostic("invalid_date", "İş after:".len(), input.len())]
            );
        }
        assert_eq!(
            analyze("before:2026-02-30").diagnostics[0].code,
            "invalid_date"
        );
        for input in ["from:", "larger:", "before:", r#"subject:" ""#, "-"] {
            assert_eq!(
                analyze(input).diagnostics[0].code,
                "missing_value",
                "{input}"
            );
        }
        for input in ["has:link", "is:unknown"] {
            assert_eq!(analyze(input).diagnostics[0].code, "invalid_operator");
        }
        let input = r#"İş subject:"yarım \"alıntı from:ali"#;
        let result = analyze(input);
        assert_eq!(result.tokens.len(), 2);
        assert_eq!(
            result.diagnostics,
            [diagnostic(
                "unclosed_quote",
                "İş subject:".len(),
                input.len()
            )]
        );
        assert!(result.suggestions.is_empty());
        assert!(result.positive_terms.is_empty());
    }

    #[test]
    fn token_limit_stops_before_the_first_excess_word() {
        let prefix = "ş ".repeat(64);
        let valid = analyze(&prefix);
        assert_eq!(valid.tokens.len(), 64);
        assert!(valid.diagnostics.is_empty());
        assert!(valid.suggestions.is_empty());
        let input = format!("{prefix}from:ali");
        let result = analyze(&input);
        assert_eq!(result.tokens, valid.tokens);
        assert_eq!(
            result.diagnostics,
            [diagnostic("too_many_tokens", prefix.len(), input.len())]
        );
        assert!(result.positive_terms.is_empty());
        assert!(result.suggestions.is_empty());
    }

    #[test]
    fn completions_replace_stale_suffixes_and_preserve_neighbors() {
        for (before, rest, insert, expected) in [
            ("İş 🕊 fr", "oops to:ayşe", "from:", "İş 🕊 from: to:ayşe"),
            ("ş\u{2003}fr", "ığ", "from:", "ş\u{2003}from:"),
            ("-", "fr", "from:", "-from:"),
            ("-IS:st", "ale iş", "is:starred", "-is:starred iş"),
            ("ş ha", "x", "has:attachment", "ş has:attachment"),
            ("has:a", "bc", "has:attachment", "has:attachment"),
            (
                "-su",
                r#"b:"öğle arası""#,
                "subject:",
                r#"-subject:"öğle arası""#,
            ),
            ("a  ", "  b", "from:", "a  from:  b"),
        ] {
            let mut input = format!("{before}{rest}");
            let result = analyze_search_query(&input, before.len());
            let suggestion = result
                .suggestions
                .iter()
                .find(|s| s.insert == insert)
                .unwrap();
            input.replace_range(suggestion.start..suggestion.end, &suggestion.insert);
            assert_eq!(input, expected);
        }
    }

    #[test]
    fn completions_are_bounded_and_never_replace_free_form_values() {
        assert_eq!(analyze("").suggestions.len(), 8);
        let result = analyze("is:");
        assert_eq!(
            result
                .suggestions
                .iter()
                .map(|s| s.insert.as_str())
                .collect::<Vec<_>>(),
            ["is:unread", "is:starred", "is:read"]
        );
        for input in ["from:İpek", r#"subject:"fr""#, "folder:iş", "larger:5m"] {
            for cursor in input.find(':').unwrap() + 1..=input.len() {
                if input.is_char_boundary(cursor) {
                    assert!(analyze_search_query(input, cursor).suggestions.is_empty());
                }
            }
        }
    }

    #[test]
    fn invalid_cursors_never_slice_through_a_code_point() {
        let input = "İ🕊 fr";
        for (cursor, at) in [(1, 0), (4, 2), (usize::MAX, input.len())] {
            let result = analyze_search_query(input, cursor);
            assert_eq!(result.diagnostics, [diagnostic("invalid_cursor", at, at)]);
            assert!(result.suggestions.is_empty());
        }
    }

    #[test]
    fn response_round_trips_with_camel_case_ranges() {
        let response = analyze("İş larger:5m is:u");
        let json = serde_json::to_value(&response).unwrap();
        assert_eq!(json["tokens"][1]["valueStart"], "İş larger:".len());
        assert_eq!(json["tokens"][1]["valueEnd"], "İş larger:5m".len());
        assert_eq!(json["tokens"][1]["sizeBytes"], 5_242_880);
        assert!(json["positiveTerms"].is_array());
        assert_eq!(
            serde_json::from_value::<SearchAnalyzeResponse>(json).unwrap(),
            response
        );
    }
}
