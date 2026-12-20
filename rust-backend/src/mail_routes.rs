use crate::db;
use crate::safe_fetch::{self, FetchError};
use axum::http::HeaderValue;
use axum::{
    body::{Body, Bytes},
    extract::{Json, Path, Query, State},
    http::{
        header::{CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_TYPE},
        StatusCode,
    },
    response::{IntoResponse, Response},
};
use base64::prelude::BASE64_STANDARD;
use base64::Engine;
use chrono::{DateTime, Utc};
use mailparse::MailHeaderMap;
use serde::Deserialize;
use serde_json::json;
use sqlx::Row;
use std::{collections::HashMap, sync::Arc};
use tokio::sync::Mutex;

use crate::{
    error::AppError,
    imap_session::{self, ImapState},
    mail_models::{
        merge_mailbox_label_into_preview, AdvancedSearchRequest, AdvancedSearchResponse,
        AttachmentInfo, ConnectImapBody, MailContent, MailListResponse, MailboxListResponse,
    },
};

pub struct MailAppState {
    pub _db: Arc<crate::db::AppState>,
    pub imap: Arc<ImapState>,
    pub sync_locks: Mutex<HashMap<i64, Arc<Mutex<()>>>>,
}

impl MailAppState {
    pub(crate) async fn account_sync_lock(&self, account_id: i64) -> Arc<Mutex<()>> {
        self.sync_locks
            .lock()
            .await
            .entry(account_id)
            .or_default()
            .clone()
    }
}

#[derive(Debug, Deserialize)]
pub struct ImportPreviewQuery {
    pub kind: String,
}

pub async fn post_import_preview(
    Path(_account_id): Path<i64>,
    Query(q): Query<ImportPreviewQuery>,
    bytes: Bytes,
) -> impl IntoResponse {
    let kind = q.kind.trim().to_ascii_lowercase();
    if kind != "eml" && kind != "msg" {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "kind must be eml or msg" })),
        )
            .into_response();
    }

    let import_id = format!("import-{}", Utc::now().timestamp_millis());
    let raw = bytes.to_vec();

    let mut content: MailContent = if kind == "eml" {
        imap_session::parse_mail_content_with_attachment_data(import_id.clone(), &raw)
    } else {
        fn looks_like_cfb(raw: &[u8]) -> bool {
            const MAGIC: [u8; 8] = [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];
            raw.len() >= MAGIC.len() && raw[..MAGIC.len()] == MAGIC
        }

        // guvercin currently exports "MSG" as RFC822 raw bytes (IMAP raw), not a real CFB .msg file.
        // Only try the .msg parser if the file looks like a real CFB container; otherwise treat as RFC822.
        if !looks_like_cfb(&raw) {
            imap_session::parse_mail_content_with_attachment_data(import_id.clone(), &raw)
        } else {
            let parsed = std::panic::catch_unwind(|| tiny_msg::Email::from_bytes(&raw));
            let email = match parsed {
                Ok(email) => email,
                Err(_) => {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(json!({ "error": "Invalid .msg file" })),
                    )
                        .into_response();
                }
            };

            let (from_name, from_address) = email
                .from
                .clone()
                .unwrap_or_else(|| (String::new(), String::new()));
            let subject = email.subject.clone().unwrap_or_default();
            let date = email
                .sent_date
                .map(|dt| dt.to_rfc3339())
                .unwrap_or_default();

            let body = email.body.clone().unwrap_or_default();
            let body_trim = body.trim_start().to_ascii_lowercase();
            let looks_like_html = body_trim.starts_with("<!doctype")
                || body_trim.starts_with("<html")
                || body_trim.starts_with("<body")
                || body.contains("</div>")
                || body.contains("</p>");

            let (html_body, plain_body) = if looks_like_html {
                (body, String::new())
            } else {
                (String::new(), body)
            };

            let cc_value = email
                .cc
                .iter()
                .map(|(name, addr)| {
                    let name = name.trim();
                    let addr = addr.trim();
                    if !name.is_empty() && !addr.is_empty() {
                        format!("{name} <{addr}>")
                    } else if !addr.is_empty() {
                        addr.to_string()
                    } else {
                        name.to_string()
                    }
                })
                .filter(|v| !v.trim().is_empty())
                .collect::<Vec<_>>()
                .join(", ");

            let bcc_value = email
                .bcc
                .iter()
                .map(|(name, addr)| {
                    let name = name.trim();
                    let addr = addr.trim();
                    if !name.is_empty() && !addr.is_empty() {
                        format!("{name} <{addr}>")
                    } else if !addr.is_empty() {
                        addr.to_string()
                    } else {
                        name.to_string()
                    }
                })
                .filter(|v| !v.trim().is_empty())
                .collect::<Vec<_>>()
                .join(", ");

            let attachments = email
                .attachments
                .iter()
                .enumerate()
                .map(|(idx, attachment)| AttachmentInfo {
                    id: idx.to_string(),
                    filename: attachment.name.clone(),
                    content_type: "application/octet-stream".to_string(),
                    size: attachment.data.len(),
                    is_inline: false,
                    data_base64: Some(BASE64_STANDARD.encode(&attachment.data)),
                    content_id: None,
                })
                .collect::<Vec<_>>();

            MailContent {
                id: import_id.clone(),
                subject,
                from_name,
                from_address,
                cc: cc_value,
                bcc: bcc_value,
                date,
                html_body,
                plain_body,
                attachments,
                list_unsubscribe: None,
                auth_status: None,
                draft_send_options: None,
            }
        }
    };

    if content.subject.trim().is_empty() {
        content.subject = "(No Subject)".to_string();
    }
    if content.date.trim().is_empty() {
        content.date = Utc::now().to_rfc3339();
    }
    if content.from_address.trim().is_empty() {
        content.from_address = "unknown".to_string();
    }

    let mail = json!({
        "id": import_id,
        "name": content.from_name.clone(),
        "address": content.from_address.clone(),
        "subject": content.subject.clone(),
        "date": content.date.clone(),
        "seen": true,
        "flagged": false,
        "recipient_to": "",
        "size": raw.len(),
        "importance": 0,
        "content_type": "text/plain",
        "category": "",
        "labels": [],
        "isImported": true,
    });

    (
        StatusCode::OK,
        Json(json!({ "mail": mail, "content": content })),
    )
        .into_response()
}

#[derive(Debug, Deserialize)]
pub struct ProxyImageQuery {
    pub url: String,
}

pub async fn get_proxy_image(
    Path(_account_id): Path<i64>,
    Query(q): Query<ProxyImageQuery>,
) -> impl IntoResponse {
    let url = q.url.trim();
    if url.is_empty() || url.len() > 4096 {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "url is required" })),
        )
            .into_response();
    }
    let url = match reqwest::Url::parse(url) {
        Ok(url) if safe_fetch::is_public_image_url(&url) => url,
        _ => {
            return (
                StatusCode::BAD_REQUEST,
                "Image URL must have a public HTTP or HTTPS destination",
            )
                .into_response()
        }
    };

    if safe_fetch::is_tracking_pixel_url(&url) {
        return (StatusCode::FORBIDDEN, "Tracking pixel blocked").into_response();
    }

    let response = match safe_fetch::get(url).await {
        Ok(resp) => resp,
        Err(e) => {
            let message = match e {
                FetchError::Status(status) => format!("upstream status {status}"),
                FetchError::Request(message) => message,
                FetchError::Blocked | FetchError::TooLarge => "Image could not be fetched".into(),
            };
            return (StatusCode::BAD_GATEWAY, Json(json!({ "error": message }))).into_response();
        }
    };

    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_string();

    let mime = content_type.split(';').next().unwrap_or_default().trim();
    if !matches!(
        mime.to_ascii_lowercase().as_str(),
        "image/jpeg"
            | "image/png"
            | "image/gif"
            | "image/webp"
            | "image/avif"
            | "image/bmp"
            | "image/x-icon"
            | "image/vnd.microsoft.icon"
    ) {
        return (
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Unsupported image format",
        )
            .into_response();
    }

    const MAX_IMAGE_BYTES: usize = 10 * 1024 * 1024;
    let bytes = match safe_fetch::read_limited(response, MAX_IMAGE_BYTES).await {
        Ok(bytes) => bytes,
        Err(FetchError::TooLarge) => {
            return (StatusCode::PAYLOAD_TOO_LARGE, "Image is too large").into_response()
        }
        Err(_) => return (StatusCode::BAD_GATEWAY, "Could not read image").into_response(),
    };

    let builder = Response::builder()
        .status(StatusCode::OK)
        .header(
            CONTENT_TYPE,
            HeaderValue::from_str(&content_type)
                .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream")),
        )
        .header("Cache-Control", "private, max-age=86400");

    builder
        .body(Body::from(bytes))
        .unwrap_or_else(|_| {
            Response::builder()
                .status(StatusCode::INTERNAL_SERVER_ERROR)
                .body(Body::empty())
                .unwrap()
        })
        .into_response()
}

pub async fn connect_imap(
    State(state): State<Arc<MailAppState>>,
    Json(body): Json<ConnectImapBody>,
) -> impl IntoResponse {
    let inner = match state._db.ensure_ready(false).await {
        Ok(inner) => inner,
        Err(e) => return e.into_response(),
    };
    let provider = match sqlx::query_scalar::<_, String>(
        "SELECT provider_type FROM accounts WHERE account_id = ?",
    )
    .bind(body.account_id)
    .fetch_optional(&inner.general_pool)
    .await
    {
        Ok(provider) => provider,
        Err(e) => return crate::error::AppError::from(e).into_response(),
    };
    if provider.as_deref().is_some_and(crate::oauth::uses_xoauth2) {
        return connect_imap_stored(State(state), Path(body.account_id))
            .await
            .into_response();
    }

    let result = tokio::task::spawn_blocking({
        let imap_state = state.imap.clone();
        let email = body.email.clone();
        let password = body.password.clone();
        let host = body.imap_host.clone();
        let port = body.imap_port.unwrap_or(143) as u16;
        let ssl = body.ssl_mode.clone();
        let id = body.account_id;
        move || {
            imap_session::connect_and_login(&imap_state, id, &email, &password, &host, port, &ssl)
        }
    })
    .await
    .unwrap_or_else(|e| Err(format!("Task panic: {e}")));

    if result.is_ok() {
        let _ = sqlx::query(
            "UPDATE accounts SET auth_token = ?, ssl_mode = ? WHERE account_id = ? AND provider_type = ?",
        )
        .bind(&body.password)
        .bind(&body.ssl_mode)
        .bind(body.account_id)
        .bind(provider)
        .execute(&inner.general_pool)
        .await;
    }

    match result {
        Ok(()) => (StatusCode::OK, Json(json!({"status": "connected"}))).into_response(),
        Err(e) => (StatusCode::BAD_GATEWAY, Json(json!({"error": e}))).into_response(),
    }
}

pub async fn connect_imap_stored(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
) -> impl IntoResponse {
    let pool = match state._db.ensure_ready(false).await {
        Ok(inner) => inner.general_pool.clone(),
        Err(e) => return e.into_response(),
    };

    let account = match sqlx::query(
        "SELECT email_address, imap_host, imap_port, auth_token, ssl_mode, provider_type FROM accounts WHERE account_id = ?",
    )
    .bind(account_id)
    .fetch_one(&pool)
    .await {
        Ok(a) => a,
        Err(_) => return (StatusCode::NOT_FOUND, Json(json!({"error": "Account not found"}))).into_response(),
    };

    let email: String = account
        .try_get::<Option<String>, _>("email_address")
        .unwrap_or_default()
        .unwrap_or_default();
    let host: String = account
        .try_get::<Option<String>, _>("imap_host")
        .unwrap_or_default()
        .unwrap_or_default();
    let port: i64 = account
        .try_get::<Option<i64>, _>("imap_port")
        .unwrap_or_default()
        .unwrap_or(143);
    let password: String = account
        .try_get::<Option<String>, _>("auth_token")
        .unwrap_or_default()
        .unwrap_or_default();
    let ssl: String = account
        .try_get::<Option<String>, _>("ssl_mode")
        .unwrap_or_default()
        .unwrap_or_else(|| "STARTTLS".to_string());
    let provider: String = account
        .try_get::<Option<String>, _>("provider_type")
        .unwrap_or_default()
        .unwrap_or_default();

    let uses_xoauth2 = crate::oauth::uses_xoauth2(&provider);

    // Fetch the access token asynchronously before opening the blocking IMAP connection.
    let secret: String = if uses_xoauth2 {
        match crate::oauth::access_token_for_account(&pool, account_id, &provider).await {
            Ok(tok) => tok,
            Err(e) => return (StatusCode::BAD_GATEWAY, Json(json!({"error": e}))).into_response(),
        }
    } else {
        password
    };

    if secret.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "No credentials stored"})),
        )
            .into_response();
    }

    let result = tokio::task::spawn_blocking({
        let imap_state = state.imap.clone();
        move || {
            if uses_xoauth2 {
                imap_session::connect_and_login_xoauth2(
                    &imap_state,
                    account_id,
                    &email,
                    &secret,
                    &host,
                    port as u16,
                    &ssl,
                )
            } else {
                imap_session::connect_and_login(
                    &imap_state,
                    account_id,
                    &email,
                    &secret,
                    &host,
                    port as u16,
                    &ssl,
                )
            }
        }
    })
    .await
    .unwrap_or_else(|e| Err(format!("Task panic: {e}")));

    match result {
        Ok(()) => (StatusCode::OK, Json(json!({"status": "connected"}))).into_response(),
        Err(e) => (StatusCode::BAD_GATEWAY, Json(json!({"error": e}))).into_response(),
    }
}

pub async fn get_mailboxes(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
) -> impl IntoResponse {
    let entries = tokio::task::spawn_blocking({
        let imap_state = state.imap.clone();
        move || imap_session::list_mailboxes_detailed(&imap_state, account_id)
    })
    .await
    .unwrap_or_default();

    if !entries.is_empty() {
        match db::get_user_db_pool(&state._db, account_id).await {
            Ok(pool) => {
                if let Err(error) = db::cache_mailbox_entries(&pool, &entries).await {
                    tracing::warn!(account_id, %error, "Could not cache mailbox roles");
                }
            }
            Err(error) => tracing::warn!(account_id, %error, "Could not open mailbox role cache"),
        }
    }
    Json(MailboxListResponse::from_entries(entries))
}

#[derive(Deserialize)]
pub struct MailListQuery {
    #[serde(default = "default_inbox")]
    pub mailbox: String,
    #[serde(default = "default_page")]
    pub page: usize,
    #[serde(default = "default_per_page")]
    pub per_page: usize,
}
fn default_inbox() -> String {
    "INBOX".into()
}
fn default_page() -> usize {
    1
}
fn default_per_page() -> usize {
    50
}

#[derive(Deserialize)]
pub struct MailContentQuery {
    #[serde(default = "default_inbox")]
    pub mailbox: String,
    pub uid_validity: Option<u32>,
}

#[derive(Deserialize)]
pub struct MailboxCreateBody {
    pub name: String,
}

pub async fn get_mail_list(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Query(q): Query<MailListQuery>,
) -> Result<Json<MailListResponse>, AppError> {
    let sync_lock = state.account_sync_lock(account_id).await;
    let _guard = sync_lock.lock().await;
    let mailbox = crate::mail_models::mailbox_identity(&q.mailbox).to_string();
    let imap_session::MailboxPage {
        generation,
        total,
        mut previews,
    } = tokio::task::spawn_blocking({
        let imap_state = state.imap.clone();
        let mailbox = mailbox.clone();
        move || {
            imap_session::fetch_mail_list(
                &imap_state,
                account_id,
                &mailbox,
                q.page,
                q.per_page,
                None,
            )
        }
    })
    .await
    .map_err(|error| AppError::BadRequest(error.to_string()))?
    .map_err(AppError::BadRequest)?;

    previews
        .iter_mut()
        .for_each(|mail| merge_mailbox_label_into_preview(mail, &mailbox));

    if let Ok(pool) = crate::db::get_user_db_pool(&state._db, account_id).await {
        crate::offline_routes::record_mailbox_generation(&pool, &mailbox, generation).await?;
        for mail in &previews {
            let _ = crate::offline_routes::cache_mail_preview(&pool, &mailbox, mail).await;
        }
    }

    Ok(Json(MailListResponse {
        total_count: total,
        mails: previews,
    }))
}

pub async fn search_advanced(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(body): Json<AdvancedSearchRequest>,
) -> impl IntoResponse {
    if matches!(body.scope, crate::mail_models::SearchScope::Mailboxes) && body.mailboxes.is_empty()
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "mailboxes must be provided when scope=mailboxes" })),
        )
            .into_response();
    }

    let result = tokio::task::spawn_blocking({
        let imap_state = state.imap.clone();
        let req = body.clone();
        move || imap_session::advanced_search(&imap_state, account_id, &req)
    })
    .await
    .unwrap_or_else(|e| Err(format!("Task panic: {e}")));

    match result {
        Ok(mails) => Json(AdvancedSearchResponse {
            total_count: mails.len(),
            mails,
        })
        .into_response(),
        Err(error) => (StatusCode::BAD_GATEWAY, Json(json!({ "error": error }))).into_response(),
    }
}

pub async fn create_mailbox(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(body): Json<MailboxCreateBody>,
) -> impl IntoResponse {
    let mailbox = body.name.trim().to_string();
    if mailbox.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Mailbox name is required" })),
        )
            .into_response();
    }

    let result = tokio::task::spawn_blocking({
        let imap_state = state.imap.clone();
        move || imap_session::create_mailbox(&imap_state, account_id, &mailbox)
    })
    .await
    .unwrap_or_else(|e| Err(format!("Task panic: {e}")));

    match result {
        Ok(()) => (StatusCode::OK, Json(json!({ "status": "created" }))).into_response(),
        Err(error) => (StatusCode::BAD_GATEWAY, Json(json!({ "error": error }))).into_response(),
    }
}

#[derive(Deserialize)]
pub struct ListUnsubscribeRequest {
    url: String,
}

pub async fn post_list_unsubscribe(Json(body): Json<ListUnsubscribeRequest>) -> impl IntoResponse {
    let Some(url) =
        crate::list_unsubscribe::parse_url(&body.url).filter(|url| url.scheme() == "https")
    else {
        return StatusCode::BAD_REQUEST;
    };

    match safe_fetch::post_list_unsubscribe(url).await {
        Ok(()) => StatusCode::NO_CONTENT,
        Err(_) => StatusCode::BAD_GATEWAY,
    }
}

fn is_remote_draft(mailbox: &str, raw: &[u8]) -> bool {
    crate::offline_routes::is_drafts_mailbox_name(mailbox)
        || crate::offline_drafts::has_draft_tracking_header(raw)
}

fn parse_opened_mail(uid: String, raw: &[u8], is_draft: bool) -> crate::mail_models::MailContent {
    if is_draft {
        let mut content = imap_session::parse_mail_content_with_attachment_data(uid, raw);
        content.draft_send_options = crate::offline_routes::draft_send_options_from_raw(raw);
        content
    } else {
        imap_session::parse_mail_content(uid, raw)
    }
}

pub async fn get_mail_content(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, uid)): Path<(i64, String)>,
    Query(q): Query<MailContentQuery>,
) -> impl IntoResponse {
    let uid_for_response = uid.clone();
    let raw = tokio::task::spawn_blocking({
        let imap_state = state.imap.clone();
        let uid = uid.clone();
        let mailbox = q.mailbox.clone();
        move || {
            imap_session::fetch_mail_raw_with_validity(
                &imap_state,
                account_id,
                &mailbox,
                &uid,
                q.uid_validity,
            )
        }
    })
    .await
    .ok()
    .flatten();

    if let Some((raw_bytes, uid_validity)) = raw {
        let is_drafts_mailbox = is_remote_draft(&q.mailbox, &raw_bytes);
        let mut content = parse_opened_mail(uid_for_response, &raw_bytes, is_drafts_mailbox);
        let local_html = if is_drafts_mailbox {
            content.html_body.clone()
        } else {
            crate::offline_routes::rewrite_inline_attachment_urls(
                &content,
                &format!("/api/offline/{account_id}/local-content/{uid}"),
                &q.mailbox,
                uid_validity,
            )
        };
        let cached = if let Ok(pool) = crate::db::get_user_db_pool(&state._db, account_id).await {
            let date_ms: i64 = DateTime::parse_from_rfc2822(&content.date)
                .map(|dt| dt.timestamp_millis())
                .unwrap_or(0);
            sqlx::query(
                r#"
                UPDATE local_mail_cache
                SET plain_body = ?, html_body = ?, date_value = ?, date_ms = ?, cc_value = ?, bcc_value = ?, raw_rfc822 = ?, updated_at = CURRENT_TIMESTAMP
                WHERE uid = ? AND folder = ? AND uid_validity = ?
                "#,
            )
            .bind(&content.plain_body)
            .bind(&local_html)
            .bind(&content.date)
            .bind(date_ms)
            .bind(&content.cc)
            .bind(&content.bcc)
            .bind(raw_bytes)
            .bind(&content.id)
            .bind(&q.mailbox)
            .bind(uid_validity)
            .execute(&pool)
            .await
            .is_ok_and(|result| result.rows_affected() > 0)
        } else {
            false
        };
        if cached {
            content.html_body = local_html;
        } else if !is_drafts_mailbox {
            content.html_body = crate::offline_routes::rewrite_inline_attachment_urls(
                &content,
                &format!("/api/mail/{account_id}/content/{uid}"),
                &q.mailbox,
                uid_validity,
            );
        }
        Json(content).into_response()
    } else {
        (
            StatusCode::NOT_FOUND,
            Json(json!({"error": "Mail not found"})),
        )
            .into_response()
    }
}

pub async fn get_mail_raw(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, uid)): Path<(i64, String)>,
    Query(q): Query<MailContentQuery>,
) -> impl IntoResponse {
    let file_name = if uid.trim().is_empty() {
        "message.msg".to_string()
    } else {
        format!("{uid}.msg")
    };

    let raw = tokio::task::spawn_blocking({
        let imap_state = state.imap.clone();
        let uid = uid.clone();
        let mailbox = q.mailbox.clone();
        move || {
            imap_session::fetch_mail_raw_in_mailbox(
                &imap_state,
                account_id,
                &mailbox,
                &uid,
                q.uid_validity,
            )
        }
    })
    .await
    .ok()
    .flatten();

    if let Some(raw_bytes) = raw {
        let disposition = crate::http_headers::attachment_disposition(&file_name);
        return Response::builder()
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
            .into_response();
    }

    (
        StatusCode::NOT_FOUND,
        Json(json!({"error": "Mail not found"})),
    )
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

pub async fn get_reply_seed(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, uid)): Path<(i64, String)>,
    Query(q): Query<MailContentQuery>,
) -> impl IntoResponse {
    let raw = tokio::task::spawn_blocking({
        let imap_state = state.imap.clone();
        let uid = uid.clone();
        let mailbox = q.mailbox.clone();
        move || {
            imap_session::fetch_mail_raw_in_mailbox(
                &imap_state,
                account_id,
                &mailbox,
                &uid,
                q.uid_validity,
            )
        }
    })
    .await
    .ok()
    .flatten();

    if let Some(raw_bytes) = raw {
        Json(parse_reply_seed_from_raw(&raw_bytes)).into_response()
    } else {
        (
            StatusCode::NOT_FOUND,
            Json(json!({"error": "Mail not found"})),
        )
            .into_response()
    }
}

pub async fn download_attachment(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, uid, attachment_index)): Path<(i64, String, usize)>,
    Query(q): Query<MailContentQuery>,
) -> impl IntoResponse {
    let raw = tokio::task::spawn_blocking({
        let imap_state = state.imap.clone();
        let uid = uid.clone();
        let mailbox = q.mailbox.clone();
        move || {
            imap_session::fetch_mail_raw_in_mailbox(
                &imap_state,
                account_id,
                &mailbox,
                &uid,
                q.uid_validity,
            )
        }
    })
    .await
    .ok()
    .flatten();

    if let Some(raw_bytes) = raw {
        if let Some((info, data)) =
            imap_session::find_attachment_bytes(&raw_bytes, attachment_index)
        {
            let disposition = crate::http_headers::attachment_disposition(&info.filename);
            let response = Response::builder()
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
                });
            return response;
        }
        return (
            StatusCode::NOT_FOUND,
            Json(json!({"error": "Attachment not found"})),
        )
            .into_response();
    }

    (
        StatusCode::NOT_FOUND,
        Json(json!({"error": "Mail not found"})),
    )
        .into_response()
}

pub async fn disconnect_imap(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
) -> impl IntoResponse {
    tokio::task::spawn_blocking({
        let imap_state = state.imap.clone();
        move || imap_session::disconnect(&imap_state, account_id)
    })
    .await
    .ok();

    (StatusCode::OK, Json(json!({"status": "disconnected"}))).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opening_remote_draft_restores_schedule_and_receipts() {
        let raw = b"Subject: Draft\r\nX-Guvercin-Scheduled-Send: 2030-01-02T03:04:05Z\r\nX-Guvercin-Read-Receipt: yes\r\nX-Guvercin-Delivery-Receipt: yes\r\n\r\nBody";
        let options = parse_opened_mail("42".into(), raw, true)
            .draft_send_options
            .unwrap();
        assert_eq!(
            options.scheduled_send_at.as_deref(),
            Some("2030-01-02T03:04:05Z")
        );
        assert!(options.request_read_receipt && options.request_delivery_receipt);
        assert!(parse_opened_mail("42".into(), raw, false)
            .draft_send_options
            .is_none());
    }

    #[test]
    fn opening_a_saved_draft_in_a_custom_folder_restores_options() {
        let raw = b"Subject: Draft\r\nX-Guvercin-Draft-Key: local-draft\r\nX-Guvercin-Read-Receipt: yes\r\n\r\nBody";
        let content = parse_opened_mail("42".into(), raw, is_remote_draft("Mail/Unsent", raw));
        assert!(content.draft_send_options.unwrap().request_read_receipt);
    }

    #[test]
    fn parse_reply_seed_from_raw_includes_reply_to() {
        let raw = concat!(
            "From: sender@example.com\r\n",
            "To: me@example.com\r\n",
            "Reply-To: reply@example.com\r\n",
            "Message-ID: <m1>\r\n",
            "\r\n",
            "Hello\r\n",
        );
        let seed = parse_reply_seed_from_raw(raw.as_bytes());
        assert_eq!(
            seed.get("reply_to").and_then(|v| v.as_str()).unwrap_or(""),
            "reply@example.com"
        );
        assert_eq!(
            seed.get("message_id")
                .and_then(|v| v.as_str())
                .unwrap_or(""),
            "<m1>"
        );
    }
}
