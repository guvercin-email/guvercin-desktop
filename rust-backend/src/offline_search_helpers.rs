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
            qb.push("folder = ").push_bind(text).push(" COLLATE NOCASE");
        }
        Term(field, text) => {
            let columns: &[&str] = match field {
                Field::From => &["sender_address", "sender_name"],
                Field::To => &["recipient_to"],
                Field::Cc => &["cc_value"],
                Field::Subject => &["subject"],
                // Flag, date and folder operators are handled above.
                _ => &[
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
        qb.push(" AND ").push(HAS_ATTACHMENT_SQL);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
