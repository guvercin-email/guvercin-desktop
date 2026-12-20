//! HTTP handlers for Google and Microsoft OAuth onboarding.
//!
//! The browser never sees any OAuth token: the loopback exchange happens
//! entirely in the backend and only the resulting email / display name are
//! surfaced to the UI. Tokens live in `oauth`'s in-memory state until the
//! account is finalized, at which point the refresh token is persisted in the
//! (SQLCipher-encrypted) accounts table.

use std::sync::Arc;

use axum::{extract::Path, extract::State, http::StatusCode, response::IntoResponse, Json};
use serde::Deserialize;
use serde_json::json;

use crate::db::AppState;
use crate::i18n::tr;
use crate::models::OfflineSetupPayload;
use crate::{
    imap_client,
    oauth::{self, Provider},
    offline_routes,
};

/// GET /api/oauth/google/config — lets the UI know whether to offer Google.
pub async fn google_config() -> impl IntoResponse {
    Json(json!({ "configured": oauth::is_configured() }))
}

/// POST /api/oauth/google/begin — start consent, open the browser.
pub async fn google_begin() -> impl IntoResponse {
    if !oauth::is_configured() {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({
                "configured": false,
                "message": tr("Google sign-in is not configured in this build."),
            })),
        )
            .into_response();
    }

    match oauth::begin_flow(Provider::Google).await {
        Ok(begin) => (
            StatusCode::OK,
            Json(json!({
                "configured": true,
                "flow_id": begin.flow_id,
                "auth_url": begin.auth_url,
            })),
        )
            .into_response(),
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "configured": true, "message": e })),
        )
            .into_response(),
    }
}

/// GET /api/oauth/google/status/:flow_id — poll for completion.
pub async fn google_status(Path(flow_id): Path<String>) -> impl IntoResponse {
    match oauth::flow_status(Provider::Google, &flow_id) {
        oauth::FlowStatus::Pending => {
            (StatusCode::OK, Json(json!({ "status": "pending" }))).into_response()
        }
        oauth::FlowStatus::Ready {
            email,
            display_name,
        } => (
            StatusCode::OK,
            Json(json!({
                "status": "ready",
                "email": email,
                "display_name": display_name,
            })),
        )
            .into_response(),
        oauth::FlowStatus::Error(message) => (
            StatusCode::OK,
            Json(json!({ "status": "error", "message": message })),
        )
            .into_response(),
        oauth::FlowStatus::Unknown => (
            StatusCode::NOT_FOUND,
            Json(json!({ "status": "unknown", "message": tr("Sign-in session expired.") })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
pub struct GooglePreviewBody {
    pub flow_id: String,
}

/// POST /api/oauth/google/mailboxes-preview — folder/label tree for onboarding,
/// fetched over IMAP XOAUTH2 using the just-authorized (not-yet-saved) token.
pub async fn google_mailboxes_preview(Json(body): Json<GooglePreviewBody>) -> impl IntoResponse {
    let Some((email, access_token)) = oauth::peek_ready(&body.flow_id) else {
        return (
            StatusCode::CONFLICT,
            Json(json!({ "status": "error", "message": tr("Sign-in session expired.") })),
        )
            .into_response();
    };

    match imap_client::preview_mailboxes_xoauth2(
        oauth::GMAIL_IMAP_HOST,
        &email,
        &access_token,
        oauth::GMAIL_IMAP_PORT as u16,
        oauth::GMAIL_SSL_MODE,
    )
    .await
    {
        Ok(mailboxes) => {
            let (folders, labels) = crate::mail_models::split_mailboxes(&mailboxes);
            (
                StatusCode::OK,
                Json(json!({ "mailboxes": mailboxes, "folders": folders, "labels": labels })),
            )
                .into_response()
        }
        Err(err) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "status": "error", "message": err })),
        )
            .into_response(),
    }
}

pub async fn microsoft_status() -> impl IntoResponse {
    Json(json!({
        "configured": Provider::Microsoft.client_id().is_some(),
        "provider": oauth::PROVIDER_MICROSOFT,
    }))
}

pub async fn microsoft_start() -> impl IntoResponse {
    match oauth::begin_flow(Provider::Microsoft).await {
        Ok(begin) => Json(json!({
            "flow_id": begin.flow_id,
            "auth_url": begin.auth_url,
        }))
        .into_response(),
        Err(error) => (StatusCode::BAD_GATEWAY, Json(json!({ "error": error }))).into_response(),
    }
}

pub async fn microsoft_poll(Path(flow_id): Path<String>) -> impl IntoResponse {
    let body = match oauth::flow_status(Provider::Microsoft, &flow_id) {
        oauth::FlowStatus::Pending => json!({ "status": "pending" }),
        oauth::FlowStatus::Ready {
            email,
            display_name,
        } => json!({
            "status": "ready",
            "email": email,
            "display_name": display_name,
        }),
        oauth::FlowStatus::Error(error) => json!({ "status": "error", "error": error }),
        oauth::FlowStatus::Unknown => json!({
            "status": "error", "error": tr("Sign-in session expired."),
        }),
    };
    Json(body)
}

#[derive(Deserialize)]
pub struct CompleteBody {
    pub flow_id: String,
    pub language: Option<String>,
    pub font: Option<String>,
    pub theme: Option<String>,
    pub offline: Option<OfflineSetupPayload>,
}

/// POST /api/oauth/google/finalize — create/update the Gmail account.
pub async fn google_finalize(
    State(state): State<Arc<AppState>>,
    Json(body): Json<CompleteBody>,
) -> impl IntoResponse {
    complete_account(state, body, Provider::Google).await
}

pub async fn microsoft_complete(
    State(state): State<Arc<AppState>>,
    Json(body): Json<CompleteBody>,
) -> impl IntoResponse {
    complete_account(state, body, Provider::Microsoft).await
}

async fn complete_account(
    state: Arc<AppState>,
    body: CompleteBody,
    provider: Provider,
) -> axum::response::Response {
    let Some(completed) = oauth::take_completed(provider, &body.flow_id) else {
        let message = match provider {
            Provider::Google => tr("Sign-in session expired. Please sign in with Google again."),
            Provider::Microsoft => {
                tr("Sign-in session expired. Please sign in with Microsoft again.")
            }
        };
        return (
            StatusCode::CONFLICT,
            Json(json!({ "status": "error", "message": message })),
        )
            .into_response();
    };

    let language = body.language.unwrap_or_else(|| "en".to_string());
    let font = body.font.unwrap_or_else(|| "Arial".to_string());
    let theme = body.theme.unwrap_or_else(|| "SYSTEM".to_string());

    let inner = match state.ensure_ready(true).await {
        Ok(inner) => inner,
        Err(e) => return e.into_response(),
    };

    let email = completed.email.trim();
    let display_name = completed.display_name.trim();
    let (imap_host, imap_port, smtp_host, smtp_port, ssl_mode, smtp_ssl_mode) = match provider {
        Provider::Google => (
            oauth::GMAIL_IMAP_HOST,
            oauth::GMAIL_IMAP_PORT,
            oauth::GMAIL_SMTP_HOST,
            oauth::GMAIL_SMTP_PORT,
            oauth::GMAIL_SSL_MODE,
            oauth::GMAIL_SSL_MODE,
        ),
        Provider::Microsoft => (
            "outlook.office365.com",
            993,
            "smtp.office365.com",
            587,
            "SSL",
            "STARTTLS",
        ),
    };

    let account_id = sqlx::query_scalar::<_, i64>(
        r#"
        INSERT INTO accounts
            (email_address, display_name, provider_type, imap_host, imap_port,
             smtp_host, smtp_port, language, theme, font, auth_token, ssl_mode, smtp_ssl_mode)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(email_address) DO UPDATE SET
            display_name = excluded.display_name, provider_type = excluded.provider_type,
            imap_host = excluded.imap_host, imap_port = excluded.imap_port,
            smtp_host = excluded.smtp_host, smtp_port = excluded.smtp_port,
            language = excluded.language, theme = excluded.theme, font = excluded.font,
            auth_token = excluded.auth_token, ssl_mode = excluded.ssl_mode,
            smtp_ssl_mode = excluded.smtp_ssl_mode
        RETURNING account_id
        "#,
    )
    .bind(email)
    .bind(display_name)
    .bind(provider.account_type())
    .bind(imap_host)
    .bind(imap_port)
    .bind(smtp_host)
    .bind(smtp_port)
    .bind(&language)
    .bind(&theme)
    .bind(&font)
    .bind(&completed.refresh_token)
    .bind(ssl_mode)
    .bind(smtp_ssl_mode)
    .fetch_one(&inner.general_pool)
    .await;
    let account_id = match account_id {
        Ok(id) => id,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "status": "error", "message": format!("Database error: {e}") })),
            )
                .into_response()
        }
    };

    oauth::seed_account_token(
        account_id,
        provider,
        &completed.refresh_token,
        completed.access_token,
        completed.access_expires_at,
    );

    let sync_enabled = body.offline.as_ref().is_none_or(|setup| setup.enabled);
    if let Err(e) = offline_routes::save_offline_setup(&state, account_id, body.offline).await {
        return e.into_response();
    }
    if sync_enabled || provider == Provider::Google {
        offline_routes::spawn_initial_sync(state.clone(), account_id);
    }

    Json(json!({
        "status": "success",
        "account_id": account_id,
        "email_address": email,
        "display_name": display_name,
        "provider_type": provider.account_type(),
        "imap_host": imap_host,
        "imap_port": imap_port,
        "smtp_host": smtp_host,
        "smtp_port": smtp_port,
        "ssl_mode": ssl_mode,
        "language": language,
        "font": font,
        "theme": theme,
    }))
    .into_response()
}

#[derive(Deserialize)]
pub struct GoogleReconnectBody {
    pub flow_id: String,
    pub account_id: i64,
}

/// POST /api/oauth/google/reconnect — upgrade an existing Gmail account's scopes.
///
/// Unlike `google_finalize`, this only swaps the stored refresh token for the
/// freshly-consented one (which now carries Calendar/Contacts/Tasks scope) and
/// refreshes the cached access token. It deliberately does NOT touch offline mail
/// settings or re-run the initial mailbox sync, so granting calendar access from
/// the Calendar tab never disturbs the user's mail configuration. The re-consented
/// Google account must be the same address as the account being reconnected.
pub async fn google_reconnect(
    State(state): State<Arc<AppState>>,
    Json(body): Json<GoogleReconnectBody>,
) -> impl IntoResponse {
    let Some(completed) = oauth::take_completed(Provider::Google, &body.flow_id) else {
        return (
            StatusCode::CONFLICT,
            Json(json!({
                "status": "error",
                "message": tr("Sign-in session expired. Please sign in with Google again."),
            })),
        )
            .into_response();
    };

    let inner = match state.ensure_ready(false).await {
        Ok(inner) => inner,
        Err(e) => return e.into_response(),
    };

    let account_email: Option<String> = match sqlx::query_scalar(
        "SELECT email_address FROM accounts WHERE account_id = ? AND provider_type = ?",
    )
    .bind(body.account_id)
    .bind(oauth::PROVIDER_GMAIL)
    .fetch_optional(&inner.general_pool)
    .await
    {
        Ok(v) => v,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "status": "error", "message": format!("Database error: {e}") })),
            )
                .into_response()
        }
    };
    let Some(account_email) = account_email else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "status": "error", "message": tr("Account not found.") })),
        )
            .into_response();
    };

    // Guard against reconnecting with a different Google identity, which would
    // silently point one account's calendar at another mailbox.
    if !account_email
        .trim()
        .eq_ignore_ascii_case(completed.email.trim())
    {
        return (
            StatusCode::CONFLICT,
            Json(json!({
                "status": "error",
                "message": tr("That is a different Google account. Sign in with the same address as this account."),
            })),
        )
            .into_response();
    }

    let result = sqlx::query(
        "UPDATE accounts SET auth_token = ? WHERE account_id = ? AND provider_type = ?",
    )
    .bind(&completed.refresh_token)
    .bind(body.account_id)
    .bind(oauth::PROVIDER_GMAIL)
    .execute(&inner.general_pool)
    .await;
    match result {
        Ok(result) if result.rows_affected() == 0 => {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "status": "error", "message": tr("Account not found.") })),
            )
                .into_response();
        }
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({
                    "status": "error", "message": format!("Database error: {e}"),
                })),
            )
                .into_response();
        }
        Ok(_) => {}
    }

    // Refresh the cached access token so the very next sync uses the new scopes.
    oauth::seed_account_token(
        body.account_id,
        Provider::Google,
        &completed.refresh_token,
        completed.access_token,
        completed.access_expires_at,
    );

    (
        StatusCode::OK,
        Json(json!({ "status": "success", "granted": true })),
    )
        .into_response()
}
