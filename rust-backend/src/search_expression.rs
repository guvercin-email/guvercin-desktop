#[derive(Debug, PartialEq)]
pub(crate) enum SearchExpression {
    Term(Field, String),
    And(Box<Self>, Box<Self>),
    Or(Box<Self>, Box<Self>),
    Not(Box<Self>),
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Field {
    Text,
    IndexedText,
    From,
    To,
    Cc,
    Subject,
    /// `has:attachment`
    HasAttachment,
    /// `is:unread`
    Unread,
    /// `is:read`
    Read,
    /// `before:YYYY-MM-DD`, excluding that day.
    Before,
    /// `after:YYYY-MM-DD`, including that day.
    After,
    /// `in:<folder>`
    In,
}

#[derive(Debug, PartialEq)]
enum Token {
    Term(Field, String),
    InvalidOperator(String),
    And,
    Or,
    Not,
}

fn is_date(value: &str) -> bool {
    value.len() == 10 && chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d").is_ok()
}

fn tokens(input: &str) -> Option<Vec<Token>> {
    let mut chars = input.chars().peekable();
    let mut tokens = Vec::new();
    while chars.peek().is_some() {
        let mut word = String::new();
        let mut quoted = false;
        let mut has_quotes = false;
        let mut field_separator = None;
        while let Some(c) = chars.next() {
            match c {
                '"' => {
                    quoted = !quoted;
                    has_quotes = true;
                }
                '\\' if quoted => {
                    if matches!(chars.peek(), Some('"' | '\\')) {
                        word.push(chars.next()?);
                    } else {
                        word.push('\\');
                    }
                }
                ':' if !has_quotes && field_separator.is_none() => {
                    field_separator = Some(word.len());
                    word.push(c);
                }
                c if c.is_whitespace() && !quoted => break,
                c => word.push(c),
            }
        }
        if quoted {
            return None;
        }
        if word.is_empty() {
            continue;
        }
        let field = field_separator.and_then(|separator| {
            let name = word[..separator].to_ascii_lowercase();
            let value = &word[separator + 1..];
            let field = match name.as_str() {
                "text" => Field::IndexedText,
                "from" => Field::From,
                "to" => Field::To,
                "cc" => Field::Cc,
                "subject" => Field::Subject,
                "in" => Field::In,
                // An unrecognised value stays an ordinary text term.
                "has" if value.eq_ignore_ascii_case("attachment") => Field::HasAttachment,
                "is" if value.eq_ignore_ascii_case("unread") => Field::Unread,
                "is" if value.eq_ignore_ascii_case("read") => Field::Read,
                "before" if is_date(value) => Field::Before,
                "after" if is_date(value) => Field::After,
                // An empty value is still an incomplete operator.
                "has" | "is" | "before" | "after" if value.is_empty() => Field::Text,
                _ => return None,
            };
            Some((field, value.to_owned()))
        });
        let token = match (has_quotes, field, word.as_str()) {
            (_, Some((_, value)), _) if value.is_empty() => return None,
            (_, Some((field, value)), _) => Token::Term(field, value),
            (false, None, "AND") => Token::And,
            (false, None, "OR") => Token::Or,
            (false, None, "NOT") => Token::Not,
            (_, None, _)
                if field_separator.is_some_and(|pos| {
                    ["has", "is", "before", "after"]
                        .iter()
                        .any(|name| word[..pos].eq_ignore_ascii_case(name))
                }) =>
            {
                Token::InvalidOperator(word)
            }
            _ => Token::Term(Field::Text, word),
        };
        tokens.push(token);
        if tokens.len() > 64 {
            return None;
        }
    }
    Some(tokens)
}

fn term(tokens: &mut std::iter::Peekable<std::vec::IntoIter<Token>>) -> Option<SearchExpression> {
    match tokens.next()? {
        Token::Term(field, text) => Some(SearchExpression::Term(field, text)),
        Token::InvalidOperator(text) => Some(SearchExpression::Term(Field::Text, text)),
        Token::Not => Some(SearchExpression::Not(Box::new(term(tokens)?))),
        _ => None,
    }
}

fn conjunction(
    tokens: &mut std::iter::Peekable<std::vec::IntoIter<Token>>,
) -> Option<SearchExpression> {
    let mut expression = term(tokens)?;
    while matches!(
        tokens.peek(),
        Some(Token::And | Token::Term(..) | Token::InvalidOperator(_) | Token::Not)
    ) {
        if tokens.peek() == Some(&Token::And) {
            tokens.next();
        }
        expression = SearchExpression::And(Box::new(expression), Box::new(term(tokens)?));
    }
    Some(expression)
}

fn parse(input: &str) -> Option<SearchExpression> {
    let tokens = tokens(input)?;
    if !input.contains('"')
        && tokens.iter().all(|token| {
            matches!(
                token,
                Token::Term(Field::Text, _) | Token::InvalidOperator(_)
            )
        })
    {
        return None;
    }
    let mut tokens = tokens.into_iter().peekable();
    let mut expression = conjunction(&mut tokens)?;
    while tokens.peek() == Some(&Token::Or) {
        tokens.next();
        expression =
            SearchExpression::Or(Box::new(expression), Box::new(conjunction(&mut tokens)?));
    }
    tokens.next().is_none().then_some(expression)
}

/// Like `keywords`, but returns `None` for input that search would quietly
/// treat as literal text: empty or malformed queries and mistyped operators.
pub(crate) fn strict(input: &str) -> Option<SearchExpression> {
    let tokens = tokens(input)?;
    if tokens.is_empty()
        || tokens.iter().any(|token| match token {
            Token::InvalidOperator(_) => true,
            Token::Term(_, value) => crate::offline_search_helpers::fold_for_search(value)
                .trim()
                .is_empty(),
            _ => false,
        })
    {
        return None;
    }
    let plain_phrase = !input.contains('"')
        && tokens
            .iter()
            .all(|token| matches!(token, Token::Term(Field::Text, _)));
    if plain_phrase {
        Some(SearchExpression::Term(Field::Text, input.trim().to_owned()))
    } else {
        parse(input)
    }
}

pub(crate) fn keywords(input: &str) -> SearchExpression {
    parse(input).unwrap_or_else(|| SearchExpression::Term(Field::Text, input.to_owned()))
}

#[cfg(test)]
mod tests {
    use super::{keywords, Field, SearchExpression::*};

    #[test]
    fn quoted_operator_names_and_backslashes_remain_literal() {
        assert_eq!(
            keywords(r#""from:alice""#),
            Term(Field::Text, "from:alice".into())
        );
        assert_eq!(
            super::strict(r#""is:archived""#),
            Some(Term(Field::Text, "is:archived".into()))
        );
        assert_eq!(
            keywords(r#"subject:"C:\work\%_""#),
            Term(Field::Subject, r"C:\work\%_".into())
        );
        assert!(super::strict("is:archived").is_none());
    }

    #[test]
    fn strict_rules_reject_terms_that_fold_to_empty() {
        for invalid in ["subject:\" \"", "NOT from:\"\u{307}\"", "\u{307}"] {
            assert!(super::strict(invalid).is_none(), "{invalid:?}");
        }
    }

    #[test]
    fn parses_fields_quotes_and_boolean_precedence() {
        assert_eq!(
            keywords("from:alice OR subject:\"release plan\" AND NOT to:bob"),
            Or(
                Box::new(Term(Field::From, "alice".into())),
                Box::new(And(
                    Box::new(Term(Field::Subject, "release plan".into())),
                    Box::new(Not(Box::new(Term(Field::To, "bob".into())))),
                ))
            ),
        );
        assert_eq!(
            keywords("release plan"),
            Term(Field::Text, "release plan".into())
        );
    }

    #[test]
    fn parses_flag_date_and_folder_operators() {
        for (input, field, value) in [
            ("has:attachment", Field::HasAttachment, "attachment"),
            ("IS:Unread", Field::Unread, "Unread"),
            ("is:read", Field::Read, "read"),
            ("before:2026-03-01", Field::Before, "2026-03-01"),
            ("after:2026-02-28", Field::After, "2026-02-28"),
            ("in:Archive", Field::In, "Archive"),
            ("in:\"Sent Items\"", Field::In, "Sent Items"),
        ] {
            assert_eq!(keywords(input), Term(field, value.into()), "{input}");
        }
    }

    #[test]
    fn combines_operators_with_text_and_negation() {
        assert_eq!(
            keywords("report NOT is:read"),
            And(
                Box::new(Term(Field::Text, "report".into())),
                Box::new(Not(Box::new(Term(Field::Read, "read".into())))),
            ),
        );
    }

    #[test]
    fn unrecognised_operator_values_remain_text() {
        for input in [
            "has:cheese",
            "is:starred",
            "before:tomorrow",
            "after:2026-02-30",
            "is:",
        ] {
            assert_eq!(keywords(input), Term(Field::Text, input.into()), "{input}");
        }
    }
}
