use std::sync::Arc;

use axum::{
    body::{Body, Bytes},
    extract::{Json, Path, Query, State},
    http::{
        header::{CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_TYPE},
        StatusCode,
    },
    response::{IntoResponse, Response},
};
use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use chrono::{DateTime, Duration, Timelike, Utc};
use mailparse::MailHeaderMap;
use serde::{Deserialize, Serialize};
use serde_json::{self, json};
use sqlx::{QueryBuilder, Row, Sqlite, SqlitePool};

use crate::{
    db::{self, AppState},
    error::AppError,
    imap_idle,
    imap_session::{self, ImapState},
    mail_models::{
        merge_mailbox_label_into_preview, AdvancedSearchRequest, AdvancedSearchResponse,
        DraftSendOptions, MailContent, MailPreview, MailSearchPreview, MailboxListResponse,
        SearchScope,
    },
    mail_routes::MailAppState,
    models::{
        DownloadRuleInput, DownloadRuleRecord, InitialSyncPolicyInput, OfflineActionRequest,
        OfflineActionResponse, OfflineConfigResponse, OfflineSetupPayload, OfflineStatusResponse,
        SyncNowResponse, TransferProgress, TransferSnapshot,
    },
    offline_drafts::{
        cache_remote_draft_to_local_cache, delete_cached_local_draft, draft_send_option_headers,
        has_draft_tracking_header, load_draft_attachments, resolve_drafts_mailbox_name,
        DRAFT_TRACKING_HEADER,
    },
    offline_rules::{execute_remote_rules, RULE_SOURCE_AUTOMATIC},
    offline_search_helpers::{
        apply_advanced_search_filters, fts_rank_query, normalize_mailbox_list, push_relevance_join,
    },
    offline_send::{
        apply_identity_headers, build_sent_copy, is_internal_post_send_action, load_smtp_config,
        persist_permanent_smtp_failure, persist_smtp_acceptance, provider_auto_saves_sent,
        resolve_smtp_secret, smtp_rejection_backoff, stable_identity_headers,
        stamp_stable_message_id, PostSendFollowUps, SmtpAccountConfig, SourceFlag,
        POST_SEND_ANSWERED_ACTION, POST_SEND_FORWARDED_ACTION, SENT_APPEND_ACTION,
    },
    offline_send_helpers::{
        apply_subject_prefix, build_forward_separator_html, build_forward_separator_plain,
        escape_html_basic, parse_address_list, parse_forward_style,
        parse_optional_subject_override, parse_payload_headers, parse_post_send_mark_answered,
        parse_send_attachments, parse_send_format, parse_subject_prefix, prepare_forward_from_raw,
        sanitize_filename_component,
    },
    offline_submissions,
    smtp_send::{
        build_rfc822_draft, OutgoingAttachment, OutgoingAttachmentDisposition, OutgoingMailFormat,
        OutgoingMessage,
    },
};

// Re-exported so callers keep addressing these through `offline_routes`.
pub(crate) use crate::offline_drafts::{draft_send_options_from_raw, is_drafts_mailbox_name};
pub use crate::offline_rules::{apply_rule_to_mailbox, get_rule_activity};

#[derive(Deserialize)]
pub struct LocalMailListQuery {
    #[serde(default = "default_inbox")]
    pub mailbox: String,
    #[serde(default = "default_page")]
    pub page: usize,
    #[serde(default = "default_per_page")]
    pub per_page: usize,
    pub uid_validity: Option<u32>,
    pub revision: Option<i64>,
}

#[derive(Deserialize)]
pub struct SyncMailboxQuery {
    #[serde(default = "default_inbox")]
    pub mailbox: String,
    #[serde(default = "default_per_page")]
    pub per_page: usize,
    #[serde(default)]
    pub force_all: Option<bool>,
}

struct AccountImapSettings {
    email: String,
    imap_host: String,
    imap_port: u16,
    password: String,
    ssl_mode: String,
    provider_type: String,
}

impl AccountImapSettings {
    fn uses_xoauth2(&self) -> bool {
        crate::oauth::uses_xoauth2(&self.provider_type)
    }
}

struct SyncPolicy {
    enabled: bool,
    mode: String,
    value: Option<i64>,
    cache_raw_rfc822: bool,
}

pub(crate) fn default_inbox() -> String {
    "INBOX".to_string()
}

fn default_page() -> usize {
    1
}

fn default_per_page() -> usize {
    50
}

fn now_ms() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn is_removed_flag_action(action_type: &str) -> bool {
    matches!(action_type, "flag" | "unflag")
}

fn validate_offline_action_type(action_type: &str) -> Result<(), AppError> {
    if is_removed_flag_action(action_type) {
        return Err(AppError::BadRequest(
            "Flag actions are no longer supported".to_string(),
        ));
    }
    if is_internal_post_send_action(action_type) {
        return Err(AppError::BadRequest(
            "This action is reserved for the sending queue".to_string(),
        ));
    }
    Ok(())
}

fn normalize_label_values(labels: Vec<String>) -> Vec<String> {
    let mut normalized = Vec::new();

    for label in labels {
        let trimmed = label.trim();
        if trimmed.is_empty() {
            continue;
        }
        if normalized
            .iter()
            .any(|existing: &String| existing.eq_ignore_ascii_case(trimmed))
        {
            continue;
        }
        normalized.push(trimmed.to_string());
    }

    normalized
}

pub(crate) fn parse_labels_json_value(raw: &str) -> Vec<String> {
    let parsed = serde_json::from_str::<Vec<String>>(raw).unwrap_or_default();
    normalize_label_values(parsed)
}

pub(crate) fn decode_header_value(raw: &str) -> String {
    let cleaned = raw.replace(['\r', '\n'], " ");
    let header_line = format!("X: {cleaned}\n");
    match mailparse::parse_header(header_line.as_bytes()) {
        Ok((header, _)) => header.get_value(),
        Err(_) => cleaned.trim().to_string(),
    }
}

fn serialize_labels_json_value(labels: &[String]) -> String {
    serde_json::to_string(labels).unwrap_or_else(|_| "[]".to_string())
}

fn mailbox_matches_label(mailbox: &str, label: &str) -> bool {
    let normalized_label = label.trim();
    if normalized_label.is_empty() {
        return false;
    }

    crate::mail_models::label_key_from_mailbox(mailbox)
        .map(|candidate| candidate.eq_ignore_ascii_case(normalized_label))
        .unwrap_or(false)
}

struct LocalLabelMutation {
    labels_json: String,
    next_category: Option<String>,
    delete_row: bool,
}

fn compute_local_label_mutation(
    existing_labels_json: &str,
    category: Option<&str>,
    label: &str,
    add: bool,
    folder: &str,
) -> LocalLabelMutation {
    let trimmed_label = label.trim();
    let mut labels = parse_labels_json_value(existing_labels_json);

    if add {
        if !labels
            .iter()
            .any(|existing| existing.eq_ignore_ascii_case(trimmed_label))
        {
            labels.push(trimmed_label.to_string());
        }
    } else {
        labels.retain(|existing| !existing.eq_ignore_ascii_case(trimmed_label));
    }

    let category_value = category.map(str::trim).filter(|value| !value.is_empty());
    let next_category = if add {
        category_value
            .map(str::to_string)
            .or_else(|| labels.first().cloned())
    } else if category_value
        .map(|value| value.eq_ignore_ascii_case(trimmed_label))
        .unwrap_or(false)
    {
        labels.first().cloned()
    } else {
        category_value.map(str::to_string)
    };

    LocalLabelMutation {
        labels_json: serialize_labels_json_value(&labels),
        delete_row: !add && mailbox_matches_label(folder, trimmed_label),
        next_category,
    }
}

async fn set_transfer_receiving(
    app_state: &Arc<AppState>,
    account_id: i64,
    progress: Option<TransferProgress>,
) {
    let mut map = app_state.transfer_progress.lock().await;
    let entry = map.entry(account_id).or_insert(TransferSnapshot {
        receiving: None,
        sending: None,
    });
    entry.receiving = progress;
}

async fn set_transfer_sending(
    app_state: &Arc<AppState>,
    account_id: i64,
    progress: Option<TransferProgress>,
) {
    let mut map = app_state.transfer_progress.lock().await;
    let entry = map.entry(account_id).or_insert(TransferSnapshot {
        receiving: None,
        sending: None,
    });
    entry.sending = progress;
}

async fn get_transfer_snapshot(
    app_state: &Arc<AppState>,
    account_id: i64,
) -> Option<TransferSnapshot> {
    let map = app_state.transfer_progress.lock().await;
    map.get(&account_id).cloned()
}

pub async fn get_local_mailboxes(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<MailboxListResponse>, AppError> {
    let pool = db::get_user_db_pool(&state._db, account_id).await?;

    let mut mailboxes = sqlx::query_scalar::<_, String>(
        r#"
        SELECT path_by_name
        FROM folders
        WHERE is_visible = 1
        ORDER BY CASE WHEN UPPER(path_by_name) = 'INBOX' THEN 0 ELSE 1 END, path_by_name ASC
        "#,
    )
    .fetch_all(&pool)
    .await?;

    if mailboxes.is_empty() {
        mailboxes = sqlx::query_scalar::<_, String>(
            r#"
            SELECT DISTINCT folder
            FROM local_mail_cache
            ORDER BY CASE WHEN UPPER(folder) = 'INBOX' THEN 0 ELSE 1 END, folder ASC
            "#,
        )
        .fetch_all(&pool)
        .await?;
    } else {
        let cached_mailboxes = sqlx::query_scalar::<_, String>(
            r#"
            SELECT DISTINCT folder
            FROM local_mail_cache
            ORDER BY CASE WHEN UPPER(folder) = 'INBOX' THEN 0 ELSE 1 END, folder ASC
            "#,
        )
        .fetch_all(&pool)
        .await?;

        for mailbox in cached_mailboxes {
            if !mailboxes.iter().any(|existing| {
                crate::mail_models::mailbox_identity(existing)
                    == crate::mail_models::mailbox_identity(&mailbox)
            }) {
                mailboxes.push(mailbox);
            }
        }
    }

    let mut response = MailboxListResponse::from_mailboxes(mailboxes);
    let mut connection = pool.acquire().await?;
    let cached = db::cached_mailbox_entries(&mut connection).await?;
    response.roles = cached
        .iter()
        .filter_map(|entry| entry.role.clone().map(|role| (entry.name.clone(), role)))
        .collect();
    response.noselect = cached
        .into_iter()
        .filter(|entry| !entry.selectable)
        .map(|entry| entry.name)
        .collect();
    Ok(Json(response))
}

pub async fn get_mailbox_counts_cached(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<serde_json::Value>, AppError> {
    let pool = match db::get_user_db_pool(&state._db, account_id).await {
        Ok(p) => p,
        Err(_) => return Ok(Json(json!({ "counts": {} }))),
    };

    let rows = sqlx::query(&format!(
        r#"
        SELECT folder AS folder,
               COUNT(*) AS total,
               COALESCE(SUM(CASE WHEN COALESCE(seen, 0) = 0 THEN 1 ELSE 0 END), 0) AS unread
        FROM local_mail_cache
        WHERE {VISIBLE_CACHED_MAIL}
        GROUP BY folder
        "#,
    ))
    .fetch_all(&pool)
    .await?;

    let mut counts = serde_json::Map::new();
    for row in rows {
        let folder: String = row.try_get("folder").unwrap_or_default();
        let total: i64 = row.try_get::<i64, _>("total").unwrap_or(0);
        let unread: i64 = row.try_get::<i64, _>("unread").unwrap_or(0);
        counts.insert(folder, json!({ "total": total, "unread": unread }));
    }

    Ok(Json(json!({ "counts": counts })))
}

// Keep the source copy available for retries. Only the server can assign the
// destination UID, so a pending move never creates a destination cache row.
// A pending deletion also retains the source until the server confirms it.
pub(crate) const VISIBLE_CACHED_MAIL: &str = r#"
    NOT EXISTS (
        SELECT 1 FROM offline_sync_queue AS pending
        WHERE pending.target_folder = local_mail_cache.folder
          AND pending.target_uid = local_mail_cache.uid
          AND pending.uid_validity IS local_mail_cache.uid_validity
          AND pending.action_type IN ('move', 'delete')
          AND pending.status IN ('pending', 'processing')
    )
"#;

fn cache_page_offset(page: usize, per_page: usize) -> i64 {
    i64::try_from(page.saturating_sub(1).saturating_mul(per_page)).unwrap_or(i64::MAX)
}

/// The list preview of each row, computing any that are missing. Rows must
/// select `id AS row_id` and `preview_snippet`.
pub(crate) async fn row_preview_snippets(
    pool: &SqlitePool,
    rows: &[sqlx::sqlite::SqliteRow],
) -> Vec<Option<String>> {
    let stored: Vec<(i64, Option<String>)> = rows
        .iter()
        .map(|row| {
            (
                row.try_get::<i64, _>("row_id").unwrap_or_default(),
                row.try_get::<Option<String>, _>("preview_snippet")
                    .ok()
                    .flatten(),
            )
        })
        .collect();
    let missing: Vec<i64> = stored
        .iter()
        .filter(|(_, snippet)| snippet.is_none())
        .map(|(id, _)| *id)
        .collect();
    let mut computed = db::list_preview_snippets(pool, &missing).await;
    stored
        .into_iter()
        .map(|(id, snippet)| {
            crate::mail_models::visible_preview_snippet(snippet.or_else(|| computed.remove(&id)))
        })
        .collect()
}

pub async fn get_local_mail_list(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Query(q): Query<LocalMailListQuery>,
) -> Result<Response, AppError> {
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    let mut tx = pool.begin().await?;
    let revision: i64 =
        sqlx::query_scalar("SELECT revision FROM mailbox_list_revision WHERE folder = ?")
            .bind(&q.mailbox)
            .fetch_optional(&mut *tx)
            .await?
            .unwrap_or(0);
    if q.revision == Some(revision) {
        return Ok(StatusCode::NOT_MODIFIED.into_response());
    }
    let offset = cache_page_offset(q.page, q.per_page);

    let total: i64 = sqlx::query_scalar(&format!(
        "SELECT COUNT(1) FROM local_mail_cache WHERE folder = ? AND {VISIBLE_CACHED_MAIL}"
    ))
    .bind(&q.mailbox)
    .fetch_one(&mut *tx)
    .await?;

    let rows = sqlx::query(&format!(
        r#"
        SELECT id AS row_id, uid, uid_validity, message_id, in_reply_to, references_value,
               sender_name, sender_address, recipient_to, subject, date_value,
               seen, flagged, size_bytes, importance_value, content_type, category, labels_json,
               preview_snippet
        FROM local_mail_cache
        WHERE folder = ? AND {VISIBLE_CACHED_MAIL}
        ORDER BY date_ms DESC, uid DESC
        LIMIT ? OFFSET ?
        "#,
    ))
    .bind(&q.mailbox)
    .bind(i64::try_from(q.per_page).unwrap_or(i64::MAX))
    .bind(offset)
    .fetch_all(&mut *tx)
    .await?;

    tx.commit().await?;
    let snippets = row_preview_snippets(&pool, &rows).await;
    let mails: Vec<MailPreview> = rows
        .into_iter()
        .zip(snippets)
        .map(|(r, preview_snippet)| {
            let mut preview = MailPreview {
                uid_validity: r.try_get::<Option<u32>, _>("uid_validity").ok().flatten(),
                id: r.try_get::<String, _>("uid").unwrap_or_default(),
                message_id: r
                    .try_get::<Option<String>, _>("message_id")
                    .ok()
                    .flatten()
                    .unwrap_or_default(),
                in_reply_to: r
                    .try_get::<Option<String>, _>("in_reply_to")
                    .ok()
                    .flatten()
                    .unwrap_or_default(),
                references: r
                    .try_get::<Option<String>, _>("references_value")
                    .ok()
                    .flatten()
                    .unwrap_or_default(),
                name: r
                    .try_get::<Option<String>, _>("sender_name")
                    .ok()
                    .flatten()
                    .map(|value| decode_header_value(&value))
                    .unwrap_or_default(),
                address: r
                    .try_get::<Option<String>, _>("sender_address")
                    .ok()
                    .flatten()
                    .unwrap_or_default(),
                recipient_to: r
                    .try_get::<Option<String>, _>("recipient_to")
                    .ok()
                    .flatten()
                    .map(|value| decode_header_value(&value))
                    .unwrap_or_default(),
                subject: r
                    .try_get::<Option<String>, _>("subject")
                    .ok()
                    .flatten()
                    .map(|value| decode_header_value(&value))
                    .unwrap_or_default(),
                date: r
                    .try_get::<Option<String>, _>("date_value")
                    .ok()
                    .flatten()
                    .unwrap_or_default(),
                seen: r
                    .try_get::<Option<i64>, _>("seen")
                    .ok()
                    .flatten()
                    .unwrap_or(0)
                    != 0,
                flagged: r
                    .try_get::<Option<i64>, _>("flagged")
                    .ok()
                    .flatten()
                    .unwrap_or(0)
                    != 0,
                size: r
                    .try_get::<Option<i64>, _>("size_bytes")
                    .ok()
                    .flatten()
                    .unwrap_or(0)
                    .max(0) as usize,
                importance: r
                    .try_get::<Option<i64>, _>("importance_value")
                    .ok()
                    .flatten()
                    .unwrap_or(0) as i32,
                content_type: r
                    .try_get::<Option<String>, _>("content_type")
                    .ok()
                    .flatten()
                    .unwrap_or_default(),
                category: r
                    .try_get::<Option<String>, _>("category")
                    .ok()
                    .flatten()
                    .unwrap_or_default(),
                labels: r
                    .try_get::<Option<String>, _>("labels_json")
                    .ok()
                    .flatten()
                    .map(|value| parse_labels_json_value(&value))
                    .unwrap_or_default(),
                preview_snippet,
            };

            merge_mailbox_label_into_preview(&mut preview, &q.mailbox);
            preview
        })
        .collect();

    Ok(Json(json!({
        "total_count": total.max(0),
        "mails": mails,
        "revision": revision,
    }))
    .into_response())
}

pub async fn sync_mailbox(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Query(q): Query<SyncMailboxQuery>,
) -> Result<Json<SyncNowResponse>, AppError> {
    let mailbox = if q.mailbox.is_empty() {
        "INBOX"
    } else {
        crate::mail_models::mailbox_identity(&q.mailbox)
    }
    .to_string();

    let sync_lock = state.account_sync_lock(account_id).await;
    let _guard = sync_lock.lock().await;
    ensure_imap_connected(&state._db, &state.imap, account_id).await?;
    let processed = refresh_mailbox(
        &state,
        account_id,
        &mailbox,
        q.per_page,
        q.force_all.unwrap_or(false),
    )
    .await?;
    Ok(Json(SyncNowResponse {
        status: "ok",
        processed,
        failed: 0,
    }))
}

// The UID snapshot stays stable even when sequence numbers shift during FETCH.
async fn refresh_mailbox(
    state: &Arc<MailAppState>,
    account_id: i64,
    mailbox: &str,
    batch_size: usize,
    refresh_flags: bool,
) -> Result<usize, AppError> {
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    init_body_fetches(&pool).await?;
    let (generation, _, server_uids) = tokio::task::spawn_blocking({
        let imap = state.imap.clone();
        let mailbox = mailbox.to_owned();
        move || imap_session::fetch_new_uids_since(&imap, account_id, &mailbox, (0, 0))
    })
    .await
    .map_err(|error| AppError::BadRequest(error.to_string()))?
    .map_err(AppError::BadRequest)?;
    record_mailbox_generation(&pool, mailbox, generation).await?;
    upsert_folder_metadata(&pool, mailbox).await?;

    let cached: Vec<String> = sqlx::query_scalar(
        "SELECT uid FROM local_mail_cache WHERE folder = ? AND uid_validity = ?",
    )
    .bind(mailbox)
    .bind(generation)
    .fetch_all(&pool)
    .await?;
    let server_ids: std::collections::HashSet<_> = server_uids.iter().copied().collect();
    let cached_ids: std::collections::HashSet<_> = cached
        .iter()
        .filter_map(|uid| uid.parse::<u32>().ok())
        .collect();
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    for uid in cached.iter().filter(|uid| {
        uid.parse::<u32>()
            .is_ok_and(|uid| !server_ids.contains(&uid))
    }) {
        remove_cached_source(&mut tx, uid, mailbox, Some(generation)).await?;
    }
    prune_body_fetches(&mut tx, mailbox).await?;
    tx.commit().await?;

    let fetch_uids: Vec<_> = server_uids
        .into_iter()
        .filter(|uid| refresh_flags || !cached_ids.contains(uid))
        .collect();
    let mut processed = 0;
    for chunk in fetch_uids.chunks(batch_size.clamp(50, 250)) {
        let previews = tokio::task::spawn_blocking({
            let imap = state.imap.clone();
            let mailbox = mailbox.to_owned();
            let uids = chunk.to_vec();
            move || {
                imap_session::fetch_headers_for_uids(&imap, account_id, &mailbox, &uids, generation)
            }
        })
        .await
        .map_err(|error| AppError::BadRequest(error.to_string()))?
        .map_err(AppError::BadRequest)?;
        if align_previews_to_uids(chunk, &previews).len() != chunk.len() {
            return Err(AppError::BadRequest(
                "The mailbox changed during refresh. Try again.".into(),
            ));
        }
        for preview in previews {
            cache_mail_preview(&pool, mailbox, &preview).await?;
            processed += 1;
        }
    }
    if mailbox == "INBOX" {
        if let Err(error) =
            crate::spam_filter::scan_inbox(state, &pool, account_id, generation).await
        {
            tracing::debug!(account_id, %error, "Automatic spam classification failed");
        }
    }
    let (includes, excludes, policy) = load_sync_rules_and_policy(&pool).await?;
    if policy.enabled && mailbox_is_selected(mailbox, &includes, &excludes) {
        drain_body_fetches(
            &pool,
            &state.imap,
            account_id,
            mailbox,
            generation,
            policy.cache_raw_rfc822,
            0,
        )
        .await?;
    }
    touch_last_sync_time(&state._db, account_id).await?;
    Ok(processed)
}

/// The cached-mail query behind advanced search, ordered newest first, or by
/// full-text relevance first when the keywords contain free text.
fn advanced_search_query(
    body: &AdvancedSearchRequest,
    mailboxes: &[String],
) -> QueryBuilder<'static, Sqlite> {
    let mut qb = QueryBuilder::<Sqlite>::new(
        r#"
        SELECT local_mail_cache.id AS row_id, uid, uid_validity, message_id, in_reply_to,
               references_value, sender_name, sender_address, recipient_to, subject, date_value,
               seen, flagged, size_bytes, importance_value, content_type, category, labels_json,
               folder, preview_snippet
        FROM local_mail_cache"#,
    );
    // Free-text searches list the best matches first, newest first among equals.
    let ranked = fts_rank_query(body);
    if let Some(query) = ranked.clone() {
        push_relevance_join(&mut qb, query);
    }
    qb.push(" WHERE ").push(VISIBLE_CACHED_MAIL);
    apply_advanced_search_filters(&mut qb, body, mailboxes);
    qb.push(" ORDER BY ");
    if ranked.is_some() {
        qb.push("COALESCE(ranked.relevance, 0) ASC, ");
    }
    qb.push("date_ms DESC, CAST(uid AS INTEGER) DESC, uid DESC, folder ASC");
    qb
}

pub async fn search_advanced(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(body): Json<AdvancedSearchRequest>,
) -> Result<Json<AdvancedSearchResponse>, AppError> {
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    let normalized_mailboxes = normalize_mailbox_list(&body.mailboxes);

    if matches!(body.scope, SearchScope::Mailboxes) && normalized_mailboxes.is_empty() {
        return Err(AppError::BadRequest(
            "mailboxes must be provided when scope=mailboxes".to_string(),
        ));
    }

    let rows = advanced_search_query(&body, &normalized_mailboxes)
        .build()
        .fetch_all(&pool)
        .await?;
    let snippets = row_preview_snippets(&pool, &rows).await;
    let mails: Vec<_> = rows
        .into_iter()
        .zip(snippets)
        .map(|(r, preview_snippet)| {
            let mailbox = r
                .try_get::<Option<String>, _>("folder")
                .ok()
                .flatten()
                .unwrap_or_default();
            let mut preview = MailPreview {
                uid_validity: r.try_get::<Option<u32>, _>("uid_validity").ok().flatten(),
                id: r.try_get::<String, _>("uid").unwrap_or_default(),
                message_id: r
                    .try_get::<Option<String>, _>("message_id")
                    .ok()
                    .flatten()
                    .unwrap_or_default(),
                in_reply_to: r
                    .try_get::<Option<String>, _>("in_reply_to")
                    .ok()
                    .flatten()
                    .unwrap_or_default(),
                references: r
                    .try_get::<Option<String>, _>("references_value")
                    .ok()
                    .flatten()
                    .unwrap_or_default(),
                name: r
                    .try_get::<Option<String>, _>("sender_name")
                    .ok()
                    .flatten()
                    .map(|value| decode_header_value(&value))
                    .unwrap_or_default(),
                address: r
                    .try_get::<Option<String>, _>("sender_address")
                    .ok()
                    .flatten()
                    .unwrap_or_default(),
                recipient_to: r
                    .try_get::<Option<String>, _>("recipient_to")
                    .ok()
                    .flatten()
                    .map(|value| decode_header_value(&value))
                    .unwrap_or_default(),
                subject: r
                    .try_get::<Option<String>, _>("subject")
                    .ok()
                    .flatten()
                    .map(|value| decode_header_value(&value))
                    .unwrap_or_default(),
                date: r
                    .try_get::<Option<String>, _>("date_value")
                    .ok()
                    .flatten()
                    .unwrap_or_default(),
                seen: r
                    .try_get::<Option<i64>, _>("seen")
                    .ok()
                    .flatten()
                    .unwrap_or(0)
                    != 0,
                flagged: r
                    .try_get::<Option<i64>, _>("flagged")
                    .ok()
                    .flatten()
                    .unwrap_or(0)
                    != 0,
                size: r
                    .try_get::<Option<i64>, _>("size_bytes")
                    .ok()
                    .flatten()
                    .unwrap_or(0)
                    .max(0) as usize,
                importance: r
                    .try_get::<Option<i64>, _>("importance_value")
                    .ok()
                    .flatten()
                    .unwrap_or(0) as i32,
                content_type: r
                    .try_get::<Option<String>, _>("content_type")
                    .ok()
                    .flatten()
                    .unwrap_or_default(),
                category: r
                    .try_get::<Option<String>, _>("category")
                    .ok()
                    .flatten()
                    .unwrap_or_default(),
                labels: r
                    .try_get::<Option<String>, _>("labels_json")
                    .ok()
                    .flatten()
                    .map(|value| parse_labels_json_value(&value))
                    .unwrap_or_default(),
                preview_snippet,
            };

            merge_mailbox_label_into_preview(&mut preview, &mailbox);

            MailSearchPreview {
                mailbox,
                mail: preview,
            }
        })
        .collect();

    Ok(Json(AdvancedSearchResponse {
        total_count: mails.len(),
        mails,
    }))
}

pub async fn get_local_mail_content(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, uid)): Path<(i64, String)>,
    Query(q): Query<LocalMailListQuery>,
) -> impl IntoResponse {
    let pool = match db::get_user_db_pool(&state._db, account_id).await {
        Ok(p) => p,
        Err(e) => return e.into_response(),
    };

    let row = sqlx::query(
        r#"
        SELECT uid, subject, sender_name, sender_address, date_value, cc_value, bcc_value, plain_body, html_body, raw_rfc822, uid_validity, draft_send_options
        FROM local_mail_cache
        WHERE uid = ? AND folder = ? AND COALESCE(uid_validity, 0) = COALESCE(?, uid_validity, 0)
        "#,
    )
    .bind(&uid)
    .bind(&q.mailbox)
    .bind(q.uid_validity)
    .fetch_optional(&pool)
    .await;

    match row {
        Ok(Some(r)) => {
            let draft_send_options: Option<DraftSendOptions> = r
                .try_get::<Option<String>, _>("draft_send_options")
                .ok()
                .flatten()
                .and_then(|value| serde_json::from_str(&value).ok());
            let cached_bcc = r
                .try_get::<Option<String>, _>("bcc_value")
                .ok()
                .flatten()
                .unwrap_or_default();
            // Only the original headers can supply auth_status and auth_evidence.
            // An empty blob is a body-only cache entry, just like a NULL source.
            if let Some(raw) = r
                .try_get::<Option<Vec<u8>>, _>("raw_rfc822")
                .ok()
                .flatten()
                .filter(|raw| !raw.is_empty())
            {
                let content = if draft_send_options.is_some()
                    || is_drafts_mailbox_name(&q.mailbox)
                    || has_draft_tracking_header(&raw)
                {
                    let mut content =
                        imap_session::parse_mail_content_with_attachment_data(uid, &raw);
                    if content.bcc.is_empty() {
                        content.bcc = cached_bcc;
                    }
                    content.draft_send_options =
                        draft_send_options.or_else(|| draft_send_options_from_raw(&raw));
                    content
                } else {
                    let mut content = imap_session::parse_mail_content(uid.clone(), &raw);
                    let generation = r.try_get::<Option<u32>, _>("uid_validity").ok().flatten();
                    content.html_body = rewrite_inline_attachment_urls(
                        &content,
                        &format!("/api/offline/{account_id}/local-content/{uid}"),
                        &q.mailbox,
                        generation,
                    );
                    content
                };
                return Json(content).into_response();
            }

            let html_body = r.try_get::<Option<String>, _>("html_body").ok().flatten();
            let plain_body = r.try_get::<Option<String>, _>("plain_body").ok().flatten();

            if html_body.is_none() && plain_body.is_none() {
                return (
                    StatusCode::NOT_FOUND,
                    Json(json!({"error":"Mail body not cached offline"})),
                )
                    .into_response();
            }

            let attachments = load_draft_attachments(&pool, &uid)
                .await
                .unwrap_or_default();

            Json(MailContent {
                id: r.try_get::<String, _>("uid").unwrap_or(uid),
                subject: r
                    .try_get::<Option<String>, _>("subject")
                    .ok()
                    .flatten()
                    .map(|value| decode_header_value(&value))
                    .unwrap_or_default(),
                from_name: r
                    .try_get::<Option<String>, _>("sender_name")
                    .ok()
                    .flatten()
                    .map(|value| decode_header_value(&value))
                    .unwrap_or_default(),
                from_address: r
                    .try_get::<Option<String>, _>("sender_address")
                    .ok()
                    .flatten()
                    .unwrap_or_default(),
                cc: r
                    .try_get::<Option<String>, _>("cc_value")
                    .ok()
                    .flatten()
                    .map(|value| decode_header_value(&value))
                    .unwrap_or_default(),
                bcc: decode_header_value(&cached_bcc),
                date: r
                    .try_get::<Option<String>, _>("date_value")
                    .ok()
                    .flatten()
                    .unwrap_or_default(),
                html_body: html_body.unwrap_or_default(),
                plain_body: plain_body.unwrap_or_default(),
                attachments,
                list_unsubscribe: None,
                auth_status: None,
                draft_send_options,
            })
            .into_response()
        }
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(json!({"error":"Mail not found"})),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"error": format!("DB error: {e}")})),
        )
            .into_response(),
    }
}

#[derive(serde::Serialize)]
struct InlinePrefetchResponse {
    html_body: String,
    cached_count: usize,
}

fn build_inline_cid_attachment_map(
    content_path: &str,
    mailbox: &str,
    generation: Option<u32>,
    attachments: &[crate::mail_models::AttachmentInfo],
) -> std::collections::HashMap<String, String> {
    let encoded_mailbox = percent_encode_filename(mailbox);
    attachments
        .iter()
        .filter_map(|attachment| {
            let content_id = attachment
                .content_id
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())?;
            Some((
                format!("cid:{}", content_id),
                format!(
                    "{content_path}/attachments/{}?mailbox={}&uid_validity={}",
                    attachment.id,
                    encoded_mailbox,
                    generation.unwrap_or(0),
                ),
            ))
        })
        .collect()
}

pub(crate) fn rewrite_inline_attachment_urls(
    content: &MailContent,
    content_path: &str,
    mailbox: &str,
    generation: Option<u32>,
) -> String {
    let attachments =
        build_inline_cid_attachment_map(content_path, mailbox, generation, &content.attachments);
    rewrite_html_inline_image_srcs(&content.html_body, &attachments)
}

pub async fn prefetch_local_inline_assets(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, uid)): Path<(i64, String)>,
    Query(q): Query<LocalMailListQuery>,
) -> impl IntoResponse {
    let pool = match db::get_user_db_pool(&state._db, account_id).await {
        Ok(p) => p,
        Err(e) => return e.into_response(),
    };

    let row = sqlx::query(
        "SELECT html_body, raw_rfc822, uid_validity FROM local_mail_cache WHERE uid = ? AND folder = ? AND COALESCE(uid_validity, 0) = COALESCE(?, uid_validity, 0)",
    )
    .bind(&uid)
    .bind(&q.mailbox)
    .bind(q.uid_validity)
    .fetch_optional(&pool)
    .await;

    let Ok(Some(row)) = row else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({"error":"Mail not found in offline cache"})),
        )
            .into_response();
    };

    let html = row
        .try_get::<Option<String>, _>("html_body")
        .ok()
        .flatten()
        .unwrap_or_default();
    let raw = row
        .try_get::<Option<Vec<u8>>, _>("raw_rfc822")
        .ok()
        .flatten();
    if html.is_empty() {
        return Json(InlinePrefetchResponse {
            html_body: html,
            cached_count: 0,
        })
        .into_response();
    }

    let generation = row.get::<Option<u32>, _>("uid_validity");
    let cid_to_attachment = raw
        .as_deref()
        .map(|raw_bytes| {
            let content = imap_session::parse_mail_content(uid.clone(), raw_bytes);
            build_inline_cid_attachment_map(
                &format!("/api/offline/{account_id}/local-content/{uid}"),
                &q.mailbox,
                generation,
                &content.attachments,
            )
        })
        .unwrap_or_default();
    let rewritten = rewrite_html_inline_image_srcs(&html, &cid_to_attachment);

    if rewritten != html {
        let _ = sqlx::query(
            "UPDATE local_mail_cache SET html_body = ?, updated_at = CURRENT_TIMESTAMP WHERE uid = ? AND folder = ? AND uid_validity IS ? AND html_body IS ?",
        )
        .bind(&rewritten)
        .bind(&uid)
        .bind(&q.mailbox)
        .bind(generation)
        .bind(&html)
        .execute(&pool)
        .await;
    }

    Json(InlinePrefetchResponse {
        html_body: rewritten,
        cached_count: cid_to_attachment.len(),
    })
    .into_response()
}

pub async fn download_local_attachment(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, uid, attachment_index)): Path<(i64, String, usize)>,
    Query(q): Query<LocalMailListQuery>,
) -> impl IntoResponse {
    let pool = match db::get_user_db_pool(&state._db, account_id).await {
        Ok(p) => p,
        Err(e) => return e.into_response(),
    };

    let row =
        match sqlx::query("SELECT raw_rfc822 FROM local_mail_cache WHERE uid = ? AND folder = ? AND COALESCE(uid_validity, 0) = COALESCE(?, uid_validity, 0)")
            .bind(&uid)
            .bind(&q.mailbox)
            .bind(q.uid_validity)
            .fetch_optional(&pool)
            .await
        {
            Ok(row) => row,
            Err(e) => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({"error": format!("DB error: {e}")})),
                )
                    .into_response()
            }
        };

    let Some(row) = row else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({"error":"Attachment not cached offline"})),
        )
            .into_response();
    };

    let raw = row
        .try_get::<Option<Vec<u8>>, _>("raw_rfc822")
        .ok()
        .flatten();

    let Some(raw) = raw else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({"error":"Attachment not cached offline"})),
        )
            .into_response();
    };

    if let Some((info, data)) = imap_session::find_attachment_bytes(&raw, attachment_index) {
        let disposition = crate::http_headers::attachment_disposition(&info.filename);
        return Response::builder()
            .status(StatusCode::OK)
            .header(
                CONTENT_TYPE,
                crate::http_headers::safe_content_type(&info.content_type),
            )
            .header(CONTENT_LENGTH, data.len().to_string())
            .header(CONTENT_DISPOSITION, disposition)
            .body(Body::from(data))
            .unwrap_or_else(|_| {
                Response::builder()
                    .status(StatusCode::INTERNAL_SERVER_ERROR)
                    .body(Body::empty())
                    .unwrap()
            })
            .into_response();
    }

    (
        StatusCode::NOT_FOUND,
        Json(json!({"error":"Attachment not found"})),
    )
        .into_response()
}

pub async fn get_local_mail_raw(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, uid)): Path<(i64, String)>,
    Query(q): Query<LocalMailListQuery>,
) -> impl IntoResponse {
    let pool = match db::get_user_db_pool(&state._db, account_id).await {
        Ok(p) => p,
        Err(e) => return e.into_response(),
    };

    let row =
        match sqlx::query("SELECT raw_rfc822 FROM local_mail_cache WHERE uid = ? AND folder = ? AND COALESCE(uid_validity, 0) = COALESCE(?, uid_validity, 0)")
            .bind(&uid)
            .bind(&q.mailbox)
            .bind(q.uid_validity)
            .fetch_optional(&pool)
            .await
        {
            Ok(row) => row,
            Err(e) => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({"error": format!("DB error: {e}")})),
                )
                    .into_response()
            }
        };

    let Some(row) = row else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({"error":"Mail not found in offline cache"})),
        )
            .into_response();
    };

    let raw = row
        .try_get::<Option<Vec<u8>>, _>("raw_rfc822")
        .ok()
        .flatten();

    let Some(raw_bytes) = raw else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({"error":"Raw mail not cached offline"})),
        )
            .into_response();
    };

    let file_name = if uid.trim().is_empty() {
        "message.msg".to_string()
    } else {
        format!("{uid}.msg")
    };
    let disposition = crate::http_headers::attachment_disposition(&file_name);

    Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, "application/vnd.ms-outlook")
        .header(CONTENT_LENGTH, raw_bytes.len().to_string())
        .header(CONTENT_DISPOSITION, disposition)
        .body(Body::from(raw_bytes))
        .unwrap_or_else(|_| {
            Response::builder()
                .status(StatusCode::INTERNAL_SERVER_ERROR)
                .body(Body::empty())
                .unwrap()
        })
        .into_response()
}

fn parse_reply_seed_from_raw(raw: &[u8]) -> serde_json::Value {
    let mut message_id = String::new();
    let mut references = String::new();
    let mut in_reply_to = String::new();
    let mut reply_to = String::new();

    if let Ok(parsed) = imap_session::parse_bounded_mime(raw) {
        let headers = parsed.get_headers();
        message_id = headers
            .get_first_value("Message-ID")
            .unwrap_or_default()
            .trim()
            .to_string();
        references = headers
            .get_first_value("References")
            .unwrap_or_default()
            .trim()
            .to_string();
        in_reply_to = headers
            .get_first_value("In-Reply-To")
            .unwrap_or_default()
            .trim()
            .to_string();
        reply_to = headers
            .get_first_value("Reply-To")
            .unwrap_or_default()
            .trim()
            .to_string();
    }

    json!({
        "message_id": message_id,
        "references": references,
        "in_reply_to": in_reply_to,
        "reply_to": reply_to,
    })
}

pub async fn get_local_reply_seed(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, uid)): Path<(i64, String)>,
    Query(q): Query<LocalMailListQuery>,
) -> impl IntoResponse {
    let pool = match db::get_user_db_pool(&state._db, account_id).await {
        Ok(p) => p,
        Err(e) => return e.into_response(),
    };

    let cached_raw: Option<Vec<u8>> =
        sqlx::query_scalar("SELECT raw_rfc822 FROM local_mail_cache WHERE uid = ? AND folder = ? AND COALESCE(uid_validity, 0) = COALESCE(?, uid_validity, 0)")
            .bind(&uid)
            .bind(&q.mailbox)
            .bind(q.uid_validity)
            .fetch_optional(&pool)
            .await
            .ok()
            .flatten()
            .flatten();

    let mut raw = cached_raw;
    if raw.is_none() {
        let _ = ensure_imap_connected(&state._db, &state.imap, account_id).await;
        raw = imap_session::fetch_mail_raw_in_mailbox(
            &state.imap,
            account_id,
            &q.mailbox,
            &uid,
            q.uid_validity,
        );
    }

    let Some(raw_bytes) = raw else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({"error":"Raw mail not cached offline"})),
        )
            .into_response();
    };

    Json(parse_reply_seed_from_raw(&raw_bytes)).into_response()
}

pub async fn get_inline_asset(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, asset_id)): Path<(i64, String)>,
) -> impl IntoResponse {
    let pool = match db::get_user_db_pool(&state._db, account_id).await {
        Ok(p) => p,
        Err(e) => return e.into_response(),
    };

    let row =
        match sqlx::query("SELECT content_type, body FROM inline_asset_cache WHERE asset_id = ?")
            .bind(&asset_id)
            .fetch_optional(&pool)
            .await
        {
            Ok(r) => r,
            Err(e) => return AppError::from(e).into_response(),
        };

    let Some(row) = row else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({"error":"Inline asset not cached"})),
        )
            .into_response();
    };

    let content_type = row
        .try_get::<String, _>("content_type")
        .unwrap_or_else(|_| "application/octet-stream".to_string());
    if !content_type.to_ascii_lowercase().starts_with("image/") {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({"error":"Unsupported inline asset type"})),
        )
            .into_response();
    }

    let body: Vec<u8> = row.try_get::<Vec<u8>, _>("body").unwrap_or_default();

    Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, content_type)
        .header(CONTENT_LENGTH, body.len().to_string())
        .body(Body::from(body))
        .unwrap_or_else(|_| {
            Response::builder()
                .status(StatusCode::INTERNAL_SERVER_ERROR)
                .body(Body::empty())
                .unwrap()
        })
        .into_response()
}

pub async fn save_offline_setup(
    app_state: &Arc<AppState>,
    account_id: i64,
    offline: Option<OfflineSetupPayload>,
) -> Result<(), AppError> {
    let setup = offline.unwrap_or(OfflineSetupPayload {
        enabled: true,
        download_rules: vec![DownloadRuleInput {
            node_path: "INBOX".to_string(),
            node_type: "folder".to_string(),
            rule_type: "include_prefix".to_string(),
            source: "user".to_string(),
        }],
        initial_sync_policy: InitialSyncPolicyInput {
            mode: "all".to_string(),
            value: None,
        },
        cache_raw_rfc822: true,
    });

    let pool = db::get_user_db_pool(app_state, account_id).await?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;

    sqlx::query(
        r#"
        INSERT INTO offline_config (id, enabled, initial_sync_mode, initial_sync_value, cache_raw_rfc822, updated_at)
        VALUES (1, ?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(id) DO UPDATE SET
            enabled = excluded.enabled,
            initial_sync_mode = excluded.initial_sync_mode,
            initial_sync_value = excluded.initial_sync_value,
            cache_raw_rfc822 = excluded.cache_raw_rfc822,
            updated_at = CURRENT_TIMESTAMP
        "#,
    )
    .bind(setup.enabled as i64)
    .bind(&setup.initial_sync_policy.mode)
    .bind(setup.initial_sync_policy.value)
    .bind(setup.cache_raw_rfc822 as i64)
    .execute(&mut *tx)
    .await?;

    apply_download_rules(&mut tx, &setup.download_rules).await?;

    tx.commit().await?;
    Ok(())
}

/// Brings `download_mails` in line with `rules` by diff, inside the caller's
/// transaction: rules no longer wanted are deactivated, wanted ones are
/// reactivated or inserted, and unchanged rows are left alone. A rule is
/// identified by (node_path, node_type, rule_type), never by `is_active`.
async fn apply_download_rules(
    tx: &mut sqlx::SqliteConnection,
    rules: &[DownloadRuleInput],
) -> Result<(), sqlx::Error> {
    type RuleKey = (String, String, String);
    let mut wanted: std::collections::BTreeMap<RuleKey, &str> = Default::default();
    for rule in rules {
        wanted.insert(
            (
                rule.node_path.clone(),
                rule.node_type.clone(),
                rule.rule_type.clone(),
            ),
            rule.source.as_str(),
        );
    }

    let existing = sqlx::query_as::<_, (i64, String, String, String, String, bool)>(
        "SELECT id, node_path, node_type, rule_type, source, COALESCE(is_active, 0) FROM download_mails",
    )
    .fetch_all(&mut *tx)
    .await?;

    for (id, node_path, node_type, rule_type, source, is_active) in existing {
        let key = (node_path, node_type, rule_type);
        match wanted.remove(&key) {
            Some(wanted_source) if !is_active || source != wanted_source => {
                sqlx::query(
                    "UPDATE download_mails SET is_active = 1, source = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                )
                .bind(wanted_source)
                .bind(id)
                .execute(&mut *tx)
                .await?;
            }
            Some(_) => {}
            None if is_active => {
                sqlx::query(
                    "UPDATE download_mails SET is_active = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                )
                .bind(id)
                .execute(&mut *tx)
                .await?;
            }
            None => {}
        }
    }

    for ((node_path, node_type, rule_type), source) in wanted {
        sqlx::query(
            r#"
            INSERT INTO download_mails (node_path, node_type, rule_type, source, is_active, created_at, updated_at)
            VALUES (?, ?, ?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
            "#,
        )
        .bind(node_path)
        .bind(node_type)
        .bind(rule_type)
        .bind(source)
        .execute(&mut *tx)
        .await?;
    }
    Ok(())
}

pub async fn get_offline_config(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<OfflineConfigResponse>, AppError> {
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    let row = sqlx::query(
        "SELECT enabled, initial_sync_mode, initial_sync_value, cache_raw_rfc822 FROM offline_config WHERE id = 1",
    )
    .fetch_optional(&pool)
    .await?;

    let (enabled, mode, value, cache_raw_rfc822) = if let Some(r) = row {
        (
            r.try_get::<Option<i64>, _>("enabled")
                .ok()
                .flatten()
                .unwrap_or(1)
                != 0,
            r.try_get::<Option<String>, _>("initial_sync_mode")
                .ok()
                .flatten()
                .unwrap_or_else(|| "all".to_string()),
            r.try_get::<Option<i64>, _>("initial_sync_value")
                .ok()
                .flatten(),
            r.try_get::<Option<i64>, _>("cache_raw_rfc822")
                .ok()
                .flatten()
                .unwrap_or(1)
                != 0,
        )
    } else {
        (true, "all".to_string(), None, true)
    };

    let rules = sqlx::query_as::<_, DownloadRuleRecord>(
        r#"
        SELECT id, node_path, node_type, rule_type, source, is_active, created_at, updated_at
        FROM download_mails
        WHERE is_active = 1
        ORDER BY node_path ASC
        "#,
    )
    .fetch_all(&pool)
    .await?;

    Ok(Json(OfflineConfigResponse {
        enabled,
        initial_sync_policy: InitialSyncPolicyInput { mode, value },
        download_rules: rules,
        cache_raw_rfc822,
    }))
}

pub async fn put_offline_config(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(payload): Json<OfflineSetupPayload>,
) -> Result<Json<OfflineConfigResponse>, AppError> {
    save_offline_setup(&state._db, account_id, Some(payload)).await?;
    get_offline_config(State(state), Path(account_id)).await
}

#[derive(Deserialize)]
pub struct MailSyncSettings {
    interval_minutes: u32,
}

pub async fn put_mail_sync_settings(
    State(state): State<Arc<MailAppState>>,
    Json(settings): Json<MailSyncSettings>,
) -> Result<StatusCode, AppError> {
    if settings.interval_minutes > 60 {
        return Err(AppError::BadRequest(
            "The sync interval must be between 0 and 60 minutes.".into(),
        ));
    }
    state._db.set_mail_sync_minutes(settings.interval_minutes);
    Ok(StatusCode::NO_CONTENT)
}

/// Offline status plus the account's INBOX IDLE push state. `idle` is absent
/// while no IDLE supervisor runs, such as when background sync is off.
#[derive(Serialize)]
pub struct OfflineStatusWithIdle {
    #[serde(flatten)]
    status: OfflineStatusResponse,
    #[serde(skip_serializing_if = "Option::is_none")]
    idle: Option<imap_idle::IdleStatusSnapshot>,
    pending_body_fetches: i64,
    failed_body_fetches: i64,
}

// Failed rows with neither a retry time nor manual retry permission are
// terminal. Keep scheduled retries from older profiles eligible, too.
const ACTIVE_QUEUE_ACTION: &str =
    "(status != 'failed' OR next_retry_at IS NOT NULL OR manual_retry = 1)";

pub async fn get_offline_status(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<OfflineStatusWithIdle>, AppError> {
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    let (queue_depth, has_due_actions): (i64, bool) = sqlx::query_as(&format!(
        "SELECT COUNT(*), COALESCE(MAX(status = 'processing' OR next_retry_at IS NULL
                                     OR next_retry_at <= CURRENT_TIMESTAMP), 0)
         FROM offline_sync_queue
         WHERE status IN ('pending', 'failed', 'processing') AND {ACTIVE_QUEUE_ACTION}"
    ))
    .fetch_one(&pool)
    .await
    .unwrap_or_default();

    let retryable_failures: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM offline_sync_queue WHERE status IN ('failed', 'dead') AND manual_retry = 1",
    ).fetch_one(&pool).await?;
    let stopped_actions: i64 = sqlx::query_scalar(&format!(
        "SELECT COUNT(*) FROM offline_sync_queue WHERE status = 'dead' OR NOT {ACTIVE_QUEUE_ACTION}"
    ))
    .fetch_one(&pool)
    .await?;

    let status_row = sqlx::query(
        "SELECT sync_status, last_sync_time, smtp_host FROM accounts WHERE account_id = ?",
    )
    .bind(account_id)
    .fetch_optional(&state._db.require_general_pool().await?)
    .await?;

    let (account_syncing, last_sync_at, smtp_reachable) = if let Some(r) = status_row {
        (
            r.try_get::<Option<i64>, _>("sync_status")
                .ok()
                .flatten()
                .unwrap_or(0)
                != 0,
            r.try_get::<Option<String>, _>("last_sync_time")
                .ok()
                .flatten(),
            r.try_get::<Option<String>, _>("smtp_host")
                .ok()
                .flatten()
                .map(|v| !v.is_empty())
                .unwrap_or(false),
        )
    } else {
        (false, None, false)
    };

    let last_error = {
        let row = sqlx::query(
            r#"
            SELECT last_error
            FROM offline_sync_queue
            WHERE status IN ('failed','dead')
            ORDER BY updated_at DESC
            LIMIT 1
            "#,
        )
        .fetch_optional(&pool)
        .await?;
        row.and_then(|r| r.try_get::<Option<String>, _>("last_error").ok().flatten())
    };

    let (pending_body_fetches, failed_body_fetches, body_error) = {
        let mut conn = pool.acquire().await?;
        if has_body_fetch_table(&mut conn).await? {
            sqlx::query_as(
                "SELECT COUNT(*), COALESCE(SUM(item.last_error IS NOT NULL), 0), MAX(item.last_error)
                 FROM offline_body_fetches AS item JOIN local_mail_cache AS cache
                   ON cache.folder = item.folder AND cache.uid_validity = item.uid_validity
                   AND cache.uid = CAST(item.uid AS TEXT)",
            )
            .fetch_one(&mut *conn)
            .await?
        } else {
            (0, 0, None)
        }
    };

    let imap_reachable = imap_session::has_session(&state.imap, account_id);
    let sync_state = if account_syncing || (imap_reachable && has_due_actions) {
        "syncing".to_string()
    } else if imap_reachable {
        "idle".to_string()
    } else {
        "offline".to_string()
    };

    let status = OfflineStatusResponse {
        network_online: true,
        backend_reachable: true,
        imap_reachable,
        smtp_reachable,
        queue_depth,
        retryable_failures,
        stopped_actions,
        sync_state,
        last_sync_at,
        last_error: last_error.or(body_error),
        transfer: get_transfer_snapshot(&state._db, account_id).await,
    };
    Ok(Json(OfflineStatusWithIdle {
        status,
        idle: imap_idle::idle_status(account_id),
        pending_body_fetches,
        failed_body_fetches,
    }))
}

#[derive(Serialize, sqlx::FromRow)]
pub struct OutboxEntry {
    id: i64,
    subject: Option<String>,
    recipients: Option<String>,
    status: String,
    attempt_count: i64,
    next_retry_at: Option<String>,
    last_error: Option<String>,
    retryable: bool,
    scheduled_at: Option<String>,
    can_cancel: bool,
}

pub async fn get_outbox(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<Vec<OutboxEntry>>, AppError> {
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    let rows = sqlx::query_as(
        "SELECT o.id, o.subject, o.to_addrs AS recipients, o.status, o.attempt_count,
                CAST(o.next_retry_at AS TEXT) AS next_retry_at, o.last_error,
                COALESCE(q.manual_retry = 1 AND q.status IN ('failed', 'dead'), 0) AS retryable,
                json_extract(CASE WHEN json_valid(q.payload_json) THEN q.payload_json ELSE '{}' END,
                             '$.scheduled_send_at') AS scheduled_at,
                COALESCE(q.status IN ('pending', 'failed')
                    AND json_type(CASE WHEN json_valid(q.payload_json) THEN q.payload_json ELSE '{}' END,
                                  '$.scheduled_send_at') = 'text', 0) AS can_cancel
         FROM outbox_mails AS o
         LEFT JOIN offline_sync_queue AS q ON q.id = o.queue_id
         WHERE o.status != 'done'
         ORDER BY o.created_at DESC, o.id DESC",
    )
    .fetch_all(&pool)
    .await?;
    Ok(Json(rows))
}

pub async fn cancel_scheduled_send(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, outbox_id)): Path<(i64, i64)>,
) -> Result<Json<serde_json::Value>, AppError> {
    let sync_lock = state.account_sync_lock(account_id).await;
    let _guard = sync_lock.lock().await;
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let result = sqlx::query(
        "DELETE FROM offline_sync_queue
         WHERE id = (SELECT queue_id FROM outbox_mails WHERE id = ?)
           AND action_type = 'send' AND status IN ('pending', 'failed')
           AND json_type(CASE WHEN json_valid(payload_json) THEN payload_json ELSE '{}' END,
                         '$.scheduled_send_at') = 'text'",
    )
    .bind(outbox_id)
    .execute(&mut *tx)
    .await?;
    if result.rows_affected() == 0 {
        return Err(AppError::BadRequest(
            "This scheduled message can no longer be cancelled.".into(),
        ));
    }
    sqlx::query("DELETE FROM outbox_mails WHERE id = ?")
        .bind(outbox_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(json!({ "cancelled": true })))
}

#[derive(Deserialize)]
struct RetryOutboxItem {
    #[serde(alias = "item_id")]
    outbox_id: i64,
    /// Set only after the user confirmed the duplicate-delivery warning.
    #[serde(default)]
    confirm_duplicate_send: bool,
}

pub async fn retry_offline_actions(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    body: Bytes,
) -> Result<Json<serde_json::Value>, AppError> {
    let (outbox_id, confirm_duplicate_send) = if body.is_empty() {
        (None, false)
    } else {
        let item: RetryOutboxItem = serde_json::from_slice(&body)
            .map_err(|_| AppError::BadRequest("A valid outbox item ID is required.".into()))?;
        (Some(item.outbox_id), item.confirm_duplicate_send)
    };
    let sync_lock = state.account_sync_lock(account_id).await;
    let _guard = sync_lock.lock().await;
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(id) = outbox_id {
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM outbox_mails WHERE id = ?)")
                .bind(id)
                .fetch_one(&mut *tx)
                .await?;
        if !exists {
            return Err(AppError::NotFound("Outbox item not found.".into()));
        }
    }
    let result = sqlx::query(
        "UPDATE offline_sync_queue SET status = 'pending', attempt_count = 0, next_retry_at = NULL,
         last_error = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE status IN ('failed', 'dead')
           AND (manual_retry = 1 OR (? = 1 AND action_type = 'send' AND status = 'dead'))
           AND (? IS NULL OR (action_type = 'send'
                AND id = (SELECT queue_id FROM outbox_mails WHERE id = ?)))",
    )
    .bind(confirm_duplicate_send && outbox_id.is_some())
    .bind(outbox_id)
    .bind(outbox_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    let retried = result.rows_affected();
    if confirm_duplicate_send && retried > 0 {
        tracing::warn!(
            account_id,
            outbox_id = ?outbox_id,
            "user confirmed resend of a send whose delivery was uncertain"
        );
    }
    Ok(Json(json!({ "retried": retried })))
}

#[derive(Deserialize)]
struct BulkForwardTarget {
    uid: String,
    mailbox: String,
    uid_validity: u32,
}

async fn queue_bulk_forward(
    pool: &SqlitePool,
    mut payload: serde_json::Value,
) -> Result<OfflineActionResponse, AppError> {
    let targets = payload
        .as_object_mut()
        .and_then(|object| object.remove("targets"))
        .ok_or_else(|| AppError::BadRequest("Forward targets are required.".into()))?;
    let targets: Vec<BulkForwardTarget> = serde_json::from_value(targets).map_err(|_| {
        AppError::BadRequest("Invalid forward targets. Refresh the source mailbox.".into())
    })?;
    if !(2..=50).contains(&targets.len()) {
        return Err(AppError::BadRequest(
            "Select between 2 and 50 messages.".into(),
        ));
    }
    let mut identities = std::collections::HashSet::new();
    for target in &targets {
        let valid_uid = target.uid.parse::<u32>().is_ok_and(|uid| uid > 0);
        if !valid_uid
            || target.mailbox.trim().is_empty()
            || target.uid_validity == 0
            || !identities.insert((
                &target.uid,
                crate::mail_models::mailbox_identity(&target.mailbox),
                target.uid_validity,
            ))
        {
            return Err(AppError::BadRequest(
                "Invalid or duplicate forward target.".into(),
            ));
        }
    }

    let submission_id = offline_submissions::submission_id(&payload);
    if submission_id.is_some() {
        offline_submissions::ensure_table(pool).await?;
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(id) = submission_id.as_deref() {
        if let Some(queued_id) = offline_submissions::claim(&mut tx, id).await? {
            tx.rollback().await?;
            return Ok(queued_response(queued_id));
        }
    }
    let content = payload.to_string();
    let mut queued_id = 0;
    for target in &targets {
        let row = sqlx::query(
            "INSERT INTO offline_sync_queue (action_type, target_uid, target_folder, payload_json, uid_validity)
             VALUES ('forward', ?, ?, ?, ?)",
        )
        .bind(&target.uid)
        .bind(&target.mailbox)
        .bind(&content)
        .bind(target.uid_validity)
        .execute(&mut *tx)
        .await?;
        queued_id = row.last_insert_rowid();
    }
    if let Some(id) = submission_id.as_deref() {
        offline_submissions::record(&mut tx, id, queued_id, None).await?;
    }
    tx.commit().await?;
    Ok(queued_response(queued_id))
}

fn format_scheduled_queue_time(date: DateTime<Utc>) -> Result<String, AppError> {
    let whole = date.with_nanosecond(0).unwrap_or(date);
    let due = if date == whole {
        whole
    } else {
        whole
            .checked_add_signed(Duration::seconds(1))
            .ok_or_else(|| AppError::BadRequest("Invalid scheduled sending time.".into()))?
    };
    Ok(due.format("%Y-%m-%d %H:%M:%S").to_string())
}

pub async fn post_offline_action(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(payload): Json<OfflineActionRequest>,
) -> Result<Json<OfflineActionResponse>, AppError> {
    validate_offline_action_type(&payload.action_type)?;
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    if payload.action_type == "forward_many" {
        return Ok(Json(
            queue_bulk_forward(&pool, payload.payload.unwrap_or_default()).await?,
        ));
    }
    // Explicit deletes from the UI are confirmed. Legacy rows may have
    // been queued by an automatic rule and must use the recoverable path.
    let payload_value = if payload.action_type == "delete" {
        json!({ "permanent": true })
    } else {
        payload.payload.clone().unwrap_or_else(|| json!({}))
    };
    let payload_json = payload_value.to_string();

    if payload.action_type == "save_draft" {
        let send_options: DraftSendOptions = payload_value
            .get("draft_send_options")
            .cloned()
            .map(serde_json::from_value)
            .transpose()
            .map_err(|_| AppError::BadRequest("Invalid draft send options.".into()))?
            .unwrap_or_default();
        if send_options
            .scheduled_send_at
            .as_deref()
            .is_some_and(|value| DateTime::parse_from_rfc3339(value).is_err())
        {
            return Err(AppError::BadRequest(
                "Invalid scheduled sending time.".into(),
            ));
        }
        let sync_lock = state.account_sync_lock(account_id).await;
        let _guard = sync_lock.lock().await;
        let general_pool = state._db.require_general_pool().await?;
        let account_email = sqlx::query_scalar::<_, Option<String>>(
            "SELECT email_address FROM accounts WHERE account_id = ?",
        )
        .bind(account_id)
        .fetch_optional(&general_pool)
        .await?
        .flatten()
        .unwrap_or_default();

        ensure_imap_connected(&state._db, &state.imap, account_id).await?;
        let imap = state.imap.clone();
        let drafts_mailbox = tokio::task::spawn_blocking(move || {
            let mailboxes = imap_session::try_list_mailboxes_detailed(&imap, account_id)?;
            if let Some(mailbox) = resolve_drafts_mailbox_name(&mailboxes) {
                return Ok(mailbox);
            }
            imap_session::create_mailbox(&imap, account_id, "Drafts")?;
            Ok::<_, String>("Drafts".to_string())
        })
        .await
        .map_err(|e| AppError::BadRequest(e.to_string()))?
        .map_err(AppError::BadRequest)?;

        let existing_draft_id = payload_value
            .get("draft_id")
            .and_then(|value| value.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToString::to_string);

        let from_addr = payload_value
            .get("from")
            .and_then(|value| value.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(&account_email)
            .to_string();
        let to_addrs = parse_address_list(&payload_value, "to");
        let cc_addrs = parse_address_list(&payload_value, "cc");
        let bcc_addrs = parse_address_list(&payload_value, "bcc");
        let subject = payload_value
            .get("subject")
            .and_then(|value| value.as_str())
            .unwrap_or_default()
            .to_string();
        let format = parse_send_format(&payload_value);
        let plain_body = payload_value
            .get("body_text")
            .or_else(|| payload_value.get("body"))
            .and_then(|value| value.as_str())
            .unwrap_or_default()
            .to_string();
        let html_body = payload_value
            .get("body_html")
            .or_else(|| payload_value.get("html_body"))
            .and_then(|value| value.as_str())
            .unwrap_or_default()
            .to_string();
        let attachments = parse_send_attachments(&payload_value);
        use sha2::{Digest, Sha256};
        let tracking_key = format!(
            "draft-{}",
            hex::encode(Sha256::digest(payload_json.as_bytes()))
        );
        let previous_attempt: Option<String> =
            sqlx::query_scalar("SELECT folder FROM remote_draft_writes WHERE tracking_key = ?")
                .bind(&tracking_key)
                .fetch_optional(&pool)
                .await?;
        let append_new = previous_attempt.is_none();
        let drafts_mailbox = previous_attempt.unwrap_or(drafts_mailbox);
        let mut draft_headers = vec![(DRAFT_TRACKING_HEADER.to_string(), tracking_key.clone())];
        draft_headers.extend(draft_send_option_headers(&send_options));
        let raw_rfc822 = build_rfc822_draft(OutgoingMessage {
            from: &from_addr,
            to: to_addrs,
            cc: cc_addrs,
            bcc: bcc_addrs,
            subject: &subject,
            format,
            html_body: &html_body,
            plain_body: &plain_body,
            attachments: &attachments,
            raw_headers: &draft_headers,
        })
        .map_err(AppError::BadRequest)?;
        if append_new {
            sqlx::query("INSERT INTO remote_draft_writes(tracking_key, folder) VALUES (?, ?)")
                .bind(&tracking_key)
                .bind(&drafts_mailbox)
                .execute(&pool)
                .await?;
        }
        let imap = state.imap.clone();
        let folder = drafts_mailbox.clone();
        let key = tracking_key.clone();
        let result = tokio::task::spawn_blocking(move || {
            let result = imap_session::append_draft(
                &imap,
                account_id,
                &folder,
                &raw_rfc822,
                &key,
                append_new,
            );
            result.map(|identity| (identity, raw_rfc822))
        })
        .await
        .map_err(|e| AppError::BadRequest(e.to_string()))?;
        let ((draft_uid, generation), raw_rfc822) = match result {
            Ok(result) => result,
            Err(error) => {
                if !error.may_exist {
                    sqlx::query("DELETE FROM remote_draft_writes WHERE tracking_key = ?")
                        .bind(&tracking_key)
                        .execute(&pool)
                        .await?;
                }
                return Err(AppError::BadRequest(error.message));
            }
        };

        record_mailbox_generation(&pool, &drafts_mailbox, generation).await?;
        cache_remote_draft_to_local_cache(
            &pool,
            &drafts_mailbox,
            (&draft_uid, generation),
            &payload_value,
            &account_email,
            &raw_rfc822,
            &send_options,
        )
        .await?;

        if let Some(previous_draft_id) = existing_draft_id {
            if previous_draft_id.starts_with("draft-") {
                let _ = delete_cached_local_draft(&pool, &previous_draft_id).await;
            } else if previous_draft_id != draft_uid
                && payload.uid_validity == Some(generation)
                && payload.target_folder.as_deref() == Some(drafts_mailbox.as_str())
            {
                let imap = state.imap.clone();
                let folder = drafts_mailbox.clone();
                let uid = previous_draft_id.clone();
                let removed = tokio::task::spawn_blocking(move || {
                    imap_session::apply_queued_mail_action(
                        &imap,
                        account_id,
                        &folder,
                        &uid,
                        Some(generation),
                        imap_session::QueuedMailAction::Delete,
                    )
                    .is_ok()
                })
                .await
                .unwrap_or(false);
                if removed {
                    let mut connection = pool.acquire().await?;
                    remove_cached_source(
                        &mut connection,
                        &previous_draft_id,
                        &drafts_mailbox,
                        Some(generation),
                    )
                    .await?;
                }
            }
        }

        sqlx::query("DELETE FROM remote_draft_writes WHERE tracking_key = ?")
            .bind(&tracking_key)
            .execute(&pool)
            .await?;

        return Ok(Json(OfflineActionResponse {
            status: "saved",
            queued_id: draft_uid.parse::<i64>().unwrap_or(0),
            draft_id: Some(draft_uid),
            draft_mailbox: Some(drafts_mailbox),
            draft_uid_validity: Some(generation),
        }));
    }

    // A retry of a submission the server already queued (the first response
    // was lost) must not send the message twice.
    let submission_id = offline_submissions::submission_id(&payload_value);
    if submission_id.is_some() {
        offline_submissions::ensure_table(&pool).await?;
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(id) = submission_id.as_deref() {
        if let Some(queued_id) = offline_submissions::claim(&mut tx, id).await? {
            tx.rollback().await?;
            return Ok(Json(queued_response(queued_id)));
        }
    }

    let outbox_id = if payload.action_type == "send" {
        let format_value = payload
            .payload
            .as_ref()
            .and_then(|p| p.get("format"))
            .and_then(|v| v.as_str())
            .unwrap_or("plain")
            .to_string();
        let from_addr = payload
            .payload
            .as_ref()
            .and_then(|p| p.get("from"))
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let to_addrs = payload
            .payload
            .as_ref()
            .and_then(|p| p.get("to"))
            .map(|v| v.to_string())
            .unwrap_or_else(|| "[]".to_string());
        let cc_addrs = payload
            .payload
            .as_ref()
            .and_then(|p| p.get("cc"))
            .map(|v| v.to_string())
            .unwrap_or_else(|| "[]".to_string());
        let bcc_addrs = payload
            .payload
            .as_ref()
            .and_then(|p| p.get("bcc"))
            .map(|v| v.to_string())
            .unwrap_or_else(|| "[]".to_string());
        let subject = payload
            .payload
            .as_ref()
            .and_then(|p| p.get("subject"))
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let body_text = payload
            .payload
            .as_ref()
            .and_then(|p| p.get("body_text").or_else(|| p.get("body")))
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let body_html = payload
            .payload
            .as_ref()
            .and_then(|p| p.get("body_html").or_else(|| p.get("html_body")))
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let attachments_json = payload
            .payload
            .as_ref()
            .and_then(|p| p.get("attachments"))
            .map(|v| v.to_string())
            .unwrap_or_else(|| "[]".to_string());

        let outbox = sqlx::query(
            r#"
            INSERT INTO outbox_mails (
                from_addr, to_addrs, cc_addrs, bcc_addrs, format_value, subject, body_text, body_html, attachments_json, status
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
            "#,
        )
        .bind(from_addr)
        .bind(to_addrs)
        .bind(cc_addrs)
        .bind(bcc_addrs)
        .bind(format_value)
        .bind(subject)
        .bind(body_text)
        .bind(body_html)
        .bind(attachments_json)
        .execute(&mut *tx)
        .await?;
        Some(outbox.last_insert_rowid())
    } else {
        None
    };

    let answered = parse_post_send_mark_answered(&payload_value);
    let (uid, folder) = if payload.action_type == "send" {
        answered
            .as_ref()
            .map(|(uid, folder)| (Some(uid.as_str()), Some(folder.as_str())))
            .unwrap_or((None, None))
    } else {
        (
            payload.target_uid.as_deref(),
            payload.target_folder.as_deref(),
        )
    };
    let scheduled_send_at = match payload_value.get("scheduled_send_at") {
        Some(value) if payload.action_type == "send" => {
            let date = value
                .as_str()
                .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
                .ok_or_else(|| AppError::BadRequest("Invalid scheduled sending time.".into()))?
                .with_timezone(&Utc);
            if date <= Utc::now() {
                return Err(AppError::BadRequest("Choose a future sending time.".into()));
            }
            Some(format_scheduled_queue_time(date)?)
        }
        _ => None,
    };
    let uid_validity = payload.uid_validity;
    if requires_queued_uid(&payload.action_type)
        && uid_validity.filter(|value| *value > 0).is_none()
    {
        return Err(AppError::BadRequest(
            "Message UIDVALIDITY is unavailable. Refresh the folder and repeat the action.".into(),
        ));
    }

    let res = sqlx::query(
        r#"
        INSERT INTO offline_sync_queue (action_type, target_uid, target_folder, payload_json, uid_validity, status, next_retry_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'pending', ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
        "#,
    )
    .bind(&payload.action_type)
    .bind(&payload.target_uid)
    .bind(&payload.target_folder)
    .bind(payload_json)
    .bind(uid_validity)
    .bind(&scheduled_send_at)
    .execute(&mut *tx)
    .await?;

    if let Some(outbox_id) = outbox_id {
        sqlx::query("UPDATE outbox_mails SET queue_id = ?, next_retry_at = ? WHERE id = ?")
            .bind(res.last_insert_rowid())
            .bind(&scheduled_send_at)
            .bind(outbox_id)
            .execute(&mut *tx)
            .await?;
    }
    if let Some(id) = submission_id.as_deref() {
        offline_submissions::record(&mut tx, id, res.last_insert_rowid(), outbox_id).await?;
    }

    let cached_target = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM local_mail_cache WHERE uid = ? AND folder = ? AND uid_validity = ?)",
    )
    .bind(uid)
    .bind(folder)
    .bind(uid_validity)
    .fetch_one(&mut *tx)
    .await?;
    if cached_target {
        apply_local_action_side_effects(
            &mut tx,
            &payload.action_type,
            payload.target_uid.as_deref(),
            payload.target_folder.as_deref(),
            &payload_value,
        )
        .await?;
    }
    tx.commit().await?;

    Ok(Json(queued_response(res.last_insert_rowid())))
}

fn queued_response(queued_id: i64) -> OfflineActionResponse {
    OfflineActionResponse {
        status: "queued",
        queued_id,
        draft_id: None,
        draft_mailbox: None,
        draft_uid_validity: None,
    }
}

pub async fn sync_now(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<SyncNowResponse>, AppError> {
    let sync_lock = state.account_sync_lock(account_id).await;
    let Ok(_guard) = sync_lock.try_lock() else {
        return Ok(Json(SyncNowResponse {
            status: "busy",
            processed: 0,
            failed: 0,
        }));
    };
    set_account_sync_status(&state._db, account_id, true).await?;
    let result = sync_now_impl(&state, account_id).await;
    let _ = set_account_sync_status(&state._db, account_id, false).await;
    let (processed, failed) = result?;

    Ok(Json(SyncNowResponse {
        status: "ok",
        processed,
        failed,
    }))
}

async fn sync_now_impl(
    state: &Arc<MailAppState>,
    account_id: i64,
) -> Result<(usize, usize), AppError> {
    let imap_ready = ensure_imap_connected(&state._db, &state.imap, account_id)
        .await
        .is_ok();
    let result = process_queue_once(state, account_id, 200, imap_ready).await;
    set_transfer_sending(&state._db, account_id, None).await;
    let (processed, failed) = result?;
    if imap_ready && imap_session::has_session(&state.imap, account_id) {
        let result = sync_cached_mailboxes(&state._db, &state.imap, account_id).await;
        set_transfer_receiving(&state._db, account_id, None).await;
        result?;
        touch_last_sync_time(&state._db, account_id).await?;
    }
    Ok((processed, failed))
}

// Called while holding the account's sync lock. A previous processor may have
// stopped after the server applied an action but before SQLite recorded it.
async fn recover_interrupted_queue(pool: &SqlitePool) -> Result<(), sqlx::Error> {
    sqlx::query(
        r#"
        UPDATE offline_sync_queue
        SET status = CASE
                WHEN action_type IN ('mark_read', 'mark_unread', 'star', 'unstar', 'label_remove',
                                     'sent_append', 'post_send_answered', 'post_send_forwarded') THEN 'pending'
                ELSE 'dead'
            END,
            last_error = 'Synchronization interrupted; remote outcome not confirmed.',
            next_retry_at = NULL,
            updated_at = CURRENT_TIMESTAMP
        WHERE status = 'processing'
        "#,
    )
    .execute(pool)
    .await?;
    Ok(())
}

async fn discard_superseded_mail_actions(pool: &SqlitePool) -> Result<(), sqlx::Error> {
    sqlx::query(
        r#"
        UPDATE offline_sync_queue AS older
        SET status = 'done', last_error = NULL, next_retry_at = NULL,
            updated_at = CURRENT_TIMESTAMP
        WHERE older.status IN ('pending', 'failed')
          AND older.action_type IN ('mark_read', 'mark_unread', 'star', 'unstar', 'label_add', 'label_remove', 'move')
          AND EXISTS (
              SELECT 1 FROM offline_sync_queue AS newer
              WHERE newer.id > older.id
                AND newer.target_uid = older.target_uid
                AND newer.target_folder = older.target_folder
                AND newer.uid_validity IS older.uid_validity
                AND (
                    (older.action_type IN ('mark_read', 'mark_unread')
                     AND newer.action_type IN ('mark_read', 'mark_unread'))
                    OR
                    (older.action_type IN ('star', 'unstar')
                     AND newer.action_type IN ('star', 'unstar'))
                    OR
                    (older.action_type = 'move' AND newer.action_type IN ('move', 'delete')
                     AND newer.status IN ('pending', 'failed', 'done'))
                    OR
                    (older.action_type IN ('label_add', 'label_remove')
                     AND newer.action_type IN ('label_add', 'label_remove')
                     AND older.action_type <> newer.action_type
                     AND newer.status IN ('pending', 'failed', 'done')
                     AND CASE WHEN json_valid(older.payload_json) AND json_valid(newer.payload_json) THEN
                         json_type(older.payload_json, '$.label') = 'text'
                         AND json_type(newer.payload_json, '$.label') = 'text'
                         AND NULLIF(trim(json_extract(older.payload_json, '$.label')), '') =
                             trim(json_extract(newer.payload_json, '$.label')) COLLATE NOCASE
                     END)
                )
          )
        "#,
    )
    .execute(pool)
    .await?;
    Ok(())
}

fn forward_original_as_eml(style: &str, raw: &[u8]) -> bool {
    style == "eml" || imap_session::mime_part_limit_exceeded(raw)
}

fn requires_queued_uid(action: &str) -> bool {
    matches!(
        action,
        POST_SEND_ANSWERED_ACTION
            | POST_SEND_FORWARDED_ACTION
            | "mark_read"
            | "mark_unread"
            | "star"
            | "unstar"
            | "delete"
            | "move"
            | "label_add"
            | "label_remove"
            | "forward"
    )
}

async fn process_queue_once(
    state: &Arc<MailAppState>,
    account_id: i64,
    limit: usize,
    imap_ready: bool,
) -> Result<(usize, usize), AppError> {
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    recover_interrupted_queue(&pool).await?;
    discard_superseded_mail_actions(&pool).await?;
    offline_submissions::prune_expired(&pool).await?;
    let rows = sqlx::query(&format!(
        r#"
        SELECT id, action_type, target_uid, target_folder, payload_json, attempt_count, uid_validity
        FROM offline_sync_queue
        WHERE status IN ('pending', 'failed')
          AND {ACTIVE_QUEUE_ACTION}
          AND (next_retry_at IS NULL OR next_retry_at <= CURRENT_TIMESTAMP)
          AND (? OR action_type = 'send')
        ORDER BY created_at ASC, id ASC
        LIMIT ?
        "#
    ))
    .bind(imap_ready)
    .bind(limit as i64)
    .fetch_all(&pool)
    .await?;

    let mut processed = 0usize;
    let mut failed = 0usize;
    let mut imap_available = imap_ready;

    let sending_total = rows.len() as i64;
    if sending_total > 0 {
        set_transfer_sending(
            &state._db,
            account_id,
            Some(TransferProgress {
                direction: "sending".to_string(),
                resource: "queue".to_string(),
                mailbox: None,
                total: Some(sending_total),
                done: 0,
                remaining: Some(sending_total),
                detail: Some("offline actions".to_string()),
                updated_at_ms: now_ms(),
            }),
        )
        .await;
    }

    for row in rows {
        let id = row.try_get::<i64, _>("id").unwrap_or_default();
        let action_type = row
            .try_get::<String, _>("action_type")
            .unwrap_or_else(|_| "".to_string());
        if !imap_available && action_type != "send" {
            continue;
        }
        let target_uid = row
            .try_get::<Option<String>, _>("target_uid")
            .ok()
            .flatten()
            .unwrap_or_default();
        let target_folder = row
            .try_get::<Option<String>, _>("target_folder")
            .ok()
            .flatten()
            .unwrap_or_default();
        let payload_json = row
            .try_get::<Option<String>, _>("payload_json")
            .ok()
            .flatten()
            .unwrap_or_else(|| "{}".to_string());
        let attempt_count = row
            .try_get::<Option<i64>, _>("attempt_count")
            .ok()
            .flatten()
            .unwrap_or(0);

        sqlx::query(
            "UPDATE offline_sync_queue SET status = 'processing', manual_retry = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        )
        .bind(id)
        .execute(&pool)
        .await?;

        let mut parsed: serde_json::Value =
            serde_json::from_str(&payload_json).unwrap_or_else(|_| json!({}));
        let action_type = if is_legacy_delete(&action_type, &parsed) {
            let imap = state.imap.clone();
            let mailboxes = tokio::task::spawn_blocking(move || {
                imap_session::list_mailboxes_detailed(&imap, account_id)
            })
            .await
            .unwrap_or_default();
            parsed = json!({ "destination": trash_mailbox(&mailboxes).unwrap_or(&target_folder) });
            "move".to_owned()
        } else {
            action_type
        };
        if matches!(action_type.as_str(), "send" | "forward") {
            let from_hint = match parsed.get("from").and_then(|value| value.as_str()) {
                Some(from) => from.to_string(),
                None => sqlx::query_scalar::<_, Option<String>>(
                    "SELECT email_address FROM accounts WHERE account_id = ?",
                )
                .bind(account_id)
                .fetch_optional(&state._db.require_general_pool().await?)
                .await?
                .flatten()
                .unwrap_or_default(),
            };
            if stamp_stable_message_id(&mut parsed, &from_hint) {
                // Persist the identifier before SMTP so every attempt and the
                // Sent copy share it.
                sqlx::query("UPDATE offline_sync_queue SET payload_json = ? WHERE id = ?")
                    .bind(parsed.to_string())
                    .bind(id)
                    .execute(&pool)
                    .await?;
            }
        }
        let parsed = parsed;
        let mut post_send: Option<PostSendFollowUps> = None;

        use imap_session::QueuedMailAction;
        let uid_validity = row.try_get::<Option<u32>, _>("uid_validity")?;
        let mut remote_outcome_uncertain = false;
        let mut smtp_unavailable = false;
        let mut smtp_rejection_is_permanent = None;
        let apply = |action: QueuedMailAction| {
            let imap = state.imap.clone();
            let folder = target_folder.clone();
            let uid = target_uid.clone();
            async move {
                tokio::task::spawn_blocking(move || {
                    imap_session::apply_queued_mail_action(
                        &imap,
                        account_id,
                        &folder,
                        &uid,
                        uid_validity,
                        action,
                    )
                })
                .await
                .unwrap_or_else(|error| {
                    Err(imap_session::QueuedMailError {
                        message: error.to_string(),
                        retryable: false,
                    })
                })
            }
        };
        let mut classify_imap_error = |error: imap_session::QueuedMailError| {
            remote_outcome_uncertain = !error.retryable;
            error.message
        };
        let result = if requires_queued_uid(&action_type)
            && uid_validity.filter(|value| *value > 0).is_none()
        {
            remote_outcome_uncertain = true;
            Err(
                "Queued message has no UIDVALIDITY. Refresh the folder and repeat the action."
                    .into(),
            )
        } else if is_removed_flag_action(action_type.as_str()) {
            Ok(())
        } else {
            match action_type.as_str() {
                "mark_read" => apply(QueuedMailAction::Seen(true))
                    .await
                    .map_err(&mut classify_imap_error),
                "mark_unread" => apply(QueuedMailAction::Seen(false))
                    .await
                    .map_err(&mut classify_imap_error),
                "star" | "unstar" => apply(QueuedMailAction::Flagged(action_type == "star"))
                    .await
                    .map_err(&mut classify_imap_error),
                "delete" => apply(QueuedMailAction::Delete)
                    .await
                    .map_err(&mut classify_imap_error),
                "move" => {
                    let destination = parsed
                        .get("destination")
                        .and_then(|value| value.as_str())
                        .unwrap_or(&target_folder);
                    if crate::mail_models::mailbox_identity(destination)
                        == crate::mail_models::mailbox_identity(&target_folder)
                    {
                        Ok(())
                    } else {
                        apply(QueuedMailAction::Move(destination.to_owned()))
                            .await
                            .map_err(&mut classify_imap_error)
                    }
                }
                "label_add" | "label_remove" => {
                    let label = parsed
                        .get("label")
                        .and_then(|value| value.as_str())
                        .unwrap_or_default();
                    apply(QueuedMailAction::Label(
                        label.to_owned(),
                        action_type == "label_add",
                    ))
                    .await
                    .map_err(&mut classify_imap_error)
                }
                SENT_APPEND_ACTION => {
                    let message_id = parsed
                        .get("message_id")
                        .and_then(|value| value.as_str())
                        .unwrap_or_default()
                        .to_owned();
                    match parsed
                        .get("raw_base64")
                        .and_then(|value| value.as_str())
                        .map(|value| BASE64_STANDARD.decode(value))
                    {
                        Some(Ok(raw)) => {
                            let imap = state.imap.clone();
                            tokio::task::spawn_blocking(move || {
                                imap_session::append_sent_copy(&imap, account_id, &raw, &message_id)
                            })
                            .await
                            .unwrap_or_else(|error| {
                                Err(imap_session::QueuedMailError {
                                    message: error.to_string(),
                                    retryable: true,
                                })
                            })
                            .map(|_| ())
                            .map_err(&mut classify_imap_error)
                        }
                        _ => {
                            remote_outcome_uncertain = true;
                            Err("The Sent copy is unreadable.".to_string())
                        }
                    }
                }
                POST_SEND_ANSWERED_ACTION => apply(QueuedMailAction::Answered)
                    .await
                    .map_err(&mut classify_imap_error),
                POST_SEND_FORWARDED_ACTION => apply(QueuedMailAction::Forwarded)
                    .await
                    .map_err(&mut classify_imap_error),
                "send" => {
                    let account_config =
                        load_smtp_config(&state._db.require_general_pool().await?, account_id)
                            .await?;

                    if let Some(SmtpAccountConfig {
                        email,
                        password,
                        smtp_host,
                        smtp_port,
                        ssl_mode,
                        provider_type,
                    }) = account_config
                    {
                        if smtp_host.is_empty()
                            || (password.is_empty() && !crate::oauth::uses_xoauth2(&provider_type))
                        {
                            Err("Missing SMTP configuration for account".to_string())
                        } else {
                            let from = parsed
                                .get("from")
                                .and_then(|v| v.as_str())
                                .unwrap_or(&email);
                            let to: Vec<String> = parsed
                                .get("to")
                                .and_then(|v| v.as_array())
                                .map(|a| {
                                    a.iter()
                                        .filter_map(|v| v.as_str().map(|s| s.to_string()))
                                        .collect()
                                })
                                .unwrap_or_default();
                            let cc: Vec<String> = parsed
                                .get("cc")
                                .and_then(|v| v.as_array())
                                .map(|a| {
                                    a.iter()
                                        .filter_map(|v| v.as_str().map(|s| s.to_string()))
                                        .collect()
                                })
                                .unwrap_or_default();
                            let bcc: Vec<String> = parsed
                                .get("bcc")
                                .and_then(|v| v.as_array())
                                .map(|a| {
                                    a.iter()
                                        .filter_map(|v| v.as_str().map(|s| s.to_string()))
                                        .collect()
                                })
                                .unwrap_or_default();
                            let subject = parsed
                                .get("subject")
                                .and_then(|v| v.as_str())
                                .unwrap_or_default();
                            let format = parse_send_format(&parsed);
                            let html_body = parsed
                                .get("body_html")
                                .or_else(|| parsed.get("html_body"))
                                .and_then(|v| v.as_str())
                                .unwrap_or_default();
                            let plain_body = parsed
                                .get("body_text")
                                .or_else(|| parsed.get("body"))
                                .and_then(|v| v.as_str())
                                .unwrap_or_default();
                            let attachments = parse_send_attachments(&parsed);

                            let mut headers = parse_payload_headers(&parsed);
                            if parsed
                                .get("request_read_receipt")
                                .and_then(|value| value.as_bool())
                                == Some(true)
                                && !from.is_empty()
                                && !from.contains(['\r', '\n'])
                            {
                                headers.retain(|(name, _)| {
                                    !name.eq_ignore_ascii_case("Disposition-Notification-To")
                                });
                                headers
                                    .push(("Disposition-Notification-To".into(), from.to_owned()));
                            }
                            let identity = stable_identity_headers(&parsed);
                            apply_identity_headers(&mut headers, &identity);
                            let sent_copy = build_sent_copy(
                                provider_auto_saves_sent(&provider_type, &smtp_host),
                                &identity,
                                crate::smtp_send::OutgoingMessage {
                                    from,
                                    to: to.clone(),
                                    cc: cc.clone(),
                                    bcc: bcc.clone(),
                                    subject,
                                    format,
                                    html_body,
                                    plain_body,
                                    attachments: &attachments,
                                    raw_headers: &headers,
                                },
                            );
                            match resolve_smtp_secret(
                                state,
                                account_id,
                                &provider_type,
                                password.clone(),
                            )
                            .await
                            {
                                Err(e) => Err(e),
                                Ok((send_secret, use_xoauth2)) => {
                                    match crate::smtp_send::send_mail_with_delivery_receipt(
                                        crate::smtp_send::SmtpServer {
                                            host: &smtp_host,
                                            port: smtp_port,
                                            ssl_mode: &ssl_mode,
                                            email: &email,
                                            password: &send_secret,
                                            xoauth2: use_xoauth2,
                                        },
                                        crate::smtp_send::OutgoingMessage {
                                            from,
                                            to,
                                            cc,
                                            bcc,
                                            subject,
                                            format,
                                            html_body,
                                            plain_body,
                                            attachments: &attachments,
                                            raw_headers: &headers,
                                        },
                                        parsed
                                            .get("request_delivery_receipt")
                                            .and_then(|value| value.as_bool())
                                            == Some(true),
                                    )
                                    .await
                                    {
                                        Ok(()) => {
                                            // No IMAP work here: the acceptance is
                                            // recorded first and the Sent copy and
                                            // \Answered flag run as separate jobs.
                                            post_send = Some(PostSendFollowUps {
                                                sent_copy,
                                                source_flag: parse_post_send_mark_answered(&parsed)
                                                    .map(|(uid, mailbox)| SourceFlag {
                                                        action: POST_SEND_ANSWERED_ACTION,
                                                        uid,
                                                        mailbox,
                                                        uid_validity,
                                                    }),
                                            });
                                            Ok(())
                                        }
                                        Err(err) => {
                                            remote_outcome_uncertain = err.delivery_uncertain;
                                            smtp_unavailable = err.connection_unavailable;
                                            smtp_rejection_is_permanent =
                                                err.rejection.map(|_| err.is_permanent_rejection());
                                            Err(err.message)
                                        }
                                    }
                                }
                            }
                        }
                    } else {
                        Err("Account not found".to_string())
                    }
                }
                "forward" => {
                    if target_uid.trim().is_empty() || target_folder.trim().is_empty() {
                        Ok(()) // nothing to forward
                    } else {
                        let account_config =
                            load_smtp_config(&state._db.require_general_pool().await?, account_id)
                                .await?;

                        if let Some(SmtpAccountConfig {
                            email,
                            password,
                            smtp_host,
                            smtp_port,
                            ssl_mode,
                            provider_type,
                        }) = account_config
                        {
                            if smtp_host.is_empty()
                                || (password.is_empty()
                                    && !crate::oauth::uses_xoauth2(&provider_type))
                                || email.is_empty()
                            {
                                Err("Missing SMTP configuration for account".to_string())
                            } else {
                                let to = parse_address_list(&parsed, "to");
                                let cc = parse_address_list(&parsed, "cc");
                                let bcc = parse_address_list(&parsed, "bcc");
                                if to.is_empty() && cc.is_empty() && bcc.is_empty() {
                                    Err("Forward requires at least one recipient".to_string())
                                } else {
                                    let subject_prefix = parse_subject_prefix(&parsed);
                                    let forward_style = parse_forward_style(&parsed);
                                    let subject_override = parse_optional_subject_override(&parsed);
                                    let intro_format = parse_send_format(&parsed);
                                    let intro_html = parsed
                                        .get("body_html")
                                        .or_else(|| parsed.get("html_body"))
                                        .and_then(|v| v.as_str())
                                        .unwrap_or_default()
                                        .to_string();
                                    let intro_plain = parsed
                                        .get("body_text")
                                        .or_else(|| parsed.get("body"))
                                        .and_then(|v| v.as_str())
                                        .unwrap_or_default()
                                        .to_string();
                                    let extra_attachments = parse_send_attachments(&parsed);

                                    let _ =
                                        ensure_imap_connected(&state._db, &state.imap, account_id)
                                            .await;
                                    let cached_raw = sqlx::query_scalar::<_, Option<Vec<u8>>>(
                                        "SELECT raw_rfc822 FROM local_mail_cache WHERE uid = ? AND folder = ? AND uid_validity = ?",
                                    )
                                    .bind(&target_uid)
                                    .bind(&target_folder)
                                    .bind(uid_validity)
                                    .fetch_optional(&pool)
                                    .await?
                                    .flatten();
                                    let raw = imap_session::fetch_queued_mail_raw(
                                        &state.imap,
                                        account_id,
                                        &target_folder,
                                        &target_uid,
                                        uid_validity,
                                        cached_raw,
                                    );
                                    if let Err(error) = &raw {
                                        remote_outcome_uncertain = !error.retryable;
                                    }
                                    if let Ok(Some(raw_bytes)) = raw {
                                        let (subject, format, html_body, plain_body, attachments) =
                                            if forward_original_as_eml(&forward_style, &raw_bytes) {
                                                let content = imap_session::parse_mail_content(
                                                    target_uid.clone(),
                                                    &raw_bytes,
                                                );
                                                let subject =
                                                    subject_override.clone().unwrap_or_else(|| {
                                                        apply_subject_prefix(
                                                            &subject_prefix,
                                                            &content.subject,
                                                        )
                                                    });
                                                let format = intro_format;
                                                let html_body = intro_html.clone();
                                                let plain_body = if intro_plain.trim().is_empty() {
                                                    "Forwarded message attached.".to_string()
                                                } else {
                                                    intro_plain.clone()
                                                };
                                                let mut base = sanitize_filename_component(
                                                    &format!("{}-{}", target_uid, content.subject),
                                                    80,
                                                );
                                                if base.is_empty() {
                                                    base = "forwarded".to_string();
                                                }
                                                let mut attachments = vec![OutgoingAttachment {
                                                    filename: format!("{base}.eml"),
                                                    content_type: "message/rfc822".to_string(),
                                                    data_base64: BASE64_STANDARD.encode(&raw_bytes),
                                                    disposition:
                                                        OutgoingAttachmentDisposition::Attachment,
                                                    content_id: None,
                                                }];
                                                attachments.extend(extra_attachments.clone());
                                                (
                                                    subject,
                                                    format,
                                                    html_body,
                                                    plain_body,
                                                    attachments,
                                                )
                                            } else {
                                                let prepared = prepare_forward_from_raw(
                                                    &target_uid,
                                                    &raw_bytes,
                                                    &subject_prefix,
                                                );

                                                let subject = subject_override
                                                    .clone()
                                                    .unwrap_or(prepared.subject);
                                                let final_format = if matches!(
                                                    intro_format,
                                                    OutgoingMailFormat::Html
                                                ) || matches!(
                                                    prepared.format,
                                                    OutgoingMailFormat::Html
                                                ) {
                                                    OutgoingMailFormat::Html
                                                } else {
                                                    OutgoingMailFormat::Plain
                                                };

                                                let prepared_plain = prepared.plain_body;
                                                let prepared_html = prepared.html_body;

                                                let plain_body = if intro_plain.trim().is_empty() {
                                                    prepared_plain.clone()
                                                } else {
                                                    format!(
                                                        "{intro_plain}{}{}",
                                                        build_forward_separator_plain(),
                                                        prepared_plain.clone()
                                                    )
                                                };

                                                let forward_html =
                                                    if prepared_html.trim().is_empty() {
                                                        format!(
                                                            "<pre>{}</pre>",
                                                            escape_html_basic(&prepared_plain)
                                                        )
                                                    } else {
                                                        prepared_html
                                                    };
                                                let html_body = if intro_html.trim().is_empty() {
                                                    forward_html
                                                } else {
                                                    format!(
                                                        "{intro_html}{}{}",
                                                        build_forward_separator_html(),
                                                        forward_html
                                                    )
                                                };

                                                let mut attachments = prepared.attachments;
                                                attachments.extend(extra_attachments.clone());
                                                (
                                                    subject,
                                                    final_format,
                                                    html_body,
                                                    plain_body,
                                                    attachments,
                                                )
                                            };

                                        // Ensure any user attachments are appended (already in attachments for both branches via extra_attachments).
                                        // (Keep as-is; the comment is here to clarify intent.)

                                        let identity = stable_identity_headers(&parsed);
                                        let sent_copy = build_sent_copy(
                                            provider_auto_saves_sent(&provider_type, &smtp_host),
                                            &identity,
                                            crate::smtp_send::OutgoingMessage {
                                                from: &email,
                                                to: to.clone(),
                                                cc: cc.clone(),
                                                bcc: bcc.clone(),
                                                subject: &subject,
                                                format,
                                                html_body: &html_body,
                                                plain_body: &plain_body,
                                                attachments: &attachments,
                                                raw_headers: &identity,
                                            },
                                        );
                                        let result = match resolve_smtp_secret(
                                            state,
                                            account_id,
                                            &provider_type,
                                            password.clone(),
                                        )
                                        .await
                                        {
                                            Err(e) => Err(e),
                                            Ok((send_secret, use_xoauth2)) => {
                                                crate::smtp_send::send_mail(
                                                    crate::smtp_send::SmtpServer {
                                                        host: &smtp_host,
                                                        port: smtp_port,
                                                        ssl_mode: &ssl_mode,
                                                        email: &email,
                                                        password: &send_secret,
                                                        xoauth2: use_xoauth2,
                                                    },
                                                    crate::smtp_send::OutgoingMessage {
                                                        from: &email,
                                                        to,
                                                        cc,
                                                        bcc,
                                                        subject: &subject,
                                                        format,
                                                        html_body: &html_body,
                                                        plain_body: &plain_body,
                                                        attachments: &attachments,
                                                        raw_headers: &identity,
                                                    },
                                                )
                                                .await
                                                .map_err(|err| {
                                                    remote_outcome_uncertain =
                                                        err.delivery_uncertain;
                                                    smtp_rejection_is_permanent = err
                                                        .rejection
                                                        .map(|_| err.is_permanent_rejection());
                                                    err.message
                                                })
                                            }
                                        };

                                        if result.is_ok() {
                                            post_send = Some(PostSendFollowUps {
                                                sent_copy,
                                                source_flag: Some(SourceFlag {
                                                    action: POST_SEND_FORWARDED_ACTION,
                                                    uid: target_uid.clone(),
                                                    mailbox: target_folder.clone(),
                                                    uid_validity,
                                                }),
                                            });
                                        }

                                        result
                                    } else {
                                        Err(raw.err().map(|error| error.message).unwrap_or_else(
                                            || {
                                                "Original message is unavailable for forwarding."
                                                    .into()
                                            },
                                        ))
                                    }
                                }
                            }
                        } else {
                            Err("Account not found".to_string())
                        }
                    }
                }
                "forward_bundle" => {
                    Err("Forward bundle is no longer supported".to_string())
                    /*
                    let account_row = sqlx::query(
                        "SELECT email_address, auth_token, smtp_host, smtp_port, ssl_mode, provider_type FROM accounts WHERE account_id = ?",
                    )
                    .bind(account_id)
                    .fetch_optional(&state._db.require_general_pool().await?)
                    .await?;

                    if let Some(row) = account_row {
                        let email = row
                            .try_get::<Option<String>, _>("email_address")
                            .ok()
                            .flatten()
                            .unwrap_or_default();
                        let password = row
                            .try_get::<Option<String>, _>("auth_token")
                            .ok()
                            .flatten()
                            .unwrap_or_default();
                        let smtp_host = row
                            .try_get::<Option<String>, _>("smtp_host")
                            .ok()
                            .flatten()
                            .unwrap_or_default();
                        let smtp_port = row
                            .try_get::<Option<i64>, _>("smtp_port")
                            .ok()
                            .flatten()
                            .unwrap_or(465) as u16;
                        let legacy_ssl_mode = row
                            .try_get::<Option<String>, _>("ssl_mode")
                            .ok()
                            .flatten();
                        let explicit_smtp_ssl_mode = row
                            .try_get::<Option<String>, _>("smtp_ssl_mode")
                            .ok()
                            .flatten();
                        let ssl_mode = crate::imap_client::resolve_smtp_ssl_mode(
                            explicit_smtp_ssl_mode.as_deref(),
                            legacy_ssl_mode.as_deref(),
                            smtp_port,
                        );

                        if smtp_host.is_empty() || password.is_empty() || email.is_empty() {
                            Err("Missing SMTP configuration for account".to_string())
                        } else {
                            let to = parse_address_list(&parsed, "to");
                            let cc = parse_address_list(&parsed, "cc");
                            let bcc = parse_address_list(&parsed, "bcc");
                            if to.is_empty() && cc.is_empty() && bcc.is_empty() {
                                Err("Forward requires at least one recipient".to_string())
                            } else {
                                let targets = parsed
                                    .get("targets")
                                    .and_then(|value| value.as_array())
                                    .map(|items| {
                                        items
                                            .iter()
                                            .filter_map(|item| {
                                                let uid = item.get("uid")?.as_str()?.trim();
                                                let mailbox = item.get("mailbox")?.as_str()?.trim();
                                                if uid.is_empty() || mailbox.is_empty() {
                                                    return None;
                                                }
                                                Some((uid.to_string(), mailbox.to_string()))
                                            })
                                            .collect::<Vec<_>>()
                                    })
                                    .unwrap_or_default();

                                if targets.is_empty() {
                                    Ok(())
                                } else {
                                    let subject_prefix = parse_subject_prefix(&parsed);
                                    let subject = parse_optional_subject_override(&parsed)
                                        .unwrap_or_else(|| build_forward_bundle_default_subject(&subject_prefix, targets.len()));
                                    let format = parse_send_format(&parsed);
                                    let intro_html = parsed
                                        .get("body_html")
                                        .or_else(|| parsed.get("html_body"))
                                        .and_then(|v| v.as_str())
                                        .unwrap_or_default()
                                        .to_string();
                                    let intro_plain = parsed
                                        .get("body_text")
                                        .or_else(|| parsed.get("body"))
                                        .and_then(|v| v.as_str())
                                        .unwrap_or_default()
                                        .to_string();
                                    let extra_attachments = parse_send_attachments(&parsed);

                                    let mut raw_entries: Vec<(String, String, Vec<u8>)> = Vec::new();
                                    let mut fetch_error: Option<String> = None;

                                    for (uid, mailbox) in targets.iter() {
                                        let cached_raw: Option<Vec<u8>> = sqlx::query_scalar(
                                            "SELECT raw_rfc822 FROM local_mail_cache WHERE uid = ? AND folder = ?",
                                        )
                                        .bind(uid)
                                        .bind(mailbox)
                                        .fetch_optional(&pool)
                                        .await?
                                        .flatten();
                                        let raw_was_cached = cached_raw.is_some();

                                        let mut raw = cached_raw;
                                        if raw.is_none() {
                                            let _ = ensure_imap_connected(&state._db, &state.imap, account_id).await;
                                            raw = imap_session::fetch_mail_raw_in_mailbox(
                                                &state.imap,
                                                account_id,
                                                mailbox,
                                                uid,
                                            );
                                        }

                                        let Some(raw_bytes) = raw else {
                                            fetch_error = Some(
                                                "Raw mail not available for forward bundle (not cached offline and IMAP unavailable)"
                                                    .to_string(),
                                            );
                                            break;
                                        };

                                        if !raw_was_cached {
                                            let _ = sqlx::query(
                                                "UPDATE local_mail_cache SET raw_rfc822 = ?, updated_at = CURRENT_TIMESTAMP WHERE uid = ? AND folder = ?",
                                            )
                                            .bind(&raw_bytes)
                                            .bind(uid)
                                            .bind(mailbox)
                                            .execute(&pool)
                                            .await;
                                        }

                                        raw_entries.push((uid.clone(), mailbox.clone(), raw_bytes));
                                    }

                                    if let Some(err) = fetch_error {
                                        Err(err)
                                    } else {
                                        let mut eml_attachments = Vec::new();
                                        let mut used_filenames = std::collections::HashSet::<String>::new();
                                        let mut summary_plain_lines = Vec::new();
                                        let mut summary_html_items = Vec::new();

                                        for (idx, (uid, _mailbox, raw_bytes)) in raw_entries.iter().enumerate() {
                                            let content = imap_session::parse_mail_content(uid.clone(), raw_bytes);
                                            let subject_hint = content.subject.clone();
                                            let date_hint = content.date.clone();
                                            let from_hint = if content.from_name.trim().is_empty() {
                                                content.from_address.clone()
                                            } else {
                                                format!("{} <{}>", content.from_name, content.from_address)
                                            };

                                            summary_plain_lines.push(format!(
                                                "{}. From: {} | Date: {} | Subject: {}",
                                                idx + 1,
                                                from_hint,
                                                date_hint,
                                                subject_hint
                                            ));
                                            summary_html_items.push(format!(
                                                "<li><strong>From:</strong> {}<br><strong>Date:</strong> {}<br><strong>Subject:</strong> {}</li>",
                                                escape_html_basic(&from_hint),
                                                escape_html_basic(&date_hint),
                                                escape_html_basic(&subject_hint),
                                            ));

                                            let mut base = sanitize_filename_component(
                                                &format!("{}-{}-{}-{}", idx + 1, uid, date_hint, subject_hint),
                                                80,
                                            );
                                            if base.is_empty() {
                                                base = format!("forwarded-{}", idx + 1);
                                            }

                                            let mut filename = format!("{base}.eml");
                                            if used_filenames.contains(&filename) {
                                                filename = format!("{base}-{}.eml", idx + 1);
                                            }
                                            used_filenames.insert(filename.clone());

                                            eml_attachments.push(OutgoingAttachment {
                                                filename,
                                                content_type: "message/rfc822".to_string(),
                                                data_base64: BASE64_STANDARD.encode(raw_bytes),
                                                disposition: OutgoingAttachmentDisposition::Attachment,
                                                content_id: None,
                                            });
                                        }

                                        let summary_plain = summary_plain_lines.join("\n");
                                        let summary_html = format!("<ul>{}</ul>", summary_html_items.join("\n"));

                                        let plain_body = if intro_plain.trim().is_empty() {
                                            summary_plain
                                        } else {
                                            format!("{intro_plain}\n\n{summary_plain}")
                                        };
                                        let html_body = if intro_html.trim().is_empty() {
                                            summary_html
                                        } else {
                                            format!("{intro_html}{}{}", build_forward_separator_html(), summary_html)
                                        };

                                        let mut attachments = eml_attachments;
                                        attachments.extend(extra_attachments);

                                        let provider_type = row
                                            .try_get::<Option<String>, _>("provider_type")
                                            .ok()
                                            .flatten()
                                            .unwrap_or_default();
                                        let result = match resolve_smtp_secret(
                                            state,
                                            account_id,
                                            &provider_type,
                                            password.clone(),
                                        )
                                        .await
                                        {
                                            Err(e) => Err(e),
                                            Ok((send_secret, use_xoauth2)) => {
                                                crate::smtp_send::send_mail(
                                                    crate::smtp_send::SmtpServer {
                                                        host: &smtp_host,
                                                        port: smtp_port,
                                                        ssl_mode: &ssl_mode,
                                                        email: &email,
                                                        password: &send_secret,
                                                        xoauth2: use_xoauth2,
                                                    },
                                                    crate::smtp_send::OutgoingMessage {
                                                        from: &email,
                                                        to,
                                                        cc,
                                                        bcc,
                                                        subject: &subject,
                                                        format,
                                                        html_body: &html_body,
                                                        plain_body: &plain_body,
                                                        attachments: &attachments,
                                                        raw_headers: &[],
                                                    },
                                                )
                                                .await
                                            }
                                        };

                                        if result.is_ok() {
                                            let _ = ensure_imap_connected(&state._db, &state.imap, account_id).await;
                                            for (uid, mailbox, _raw_bytes) in raw_entries {
                                                let _ = imap_session::mark_forwarded(
                                                    &state.imap,
                                                    account_id,
                                                    &mailbox,
                                                    &uid,
                                                    true,
                                                );
                                            }
                                        }

                                        result
                                    }
                                }
                            }
                        }
                    } else {
                        Err("Account not found".to_string())
                    }
                    */
                }
                _ => Err(format!("Unsupported action type: {action_type}")),
            }
        };

        if result.is_err()
            && !remote_outcome_uncertain
            && smtp_rejection_is_permanent.is_none()
            && requires_queued_uid(&action_type)
        {
            let imap = state.imap.clone();
            imap_available =
                tokio::task::spawn_blocking(move || imap_session::is_connected(&imap, account_id))
                    .await
                    .unwrap_or(false);
            if !imap_available {
                // Leave retry attempts untouched. A later sync will reconnect
                // before picking up this action again.
                sqlx::query("UPDATE offline_sync_queue SET status = 'pending', updated_at = CURRENT_TIMESTAMP WHERE id = ?")
                    .bind(id).execute(&pool).await?;
                continue;
            }
        }

        if smtp_unavailable {
            if let Err(error) = &result {
                sqlx::query("UPDATE offline_sync_queue SET status = 'pending', last_error = ?,
                    next_retry_at = DATETIME('now', '+1 minute'), updated_at = CURRENT_TIMESTAMP WHERE id = ?")
                    .bind(error).bind(id).execute(&pool).await?;
                continue;
            }
        }
        match result {
            Ok(_) if post_send.is_some() => {
                persist_smtp_acceptance(&pool, id, post_send.take().unwrap_or_default()).await?;
                processed += 1;
            }
            Ok(_) => {
                let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
                if action_type == "delete"
                    || (action_type == "move"
                        && parsed
                            .get("destination")
                            .and_then(|value| value.as_str())
                            .is_some_and(|destination| {
                                crate::mail_models::mailbox_identity(destination)
                                    != crate::mail_models::mailbox_identity(&target_folder)
                            }))
                {
                    remove_cached_source(&mut tx, &target_uid, &target_folder, uid_validity)
                        .await?;
                }
                sqlx::query(
                    r#"
                    UPDATE offline_sync_queue
                    SET status = 'done', last_error = NULL, updated_at = CURRENT_TIMESTAMP
                    WHERE id = ?
                    "#,
                )
                .bind(id)
                .execute(&mut *tx)
                .await?;
                tx.commit().await?;
                processed += 1;
            }
            Err(err_msg) if smtp_rejection_is_permanent == Some(true) => {
                persist_permanent_smtp_failure(&pool, id, attempt_count + 1, &err_msg).await?;
                failed += 1;
            }
            Err(err_msg) => {
                failed += 1;
                let attempts = attempt_count + 1;
                let new_status = if remote_outcome_uncertain || attempts >= 8 {
                    "dead"
                } else {
                    "failed"
                };
                let backoff_secs = if smtp_rejection_is_permanent == Some(false) {
                    smtp_rejection_backoff(account_id, id, attempts)
                } else {
                    i64::pow(2, attempts.min(6) as u32)
                };
                sqlx::query(
                    r#"
                    UPDATE offline_sync_queue
                    SET status = ?,
                        attempt_count = ?,
                        last_error = ?,
                        next_retry_at = CASE WHEN ? = 'failed' THEN DATETIME('now', '+' || ? || ' seconds') END,
                        manual_retry = ?,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = ?
                    "#,
                )
                .bind(new_status)
                .bind(attempts)
                .bind(err_msg)
                .bind(new_status)
                .bind(backoff_secs)
                .bind(!remote_outcome_uncertain)
                .bind(id)
                .execute(&pool)
                .await?;
            }
        }

        let done = (processed + failed) as i64;
        set_transfer_sending(
            &state._db,
            account_id,
            Some(TransferProgress {
                direction: "sending".to_string(),
                resource: "queue".to_string(),
                mailbox: None,
                total: Some(sending_total),
                done,
                remaining: Some((sending_total - done).max(0)),
                detail: Some(action_type.clone()),
                updated_at_ms: now_ms(),
            }),
        )
        .await;
    }

    Ok((processed, failed))
}

pub fn spawn_initial_sync(app_state: Arc<AppState>, account_id: i64) {
    tokio::spawn(async move {
        let _ = set_account_sync_status(&app_state, account_id, true).await;
        if let Err(err) = initial_sync_impl(app_state.clone(), account_id).await {
            tracing::warn!("initial sync failed for account {}: {}", account_id, err);
        }
        let _ = set_account_sync_status(&app_state, account_id, false).await;
    });
}

async fn initial_sync_impl(app_state: Arc<AppState>, account_id: i64) -> Result<(), AppError> {
    let imap_state = Arc::new(ImapState::new());
    ensure_imap_connected(&app_state, &imap_state, account_id).await?;
    sync_cached_mailboxes(&app_state, &imap_state, account_id).await?;
    touch_last_sync_time(&app_state, account_id).await?;

    tokio::task::spawn_blocking({
        let imap_state = imap_state.clone();
        move || imap_session::disconnect(&imap_state, account_id)
    })
    .await
    .ok();

    Ok(())
}

async fn load_account_imap_settings(
    app_state: &Arc<AppState>,
    account_id: i64,
) -> Result<Option<AccountImapSettings>, AppError> {
    let account_row = sqlx::query(
        "SELECT email_address, imap_host, imap_port, auth_token, ssl_mode, provider_type FROM accounts WHERE account_id = ?",
    )
    .bind(account_id)
    .fetch_optional(&app_state.require_general_pool().await?)
    .await?;

    let Some(account_row) = account_row else {
        return Ok(None);
    };

    Ok(Some(AccountImapSettings {
        email: account_row
            .try_get::<Option<String>, _>("email_address")
            .ok()
            .flatten()
            .unwrap_or_default(),
        imap_host: account_row
            .try_get::<Option<String>, _>("imap_host")
            .ok()
            .flatten()
            .unwrap_or_default(),
        imap_port: account_row
            .try_get::<Option<i64>, _>("imap_port")
            .ok()
            .flatten()
            .unwrap_or(143) as u16,
        password: account_row
            .try_get::<Option<String>, _>("auth_token")
            .ok()
            .flatten()
            .unwrap_or_default(),
        ssl_mode: account_row
            .try_get::<Option<String>, _>("ssl_mode")
            .ok()
            .flatten()
            .unwrap_or_else(|| "STARTTLS".to_string()),
        provider_type: account_row
            .try_get::<Option<String>, _>("provider_type")
            .ok()
            .flatten()
            .unwrap_or_default(),
    }))
}

/// Process durable queues for all unlocked accounts, independent of the selected window.
pub(crate) async fn run_mail_workers(state: Arc<MailAppState>) {
    use std::collections::{HashMap, HashSet};
    let mut tasks = tokio::task::JoinSet::new();
    let mut workers: HashMap<i64, tokio::task::AbortHandle> = HashMap::new();
    let mut timer = tokio::time::interval(std::time::Duration::from_secs(10));
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        timer.tick().await;
        while tasks.try_join_next().is_some() {}
        let accounts = match state._db.ready_or_none().await {
            Some(db) => {
                sqlx::query_scalar::<_, i64>("SELECT account_id FROM accounts")
                    .fetch_all(&db.general_pool)
                    .await
            }
            None => Ok(Vec::new()),
        };
        let Ok(accounts) = accounts else { continue };
        let active: HashSet<_> = accounts.into_iter().collect();
        workers.retain(|id, worker| {
            if !active.contains(id) {
                worker.abort();
                return false;
            }
            !worker.is_finished()
        });
        for id in active {
            workers.entry(id).or_insert_with(|| {
                tasks.spawn(run_account_worker(
                    state.clone(),
                    id,
                    std::time::Duration::from_secs(10),
                ))
            });
        }
    }
}

async fn run_account_worker(state: Arc<MailAppState>, account_id: i64, tick: std::time::Duration) {
    use std::{collections::HashMap, time::Duration};
    let mut folders = Vec::new();
    let mut poll_cursor = 0;
    let mut cycle = 0u32;
    let mut last_refresh = HashMap::new();
    let mut last_cache_sync: Option<std::time::Instant> = None;
    // Push for INBOX. Dropping the handle, including when this worker is
    // aborted for a deleted account, cancels the IDLE connection.
    let mut inbox_idle: Option<imap_idle::IdleHandle> = None;
    let mut timer = tokio::time::interval(tick);
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        timer.tick().await;
        let sync_minutes = state._db.mail_sync_minutes();
        if sync_minutes == 0 {
            if let Some(idle) = &inbox_idle {
                idle.cancel();
            }
        }
        let Ok(pool) = db::get_user_db_pool(&state._db, account_id).await else {
            continue;
        };
        let sync_lock = state.account_sync_lock(account_id).await;
        let Ok(_guard) = sync_lock.try_lock() else {
            continue;
        };
        let due: (bool, bool) = sqlx::query_as(&format!(
            "SELECT COALESCE(MAX(action_type = 'send'), 0), COALESCE(MAX(action_type != 'send'), 0)
             FROM offline_sync_queue WHERE status = 'processing' OR
              (status IN ('pending', 'failed') AND {ACTIVE_QUEUE_ACTION}
               AND (next_retry_at IS NULL OR next_retry_at <= CURRENT_TIMESTAMP))"
        ))
        .fetch_one(&pool)
        .await
        .unwrap_or_default();
        if due.0 {
            let result = process_queue_once(&state, account_id, 50, false).await;
            set_transfer_sending(&state._db, account_id, None).await;
            if let Err(error) = result {
                tracing::warn!(account_id, %error, "Background send queue failed");
            }
        }
        if sync_minutes == 0 {
            last_cache_sync = None;
            last_refresh.clear();
            folders.clear();
            poll_cursor = 0;
        }
        let discover = sync_minutes > 0 && cycle.is_multiple_of(12);
        cycle = if sync_minutes == 0 {
            0
        } else {
            cycle.wrapping_add(1)
        };
        let interval = Duration::from_secs(u64::from(sync_minutes) * 60);
        let next_poll =
            |folders: &[String], cursor: usize, last: &HashMap<_, std::time::Instant>| {
                (0..folders.len())
                    .map(|offset| (cursor + offset) % folders.len())
                    .find(|&index| {
                        last.get(&folders[index])
                            .is_none_or(|attempt| attempt.elapsed() >= interval)
                    })
            };
        let mut poll = next_poll(&folders, poll_cursor, &last_refresh);
        let cache_due = last_cache_sync.is_none_or(|last| last.elapsed() >= interval);
        if (due.1 || discover || poll.is_some() || cache_due && !folders.is_empty())
            && ensure_imap_connected(&state._db, &state.imap, account_id)
                .await
                .is_ok()
        {
            if due.1 {
                let result = process_queue_once(&state, account_id, 100, true).await;
                set_transfer_sending(&state._db, account_id, None).await;
                if let Err(error) = result {
                    tracing::warn!(account_id, %error, "Background IMAP queue failed");
                }
            }
            if discover {
                let imap = state.imap.clone();
                if let Ok(entries) = tokio::task::spawn_blocking(move || {
                    imap_session::list_mailboxes_detailed(&imap, account_id)
                })
                .await
                {
                    if !entries.is_empty() {
                        match db::get_user_db_pool(&state._db, account_id).await {
                            Ok(pool) => {
                                if let Err(error) = db::cache_mailbox_entries(&pool, &entries).await
                                {
                                    tracing::warn!(account_id, %error, "Could not cache mailbox roles");
                                }
                            }
                            Err(error) => {
                                tracing::warn!(account_id, %error, "Could not open mailbox role cache")
                            }
                        }
                    }
                    let mut next: Vec<_> = entries
                        .into_iter()
                        .filter(|entry| entry.selectable)
                        .map(|entry| crate::mail_models::mailbox_identity(&entry.name).to_owned())
                        .collect();
                    next.sort_by_key(|mailbox| (mailbox != "INBOX", mailbox.clone()));
                    next.dedup();
                    if !next.is_empty() && folders != next {
                        folders = next;
                        poll_cursor = 0;
                        last_refresh.retain(|mailbox, _| folders.contains(mailbox));
                        poll = next_poll(&folders, poll_cursor, &last_refresh);
                    }
                }
            }
            // Keep one push connection for INBOX. Poll the rest on the
            // authenticated command connection, switching selection with SELECT.
            if folders.first().is_some_and(|mailbox| mailbox == "INBOX") {
                if inbox_idle
                    .as_ref()
                    .is_none_or(imap_idle::IdleHandle::is_finished)
                {
                    inbox_idle = Some(imap_idle::IdleHandle::spawn(
                        account_id,
                        Arc::new(InboxIdleBackend::new(state.clone(), account_id)),
                        imap_idle::IdleConfig::default(),
                        imap_idle::global_registry(),
                    ));
                }
            } else if let Some(idle) = &inbox_idle {
                idle.cancel();
            }
            // Poll even when a provider disables IDLE or limits connections.
            if let Some(index) = poll {
                let mailbox = &folders[index];
                poll_cursor = index + 1;
                // Other folders now receive remote flag changes through polls.
                if let Err(error) =
                    refresh_mailbox(&state, account_id, mailbox, 250, mailbox != "INBOX").await
                {
                    tracing::debug!(account_id, %mailbox, %error, "Background mailbox poll failed");
                }
                last_refresh.insert(mailbox.clone(), std::time::Instant::now());
            }
            if cache_due && !folders.is_empty() {
                if let Err(error) = sync_cached_mailboxes(&state._db, &state.imap, account_id).await
                {
                    tracing::debug!(account_id, %error, "Background offline cache sync failed");
                }
                set_transfer_receiving(&state._db, account_id, None).await;
                last_cache_sync = Some(std::time::Instant::now());
            }
        }
    }
}

/// INBOX push through RFC 2177 IDLE on a dedicated connection, syncing on
/// the account's command connection when the server reports a change.
struct InboxIdleBackend {
    state: Arc<MailAppState>,
    account_id: i64,
    watcher: Arc<ImapState>,
    known_mailbox: std::sync::Mutex<imap_session::IdleMailboxState>,
}

impl InboxIdleBackend {
    fn new(state: Arc<MailAppState>, account_id: i64) -> Self {
        Self {
            state,
            account_id,
            watcher: Arc::new(ImapState::new()),
            known_mailbox: std::sync::Mutex::new(None),
        }
    }

    async fn account_exists(&self) -> Result<bool, AppError> {
        Ok(load_account_imap_settings(&self.state._db, self.account_id)
            .await?
            .is_some())
    }
}

impl imap_idle::IdleBackend for InboxIdleBackend {
    fn connect(&self) -> imap_idle::BoxFuture<'_, Result<(), imap_idle::ConnectError>> {
        use imap_idle::ConnectError;
        Box::pin(async move {
            match self.account_exists().await {
                Ok(true) => {}
                Ok(false) => return Err(ConnectError::Fatal("Account does not exist".into())),
                Err(error) => return Err(ConnectError::Transient(error.to_string())),
            }
            ensure_imap_connected(&self.state._db, &self.watcher, self.account_id)
                .await
                .map_err(|error| ConnectError::Transient(error.to_string()))
        })
    }

    fn wait(&self, refresh: std::time::Duration) -> Result<imap_idle::IdleWait, String> {
        let mut known_mailbox = self
            .known_mailbox
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        imap_session::idle_wait(
            &self.watcher,
            self.account_id,
            "INBOX",
            refresh,
            &mut known_mailbox,
        )
    }

    fn interrupt(&self) {
        imap_session::interrupt(&self.watcher, self.account_id);
    }

    fn disconnect(&self) {
        imap_session::disconnect(&self.watcher, self.account_id);
    }

    fn sync(
        &self,
        mut cancel: tokio::sync::watch::Receiver<bool>,
    ) -> imap_idle::BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let (state, account_id) = (&self.state, self.account_id);
            let lock = state.account_sync_lock(account_id).await;
            let _guard = tokio::select! {
                () = imap_idle::cancelled(&mut cancel) => return Ok(()),
                guard = lock.lock() => guard,
            };
            if imap_idle::is_cancelled(&cancel) {
                return Ok(());
            }
            // Never reopen the database of an account deleted meanwhile.
            if state._db.mail_sync_minutes() == 0
                || !self.account_exists().await.map_err(|e| e.to_string())?
            {
                return Ok(());
            }
            ensure_imap_connected(&state._db, &state.imap, account_id)
                .await
                .map_err(|error| error.to_string())?;
            refresh_mailbox(state, account_id, "INBOX", 250, true)
                .await
                .map(|_| ())
                .map_err(|error| error.to_string())
        })
    }
}

async fn ensure_imap_connected(
    app_state: &Arc<AppState>,
    imap_state: &Arc<ImapState>,
    account_id: i64,
) -> Result<(), AppError> {
    let current = imap_state.clone();
    if tokio::task::spawn_blocking(move || imap_session::is_connected(&current, account_id))
        .await
        .map_err(|e| AppError::BadRequest(e.to_string()))?
    {
        return Ok(());
    }

    let Some(settings) = load_account_imap_settings(app_state, account_id).await? else {
        return Err(AppError::BadRequest("Account does not exist".into()));
    };

    if settings.email.is_empty() || settings.imap_host.is_empty() {
        return Err(AppError::BadRequest(
            "IMAP server settings are missing".into(),
        ));
    }

    let uses_xoauth2 = settings.uses_xoauth2();

    let secret: String = if uses_xoauth2 {
        crate::oauth::access_token_for_account(
            &app_state.require_general_pool().await?,
            account_id,
            &settings.provider_type,
        )
        .await
        .map_err(AppError::BadRequest)?
    } else {
        settings.password.clone()
    };

    if secret.is_empty() {
        return Err(AppError::BadRequest("IMAP credentials are missing".into()));
    }

    let imap_state = imap_state.clone();
    let result = tokio::task::spawn_blocking(move || {
        if uses_xoauth2 {
            imap_session::connect_and_login_xoauth2(
                &imap_state,
                account_id,
                &settings.email,
                &secret,
                &settings.imap_host,
                settings.imap_port,
                &settings.ssl_mode,
            )
        } else {
            imap_session::connect_and_login(
                &imap_state,
                account_id,
                &settings.email,
                &secret,
                &settings.imap_host,
                settings.imap_port,
                &settings.ssl_mode,
            )
        }
    })
    .await
    .unwrap_or_else(|e| Err(format!("Task panic: {e}")));

    result.map_err(|e| AppError::BadRequest(format!("IMAP connect failed: {e}")))?;
    Ok(())
}

async fn sync_cached_mailboxes(
    app_state: &Arc<AppState>,
    imap_state: &Arc<ImapState>,
    account_id: i64,
) -> Result<(), AppError> {
    let user_pool = db::get_user_db_pool(app_state, account_id).await?;
    let (includes, excludes, policy) = load_sync_rules_and_policy(&user_pool).await?;
    if !policy.enabled {
        return Ok(());
    }

    init_body_fetches(&user_pool).await?;

    let mailbox_list = tokio::task::spawn_blocking({
        let imap_state = imap_state.clone();
        move || imap_session::list_mailboxes_detailed(&imap_state, account_id)
    })
    .await
    .unwrap_or_default();

    if let Err(error) = db::cache_mailbox_entries(&user_pool, &mailbox_list).await {
        tracing::warn!(account_id, %error, "Could not cache mailbox roles");
    }
    let selected_mailboxes: Vec<String> = mailbox_list
        .into_iter()
        .filter(|entry| entry.selectable)
        .map(|entry| entry.name)
        .filter(|mailbox| mailbox_is_selected(mailbox, &includes, &excludes))
        .collect();

    for mailbox in &selected_mailboxes {
        upsert_folder_metadata(&user_pool, mailbox).await?;
    }

    if policy.mode == "by_count" {
        let n = policy
            .value
            .unwrap_or(0)
            .max(0)
            .try_into()
            .unwrap_or(0usize);
        if n > 0 && !selected_mailboxes.is_empty() {
            let mut all_checkpoints_zero = true;
            for mailbox in &selected_mailboxes {
                let last_synced_uid: i64 = sqlx::query_scalar(
                    "SELECT last_synced_uid FROM sync_checkpoints WHERE folder_path = ?",
                )
                .bind(mailbox)
                .fetch_optional(&user_pool)
                .await?
                .unwrap_or(0);
                if last_synced_uid > 0 {
                    all_checkpoints_zero = false;
                    break;
                }
            }

            if all_checkpoints_zero {
                initial_sync_global_by_count(
                    app_state,
                    &user_pool,
                    imap_state,
                    account_id,
                    &selected_mailboxes,
                    &policy,
                    n,
                )
                .await?;
                return Ok(());
            }
        }
    }

    for mailbox in selected_mailboxes {
        sync_single_mailbox(
            app_state, &user_pool, imap_state, account_id, &mailbox, &policy,
        )
        .await?;
    }

    Ok(())
}

#[derive(Clone)]
struct MailCandidate {
    mailbox: String,
    uid: u32,
    date_ms: i64,
    generation: u32,
}

async fn initial_sync_global_by_count(
    app_state: &Arc<AppState>,
    pool: &SqlitePool,
    imap_state: &Arc<ImapState>,
    account_id: i64,
    mailboxes: &[String],
    policy: &SyncPolicy,
    limit_total: usize,
) -> Result<(), AppError> {
    let candidate_per_page = limit_total.clamp(50, 200);
    let max_pages = 5usize;

    let mut totals_by_mailbox = std::collections::HashMap::<String, (usize, u32)>::new();
    let mut candidates: Vec<MailCandidate> = Vec::new();

    for page in 1..=max_pages {
        for mailbox in mailboxes {
            let previous = totals_by_mailbox.get(mailbox).copied();
            if previous.is_some_and(|(total, _)| (page - 1) * candidate_per_page >= total) {
                continue;
            }

            let imap_session::MailboxPage {
                generation,
                total,
                previews,
            } = tokio::task::spawn_blocking({
                let imap_state = imap_state.clone();
                let mailbox = mailbox.clone();
                move || {
                    imap_session::fetch_mail_list(
                        &imap_state,
                        account_id,
                        &mailbox,
                        page,
                        candidate_per_page,
                        previous.map(|(_, generation)| generation),
                    )
                }
            })
            .await
            .map_err(|error| AppError::BadRequest(error.to_string()))?
            .map_err(AppError::BadRequest)?;

            if previous.is_none() {
                record_mailbox_generation(pool, mailbox, generation).await?;
            }
            totals_by_mailbox.insert(mailbox.clone(), (total, generation));

            for p in previews {
                let Ok(uid) = p.id.parse::<u32>() else {
                    continue;
                };
                let date_ms = chrono::DateTime::parse_from_rfc2822(&p.date)
                    .map(|dt| dt.timestamp_millis())
                    .unwrap_or(0);
                candidates.push(MailCandidate {
                    mailbox: mailbox.clone(),
                    uid,
                    date_ms,
                    generation,
                });
            }
        }

        if candidates.len() >= limit_total {
            break;
        }
    }

    candidates.sort_by(|a, b| b.date_ms.cmp(&a.date_ms).then_with(|| b.uid.cmp(&a.uid)));
    candidates.truncate(limit_total);

    let mut uids_by_mailbox: std::collections::HashMap<(String, u32), Vec<u32>> =
        std::collections::HashMap::new();
    for c in candidates {
        uids_by_mailbox
            .entry((c.mailbox, c.generation))
            .or_default()
            .push(c.uid);
    }

    // Record all selected headers before starting body transfers. A reset
    // during one folder's transfer must not change the initial Count selection.
    for ((mailbox, generation), uids) in &mut uids_by_mailbox {
        uids.sort_unstable();
        uids.dedup();
        sync_specific_uids(
            app_state,
            pool,
            imap_state,
            account_id,
            mailbox,
            (*generation, uids),
        )
        .await?;
    }
    for ((mailbox, generation), uids) in uids_by_mailbox {
        if !imap_session::has_session(imap_state, account_id) {
            break;
        }
        drain_body_fetches(
            pool,
            imap_state,
            account_id,
            &mailbox,
            generation,
            policy.cache_raw_rfc822,
            uids.len(),
        )
        .await?;
    }

    Ok(())
}

async fn sync_specific_uids(
    app_state: &Arc<AppState>,
    pool: &SqlitePool,
    imap_state: &Arc<ImapState>,
    account_id: i64,
    mailbox: &str,
    selection: (u32, &[u32]),
) -> Result<(), AppError> {
    let (generation, uids) = selection;
    if uids.is_empty() {
        return Ok(());
    }

    let total_new = uids.len() as i64;
    set_transfer_receiving(
        app_state,
        account_id,
        Some(TransferProgress {
            direction: "receiving".to_string(),
            resource: "emails".to_string(),
            mailbox: Some(mailbox.to_string()),
            total: Some(total_new),
            done: 0,
            remaining: Some(total_new),
            detail: Some(format!("{total_new} selected message(s)")),
            updated_at_ms: now_ms(),
        }),
    )
    .await;

    let blocked_rules = sqlx::query_as::<_, crate::models::BlockedSenderRecord>(
        "SELECT id, sender, action_type, target_folder, created_at FROM blocked_senders",
    )
    .fetch_all(pool)
    .await
    .unwrap_or_default();
    let entries = db::cached_mailbox_entries(&mut *pool.acquire().await?).await?;
    let trash = trash_mailbox(&entries);

    let mut done = 0i64;

    for chunk in uids.chunks(50) {
        let chunk_uids: Vec<u32> = chunk.to_vec();
        let chunk_uids_for_fetch = chunk_uids.clone();
        let mails = tokio::task::spawn_blocking({
            let imap_state = imap_state.clone();
            let mailbox = mailbox.to_string();
            move || {
                imap_session::fetch_headers_for_uids(
                    &imap_state,
                    account_id,
                    &mailbox,
                    &chunk_uids_for_fetch,
                    generation,
                )
            }
        })
        .await
        .map_err(|error| AppError::BadRequest(error.to_string()))?
        .map_err(AppError::BadRequest)?;

        let aligned = align_previews_to_uids(&chunk_uids, &mails);
        if aligned.len() != chunk_uids.len()
            || aligned
                .iter()
                .any(|(_, mail)| mail.uid_validity != Some(generation))
        {
            return Err(AppError::BadRequest(
                "Incomplete IMAP headers during initial sync".into(),
            ));
        }
        for (uid, mut mail) in aligned {
            let destination = blocked_rules
                .iter()
                .filter(|rule| mail.address.trim().eq_ignore_ascii_case(rule.sender.trim()))
                .find_map(|rule| blocked_sender_destination(rule, mailbox, trash));

            let uid_str = uid.to_string();
            mail.id = uid_str.clone();

            cache_preview_with_body_work(pool, mailbox, &mail, false).await?;
            if let Some(destination) = destination {
                queue_blocked_sender_move(
                    &mut *pool.acquire().await?,
                    &uid_str,
                    mailbox,
                    mail.uid_validity,
                    destination,
                )
                .await?;
            }
            done += 1;
            set_transfer_receiving(
                app_state,
                account_id,
                Some(TransferProgress {
                    direction: "receiving".to_string(),
                    resource: "emails".to_string(),
                    mailbox: Some(mailbox.to_string()),
                    total: Some(total_new),
                    done,
                    remaining: Some((total_new - done).max(0)),
                    detail: Some("caching message headers".to_string()),
                    updated_at_ms: now_ms(),
                }),
            )
            .await;
        }
    }

    if let Some(last_uid) = uids.last() {
        advance_mailbox_checkpoint(pool, mailbox, generation, *last_uid).await?;
    }

    Ok(())
}

async fn load_sync_rules_and_policy(
    pool: &SqlitePool,
) -> Result<(Vec<String>, Vec<String>, SyncPolicy), AppError> {
    let rules = sqlx::query(
        "SELECT node_path, rule_type FROM download_mails WHERE is_active = 1 ORDER BY id ASC",
    )
    .fetch_all(pool)
    .await?;
    let mut includes = Vec::new();
    let mut excludes = Vec::new();
    for r in rules {
        let path = r.try_get::<String, _>("node_path").unwrap_or_default();
        let rule_type = r.try_get::<String, _>("rule_type").unwrap_or_default();
        if rule_type == "include_prefix" {
            includes.push(path);
        } else if rule_type == "exclude_exact" {
            excludes.push(path);
        }
    }

    if includes.is_empty() {
        includes.push("INBOX".to_string());
    }

    let row = sqlx::query(
        "SELECT enabled, initial_sync_mode, initial_sync_value, cache_raw_rfc822 FROM offline_config WHERE id = 1",
    )
    .fetch_optional(pool)
    .await?;

    let policy = if let Some(r) = row {
        SyncPolicy {
            enabled: r
                .try_get::<Option<i64>, _>("enabled")
                .ok()
                .flatten()
                .unwrap_or(1)
                != 0,
            mode: r
                .try_get::<Option<String>, _>("initial_sync_mode")
                .ok()
                .flatten()
                .unwrap_or_else(|| "all".to_string()),
            value: r
                .try_get::<Option<i64>, _>("initial_sync_value")
                .ok()
                .flatten(),
            cache_raw_rfc822: r
                .try_get::<Option<i64>, _>("cache_raw_rfc822")
                .ok()
                .flatten()
                .unwrap_or(1)
                != 0,
        }
    } else {
        SyncPolicy {
            enabled: true,
            mode: "all".to_string(),
            value: None,
            cache_raw_rfc822: true,
        }
    };

    Ok((includes, excludes, policy))
}

fn mailbox_is_selected(mailbox: &str, includes: &[String], excludes: &[String]) -> bool {
    let included = includes.iter().any(|path| {
        path == "*"
            || mailbox == crate::mail_models::mailbox_identity(path)
            || mailbox.starts_with(&format!("{path}/"))
    });
    let excluded = excludes
        .iter()
        .any(|path| mailbox == crate::mail_models::mailbox_identity(path));
    included && !excluded
}

async fn remove_cached_source(
    db: &mut sqlx::SqliteConnection,
    uid: &str,
    folder: &str,
    uid_validity: Option<u32>,
) -> Result<(), AppError> {
    sqlx::query("DELETE FROM local_mail_cache WHERE uid = ? AND folder = ? AND uid_validity IS ?")
        .bind(uid)
        .bind(folder)
        .bind(uid_validity)
        .execute(db)
        .await?;
    Ok(())
}

pub(crate) async fn apply_local_action_side_effects(
    db: &mut sqlx::SqliteConnection,
    action_type: &str,
    target_uid: Option<&str>,
    target_folder: Option<&str>,
    payload: &serde_json::Value,
) -> Result<(), AppError> {
    let Some(uid) = target_uid.filter(|value| !value.is_empty()) else {
        return Ok(());
    };
    let folder = target_folder.unwrap_or("INBOX");

    match action_type {
        "mark_read" => {
            sqlx::query(
                "UPDATE local_mail_cache SET seen = 1, updated_at = CURRENT_TIMESTAMP WHERE uid = ? AND folder = ?",
            )
            .bind(uid)
            .bind(folder)
            .execute(&mut *db)
            .await?;
        }
        "mark_unread" => {
            sqlx::query(
                "UPDATE local_mail_cache SET seen = 0, updated_at = CURRENT_TIMESTAMP WHERE uid = ? AND folder = ?",
            )
            .bind(uid)
            .bind(folder)
            .execute(&mut *db)
            .await?;
        }
        "star" | "unstar" => {
            sqlx::query(
                "UPDATE local_mail_cache SET flagged = ?, updated_at = CURRENT_TIMESTAMP WHERE uid = ? AND folder = ?",
            )
            .bind(action_type == "star")
            .bind(uid)
            .bind(folder)
            .execute(&mut *db)
            .await?;
        }
        "label_add" | "label_remove" => {
            let Some(label) = payload
                .get("label")
                .and_then(|value| value.as_str())
                .map(str::trim)
                .filter(|value| !value.is_empty())
            else {
                return Ok(());
            };
            let row: Option<(Option<String>, Option<String>)> = sqlx::query_as(
                "SELECT category, labels_json FROM local_mail_cache WHERE uid = ? AND folder = ?",
            )
            .bind(uid)
            .bind(folder)
            .fetch_optional(&mut *db)
            .await?;
            if let Some((category, labels_json)) = row {
                let mutation = compute_local_label_mutation(
                    labels_json.as_deref().unwrap_or("[]"),
                    category.as_deref(),
                    label,
                    action_type == "label_add",
                    folder,
                );
                if mutation.delete_row {
                    sqlx::query("DELETE FROM local_mail_cache WHERE uid = ? AND folder = ?")
                        .bind(uid)
                        .bind(folder)
                        .execute(&mut *db)
                        .await?;
                } else {
                    sqlx::query(
                        "UPDATE local_mail_cache SET category = ?, labels_json = ?, updated_at = CURRENT_TIMESTAMP WHERE uid = ? AND folder = ?",
                    )
                    .bind(mutation.next_category.as_deref())
                    .bind(&mutation.labels_json)
                    .bind(uid)
                    .bind(folder)
                    .execute(&mut *db)
                    .await?;
                }
            }
        }
        _ => {}
    }

    Ok(())
}

async fn upsert_folder_metadata(pool: &SqlitePool, mailbox: &str) -> Result<(), AppError> {
    sqlx::query(
        r#"
        INSERT INTO folders (path_by_name, path_by_id, name, type, is_visible)
        VALUES (?, ?, ?, 'USER', 1)
        ON CONFLICT(path_by_name) DO UPDATE SET name = excluded.name
        "#,
    )
    .bind(mailbox)
    .bind(mailbox)
    .bind(mailbox)
    .execute(pool)
    .await?;

    sqlx::query(
        r#"
        INSERT INTO sync_checkpoints (folder_path, last_synced_uid, last_uid_validity, updated_at)
        VALUES (?, 0, 0, CURRENT_TIMESTAMP)
        ON CONFLICT(folder_path) DO UPDATE SET updated_at = CURRENT_TIMESTAMP
        "#,
    )
    .bind(mailbox)
    .execute(pool)
    .await?;

    Ok(())
}

pub(crate) async fn record_mailbox_generation(
    pool: &SqlitePool,
    mailbox: &str,
    generation: u32,
) -> Result<(), AppError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let updated = sqlx::query(
        r#"
        INSERT INTO sync_checkpoints (folder_path, last_synced_uid, last_uid_validity, updated_at)
        VALUES (?, 0, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(folder_path) DO UPDATE SET
            last_synced_uid = 0,
            last_uid_validity = excluded.last_uid_validity,
            updated_at = CURRENT_TIMESTAMP
        WHERE last_uid_validity IS NOT excluded.last_uid_validity
        "#,
    )
    .bind(mailbox)
    .bind(generation)
    .execute(&mut *tx)
    .await?;
    if updated.rows_affected() > 0 {
        // Unknown-generation rows may include saved drafts. Preserve them until
        // a server preview for the same UID replaces their cached contents.
        sqlx::query(
            "DELETE FROM local_mail_cache
             WHERE (folder = ? OR (? = 'INBOX' AND folder = 'INBOX' COLLATE NOCASE))
               AND uid_validity > 0 AND uid_validity != ?",
        )
        .bind(mailbox)
        .bind(mailbox)
        .bind(generation)
        .execute(&mut *tx)
        .await?;
        if has_body_fetch_table(&mut tx).await? {
            prune_body_fetches(&mut tx, mailbox).await?;
        }
    }
    tx.commit().await?;
    Ok(())
}

async fn advance_mailbox_checkpoint(
    pool: &SqlitePool,
    mailbox: &str,
    generation: u32,
    uid: u32,
) -> Result<(), AppError> {
    sqlx::query(
        "UPDATE sync_checkpoints SET last_synced_uid = ?, updated_at = CURRENT_TIMESTAMP
         WHERE folder_path = ? AND last_uid_validity = ? AND last_synced_uid < ?",
    )
    .bind(uid)
    .bind(mailbox)
    .bind(generation)
    .bind(uid)
    .execute(pool)
    .await?;
    Ok(())
}

async fn sync_single_mailbox(
    app_state: &Arc<AppState>,
    pool: &SqlitePool,
    imap_state: &Arc<ImapState>,
    account_id: i64,
    mailbox: &str,
    policy: &SyncPolicy,
) -> Result<(), AppError> {
    let per_page = 50usize;
    let limit = policy
        .value
        .filter(|_| policy.mode == "by_count")
        .map(|value| value.max(0) as usize);

    let checkpoint = sqlx::query_as::<_, (u32, u32)>(
        "SELECT last_synced_uid, last_uid_validity FROM sync_checkpoints WHERE folder_path = ?",
    )
    .bind(mailbox)
    .fetch_optional(pool)
    .await?
    .unwrap_or_default();

    let (generation, last_synced_uid, new_uids) = tokio::task::spawn_blocking({
        let imap_state = imap_state.clone();
        let mailbox = mailbox.to_string();
        move || imap_session::fetch_new_uids_since(&imap_state, account_id, &mailbox, checkpoint)
    })
    .await
    .map_err(|error| AppError::BadRequest(error.to_string()))?
    .map_err(AppError::BadRequest)?;
    record_mailbox_generation(pool, mailbox, generation).await?;

    let cutoff = if last_synced_uid == 0 {
        policy_cutoff(policy)
    } else {
        None
    };

    let mut uids_to_sync = new_uids;
    if last_synced_uid == 0 {
        if let Some(max_count) = limit {
            uids_to_sync.truncate(max_count);
        }
    } else {
        // Consume incremental UIDs oldest-first so each stored checkpoint
        // describes the portion of the mailbox already visited.
        uids_to_sync.reverse();
    }

    if uids_to_sync.is_empty() {
        tracing::debug!("No new messages for mailbox {mailbox} (checkpoint UID={last_synced_uid})");
        return drain_body_fetches(
            pool,
            imap_state,
            account_id,
            mailbox,
            generation,
            policy.cache_raw_rfc822,
            0,
        )
        .await;
    }

    let total_new = uids_to_sync.len() as i64;
    tracing::info!(
        "Incremental sync: {} new message(s) for {} (since UID {})",
        total_new,
        mailbox,
        last_synced_uid
    );

    set_transfer_receiving(
        app_state,
        account_id,
        Some(TransferProgress {
            direction: "receiving".to_string(),
            resource: "emails".to_string(),
            mailbox: Some(mailbox.to_string()),
            total: Some(total_new),
            done: 0,
            remaining: Some(total_new),
            detail: Some(format!("{total_new} new message(s)")),
            updated_at_ms: now_ms(),
        }),
    )
    .await;

    let blocked_rules = sqlx::query_as::<_, crate::models::BlockedSenderRecord>(
        "SELECT id, sender, action_type, target_folder, created_at FROM blocked_senders",
    )
    .fetch_all(pool)
    .await
    .unwrap_or_default();
    let entries = db::cached_mailbox_entries(&mut *pool.acquire().await?).await?;
    let trash = trash_mailbox(&entries);

    let ingest_eligible = last_synced_uid > 0 && mailbox.eq_ignore_ascii_case("INBOX");

    let mut synced_count = 0usize;
    let mut max_uid_synced: u32 = last_synced_uid;
    let mut consecutive_old = 0;

    'outer: for chunk in uids_to_sync.chunks(per_page) {
        let chunk_uids: Vec<u32> = chunk.to_vec();
        let chunk_uids_for_fetch = chunk_uids.clone();
        let mails = tokio::task::spawn_blocking({
            let imap_state = imap_state.clone();
            let mailbox = mailbox.to_string();
            move || {
                imap_session::fetch_headers_for_uids(
                    &imap_state,
                    account_id,
                    &mailbox,
                    &chunk_uids_for_fetch,
                    generation,
                )
            }
        })
        .await
        .map_err(|error| AppError::BadRequest(error.to_string()))?
        .map_err(AppError::BadRequest)?;

        let aligned = align_previews_to_uids(&chunk_uids, &mails);
        let mut aligned = aligned.into_iter();
        for requested_uid in chunk_uids {
            let Some((uid, mail)) = aligned.next().filter(|(uid, mail)| {
                *uid == requested_uid && mail.uid_validity == Some(generation)
            }) else {
                // The response may be incomplete, or the mailbox may have been
                // replaced between SEARCH and FETCH. Retry from the last safe UID.
                if last_synced_uid == 0 {
                    max_uid_synced = 0;
                }
                break 'outer;
            };
            let is_old = cutoff
                .as_ref()
                .is_some_and(|threshold| mail_date_before_threshold(&mail.date, threshold));
            match day_window_step(&mut consecutive_old, is_old) {
                DayWindowStep::Keep => {}
                DayWindowStep::Skip => {
                    max_uid_synced = bump_max_uid_synced(max_uid_synced, uid);
                    continue;
                }
                DayWindowStep::Stop => break 'outer,
            }

            let destination = blocked_rules
                .iter()
                .filter(|rule| mail.address.trim().eq_ignore_ascii_case(rule.sender.trim()))
                .find_map(|rule| blocked_sender_destination(rule, mailbox, trash));

            max_uid_synced = bump_max_uid_synced(max_uid_synced, uid);
            let uid_str = uid.to_string();
            let mut mail = mail;
            mail.id = uid_str.clone();

            cache_preview_with_body_work(
                pool,
                mailbox,
                &mail,
                ingest_eligible && destination.is_none(),
            )
            .await?;
            if let Some(destination) = destination {
                queue_blocked_sender_move(
                    &mut *pool.acquire().await?,
                    &uid_str,
                    mailbox,
                    mail.uid_validity,
                    destination,
                )
                .await?;
            }

            synced_count += 1;

            set_transfer_receiving(
                app_state,
                account_id,
                Some(TransferProgress {
                    direction: "receiving".to_string(),
                    resource: "emails".to_string(),
                    mailbox: Some(mailbox.to_string()),
                    total: Some(total_new),
                    done: synced_count as i64,
                    remaining: Some((total_new - synced_count as i64).max(0)),
                    detail: Some("caching message headers".to_string()),
                    updated_at_ms: now_ms(),
                }),
            )
            .await;
        }
    }

    if max_uid_synced > last_synced_uid {
        advance_mailbox_checkpoint(pool, mailbox, generation, max_uid_synced).await?;
    }

    drain_body_fetches(
        pool,
        imap_state,
        account_id,
        mailbox,
        generation,
        policy.cache_raw_rfc822,
        synced_count,
    )
    .await?;
    Ok(())
}

fn bump_max_uid_synced(current: u32, processed_uid: u32) -> u32 {
    current.max(processed_uid)
}

// Date headers are sender-controlled and may be out of order by UID.
const DAY_WINDOW_OLD_RUN_LIMIT: usize = 64;

#[derive(Debug, PartialEq, Eq)]
enum DayWindowStep {
    Keep,
    Skip,
    Stop,
}

fn day_window_step(consecutive_old: &mut usize, is_old: bool) -> DayWindowStep {
    if !is_old {
        *consecutive_old = 0;
        return DayWindowStep::Keep;
    }
    *consecutive_old += 1;
    if *consecutive_old >= DAY_WINDOW_OLD_RUN_LIMIT {
        DayWindowStep::Stop
    } else {
        DayWindowStep::Skip
    }
}

fn align_previews_to_uids(chunk_uids: &[u32], previews: &[MailPreview]) -> Vec<(u32, MailPreview)> {
    use std::collections::{HashMap, HashSet};

    if chunk_uids.is_empty() || previews.is_empty() {
        return vec![];
    }

    let uid_set: HashSet<u32> = chunk_uids.iter().copied().collect();
    let mut idx_by_uid: HashMap<u32, usize> = HashMap::new();
    for (idx, preview) in previews.iter().enumerate() {
        if let Ok(uid) = preview.id.parse::<u32>() {
            if uid_set.contains(&uid) {
                idx_by_uid.entry(uid).or_insert(idx);
            }
        }
    }

    chunk_uids
        .iter()
        .copied()
        .filter_map(|uid| {
            idx_by_uid.get(&uid).map(|idx| {
                let mut preview = previews[*idx].clone();
                preview.id = uid.to_string();
                (uid, preview)
            })
        })
        .collect()
}

fn policy_cutoff(policy: &SyncPolicy) -> Option<DateTime<Utc>> {
    if policy.mode != "by_days" {
        return None;
    }
    let days = policy.value.unwrap_or(0);
    if days <= 0 {
        return None;
    }
    // The value is stored unchecked. A window reaching past chrono's range
    // covers all mail, so it means no cutoff rather than a panic.
    Duration::try_days(days).and_then(|window| Utc::now().checked_sub_signed(window))
}

fn mail_date_before_threshold(date_value: &str, threshold: &DateTime<Utc>) -> bool {
    DateTime::parse_from_rfc2822(date_value)
        .map(|value| value.with_timezone(&Utc) < *threshold)
        .unwrap_or(false)
}

pub async fn get_blocked_senders(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<Vec<crate::models::BlockedSenderRecord>>, AppError> {
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    let records = sqlx::query_as::<_, crate::models::BlockedSenderRecord>(
        r#"
        SELECT id, sender, action_type, target_folder, created_at
        FROM blocked_senders
        ORDER BY created_at DESC
        "#,
    )
    .fetch_all(&pool)
    .await?;
    Ok(Json(records))
}

fn is_legacy_delete(action: &str, payload: &serde_json::Value) -> bool {
    action == "delete" && payload.get("permanent").and_then(|value| value.as_bool()) != Some(true)
}

pub(crate) fn trash_mailbox(entries: &[crate::mail_models::MailboxEntry]) -> Option<&str> {
    let selectable = || entries.iter().filter(|entry| entry.selectable);
    selectable()
        .find(|entry| entry.role.as_deref() == Some("trash"))
        .or_else(|| {
            selectable()
                .filter(|entry| entry.role.is_none())
                .find(|entry| {
                    let leaf = entry.name.split(['/', '.']).next_back().unwrap_or_default();
                    matches!(
                        leaf.trim().to_lowercase().as_str(),
                        "trash"
                            | "bin"
                            | "deleted"
                            | "deleted items"
                            | "deleted messages"
                            | "çöp kutusu"
                            | "cop kutusu"
                    )
                })
        })
        .map(|entry| entry.name.as_str())
}

fn blocked_sender_destination<'a>(
    rule: &'a crate::models::BlockedSenderRecord,
    mailbox: &str,
    trash: Option<&'a str>,
) -> Option<&'a str> {
    let destination = match rule.action_type.as_str() {
        "delete" => trash?,
        "move" => rule.target_folder.as_deref()?.trim(),
        _ => return None,
    };
    (!destination.is_empty()
        && crate::mail_models::mailbox_identity(destination)
            != crate::mail_models::mailbox_identity(mailbox))
    .then_some(destination)
}

/// Queues one move unless the same move is already pending. Returns whether a
/// row was added; messages without a UIDVALIDITY are skipped.
pub(crate) async fn queue_blocked_sender_move(
    db: &mut sqlx::SqliteConnection,
    uid: &str,
    mailbox: &str,
    uid_validity: Option<u32>,
    destination: &str,
) -> Result<bool, sqlx::Error> {
    let Some(uid_validity) = uid_validity.filter(|value| *value > 0) else {
        return Ok(false);
    };
    let result = sqlx::query(
        "INSERT INTO offline_sync_queue (action_type, target_uid, target_folder, payload_json, uid_validity)
         SELECT 'move', ?1, ?2, ?3, ?4
         WHERE NOT EXISTS (
             SELECT 1 FROM offline_sync_queue
             WHERE action_type = 'move' AND target_uid = ?1 AND target_folder = ?2
               AND payload_json = ?3 AND uid_validity = ?4 AND status IN ('pending', 'processing', 'failed')
         )",
    )
    .bind(uid)
    .bind(mailbox)
    .bind(json!({ "destination": destination }).to_string())
    .bind(uid_validity)
    .execute(db)
    .await?;
    Ok(result.rows_affected() > 0)
}

pub async fn add_blocked_sender(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(payload): Json<crate::models::CreateBlockedSenderRequest>,
) -> Result<Json<crate::models::BlockedSenderRecord>, AppError> {
    let sender = payload.sender.trim();
    if sender.is_empty() {
        return Err(AppError::BadRequest("Sender is required.".to_string()));
    }
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;

    let result = sqlx::query(
        r#"
        INSERT INTO blocked_senders (sender, action_type, target_folder, created_at)
        VALUES (?, ?, ?, CURRENT_TIMESTAMP)
        "#,
    )
    .bind(sender)
    .bind(&payload.action_type)
    .bind(&payload.target_folder)
    .execute(&mut *tx)
    .await?;

    let new_id = result.last_insert_rowid();

    let record = sqlx::query_as::<_, crate::models::BlockedSenderRecord>(
        "SELECT id, sender, action_type, target_folder, created_at FROM blocked_senders WHERE id = ?"
    )
    .bind(new_id)
    .fetch_one(&mut *tx)
    .await?;

    if payload.apply_to_existing {
        let rows = sqlx::query(
            "SELECT uid, folder, uid_validity FROM local_mail_cache WHERE TRIM(sender_address) = ? COLLATE NOCASE"
        )
        .bind(sender)
        .fetch_all(&mut *tx)
        .await?;

        let entries = db::cached_mailbox_entries(&mut tx).await?;
        let trash = trash_mailbox(&entries);
        for row in rows {
            let folder = row.try_get::<String, _>("folder")?;
            if let Some(destination) = blocked_sender_destination(&record, &folder, trash) {
                queue_blocked_sender_move(
                    &mut tx,
                    &row.try_get::<String, _>("uid")?,
                    &folder,
                    row.try_get("uid_validity")?,
                    destination,
                )
                .await?;
            }
        }
    }

    tx.commit().await?;
    Ok(Json(record))
}

pub async fn delete_blocked_sender(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, rule_id)): Path<(i64, i64)>,
) -> Result<Json<serde_json::Value>, AppError> {
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    sqlx::query("DELETE FROM blocked_senders WHERE id = ?")
        .bind(rule_id)
        .execute(&pool)
        .await?;
    Ok(Json(json!({ "status": "ok" })))
}

pub async fn update_blocked_sender(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, rule_id)): Path<(i64, i64)>,
    Json(payload): Json<crate::models::UpdateBlockedSenderRequest>,
) -> Result<Json<crate::models::BlockedSenderRecord>, AppError> {
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    let result = sqlx::query(
        r#"
        UPDATE blocked_senders
        SET action_type = ?, target_folder = ?
        WHERE id = ?
        "#,
    )
    .bind(&payload.action_type)
    .bind(&payload.target_folder)
    .bind(rule_id)
    .execute(&pool)
    .await?;

    if result.rows_affected() == 0 {
        return Err(AppError::BadRequest(
            "Blocked sender rule not found.".to_string(),
        ));
    }

    let record = sqlx::query_as::<_, crate::models::BlockedSenderRecord>(
        "SELECT id, sender, action_type, target_folder, created_at FROM blocked_senders WHERE id = ?",
    )
    .bind(rule_id)
    .fetch_one(&pool)
    .await?;

    Ok(Json(record))
}

pub(crate) async fn cache_mail_preview(
    pool: &SqlitePool,
    mailbox: &str,
    mail: &MailPreview,
) -> Result<(), AppError> {
    let mut conn = pool.acquire().await?;
    write_mail_preview(&mut conn, mailbox, mail).await
}

async fn write_mail_preview(
    conn: &mut sqlx::SqliteConnection,
    mailbox: &str,
    mail: &MailPreview,
) -> Result<(), AppError> {
    let mut mail = mail.clone();
    merge_mailbox_label_into_preview(&mut mail, mailbox);

    let date_ms: i64 = DateTime::parse_from_rfc2822(&mail.date)
        .map(|dt| dt.timestamp_millis())
        .unwrap_or(0);
    let labels_json = serialize_labels_json_value(&mail.labels);
    sqlx::query(
        r#"
        INSERT INTO local_mail_cache (
            uid, folder, uid_validity, message_id, in_reply_to, references_value,
            sender_name, sender_address, recipient_to, subject, seen, flagged,
            date_value, date_ms, size_bytes, importance_value, content_type, category, labels_json, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(uid, folder) DO UPDATE SET
            plain_body = CASE WHEN uid_validity IS excluded.uid_validity THEN plain_body END,
            html_body = CASE WHEN uid_validity IS excluded.uid_validity THEN html_body END,
            raw_rfc822 = CASE WHEN uid_validity IS excluded.uid_validity THEN raw_rfc822 END,
            cc_value = CASE WHEN uid_validity IS excluded.uid_validity THEN cc_value END,
            bcc_value = CASE WHEN uid_validity IS excluded.uid_validity THEN bcc_value END,
            draft_send_options = CASE WHEN uid_validity IS excluded.uid_validity THEN draft_send_options END,
            uid_validity = excluded.uid_validity,
            message_id = excluded.message_id,
            in_reply_to = excluded.in_reply_to,
            references_value = excluded.references_value,
            sender_name = excluded.sender_name,
            sender_address = excluded.sender_address,
            recipient_to = excluded.recipient_to,
            subject = excluded.subject,
            seen = CASE WHEN EXISTS (SELECT 1 FROM offline_sync_queue q
                WHERE q.target_uid = excluded.uid AND q.target_folder = excluded.folder
                AND q.uid_validity = excluded.uid_validity AND q.status IN ('pending', 'processing', 'failed')
                AND q.action_type IN ('mark_read', 'mark_unread')) THEN local_mail_cache.seen ELSE excluded.seen END,
            flagged = CASE WHEN EXISTS (SELECT 1 FROM offline_sync_queue q
                WHERE q.target_uid = excluded.uid AND q.target_folder = excluded.folder
                AND q.uid_validity = excluded.uid_validity AND q.status IN ('pending', 'processing', 'failed')
                AND q.action_type IN ('star', 'unstar')) THEN local_mail_cache.flagged ELSE excluded.flagged END,
            date_value = excluded.date_value,
            date_ms = excluded.date_ms,
            size_bytes = excluded.size_bytes,
            importance_value = excluded.importance_value,
            content_type = excluded.content_type,
            category = excluded.category,
            labels_json = excluded.labels_json,
            updated_at = CURRENT_TIMESTAMP
        WHERE local_mail_cache.uid_validity IS NOT excluded.uid_validity
           OR local_mail_cache.message_id IS NOT excluded.message_id
           OR local_mail_cache.in_reply_to IS NOT excluded.in_reply_to
           OR local_mail_cache.references_value IS NOT excluded.references_value
           OR local_mail_cache.sender_name IS NOT excluded.sender_name
           OR local_mail_cache.sender_address IS NOT excluded.sender_address
           OR local_mail_cache.recipient_to IS NOT excluded.recipient_to
           OR local_mail_cache.subject IS NOT excluded.subject
           OR local_mail_cache.seen IS NOT excluded.seen
           OR local_mail_cache.flagged IS NOT excluded.flagged
           OR local_mail_cache.date_value IS NOT excluded.date_value
           OR local_mail_cache.date_ms IS NOT excluded.date_ms
           OR local_mail_cache.size_bytes IS NOT excluded.size_bytes
           OR local_mail_cache.importance_value IS NOT excluded.importance_value
           OR local_mail_cache.content_type IS NOT excluded.content_type
           OR local_mail_cache.category IS NOT excluded.category
           OR local_mail_cache.labels_json IS NOT excluded.labels_json
        "#,
    )
    .bind(&mail.id)
    .bind(mailbox)
    .bind(mail.uid_validity)
    .bind(&mail.message_id)
    .bind(&mail.in_reply_to)
    .bind(&mail.references)
    .bind(&mail.name)
    .bind(&mail.address)
    .bind(&mail.recipient_to)
    .bind(&mail.subject)
    .bind(mail.seen as i64)
    .bind(mail.flagged as i64)
    .bind(&mail.date)
    .bind(date_ms)
    .bind(mail.size as i64)
    .bind(mail.importance as i64)
    .bind(&mail.content_type)
    .bind(&mail.category)
    .bind(&labels_json)
    .execute(&mut *conn)
    .await?;

    if let Ok(server_uid) = mail.id.parse::<i64>() {
        let folder_id: i64 =
            sqlx::query_scalar("SELECT folder_id FROM folders WHERE path_by_name = ?")
                .bind(mailbox)
                .fetch_optional(&mut *conn)
                .await?
                .unwrap_or(0);

        if folder_id > 0 {
            let _ = sqlx::query(
                r#"
                INSERT INTO emails (
                    server_uid, uid_validity, message_id, in_reply_to, sender_from, recipient_to,
                    recipient_cc, recipient_bcc, subject, date_sent, attach_amount, is_read,
                    is_flagged, folder_id, sync_status
                )
                VALUES (?, ?, NULL, NULL, ?, ?, NULL, NULL, ?, ?, NULL, ?, ?, ?, 1)
                ON CONFLICT(folder_id, uid_validity, server_uid) DO UPDATE SET
                    sender_from = excluded.sender_from,
                    recipient_to = excluded.recipient_to,
                    subject = excluded.subject,
                    date_sent = excluded.date_sent,
                    is_read = excluded.is_read,
                    is_flagged = excluded.is_flagged,
                    folder_id = excluded.folder_id,
                    sync_status = excluded.sync_status
                "#,
            )
            .bind(server_uid)
            .bind(mail.uid_validity.unwrap_or_default())
            .bind(&mail.address)
            .bind(&mail.recipient_to)
            .bind(&mail.subject)
            .bind(&mail.date)
            .bind(mail.seen as i64)
            .bind(mail.flagged as i64)
            .bind(folder_id)
            .execute(&mut *conn)
            .await;
        }
    }

    Ok(())
}

// Body work lives in the account database so a network reset or a process
// restart cannot lose it when the header checkpoint advances.
async fn init_body_fetches(pool: &SqlitePool) -> Result<(), sqlx::Error> {
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS offline_body_fetches (
            folder TEXT NOT NULL,
            uid_validity INTEGER NOT NULL,
            uid INTEGER NOT NULL,
            ingest_rules INTEGER NOT NULL DEFAULT 0,
            attempts INTEGER NOT NULL DEFAULT 0,
            retry_at INTEGER NOT NULL DEFAULT 0,
            last_error TEXT,
            PRIMARY KEY (folder, uid_validity, uid)
        ) WITHOUT ROWID",
    )
    .execute(pool)
    .await?;
    Ok(())
}

async fn cache_preview_with_body_work(
    pool: &SqlitePool,
    mailbox: &str,
    mail: &MailPreview,
    ingest_rules: bool,
) -> Result<(), AppError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let generation = sqlx::query_scalar::<_, u32>(
        "SELECT last_uid_validity FROM sync_checkpoints WHERE folder_path = ?",
    )
    .bind(mailbox)
    .fetch_optional(&mut *tx)
    .await?;
    if generation != mail.uid_validity {
        return Err(AppError::BadRequest(
            "Mailbox UIDVALIDITY changed while recording body work".into(),
        ));
    }
    write_mail_preview(&mut tx, mailbox, mail).await?;
    sqlx::query(
        "INSERT INTO offline_body_fetches (folder, uid_validity, uid, ingest_rules)
         SELECT folder, uid_validity, CAST(uid AS INTEGER), ?
         FROM local_mail_cache WHERE folder = ? AND uid = ? AND uid_validity = ?
           AND (? OR (plain_body IS NULL AND html_body IS NULL AND COALESCE(LENGTH(raw_rfc822), 0) = 0))
         ON CONFLICT(folder, uid_validity, uid) DO UPDATE
         SET ingest_rules = MAX(offline_body_fetches.ingest_rules, excluded.ingest_rules)",
    )
    .bind(ingest_rules)
    .bind(mailbox)
    .bind(&mail.id)
    .bind(mail.uid_validity)
    .bind(ingest_rules)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

async fn has_body_fetch_table(conn: &mut sqlx::SqliteConnection) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'offline_body_fetches')",
    )
    .fetch_one(conn)
    .await
}

async fn prune_body_fetches(
    conn: &mut sqlx::SqliteConnection,
    mailbox: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "DELETE FROM offline_body_fetches AS item WHERE item.folder = ? AND NOT EXISTS (
            SELECT 1 FROM local_mail_cache WHERE folder = item.folder
              AND uid = CAST(item.uid AS TEXT) AND uid_validity = item.uid_validity
        )",
    )
    .bind(mailbox)
    .execute(conn)
    .await?;
    Ok(())
}

struct FetchedBody {
    raw: Vec<u8>,
    content: MailContent,
}

const BODY_FETCH_BATCH: usize = 50;

async fn drain_body_fetches(
    pool: &SqlitePool,
    imap_state: &Arc<ImapState>,
    account_id: i64,
    mailbox: &str,
    generation: u32,
    cache_raw_rfc822: bool,
    newly_cached: usize,
) -> Result<(), AppError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    prune_body_fetches(&mut tx, mailbox).await?;
    // Backfill legacy headers below the checkpoint without replaying ingest rules.
    sqlx::query(
        "INSERT OR IGNORE INTO offline_body_fetches (folder, uid_validity, uid)
         SELECT cache.folder, cache.uid_validity, CAST(cache.uid AS INTEGER)
         FROM local_mail_cache AS cache JOIN sync_checkpoints AS checkpoint
              ON checkpoint.folder_path = cache.folder AND checkpoint.last_uid_validity = cache.uid_validity
         WHERE cache.folder = ? AND cache.uid_validity = ?
           AND cache.uid = CAST(CAST(cache.uid AS INTEGER) AS TEXT)
           AND CAST(cache.uid AS INTEGER) BETWEEN 1 AND checkpoint.last_synced_uid
           AND cache.plain_body IS NULL AND cache.html_body IS NULL AND COALESCE(LENGTH(cache.raw_rfc822), 0) = 0
           AND NOT EXISTS (SELECT 1 FROM offline_body_fetches AS item
                WHERE item.folder = cache.folder AND item.uid_validity = cache.uid_validity
                  AND item.uid = CAST(cache.uid AS INTEGER))
         ORDER BY CAST(cache.uid AS INTEGER) LIMIT ?",
    )
    .bind(mailbox)
    .bind(generation)
    .bind(BODY_FETCH_BATCH as i64)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;

    let mut remaining = newly_cached.saturating_add(BODY_FETCH_BATCH);
    let mut rules = None;
    while remaining > 0 {
        let due: Vec<(u32, bool, u32, bool)> = sqlx::query_as(
            "SELECT item.uid, item.ingest_rules, item.attempts,
                    cache.plain_body IS NOT NULL OR cache.html_body IS NOT NULL
                      OR COALESCE(LENGTH(cache.raw_rfc822), 0) > 0
             FROM offline_body_fetches AS item JOIN local_mail_cache AS cache
               ON cache.uid = CAST(item.uid AS TEXT) AND cache.folder = item.folder
                   AND cache.uid_validity = item.uid_validity
             JOIN sync_checkpoints AS checkpoint ON checkpoint.folder_path = item.folder
                   AND checkpoint.last_uid_validity = item.uid_validity
             WHERE item.folder = ? AND item.uid_validity = ? AND item.retry_at <= unixepoch()
                   AND item.uid <= checkpoint.last_synced_uid
             ORDER BY item.retry_at, item.uid LIMIT ?",
        )
        .bind(mailbox)
        .bind(generation)
        .bind(remaining.min(BODY_FETCH_BATCH) as i64)
        .fetch_all(pool)
        .await?;
        if due.is_empty() {
            break;
        }
        remaining -= due.len();

        for (uid, ingest, attempts, complete) in due {
            let fetched = if complete {
                None
            } else {
                let result = tokio::task::spawn_blocking({
                    let imap = imap_state.clone();
                    let mailbox = mailbox.to_owned();
                    move || {
                        imap_session::fetch_sync_body(&imap, account_id, &mailbox, generation, uid)
                            .map(|raw| {
                                raw.map(|raw| {
                                    let content =
                                        imap_session::parse_mail_content(uid.to_string(), &raw);
                                    FetchedBody { raw, content }
                                })
                            })
                    }
                })
                .await
                .map_err(|error| AppError::BadRequest(error.to_string()))?;
                match result {
                    Ok(raw) => Some(raw),
                    Err(error) => {
                        let delay = 5_i64 << attempts.min(6);
                        sqlx::query(
                            "UPDATE offline_body_fetches
                             SET attempts = MIN(attempts + 1, 32), retry_at = unixepoch() + ?, last_error = ?
                             WHERE folder = ? AND uid_validity = ? AND uid = ?",
                        )
                        .bind(delay)
                        .bind(&error.message)
                        .bind(mailbox)
                        .bind(generation)
                        .bind(uid)
                        .execute(pool)
                        .await?;
                        tracing::warn!(account_id, mailbox, uid, error = %error.message, "IMAP body fetch will be retried");
                        if error.disconnected {
                            return Ok(());
                        }
                        continue;
                    }
                }
            };

            if ingest && rules.is_none() {
                rules = Some(crate::rules_engine::load_rules(pool).await?);
            }
            let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
            let current: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM sync_checkpoints
                   WHERE folder_path = ? AND last_uid_validity = ?)",
            )
            .bind(mailbox)
            .bind(generation)
            .fetch_one(&mut *tx)
            .await?;
            if !current {
                return Ok(());
            }
            let uid_str = uid.to_string();
            match fetched {
                Some(Some(body)) => {
                    write_mail_body(
                        &mut tx,
                        account_id,
                        mailbox,
                        &uid_str,
                        generation,
                        body,
                        cache_raw_rfc822,
                    )
                    .await?;
                }
                Some(None) => {
                    remove_cached_source(&mut tx, &uid_str, mailbox, Some(generation)).await?;
                    sqlx::query(
                        "DELETE FROM emails WHERE server_uid = ? AND uid_validity = ?
                           AND folder_id = (SELECT folder_id FROM folders WHERE path_by_name = ?)",
                    )
                    .bind(uid)
                    .bind(generation)
                    .bind(mailbox)
                    .execute(&mut *tx)
                    .await?;
                }
                None => {}
            }
            if let Some(rules) = rules.as_deref().filter(|rules| ingest && !rules.is_empty()) {
                execute_remote_rules(
                    &mut tx,
                    account_id,
                    rules,
                    mailbox,
                    (&uid_str, generation),
                    RULE_SOURCE_AUTOMATIC,
                )
                .await?;
            }
            sqlx::query("DELETE FROM offline_body_fetches WHERE folder = ? AND uid_validity = ? AND uid = ?")
                .bind(mailbox)
                .bind(generation)
                .bind(uid)
                .execute(&mut *tx)
                .await?;
            tx.commit().await?;
        }
    }
    Ok(())
}

async fn write_mail_body(
    conn: &mut sqlx::SqliteConnection,
    account_id: i64,
    mailbox: &str,
    uid: &str,
    generation: u32,
    FetchedBody { raw, content }: FetchedBody,
    cache_raw_rfc822: bool,
) -> Result<(), AppError> {
    let cid_to_attachment = build_inline_cid_attachment_map(
        &format!("/api/offline/{account_id}/local-content/{uid}"),
        mailbox,
        Some(generation),
        &content.attachments,
    );
    let rewritten_html = rewrite_html_inline_image_srcs(&content.html_body, &cid_to_attachment);
    let date_ms: i64 = DateTime::parse_from_rfc2822(&content.date)
        .map(|dt| dt.timestamp_millis())
        .unwrap_or(0);

    let updated = sqlx::query(
        r#"
        UPDATE local_mail_cache
        SET plain_body = ?, html_body = ?, date_value = ?, date_ms = ?, cc_value = ?, bcc_value = ?, raw_rfc822 = ?, updated_at = CURRENT_TIMESTAMP
        WHERE uid = ? AND folder = ? AND uid_validity = ?
        "#,
    )
    .bind(&content.plain_body)
    .bind(&rewritten_html)
    .bind(&content.date)
    .bind(date_ms)
    .bind(&content.cc)
    .bind(&content.bcc)
    .bind(if cache_raw_rfc822 { Some(raw) } else { None })
    .bind(uid)
    .bind(mailbox)
    .bind(generation)
    .execute(&mut *conn)
    .await?;

    if updated.rows_affected() == 0 {
        return Ok(());
    }
    if let Ok(server_uid) = uid.parse::<i64>() {
        let attach_amount = if cache_raw_rfc822 {
            content.attachments.len() as i64
        } else {
            0
        };
        sqlx::query(
            r#"
            UPDATE emails
            SET body_text = ?, body_html = ?, attach_amount = ?, date_sent = ?, sync_status = 1
            WHERE server_uid = ? AND uid_validity = ?
              AND folder_id = (SELECT folder_id FROM folders WHERE path_by_name = ?)
            "#,
        )
        .bind(&content.plain_body)
        .bind(&content.html_body)
        .bind(attach_amount)
        .bind(&content.date)
        .bind(server_uid)
        .bind(generation)
        .bind(mailbox)
        .execute(&mut *conn)
        .await?;
    }

    Ok(())
}

fn rewrite_html_inline_image_srcs(
    html: &str,
    cid_to_attachment: &std::collections::HashMap<String, String>,
) -> String {
    if html.is_empty() || cid_to_attachment.is_empty() {
        return html.to_string();
    }

    let mut out = html.to_string();
    for (cid_src, local_url) in cid_to_attachment {
        out = out.replace(cid_src, local_url);
        let lower = cid_src.to_ascii_lowercase();
        if lower != *cid_src {
            out = out.replace(&lower, local_url);
        }
    }
    out
}

async fn set_account_sync_status(
    app_state: &Arc<AppState>,
    account_id: i64,
    syncing: bool,
) -> Result<(), AppError> {
    sqlx::query("UPDATE accounts SET sync_status = ? WHERE account_id = ?")
        .bind(syncing as i64)
        .bind(account_id)
        .execute(&app_state.require_general_pool().await?)
        .await?;
    Ok(())
}

async fn touch_last_sync_time(app_state: &Arc<AppState>, account_id: i64) -> Result<(), AppError> {
    sqlx::query("UPDATE accounts SET last_sync_time = CURRENT_TIMESTAMP WHERE account_id = ?")
        .bind(account_id)
        .execute(&app_state.require_general_pool().await?)
        .await?;
    Ok(())
}

fn percent_encode_filename(input: &str) -> String {
    input
        .bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'.' | b'_' | b'-' => {
                (byte as char).to_string()
            }
            _ => format!("%{byte:02X}"),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::offline_rules::{
        apply_rule_to_cached_mail, load_rule_activity, ApplyRuleRequest, RuleExecution,
        RULE_ACTIVITY_RETENTION, RULE_SOURCE_MANUAL,
    };
    use crate::offline_rules::{execute_rules_on_cached_mail, ingest_rules_for};
    use crate::offline_send::header_value;
    use crate::rules_engine::load_rules;
    use sqlx::sqlite::SqlitePoolOptions;

    #[test]
    fn day_policy_cutoff_survives_out_of_range_values() {
        let policy = |value| SyncPolicy {
            enabled: true,
            mode: "by_days".into(),
            value: Some(value),
            cache_raw_rfc822: true,
        };
        let week = policy_cutoff(&policy(7)).unwrap();
        let expected = Utc::now() - Duration::days(7);
        assert!((week - expected).num_seconds().abs() < 60);
        for value in [0, -5, 1_000_000_000, i64::MAX / 86_400_000 + 1, i64::MAX] {
            assert_eq!(policy_cutoff(&policy(value)), None, "{value}");
        }
    }

    #[tokio::test]
    async fn retry_outbox_item_only_resets_its_linked_send() {
        let directory =
            std::env::temp_dir().join(format!("guvercin-outbox-retry-{}", rand::random::<u64>()));
        tokio::fs::create_dir(&directory).await.unwrap();
        tokio::fs::write(
            directory.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .await
        .unwrap();
        let database = Arc::new(AppState::initialize(Some(directory.clone())).await.unwrap());
        let pool = db::get_user_db_pool(&database, 18).await.unwrap();
        let state = Arc::new(MailAppState {
            _db: database,
            imap: Arc::new(ImapState::new()),
            sync_locks: Default::default(),
        });
        sqlx::raw_sql(
            "INSERT INTO offline_sync_queue
                 (id, action_type, status, manual_retry, attempt_count, last_error, next_retry_at)
             VALUES (1, 'send', 'failed', 1, 2, 'unavailable', '2099-01-01'),
                    (2, 'send', 'dead', 1, 3, 'unavailable', '2099-01-01'),
                    (3, 'send', 'dead', 0, 1, 'delivery uncertain', NULL),
                    (4, 'send', 'dead', 0, 1, 'delivery uncertain', NULL);
             INSERT INTO outbox_mails
                 (id, queue_id, status, attempt_count, last_error, next_retry_at)
             SELECT id + 10, id, status, attempt_count, last_error, next_retry_at
             FROM offline_sync_queue;",
        )
        .execute(&pool)
        .await
        .unwrap();

        let retry = |body| retry_offline_actions(State(state.clone()), Path(18), body);
        let malformed = retry(Bytes::from_static(br#"{"outbox_id":null}"#))
            .await
            .into_response()
            .status();
        assert_eq!(malformed, StatusCode::BAD_REQUEST);
        let missing_id = retry(Bytes::from_static(br#"{"confirm_duplicate_send":true}"#))
            .await
            .into_response()
            .status();
        assert_eq!(missing_id, StatusCode::BAD_REQUEST);
        let status = retry(Bytes::from_static(br#"{"outbox_id":2}"#))
            .await
            .into_response()
            .status();
        assert_eq!(status, StatusCode::NOT_FOUND);
        let Json(unsafe_retry) = retry(Bytes::from_static(br#"{"outbox_id":13}"#))
            .await
            .unwrap();
        assert_eq!(unsafe_retry, json!({ "retried": 0 }));
        let Json(targeted) = retry(Bytes::from_static(br#"{"outbox_id":12}"#))
            .await
            .unwrap();
        assert_eq!(targeted, json!({ "retried": 1 }));
        type OutboxRetryState = (i64, String, i64, Option<String>, Option<String>);
        let rows: Vec<OutboxRetryState> = sqlx::query_as(
            "SELECT id, status, attempt_count, last_error, next_retry_at FROM outbox_mails ORDER BY id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            rows,
            [
                (
                    11,
                    "failed".into(),
                    2,
                    Some("unavailable".into()),
                    Some("2099-01-01".into())
                ),
                (12, "pending".into(), 0, None, None),
                (
                    13,
                    "dead".into(),
                    1,
                    Some("delivery uncertain".into()),
                    None
                ),
                (
                    14,
                    "dead".into(),
                    1,
                    Some("delivery uncertain".into()),
                    None
                ),
            ]
        );
        let Json(bulk) = retry(Bytes::new()).await.unwrap();
        assert_eq!(bulk, json!({ "retried": 1 }));
        let confirmed_body =
            Bytes::from_static(br#"{"outbox_id":13,"confirm_duplicate_send":true}"#);
        let Json(confirmed) = retry(confirmed_body.clone()).await.unwrap();
        assert_eq!(confirmed, json!({ "retried": 1 }));
        let Json(already_pending) = retry(confirmed_body).await.unwrap();
        assert_eq!(already_pending, json!({ "retried": 0 }));
        let Json(bulk_again) = retry(Bytes::new()).await.unwrap();
        assert_eq!(bulk_again, json!({ "retried": 0 }));
        let rows: Vec<OutboxRetryState> = sqlx::query_as(
            "SELECT id, status, attempt_count, last_error, next_retry_at
             FROM outbox_mails WHERE id IN (13, 14) ORDER BY id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            rows,
            [
                (13, "pending".into(), 0, None, None),
                (
                    14,
                    "dead".into(),
                    1,
                    Some("delivery uncertain".into()),
                    None
                ),
            ]
        );
        pool.close().await;
        drop(state);
        tokio::fs::remove_dir_all(directory).await.unwrap();
    }

    #[test]
    fn huge_cache_page_offsets_saturate_before_binding_to_sqlite() {
        assert_eq!(cache_page_offset(3, 50), 100);
        assert_eq!(cache_page_offset(0, 50), 0);
        assert_eq!(cache_page_offset(usize::MAX, usize::MAX), i64::MAX);
    }

    #[test]
    fn scheduled_sends_with_fractional_seconds_never_round_down() {
        let parse = |raw: &str| {
            DateTime::parse_from_rfc3339(raw)
                .unwrap()
                .with_timezone(&Utc)
        };
        assert_eq!(
            format_scheduled_queue_time(parse("2031-01-02T03:04:59.100Z")).unwrap(),
            "2031-01-02 03:05:00"
        );
        assert_eq!(
            format_scheduled_queue_time(parse("2031-01-02T03:04:59Z")).unwrap(),
            "2031-01-02 03:04:59"
        );
    }

    #[tokio::test]
    async fn a_reused_uid_does_not_inherit_draft_options() {
        let pool = rules_pool().await;
        let mut mail = preview("10");
        mail.uid_validity = Some(7);
        cache_mail_preview(&pool, "Drafts", &mail).await.unwrap();
        sqlx::query(
            "UPDATE local_mail_cache SET draft_send_options = '{}' WHERE folder = 'Drafts'",
        )
        .execute(&pool)
        .await
        .unwrap();
        mail.uid_validity = Some(8);
        cache_mail_preview(&pool, "Drafts", &mail).await.unwrap();
        let options: Option<String> = sqlx::query_scalar(
            "SELECT draft_send_options FROM local_mail_cache WHERE folder = 'Drafts'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(options, None);
    }

    #[tokio::test]
    async fn rule_application_does_not_retarget_a_reused_uid() {
        let pool = rules_pool().await;
        add_rule(
            &pool,
            "Mark promotions",
            "from:news@shop",
            r#"[{"type":"mark_read"}]"#,
        )
        .await;
        let rules = load_rules(&pool).await.unwrap();
        sqlx::query(
            "UPDATE local_mail_cache SET uid_validity = 8 WHERE uid = '1' AND folder = 'INBOX'",
        )
        .execute(&pool)
        .await
        .unwrap();
        let run =
            execute_rules_on_cached_mail(&pool, 3, &rules, "INBOX", ("1", 7), RULE_SOURCE_MANUAL)
                .await
                .unwrap();
        assert_eq!(run, RuleExecution::default());
        assert!(queued_steps(&pool).await.is_empty());
        assert!(!sqlx::query_scalar::<_, bool>(
            "SELECT seen FROM local_mail_cache WHERE uid = '1' AND folder = 'INBOX'"
        )
        .fetch_one(&pool)
        .await
        .unwrap());
    }

    #[tokio::test]
    async fn manual_rules_stream_all_matches_on_a_single_connection() {
        let pool = rules_pool().await;
        sqlx::query(
            "WITH RECURSIVE seq(x) AS (VALUES(10) UNION ALL SELECT x + 1 FROM seq WHERE x < 24)
             INSERT INTO local_mail_cache (uid, folder, uid_validity, plain_body, date_ms)
             SELECT CAST(x AS TEXT), 'INBOX', 7, 'A literal %_ at the end', x FROM seq",
        )
        .execute(&pool)
        .await
        .unwrap();
        let id = add_rule(&pool, "Literal body", "text:%_", r#"[{"type":"star"}]"#).await;
        let request = || ApplyRuleRequest {
            rule_id: id,
            mailbox: "INBOX".into(),
            dry_run: true,
        };
        let result = apply_rule_to_cached_mail(&pool, 3, request())
            .await
            .unwrap();
        assert_eq!(
            (result.matched, result.applied, result.samples.len()),
            (15, 0, 10)
        );
        assert_eq!(result.samples[0].uid, "24");
        let result = apply_rule_to_cached_mail(
            &pool,
            3,
            ApplyRuleRequest {
                dry_run: false,
                ..request()
            },
        )
        .await
        .unwrap();
        assert_eq!((result.matched, result.applied), (15, 15));
    }

    #[tokio::test]
    async fn advanced_sender_search_treats_address_characters_literally() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::query("CREATE TABLE mail (sender_address TEXT, sender_name TEXT)")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO mail VALUES ('a_b@example.com', 'First'), ('axb@example.com', 'Second')",
        )
        .execute(&pool)
        .await
        .unwrap();

        let mut query = QueryBuilder::<Sqlite>::new("SELECT sender_address FROM mail WHERE 1 = 1");
        apply_advanced_search_filters(
            &mut query,
            &AdvancedSearchRequest {
                from: Some("A_B@example.com".to_string()),
                ..Default::default()
            },
            &[],
        );

        let matching = query
            .build_query_scalar::<String>()
            .fetch_all(&pool)
            .await
            .unwrap();
        assert_eq!(matching, ["a_b@example.com"]);
    }

    #[tokio::test]
    async fn advanced_subject_search_treats_percent_underscore_and_escape_as_text() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::query("CREATE TABLE mail (subject TEXT)")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO mail VALUES ('Report !_100%'), ('Report !x100 days')")
            .execute(&pool)
            .await
            .unwrap();

        let mut query = QueryBuilder::<Sqlite>::new("SELECT subject FROM mail WHERE 1 = 1");
        apply_advanced_search_filters(
            &mut query,
            &AdvancedSearchRequest {
                subject: Some("!_100%".to_string()),
                ..Default::default()
            },
            &[],
        );
        let matching = query
            .build_query_scalar::<String>()
            .fetch_all(&pool)
            .await
            .unwrap();
        assert_eq!(matching, ["Report !_100%"]);
    }

    #[tokio::test]
    async fn advanced_mail_search_folds_turkish_case_in_fields_and_keywords() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        // Free-text keywords go through the full-text index, so use the real schema.
        crate::db::init_user_db(&pool).await.unwrap();
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, folder, sender_address, sender_name, recipient_to,
                 cc_value, subject, plain_body, html_body) VALUES
             ('1', 'İŞLER', NULL, 'ÇAĞRI', 'IŞIK', 'ÜLKÜ', 'GÖRÜŞME İZİNLERİ', 'SOĞUK', NULL),
             ('2', 'INBOX', NULL, 'CAGRI', 'ISIK', 'ULKU', 'GORUSME IZINLERI', 'SOGUK', NULL)",
        )
        .execute(&pool)
        .await
        .unwrap();

        for (request, subject) in [
            (
                AdvancedSearchRequest {
                    from: Some("çağrı".into()),
                    to: Some("işik".into()),
                    cc: Some("ülkü".into()),
                    subject: Some("görüşme ızınlerı".into()),
                    keywords: Some("soğuk".into()),
                    ..Default::default()
                },
                vec!["GÖRÜŞME İZİNLERİ"],
            ),
            (
                AdvancedSearchRequest {
                    keywords: Some(
                        "in:ışler AND from:çağrİ AND to:ışık AND cc:ülkü AND subject:İZİNLERİ"
                            .into(),
                    ),
                    ..Default::default()
                },
                vec!["GÖRÜŞME İZİNLERİ"],
            ),
            (
                AdvancedSearchRequest {
                    subject: Some("goruşme".into()),
                    ..Default::default()
                },
                vec![],
            ),
            (
                AdvancedSearchRequest {
                    keywords: Some("I\u{307}ZI\u{307}".into()),
                    ..Default::default()
                },
                vec!["GÖRÜŞME İZİNLERİ", "GORUSME IZINLERI"],
            ),
            (
                AdvancedSearchRequest {
                    keywords: Some("subject:\"\u{307}\"".into()),
                    ..Default::default()
                },
                vec![],
            ),
        ] {
            let mut query =
                QueryBuilder::<Sqlite>::new("SELECT subject FROM local_mail_cache WHERE 1 = 1");
            apply_advanced_search_filters(&mut query, &request, &[]);
            query.push(" ORDER BY id");
            let matching = query
                .build_query_scalar::<String>()
                .fetch_all(&pool)
                .await
                .unwrap();
            assert_eq!(matching, subject);
        }
    }

    #[tokio::test]
    async fn advanced_search_ranks_by_relevance_and_returns_clean_previews() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        crate::db::init_user_db(&pool).await.unwrap();
        sqlx::query(
            "INSERT INTO local_mail_cache
                 (uid, folder, date_ms, subject, plain_body, html_body, preview_snippet) VALUES
             ('1', 'INBOX', 300, 'Weekly notes', 'Also: the invoice is late.', NULL, NULL),
             ('2', 'INBOX', 100, 'Invoice 42', NULL,
              '<style>p{}</style><p>Invoice&nbsp;attached.</p><blockquote>old</blockquote>', NULL),
             ('3', 'Archive', 200, 'Invoice draft', 'Body', NULL, 'Stored preview'),
             ('4', 'INBOX', 400, 'Invoice', NULL, NULL, NULL),
             ('5', 'INBOX', 500, 'Unrelated', 'Nothing', NULL, NULL)",
        )
        .execute(&pool)
        .await
        .unwrap();

        let search = |keywords: &str| AdvancedSearchRequest {
            keywords: Some(keywords.into()),
            ..Default::default()
        };
        let rows = advanced_search_query(&search("invoice"), &[])
            .build()
            .fetch_all(&pool)
            .await
            .unwrap();
        let uids: Vec<String> = rows.iter().map(|row| row.get("uid")).collect();
        // Subject matches outrank the newer mail that only mentions it in the body.
        assert_eq!(uids.len(), 4);
        assert_eq!(uids[0], "4");
        assert_eq!(uids[3], "1");
        let previews: std::collections::HashMap<_, _> = uids
            .into_iter()
            .zip(row_preview_snippets(&pool, &rows).await)
            .collect();
        assert_eq!(previews["4"], None);
        assert_eq!(previews["2"].as_deref(), Some("Invoice attached."));
        assert_eq!(previews["3"].as_deref(), Some("Stored preview"));
        assert_eq!(previews["1"].as_deref(), Some("Also: the invoice is late."));

        // Without free text the newest mail still comes first.
        let rows = advanced_search_query(
            &AdvancedSearchRequest {
                subject: Some("invoice".into()),
                ..Default::default()
            },
            &[],
        )
        .build()
        .fetch_all(&pool)
        .await
        .unwrap();
        let uids: Vec<String> = rows.iter().map(|row| row.get("uid")).collect();
        assert_eq!(uids, ["4", "3", "2"]);

        // Operators, quotes and symbols never break the ranked query.
        for keywords in [
            "\"",
            "NOT invoice",
            "invoice OR \"weekly notes\"",
            "text:\"invoice\" C++",
            "foo@bar.com -x",
            "NEAR(invoice",
            "*",
            "in:archive invoice*",
        ] {
            advanced_search_query(&search(keywords), &[])
                .build()
                .fetch_all(&pool)
                .await
                .unwrap_or_else(|error| panic!("{keywords:?}: {error}"));
        }

        let mail = MailSearchPreview {
            mailbox: "INBOX".into(),
            mail: MailPreview {
                preview_snippet: Some("Invoice attached.".into()),
                ..preview("2")
            },
        };
        let payload = serde_json::to_value(&mail).unwrap();
        assert_eq!(payload["preview_snippet"], "Invoice attached.");
        assert!(serde_json::to_value(preview("9"))
            .unwrap()
            .get("preview_snippet")
            .is_none());
    }

    fn preview(id: &str) -> MailPreview {
        MailPreview {
            uid_validity: None,
            id: id.to_string(),
            message_id: String::new(),
            in_reply_to: String::new(),
            references: String::new(),
            name: "n".to_string(),
            address: "a@example.com".to_string(),
            recipient_to: "me@example.com".to_string(),
            subject: "s".to_string(),
            date: "Mon, 01 Jan 2024 00:00:00 +0000".to_string(),
            seen: false,
            flagged: false,
            size: 0,
            importance: 1,
            content_type: "text/plain".to_string(),
            category: String::new(),
            labels: Vec::new(),
            preview_snippet: None,
        }
    }

    #[test]
    fn draft_send_options_round_trip_through_x_guvercin_headers() {
        let options = DraftSendOptions {
            scheduled_send_at: Some("2099-01-01T12:00:00Z".into()),
            request_read_receipt: true,
            request_delivery_receipt: false,
        };
        let mut headers = vec![("X-Guvercin-Draft-Key".to_string(), "draft-1".to_string())];
        headers.extend(draft_send_option_headers(&options));
        let raw = build_rfc822_draft(OutgoingMessage {
            from: "sender@example.test",
            to: vec!["to@example.test".into()],
            cc: vec![],
            bcc: vec![],
            subject: "Scheduled",
            format: OutgoingMailFormat::Plain,
            html_body: "",
            plain_body: "Body",
            attachments: &[],
            raw_headers: &headers,
        })
        .unwrap();
        let restored = draft_send_options_from_raw(&raw).expect("options in headers");
        assert_eq!(
            restored.scheduled_send_at.as_deref(),
            Some("2099-01-01T12:00:00Z")
        );
        assert!(restored.request_read_receipt);
        assert!(!restored.request_delivery_receipt);

        assert!(draft_send_option_headers(&DraftSendOptions::default()).is_empty());
        assert!(draft_send_options_from_raw(b"Subject: plain\r\n\r\nBody").is_none());
        assert!(draft_send_options_from_raw(
            b"X-Guvercin-Scheduled-Send: tomorrow\r\nX-Guvercin-Read-Receipt: no\r\n\r\n"
        )
        .is_none());
    }

    #[tokio::test]
    async fn cached_auth_evidence_requires_raw_mail_and_matches_the_live_parser() {
        let directory = tempfile::tempdir().unwrap();
        tokio::fs::write(
            directory.path().join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .await
        .unwrap();
        let database = Arc::new(
            AppState::initialize(Some(directory.path().to_owned()))
                .await
                .unwrap(),
        );
        let pool = db::get_user_db_pool(&database, 18).await.unwrap();
        let state = Arc::new(MailAppState {
            _db: database,
            imap: Arc::new(ImapState::new()),
            sync_locks: Default::default(),
        });
        let raw = concat!(
            "From: alice@example.test\r\n",
            "Authentication-Results: mx.test; spf=temperror; dkim=fail header.d=example.test\r\n",
            "Authentication-Results: injected.test; dkim=pass; dmarc=pass\r\n",
            "DKIM-Signature: d=example.test; s=first; b=secret\r\n",
            "DKIM-Signature: d=other.test; s=second; b=secret\r\n\r\nBody",
        )
        .as_bytes();
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, folder, uid_validity, plain_body, raw_rfc822) VALUES
             ('1', 'INBOX', 7, 'Body', ?),
             ('2', 'INBOX', 7, 'Body', NULL),
             ('3', 'INBOX', 7, 'Body', X''),
             ('4', 'INBOX', 7, 'Body', ?)",
        )
        .bind(raw)
        .bind(b"Subject: Ordinary\r\n\r\nBody".as_slice())
        .execute(&pool)
        .await
        .unwrap();

        let cached = async |uid: &str| {
            let query =
                serde_json::from_value(json!({"mailbox": "INBOX", "uid_validity": 7})).unwrap();
            let response = get_local_mail_content(
                State(state.clone()),
                Path((18, uid.to_owned())),
                Query(query),
            )
            .await
            .into_response();
            assert_eq!(response.status(), StatusCode::OK);
            let body = axum::body::to_bytes(response.into_body(), 65536)
                .await
                .unwrap();
            serde_json::from_slice::<serde_json::Value>(&body).unwrap()
        };
        let content = cached("1").await;
        let live = serde_json::to_value(imap_session::parse_mail_content("1".into(), raw)).unwrap();
        assert_eq!(
            content["auth_status"],
            json!({"spf": "other", "dkim": "fail"})
        );
        assert_eq!(content["auth_evidence"], live["auth_evidence"]);
        let evidence = &content["auth_evidence"];
        assert_eq!(evidence["source"], "unverified_header");
        assert_eq!(evidence["authserv_id"], "mx.test");
        assert_eq!(evidence["spf"], "temp_error");
        assert_eq!(evidence["dmarc"], "not_checked");
        assert_eq!(evidence["dkim_signatures"][0]["result"], "fail");
        assert_eq!(evidence["dkim_signatures"][1]["result"], "not_checked");
        for uid in ["2", "3"] {
            let content = cached(uid).await;
            assert_eq!(content["plain_body"], "Body");
            assert!(content.get("auth_status").is_none());
            assert!(content.get("auth_evidence").is_none());
        }
        let ordinary = cached("4").await;
        assert_eq!(ordinary["auth_status"], json!({}));
        assert_eq!(ordinary["auth_evidence"]["spf"], "not_checked");
        pool.close().await;
    }

    #[tokio::test]
    async fn draft_reopened_from_server_bytes_keeps_schedule_and_receipts() {
        let directory =
            std::env::temp_dir().join(format!("guvercin-draft-hdr-{}", rand::random::<u64>()));
        tokio::fs::create_dir(&directory).await.unwrap();
        tokio::fs::write(
            directory.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .await
        .unwrap();
        let database = Arc::new(AppState::initialize(Some(directory.clone())).await.unwrap());
        let pool = db::get_user_db_pool(&database, 18).await.unwrap();
        let state = Arc::new(MailAppState {
            _db: database,
            imap: Arc::new(ImapState::new()),
            sync_locks: Default::default(),
        });
        let options = DraftSendOptions {
            scheduled_send_at: Some("2099-03-04T05:06:07+02:00".into()),
            request_read_receipt: false,
            request_delivery_receipt: true,
        };
        let raw = build_rfc822_draft(OutgoingMessage {
            from: "sender@example.test",
            to: vec!["to@example.test".into()],
            cc: vec![],
            bcc: vec![],
            subject: "Scheduled",
            format: OutgoingMailFormat::Plain,
            html_body: "",
            plain_body: "Draft body",
            attachments: &[],
            raw_headers: &draft_send_option_headers(&options),
        })
        .unwrap();
        cache_remote_draft_to_local_cache(
            &pool,
            "Drafts",
            ("7", 3),
            &json!({}),
            "sender@example.test",
            &raw,
            &options,
        )
        .await
        .unwrap();
        // A draft synced from the server has no locally stored options.
        sqlx::query("UPDATE local_mail_cache SET draft_send_options = NULL")
            .execute(&pool)
            .await
            .unwrap();
        let response = get_local_mail_content(
            State(state.clone()),
            Path((18, "7".to_owned())),
            Query(LocalMailListQuery {
                mailbox: "Drafts".into(),
                page: 1,
                per_page: 50,
                uid_validity: Some(3),
                revision: None,
            }),
        )
        .await
        .into_response();
        let body = axum::body::to_bytes(response.into_body(), 65536)
            .await
            .unwrap();
        let content: serde_json::Value = serde_json::from_slice(&body).unwrap();
        pool.close().await;
        drop(state);
        tokio::fs::remove_dir_all(directory).await.unwrap();
        assert_eq!(
            content["draft_send_options"]["scheduled_send_at"],
            "2099-03-04T05:06:07+02:00"
        );
        assert_eq!(content["draft_send_options"]["request_read_receipt"], false);
        assert_eq!(
            content["draft_send_options"]["request_delivery_receipt"],
            true
        );
    }

    #[tokio::test]
    async fn saving_the_same_download_rules_repeatedly_never_collides() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        db::init_user_db(&pool).await.unwrap();
        let rule = |path: &str| DownloadRuleInput {
            node_path: path.to_string(),
            node_type: "folder".to_string(),
            rule_type: "include_prefix".to_string(),
            source: "user".to_string(),
        };
        let inbox = vec![rule("INBOX")];
        let archive = vec![rule("Archive")];
        for rules in [&inbox, &archive, &inbox, &archive, &inbox, &inbox] {
            let mut tx = pool.begin().await.unwrap();
            apply_download_rules(&mut tx, rules).await.unwrap();
            tx.commit().await.unwrap();
        }
        let rows: Vec<(String, bool)> =
            sqlx::query_as("SELECT node_path, is_active FROM download_mails ORDER BY node_path")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(
            rows,
            vec![("Archive".to_string(), false), ("INBOX".to_string(), true)]
        );
    }

    #[tokio::test]
    async fn send_and_forward_share_one_smtp_resolver_with_independent_security() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::query(
            "CREATE TABLE accounts (account_id INTEGER PRIMARY KEY, email_address TEXT, auth_token TEXT,
             smtp_host TEXT, smtp_port INTEGER, ssl_mode TEXT, smtp_ssl_mode TEXT, provider_type TEXT)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO accounts VALUES
             (1, 'a@example.test', 'pw', 'smtp.example.test', 587, 'NONE', 'STARTTLS', 'imap'),
             (2, 'b@example.test', 'pw', 'smtp.example.test', 465, 'STARTTLS', NULL, 'imap'),
             (3, 'c@example.test', 'pw', 'smtp.example.test', 465, NULL, NULL, 'imap')",
        )
        .execute(&pool)
        .await
        .unwrap();
        // The IMAP mode (ssl_mode) never overrides an explicit SMTP mode.
        let explicit = load_smtp_config(&pool, 1).await.unwrap().unwrap();
        assert_eq!(explicit.ssl_mode, "STARTTLS");
        assert_eq!(explicit.smtp_port, 587);
        assert_eq!(explicit.email, "a@example.test");
        // Legacy accounts saved before the split still fall back to it.
        assert_eq!(
            load_smtp_config(&pool, 2).await.unwrap().unwrap().ssl_mode,
            "STARTTLS"
        );
        assert_eq!(
            load_smtp_config(&pool, 3).await.unwrap().unwrap().ssl_mode,
            "SSL"
        );
        assert!(load_smtp_config(&pool, 9).await.unwrap().is_none());

        // Neither outgoing path reads account rows on its own any more.
        let source = include_str!("offline_routes.rs");
        let (production, _) = source.split_once("#[cfg(test)]").unwrap();
        let (active, _) = production.split_once("\"forward_bundle\" =>").unwrap();
        assert_eq!(active.matches("load_smtp_config(&state").count(), 2);
        assert_eq!(active.matches("smtp_host, smtp_port").count(), 0);
        let resolver = include_str!("offline_send.rs");
        assert_eq!(resolver.matches("smtp_host, smtp_port").count(), 1);
    }

    #[tokio::test]
    async fn saved_draft_restores_send_options_and_legacy_bcc_from_cache() {
        let directory =
            std::env::temp_dir().join(format!("guvercin-draft-{}", rand::random::<u64>()));
        tokio::fs::create_dir(&directory).await.unwrap();
        tokio::fs::write(
            directory.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .await
        .unwrap();
        let database = Arc::new(AppState::initialize(Some(directory.clone())).await.unwrap());
        let pool = db::get_user_db_pool(&database, 17).await.unwrap();
        let state = Arc::new(MailAppState {
            _db: database,
            imap: Arc::new(ImapState::new()),
            sync_locks: Default::default(),
        });
        let payload = json!({ "bcc": ["blind@example.test"], "body_text": "Draft body" });
        let options = DraftSendOptions {
            scheduled_send_at: Some("2099-01-01T12:00:00Z".into()),
            request_read_receipt: true,
            request_delivery_receipt: true,
        };
        // An older draft's stored message bytes may be missing the Bcc header.
        let raw = b"From: sender@example.test\r\nContent-Type: text/plain\r\n\r\nDraft body";
        cache_remote_draft_to_local_cache(
            &pool,
            "Saved drafts",
            ("42", 9),
            &payload,
            "sender@example.test",
            raw,
            &options,
        )
        .await
        .unwrap();
        let response = get_local_mail_content(
            State(state.clone()),
            Path((17, "42".to_owned())),
            Query(LocalMailListQuery {
                mailbox: "Saved drafts".into(),
                page: 1,
                per_page: 50,
                uid_validity: Some(9),
                revision: None,
            }),
        )
        .await
        .into_response();
        let response_body = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        let content: serde_json::Value = serde_json::from_slice(&response_body).unwrap();
        pool.close().await;
        drop(state);
        tokio::fs::remove_dir_all(directory).await.unwrap();
        assert_eq!(content["bcc"], "blind@example.test");
        assert_eq!(content["plain_body"], "Draft body");
        assert_eq!(
            content["draft_send_options"]["scheduled_send_at"],
            "2099-01-01T12:00:00Z"
        );
        assert_eq!(content["draft_send_options"]["request_read_receipt"], true);
        assert_eq!(
            content["draft_send_options"]["request_delivery_receipt"],
            true
        );
    }

    #[tokio::test]
    async fn background_folder_polls_share_one_login_alongside_inbox_idle() {
        use std::{collections::HashSet, time::Duration};
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let directory = tempfile::tempdir().unwrap();
        tokio::fs::write(
            directory.path().join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .await
        .unwrap();
        let database = Arc::new(
            AppState::initialize(Some(directory.path().to_path_buf()))
                .await
                .unwrap(),
        );
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = socket.local_addr().unwrap().port();
        sqlx::query(
            "INSERT INTO accounts (account_id, email_address, imap_host, imap_port, auth_token, ssl_mode)
             VALUES (17, 'sender@example.test', '127.0.0.1', ?, 'test-secret', 'NONE')",
        )
        .bind(port)
        .execute(&database.require_general_pool().await.unwrap())
        .await
        .unwrap();
        let state = Arc::new(MailAppState {
            _db: database,
            imap: Arc::new(ImapState::new()),
            sync_locks: Default::default(),
        });
        let (events, mut transcript) = tokio::sync::mpsc::unbounded_channel();
        let fixture = tokio::spawn(async move {
            let mut sessions = tokio::task::JoinSet::new();
            for connection in 0usize..=usize::MAX {
                let (session, _) = socket.accept().await.unwrap();
                let events = events.clone();
                sessions.spawn(async move {
                    let (reader, mut writer) = session.into_split();
                    let mut lines = BufReader::new(reader).lines();
                    writer.write_all(b"* OK test server\r\n").await.unwrap();
                    while let Ok(Some(line)) = lines.next_line().await {
                        let (tag, command) = line.split_once(' ').unwrap();
                        events.send((connection, command.to_owned())).unwrap();
                        let untagged = match command.split_whitespace().next().unwrap() {
                            "LOGIN" | "NOOP" => String::new(),
                            "LIST" => (0..11)
                                .map(|folder| {
                                    let mailbox = if folder == 0 {
                                        "INBOX".to_owned()
                                    } else {
                                        format!("Folder{folder:02}")
                                    };
                                    format!("* LIST () \"/\" \"{mailbox}\"\r\n")
                                })
                                .collect(),
                            "SELECT" | "EXAMINE" => {
                                "* 0 EXISTS\r\n* OK [UIDVALIDITY 7] valid\r\n".into()
                            }
                            "CAPABILITY" => "* CAPABILITY IMAP4rev1 IDLE\r\n".into(),
                            "IDLE" => {
                                writer.write_all(b"+ idling\r\n").await.unwrap();
                                if !matches!(lines.next_line().await, Ok(Some(line)) if line == "DONE") {
                                    break;
                                }
                                String::new()
                            }
                            command => panic!("unexpected command {command}"),
                        };
                        writer
                            .write_all(format!("{untagged}{tag} OK fixture\r\n").as_bytes())
                            .await
                            .unwrap();
                    }
                });
            }
        });
        let worker = tokio::spawn(run_account_worker(state, 17, Duration::from_millis(20)));
        let result = tokio::time::timeout(Duration::from_secs(5), async {
            let mut selected = HashSet::new();
            let mut logins = [0, 0];
            let mut listings = 0;
            let mut idling = false;
            while selected.len() < 11 || listings < 2 || !idling {
                let (connection, command) = transcript.recv().await.unwrap();
                assert!(connection < 2, "unexpected folder connection: {command}");
                if command.starts_with("LOGIN ") {
                    logins[connection] += 1;
                } else if command.starts_with("LIST ") {
                    assert_eq!(connection, 0);
                    listings += 1;
                } else if let Some(folder) = command.strip_prefix("SELECT ") {
                    assert_eq!(connection, 0);
                    selected.insert(folder.trim_matches('"').to_owned());
                } else if let Some(folder) = command.strip_prefix("EXAMINE ") {
                    assert_eq!(connection, 1);
                    assert_eq!(folder.trim_matches('"'), "INBOX");
                } else if command == "IDLE" {
                    assert_eq!(connection, 1);
                    idling = true;
                }
            }
            assert_eq!(logins, [1, 1]);
        })
        .await;
        worker.abort();
        let _ = worker.await;
        fixture.abort();
        result.unwrap();
    }

    #[tokio::test]
    async fn due_sends_run_for_an_account_without_an_active_imap_session() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let directory =
            std::env::temp_dir().join(format!("guvercin-worker-{}", rand::random::<u64>()));
        struct Cleanup(std::path::PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = Cleanup(directory.clone());
        tokio::fs::create_dir(&directory).await.unwrap();
        tokio::fs::write(
            directory.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .await
        .unwrap();
        let database = Arc::new(AppState::initialize(Some(directory)).await.unwrap());
        let general = database.require_general_pool().await.unwrap();
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = socket.local_addr().unwrap().port();
        sqlx::query("INSERT INTO accounts (account_id, email_address, smtp_host, smtp_port, auth_token, ssl_mode)
                     VALUES (17, 'sender@example.test', '127.0.0.1', ?, 'test-secret', 'NONE')")
            .bind(port).execute(&general).await.unwrap();
        let state = Arc::new(MailAppState {
            _db: database.clone(),
            imap: Arc::new(ImapState::new()),
            sync_locks: Default::default(),
        });
        put_mail_sync_settings(
            State(state.clone()),
            Json(MailSyncSettings {
                interval_minutes: 0,
            }),
        )
        .await
        .unwrap();
        let account_pool = db::get_user_db_pool(&database, 17).await.unwrap();

        let expired_request = serde_json::from_value(json!({
            "action_type": "send",
            "payload": { "to": ["recipient@example.test"], "scheduled_send_at": "2000-01-01T00:00:00Z" },
        })).unwrap();
        assert!(matches!(
            post_offline_action(State(state.clone()), Path(17), Json(expired_request)).await,
            Err(AppError::BadRequest(_))
        ));
        for subject in ["Send this", "Keep queued"] {
            let request = serde_json::from_value(json!({
                "action_type": "send",
                "payload": { "to": ["recipient@example.test"], "subject": subject, "body_text": "Message", "scheduled_send_at": (Utc::now() + Duration::hours(1)).to_rfc3339() },
            })).unwrap();
            let _ = post_offline_action(State(state.clone()), Path(17), Json(request))
                .await
                .unwrap();
        }
        sqlx::query(
            "UPDATE offline_sync_queue SET next_retry_at = DATETIME('now', '-1 minute')
                     WHERE id = (SELECT queue_id FROM outbox_mails WHERE subject = 'Send this')",
        )
        .execute(&account_pool)
        .await
        .unwrap();

        let fixture = tokio::spawn(async move {
            let (session, _) = socket.accept().await.unwrap();
            let (reader, mut writer) = session.into_split();
            let mut lines = BufReader::new(reader).lines();
            writer.write_all(b"220 localhost SMTP\r\n").await.unwrap();
            while let Some(line) = lines.next_line().await.unwrap() {
                let response = match line.split_whitespace().next().unwrap_or_default() {
                    "EHLO" => "250-localhost\r\n250 AUTH PLAIN\r\n",
                    "AUTH" => "235 authenticated\r\n",
                    "MAIL" | "RCPT" => "250 OK\r\n",
                    "DATA" => {
                        writer.write_all(b"354 Continue\r\n").await.unwrap();
                        let mut subject = String::new();
                        while let Some(line) = lines.next_line().await.unwrap() {
                            if line == "." {
                                break;
                            }
                            if line.starts_with("Subject: ") {
                                subject = line;
                            }
                        }
                        writer.write_all(b"250 Message accepted\r\n").await.unwrap();
                        return subject;
                    }
                    _ => panic!("unexpected SMTP command"),
                };
                writer.write_all(response.as_bytes()).await.unwrap();
            }
            panic!("SMTP session finished before delivery");
        });
        let worker = tokio::spawn(run_mail_workers(state.clone()));
        let subject = tokio::time::timeout(std::time::Duration::from_secs(5), fixture)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(subject, "Subject: Send this");
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                let statuses: Vec<String> = sqlx::query_scalar(
                    "SELECT status FROM offline_sync_queue WHERE action_type = 'send' ORDER BY id",
                )
                .fetch_all(&account_pool)
                .await
                .unwrap();
                if statuses == ["done", "pending"] {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("worker must confirm the due send and leave the future send pending");
        worker.abort();
        assert!(worker.await.unwrap_err().is_cancelled());
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while Arc::strong_count(&state) > 1 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("stopping the supervisor must release its account worker");
    }

    struct SendFixture {
        state: Arc<MailAppState>,
        pool: SqlitePool,
        smtp: tokio::task::JoinHandle<Vec<String>>,
        _cleanup: SendFixtureCleanup,
    }

    struct SendFixtureCleanup(std::path::PathBuf);
    impl Drop for SendFixtureCleanup {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// An account whose SMTP server is a one-shot local fixture that accepts
    /// exactly one message and returns the DATA lines it received.
    async fn send_fixture(account_id: i64) -> SendFixture {
        send_fixture_with_replies(account_id, "250 OK\r\n", "250 Message accepted\r\n").await
    }

    async fn send_fixture_with_replies(
        account_id: i64,
        recipient_reply: &'static str,
        final_reply: &'static str,
    ) -> SendFixture {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let directory =
            std::env::temp_dir().join(format!("guvercin-sent-{}", rand::random::<u64>()));
        let cleanup = SendFixtureCleanup(directory.clone());
        tokio::fs::create_dir(&directory).await.unwrap();
        tokio::fs::write(
            directory.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .await
        .unwrap();
        let database = Arc::new(AppState::initialize(Some(directory)).await.unwrap());
        let general = database.require_general_pool().await.unwrap();
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = socket.local_addr().unwrap().port();
        sqlx::query(
            "INSERT INTO accounts (account_id, email_address, smtp_host, smtp_port, auth_token, ssl_mode)
             VALUES (?, 'sender@example.test', '127.0.0.1', ?, 'test-secret', 'NONE')",
        )
        .bind(account_id)
        .bind(port)
        .execute(&general)
        .await
        .unwrap();
        let state = Arc::new(MailAppState {
            _db: database.clone(),
            imap: Arc::new(ImapState::new()),
            sync_locks: Default::default(),
        });
        let pool = db::get_user_db_pool(&database, account_id).await.unwrap();
        let smtp = tokio::spawn(async move {
            let (session, _) = socket.accept().await.unwrap();
            drop(socket);
            let (reader, mut writer) = session.into_split();
            let mut lines = BufReader::new(reader).lines();
            writer.write_all(b"220 localhost SMTP\r\n").await.unwrap();
            while let Some(line) = lines.next_line().await.unwrap() {
                let response = match line.split_whitespace().next().unwrap_or_default() {
                    "EHLO" => "250-localhost\r\n250 AUTH PLAIN\r\n",
                    "AUTH" => "235 authenticated\r\n",
                    "MAIL" => "250 OK\r\n",
                    "RCPT" if !recipient_reply.starts_with("250") => {
                        writer.write_all(recipient_reply.as_bytes()).await.unwrap();
                        return Vec::new();
                    }
                    "RCPT" => recipient_reply,
                    "DATA" => {
                        writer.write_all(b"354 Continue\r\n").await.unwrap();
                        let mut data = Vec::new();
                        while let Some(line) = lines.next_line().await.unwrap() {
                            if line == "." {
                                break;
                            }
                            data.push(line);
                        }
                        writer.write_all(final_reply.as_bytes()).await.unwrap();
                        return data;
                    }
                    _ => panic!("unexpected SMTP command"),
                };
                writer.write_all(response.as_bytes()).await.unwrap();
            }
            panic!("SMTP session finished before delivery");
        });
        SendFixture {
            state,
            pool,
            smtp,
            _cleanup: cleanup,
        }
    }

    async fn queue_rows(pool: &SqlitePool) -> Vec<(String, String)> {
        sqlx::query_as("SELECT action_type, status FROM offline_sync_queue ORDER BY id")
            .fetch_all(pool)
            .await
            .unwrap()
    }

    async fn queue_send(
        state: &Arc<MailAppState>,
        account_id: i64,
        submission_id: &str,
        subject: &str,
    ) -> OfflineActionResponse {
        let request = serde_json::from_value(json!({
            "action_type": "send",
            "payload": {
                "to": ["recipient@example.test"],
                "subject": subject,
                "body_text": "Message",
                "submission_id": submission_id,
            },
        }))
        .unwrap();
        post_offline_action(State(state.clone()), Path(account_id), Json(request))
            .await
            .unwrap()
            .0
    }

    async fn send_counts(pool: &SqlitePool) -> (i64, i64) {
        sqlx::query_as(
            "SELECT (SELECT COUNT(*) FROM offline_sync_queue WHERE action_type = 'send'),
                    (SELECT COUNT(*) FROM outbox_mails)",
        )
        .fetch_one(pool)
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn queue_send_twice_with_same_submission_id_creates_one_queue_row_and_one_outbox_row() {
        let fixture = send_fixture(31).await;
        fixture.smtp.abort();
        let first = queue_send(&fixture.state, 31, "4b1d-retry", "Hello").await;
        let retry = queue_send(&fixture.state, 31, "4b1d-retry", "Hello").await;

        assert_eq!(first.status, "queued");
        assert_eq!(retry.status, "queued");
        assert_eq!(retry.queued_id, first.queued_id);
        assert_eq!(send_counts(&fixture.pool).await, (1, 1));
        let linked: (i64, i64) = sqlx::query_as(
            "SELECT s.queue_id, s.outbox_id FROM offline_submissions AS s
             JOIN outbox_mails AS o ON o.id = s.outbox_id AND o.queue_id = s.queue_id
             WHERE s.submission_id = '4b1d-retry'",
        )
        .fetch_one(&fixture.pool)
        .await
        .unwrap();
        assert_eq!(linked.0, first.queued_id);
    }

    #[tokio::test]
    async fn bulk_reply_children_are_deduplicated_per_index() {
        let fixture = send_fixture(32).await;
        fixture.smtp.abort();
        let mut first = Vec::new();
        for index in 0..3 {
            let id = format!("bulk-1:{index}");
            first.push(
                queue_send(&fixture.state, 32, &id, &format!("Re: {index}"))
                    .await
                    .queued_id,
            );
        }
        // A retry of the whole batch after an ambiguous failure.
        for (index, queued_id) in first.iter().enumerate() {
            let id = format!("bulk-1:{index}");
            let retry = queue_send(&fixture.state, 32, &id, &format!("Re: {index}")).await;
            assert_eq!(retry.queued_id, *queued_id);
        }

        assert_eq!(
            first.iter().collect::<std::collections::HashSet<_>>().len(),
            3
        );
        assert_eq!(send_counts(&fixture.pool).await, (3, 3));
    }

    #[tokio::test]
    async fn different_submission_ids_create_two_sends() {
        let fixture = send_fixture(33).await;
        fixture.smtp.abort();
        let first = queue_send(&fixture.state, 33, "compose-a", "Same text").await;
        let second = queue_send(&fixture.state, 33, "compose-b", "Same text").await;

        assert_ne!(first.queued_id, second.queued_id);
        assert_eq!(send_counts(&fixture.pool).await, (2, 2));
    }

    #[tokio::test]
    async fn a_cancelled_submission_can_be_sent_again() {
        let fixture = send_fixture(34).await;
        fixture.smtp.abort();
        let first = queue_send(&fixture.state, 34, "compose-c", "Later").await;
        sqlx::query("DELETE FROM outbox_mails; DELETE FROM offline_sync_queue")
            .execute(&fixture.pool)
            .await
            .unwrap();
        let again = queue_send(&fixture.state, 34, "compose-c", "Later").await;

        assert_ne!(again.queued_id, 0);
        assert_ne!(again.queued_id, first.queued_id);
        assert_eq!(send_counts(&fixture.pool).await, (1, 1));
    }

    #[tokio::test]
    async fn bulk_forward_with_same_submission_id_queues_once() {
        let fixture = send_fixture(35).await;
        fixture.smtp.abort();
        let forward = || {
            serde_json::from_value(json!({
                "action_type": "forward_many",
                "payload": {
                    "to": ["recipient@example.test"],
                    "submission_id": "fwd-1",
                    "targets": [
                        { "uid": "1", "mailbox": "INBOX", "uid_validity": 7 },
                        { "uid": "2", "mailbox": "INBOX", "uid_validity": 7 },
                    ],
                },
            }))
            .unwrap()
        };
        let first = post_offline_action(State(fixture.state.clone()), Path(35), Json(forward()))
            .await
            .unwrap();
        let retry = post_offline_action(State(fixture.state.clone()), Path(35), Json(forward()))
            .await
            .unwrap();

        assert_eq!(retry.queued_id, first.queued_id);
        let forwards: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM offline_sync_queue WHERE action_type = 'forward'",
        )
        .fetch_one(&fixture.pool)
        .await
        .unwrap();
        assert_eq!(forwards, 2);
    }

    #[tokio::test]
    async fn queued_smtp_rejections_stop_on_5xx_and_back_off_on_4xx() {
        for (recipient, final_reply, error, permanent) in [
            ("550 No such mailbox\r\n", "", "No such mailbox", true),
            (
                "250 OK\r\n",
                "554 Message refused\r\n",
                "Message refused",
                true,
            ),
            ("451 Greylisted\r\n", "", "Greylisted", false),
            (
                "250 OK\r\n",
                "451 Try again later\r\n",
                "Try again later",
                false,
            ),
        ] {
            let fixture = send_fixture_with_replies(33, recipient, final_reply).await;
            sqlx::raw_sql(
                r#"INSERT INTO offline_sync_queue (id, action_type, payload_json)
                   VALUES (1, 'send', '{"to":["recipient@example.test"], "subject":"Fixture"}');
                   INSERT INTO outbox_mails (id, queue_id) VALUES (2, 1);"#,
            )
            .execute(&fixture.pool)
            .await
            .unwrap();

            assert_eq!(
                tokio::time::timeout(
                    std::time::Duration::from_secs(5),
                    process_queue_once(&fixture.state, 33, 10, false),
                )
                .await
                .unwrap()
                .unwrap(),
                (0, 1)
            );
            fixture.smtp.await.unwrap();

            let Json(outbox) = get_outbox(State(fixture.state.clone()), Path(33))
                .await
                .unwrap();
            let item = &outbox[0];
            assert_eq!(item.status, "failed");
            assert_eq!(item.attempt_count, 1);
            assert!(item.last_error.as_deref().unwrap().contains(error));
            assert_eq!(item.retryable, !permanent);
            if permanent {
                assert!(item.next_retry_at.is_none());
                let Json(retry) = retry_offline_actions(
                    State(fixture.state.clone()),
                    Path(33),
                    Bytes::from_static(br#"{"outbox_id":2,"confirm_duplicate_send":true}"#),
                )
                .await
                .unwrap();
                assert_eq!(retry["retried"], 0);
            } else {
                let delay: i64 = sqlx::query_scalar(
                    "SELECT unixepoch(next_retry_at) - unixepoch(updated_at)
                     FROM offline_sync_queue WHERE id = 1",
                )
                .fetch_one(&fixture.pool)
                .await
                .unwrap();
                assert!(
                    (54..=66).contains(&delay),
                    "unexpected greylist delay: {delay}"
                );
            }

            assert_eq!(
                process_queue_once(&fixture.state, 33, 10, false)
                    .await
                    .unwrap(),
                (0, 0),
                "{error} must not re-enter the queue immediately"
            );
        }
    }

    #[tokio::test]
    async fn smtp_acceptance_is_persisted_before_any_imap_follow_up_runs() {
        let fixture = send_fixture(31).await;
        let payload = json!({
            "to": ["recipient@example.test"],
            "subject": "Reply",
            "body_text": "Thanks",
            "post_send": { "mark_answered": { "uid": "42", "mailbox": "INBOX" } },
        });
        sqlx::query(
            "INSERT INTO offline_sync_queue (action_type, target_uid, target_folder, payload_json, uid_validity, status)
             VALUES ('send', '42', 'INBOX', ?, 7, 'pending')",
        )
        .bind(payload.to_string())
        .execute(&fixture.pool)
        .await
        .unwrap();

        // No IMAP session exists at all: the send must still be recorded as
        // accepted, and the IMAP work must wait in separate jobs.
        let (processed, failed) = process_queue_once(&fixture.state, 31, 10, false)
            .await
            .unwrap();
        assert_eq!((processed, failed), (1, 0));
        let data = tokio::time::timeout(std::time::Duration::from_secs(5), fixture.smtp)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            queue_rows(&fixture.pool).await,
            [
                ("send".to_string(), "done".to_string()),
                (SENT_APPEND_ACTION.to_string(), "pending".to_string()),
                (POST_SEND_ANSWERED_ACTION.to_string(), "pending".to_string()),
            ]
        );
        let outbox_status: Option<String> =
            sqlx::query_scalar("SELECT status FROM outbox_mails LIMIT 1")
                .fetch_optional(&fixture.pool)
                .await
                .unwrap();
        assert!(outbox_status.is_none_or(|status| status != "failed" && status != "dead"));

        // The stable Message-ID was persisted in the send payload, put on the
        // wire, and carried into the Sent copy job.
        let send_payload: String = sqlx::query_scalar(
            "SELECT payload_json FROM offline_sync_queue WHERE action_type = 'send'",
        )
        .fetch_one(&fixture.pool)
        .await
        .unwrap();
        let send_payload: serde_json::Value = serde_json::from_str(&send_payload).unwrap();
        let message_id = header_value(&parse_payload_headers(&send_payload), "Message-ID")
            .unwrap()
            .to_string();
        assert!(message_id.starts_with('<') && message_id.ends_with("@example.test>"));
        assert!(data
            .iter()
            .any(|line| line == &format!("Message-ID: {message_id}")));
        let copy: String =
            sqlx::query_scalar("SELECT payload_json FROM offline_sync_queue WHERE action_type = ?")
                .bind(SENT_APPEND_ACTION)
                .fetch_one(&fixture.pool)
                .await
                .unwrap();
        let copy: serde_json::Value = serde_json::from_str(&copy).unwrap();
        assert_eq!(copy["message_id"], message_id.as_str());
        let raw = BASE64_STANDARD
            .decode(copy["raw_base64"].as_str().unwrap())
            .unwrap();
        let raw = String::from_utf8(raw).unwrap();
        assert!(raw.contains(&format!("Message-ID: {message_id}\r\n")));
        assert!(raw.contains("Subject: Reply\r\n"));
        let flag: (String, String, u32) = sqlx::query_as(
            "SELECT target_uid, target_folder, uid_validity FROM offline_sync_queue WHERE action_type = ?",
        )
        .bind(POST_SEND_ANSWERED_ACTION)
        .fetch_one(&fixture.pool)
        .await
        .unwrap();
        assert_eq!(flag, ("42".into(), "INBOX".into(), 7));
    }

    #[tokio::test]
    async fn post_smtp_crash_recovers_follow_ups_without_resending_or_dead_state() {
        let fixture = send_fixture(32).await;
        sqlx::query(
            "INSERT INTO offline_sync_queue (action_type, payload_json, status)
             VALUES ('send', ?, 'pending')",
        )
        .bind(json!({ "to": ["recipient@example.test"], "subject": "Once" }).to_string())
        .execute(&fixture.pool)
        .await
        .unwrap();
        process_queue_once(&fixture.state, 32, 10, false)
            .await
            .unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), fixture.smtp)
            .await
            .unwrap()
            .unwrap();

        // Simulate the process dying while the Sent APPEND was running.
        sqlx::query("UPDATE offline_sync_queue SET status = 'processing' WHERE action_type = ?")
            .bind(SENT_APPEND_ACTION)
            .execute(&fixture.pool)
            .await
            .unwrap();
        recover_interrupted_queue(&fixture.pool).await.unwrap();
        assert_eq!(
            queue_rows(&fixture.pool).await,
            [
                ("send".to_string(), "done".to_string()),
                (SENT_APPEND_ACTION.to_string(), "pending".to_string()),
            ]
        );

        // The next passes never touch SMTP again (the fixture accepted its
        // only connection), and an IMAP failure only delays the Sent copy.
        assert_eq!(
            process_queue_once(&fixture.state, 32, 10, false)
                .await
                .unwrap(),
            (0, 0)
        );
        assert_eq!(
            process_queue_once(&fixture.state, 32, 10, true)
                .await
                .unwrap(),
            (0, 1)
        );
        assert_eq!(
            queue_rows(&fixture.pool).await,
            [
                ("send".to_string(), "done".to_string()),
                (SENT_APPEND_ACTION.to_string(), "failed".to_string()),
            ]
        );
    }

    #[tokio::test]
    async fn acceptance_without_a_sent_copy_or_known_source_queues_no_imap_jobs() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::query(
            "CREATE TABLE offline_sync_queue (
                id INTEGER PRIMARY KEY AUTOINCREMENT, action_type TEXT, target_uid TEXT,
                target_folder TEXT, payload_json TEXT, status TEXT, last_error TEXT,
                next_retry_at TEXT, manual_retry INTEGER, uid_validity INTEGER,
                created_at TEXT, updated_at TEXT
            )",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO offline_sync_queue (action_type, status) VALUES ('send', 'processing')",
        )
        .execute(&pool)
        .await
        .unwrap();
        // An auto-saving provider gets no Sent copy, and a source flag without
        // UIDVALIDITY could only fail, so neither becomes a job.
        assert!(build_sent_copy(
            true,
            &[("Message-ID".into(), "<x@example.test>".into())],
            crate::smtp_send::OutgoingMessage {
                from: "sender@example.test",
                to: vec!["recipient@example.test".into()],
                cc: vec![],
                bcc: vec![],
                subject: "Hi",
                format: OutgoingMailFormat::Plain,
                html_body: "",
                plain_body: "Hi",
                attachments: &[],
                raw_headers: &[],
            },
        )
        .is_none());
        persist_smtp_acceptance(
            &pool,
            1,
            PostSendFollowUps {
                sent_copy: None,
                source_flag: Some(SourceFlag {
                    action: POST_SEND_ANSWERED_ACTION,
                    uid: "42".into(),
                    mailbox: "INBOX".into(),
                    uid_validity: None,
                }),
            },
        )
        .await
        .unwrap();
        assert_eq!(queue_rows(&pool).await, [("send".into(), "done".into())]);
    }

    #[test]
    fn providers_that_file_sent_mail_themselves_are_skipped() {
        assert!(provider_auto_saves_sent("gmail", "smtp.example.test"));
        assert!(provider_auto_saves_sent("imap", "smtp.gmail.com"));
        assert!(provider_auto_saves_sent("imap", "smtp.mail.me.com"));
        assert!(provider_auto_saves_sent("imap", "smtp.office365.com"));
        assert!(provider_auto_saves_sent("imap", "smtp-mail.outlook.com."));
        assert!(!provider_auto_saves_sent("imap", "mail.example.test"));
        assert!(!provider_auto_saves_sent("imap", "notgmail.com"));
    }

    #[test]
    fn stable_message_id_is_stamped_once_and_reused() {
        let mut payload = json!({ "headers": [{ "name": "X-Test", "value": "1" }] });
        assert!(stamp_stable_message_id(
            &mut payload,
            "Name <me@example.test>"
        ));
        let first = header_value(&parse_payload_headers(&payload), "Message-ID")
            .unwrap()
            .to_string();
        assert!(first.ends_with("@example.test>"));
        assert!(!stamp_stable_message_id(&mut payload, "me@example.test"));
        let identity = stable_identity_headers(&payload);
        assert_eq!(header_value(&identity, "Message-ID"), Some(first.as_str()));
        assert!(header_value(&identity, "Date").is_some());
        let mut headers = parse_payload_headers(&payload);
        apply_identity_headers(&mut headers, &identity);
        assert_eq!(
            headers
                .iter()
                .filter(|(name, _)| name.eq_ignore_ascii_case("Message-ID"))
                .count(),
            1
        );
    }

    #[test]
    fn clients_cannot_queue_internal_post_send_jobs() {
        for action in [
            SENT_APPEND_ACTION,
            POST_SEND_ANSWERED_ACTION,
            POST_SEND_FORWARDED_ACTION,
        ] {
            assert!(matches!(
                validate_offline_action_type(action),
                Err(AppError::BadRequest(_))
            ));
        }
    }

    #[test]
    fn align_previews_uses_uid_match_when_available() {
        let chunk = vec![101, 102, 103];
        let previews = vec![preview("103"), preview("101"), preview("102")];
        let aligned = align_previews_to_uids(&chunk, &previews);
        let got: Vec<u32> = aligned.iter().map(|(uid, _)| *uid).collect();
        assert_eq!(got, chunk);
        for (uid, p) in aligned {
            assert_eq!(p.id, uid.to_string());
        }
    }

    #[test]
    fn align_previews_rejects_unrequested_uids_even_when_response_length_matches() {
        let chunk = vec![5001, 5002];
        let previews = vec![preview("1"), preview("2")];
        assert!(align_previews_to_uids(&chunk, &previews).is_empty());
    }

    #[test]
    fn bump_max_uid_synced_tracks_processed_uids() {
        let mut max_uid = 100;
        max_uid = bump_max_uid_synced(max_uid, 101);
        max_uid = bump_max_uid_synced(max_uid, 150);

        assert_eq!(max_uid, 150);
    }

    #[test]
    fn day_window_skips_isolated_old_dates_and_stops_on_the_64th_consecutive_old_date() {
        let mut consecutive_old = 0;
        assert_eq!(
            day_window_step(&mut consecutive_old, true),
            DayWindowStep::Skip
        );
        assert_eq!(
            day_window_step(&mut consecutive_old, false),
            DayWindowStep::Keep
        );
        assert_eq!(consecutive_old, 0);
        for _ in 0..63 {
            assert_eq!(
                day_window_step(&mut consecutive_old, true),
                DayWindowStep::Skip
            );
        }
        assert_eq!(
            day_window_step(&mut consecutive_old, true),
            DayWindowStep::Stop
        );
    }

    #[tokio::test]
    async fn bulk_forward_queues_every_distinct_source_in_one_batch() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query(
            "CREATE TABLE offline_sync_queue (
            id INTEGER PRIMARY KEY, action_type TEXT, target_uid TEXT,
            target_folder TEXT, payload_json TEXT, uid_validity INTEGER
        )",
        )
        .execute(&pool)
        .await
        .unwrap();

        let mut payload = json!({
            "to": ["recipient@example.com"],
            "targets": [
                { "uid": "42", "mailbox": "INBOX", "uid_validity": 5 },
                { "uid": "42", "mailbox": "Archive", "uid_validity": 9 }
            ]
        });
        let response = queue_bulk_forward(&pool, payload.clone()).await.unwrap();
        assert_eq!(response.queued_id, 2);
        payload["targets"][1] = payload["targets"][0].clone();
        assert!(queue_bulk_forward(&pool, payload).await.is_err());
        let sources: Vec<(String, i64)> = sqlx::query_as(
            "SELECT target_folder, uid_validity FROM offline_sync_queue ORDER BY id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(sources, vec![("INBOX".into(), 5), ("Archive".into(), 9)]);
    }

    #[test]
    fn validate_offline_action_type_rejects_flag() {
        let result = validate_offline_action_type("flag");
        assert!(matches!(result, Err(AppError::BadRequest(_))));
    }

    #[test]
    fn validate_offline_action_type_rejects_unflag() {
        let result = validate_offline_action_type("unflag");
        assert!(matches!(result, Err(AppError::BadRequest(_))));
    }

    #[test]
    fn removed_flag_action_detection_matches_flag() {
        assert!(is_removed_flag_action("flag"));
    }

    #[test]
    fn removed_flag_action_detection_matches_unflag() {
        assert!(is_removed_flag_action("unflag"));
    }

    #[test]
    fn compute_local_label_mutation_adds_label_and_sets_category_when_empty() {
        let mutation = compute_local_label_mutation("[]", None, "Work", true, "INBOX");
        assert_eq!(mutation.labels_json, "[\"Work\"]");
        assert_eq!(mutation.next_category.as_deref(), Some("Work"));
        assert!(!mutation.delete_row);
    }

    #[test]
    fn compute_local_label_mutation_removes_label_and_deletes_matching_label_mailbox_row() {
        let mutation = compute_local_label_mutation(
            "[\"Work\",\"Urgent\"]",
            Some("Work"),
            "Work",
            false,
            "Labels/Work",
        );
        assert_eq!(mutation.labels_json, "[\"Urgent\"]");
        assert_eq!(mutation.next_category.as_deref(), Some("Urgent"));
        assert!(mutation.delete_row);
    }

    #[test]
    fn parse_send_format_defaults_to_plain() {
        assert_eq!(
            parse_send_format(&serde_json::json!({})),
            OutgoingMailFormat::Plain
        );
        assert_eq!(
            parse_send_format(&serde_json::json!({ "format": "html" })),
            OutgoingMailFormat::Html
        );
    }

    #[test]
    fn parse_send_attachments_reads_attachment_payloads() {
        let attachments = parse_send_attachments(&serde_json::json!({
            "attachments": [
                {
                    "filename": "image.png",
                    "content_type": "image/png",
                    "data_base64": "SGVsbG8=",
                    "disposition": "inline",
                    "content_id": "cid-1"
                }
            ]
        }));

        assert_eq!(attachments.len(), 1);
        assert_eq!(attachments[0].filename, "image.png");
        assert_eq!(attachments[0].content_id.as_deref(), Some("cid-1"));
    }

    #[tokio::test]
    async fn label_changes_are_scoped_to_mailbox_and_rollback_with_the_transaction() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::query(
            "CREATE TABLE local_mail_cache (
                uid TEXT, folder TEXT, category TEXT, labels_json TEXT,
                updated_at DATETIME, UNIQUE(uid, folder)
            )",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, folder, labels_json)
             VALUES ('123', 'INBOX', '[]'), ('123', 'Archive', '[]')",
        )
        .execute(&pool)
        .await
        .unwrap();

        let payload = json!({ "label": "Work" });
        let mut tx = pool.begin().await.unwrap();
        apply_local_action_side_effects(&mut tx, "label_add", Some("123"), Some("INBOX"), &payload)
            .await
            .unwrap();
        tx.commit().await.unwrap();

        let mut tx = pool.begin().await.unwrap();
        apply_local_action_side_effects(
            &mut tx,
            "label_remove",
            Some("123"),
            Some("INBOX"),
            &payload,
        )
        .await
        .unwrap();
        tx.rollback().await.unwrap();

        let rows: Vec<(String, String)> =
            sqlx::query_as("SELECT folder, labels_json FROM local_mail_cache ORDER BY folder")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(
            rows,
            vec![
                ("Archive".to_string(), "[]".to_string()),
                ("INBOX".to_string(), "[\"Work\"]".to_string()),
            ]
        );
    }

    #[tokio::test]
    async fn interrupted_queue_only_retries_repeatable_actions() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::query(
            "CREATE TABLE offline_sync_queue (
                action_type TEXT, status TEXT, last_error TEXT, next_retry_at TEXT, updated_at TEXT
            )",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO offline_sync_queue (action_type, status) VALUES
                ('mark_unread', 'processing'), ('send', 'processing'),
                ('move', 'processing'), ('forward', 'pending')",
        )
        .execute(&pool)
        .await
        .unwrap();

        recover_interrupted_queue(&pool).await.unwrap();
        let rows: Vec<(String, String, bool)> = sqlx::query_as(
            "SELECT action_type, status, last_error IS NOT NULL FROM offline_sync_queue ORDER BY rowid",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            rows,
            [
                ("mark_unread".into(), "pending".into(), true),
                ("send".into(), "dead".into(), true),
                ("move".into(), "dead".into(), true),
                ("forward".into(), "pending".into(), false),
            ]
        );
    }

    #[tokio::test]
    async fn a_delayed_read_retry_cannot_overwrite_a_newer_unread_action() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::query(
            "CREATE TABLE offline_sync_queue (
                id INTEGER PRIMARY KEY, action_type TEXT, target_uid TEXT, target_folder TEXT,
                status TEXT, last_error TEXT, next_retry_at TEXT, updated_at TEXT,
                uid_validity INTEGER, payload_json TEXT
             )",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO offline_sync_queue (action_type, target_uid, target_folder, status) VALUES
                ('mark_read', '42', 'INBOX', 'failed'),
                ('mark_read', '42', 'Archive', 'failed'),
                ('mark_unread', '42', 'INBOX', 'done')",
        )
        .execute(&pool)
        .await
        .unwrap();

        discard_superseded_mail_actions(&pool).await.unwrap();
        let statuses: Vec<String> =
            sqlx::query_scalar("SELECT status FROM offline_sync_queue ORDER BY id")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(statuses, ["done", "failed", "done"]);
    }

    #[tokio::test]
    async fn delayed_label_and_move_retries_do_not_overwrite_newer_actions() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::query(
            "CREATE TABLE offline_sync_queue (
                id INTEGER PRIMARY KEY, action_type TEXT, target_uid TEXT, target_folder TEXT,
                status TEXT, last_error TEXT, next_retry_at TEXT, updated_at TEXT,
                uid_validity INTEGER, payload_json TEXT
            )",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            r#"INSERT INTO offline_sync_queue
                (action_type, target_uid, target_folder, status, uid_validity, payload_json) VALUES
                ('label_remove', '42', 'INBOX', 'failed', 7, '{"label":"Work"}'),
                ('label_remove', '42', 'INBOX', 'failed', 7, '{"label":"Other"}'),
                ('label_remove', '42', 'Archive', 'failed', 7, '{"label":"Work"}'),
                ('label_remove', '42', 'INBOX', 'failed', 6, '{"label":"Work"}'),
                ('label_remove', '42', 'INBOX', 'failed', 7, 'invalid JSON'),
                ('label_add', '42', 'INBOX', 'done', 7, '{"label":"Work"}'),
                ('label_add', '43', 'INBOX', 'failed', 7, '{"label":"Planning"}'),
                ('label_remove', '43', 'INBOX', 'done', 7, '{"label":"planning"}'),
                ('move', '44', 'INBOX', 'failed', 7, '{"destination":"Folder A"}'),
                ('move', '44', 'INBOX', 'done', 7, '{"destination":"Folder B"}'),
                ('move', '45', 'INBOX', 'failed', 7, '{"destination":"Folder A"}'),
                ('delete', '45', 'INBOX', 'done', 7, '{}')"#,
        )
        .execute(&pool)
        .await
        .unwrap();

        discard_superseded_mail_actions(&pool).await.unwrap();
        let statuses: Vec<String> =
            sqlx::query_scalar("SELECT status FROM offline_sync_queue ORDER BY id")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(
            statuses,
            [
                "done", "failed", "failed", "failed", "failed", "done", "done", "done", "done",
                "done", "done", "done",
            ]
        );
    }

    #[test]
    fn caching_inline_attachments_preserves_remote_links_for_the_renderer() {
        let html = r#"<img src="cid:logo"><img src="https://example.test/pixel.png">"#;
        let attachments = std::collections::HashMap::from([(
            "cid:logo".to_string(),
            "/api/offline/1/attachment".to_string(),
        )]);
        assert_eq!(
            rewrite_html_inline_image_srcs(html, &attachments),
            r#"<img src="/api/offline/1/attachment"><img src="https://example.test/pixel.png">"#,
        );
    }

    #[tokio::test]
    async fn queued_removal_preserves_the_source_for_retry_and_never_reuses_its_uid() {
        for action in ["move", "delete"] {
            let pool = SqlitePoolOptions::new()
                .max_connections(1)
                .connect("sqlite::memory:")
                .await
                .unwrap();
            sqlx::query("CREATE TABLE local_mail_cache (uid TEXT, folder TEXT, uid_validity INTEGER, UNIQUE(uid, folder))")
                .execute(&pool)
                .await
                .unwrap();
            sqlx::query(
                "CREATE TABLE offline_sync_queue (
                    target_uid TEXT, target_folder TEXT, action_type TEXT, status TEXT, uid_validity INTEGER
                )",
            )
            .execute(&pool)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO local_mail_cache VALUES ('123', 'INBOX', 5), ('123', 'Trash', 5)",
            )
            .execute(&pool)
            .await
            .unwrap();

            let mut tx = pool.begin().await.unwrap();
            sqlx::query("INSERT INTO offline_sync_queue VALUES ('123', 'INBOX', ?, 'pending', 5)")
                .bind(action)
                .execute(&mut *tx)
                .await
                .unwrap();
            apply_local_action_side_effects(
                &mut tx,
                action,
                Some("123"),
                Some("INBOX"),
                &json!({ "destination": "Archive" }),
            )
            .await
            .unwrap();
            tx.commit().await.unwrap();

            let visible_query = format!(
                "SELECT folder FROM local_mail_cache WHERE {VISIBLE_CACHED_MAIL} ORDER BY folder"
            );
            let pending: Vec<String> = sqlx::query_scalar(&visible_query)
                .fetch_all(&pool)
                .await
                .unwrap();
            assert_eq!(pending, ["Trash"]);

            sqlx::query("UPDATE offline_sync_queue SET status = 'failed'")
                .execute(&pool)
                .await
                .unwrap();
            let failed: Vec<String> = sqlx::query_scalar(&visible_query)
                .fetch_all(&pool)
                .await
                .unwrap();
            assert_eq!(failed, ["INBOX", "Trash"]);

            let mut tx = pool.begin().await.unwrap();
            remove_cached_source(&mut tx, "123", "INBOX", Some(5))
                .await
                .unwrap();
            sqlx::query("UPDATE offline_sync_queue SET status = 'done'")
                .execute(&mut *tx)
                .await
                .unwrap();
            tx.commit().await.unwrap();
            let remaining: Vec<String> = sqlx::query_scalar("SELECT folder FROM local_mail_cache")
                .fetch_all(&pool)
                .await
                .unwrap();
            assert_eq!(remaining, ["Trash"]);
        }
    }

    #[test]
    fn apply_subject_prefix_adds_prefix_once() {
        assert_eq!(apply_subject_prefix("Fwd:", "Hello"), "Fwd: Hello");
        assert_eq!(apply_subject_prefix("Fwd:", "Fwd: Hello"), "Fwd: Hello");
        assert_eq!(apply_subject_prefix("Fwd:", "fwd: Hello"), "fwd: Hello");
        assert_eq!(apply_subject_prefix("Fwd:", ""), "Fwd:");
        assert_eq!(apply_subject_prefix("", "Hello"), "Hello");
    }

    #[test]
    fn parse_reply_seed_from_raw_includes_reply_to() {
        let raw = concat!(
            "From: sender@example.com\r\n",
            "To: me@example.com\r\n",
            "Reply-To: Reply Person <reply@example.com>\r\n",
            "Message-ID: <m1>\r\n",
            "\r\n",
            "Hello\r\n",
        );
        let seed = parse_reply_seed_from_raw(raw.as_bytes());
        assert_eq!(
            seed.get("reply_to").and_then(|v| v.as_str()).unwrap_or(""),
            "Reply Person <reply@example.com>"
        );
        assert_eq!(
            seed.get("message_id")
                .and_then(|v| v.as_str())
                .unwrap_or(""),
            "<m1>"
        );
    }

    #[test]
    fn forward_keeps_the_original_when_mime_exceeds_the_parse_limit() {
        assert!(!forward_original_as_eml(
            "inline",
            b"Subject: Ordinary\r\n\r\nBody"
        ));
        let raw = "Content-Type: text/plain\r\n".repeat(257);
        assert!(forward_original_as_eml("copy", raw.as_bytes()));
    }

    #[test]
    fn prepare_forward_from_raw_falls_back_to_eml_attachment() {
        let prepared = prepare_forward_from_raw("1", b"", "Fwd:");
        assert_eq!(prepared.format, OutgoingMailFormat::Plain);
        assert_eq!(prepared.attachments.len(), 1);
        assert_eq!(prepared.attachments[0].filename, "forwarded.eml");
        assert_eq!(prepared.attachments[0].content_type, "message/rfc822");
        assert_eq!(prepared.subject, "Fwd:");
    }

    #[test]
    fn prepare_forward_downgrades_inline_attachment_without_content_id() {
        let raw = concat!(
            "From: sender@example.com\r\n",
            "To: me@example.com\r\n",
            "Subject: Hello\r\n",
            "MIME-Version: 1.0\r\n",
            "Content-Type: multipart/mixed; boundary=\"b\"\r\n",
            "\r\n",
            "--b\r\n",
            "Content-Type: text/html; charset=utf-8\r\n",
            "\r\n",
            "<html><body>Hi</body></html>\r\n",
            "--b\r\n",
            "Content-Type: image/png\r\n",
            "Content-Disposition: inline; filename=\"x.png\"\r\n",
            "Content-Transfer-Encoding: base64\r\n",
            "\r\n",
            "aGVsbG8=\r\n",
            "--b--\r\n",
        );
        let prepared = prepare_forward_from_raw("1", raw.as_bytes(), "Fwd:");
        assert!(!prepared.attachments.is_empty());
        let inline = prepared
            .attachments
            .iter()
            .find(|att| att.filename == "x.png")
            .expect("expected x.png attachment");
        assert_eq!(
            inline.disposition,
            OutgoingAttachmentDisposition::Attachment
        );
        assert!(inline.content_id.is_none());
        assert_eq!(prepared.subject, "Fwd: Hello");
        assert_eq!(prepared.format, OutgoingMailFormat::Html);
    }

    const SYNC_TEST_HEADER: &[u8] = b"From: sender@example.test\r\nSubject: Retry me\r\n\r\n";
    const SYNC_TEST_BODY: &[u8] =
        b"From: sender@example.test\r\nSubject: Retry me\r\n\r\nComplete message\r\n";
    const SYNC_TEST_EMPTY_BODY: &[u8] = b"Subject: Empty\r\n\r\n";

    async fn body_sync_server(
        imap: &Arc<ImapState>,
        generation: u32,
        disconnect_mid_fetch: bool,
    ) -> tokio::task::JoinHandle<Vec<u32>> {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let (reader, mut writer) = socket.into_split();
            let mut lines = BufReader::new(reader).lines();
            writer.write_all(b"* OK IMAP fixture\r\n").await.unwrap();
            let mut bodies = Vec::new();
            while let Some(line) = lines.next_line().await.unwrap() {
                let (tag, command) = line.split_once(' ').unwrap();
                if command.starts_with("SELECT ") {
                    writer
                        .write_all(
                            format!("* 2 EXISTS\r\n* OK [UIDVALIDITY {generation}] fixture\r\n")
                                .as_bytes(),
                        )
                        .await
                        .unwrap();
                } else if command == "UID SEARCH UID 41:*" || command == "UID SEARCH UID 1:*" {
                    writer.write_all(b"* SEARCH 42 43\r\n").await.unwrap();
                } else if command == "UID SEARCH UID 44:*" {
                    writer.write_all(b"* SEARCH 43\r\n").await.unwrap();
                } else if command == "UID SEARCH UID 41" {
                    writer.write_all(b"* SEARCH\r\n").await.unwrap();
                } else if let Some(fields) = command.strip_prefix("UID FETCH ") {
                    let (uids, query) = fields.split_once(' ').unwrap();
                    if query.starts_with("(BODY.PEEK[HEADER") {
                        for uid in uids.split(',') {
                            writer
                                .write_all(
                                    format!(
                                        "* 1 FETCH (UID {uid} FLAGS () BODY[HEADER] {{{}}}\r\n",
                                        SYNC_TEST_HEADER.len()
                                    )
                                    .as_bytes(),
                                )
                                .await
                                .unwrap();
                            writer.write_all(SYNC_TEST_HEADER).await.unwrap();
                            writer.write_all(b")\r\n").await.unwrap();
                        }
                    } else {
                        let uid: u32 = uids.parse().unwrap();
                        bodies.push(uid);
                        if uid != 41 {
                            let raw = if uid == 42 {
                                SYNC_TEST_BODY
                            } else {
                                SYNC_TEST_EMPTY_BODY
                            };
                            writer
                                .write_all(
                                    format!(
                                        "* 1 FETCH (UID {uid} RFC822.SIZE {} BODY[] {{{}}}\r\n",
                                        raw.len(),
                                        raw.len()
                                    )
                                    .as_bytes(),
                                )
                                .await
                                .unwrap();
                            if disconnect_mid_fetch && uid == 42 {
                                writer.write_all(&raw[..20]).await.unwrap();
                                return bodies;
                            }
                            writer.write_all(raw).await.unwrap();
                            writer.write_all(b")\r\n").await.unwrap();
                        }
                    }
                } else {
                    assert!(
                        command.starts_with("LOGIN "),
                        "unexpected IMAP command: {command}"
                    );
                }
                writer
                    .write_all(format!("{tag} OK fixture\r\n").as_bytes())
                    .await
                    .unwrap();
            }
            bodies
        });
        let imap = imap.clone();
        tokio::task::spawn_blocking(move || {
            imap_session::connect_and_login(
                &imap,
                1,
                "sender@example.test",
                "fixture",
                "127.0.0.1",
                port,
                "NONE",
            )
        })
        .await
        .unwrap()
        .unwrap();
        server
    }

    #[tokio::test]
    async fn initial_and_incremental_sync_recover_interrupted_bodies_without_new_uids() {
        for initial in [true, false] {
            let directory = tempfile::tempdir().unwrap();
            tokio::fs::write(
                directory.path().join("security_settings.json"),
                r#"{"data_encrypted":false}"#,
            )
            .await
            .unwrap();
            let app = Arc::new(
                AppState::initialize(Some(directory.path().to_owned()))
                    .await
                    .unwrap(),
            );
            let file = directory.path().join("body-test.sqlite");
            let options = sqlx::sqlite::SqliteConnectOptions::new()
                .filename(&file)
                .create_if_missing(true);
            let pool = SqlitePoolOptions::new()
                .connect_with(options.clone())
                .await
                .unwrap();
            db::init_user_db(&pool).await.unwrap();
            init_body_fetches(&pool).await.unwrap();
            upsert_folder_metadata(&pool, "INBOX").await.unwrap();
            record_mailbox_generation(&pool, "INBOX", 7).await.unwrap();
            let imap = Arc::new(ImapState::new());
            let broken = body_sync_server(&imap, 7, true).await;
            let policy = SyncPolicy {
                enabled: true,
                mode: "by_count".into(),
                value: Some(2),
                cache_raw_rfc822: !initial,
            };
            add_rule(&pool, "Star", "text:Complete", r#"[{"type":"star"}]"#).await;
            if initial {
                sync_specific_uids(&app, &pool, &imap, 1, "INBOX", (7, &[42, 43]))
                    .await
                    .unwrap();
                drain_body_fetches(&pool, &imap, 1, "INBOX", 7, policy.cache_raw_rfc822, 2)
                    .await
                    .unwrap();
            } else {
                advance_mailbox_checkpoint(&pool, "INBOX", 7, 40)
                    .await
                    .unwrap();
                sync_single_mailbox(&app, &pool, &imap, 1, "INBOX", &policy)
                    .await
                    .unwrap();
            }
            assert_eq!(broken.await.unwrap(), [42]);
            assert!(!imap_session::has_session(&imap, 1));
            let pending: Vec<(u32, i64, bool)> = sqlx::query_as(
                "SELECT uid, attempts, retry_at > unixepoch() FROM offline_body_fetches ORDER BY uid",
            ).fetch_all(&pool).await.unwrap();
            assert_eq!(pending, [(42, 1, true), (43, 0, false)]);
            let partial: bool = sqlx::query_scalar(
                "SELECT raw_rfc822 IS NOT NULL OR plain_body IS NOT NULL OR html_body IS NOT NULL
                 FROM local_mail_cache WHERE uid = '42'",
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            assert!(!partial);
            assert_eq!(activity_count(&pool).await, 0);

            pool.close().await;
            let pool = SqlitePoolOptions::new()
                .connect_with(options)
                .await
                .unwrap();
            sqlx::query("UPDATE offline_body_fetches SET retry_at = 0")
                .execute(&pool)
                .await
                .unwrap();
            sqlx::query("INSERT INTO local_mail_cache (uid, folder, uid_validity) VALUES ('41', 'INBOX', 7)")
                .execute(&pool).await.unwrap();
            let imap = Arc::new(ImapState::new());
            let recovered = body_sync_server(&imap, 7, false).await;
            for _ in 0..2 {
                sync_single_mailbox(&app, &pool, &imap, 1, "INBOX", &policy)
                    .await
                    .unwrap();
            }
            drop(imap);
            assert_eq!(recovered.await.unwrap(), [41, 41, 42, 43]);
            let rows: Vec<(String, bool, String, Option<Vec<u8>>)> = sqlx::query_as(
                "SELECT uid, flagged, plain_body, raw_rfc822 FROM local_mail_cache ORDER BY uid",
            )
            .fetch_all(&pool)
            .await
            .unwrap();
            assert_eq!(
                rows,
                [
                    (
                        "42".into(),
                        !initial,
                        "Complete message\r\n".into(),
                        (!initial).then(|| SYNC_TEST_BODY.to_vec())
                    ),
                    (
                        "43".into(),
                        false,
                        String::new(),
                        (!initial).then(|| SYNC_TEST_EMPTY_BODY.to_vec())
                    ),
                ]
            );
            assert_eq!(activity_count(&pool).await, i64::from(!initial));
            assert_eq!(queued_steps(&pool).await.len(), usize::from(!initial));
            let pending: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM offline_body_fetches")
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(pending, 0);

            sqlx::query("INSERT INTO offline_body_fetches (folder, uid_validity, uid) VALUES ('INBOX', 7, 42)")
                .execute(&pool).await.unwrap();
            let imap = Arc::new(ImapState::new());
            let replaced = body_sync_server(&imap, 8, false).await;
            sync_single_mailbox(&app, &pool, &imap, 1, "INBOX", &policy)
                .await
                .unwrap();
            drop(imap);
            assert_eq!(replaced.await.unwrap(), [42, 43]);
            let generations: Vec<u32> =
                sqlx::query_scalar("SELECT DISTINCT uid_validity FROM local_mail_cache")
                    .fetch_all(&pool)
                    .await
                    .unwrap();
            assert_eq!(generations, [8]);
            let pending: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM offline_body_fetches")
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(pending, 0);
        }
    }

    async fn rules_pool() -> SqlitePool {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        db::init_user_db(&pool).await.unwrap();
        sqlx::query(
            "INSERT INTO local_mail_cache
                 (uid, folder, uid_validity, sender_address, subject, seen, flagged, date_ms)
             VALUES ('1', 'INBOX', 7, 'news@shop.example', 'Big sale', 0, 0, 30),
                    ('2', 'INBOX', 7, 'friend@example.com', 'Lunch?', 0, 0, 20),
                    ('3', 'INBOX', 7, 'news@shop.example', 'Weekly offers', 0, 0, 10),
                    ('4', 'Archive', 7, 'news@shop.example', 'Old sale', 0, 0, 5)",
        )
        .execute(&pool)
        .await
        .unwrap();
        pool
    }

    async fn add_rule(pool: &SqlitePool, name: &str, expression: &str, actions: &str) -> i64 {
        sqlx::query_scalar(
            "INSERT INTO mail_rules (name, expression, actions_json) VALUES (?, ?, ?) RETURNING id",
        )
        .bind(name)
        .bind(expression)
        .bind(actions)
        .fetch_one(pool)
        .await
        .unwrap()
    }

    async fn mail_state(pool: &SqlitePool) -> Vec<(String, String, bool, bool, String)> {
        sqlx::query_as(
            "SELECT uid, folder, seen, flagged, COALESCE(labels_json, '[]')
             FROM local_mail_cache ORDER BY folder, uid",
        )
        .fetch_all(pool)
        .await
        .unwrap()
    }

    async fn queued_steps(pool: &SqlitePool) -> Vec<(String, String, String)> {
        sqlx::query_as(
            "SELECT action_type, target_uid, payload_json FROM offline_sync_queue ORDER BY id",
        )
        .fetch_all(pool)
        .await
        .unwrap()
    }

    async fn activity_count(pool: &SqlitePool) -> i64 {
        sqlx::query_scalar("SELECT COUNT(*) FROM rule_activity_log")
            .fetch_one(pool)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn ingest_runs_enabled_rules_on_new_inbox_mail_once() {
        let pool = rules_pool().await;
        add_rule(
            &pool,
            "Shop",
            "from:news@shop",
            r#"[{"type":"mark_read"},{"type":"move_to_folder","folder":"Promotions"},
                {"type":"star"},{"type":"add_label","label":"Deals"}]"#,
        )
        .await;
        let off = add_rule(&pool, "Off", "from:friend", r#"[{"type":"delete"}]"#).await;
        sqlx::query("UPDATE mail_rules SET enabled = 0 WHERE id = ?")
            .bind(off)
            .execute(&pool)
            .await
            .unwrap();

        // Only incremental INBOX syncs filter mail.
        assert!(ingest_rules_for(&pool, "INBOX", 0).await.is_empty());
        assert!(ingest_rules_for(&pool, "Archive", 9).await.is_empty());
        let rules = ingest_rules_for(&pool, "inbox", 9).await;
        assert_eq!(rules.len(), 1);

        for uid in ["1", "2"] {
            execute_rules_on_cached_mail(
                &pool,
                3,
                &rules,
                "INBOX",
                (uid, 7),
                RULE_SOURCE_AUTOMATIC,
            )
            .await
            .unwrap();
        }
        let state = mail_state(&pool).await;
        let first = state
            .iter()
            .find(|row| row.0 == "1" && row.1 == "INBOX")
            .unwrap();
        assert!(first.2 && first.3, "marked read and starred locally");
        assert!(first.4.contains("Deals"));
        let second = state.iter().find(|row| row.0 == "2").unwrap();
        assert!(!second.2 && !second.3, "the disabled rule did nothing");

        let steps = queued_steps(&pool).await;
        let types: Vec<_> = steps.iter().map(|step| step.0.as_str()).collect();
        // The move is queued last so that earlier steps still find the message.
        assert_eq!(types, ["mark_read", "star", "label_add", "move"]);
        assert!(steps.iter().all(|step| step.1 == "1"));
        assert_eq!(steps[3].2, r#"{"destination":"Promotions"}"#);

        let log = load_rule_activity(&pool, 3, None).await.unwrap();
        assert_eq!(log.len(), 1);
        assert_eq!(log[0].rule_name, "Shop");
        assert_eq!(log[0].source, RULE_SOURCE_AUTOMATIC);
        assert_eq!(log[0].subject, "Big sale");
        assert!(log[0].action_summary.contains("move_to_folder:Promotions"));
        assert!(load_rule_activity(&pool, 4, None).await.unwrap().is_empty());

        // A repeated sync of the same message changes nothing.
        let again = execute_rules_on_cached_mail(
            &pool,
            3,
            &rules,
            "INBOX",
            ("1", 7),
            RULE_SOURCE_AUTOMATIC,
        )
        .await
        .unwrap();
        assert_eq!(again, RuleExecution::default());
        assert_eq!(queued_steps(&pool).await.len(), 4);
        assert_eq!(activity_count(&pool).await, 1);
    }

    #[tokio::test]
    async fn rule_delete_only_queues_a_move_to_known_trash() {
        let pool = rules_pool().await;
        add_rule(&pool, "Shop", "from:news@shop", r#"[{"type":"delete"}]"#).await;
        let rules = ingest_rules_for(&pool, "INBOX", 7).await;
        let run = |mailbox| {
            execute_rules_on_cached_mail(&pool, 3, &rules, mailbox, ("1", 7), RULE_SOURCE_AUTOMATIC)
        };
        assert_eq!(
            run("INBOX").await.unwrap(),
            RuleExecution {
                matched: true,
                queued: 0
            }
        );
        let entries = [crate::mail_models::MailboxEntry {
            name: "[Provider]/Silinenler".into(),
            role: Some("trash".into()),
            selectable: true,
        }];
        db::cache_mailbox_entries(&pool, &entries).await.unwrap();
        sqlx::query(
            "UPDATE local_mail_cache SET folder = '[Provider]/Silinenler' WHERE folder = 'Archive'",
        )
        .execute(&pool)
        .await
        .unwrap();
        assert_eq!(run("INBOX").await.unwrap().queued, 1);
        assert_eq!(
            execute_rules_on_cached_mail(
                &pool,
                3,
                &rules,
                "[Provider]/Silinenler",
                ("4", 7),
                RULE_SOURCE_MANUAL
            )
            .await
            .unwrap(),
            RuleExecution {
                matched: true,
                queued: 0
            }
        );
        assert_eq!(
            queued_steps(&pool).await,
            vec![(
                "move".into(),
                "1".into(),
                r#"{"destination":"[Provider]/Silinenler"}"#.into()
            )]
        );
    }

    #[tokio::test]
    async fn blocked_sender_delete_preserves_mail_until_a_trash_move_succeeds() {
        let pool = rules_pool().await;
        let rule = crate::models::BlockedSenderRecord {
            id: 1,
            sender: "news@shop.example".into(),
            action_type: "delete".into(),
            target_folder: None,
            created_at: String::new(),
        };
        let entries = [
            crate::mail_models::MailboxEntry {
                name: "Trash".into(),
                role: None,
                selectable: true,
            },
            crate::mail_models::MailboxEntry {
                name: "Silinenler".into(),
                role: Some("trash".into()),
                selectable: true,
            },
        ];
        let trash = trash_mailbox(&entries);
        assert_eq!(trash, Some("Silinenler"));
        assert_eq!(blocked_sender_destination(&rule, "INBOX", None), None);
        assert_eq!(blocked_sender_destination(&rule, "Silinenler", trash), None);
        let destination = blocked_sender_destination(&rule, "INBOX", trash).unwrap();
        for _ in 0..2 {
            queue_blocked_sender_move(
                &mut pool.acquire().await.unwrap(),
                "1",
                "INBOX",
                Some(7),
                destination,
            )
            .await
            .unwrap();
        }
        assert_eq!(
            queued_steps(&pool).await,
            vec![(
                "move".into(),
                "1".into(),
                r#"{"destination":"Silinenler"}"#.into()
            )]
        );
        assert!(mail_state(&pool)
            .await
            .iter()
            .any(|row| row.0 == "1" && row.1 == "INBOX"));
    }

    #[test]
    fn legacy_unconfirmed_queue_rows_cannot_take_the_permanent_delete_path() {
        assert!(is_legacy_delete("delete", &json!({})));
        assert!(is_legacy_delete("delete", &json!({"permanent": "true"})));
        assert!(!is_legacy_delete("delete", &json!({"permanent": true})));
        assert!(!is_legacy_delete("move", &json!({})));
    }

    #[tokio::test]
    async fn dry_run_counts_every_match_without_changing_anything() {
        let pool = rules_pool().await;
        let rule = add_rule(
            &pool,
            "Shop",
            "from:news@shop",
            r#"[{"type":"mark_read"},{"type":"delete"}]"#,
        )
        .await;
        let before = mail_state(&pool).await;

        let request: ApplyRuleRequest = serde_json::from_value(json!({ "rule_id": rule })).unwrap();
        assert!(request.dry_run, "dry run unless asked otherwise");
        let response = apply_rule_to_cached_mail(&pool, 3, request).await.unwrap();
        assert!(response.dry_run);
        assert_eq!(response.mailbox, "INBOX");
        assert_eq!(
            (response.scanned, response.matched, response.applied),
            (3, 2, 0)
        );
        let subjects: Vec<_> = response
            .samples
            .iter()
            .map(|s| s.subject.as_str())
            .collect();
        assert_eq!(subjects, ["Big sale", "Weekly offers"]);

        assert_eq!(mail_state(&pool).await, before);
        assert!(queued_steps(&pool).await.is_empty());
        assert_eq!(activity_count(&pool).await, 0);

        let missing: ApplyRuleRequest =
            serde_json::from_value(json!({ "rule_id": rule + 1 })).unwrap();
        assert!(apply_rule_to_cached_mail(&pool, 3, missing).await.is_err());
    }

    #[tokio::test]
    async fn applying_a_rule_changes_matches_and_logs_them() {
        let pool = rules_pool().await;
        let rule = add_rule(&pool, "Shop", "from:news@shop", r#"[{"type":"mark_read"}]"#).await;
        // A disabled rule can still be applied by hand.
        sqlx::query("UPDATE mail_rules SET enabled = 0")
            .execute(&pool)
            .await
            .unwrap();

        let apply = || {
            serde_json::from_value::<ApplyRuleRequest>(
                json!({ "rule_id": rule, "mailbox": "inbox", "dry_run": false }),
            )
            .unwrap()
        };
        let response = apply_rule_to_cached_mail(&pool, 3, apply()).await.unwrap();
        assert!(!response.dry_run);
        assert_eq!((response.matched, response.applied), (2, 2));

        let seen: Vec<_> = mail_state(&pool)
            .await
            .into_iter()
            .filter(|row| row.2)
            .map(|row| (row.0, row.1))
            .collect();
        assert_eq!(
            seen,
            [("1".into(), "INBOX".into()), ("3".into(), "INBOX".into())]
        );
        let steps = queued_steps(&pool).await;
        assert_eq!(steps.len(), 2);
        assert!(steps.iter().all(|step| step.0 == "mark_read"));

        let log = load_rule_activity(&pool, 3, None).await.unwrap();
        assert_eq!(log.len(), 2);
        assert!(log.iter().all(|entry| entry.source == RULE_SOURCE_MANUAL
            && entry.rule_id == rule
            && entry.action_summary == "mark_read"));

        // Applying again finds nothing left to do.
        let repeat = apply_rule_to_cached_mail(&pool, 3, apply()).await.unwrap();
        assert_eq!((repeat.matched, repeat.applied), (2, 0));
        assert_eq!(queued_steps(&pool).await.len(), 2);
        assert_eq!(activity_count(&pool).await, 2);
    }

    #[tokio::test]
    async fn rule_activity_keeps_only_the_newest_entries_per_account() {
        let pool = rules_pool().await;
        for account in [3, 4] {
            sqlx::query(
                "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
                 INSERT INTO rule_activity_log
                     (account_id, rule_id, rule_name, mail_uid, mailbox, action_summary)
                 SELECT ?, 1, 'r', i, 'INBOX', 'star' FROM n",
            )
            .bind(RULE_ACTIVITY_RETENTION)
            .bind(account)
            .execute(&pool)
            .await
            .unwrap();
        }
        let rules = load_rules(&pool).await.unwrap();
        assert!(rules.is_empty());
        let rule = add_rule(&pool, "Star", "from:friend", r#"[{"type":"star"}]"#).await;
        let rules = load_rules(&pool).await.unwrap();
        execute_rules_on_cached_mail(&pool, 3, &rules, "INBOX", ("2", 7), RULE_SOURCE_AUTOMATIC)
            .await
            .unwrap();

        let count = |account: i64| {
            let pool = pool.clone();
            async move {
                sqlx::query_scalar::<_, i64>(
                    "SELECT COUNT(*) FROM rule_activity_log WHERE account_id = ?",
                )
                .bind(account)
                .fetch_one(&pool)
                .await
                .unwrap()
            }
        };
        assert_eq!(count(3).await, RULE_ACTIVITY_RETENTION);
        assert_eq!(count(4).await, RULE_ACTIVITY_RETENTION);
        let newest = load_rule_activity(&pool, 3, Some(1)).await.unwrap();
        assert_eq!(newest[0].rule_id, rule);
        let oldest_left: String = sqlx::query_scalar(
            "SELECT mail_uid FROM rule_activity_log WHERE account_id = 3 ORDER BY id LIMIT 1",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(oldest_left, "2");
    }
}
