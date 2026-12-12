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

pub(crate) fn literal_search_pattern(value: &str) -> String {
    let escaped = value
        .replace('!', "!!")
        .replace('%', "!%")
        .replace('_', "!_");
    format!("%{escaped}%")
}

pub(crate) fn push_keyword_expression(
    qb: &mut QueryBuilder<'_, Sqlite>,
    expression: crate::search_expression::SearchExpression,
) {
    use crate::search_expression::{Field, SearchExpression::*};
    match expression {
        Term(Field::IndexedText, text) => {
            let phrase = format!("\"{}\"", text.replace('"', "\"\""));
            qb.push("local_mail_cache.id IN (SELECT rowid FROM local_mail_fts WHERE local_mail_fts MATCH ")
                .push_bind(phrase)
                .push(")");
        }
        Term(field, text) => {
            let columns: &[&str] = match field {
                Field::From => &["sender_address", "sender_name"],
                Field::To => &["recipient_to"],
                Field::Cc => &["cc_value"],
                Field::Subject => &["subject"],
                Field::Text | Field::IndexedText => &[
                    "plain_body",
                    "html_body",
                    "subject",
                    "sender_address",
                    "sender_name",
                    "recipient_to",
                    "cc_value",
                ],
            };
            qb.push("(");
            let mut terms = qb.separated(" OR ");
            for column in columns {
                terms
                    .push(format!("LOWER(COALESCE({column}, '')) LIKE LOWER("))
                    .push_bind_unseparated(literal_search_pattern(&text))
                    .push_unseparated(") ESCAPE '!'");
            }
            qb.push(")");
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

    if let Some(value) = req.from.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
        let pattern = literal_search_pattern(value);
        qb.push(" AND (LOWER(COALESCE(sender_address, '')) LIKE LOWER(")
            .push_bind(pattern.clone())
            .push(") ESCAPE '!' OR LOWER(COALESCE(sender_name, '')) LIKE LOWER(")
            .push_bind(pattern)
            .push(") ESCAPE '!')");
    }

    if let Some(value) = req.to.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
        let pattern = literal_search_pattern(value);
        qb.push(" AND LOWER(COALESCE(recipient_to, '')) LIKE LOWER(")
            .push_bind(pattern)
            .push(") ESCAPE '!'");
    }

    if let Some(value) = req.cc.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
        let pattern = literal_search_pattern(value);
        qb.push(" AND LOWER(COALESCE(cc_value, '')) LIKE LOWER(")
            .push_bind(pattern)
            .push(") ESCAPE '!'");
    }

    if let Some(value) = req
        .subject
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        let pattern = literal_search_pattern(value);
        qb.push(" AND LOWER(COALESCE(subject, '')) LIKE LOWER(")
            .push_bind(pattern)
            .push(") ESCAPE '!'");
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
        qb.push(
            " AND (LOWER(COALESCE(content_type, '')) LIKE 'multipart/mixed%'\
             OR LOWER(COALESCE(content_type, '')) LIKE 'multipart/related%'\
             OR LOWER(COALESCE(content_type, '')) LIKE 'multipart/report%')",
        );
    }
}
