use std::{sync::Arc, time::Duration};

use lettre::transport::smtp::{
    authentication::{Credentials, DEFAULT_MECHANISMS},
    client::{AsyncSmtpConnection, TlsParameters},
    extension::ClientId,
};

use axum::{
    extract::{Form, Json, State},
    http::{header, StatusCode},
    response::IntoResponse,
};
use serde_json::json;

use crate::{
    db::AppState,
    error::AppError,
    i18n::tr,
    imap_client,
    models::{
        AccountSettingsResponse, AccountSummary, AccountsResponse, DeleteAccountBody,
        FinalizeAccountBody, FinalizeAccountData, FinalizeSuccessResponse, MailboxPreviewRequest,
        MailboxPreviewResponse, ServerProbeRequest, ServerProbeResponse, SetConversationViewBody,
        SetFontBody, SetLayoutBody, SetMailboxCountDisplayBody, SetOrderBody, SetThemeBody,
        SetupAccountForm, SetupFailureFormData, SetupFailureResponse, SetupSuccessResponse,
        UpdateAccountSettingsBody,
    },
    offline_routes,
};

pub async fn health_check() -> impl IntoResponse {
    (StatusCode::OK, "OK")
}

#[derive(serde::Serialize, serde::Deserialize)]
struct CachedAccount {
    #[serde(alias = "account_id")]
    id: i64,
    #[serde(alias = "email_address")]
    email: Option<String>,
    display_name: Option<String>,
    #[serde(alias = "provider_type")]
    provider: String,
}

impl From<&AccountSummary> for CachedAccount {
    fn from(account: &AccountSummary) -> Self {
        Self {
            id: account.account_id,
            email: account.email_address.clone(),
            display_name: account.display_name.clone(),
            provider: account.provider_type.clone(),
        }
    }
}

impl From<CachedAccount> for AccountSummary {
    fn from(account: CachedAccount) -> Self {
        Self {
            account_id: account.id,
            email_address: account.email,
            display_name: account.display_name,
            provider_type: account.provider,
            imap_host: None,
            imap_port: None,
            smtp_host: None,
            smtp_port: None,
            sync_status: None,
            last_sync_time: None,
            language: None,
            theme: None,
            font: None,
            layout: None,
            ssl_mode: None,
            smtp_ssl_mode: None,
            mailbox_order: None,
            label_order: None,
            mailbox_count_display: None,
            conversation_view: None,
            thread_order: None,
        }
    }
}

fn account_cache_path(state: &AppState) -> std::path::PathBuf {
    state.databases_dir.join("accounts_cache.json")
}

async fn read_account_cache(state: &AppState) -> std::io::Result<Vec<CachedAccount>> {
    let bytes = tokio::fs::read(account_cache_path(state)).await?;
    Ok(serde_json::from_slice(&bytes)?)
}

async fn write_account_cache(state: &AppState, accounts: &[CachedAccount]) -> std::io::Result<()> {
    let bytes = serde_json::to_vec(accounts)?;
    crate::db::write_private_file(&account_cache_path(state), &bytes).await
}

// Startup also replaces caches written by older versions, which held full account details.
pub(crate) async fn sanitize_account_cache(state: &AppState) {
    update_existing_account_cache(state, None).await;
}

async fn update_existing_account_cache(state: &AppState, deleted: Option<i64>) {
    let _guard = state.account_cache_lock.lock().await;
    let result = match read_account_cache(state).await {
        Ok(mut accounts) => {
            accounts.retain(|account| Some(account.id) != deleted);
            write_account_cache(state, &accounts).await
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
        Err(error) => Err(error),
    };
    if let Err(error) = result {
        tracing::warn!(%error, "Could not update the account cache");
        if let Err(error) = crate::db::remove_if_exists(&account_cache_path(state)).await {
            tracing::error!(%error, "Could not remove the stale account cache");
        }
    }
}

pub async fn get_accounts(
    State(state): State<Arc<AppState>>,
) -> Result<Json<AccountsResponse>, AppError> {
    let _cache_guard = state.account_cache_lock.lock().await;
    let Some(inner) = state.ready_or_none().await else {
        // Backend is locked. Try to serve from cache.
        let cached = read_account_cache(&state)
            .await
            .unwrap_or_default()
            .into_iter()
            .map(AccountSummary::from)
            .collect();
        return Ok(Json(AccountsResponse { accounts: cached }));
    };

    let rows = sqlx::query_as::<_, AccountSummary>(
        r#"
        SELECT account_id, email_address, display_name, provider_type,
               imap_host, imap_port, smtp_host, smtp_port, sync_status,
               last_sync_time, language, theme, font, layout, ssl_mode, smtp_ssl_mode, mailbox_order, label_order,
               mailbox_count_display, conversation_view, thread_order
        FROM accounts
        "#,
    )
    .fetch_all(&inner.general_pool)
    .await?;

    let cached: Vec<_> = rows.iter().map(CachedAccount::from).collect();
    if let Err(error) = write_account_cache(&state, &cached).await {
        tracing::warn!(%error, "Could not refresh the account cache");
    }

    Ok(Json(AccountsResponse { accounts: rows }))
}

pub async fn setup_account(
    State(state): State<Arc<AppState>>,
    Form(form): Form<SetupAccountForm>,
) -> impl IntoResponse {
    let email = form.email_address.trim().to_string();

    if let Some(inner) = state.ready_or_none().await {
        if let Ok(existing) =
            sqlx::query_scalar::<_, i64>("SELECT account_id FROM accounts WHERE email_address = ?")
                .bind(&email)
                .fetch_optional(&inner.general_pool)
                .await
        {
            if existing.is_some() {
                let body = json!({
                    "status": "already_exists",
                    "message": tr("This email address is already registered."),
                });
                return (StatusCode::CONFLICT, Json(body)).into_response();
            }
        }
    }

    let skip_auth = form
        .skip_auth
        .as_deref()
        .unwrap_or("false")
        .eq_ignore_ascii_case("true");

    let imap_port: u16 = form
        .imap_port
        .as_deref()
        .map(|s| s.trim())
        .and_then(|s| s.parse().ok())
        .unwrap_or(143);

    let ssl_mode = form
        .ssl_mode
        .as_deref()
        .map(|s| s.trim())
        .unwrap_or("STARTTLS");

    if skip_auth {
        tracing::warn!(
            "Ignoring skip_auth request for email={}; credentials must be verified before saving.",
            &email
        );
    }
    let imap_server = form.imap_server.trim().to_string();
    let password = form.password.clone();
    let (success, message) =
        imap_client::authorize(&imap_server, &email, &password, imap_port, ssl_mode).await;

    let failure = if success {
        match verify_setup_smtp(&form, &email).await {
            Ok(()) => {
                let body = SetupSuccessResponse {
                    status: "success",
                    message: tr("Authorization successful."),
                };
                return (StatusCode::OK, Json(body)).into_response();
            }
            Err(message) => message,
        }
    } else {
        let message = if password.is_empty() {
            message
        } else {
            message.replace(&password, "[REDACTED]")
        };
        tracing::warn!(
            "Setup failed for email={} imap_server={} imap_port={} -- {}",
            &email,
            form.imap_server,
            imap_port,
            crate::security_routes::diagnostics::redact_sensitive_text(&message)
        );

        let lower = message.to_lowercase();
        let hint = if lower.contains("invalid credentials")
            || lower.contains("authenticationfailed")
            || lower.contains("login failed")
            || lower.contains("no such user")
        {
            Some(tr("Your mail provider may require an app-specific password or OAuth2. Check the provider's account/security settings."))
        } else if lower.contains("connect")
            || lower.contains("gai")
            || lower.contains("timed out")
            || lower.contains("connection refused")
        {
            Some(tr("Could not reach the IMAP server. Verify host, port, and SSL mode in advanced settings."))
        } else if lower.contains("certificate") || lower.contains("name mismatch") {
            Some(tr("TLS verification failed for the IMAP server. You can try disabling SSL verification for testing (not recommended)."))
        } else {
            None
        };
        hint.map_or_else(|| message.clone(), |hint| format!("{message} {hint}"))
    };

    setup_failure(
        failure,
        SetupFailureFormData {
            email,
            display_name: form.display_name.unwrap_or_default(),
            imap_server: form.imap_server,
            imap_port: imap_port.to_string(),
            smtp_server: form.smtp_server.unwrap_or_default(),
            smtp_port: form.smtp_port.unwrap_or_default().trim().to_owned(),
            password,
        },
    )
}

async fn verify_setup_smtp(form: &SetupAccountForm, email: &str) -> Result<(), String> {
    use imap_client::SecurityMode;

    let host = form
        .smtp_server
        .as_deref()
        .map(str::trim)
        .filter(|host| !host.is_empty())
        .ok_or_else(|| tr("Enter the SMTP server to verify outgoing mail."))?;
    let port = form
        .smtp_port
        .as_deref()
        .and_then(|port| port.trim().parse::<u16>().ok())
        .filter(|port| *port != 0)
        .ok_or_else(|| tr("Enter a valid SMTP port between 1 and 65535."))?;
    let mode = imap_client::resolve_smtp_ssl_mode(
        form.smtp_ssl_mode.as_deref(),
        Some(form.ssl_mode.as_deref().unwrap_or("STARTTLS")),
        port,
    );
    let (implicit_tls, starttls) = match imap_client::parse_security_mode(&mode)
        .map_err(|_| tr("Unsupported SMTP security mode. Choose SSL, STARTTLS, or NONE."))?
    {
        mode @ (SecurityMode::Ssl | SecurityMode::StartTls) => {
            let tls = TlsParameters::new(host.to_owned())
                .map_err(|_| tr("Could not configure SMTP TLS. Check the SMTP hostname."))?;
            if mode == SecurityMode::Ssl {
                (Some(tls), None)
            } else {
                (None, Some(tls))
            }
        }
        SecurityMode::None => (None, None),
    };

    let timeout = Duration::from_secs(10);
    let mut connection = tokio::time::timeout(timeout, async {
        let hello = ClientId::default();
        let mut connection = AsyncSmtpConnection::connect_tokio1(
            (host, port),
            Some(timeout),
            &hello,
            implicit_tls,
            None,
        )
        .await
        .map_err(|_| tr("Could not connect to the SMTP server. Check its host, port, and TLS settings."))?;
        if let Some(tls) = starttls {
            connection
                .starttls(tls, &hello)
                .await
                .map_err(|_| tr("SMTP STARTTLS failed. Check the server's TLS settings and certificate."))?;
        }
        let credentials = Credentials::new(email.to_owned(), form.password.clone());
        connection
            .auth(DEFAULT_MECHANISMS, &credentials)
            .await
            .map_err(|_| tr("SMTP authentication failed. Check the credentials and whether the provider enables SMTP authentication."))?;
        Ok::<_, String>(connection)
    })
    .await
    .map_err(|_| tr("SMTP connection or authentication timed out."))??;
    let _ = tokio::time::timeout(Duration::from_secs(1), connection.quit()).await;
    Ok(())
}

fn setup_failure(message: String, form_data: SetupFailureFormData) -> axum::response::Response {
    (
        StatusCode::UNAUTHORIZED,
        [(header::CACHE_CONTROL, "no-store")],
        Json(SetupFailureResponse {
            status: "failure",
            message: crate::security_routes::diagnostics::redact_sensitive_text(&message),
            form_data,
        }),
    )
        .into_response()
}

pub async fn preview_mailboxes(Json(payload): Json<MailboxPreviewRequest>) -> impl IntoResponse {
    let imap_port: u16 = payload
        .imap_port
        .as_deref()
        .map(|s| s.trim())
        .and_then(|s| s.parse().ok())
        .unwrap_or(143);
    let ssl_mode = payload
        .ssl_mode
        .as_deref()
        .map(|s| s.trim())
        .unwrap_or("STARTTLS");

    match imap_client::preview_mailboxes(
        payload.imap_server.trim(),
        payload.email.trim(),
        &payload.password,
        imap_port,
        ssl_mode,
    )
    .await
    {
        Ok(mailboxes) => {
            let (folders, labels) = crate::mail_models::split_mailboxes(&mailboxes);

            (
                StatusCode::OK,
                Json(MailboxPreviewResponse {
                    mailboxes,
                    folders,
                    labels,
                }),
            )
                .into_response()
        }
        Err(err) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({
                "status": "error",
                "message": err
            })),
        )
            .into_response(),
    }
}

pub async fn probe_server(Json(payload): Json<ServerProbeRequest>) -> impl IntoResponse {
    let imap_port: u16 = payload
        .imap_port
        .as_deref()
        .map(|s| s.trim())
        .and_then(|s| s.parse().ok())
        .unwrap_or(143);
    let smtp_port = payload
        .smtp_port
        .as_deref()
        .map(|s| s.trim())
        .and_then(|s| s.parse().ok());
    let ssl_mode = payload
        .ssl_mode
        .as_deref()
        .map(|s| s.trim())
        .unwrap_or("STARTTLS");

    match imap_client::probe_server(
        payload.imap_server.trim(),
        imap_port,
        payload.smtp_server.as_deref().map(str::trim),
        smtp_port,
        ssl_mode,
    )
    .await
    {
        Ok(_) => (StatusCode::OK, Json(ServerProbeResponse { status: "ok" })).into_response(),
        Err(err) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({
                "status": "error",
                "message": err
            })),
        )
            .into_response(),
    }
}

fn validate_mail_port(port: i64) -> Result<u16, AppError> {
    u16::try_from(port)
        .ok()
        .filter(|port| *port != 0)
        .ok_or_else(|| AppError::BadRequest("Mail ports must be between 1 and 65535.".into()))
}

pub async fn finalize_account(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<FinalizeAccountBody>,
) -> Result<Json<FinalizeSuccessResponse>, AppError> {
    let account: FinalizeAccountData = match payload.account {
        Some(a) => a,
        None => {
            return Err(AppError::BadRequest(tr("No data provided")));
        }
    };

    let language = payload.language.unwrap_or_else(|| "en".to_string());
    let font = payload.font.unwrap_or_else(|| "Arial".to_string());
    let theme = payload.theme.unwrap_or_else(|| "SYSTEM".to_string());
    let offline_config = payload.offline;

    let email = account.email.trim().to_string();
    let display_name = account
        .display_name
        .as_deref()
        .map(|s| s.trim().to_string());
    let imap_server = account.imap_server.as_deref().map(|s| s.trim().to_string());
    let imap_port = account.imap_port.unwrap_or(143);
    let smtp_server = account.smtp_server.as_deref().map(|s| s.trim().to_string());
    validate_mail_port(imap_port)?;
    let smtp_port = account.smtp_port;
    let smtp_port_for_mode = validate_mail_port(smtp_port.unwrap_or(465))?;
    let password = account.password.clone();
    let ssl_mode = account
        .ssl_mode
        .as_deref()
        .unwrap_or("STARTTLS")
        .to_string();
    let smtp_ssl_mode = crate::imap_client::resolve_smtp_ssl_mode(
        account.smtp_ssl_mode.as_deref(),
        Some(&ssl_mode),
        smtp_port_for_mode,
    );

    let inner = state.ensure_ready(true).await?;
    let mut tx = inner.general_pool.begin().await?;

    let existing: Option<i64> =
        sqlx::query_scalar("SELECT account_id FROM accounts WHERE email_address = ?")
            .bind(&email)
            .fetch_optional(&mut *tx)
            .await?;

    let account_id: i64 = if let Some(id) = existing {
        sqlx::query(
            r#"
            UPDATE accounts
            SET display_name = ?, provider_type = 'imap', imap_host = ?, imap_port = ?,
                smtp_host = ?, smtp_port = ?, language = ?, theme = ?, font = ?, auth_token = ?, ssl_mode = ?, smtp_ssl_mode = ?
            WHERE email_address = ?
            "#,
        )
        .bind(&display_name)
        .bind(&imap_server)
        .bind(imap_port)
        .bind(&smtp_server)
        .bind(smtp_port)
        .bind(&language)
        .bind(&theme)
        .bind(&font)
        .bind(password.clone())
        .bind(&ssl_mode)
        .bind(&smtp_ssl_mode)
        .bind(&email)
        .execute(&mut *tx)
        .await?;
        id
    } else {
        let res = sqlx::query(
            r#"
            INSERT INTO accounts
                (email_address, display_name, provider_type,
                 imap_host, imap_port, smtp_host, smtp_port, language, theme, font, auth_token, ssl_mode, smtp_ssl_mode)
            VALUES (?, ?, 'imap', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            "#,
        )
        .bind(&email)
        .bind(&display_name)
        .bind(&imap_server)
        .bind(imap_port)
        .bind(&smtp_server)
        .bind(smtp_port)
        .bind(&language)
        .bind(&theme)
        .bind(&font)
        .bind(password)
        .bind(&ssl_mode)
        .bind(&smtp_ssl_mode)
        .execute(&mut *tx)
        .await?;
        res.last_insert_rowid()
    };

    tx.commit().await?;

    let _ = crate::db::get_user_db_pool(&state, account_id).await?;

    offline_routes::save_offline_setup(&state, account_id, offline_config).await?;
    offline_routes::spawn_initial_sync(state.clone(), account_id);

    let resp = FinalizeSuccessResponse {
        status: "success",
        message: tr("Account finalized successfully."),
        account_id,
    };

    Ok(Json(resp))
}

pub async fn set_account_theme(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(account_id): axum::extract::Path<i64>,
    Json(payload): Json<SetThemeBody>,
) -> Result<impl IntoResponse, AppError> {
    let theme = payload.theme.trim();
    if theme.is_empty() {
        return Err(AppError::BadRequest(tr("No data provided")));
    }

    sqlx::query("UPDATE accounts SET theme = ? WHERE account_id = ?")
        .bind(theme)
        .bind(account_id)
        .execute(&state.ensure_ready(false).await?.general_pool)
        .await?;

    Ok((
        StatusCode::OK,
        Json(serde_json::json!({ "status": "success" })),
    ))
}

pub async fn set_account_font(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(account_id): axum::extract::Path<i64>,
    Json(payload): Json<SetFontBody>,
) -> Result<impl IntoResponse, AppError> {
    let font = payload.font.trim();
    if font.is_empty() {
        return Err(AppError::BadRequest(tr("No data provided")));
    }

    sqlx::query("UPDATE accounts SET font = ? WHERE account_id = ?")
        .bind(font)
        .bind(account_id)
        .execute(&state.ensure_ready(false).await?.general_pool)
        .await?;

    Ok((
        StatusCode::OK,
        Json(serde_json::json!({ "status": "success" })),
    ))
}

pub async fn set_account_layout(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(account_id): axum::extract::Path<i64>,
    Json(payload): Json<SetLayoutBody>,
) -> Result<impl IntoResponse, AppError> {
    let layout = payload.layout.trim();
    if layout.is_empty() {
        return Err(AppError::BadRequest(tr("No data provided")));
    }

    sqlx::query("UPDATE accounts SET layout = ? WHERE account_id = ?")
        .bind(layout)
        .bind(account_id)
        .execute(&state.ensure_ready(false).await?.general_pool)
        .await?;

    Ok((
        StatusCode::OK,
        Json(serde_json::json!({ "status": "success" })),
    ))
}

pub async fn set_mailbox_count_display(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(account_id): axum::extract::Path<i64>,
    Json(payload): Json<SetMailboxCountDisplayBody>,
) -> Result<impl IntoResponse, AppError> {
    let mode = payload.mode.trim().to_lowercase();
    if !matches!(
        mode.as_str(),
        "unread_only" | "total_only" | "both" | "none"
    ) {
        return Err(AppError::BadRequest(tr("Invalid display mode")));
    }

    sqlx::query("UPDATE accounts SET mailbox_count_display = ? WHERE account_id = ?")
        .bind(&mode)
        .bind(account_id)
        .execute(&state.ensure_ready(false).await?.general_pool)
        .await?;

    Ok((
        StatusCode::OK,
        Json(serde_json::json!({ "status": "success" })),
    ))
}

pub async fn set_conversation_view(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(account_id): axum::extract::Path<i64>,
    Json(payload): Json<SetConversationViewBody>,
) -> Result<impl IntoResponse, AppError> {
    let mode = payload.mode.trim().to_lowercase();
    if !matches!(mode.as_str(), "messages" | "threads") {
        return Err(AppError::BadRequest(tr("Invalid display mode")));
    }

    let pool = &state.ensure_ready(false).await?.general_pool;
    let existing_order: Option<String> =
        sqlx::query_scalar("SELECT thread_order FROM accounts WHERE account_id = ?")
            .bind(account_id)
            .fetch_optional(pool)
            .await
            .ok()
            .flatten();

    let order_raw = payload
        .thread_order
        .as_deref()
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    let thread_order = if order_raw.is_empty() {
        existing_order.unwrap_or_else(|| "asc".to_string())
    } else {
        order_raw
    };

    if !matches!(thread_order.as_str(), "asc" | "desc") {
        return Err(AppError::BadRequest(tr("Invalid sort order")));
    }

    sqlx::query("UPDATE accounts SET conversation_view = ?, thread_order = ? WHERE account_id = ?")
        .bind(&mode)
        .bind(&thread_order)
        .bind(account_id)
        .execute(pool)
        .await?;

    Ok((
        StatusCode::OK,
        Json(serde_json::json!({ "status": "success" })),
    ))
}

pub async fn set_mailbox_order(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(account_id): axum::extract::Path<i64>,
    Json(payload): Json<SetOrderBody>,
) -> Result<impl IntoResponse, AppError> {
    let order_json = serde_json::to_string(&payload.order).unwrap_or_else(|_| "[]".to_string());

    sqlx::query("UPDATE accounts SET mailbox_order = ? WHERE account_id = ?")
        .bind(order_json)
        .bind(account_id)
        .execute(&state.ensure_ready(false).await?.general_pool)
        .await?;

    Ok((
        StatusCode::OK,
        Json(serde_json::json!({ "status": "success" })),
    ))
}

pub async fn set_label_order(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(account_id): axum::extract::Path<i64>,
    Json(payload): Json<SetOrderBody>,
) -> Result<impl IntoResponse, AppError> {
    let order_json = serde_json::to_string(&payload.order).unwrap_or_else(|_| "[]".to_string());

    sqlx::query("UPDATE accounts SET label_order = ? WHERE account_id = ?")
        .bind(order_json)
        .bind(account_id)
        .execute(&state.ensure_ready(false).await?.general_pool)
        .await?;

    Ok((
        StatusCode::OK,
        Json(serde_json::json!({ "status": "success" })),
    ))
}

pub async fn get_account_settings(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(account_id): axum::extract::Path<i64>,
) -> Result<Json<AccountSettingsResponse>, AppError> {
    let row = sqlx::query(
        r#"
        SELECT account_id, email_address, display_name, imap_host, imap_port,
               smtp_host, smtp_port, ssl_mode, smtp_ssl_mode, font, layout, mailbox_order, label_order,
               mailbox_count_display, conversation_view, thread_order
        FROM accounts WHERE account_id = ?
        "#,
    )
    .bind(account_id)
    .fetch_optional(&state.ensure_ready(false).await?.general_pool)
    .await?;

    let row = row.ok_or_else(|| AppError::BadRequest(tr("Account not found")))?;

    use sqlx::Row;
    Ok(Json(AccountSettingsResponse {
        account_id: row.try_get("account_id").unwrap_or(account_id),
        email_address: row.try_get("email_address").ok(),
        display_name: row.try_get("display_name").ok(),
        imap_server: row.try_get("imap_host").ok(),
        imap_port: row.try_get("imap_port").ok(),
        smtp_server: row.try_get("smtp_host").ok(),
        smtp_port: row.try_get("smtp_port").ok(),
        ssl_mode: row.try_get("ssl_mode").ok(),
        smtp_ssl_mode: row.try_get("smtp_ssl_mode").ok(),
        font: row.try_get("font").ok(),
        layout: row.try_get("layout").ok(),
        mailbox_order: row.try_get("mailbox_order").ok(),
        label_order: row.try_get("label_order").ok(),
        mailbox_count_display: row.try_get("mailbox_count_display").ok(),
        conversation_view: row.try_get("conversation_view").ok(),
        thread_order: row.try_get("thread_order").ok(),
    }))
}

pub async fn update_account_settings(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(account_id): axum::extract::Path<i64>,
    Json(payload): Json<UpdateAccountSettingsBody>,
) -> Result<impl IntoResponse, AppError> {
    let pool = &state.ensure_ready(false).await?.general_pool;
    save_account_settings(pool, account_id, &payload).await?;

    Ok((
        StatusCode::OK,
        Json(serde_json::json!({ "status": "success" })),
    ))
}

/// The credential to store after a general settings save. Only accounts
/// that sign in with a password may have it replaced here: for an OAuth
/// account `auth_token` holds the refresh token, which a typed password must
/// never overwrite.
fn settings_auth_token(
    provider_type: Option<&str>,
    stored: Option<String>,
    new_password: Option<&str>,
) -> Option<String> {
    let password_based = !provider_type.is_some_and(crate::oauth::uses_xoauth2);
    match new_password.filter(|p| !p.is_empty()) {
        Some(password) if password_based => Some(password.to_string()),
        _ => stored,
    }
}

async fn save_account_settings(
    pool: &sqlx::SqlitePool,
    account_id: i64,
    payload: &UpdateAccountSettingsBody,
) -> Result<(), AppError> {
    for port in [payload.imap_port, payload.smtp_port].into_iter().flatten() {
        validate_mail_port(port)?;
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    // Retrieve existing values
    let row = sqlx::query(
        "SELECT imap_host, imap_port, smtp_host, smtp_port, ssl_mode, smtp_ssl_mode, auth_token, provider_type FROM accounts WHERE account_id = ?",
    )
    .bind(account_id)
    .fetch_optional(&mut *tx)
    .await?;

    let row = row.ok_or_else(|| AppError::BadRequest(tr("Account not found")))?;
    use sqlx::Row;

    let imap_server = payload
        .imap_server
        .as_deref()
        .map(str::trim)
        .map(str::to_string)
        .or_else(|| row.try_get::<Option<String>, _>("imap_host").ok().flatten())
        .unwrap_or_default();
    let imap_port: i64 = payload
        .imap_port
        .or_else(|| row.try_get::<Option<i64>, _>("imap_port").ok().flatten())
        .unwrap_or(143);
    let smtp_server = payload
        .smtp_server
        .as_deref()
        .map(str::trim)
        .map(str::to_string)
        .or_else(|| row.try_get::<Option<String>, _>("smtp_host").ok().flatten())
        .unwrap_or_default();
    let smtp_port: Option<i64> = payload
        .smtp_port
        .or_else(|| row.try_get::<Option<i64>, _>("smtp_port").ok().flatten());
    let ssl_mode = payload
        .ssl_mode
        .as_deref()
        .map(str::trim)
        .map(str::to_string)
        .or_else(|| row.try_get::<Option<String>, _>("ssl_mode").ok().flatten())
        .unwrap_or_else(|| "STARTTLS".to_string());
    let smtp_ssl_mode = payload
        .smtp_ssl_mode
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            row.try_get::<Option<String>, _>("smtp_ssl_mode")
                .ok()
                .flatten()
        })
        .unwrap_or_else(|| {
            // Accounts saved before the split had one shared mode. Pin SMTP to
            // the mode it used until now, so changing IMAP never changes SMTP.
            let previous_shared_mode = row.try_get::<Option<String>, _>("ssl_mode").ok().flatten();
            crate::imap_client::resolve_smtp_ssl_mode(
                None,
                previous_shared_mode.as_deref(),
                smtp_port.unwrap_or(465) as u16,
            )
        });
    let provider_type: Option<String> = row.try_get("provider_type").ok().flatten();
    let password = settings_auth_token(
        provider_type.as_deref(),
        row.try_get::<Option<String>, _>("auth_token")
            .ok()
            .flatten(),
        payload.password.as_deref(),
    );

    sqlx::query(
        r#"
        UPDATE accounts
        SET imap_host = ?, imap_port = ?, smtp_host = ?, smtp_port = ?,
            ssl_mode = ?, smtp_ssl_mode = ?, auth_token = ?
        WHERE account_id = ?
        "#,
    )
    .bind(&imap_server)
    .bind(imap_port)
    .bind(&smtp_server)
    .bind(smtp_port)
    .bind(&ssl_mode)
    .bind(&smtp_ssl_mode)
    .bind(password)
    .bind(account_id)
    .execute(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(())
}

pub async fn delete_account(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(account_id): axum::extract::Path<i64>,
    Json(payload): Json<DeleteAccountBody>,
) -> Result<impl IntoResponse, AppError> {
    let pool = &state.ensure_ready(false).await?.general_pool;

    let row = sqlx::query("SELECT auth_token, provider_type FROM accounts WHERE account_id = ?")
        .bind(account_id)
        .fetch_optional(pool)
        .await?;

    let row = row.ok_or_else(|| AppError::BadRequest(tr("Account not found")))?;

    use sqlx::Row;
    let stored_pw: Option<String> = row.try_get("auth_token").ok().flatten();
    let provider: Option<String> = row.try_get("provider_type").ok().flatten();

    // OAuth accounts store a refresh token and have no password to confirm.
    let uses_xoauth2 = provider.as_deref().is_some_and(crate::oauth::uses_xoauth2);

    if !uses_xoauth2 {
        let password = payload.password.as_deref().unwrap_or("");
        let stored_pw_str = stored_pw.as_deref().unwrap_or("");

        if stored_pw_str != password {
            return Err(AppError::BadRequest(tr("Incorrect password")));
        }
    }

    let pool = pool.clone();
    // Finish closing the pool and removing its files even if the request is cancelled.
    tokio::spawn(async move {
        crate::oauth::invalidate_account_token(account_id);
        crate::db::delete_user_db(&state, &pool, account_id).await?;
        update_existing_account_cache(&state, Some(account_id)).await;
        Ok::<_, AppError>(())
    })
    .await
    .map_err(|error| AppError::BadRequest(format!("Account deletion failed: {error}")))??;

    Ok((
        StatusCode::OK,
        Json(serde_json::json!({ "status": "success", "message": "Account deleted." })),
    ))
}

#[cfg(test)]
mod account_cache_tests {
    use super::*;

    #[tokio::test]
    async fn legacy_cache_is_replaced_with_private_display_fields_and_cleaned_on_deletion() {
        let dir =
            std::env::temp_dir().join(format!("guvercin-accounts-{:016x}", rand::random::<u64>()));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("accounts_cache.json");
        std::fs::write(
            &path,
            r#"[{
            "account_id": 7, "email_address": "user@example.com", "display_name": "User",
            "provider_type": "imap", "imap_host": "private.example.com", "imap_port": 993,
            "sync_status": 1, "last_sync_time": "yesterday"
        }]"#,
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        }
        let state = Arc::new(AppState::initialize(Some(dir.clone())).await.unwrap());
        let json: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(
            json,
            json!([{"id": 7, "email": "user@example.com", "display_name": "User", "provider": "imap"}])
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        let Json(locked) = get_accounts(State(state.clone())).await.unwrap();
        assert_eq!(locked.accounts[0].account_id, 7);
        assert!(locked.accounts[0].imap_host.is_none());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);

        std::fs::write(
            dir.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let state = Arc::new(AppState::initialize(Some(dir.clone())).await.unwrap());
        let pool = state.require_general_pool().await.unwrap();
        sqlx::query("INSERT INTO accounts (account_id) VALUES (7)")
            .execute(&pool)
            .await
            .unwrap();
        let response = delete_account(
            State(state.clone()),
            axum::extract::Path(7),
            Json(DeleteAccountBody { password: None }),
        )
        .await
        .unwrap()
        .into_response();
        assert_eq!(response.status(), StatusCode::OK);
        assert!(read_account_cache(&state).await.unwrap().is_empty());
        pool.close().await;
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[cfg(test)]
mod account_settings_tests {
    use super::*;

    #[tokio::test]
    async fn setup_failure_keeps_retry_data_out_of_caches_and_redacts_errors() {
        let response = setup_failure(
            "Login failed (password=example)".into(),
            SetupFailureFormData {
                email: "mail@example.test".into(),
                display_name: String::new(),
                imap_server: "mail.example.test".into(),
                imap_port: "993".into(),
                smtp_server: String::new(),
                smtp_port: String::new(),
                password: "fixture".into(),
            },
        );
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        let body = axum::body::to_bytes(response.into_body(), 1024)
            .await
            .unwrap();
        let payload: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(payload["status"], "failure");
        assert_eq!(payload["message"], "Login failed (password=[REDACTED])");
        assert_eq!(payload["formData"]["password"], "fixture");
    }

    #[tokio::test]
    async fn password_setup_requires_smtp_authentication_after_imap_login() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let dir = tempfile::tempdir().unwrap();
        let state = Arc::new(
            AppState::initialize(Some(dir.path().to_owned()))
                .await
                .unwrap(),
        );
        for (smtp_mode, accepted, expected) in [
            ("NONE", true, StatusCode::OK),
            ("NONE", false, StatusCode::UNAUTHORIZED),
            ("STARTTLS", false, StatusCode::UNAUTHORIZED),
        ] {
            let imap = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let smtp = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let form = SetupAccountForm {
                email_address: "mail@example.test".into(),
                display_name: None,
                imap_server: "127.0.0.1".into(),
                imap_port: Some(imap.local_addr().unwrap().port().to_string()),
                smtp_server: Some("127.0.0.1".into()),
                smtp_port: Some(smtp.local_addr().unwrap().port().to_string()),
                password: "fixture".into(),
                skip_auth: None,
                ssl_mode: Some("NONE".into()),
                smtp_ssl_mode: Some(smtp_mode.into()),
            };
            let imap_server = tokio::spawn(async move {
                let mut stream = BufReader::new(imap.accept().await.unwrap().0);
                stream.write_all(b"* OK ready\r\n").await.unwrap();
                for command in ["LOGIN", "LOGOUT"] {
                    let mut line = String::new();
                    stream.read_line(&mut line).await.unwrap();
                    let (tag, payload) = line.split_once(' ').unwrap();
                    assert!(payload.starts_with(command));
                    stream
                        .write_all(format!("{tag} OK done\r\n").as_bytes())
                        .await
                        .unwrap();
                }
            });
            let smtp_server = tokio::spawn(async move {
                let mut stream = BufReader::new(smtp.accept().await.unwrap().0);
                stream
                    .write_all(b"220 smtp.example.test\r\n")
                    .await
                    .unwrap();
                let mut line = String::new();
                let mut commands = Vec::new();
                while stream.read_line(&mut line).await.unwrap() > 0 {
                    let command = line.split_whitespace().next().unwrap();
                    commands.push(command.to_owned());
                    let reply = match command {
                        "EHLO" => "250-smtp.example.test\r\n250 AUTH PLAIN\r\n",
                        "AUTH" if accepted => "235 Authentication successful\r\n",
                        "AUTH" => "535 Authentication rejected\r\n",
                        "STARTTLS" => "454 TLS unavailable\r\n",
                        "QUIT" => "221 Closing connection\r\n",
                        _ => panic!("unexpected SMTP command: {command}"),
                    };
                    stream.write_all(reply.as_bytes()).await.unwrap();
                    if command == "QUIT" {
                        break;
                    }
                    line.clear();
                }
                commands
            });
            let response = setup_account(State(state.clone()), Form(form))
                .await
                .into_response();
            assert_eq!(response.status(), expected);
            imap_server.await.unwrap();
            let commands = smtp_server.await.unwrap();
            if expected.is_success() {
                assert_eq!(commands, ["EHLO", "AUTH", "QUIT"]);
            } else {
                let bytes = axum::body::to_bytes(response.into_body(), 2048)
                    .await
                    .unwrap();
                let payload: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                let message = payload["message"].as_str().unwrap();
                assert!(message.contains("SMTP"));
                if smtp_mode == "STARTTLS" {
                    assert!(message.contains("STARTTLS"));
                    assert!(!commands.iter().any(|command| command == "AUTH"));
                } else {
                    assert!(message.contains("authentication failed"));
                    assert!(commands.iter().any(|command| command == "AUTH"));
                }
            }
        }
    }

    #[tokio::test]
    async fn settings_reject_ports_that_would_wrap_or_disable_the_connection() {
        let pool = pool_with("imap", "fixture").await;
        for port in [-1, 0, 65536] {
            let mut settings = body(None);
            settings.smtp_port = Some(port);
            assert!(matches!(
                save_account_settings(&pool, 1, &settings).await,
                Err(AppError::BadRequest(_))
            ));
        }
    }

    async fn pool_with(provider: &str, token: &str) -> sqlx::SqlitePool {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::query(
            "CREATE TABLE accounts (account_id INTEGER PRIMARY KEY, imap_host TEXT, imap_port INTEGER,
             smtp_host TEXT, smtp_port INTEGER, ssl_mode TEXT, smtp_ssl_mode TEXT, auth_token TEXT,
             provider_type TEXT NOT NULL DEFAULT 'imap')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO accounts VALUES (1, 'imap.example.test', 993, 'smtp.example.test', 465, 'SSL', 'SSL', ?, ?)",
        )
        .bind(token)
        .bind(provider)
        .execute(&pool)
        .await
        .unwrap();
        pool
    }

    fn body(password: Option<&str>) -> UpdateAccountSettingsBody {
        UpdateAccountSettingsBody {
            imap_server: Some("imap.changed.test".into()),
            imap_port: None,
            smtp_server: None,
            smtp_port: None,
            password: password.map(str::to_string),
            ssl_mode: None,
            smtp_ssl_mode: None,
        }
    }

    #[tokio::test]
    async fn changing_the_imap_mode_never_changes_the_smtp_mode() {
        let pool = pool_with("imap", "pw").await;
        sqlx::query("UPDATE accounts SET ssl_mode = 'STARTTLS', smtp_ssl_mode = NULL")
            .execute(&pool)
            .await
            .unwrap();
        let mut imap_only = body(None);
        imap_only.ssl_mode = Some("NONE".into());
        save_account_settings(&pool, 1, &imap_only).await.unwrap();
        let modes: (String, String) =
            sqlx::query_as("SELECT ssl_mode, smtp_ssl_mode FROM accounts WHERE account_id = 1")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(modes, ("NONE".into(), "STARTTLS".into()));
    }

    async fn stored(pool: &sqlx::SqlitePool) -> (String, String) {
        sqlx::query_as("SELECT auth_token, imap_host FROM accounts WHERE account_id = 1")
            .fetch_one(pool)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn oauth_refresh_token_survives_a_settings_save_with_a_password() {
        for provider in [
            crate::oauth::PROVIDER_GMAIL,
            crate::oauth::PROVIDER_MICROSOFT,
        ] {
            let pool = pool_with(provider, "refresh-token").await;
            save_account_settings(&pool, 1, &body(Some("typed-password")))
                .await
                .unwrap();
            assert_eq!(
                stored(&pool).await,
                ("refresh-token".into(), "imap.changed.test".into())
            );
        }
    }

    #[tokio::test]
    async fn password_accounts_can_still_change_their_password() {
        let pool = pool_with("imap", "old").await;
        save_account_settings(&pool, 1, &body(Some("new")))
            .await
            .unwrap();
        assert_eq!(stored(&pool).await.0, "new");
        save_account_settings(&pool, 1, &body(Some("")))
            .await
            .unwrap();
        assert_eq!(stored(&pool).await.0, "new");
        save_account_settings(&pool, 1, &body(None)).await.unwrap();
        assert_eq!(stored(&pool).await.0, "new");
    }
}
