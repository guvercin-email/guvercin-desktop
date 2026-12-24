//! Mail rules over the offline cache: live ingest execution, dry-run/apply
//! of a saved rule and the rule activity log.

use std::sync::Arc;

use axum::extract::{Json, Path, Query, State};
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{Row, SqliteConnection, SqlitePool};

use crate::{
    db,
    error::AppError,
    mail_models::mailbox_identity,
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

enum RuleTarget {
    Remote(u32),
    Imported(i64),
}

fn is_imported_uid(uid: &str) -> bool {
    uid.strip_prefix("local-import-").is_some_and(|suffix| {
        suffix.bytes().all(|byte| byte.is_ascii_digit())
            && suffix.parse::<i64>().is_ok_and(|number| number > 0)
    })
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
#[cfg(test)]
pub(crate) async fn execute_rules_on_cached_mail(
    pool: &SqlitePool,
    account_id: i64,
    rules: &[MailRule],
    mailbox: &str,
    identity: (&str, u32),
    source: &str,
) -> Result<RuleExecution, AppError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let execution =
        execute_remote_rules(&mut tx, account_id, rules, mailbox, identity, source).await?;
    tx.commit().await?;
    Ok(execution)
}

pub(crate) async fn execute_remote_rules(
    conn: &mut SqliteConnection,
    account_id: i64,
    rules: &[MailRule],
    mailbox: &str,
    (uid, generation): (&str, u32),
    source: &str,
) -> Result<RuleExecution, AppError> {
    Ok(execute_rules(
        conn,
        account_id,
        rules,
        mailbox,
        uid,
        RuleTarget::Remote(generation),
        source,
    )
    .await?
    .0)
}

async fn execute_rules(
    conn: &mut SqliteConnection,
    account_id: i64,
    rules: &[MailRule],
    mailbox: &str,
    uid: &str,
    target: RuleTarget,
    source: &str,
) -> Result<(RuleExecution, usize), AppError> {
    let (generation, local_id) = match target {
        RuleTarget::Remote(generation) if generation > 0 => (Some(generation), None),
        RuleTarget::Imported(id) if is_imported_uid(uid) => (None, Some(id)),
        _ => return Ok((RuleExecution::default(), 0)),
    };
    let row = sqlx::query(&format!(
        "SELECT {FACT_COLUMNS}, flagged, labels_json FROM local_mail_cache
         WHERE uid = ? AND folder = ? AND uid_validity IS ?
           AND id = COALESCE(?, id) AND {VISIBLE_CACHED_MAIL}"
    ))
    .bind(uid)
    .bind(mailbox)
    .bind(generation)
    .bind(local_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok((RuleExecution::default(), 0));
    };
    let facts = facts_from_row(&row)?;
    let outcome = evaluate(rules, &facts);
    if outcome.rule_ids.is_empty() {
        return Ok((RuleExecution::default(), 0));
    }
    let flagged = row.try_get::<Option<bool>, _>("flagged")?.unwrap_or(false);
    let mut labels = parse_labels_json_value(
        row.try_get::<Option<String>, _>("labels_json")?
            .as_deref()
            .unwrap_or("[]"),
    );

    // Relocating steps go last: the others address the message where it is.
    let mut actions = outcome.actions.clone();
    actions.sort_by_key(|action| {
        matches!(action, RuleAction::MoveToFolder { .. } | RuleAction::Delete)
    });

    let entries = if actions.iter().any(|action| {
        matches!(action, RuleAction::Delete)
            || (local_id.is_some() && matches!(action, RuleAction::MoveToFolder { .. }))
    }) {
        db::cached_mailbox_entries(conn).await?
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
        if let Some(id) = local_id {
            let update = match action_type {
                "mark_read" => sqlx::query("UPDATE local_mail_cache SET seen = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?"),
                "star" => sqlx::query("UPDATE local_mail_cache SET flagged = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?"),
                "label_add" => {
                    let label = payload["label"].as_str().unwrap_or_default();
                    if label.is_empty() {
                        continue;
                    }
                    labels.push(label.to_owned());
                    sqlx::query("UPDATE local_mail_cache SET labels_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
                        .bind(json!(&labels).to_string())
                }
                "move" => {
                    let destination = mailbox_identity(payload["destination"].as_str().unwrap_or_default());
                    if destination == mailbox_identity(mailbox) {
                        continue;
                    }
                    let catalog_entry = entries.iter().find(|entry| mailbox_identity(&entry.name) == destination);
                    let exists = match catalog_entry {
                        Some(entry) => entry.selectable,
                        None => sqlx::query_scalar::<_, bool>(
                            "SELECT EXISTS(SELECT 1 FROM folders WHERE path_by_name = ? AND is_visible = 1
                               UNION ALL SELECT 1 FROM local_mail_cache WHERE folder = ?)"
                        )
                        .bind(destination)
                        .bind(destination)
                        .fetch_one(&mut *conn)
                        .await?,
                    };
                    if !exists {
                        return Err(AppError::BadRequest(format!("Mail rule destination \"{destination}\" is unavailable.")));
                    }
                    let collision: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM local_mail_cache WHERE uid = ? AND folder = ?)")
                        .bind(uid)
                        .bind(destination)
                        .fetch_one(&mut *conn)
                        .await?;
                    if collision {
                        return Err(AppError::BadRequest(format!("Mail rule destination \"{destination}\" already contains {uid}.")));
                    }
                    sqlx::query("UPDATE local_mail_cache SET folder = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
                        .bind(destination)
                }
                _ => unreachable!("unsupported rule action"),
            };
            update.bind(id).execute(&mut *conn).await?;
            done.push(action.clone());
            continue;
        }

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
        .bind(generation)
        .bind(&payload_json)
        .fetch_one(&mut *conn)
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
        .bind(generation)
        .execute(&mut *conn)
        .await?;
        apply_local_action_side_effects(conn, action_type, Some(uid), Some(mailbox), &payload)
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
            .execute(&mut *conn)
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
        .execute(&mut *conn)
        .await?;
    }
    Ok((
        RuleExecution {
            matched: true,
            queued: if local_id.is_none() { done.len() } else { 0 },
        },
        done.len(),
    ))
}

/// The enabled rules that run on newly synced mail of `mailbox`. Only new
/// INBOX mail is filtered automatically; the first sync of a mailbox is left
/// alone so that setting up an account never rewrites existing mail.
#[cfg(test)]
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
            "SELECT id, {FACT_COLUMNS} FROM local_mail_cache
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
                        matched_uids.push((uid, RuleTarget::Remote(generation)));
                    } else if is_imported_uid(&uid) {
                        matched_uids.push((uid, RuleTarget::Imported(row.try_get("id")?)));
                    }
                }
            }
        }
    }

    let mut applied = 0;
    if !request.dry_run {
        for (uid, target) in matched_uids {
            let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
            let (_, changed) = execute_rules(
                &mut tx,
                account_id,
                &rules,
                &mailbox,
                &uid,
                target,
                RULE_SOURCE_MANUAL,
            )
            .await?;
            tx.commit().await?;
            if changed > 0 {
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mail_models::MailboxEntry;

    async fn imported_mail_pool() -> SqlitePool {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        db::init_user_db(&pool).await.unwrap();
        sqlx::query(
            "INSERT INTO local_mail_cache
             (uid, folder, subject, seen, flagged, labels_json, raw_rfc822)
             VALUES ('local-import-1', 'Imported', 'Invoice', 0, 0, '[]', X'0102'),
                    ('local-import-2', 'Imported', 'Travel', 1, 0, '[]', X'03'),
                    ('42', 'Imported', 'Invoice', 0, 0, '[]', NULL)",
        )
        .execute(&pool)
        .await
        .unwrap();
        pool
    }

    async fn apply(
        pool: &SqlitePool,
        actions: &str,
        dry_run: bool,
    ) -> Result<ApplyRuleResponse, AppError> {
        let rule_id = sqlx::query_scalar(
            "INSERT INTO mail_rules (name, expression, actions_json)
             VALUES ('Invoices', 'subject:Invoice', ?) RETURNING id",
        )
        .bind(actions)
        .fetch_one(pool)
        .await?;
        apply_rule_to_cached_mail(
            pool,
            1,
            ApplyRuleRequest {
                rule_id,
                mailbox: "Imported".into(),
                dry_run,
            },
        )
        .await
    }

    async fn activity_and_queue(pool: &SqlitePool) -> (i64, i64) {
        sqlx::query_as(
            "SELECT (SELECT COUNT(*) FROM rule_activity_log WHERE source = 'manual'),
                             (SELECT COUNT(*) FROM offline_sync_queue)",
        )
        .fetch_one(pool)
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn imported_rules_are_local_idempotent_and_skip_legacy_numeric_rows() {
        let pool = imported_mail_pool().await;
        let actions = r#"[{"type":"star"},{"type":"mark_read"},{"type":"add_label","label":" Bills "},
                          {"type":"add_label","label":"bills"},{"type":"move_to_folder","folder":"Imported"}]"#;
        let dry = apply(&pool, actions, true).await.unwrap();
        assert_eq!((dry.scanned, dry.matched, dry.applied), (3, 2, 0));
        assert_eq!(activity_and_queue(&pool).await, (0, 0));
        assert_eq!(apply(&pool, actions, false).await.unwrap().applied, 1);
        let rows: Vec<(String, bool, bool, String)> = sqlx::query_as(
            "SELECT uid, seen, flagged, labels_json FROM local_mail_cache
             WHERE subject = 'Invoice' ORDER BY id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            rows,
            [
                ("local-import-1".into(), true, true, r#"["Bills"]"#.into()),
                ("42".into(), false, false, "[]".into()),
            ]
        );
        assert_eq!(apply(&pool, actions, false).await.unwrap().applied, 0);
        assert_eq!(activity_and_queue(&pool).await, (1, 0));
    }

    #[tokio::test]
    async fn imported_relocation_preserves_bytes_and_rolls_back_on_collision() {
        let pool = imported_mail_pool().await;
        let delete = r#"[{"type":"delete"}]"#;
        assert_eq!(apply(&pool, delete, false).await.unwrap().applied, 0);
        let entries = [
            MailboxEntry {
                name: "Archive".into(),
                role: None,
                selectable: true,
            },
            MailboxEntry {
                name: "Recoverable".into(),
                role: Some("trash".into()),
                selectable: true,
            },
        ];
        db::cache_mailbox_entries(&pool, &entries).await.unwrap();
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, folder) VALUES ('local-import-1', 'Archive')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let actions = r#"[{"type":"star"},{"type":"move_to_folder","folder":"Archive"}]"#;
        assert!(apply(&pool, actions, false).await.is_err());
        let starred: bool = sqlx::query_scalar("SELECT flagged FROM local_mail_cache WHERE uid = 'local-import-1' AND folder = 'Imported'")
            .fetch_one(&pool).await.unwrap();
        assert!(!starred);
        assert_eq!(activity_and_queue(&pool).await, (0, 0));

        assert_eq!(apply(&pool, delete, false).await.unwrap().applied, 1);
        let row: (String, Vec<u8>, Option<u32>) = sqlx::query_as(
            "SELECT folder, raw_rfc822, uid_validity
            FROM local_mail_cache WHERE uid = 'local-import-1' AND raw_rfc822 IS NOT NULL",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(row, ("Recoverable".into(), vec![1, 2], None));
        let request = ApplyRuleRequest {
            rule_id: sqlx::query_scalar("SELECT MAX(id) FROM mail_rules WHERE actions_json = ?")
                .bind(actions)
                .fetch_one(&pool)
                .await
                .unwrap(),
            mailbox: "Recoverable".into(),
            dry_run: false,
        };
        sqlx::query("DELETE FROM local_mail_cache WHERE folder = 'Archive'")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            apply_rule_to_cached_mail(&pool, 1, request)
                .await
                .unwrap()
                .applied,
            1
        );
        let folder: String =
            sqlx::query_scalar("SELECT folder FROM local_mail_cache WHERE uid = 'local-import-1'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(folder, "Archive");
        assert_eq!(activity_and_queue(&pool).await, (2, 0));
    }
}
