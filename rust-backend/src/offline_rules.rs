//! Mail rules over the offline cache: live ingest execution, dry-run/apply
//! of a saved rule and the rule activity log.

use std::sync::Arc;

use axum::extract::{Json, Path, Query, State};
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{Row, SqlitePool};

use crate::{
    db,
    error::AppError,
    mail_routes::MailAppState,
    offline_routes::{
        apply_local_action_side_effects, default_inbox, parse_labels_json_value, trash_mailbox,
        VISIBLE_CACHED_MAIL,
    },
    rules_engine::{evaluate, facts_from_row, load_rules, MailRule, RuleAction, FACT_COLUMNS},
};

// ---------------------------------------------------------------------------
// Mail rules: carrying out what `rules_engine::evaluate` decides.
// ---------------------------------------------------------------------------

/// Rows kept in `rule_activity_log` per account; older ones are dropped.
pub(crate) const RULE_ACTIVITY_RETENTION: i64 = 500;
const RULE_APPLY_SAMPLE_SIZE: usize = 10;
const DEFAULT_RULE_ACTIVITY_LIMIT: i64 = 50;
pub(crate) const RULE_SOURCE_AUTOMATIC: &str = "automatic";
pub(crate) const RULE_SOURCE_MANUAL: &str = "manual";

/// What running the rules on one cached message did.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct RuleExecution {
    pub matched: bool,
    /// Queued IMAP steps; zero when everything was already in place.
    pub queued: usize,
}

fn rule_action_summary(action: &RuleAction) -> String {
    match action {
        RuleAction::MoveToFolder { folder } => format!("move_to_folder:{}", folder.trim()),
        RuleAction::AddLabel { label } => format!("add_label:{}", label.trim()),
        RuleAction::MarkRead => "mark_read".into(),
        RuleAction::Star => "star".into(),
        RuleAction::Delete => "delete".into(),
    }
}

/// Runs `rules` on one cached message: the local cache changes at once and
/// every IMAP step is queued, inside one transaction. Steps that are already
/// in effect or already queued are skipped, so running twice changes nothing.
/// Each matching rule that caused a step is written to `rule_activity_log`.
pub(crate) async fn execute_rules_on_cached_mail(
    pool: &SqlitePool,
    account_id: i64,
    rules: &[MailRule],
    mailbox: &str,
    identity: (&str, u32),
    source: &str,
) -> Result<RuleExecution, AppError> {
    let (uid, uid_validity) = identity;
    if uid_validity == 0 {
        return Ok(RuleExecution::default());
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let row = sqlx::query(&format!(
        "SELECT {FACT_COLUMNS}, flagged, labels_json FROM local_mail_cache
         WHERE uid = ? AND folder = ? AND uid_validity = ? AND {VISIBLE_CACHED_MAIL}"
    ))
    .bind(uid)
    .bind(mailbox)
    .bind(uid_validity)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(row) = row else {
        return Ok(RuleExecution::default());
    };
    let facts = facts_from_row(&row)?;
    let outcome = evaluate(rules, &facts);
    if outcome.rule_ids.is_empty() {
        return Ok(RuleExecution::default());
    }
    let flagged = row.try_get::<Option<bool>, _>("flagged")?.unwrap_or(false);
    let labels = parse_labels_json_value(
        row.try_get::<Option<String>, _>("labels_json")?
            .as_deref()
            .unwrap_or("[]"),
    );

    // Relocating steps go last: the others address the message where it is.
    let mut actions = outcome.actions.clone();
    actions.sort_by_key(|action| {
        matches!(action, RuleAction::MoveToFolder { .. } | RuleAction::Delete)
    });

    let entries = if actions.contains(&RuleAction::Delete) {
        db::cached_mailbox_entries(&mut tx).await?
    } else {
        Vec::new()
    };
    let trash = trash_mailbox(&entries);
    let mut done: Vec<RuleAction> = Vec::new();
    for action in &actions {
        let (action_type, payload) = match action {
            RuleAction::MarkRead if !facts.seen => ("mark_read", json!({})),
            RuleAction::Star if !flagged => ("star", json!({})),
            RuleAction::AddLabel { label }
                if !labels
                    .iter()
                    .any(|have| have.eq_ignore_ascii_case(label.trim())) =>
            {
                ("label_add", json!({ "label": label.trim() }))
            }
            RuleAction::MoveToFolder { folder }
                if crate::mail_models::mailbox_identity(folder.trim())
                    != crate::mail_models::mailbox_identity(mailbox) =>
            {
                ("move", json!({ "destination": folder.trim() }))
            }
            RuleAction::Delete => {
                let Some(destination) = trash.filter(|destination| *destination != mailbox) else {
                    continue;
                };
                ("move", json!({ "destination": destination }))
            }
            _ => continue,
        };
        let payload_json = payload.to_string();
        let already_queued: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM offline_sync_queue
             WHERE action_type = ? AND target_uid = ? AND target_folder = ?
               AND uid_validity IS ? AND payload_json = ?
               AND status IN ('pending', 'processing'))",
        )
        .bind(action_type)
        .bind(uid)
        .bind(mailbox)
        .bind(uid_validity)
        .bind(&payload_json)
        .fetch_one(&mut *tx)
        .await?;
        if already_queued {
            continue;
        }
        sqlx::query(
            "INSERT INTO offline_sync_queue
                 (action_type, target_uid, target_folder, payload_json, uid_validity)
             VALUES (?, ?, ?, ?, ?)",
        )
        .bind(action_type)
        .bind(uid)
        .bind(mailbox)
        .bind(&payload_json)
        .bind(uid_validity)
        .execute(&mut *tx)
        .await?;
        apply_local_action_side_effects(&mut tx, action_type, Some(uid), Some(mailbox), &payload)
            .await?;
        done.push(action.clone());
    }

    if !done.is_empty() {
        for rule in rules
            .iter()
            .filter(|rule| outcome.rule_ids.contains(&rule.id))
        {
            let summary: Vec<String> = rule
                .actions
                .iter()
                .filter(|action| done.contains(action))
                .map(rule_action_summary)
                .collect();
            if summary.is_empty() {
                continue;
            }
            sqlx::query(
                "INSERT INTO rule_activity_log
                     (account_id, rule_id, rule_name, mail_uid, mailbox, action_summary,
                      source, subject)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(account_id)
            .bind(rule.id)
            .bind(&rule.name)
            .bind(uid)
            .bind(mailbox)
            .bind(summary.join(", "))
            .bind(source)
            .bind(&facts.subject)
            .execute(&mut *tx)
            .await?;
        }
        sqlx::query(
            "DELETE FROM rule_activity_log
             WHERE account_id = ? AND id NOT IN (
                 SELECT id FROM rule_activity_log WHERE account_id = ?
                 ORDER BY id DESC LIMIT ?)",
        )
        .bind(account_id)
        .bind(account_id)
        .bind(RULE_ACTIVITY_RETENTION)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(RuleExecution {
        matched: true,
        queued: done.len(),
    })
}

/// The enabled rules that run on newly synced mail of `mailbox`. Only new
/// INBOX mail is filtered automatically; the first sync of a mailbox is left
/// alone so that setting up an account never rewrites existing mail.
pub(crate) async fn ingest_rules_for(
    pool: &SqlitePool,
    mailbox: &str,
    last_synced_uid: u32,
) -> Vec<MailRule> {
    if last_synced_uid == 0 || crate::mail_models::mailbox_identity(mailbox) != "INBOX" {
        return Vec::new();
    }
    match load_rules(pool).await {
        Ok(rules) => rules.into_iter().filter(|rule| rule.enabled).collect(),
        Err(error) => {
            tracing::warn!("Could not load mail rules: {error:?}");
            Vec::new()
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct ApplyRuleRequest {
    pub(crate) rule_id: i64,
    #[serde(default = "default_inbox")]
    pub(crate) mailbox: String,
    /// Defaults to a dry run: nothing changes unless asked for explicitly.
    #[serde(default = "dry_run_by_default")]
    pub(crate) dry_run: bool,
}

fn dry_run_by_default() -> bool {
    true
}

#[derive(Debug, Serialize)]
pub struct ApplyRuleSample {
    pub(crate) uid: String,
    pub(crate) subject: String,
    pub(crate) sender_address: String,
}

#[derive(Debug, Serialize)]
pub struct ApplyRuleResponse {
    pub(crate) rule_id: i64,
    pub(crate) rule_name: String,
    pub(crate) mailbox: String,
    pub(crate) dry_run: bool,
    pub(crate) scanned: usize,
    /// Every cached message of the mailbox the rule matches.
    pub(crate) matched: usize,
    /// Messages changed by this request (always zero for a dry run).
    pub(crate) applied: usize,
    pub(crate) samples: Vec<ApplyRuleSample>,
}

/// Runs one saved rule over every cached message of a mailbox. A dry run
/// only counts; otherwise each match is changed and its IMAP steps queued.
pub(crate) async fn apply_rule_to_cached_mail(
    pool: &SqlitePool,
    account_id: i64,
    request: ApplyRuleRequest,
) -> Result<ApplyRuleResponse, AppError> {
    let mut rule = load_rules(pool)
        .await?
        .into_iter()
        .find(|rule| rule.id == request.rule_id)
        .ok_or_else(|| AppError::BadRequest("Rule not found.".into()))?;
    // Asked for by name, so it runs even while switched off.
    rule.enabled = true;
    let rules = [rule];
    let mailbox = crate::mail_models::mailbox_identity(request.mailbox.trim()).to_owned();

    let mut matched_uids = Vec::new();
    let mut samples = Vec::new();
    let mut scanned = 0;
    let mut matched = 0;
    {
        let query = format!(
            "SELECT {FACT_COLUMNS} FROM local_mail_cache
             WHERE folder = ? AND {VISIBLE_CACHED_MAIL}
             ORDER BY date_ms DESC, CAST(uid AS INTEGER) DESC"
        );
        let mut rows = sqlx::query(&query).bind(&mailbox).fetch(pool);
        while let Some(row) = rows.try_next().await? {
            scanned += 1;
            let facts = facts_from_row(&row)?;
            if evaluate(&rules, &facts).rule_ids.is_empty() {
                continue;
            }
            matched += 1;
            if samples.len() < RULE_APPLY_SAMPLE_SIZE || !request.dry_run {
                let uid: String = row.try_get::<Option<String>, _>("uid")?.unwrap_or_default();
                if samples.len() < RULE_APPLY_SAMPLE_SIZE {
                    samples.push(ApplyRuleSample {
                        uid: uid.clone(),
                        subject: facts.subject,
                        sender_address: facts.sender_address,
                    });
                }
                if !request.dry_run {
                    if let Some(generation) = row.try_get::<Option<u32>, _>("uid_validity")? {
                        matched_uids.push((uid, generation));
                    }
                }
            }
        }
    }

    let mut applied = 0;
    if !request.dry_run {
        for (uid, generation) in &matched_uids {
            let execution = execute_rules_on_cached_mail(
                pool,
                account_id,
                &rules,
                &mailbox,
                (uid, *generation),
                RULE_SOURCE_MANUAL,
            )
            .await?;
            if execution.queued > 0 {
                applied += 1;
            }
        }
    }

    let [rule] = rules;
    Ok(ApplyRuleResponse {
        rule_id: rule.id,
        rule_name: rule.name,
        mailbox,
        dry_run: request.dry_run,
        scanned,
        matched,
        applied,
        samples,
    })
}

pub async fn apply_rule_to_mailbox(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(request): Json<ApplyRuleRequest>,
) -> Result<Json<ApplyRuleResponse>, AppError> {
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    Ok(Json(
        apply_rule_to_cached_mail(&pool, account_id, request).await?,
    ))
}

#[derive(Debug, Deserialize)]
pub struct RuleActivityQuery {
    pub(crate) limit: Option<i64>,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct RuleActivityEntry {
    pub(crate) id: i64,
    pub(crate) rule_id: i64,
    pub(crate) rule_name: String,
    pub(crate) mail_uid: String,
    pub(crate) mailbox: String,
    pub(crate) action_summary: String,
    pub(crate) source: String,
    pub(crate) subject: String,
    pub(crate) applied_at: String,
}

pub(crate) async fn load_rule_activity(
    pool: &SqlitePool,
    account_id: i64,
    limit: Option<i64>,
) -> Result<Vec<RuleActivityEntry>, AppError> {
    let limit = limit
        .unwrap_or(DEFAULT_RULE_ACTIVITY_LIMIT)
        .clamp(1, RULE_ACTIVITY_RETENTION);
    Ok(sqlx::query_as::<_, RuleActivityEntry>(
        "SELECT id, rule_id, rule_name, mail_uid, mailbox, action_summary, source, subject,
                CAST(applied_at AS TEXT) AS applied_at
         FROM rule_activity_log WHERE account_id = ?
         ORDER BY id DESC LIMIT ?",
    )
    .bind(account_id)
    .bind(limit)
    .fetch_all(pool)
    .await?)
}

pub async fn get_rule_activity(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Query(query): Query<RuleActivityQuery>,
) -> Result<Json<Vec<RuleActivityEntry>>, AppError> {
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    Ok(Json(
        load_rule_activity(&pool, account_id, query.limit).await?,
    ))
}
