//! Power search for an unaliased local_mail_cache. Append the predicate after
//! WHERE and bind values in order. Keep account/access restrictions outside it.
//! Unknown operators and incomplete field: prefixes remain searchable text.
//! Broken structure and invalid typed filters fail closed: never drop a clause.

use crate::offline_search_helpers::{folded_mail_sql, fts5_phrase, literal_search_pattern};
use std::collections::VecDeque;

pub const MAX_BYTES: usize = 8192;
pub const MAX_TOKENS: usize = 128;
pub const MAX_DEPTH: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    TooLong,
    TooManyTokens,
    TooDeep,
    Nul,
    Empty,
    UnclosedQuote,
    MissingOperand,
    UnbalancedGroup,
    InvalidSize,
    InvalidDate,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Field {
    Text,
    From,
    To,
    Subject,
    Folder,
    Label,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Expr {
    Match(Field, String),
    Attachment,
    Ics,
    Pgp,
    Link,
    Unread,
    Flagged,
    Larger(i64),
    Smaller(i64),
    Before(i64),
    After(i64),
    Not(Box<Self>),
    And(Vec<Self>),
    Or(Vec<Self>),
}

// Only a bounded, validated tree can reach the compiler.
#[derive(Debug, PartialEq, Eq)]
pub struct Query(Expr);

#[derive(Debug, PartialEq, Eq)]
pub enum Bind {
    Text(String),
    Integer(i64),
}

#[derive(Debug, PartialEq, Eq)]
pub struct Compiled {
    pub predicate: String,
    pub binds: Vec<Bind>,
}

#[derive(Debug, PartialEq, Eq)]
enum Token {
    Open,
    Close,
    Minus,
    And,
    Or,
    Term(Expr),
}

// Integer bytes, or binary multiples (K, KB and KiB are equivalent).
fn size(s: &str) -> Result<i64, Error> {
    let n = s.bytes().take_while(u8::is_ascii_digit).count();
    let factor = match s[n..].to_ascii_lowercase().as_str() {
        "" | "b" => 1,
        "k" | "kb" | "kib" => 1 << 10,
        "m" | "mb" | "mib" => 1 << 20,
        "g" | "gb" | "gib" => 1 << 30,
        "t" | "tb" | "tib" => 1 << 40,
        _ => return Err(Error::InvalidSize),
    };
    s[..n]
        .parse::<i64>()
        .ok()
        .and_then(|v| v.checked_mul(factor))
        .ok_or(Error::InvalidSize)
}

// Gregorian UTC midnight. Count complete years before January 1, then
// complete months. 719162 days precede 1970-01-01 in this calendar.
fn midnight(s: &str) -> Result<i64, Error> {
    if s.len() != 10
        || !s.bytes().enumerate().all(|(i, b)| {
            if i == 4 || i == 7 {
                b == b'-'
            } else {
                b.is_ascii_digit()
            }
        })
    {
        return Err(Error::InvalidDate);
    }
    let year = s[..4].parse::<i64>().map_err(|_| Error::InvalidDate)?;
    let month = s[5..7].parse::<usize>().map_err(|_| Error::InvalidDate)?;
    let day = s[8..].parse::<i64>().map_err(|_| Error::InvalidDate)?;
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let months = [
        31,
        28 + i64::from(leap),
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    if year == 0 || !(1..=12).contains(&month) || !(1..=months[month - 1]).contains(&day) {
        return Err(Error::InvalidDate);
    }
    let y = year - 1;
    let days =
        365 * y + y / 4 - y / 100 + y / 400 + months[..month - 1].iter().sum::<i64>() + day - 1;
    Ok((days - 719162) * 86_400_000)
}

fn term(word: String, separator: Option<usize>) -> Result<Expr, Error> {
    use Expr::*;
    let Some(i) = separator.filter(|i| i + 1 < word.len()) else {
        return Ok(Match(Field::Text, word));
    };
    let v = &word[i + 1..];
    Ok(match word[..i].to_ascii_lowercase().as_str() {
        "from" => Match(Field::From, v.into()),
        "to" => Match(Field::To, v.into()),
        "subject" => Match(Field::Subject, v.into()),
        "in" => Match(Field::Folder, v.into()),
        "label" => Match(Field::Label, v.into()),
        "larger" => Larger(size(v)?),
        "smaller" => Smaller(size(v)?),
        "before" => Before(midnight(v)?),
        "after" => After(midnight(v)?),
        "has" if v.eq_ignore_ascii_case("attachment") => Attachment,
        "has" if v.eq_ignore_ascii_case("ics") => Ics,
        "has" if v.eq_ignore_ascii_case("pgp") => Pgp,
        "has" if v.eq_ignore_ascii_case("link") => Link,
        "is" if v.eq_ignore_ascii_case("unread") => Unread,
        "is" if v.eq_ignore_ascii_case("starred") || v.eq_ignore_ascii_case("flagged") => Flagged,
        _ => Match(Field::Text, word),
    })
}

fn lex(input: &str) -> Result<VecDeque<Token>, Error> {
    if input.len() > MAX_BYTES {
        return Err(Error::TooLong);
    }
    if input.contains('\0') {
        return Err(Error::Nul);
    }
    let mut tokens = VecDeque::new();
    let mut chars = input.chars().peekable();
    while let Some(&first) = chars.peek() {
        if first.is_whitespace() {
            chars.next();
            continue;
        }
        if tokens.len() == MAX_TOKENS {
            return Err(Error::TooManyTokens);
        }
        if matches!(first, '(' | ')' | '-') {
            chars.next();
            tokens.push_back(match first {
                '(' => Token::Open,
                ')' => Token::Close,
                _ => Token::Minus,
            });
            continue;
        }
        let mut word = String::new();
        let mut quoted = false;
        let mut had_quote = false;
        let mut separator = None;
        while let Some(&c) = chars.peek() {
            if !quoted && (c.is_whitespace() || matches!(c, '(' | ')')) {
                break;
            }
            chars.next();
            match c {
                '"' => {
                    quoted = !quoted;
                    had_quote = true;
                }
                '\\' if quoted && matches!(chars.peek(), Some('"' | '\\')) => {
                    word.push(chars.next().unwrap())
                }
                _ => {
                    if c == ':' && !had_quote && separator.is_none() {
                        separator = Some(word.len())
                    }
                    word.push(c);
                }
            }
        }
        if quoted {
            return Err(Error::UnclosedQuote);
        }
        // A quoted empty operand or a bare combining dot must not
        // collapse into a LIKE pattern matching every cached message.
        let operand = match separator {
            Some(i) if had_quote || i + 1 < word.len() => &word[i + 1..],
            _ => &word,
        };
        if operand.chars().all(|c| c.is_whitespace() || c == '\u{307}') {
            return Err(Error::MissingOperand);
        }
        tokens.push_back(if !had_quote && word.eq_ignore_ascii_case("or") {
            Token::Or
        } else if !had_quote && word.eq_ignore_ascii_case("and") {
            Token::And
        } else {
            Token::Term(term(word, separator)?)
        });
    }
    Ok(tokens)
}

struct Parser(VecDeque<Token>);

impl Parser {
    // OR < explicit or implicit AND < unary minus. Flat chains avoid
    // recursive descent proportional to the number of siblings.
    fn disjunction(&mut self, depth: usize) -> Result<Expr, Error> {
        let first = self.conjunction(depth)?;
        if self.0.front() != Some(&Token::Or) {
            return Ok(first);
        }
        let mut parts = vec![first];
        while self.0.front() == Some(&Token::Or) {
            self.0.pop_front();
            parts.push(self.conjunction(depth)?);
        }
        Ok(Expr::Or(parts))
    }
    fn conjunction(&mut self, depth: usize) -> Result<Expr, Error> {
        let mut parts = vec![self.unary(depth)?];
        while !matches!(self.0.front(), None | Some(Token::Close | Token::Or)) {
            if self.0.front() == Some(&Token::And) {
                self.0.pop_front();
            }
            parts.push(self.unary(depth)?);
        }
        Ok(if parts.len() == 1 {
            parts.remove(0)
        } else {
            Expr::And(parts)
        })
    }
    fn unary(&mut self, depth: usize) -> Result<Expr, Error> {
        if depth > MAX_DEPTH {
            return Err(Error::TooDeep);
        }
        match self.0.pop_front() {
            Some(Token::Term(e)) => Ok(e),
            Some(Token::Minus) => Ok(Expr::Not(Box::new(self.unary(depth + 1)?))),
            Some(Token::Open) => {
                let e = self.disjunction(depth + 1)?;
                if self.0.pop_front() != Some(Token::Close) {
                    return Err(Error::UnbalancedGroup);
                }
                Ok(e)
            }
            _ => Err(Error::MissingOperand),
        }
    }
}

fn check_depth(e: &Expr, depth: usize) -> Result<(), Error> {
    if depth > MAX_DEPTH {
        return Err(Error::TooDeep);
    }
    match e {
        Expr::And(v) | Expr::Or(v) => v.iter().try_for_each(|child| check_depth(child, depth + 1)),
        Expr::Not(child) => check_depth(child, depth + 1),
        _ => Ok(()),
    }
}

pub fn parse(input: &str) -> Result<Query, Error> {
    let mut p = Parser(lex(input)?);
    if p.0.is_empty() {
        return Err(Error::Empty);
    }
    let e = p.disjunction(0)?;
    if !p.0.is_empty() {
        return Err(Error::UnbalancedGroup);
    }
    check_depth(&e, 1)?;
    Ok(Query(e))
}

impl Query {
    pub fn ast(&self) -> &Expr {
        &self.0
    }

    pub fn compile(&self) -> Compiled {
        let mut binds = Vec::new();
        let predicate = emit(self.ast(), &mut binds);
        Compiled { predicate, binds }
    }
}

// Each MATCH has its own SELECT. SQLite cannot reliably evaluate MATCH
// directly under OR or NOT alongside ordinary row predicates.
fn match_sql(field: Field, value: &str, binds: &mut Vec<Bind>) -> String {
    if field == Field::Text {
        if let Some(phrase) = fts5_phrase(value, false) {
            binds.push(Bind::Text(phrase));
            return "id IN (SELECT rowid FROM local_mail_fts WHERE local_mail_fts MATCH ?)".into();
        }
    }
    if matches!(field, Field::Folder | Field::Label) {
        binds.push(Bind::Text(value.into()));
        let rhs = folded_mail_sql("?");
        if field == Field::Folder {
            return format!("{} = {rhs}", folded_mail_sql("COALESCE(folder,'')"));
        }
        let label = folded_mail_sql("lbl.value");
        return format!(
            "EXISTS (SELECT 1 FROM json_each(\
             CASE WHEN json_valid(labels_json) THEN labels_json ELSE '[]' END) AS lbl \
             WHERE typeof(lbl.key)='integer' AND lbl.type='text' AND {label} = {rhs})"
        );
    }

    // Preserve literal header substrings (including @, % and _). Symbols
    // without FTS tokens, such as emoji, also use this fallback.
    let columns: &[&str] = match field {
        Field::From => &["sender_name", "sender_address"],
        Field::To => &["recipient_to"],
        Field::Subject => &["subject"],
        Field::Text => &[
            "subject",
            "sender_name",
            "sender_address",
            "recipient_to",
            "cc_value",
            "plain_body",
            "html_body",
        ],
        Field::Label | Field::Folder => unreachable!(),
    };
    let pattern = literal_search_pattern(value);
    let parts = columns
        .iter()
        .map(|column| {
            binds.push(Bind::Text(pattern.clone()));
            format!(
                "{} LIKE ? ESCAPE '!'",
                folded_mail_sql(&format!("COALESCE({column},'')"))
            )
        })
        .collect::<Vec<_>>();
    format!("({})", parts.join(" OR "))
}

// Cache-only heuristics: MIME parts are not separately indexed. Avoid
// scanning raw_rfc822 blobs or interpreting message HTML.
const ATTACHMENT: &str = "(COALESCE(content_type,'') LIKE 'multipart/mixed%' \
    OR COALESCE(content_type,'') LIKE 'multipart/related%' \
    OR COALESCE(content_type,'') LIKE 'multipart/report%')";
const ICS: &str = "(COALESCE(content_type,'') LIKE '%text/calendar%' \
    OR COALESCE(content_type,'') LIKE '%application/ics%' \
    OR COALESCE(plain_body,'') LIKE '%BEGIN:VCALENDAR%')";
const PGP: &str = "(COALESCE(content_type,'') LIKE '%application/pgp%' \
    OR COALESCE(plain_body,'') LIKE '%-----BEGIN PGP %')";
const LINK: &str = "(instr(lower(COALESCE(plain_body,'')), 'https://') > 0 \
    OR instr(lower(COALESCE(plain_body,'')), 'http://') > 0 \
    OR instr(lower(COALESCE(html_body,'')), 'https://') > 0 \
    OR instr(lower(COALESCE(html_body,'')), 'http://') > 0)";

fn emit(e: &Expr, binds: &mut Vec<Bind>) -> String {
    use Expr::*;
    match e {
        And(parts) | Or(parts) => {
            let op = if matches!(e, And(_)) { " AND " } else { " OR " };
            let children = parts
                .iter()
                .map(|child| emit(child, binds))
                .collect::<Vec<_>>();
            format!("({})", children.join(op))
        }
        Not(child) => format!("NOT ({})", emit(child, binds)),
        Match(field, v) => match_sql(*field, v, binds),
        Larger(n) | Smaller(n) | Before(n) | After(n) => {
            binds.push(Bind::Integer(*n));
            match e {
                Larger(_) => "COALESCE(size_bytes,0) > ?",
                Smaller(_) => "COALESCE(size_bytes,0) < ?",
                Before(_) => "COALESCE(date_ms,0) < ?",
                _ => "COALESCE(date_ms,0) >= ?",
            }
            .into()
        }
        Unread => "COALESCE(seen,0) = 0".into(),
        Flagged => "COALESCE(flagged,0) != 0".into(),
        Attachment => ATTACHMENT.into(),
        Ics => ICS.into(),
        Pgp => PGP.into(),
        Link => LINK.into(),
    }
}

/// Completions replace the final operator fragment, preserving a leading
/// minus. No history, locale, clock, or network access.
pub fn suggest(input: &str) -> Vec<String> {
    const OPTIONS: &[&str] = &[
        "after:",
        "before:",
        "from:",
        "has:attachment",
        "has:ics",
        "has:link",
        "has:pgp",
        "in:",
        "is:flagged",
        "is:starred",
        "is:unread",
        "label:",
        "larger:",
        "smaller:",
        "subject:",
        "to:",
    ];
    if input.len() > MAX_BYTES || input.contains('\0') {
        return vec![];
    }
    let mut start = 0;
    let mut quoted = false;
    let mut escaped = false;
    for (i, c) in input.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        if quoted && c == '\\' {
            escaped = true
        } else if c == '"' {
            quoted = !quoted
        } else if !quoted && (c.is_whitespace() || c == '(') {
            start = i + c.len_utf8()
        }
    }
    if quoted {
        return vec![];
    }
    let fragment = &input[start..];
    let prefix = fragment.trim_start_matches('-').to_ascii_lowercase();
    let neg = &fragment[..fragment.len() - prefix.len()];
    OPTIONS
        .iter()
        .filter(|v| v.starts_with(&prefix))
        .map(|v| format!("{neg}{v}"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use Bind::{Integer, Text};
    use Expr::*;

    fn ast(input: &str) -> Expr {
        parse(input).unwrap().0
    }
    fn sql(input: &str) -> Compiled {
        parse(input).unwrap().compile()
    }
    fn text(s: &str) -> Expr {
        Match(Field::Text, s.into())
    }

    #[test]
    fn implicit_and() {
        assert_eq!(ast("one two"), And(vec![text("one"), text("two")]))
    }

    #[test]
    fn precedence() {
        assert_eq!(
            ast("a or b AND -c"),
            Or(vec![
                text("a"),
                And(vec![text("b"), Not(Box::new(text("c")))])
            ])
        )
    }

    #[test]
    fn group_adjacency() {
        assert_eq!(
            ast("(a OR b)c"),
            And(vec![Or(vec![text("a"), text("b")]), text("c")])
        )
    }

    #[test]
    fn negated_group() {
        assert_eq!(
            ast("-(is:unread OR is:starred)"),
            Not(Box::new(Or(vec![Unread, Flagged])))
        )
    }

    #[test]
    fn negated_sender() {
        assert_eq!(
            ast("-from:a-b"),
            Not(Box::new(Match(Field::From, "a-b".into())))
        )
    }

    #[test]
    fn quoted_keywords() {
        assert_eq!(
            ast(r#""OR" "from:x""#),
            And(vec![text("OR"), text("from:x")])
        )
    }

    #[test]
    fn header_phrase() {
        assert_eq!(
            ast(r#"SUBJECT:"A (B) OR C""#),
            Match(Field::Subject, "A (B) OR C".into())
        )
    }

    #[test]
    fn escapes() {
        assert_eq!(ast(r#""a\"b\\c\d""#), text("a\"b\\c\\d"))
    }

    #[test]
    fn address() {
        assert_eq!(
            ast("To:ipek+news@example.org"),
            Match(Field::To, "ipek+news@example.org".into())
        )
    }

    #[test]
    fn unicode_spaces() {
        assert_eq!(
            ast("İpek\u{2003}東京"),
            And(vec![text("İpek"), text("東京")])
        )
    }

    #[test]
    fn folded_i() {
        assert_eq!(sql("IİıiI\u{307}"), sql("iiiii"))
    }

    #[test]
    fn turkish_header() {
        assert_eq!(sql("subject:ÇIĞŞÖÜ").binds, [Text("%çiğşöü%".into())])
    }

    #[test]
    fn symbol_fallback() {
        let c = sql("📬");
        assert_eq!(c.binds.len(), 7);
        assert!(!c.predicate.contains("MATCH"))
    }

    #[test]
    fn folder_phrase() {
        assert_eq!(sql(r#"in:"İş Gelen""#).binds, [Text("İş Gelen".into())])
    }

    #[test]
    fn label_membership() {
        let c = sql("label:Önemli");
        assert!(c.predicate.contains("json_each"));
        assert_eq!(c.binds, [Text("Önemli".into())])
    }

    #[test]
    fn flags() {
        assert_eq!(sql("IS:STARRED"), sql("is:flagged"));
        assert_ne!(sql("is:unread"), sql("is:starred"))
    }

    #[test]
    fn mime_filters() {
        assert_eq!(
            ast("has:attachment HAS:ics has:PGP has:link"),
            And(vec![Attachment, Ics, Pgp, Link])
        )
    }

    #[test]
    fn unknown_field() {
        assert_eq!(ast("https://example.org"), text("https://example.org"))
    }

    #[test]
    fn unfinished_field() {
        assert_eq!(ast("from:"), text("from:"))
    }

    #[test]
    fn unknown_flag() {
        assert_eq!(ast("has:other"), text("has:other"))
    }

    #[test]
    fn empty() {
        assert_eq!(parse(" \n"), Err(Error::Empty));
        assert!(parse("\"\"").is_err())
    }

    #[test]
    fn empty_field_value() {
        for input in ["from:\"\"", "subject:\"  \"", "to:\u{307}", "\u{307}"] {
            assert_eq!(parse(input), Err(Error::MissingOperand));
        }
    }

    #[test]
    fn unterminated() {
        assert_eq!(parse("a OR \"b"), Err(Error::UnclosedQuote))
    }

    #[test]
    fn missing_operand() {
        for s in ["a AND", "OR b", "a OR AND b", "-", "()", "a OR -"] {
            assert_eq!(parse(s), Err(Error::MissingOperand), "{s}")
        }
    }

    #[test]
    fn bad_groups() {
        for s in ["a)", "(a", "(a))"] {
            assert_eq!(parse(s), Err(Error::UnbalancedGroup))
        }
    }

    #[test]
    fn nul() {
        assert_eq!(parse("from:x\0y"), Err(Error::Nul))
    }

    #[test]
    fn byte_cap() {
        assert!(parse(&"ü".repeat(MAX_BYTES / 2)).is_ok());
        assert_eq!(parse(&"ü".repeat(MAX_BYTES / 2 + 1)), Err(Error::TooLong))
    }

    #[test]
    fn token_cap() {
        assert!(parse(&"x ".repeat(MAX_TOKENS)).is_ok());
        assert_eq!(
            parse(&"x ".repeat(MAX_TOKENS + 1)),
            Err(Error::TooManyTokens)
        )
    }

    #[test]
    fn group_cap() {
        assert_eq!(parse(&"(".repeat(MAX_DEPTH + 1)), Err(Error::TooDeep))
    }

    #[test]
    fn unary_cap() {
        assert!(parse(&format!("{}x", "-".repeat(MAX_DEPTH - 1))).is_ok());
        assert_eq!(
            parse(&format!("{}x", "-".repeat(MAX_DEPTH))),
            Err(Error::TooDeep)
        )
    }

    #[test]
    fn boolean_depth() {
        assert_eq!(
            parse(&format!("{}x y OR z", "-".repeat(MAX_DEPTH - 2))),
            Err(Error::TooDeep)
        )
    }

    #[test]
    fn size_units() {
        for (s, n) in [
            ("0", 0),
            ("1B", 1),
            ("1k", 1024),
            ("2KB", 2048),
            ("3MiB", 3 << 20),
            ("4g", 4 << 30),
            ("1tb", 1 << 40),
        ] {
            assert_eq!(size(s), Ok(n))
        }
    }

    #[test]
    fn size_range() {
        assert_eq!(
            sql("larger:10 smaller:2M").binds,
            [Integer(10), Integer(2097152)]
        )
    }

    #[test]
    fn size_overflow() {
        for s in ["9223372036854775808", "9007199254740992K"] {
            assert_eq!(size(s), Err(Error::InvalidSize))
        }
    }

    #[test]
    fn bad_size() {
        for s in ["-1", "+3", "1.5M", "1XX", "k", "１２"] {
            assert_eq!(size(s), Err(Error::InvalidSize))
        }
    }

    #[test]
    fn epoch() {
        assert_eq!(
            ast("before:1970-01-01 after:1969-12-31"),
            And(vec![Before(0), After(-86400000)])
        )
    }

    #[test]
    fn leap_day() {
        assert_eq!(midnight("2000-02-29"), Ok(951782400000));
        assert!(midnight("1900-02-29").is_err())
    }

    #[test]
    fn invalid_dates() {
        for s in [
            "2023-02-29",
            "2024-04-31",
            "2024-00-01",
            "0000-01-01",
            "2024-13-01",
            "2024-1-1",
            "2024-01-00",
            "2024-ş-10",
        ] {
            assert_eq!(midnight(s), Err(Error::InvalidDate))
        }
    }

    #[test]
    fn date_bounds() {
        let c = sql("after:2024-01-01 before:2024-01-02");
        assert!(c.predicate.contains(">= ?"));
        assert!(c.predicate.contains(" < ?"));
        assert_eq!(c.binds, [Integer(1704067200000), Integer(1704153600000)])
    }

    #[test]
    fn injection_headers() {
        for field in ["from", "to", "subject", "label", "in"] {
            let c = sql(&format!(r#"{field}:"x' OR 1=1; DROP TABLE secrets; --""#));
            assert_eq!(c.predicate, sql(&format!("{field}:safe")).predicate);
            assert_eq!(c.predicate.matches('?').count(), c.binds.len());
        }
    }

    #[test]
    fn like_metacharacters() {
        assert_eq!(sql("to:10%_!").binds, [Text("%10!%!_!!%".into())])
    }

    #[test]
    fn fts_syntax_literal() {
        let c = sql(r#""a\" OR subject:*""#);
        assert_eq!(c.binds, [Text("\"a\"\" or subject:*\"".into())]);
        assert!(!c.predicate.contains("subject"))
    }

    #[test]
    fn numeric_injection() {
        assert_eq!(parse(r#"larger:"0 OR 1=1""#), Err(Error::InvalidSize));
        assert_eq!(parse("before:2020-01-01;--"), Err(Error::InvalidDate))
    }

    #[test]
    fn bind_order() {
        let c = sql("a OR (-from:b larger:3 label:c)");
        assert_eq!(
            c.binds,
            [
                Text("\"a\"".into()),
                Text("%b%".into()),
                Text("%b%".into()),
                Integer(3),
                Text("c".into())
            ]
        );
        assert_eq!(c.predicate.matches('?').count(), 5)
    }

    #[test]
    fn negated_match() {
        assert!(sql("-a").predicate.starts_with("NOT (id IN (SELECT rowid"))
    }

    #[test]
    fn completion_order() {
        assert_eq!(
            suggest("foo (HAS:"),
            ["has:attachment", "has:ics", "has:link", "has:pgp"]
        )
    }

    #[test]
    fn negative_completion() {
        assert_eq!(suggest("Çınar OR -IS:S"), ["-is:starred"])
    }

    #[test]
    fn quoted_completion() {
        assert!(suggest("subject:\"test fr").is_empty());
        assert_eq!(suggest("\"İstanbul\" fr"), ["from:"])
    }

    #[test]
    fn deterministic() {
        let q = "(İş OR has:link) -in:trash";
        assert_eq!(sql(q), sql(q));
        assert_eq!(suggest(""), suggest(""))
    }
}
