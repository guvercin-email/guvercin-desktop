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
    pub account_id: Option<i64>,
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
    if let Some(account_id) = body.account_id {
        reconnect_account(state, account_id, &body.flow_id, Provider::Microsoft).await
    } else {
        complete_account(state, body, Provider::Microsoft).await
    }
}

const OUTLOOK_PERSONAL_SMTP: &str = "smtp-mail.outlook.com";
const MICROSOFT_365_SMTP: &str = "smtp.office365.com";

async fn complete_account(
    state: Arc<AppState>,
    body: CompleteBody,
    provider: Provider,
) -> axum::response::Response {
    let inner = match state.ensure_ready(true).await {
        Ok(inner) => inner,
        Err(error) => return error.into_response(),
    };

    let Some((completed, microsoft_personal)) = oauth::take_completed(provider, &body.flow_id)
    else {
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
            if microsoft_personal {
                OUTLOOK_PERSONAL_SMTP
            } else {
                MICROSOFT_365_SMTP
            },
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
    reconnect_account(state, body.account_id, &body.flow_id, Provider::Google).await
}

async fn reconnect_account(
    state: Arc<AppState>,
    account_id: i64,
    flow_id: &str,
    provider: Provider,
) -> axum::response::Response {
    let inner = match state.ensure_ready(false).await {
        Ok(inner) => inner,
        Err(error) => return error.into_response(),
    };
    let _guard = oauth::lock_account_refresh(account_id).await;

    let Some((completed, microsoft_personal)) = oauth::take_completed(provider, flow_id) else {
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

    let result = replace_refresh_token(
        &inner.general_pool,
        account_id,
        provider,
        &completed,
        microsoft_personal,
    )
    .await;
    match result {
        Ok(ReconnectResult::Updated) => {
            oauth::seed_account_token(
                account_id,
                provider,
                &completed.refresh_token,
                completed.access_token,
                completed.access_expires_at,
            );
            Json(json!({ "status": "success", "granted": true, "account_id": account_id }))
                .into_response()
        }
        Ok(ReconnectResult::Missing) => (
            StatusCode::NOT_FOUND,
            Json(json!({ "status": "error", "message": tr("Account not found.") })),
        )
            .into_response(),
        Ok(ReconnectResult::DifferentAddress) => {
            let message = match provider {
                Provider::Google => tr("That is a different Google account. Sign in with the same address as this account."),
                Provider::Microsoft => tr("That is a different Microsoft account. Sign in with the same address as this account."),
            };
            (
                StatusCode::CONFLICT,
                Json(json!({ "status": "error", "message": message })),
            )
                .into_response()
        }
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "status": "error", "message": format!("Database error: {error}") })),
        )
            .into_response(),
    }
}

#[derive(Debug, PartialEq, Eq)]
enum ReconnectResult {
    Updated,
    Missing,
    DifferentAddress,
}

async fn replace_refresh_token(
    pool: &sqlx::SqlitePool,
    account_id: i64,
    provider: Provider,
    completed: &oauth::CompletedFlow,
    microsoft_personal: bool,
) -> Result<ReconnectResult, sqlx::Error> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let account_email: Option<String> = sqlx::query_scalar(
        "SELECT email_address FROM accounts WHERE account_id = ? AND provider_type = ?",
    )
    .bind(account_id)
    .bind(provider.account_type())
    .fetch_optional(&mut *tx)
    .await?;

    let Some(account_email) = account_email else {
        return Ok(ReconnectResult::Missing);
    };
    if !account_email
        .trim()
        .eq_ignore_ascii_case(completed.email.trim())
    {
        return Ok(ReconnectResult::DifferentAddress);
    }

    // Upgrade the previously shipped personal SMTP default when reconnecting.
    sqlx::query(
        "UPDATE accounts SET auth_token = ?,
         smtp_host = CASE WHEN ? AND smtp_host = ? AND smtp_port = 587
                              AND smtp_ssl_mode = 'STARTTLS' THEN ? ELSE smtp_host END
         WHERE account_id = ?",
    )
    .bind(&completed.refresh_token)
    .bind(provider == Provider::Microsoft && microsoft_personal)
    .bind(MICROSOFT_365_SMTP)
    .bind(OUTLOOK_PERSONAL_SMTP)
    .bind(account_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(ReconnectResult::Updated)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn microsoft_complete_reconnects_without_resetting_offline_setup() {
        let directory = std::env::temp_dir().join(format!(
            "guvercin-microsoft-reconnect-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(
            directory.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let state = Arc::new(AppState::initialize(Some(directory.clone())).await.unwrap());
        let inner = state.ensure_ready(true).await.unwrap();
        let account_id: i64 = sqlx::query_scalar(
            "INSERT INTO accounts (account_id, email_address, provider_type, auth_token, theme)
             VALUES (4100, 'mail@example.test', 'microsoft', 'old', 'DARK') RETURNING account_id",
        )
        .fetch_one(&inner.general_pool)
        .await
        .unwrap();
        let pool = crate::db::get_user_db_pool(&state, account_id)
            .await
            .unwrap();
        sqlx::query("UPDATE offline_config SET enabled = 0 WHERE id = 1")
            .execute(&pool)
            .await
            .unwrap();

        for (email, status) in [
            ("different@example.test", StatusCode::CONFLICT),
            ("MAIL@EXAMPLE.TEST", StatusCode::OK),
        ] {
            let flow_id = oauth::fixture_flow(
                Provider::Microsoft,
                Ok(oauth::CompletedFlow {
                    email: email.into(),
                    display_name: email.into(),
                    refresh_token: "new".into(),
                    access_token: "access".into(),
                    access_expires_at: std::time::Instant::now(),
                }),
            );
            let response = microsoft_complete(
                State(state.clone()),
                Json(CompleteBody {
                    flow_id,
                    account_id: Some(account_id),
                    language: None,
                    theme: None,
                    font: None,
                    offline: None,
                }),
            )
            .await
            .into_response();
            assert_eq!(response.status(), status);
        }

        let stored: (String, String) = sqlx::query_as("SELECT auth_token, theme FROM accounts")
            .fetch_one(&inner.general_pool)
            .await
            .unwrap();
        assert_eq!(stored, ("new".into(), "DARK".into()));
        let enabled: bool = sqlx::query_scalar("SELECT enabled FROM offline_config WHERE id = 1")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert!(!enabled);
        oauth::invalidate_account_token(account_id);
        pool.close().await;
        inner.general_pool.close().await;
        drop((pool, inner, state));
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn microsoft_reconnect_updates_only_the_requested_matching_account() {
        let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::raw_sql(
            "CREATE TABLE accounts (account_id INTEGER PRIMARY KEY, provider_type TEXT,
                email_address TEXT, auth_token TEXT, smtp_host TEXT, language TEXT,
                smtp_port INTEGER DEFAULT 587, smtp_ssl_mode TEXT DEFAULT 'STARTTLS');
            INSERT INTO accounts (account_id, provider_type, email_address, auth_token, smtp_host, language) VALUES
                (1, 'microsoft', 'one@outlook.com', 'old-one', 'smtp.office365.com', 'tr'),
                (2, 'microsoft', 'two@outlook.com', 'old-two', 'other-smtp', 'en'),
                (3, 'gmail', 'one@outlook.com', 'old-google', 'google-smtp', 'en');",
        )
        .execute(&pool)
        .await
        .unwrap();
        let flow = oauth::CompletedFlow {
            email: "One@Outlook.com".into(),
            display_name: "New Name".into(),
            refresh_token: "fresh".into(),
            access_token: "access".into(),
            access_expires_at: std::time::Instant::now(),
        };

        for (id, expected) in [
            (2, ReconnectResult::DifferentAddress),
            (3, ReconnectResult::Missing),
            (1, ReconnectResult::Updated),
        ] {
            assert_eq!(
                replace_refresh_token(&pool, id, Provider::Microsoft, &flow, true)
                    .await
                    .unwrap(),
                expected
            );
        }
        let rows: Vec<(String, String, String)> = sqlx::query_as(
            "SELECT auth_token, smtp_host, language FROM accounts ORDER BY account_id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            rows,
            vec![
                ("fresh".into(), OUTLOOK_PERSONAL_SMTP.into(), "tr".into()),
                ("old-two".into(), "other-smtp".into(), "en".into()),
                ("old-google".into(), "google-smtp".into(), "en".into()),
            ]
        );
    }
}
