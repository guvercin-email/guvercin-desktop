//! Inbox rules: stored per account, evaluated against mail metadata.
//!
//! This module decides which actions apply to a message; it does not carry
//! them out.

use crate::offline_search_helpers::fold_for_search;
use std::sync::Arc;

use axum::{
    extract::{Path, State},
    routing::{get, post, put},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{Row, SqlitePool};

use crate::{
    db,
    error::AppError,
    mail_models::mailbox_identity,
    mail_routes::MailAppState,
    offline_routes::{decode_header_value, VISIBLE_CACHED_MAIL},
    search_expression::{strict, Field, SearchExpression},
};

const MAX_NAME_CHARS: usize = 100;
const MAX_EXPRESSION_BYTES: usize = 2048;
const MAX_ACTIONS: usize = 16;
const DEFAULT_PREVIEW_LIMIT: u32 = 100;
const MAX_PREVIEW_LIMIT: u32 = 500;
/// Rules are renumbered 0..n by the editor. The bound keeps the append
/// expression `MAX(position) + 1` far from SQLite's integer overflow, which
/// would silently store a REAL that no rule listing can decode.
const MAX_POSITION: i64 = 1_000_000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RuleAction {
    MoveToFolder { folder: String },
    AddLabel { label: String },
    MarkRead,
    Star,
    Delete,
}

#[derive(Clone, Debug, Serialize)]
pub struct MailRule {
    pub id: i64,
    pub name: String,
    pub enabled: bool,
    pub position: i64,
    pub expression: String,
    pub actions: Vec<RuleAction>,
    pub stop_processing: bool,
    pub created_at: String,
}

/// Body of a create or replace request.
#[derive(Debug, Clone, Deserialize)]
pub struct RuleInput {
    name: String,
    #[serde(default = "enabled_by_default")]
    enabled: bool,
    /// Omitted: append on create, keep on replace.
    position: Option<i64>,
    expression: String,
    actions: Vec<RuleAction>,
    #[serde(default)]
    stop_processing: bool,
}

fn enabled_by_default() -> bool {
    true
}

/// What the engine knows about one message.
#[derive(Debug, Default)]
pub struct MailFacts {
    pub folder: String,
    pub sender_name: String,
    pub sender_address: String,
    pub to: String,
    pub cc: String,
    pub subject: String,
    /// `None` when the body has not been downloaded.
    pub body: Option<String>,
    pub seen: bool,
    pub date_ms: Option<i64>,
    pub content_type: String,
}

#[derive(Debug, Default, PartialEq, Serialize)]
pub struct Outcome {
    pub rule_ids: Vec<i64>,
    pub actions: Vec<RuleAction>,
}

/// Three-valued match: `None` means the message lacks the data to decide, so
/// that `NOT` cannot turn missing data into a match.
fn matches(expression: &SearchExpression, mail: &MailFacts) -> Option<bool> {
    use SearchExpression::*;
    match expression {
        Term(field, text) => term_matches(*field, text, mail),
        Not(inner) => matches(inner, mail).map(|value| !value),
        And(left, right) => match (matches(left, mail), matches(right, mail)) {
            (Some(false), _) | (_, Some(false)) => Some(false),
            (Some(true), Some(true)) => Some(true),
            _ => None,
        },
        Or(left, right) => match (matches(left, mail), matches(right, mail)) {
            (Some(true), _) | (_, Some(true)) => Some(true),
            (Some(false), Some(false)) => Some(false),
            _ => None,
        },
    }
}

fn term_matches(field: Field, text: &str, mail: &MailFacts) -> Option<bool> {
    let needle = fold_for_search(text);
    let contains = |value: &str| fold_for_search(value).contains(&needle);
    let sender = || contains(&mail.sender_address) || contains(&mail.sender_name);
    Some(match field {
        Field::From => sender(),
        Field::To => contains(&mail.to),
        Field::Cc => contains(&mail.cc),
        Field::Subject => contains(&mail.subject),
        Field::Text | Field::IndexedText => {
            if sender() || contains(&mail.to) || contains(&mail.cc) || contains(&mail.subject) {
                true
            } else {
                contains(mail.body.as_deref()?)
            }
        }
        Field::HasAttachment => {
            let content_type = mail.content_type.trim().to_ascii_lowercase();
            ["multipart/mixed", "multipart/related", "multipart/report"]
                .iter()
                .any(|prefix| content_type.starts_with(prefix))
        }
        Field::Unread => !mail.seen,
        Field::Read => mail.seen,
        Field::Before | Field::After => {
            let start = chrono::NaiveDate::parse_from_str(text, "%Y-%m-%d")
                .ok()?
                .and_hms_opt(0, 0, 0)?
                .and_utc()
                .timestamp_millis();
            (mail.date_ms? < start) == (field == Field::Before)
        }
        Field::In => {
            fold_for_search(mailbox_identity(&mail.folder))
                == fold_for_search(mailbox_identity(text))
        }
    })
}

/// Runs enabled rules in `position` order (ties by id). Actions accumulate
/// until a matching rule has `stop_processing`. A message can only end up in
/// one place, so the first move or delete wins over later ones.
pub fn evaluate(rules: &[MailRule], mail: &MailFacts) -> Outcome {
    let mut ordered: Vec<_> = rules.iter().filter(|rule| rule.enabled).collect();
    ordered.sort_by_key(|rule| (rule.position, rule.id));

    let mut outcome = Outcome::default();
    let mut relocated = false;
    for rule in ordered {
        let Some(expression) = strict(&rule.expression) else {
            continue;
        };
        if matches(&expression, mail) != Some(true) {
            continue;
        }
        outcome.rule_ids.push(rule.id);
        for action in &rule.actions {
            let relocates = matches!(action, RuleAction::MoveToFolder { .. } | RuleAction::Delete);
            if (relocates && relocated) || outcome.actions.contains(action) {
                continue;
            }
            relocated |= relocates;
            outcome.actions.push(action.clone());
        }
        if rule.stop_processing {
            break;
        }
    }
    outcome
}

fn validate(input: &RuleInput) -> Result<(), AppError> {
    let invalid = |message: &str| Err(AppError::BadRequest(message.to_owned()));
    let name = input.name.trim();
    if name.is_empty() || name.chars().count() > MAX_NAME_CHARS {
        return invalid("Name must be between 1 and 100 characters.");
    }
    if input.expression.len() > MAX_EXPRESSION_BYTES || strict(&input.expression).is_none() {
        return invalid("Invalid rule expression.");
    }
    if input
        .position
        .is_some_and(|position| !(0..=MAX_POSITION).contains(&position))
    {
        return invalid("Rule position is out of range.");
    }
    if input.actions.is_empty() || input.actions.len() > MAX_ACTIONS {
        return invalid("A rule needs between 1 and 16 actions.");
    }
    let bad_target = input.actions.iter().any(|action| match action {
        RuleAction::MoveToFolder { folder: value } | RuleAction::AddLabel { label: value } => {
            value.trim().is_empty() || value.chars().any(char::is_control)
        }
        _ => false,
    });
    if bad_target {
        return invalid("Invalid folder or label.");
    }
    Ok(())
}

const COLUMNS: &str = "id, name, enabled, position, expression, actions_json, stop_processing, \
     CAST(created_at AS TEXT) AS created_at";

fn rule_from_row(row: &sqlx::sqlite::SqliteRow) -> Result<MailRule, AppError> {
    let actions = serde_json::from_str(&row.try_get::<String, _>("actions_json")?)
        .map_err(|_| AppError::BadRequest("Stored rule is corrupted.".into()))?;
    Ok(MailRule {
        id: row.try_get("id")?,
        name: row.try_get("name")?,
        enabled: row.try_get("enabled")?,
        position: row.try_get("position")?,
        expression: row.try_get("expression")?,
        actions,
        stop_processing: row.try_get("stop_processing")?,
        created_at: row.try_get("created_at")?,
    })
}

pub async fn load_rules(pool: &SqlitePool) -> Result<Vec<MailRule>, AppError> {
    sqlx::query(&format!(
        "SELECT {COLUMNS} FROM mail_rules ORDER BY position, id"
    ))
    .fetch_all(pool)
    .await?
    .iter()
    .map(rule_from_row)
    .collect()
}

fn actions_json(actions: &[RuleAction]) -> Result<String, AppError> {
    serde_json::to_string(actions).map_err(|error| AppError::BadRequest(error.to_string()))
}

async fn insert_rule(pool: &SqlitePool, input: RuleInput) -> Result<MailRule, AppError> {
    validate(&input)?;
    let row = sqlx::query(&format!(
        "INSERT INTO mail_rules
             (name, enabled, position, expression, actions_json, stop_processing)
         VALUES (?, ?, COALESCE(?, (SELECT MIN(COALESCE(MAX(position), -1), ?) + 1
                                    FROM mail_rules)),
                 ?, ?, ?)
         RETURNING {COLUMNS}"
    ))
    .bind(input.name.trim())
    .bind(input.enabled)
    .bind(input.position)
    .bind(MAX_POSITION - 1)
    .bind(&input.expression)
    .bind(actions_json(&input.actions)?)
    .bind(input.stop_processing)
    .fetch_one(pool)
    .await?;
    rule_from_row(&row)
}

async fn replace_rule(pool: &SqlitePool, id: i64, input: RuleInput) -> Result<MailRule, AppError> {
    validate(&input)?;
    let row = sqlx::query(&format!(
        "UPDATE mail_rules
         SET name = ?, enabled = ?, position = COALESCE(?, position), expression = ?,
             actions_json = ?, stop_processing = ?
         WHERE id = ?
         RETURNING {COLUMNS}"
    ))
    .bind(input.name.trim())
    .bind(input.enabled)
    .bind(input.position)
    .bind(&input.expression)
    .bind(actions_json(&input.actions)?)
    .bind(input.stop_processing)
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| AppError::BadRequest("Rule not found.".into()))?;
    rule_from_row(&row)
}

async fn delete_rule(pool: &SqlitePool, id: i64) -> Result<(), AppError> {
    let result = sqlx::query("DELETE FROM mail_rules WHERE id = ?")
        .bind(id)
        .execute(pool)
        .await?;
    if result.rows_affected() == 0 {
        return Err(AppError::BadRequest("Rule not found.".into()));
    }
    Ok(())
}

/// Columns of `local_mail_cache` that [`facts_from_row`] reads.
pub(crate) const FACT_COLUMNS: &str = "uid, uid_validity, folder, sender_name, sender_address, \
     recipient_to, cc_value, subject, plain_body, html_body, seen, date_ms, content_type";

/// Builds the facts of one cached message selected with [`FACT_COLUMNS`].
pub(crate) fn facts_from_row(row: &sqlx::sqlite::SqliteRow) -> Result<MailFacts, sqlx::Error> {
    let text = |column| -> Result<String, sqlx::Error> {
        Ok(row
            .try_get::<Option<String>, _>(column)?
            .unwrap_or_default())
    };
    let body = [text("plain_body")?, text("html_body")?].join("\n");
    Ok(MailFacts {
        folder: text("folder")?,
        sender_name: decode_header_value(&text("sender_name")?),
        sender_address: text("sender_address")?,
        to: decode_header_value(&text("recipient_to")?),
        cc: decode_header_value(&text("cc_value")?),
        subject: decode_header_value(&text("subject")?),
        body: (!body.trim().is_empty()).then_some(body),
        seen: row.try_get::<Option<bool>, _>("seen")?.unwrap_or(false),
        date_ms: row
            .try_get::<Option<i64>, _>("date_ms")?
            .filter(|&value| value != 0),
        content_type: text("content_type")?,
    })
}

#[derive(Debug, Default, Deserialize)]
pub struct PreviewRequest {
    /// An unsaved rule to try on its own; otherwise the saved rules run.
    rule: Option<RuleInput>,
    mailbox: Option<String>,
    limit: Option<u32>,
}

#[derive(Debug, Serialize)]
pub struct PreviewMatch {
    uid: String,
    uid_validity: Option<u32>,
    folder: String,
    sender_address: String,
    subject: String,
    #[serde(flatten)]
    outcome: Outcome,
}

#[derive(Debug, Serialize)]
pub struct PreviewResponse {
    scanned: usize,
    matches: Vec<PreviewMatch>,
}

/// Dry run over the newest cached messages of one mailbox. Changes nothing.
async fn preview_rules(
    pool: &SqlitePool,
    request: PreviewRequest,
) -> Result<PreviewResponse, AppError> {
    let rules = match request.rule {
        Some(input) => {
            validate(&input)?;
            vec![MailRule {
                id: 0,
                name: input.name,
                enabled: true,
                position: 0,
                expression: input.expression,
                actions: input.actions,
                stop_processing: input.stop_processing,
                created_at: String::new(),
            }]
        }
        None => load_rules(pool).await?,
    };
    let mailbox = request.mailbox.as_deref().unwrap_or("INBOX");
    let limit = request
        .limit
        .unwrap_or(DEFAULT_PREVIEW_LIMIT)
        .min(MAX_PREVIEW_LIMIT);

    let rows = sqlx::query(&format!(
        "SELECT {FACT_COLUMNS}
         FROM local_mail_cache
         WHERE folder = ? AND {VISIBLE_CACHED_MAIL}
         ORDER BY date_ms DESC, CAST(uid AS INTEGER) DESC
         LIMIT ?"
    ))
    .bind(mailbox_identity(mailbox))
    .bind(limit)
    .fetch_all(pool)
    .await?;

    let mut matches = Vec::new();
    for row in &rows {
        let mail = facts_from_row(row)?;
        let outcome = evaluate(&rules, &mail);
        if !outcome.rule_ids.is_empty() {
            matches.push(PreviewMatch {
                uid: row.try_get::<Option<String>, _>("uid")?.unwrap_or_default(),
                uid_validity: row.try_get("uid_validity")?,
                folder: mail.folder,
                sender_address: mail.sender_address,
                subject: mail.subject,
                outcome,
            });
        }
    }
    Ok(PreviewResponse {
        scanned: rows.len(),
        matches,
    })
}

async fn list(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<Vec<MailRule>>, AppError> {
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    Ok(Json(load_rules(&pool).await?))
}

async fn create(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(input): Json<RuleInput>,
) -> Result<Json<MailRule>, AppError> {
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    Ok(Json(insert_rule(&pool, input).await?))
}

async fn replace(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, rule_id)): Path<(i64, i64)>,
    Json(input): Json<RuleInput>,
) -> Result<Json<MailRule>, AppError> {
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    Ok(Json(replace_rule(&pool, rule_id, input).await?))
}

async fn remove(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, rule_id)): Path<(i64, i64)>,
) -> Result<Json<Value>, AppError> {
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    delete_rule(&pool, rule_id).await?;
    Ok(Json(json!({ "status": "ok" })))
}

async fn preview(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(request): Json<PreviewRequest>,
) -> Result<Json<PreviewResponse>, AppError> {
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    Ok(Json(preview_rules(&pool, request).await?))
}

pub(crate) fn routes() -> Router<Arc<MailAppState>> {
    Router::new()
        .route("/api/rules/{account_id}", get(list).post(create))
        .route("/api/rules/{account_id}/preview", post(preview))
        .route(
            "/api/offline/{account_id}/rules/apply",
            post(crate::offline_routes::apply_rule_to_mailbox),
        )
        .route(
            "/api/offline/{account_id}/rules/activity",
            get(crate::offline_routes::get_rule_activity),
        )
        .route(
            "/api/rules/{account_id}/{rule_id}",
            put(replace).delete(remove),
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    use RuleAction::*;

    #[test]
    fn terms_and_folders_fold_turkish_case() {
        let mut facts = mail();
        facts.subject = "IŞIK raporu".into();
        facts.folder = "İşler".into();
        assert_eq!(term_matches(Field::Subject, "ışık", &facts), Some(true));
        assert_eq!(term_matches(Field::In, "işler", &facts), Some(true));
    }

    fn mail() -> MailFacts {
        MailFacts {
            folder: "INBOX".into(),
            sender_name: "Ayşe Yılmaz".into(),
            sender_address: "ayse@example.com".into(),
            to: "me@example.com".into(),
            cc: "team@example.com".into(),
            subject: "Weekly Report".into(),
            body: Some("Numbers attached".into()),
            seen: false,
            date_ms: Some(1_772_280_000_000), // 2026-02-28T12:00Z
            content_type: "multipart/mixed; boundary=x".into(),
        }
    }

    fn rule(id: i64, position: i64, expression: &str, actions: Vec<RuleAction>) -> MailRule {
        MailRule {
            id,
            name: format!("rule {id}"),
            enabled: true,
            position,
            expression: expression.into(),
            actions,
            stop_processing: false,
            created_at: String::new(),
        }
    }

    fn folder(name: &str) -> RuleAction {
        MoveToFolder {
            folder: name.into(),
        }
    }

    #[test]
    fn matches_every_kind_of_term() {
        for (expression, expected) in [
            ("from:AYSE@", true),
            ("from:yılmaz", true),
            ("to:me@", true),
            ("cc:team", true),
            ("subject:\"weekly report\"", true),
            ("weekly report", true),
            ("numbers", true),
            ("text:attached", true),
            ("has:attachment", true),
            ("is:unread", true),
            ("is:read", false),
            ("before:2026-03-01", true),
            ("after:2026-02-28", true),
            ("after:2026-03-01", false),
            ("in:inbox", true),
            ("in:Archive", false),
            ("from:ayse subject:invoice", false),
            ("from:bob OR subject:report", true),
            ("NOT from:bob", true),
        ] {
            let outcome = evaluate(&[rule(1, 0, expression, vec![Star])], &mail());
            assert_eq!(!outcome.rule_ids.is_empty(), expected, "{expression}");
        }
    }

    #[test]
    fn missing_data_never_matches_even_when_negated() {
        let unknown = MailFacts {
            body: None,
            date_ms: None,
            ..mail()
        };
        for expression in [
            "unsubscribe",
            "NOT unsubscribe",
            "before:2026-03-01",
            "NOT after:2026-03-01",
        ] {
            let outcome = evaluate(&[rule(1, 0, expression, vec![Delete])], &unknown);
            assert_eq!(outcome, Outcome::default(), "{expression}");
        }
        // A decided branch still settles the expression.
        let outcome = evaluate(
            &[rule(1, 0, "from:ayse OR unsubscribe", vec![Star])],
            &unknown,
        );
        assert_eq!(outcome.rule_ids, [1]);
    }

    #[test]
    fn applies_rules_by_position_then_id_and_skips_disabled_ones() {
        let mut disabled = rule(4, 0, "from:ayse", vec![Delete]);
        disabled.enabled = false;
        let rules = [
            rule(3, 2, "from:ayse", vec![folder("Later"), MarkRead]),
            rule(2, 1, "from:ayse", vec![folder("Second"), Star]),
            rule(1, 1, "from:ayse", vec![folder("First"), Star]),
            disabled,
        ];
        let outcome = evaluate(&rules, &mail());
        assert_eq!(outcome.rule_ids, [1, 2, 3]);
        assert_eq!(outcome.actions, [folder("First"), Star, MarkRead]);
    }

    #[test]
    fn stop_processing_only_applies_when_the_rule_matches() {
        let mut unmatched = rule(1, 0, "from:bob", vec![Delete]);
        unmatched.stop_processing = true;
        let mut stops = rule(2, 1, "from:ayse", vec![Star]);
        stops.stop_processing = true;
        let rules = [unmatched, stops, rule(3, 2, "from:ayse", vec![MarkRead])];
        let outcome = evaluate(&rules, &mail());
        assert_eq!(outcome.rule_ids, [2]);
        assert_eq!(outcome.actions, [Star]);
    }

    async fn pool() -> SqlitePool {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        db::init_user_db(&pool).await.unwrap();
        pool
    }

    fn input(name: &str, expression: &str, actions: Vec<RuleAction>) -> RuleInput {
        RuleInput {
            name: name.into(),
            enabled: true,
            position: None,
            expression: expression.into(),
            actions,
            stop_processing: false,
        }
    }

    #[tokio::test]
    async fn creates_replaces_orders_and_deletes_rules() {
        let pool = pool().await;
        let first = insert_rule(&pool, input("a", "from:a", vec![folder("A")]))
            .await
            .unwrap();
        let second = insert_rule(&pool, input("b", "from:b", vec![Star]))
            .await
            .unwrap();
        assert_eq!((first.position, second.position), (0, 1));

        let mut change = input(" renamed ", "from:c", vec![MarkRead, Delete]);
        change.position = Some(5);
        change.enabled = false;
        change.stop_processing = true;
        let updated = replace_rule(&pool, first.id, change).await.unwrap();
        assert_eq!(updated.name, "renamed");
        assert_eq!(updated.actions, [MarkRead, Delete]);
        assert!(!updated.enabled && updated.stop_processing);

        // Position is kept when the replacement omits it.
        let kept = replace_rule(&pool, first.id, input("a", "from:a", vec![Star]))
            .await
            .unwrap();
        assert_eq!(kept.position, 5);

        let ids: Vec<_> = load_rules(&pool)
            .await
            .unwrap()
            .iter()
            .map(|rule| rule.id)
            .collect();
        assert_eq!(ids, [second.id, first.id]);

        delete_rule(&pool, second.id).await.unwrap();
        assert!(delete_rule(&pool, second.id).await.is_err());
        assert!(
            replace_rule(&pool, second.id, input("b", "from:b", vec![Star]))
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn rejects_rules_that_could_misfire() {
        let pool = pool().await;
        for invalid in [
            input(" ", "from:a", vec![Star]),
            input("x", "", vec![Star]),
            input("x", "from:", vec![Star]),
            input("x", "from:a OR", vec![Delete]),
            input("x", "subject:\"open", vec![Delete]),
            input("x", "NOT before:tomorrow", vec![Delete]),
            input("x", "from:a", vec![]),
            input("x", "from:a", vec![folder(" ")]),
            input(
                "x",
                "from:a",
                vec![AddLabel {
                    label: "a\nb".into(),
                }],
            ),
        ] {
            let expression = invalid.expression.clone();
            assert!(insert_rule(&pool, invalid).await.is_err(), "{expression}");
        }
        assert!(load_rules(&pool).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn extreme_positions_cannot_overflow_the_rule_order() {
        let pool = pool().await;
        for position in [i64::MAX, -1] {
            let mut extreme = input("extreme", "from:a", vec![Star]);
            extreme.position = Some(position);
            assert!(insert_rule(&pool, extreme).await.is_err(), "{position}");
        }

        // A row saved before positions were bounded: appending after it must
        // not overflow SQLite's integer into a REAL that no longer loads.
        sqlx::query(
            "INSERT INTO mail_rules (name, position, expression, actions_json)
             VALUES ('legacy', ?, 'from:a', '[{\"type\":\"star\"}]')",
        )
        .bind(i64::MAX)
        .execute(&pool)
        .await
        .unwrap();
        let appended = insert_rule(&pool, input("next", "from:b", vec![MarkRead]))
            .await
            .unwrap();
        assert_eq!(appended.position, MAX_POSITION);
        let positions: Vec<_> = load_rules(&pool)
            .await
            .unwrap()
            .iter()
            .map(|rule| rule.position)
            .collect();
        assert_eq!(positions, [MAX_POSITION, i64::MAX]);
    }

    #[tokio::test]
    async fn cached_dates_before_the_unix_epoch_remain_searchable() {
        let pool = pool().await;
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, folder, date_ms) VALUES ('1', 'INBOX', -86400000)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let result = preview_rules(
            &pool,
            PreviewRequest {
                rule: Some(input(
                    "Old mail",
                    "before:1970-01-01",
                    vec![RuleAction::Star],
                )),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(result.matches.len(), 1);
        assert_eq!(result.matches[0].uid, "1");
    }

    #[tokio::test]
    async fn preview_reports_matches_without_changing_mail() {
        let pool = pool().await;
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, folder, sender_address, subject, seen, date_ms)
             VALUES ('1', 'INBOX', 'a@example.com', '=?UTF-8?B?xLBuZGlyaW0=?=', 0, 10),
                    ('2', 'INBOX', 'b@example.com', 'Hello', 0, 20),
                    ('3', 'Archive', 'a@example.com', 'Old', 0, 30)",
        )
        .execute(&pool)
        .await
        .unwrap();
        insert_rule(&pool, input("a", "from:a@", vec![MarkRead]))
            .await
            .unwrap();

        let saved = preview_rules(&pool, PreviewRequest::default())
            .await
            .unwrap();
        assert_eq!(saved.scanned, 2);
        assert_eq!(saved.matches.len(), 1);
        assert_eq!(saved.matches[0].uid, "1");
        assert_eq!(saved.matches[0].outcome.actions, [MarkRead]);

        let draft = preview_rules(
            &pool,
            PreviewRequest {
                rule: Some(input("draft", "subject:ndirim", vec![Delete])),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(draft.matches[0].outcome.actions, [Delete]);

        let unchanged: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM local_mail_cache WHERE seen = 0")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(unchanged, 3);
    }

    #[test]
    fn routes_do_not_conflict() {
        // Router construction panics on overlapping paths.
        let _ = routes();
    }
}
