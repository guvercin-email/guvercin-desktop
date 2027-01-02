pub mod alias_routes;
pub mod attachment_hub_routes;
mod attachments_routes;
pub mod autoconfig;
mod avatar;
mod avatar_routes;
mod backup;
// Its crate-private API has no caller until the backup routes store extras.
#[allow(dead_code)]
pub mod backup_extras;
mod backup_routes;
pub mod backup_verify_routes;
pub mod cache_budget_routes;
pub mod caldav_slots_routes;
mod caldav_sync;
mod caldav_tasks;
mod calendar_routes;
mod carddav_sync;
pub mod chord_shortcuts_routes;
pub mod cold_vault;
pub mod cold_vault_routes;
pub mod cold_vault_store;
pub mod contact_dedupe_routes;
mod contacts_routes;
mod crypto;
mod dav;
mod db;
pub mod error;
mod folders_routes;
mod followup_routes;
mod google_sync;
pub mod header_forensics_routes;
mod http_headers;
pub mod i18n;
pub mod ics_invite_routes;
mod identity_routes;
mod imap_client;
pub mod imap_condstore;
mod imap_idle;
mod imap_session;
mod imap_utf7;
pub mod impersonation_guard;
mod import_routes;
pub mod inbox_health_routes;
pub mod jmap_client;
pub mod jmap_routes;
mod keystore;
mod list_routes;
mod list_unsubscribe;
pub mod list_unsubscribe_v2;
pub mod jwz_threading;
pub mod mime_headers_v2;
mod local_ai_routes;
pub mod local_ai_v2;
pub mod mail_auth;
pub mod mail_export_v2;
mod mail_models;
pub mod mail_print_routes;
mod mail_routes;
pub mod mbox;
mod mbox_routes;
pub mod migration_planner_routes;
mod models;
pub mod ms_graph_client;
pub mod ms_graph_routes;
mod oauth;
mod oauth_routes;
mod offline_drafts;
mod offline_routes;
mod offline_rules;
mod offline_search_helpers;
mod offline_send;
mod offline_send_helpers;
mod offline_submissions;
mod pgp;
pub mod pgp_health_routes;
mod pgp_routes;
pub mod privacy_report_routes;
pub mod private_note_routes;
pub mod protocol_sync_adapter;
pub mod reading_queue_routes;
mod routes;
pub mod rss_routes;
pub mod rule_engine_v2_routes;
mod rules_engine;
pub mod safe_fetch;
mod saved_search_routes;
pub mod scheduled_send_routes;
pub mod search_analyze;
pub mod search_analyze_routes;
mod search_expression;
pub mod search_query_v2;
mod security_routes;
pub mod sender_trust;
pub mod signature_studio_routes;
pub mod smart_views_routes;
pub mod smime;
pub mod smtp_send;
pub mod snippet_expander_routes;
mod snooze_routes;
mod spam_filter;
mod storage_routes;
mod subscriptions_routes;
pub mod sync_engine_routes;
mod sync_reconcile;
pub mod theme_studio_routes;
pub mod thread_intel;
mod thread_routes;
pub mod thread_timeline_routes;
mod todo_routes;
pub mod travel_routes;
pub mod triage_routes;
mod unified_routes;
mod waiting_routes;
pub mod workspace_focus_routes;
pub mod workspace_links;
pub mod workspace_routes;

use axum::{
    extract::{DefaultBodyLimit, Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::Response,
    routing::{delete, get, post},
    Router,
};
use std::sync::Arc;
use tokio::net::TcpListener;
use tower_http::cors::CorsLayer;
use tracing_subscriber::EnvFilter;

use crate::db::AppState;
use crate::imap_session::ImapState;
use crate::mail_routes::MailAppState;

use std::path::PathBuf;

fn init_tracing() {
    let default_filter = "info,axum=info,tower_http=info,rust_backend=debug,sqlx=warn,hyper=warn";
    let env_filter =
        EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new(default_filter));

    let _ = tracing_subscriber::fmt()
        .with_env_filter(env_filter)
        .with_timer(tracing_subscriber::fmt::time::ChronoLocal::rfc_3339())
        .with_target(true)
        .with_thread_ids(true)
        .with_file(true)
        .with_line_number(true)
        .compact()
        .try_init();
}

pub fn new_api_token() -> String {
    use rand::{rngs::OsRng, RngCore};
    let mut secret = [0_u8; 32];
    OsRng.fill_bytes(&mut secret);
    hex::encode(secret)
}

fn has_api_token(headers: &HeaderMap, token: &str) -> bool {
    use subtle::ConstantTimeEq;

    headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.as_bytes().strip_prefix(b"Bearer "))
        .is_some_and(|value| bool::from(value.ct_eq(token.as_bytes())))
}

async fn require_api_token(
    State(token): State<Arc<str>>,
    request: Request,
    next: Next,
) -> Result<Response, StatusCode> {
    let allowed = has_api_token(request.headers(), &token);
    if !allowed {
        return Err(StatusCode::UNAUTHORIZED);
    }

    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    response.headers_mut().insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    Ok(response)
}

fn api_cors() -> CorsLayer {
    let mut origins = vec![
        HeaderValue::from_static("tauri://localhost"),
        HeaderValue::from_static("http://tauri.localhost"),
        HeaderValue::from_static("https://tauri.localhost"),
    ];
    if cfg!(debug_assertions) {
        origins.push(HeaderValue::from_static("http://127.0.0.1:5173"));
        origins.push(HeaderValue::from_static("http://localhost:5173"));
    }
    CorsLayer::new()
        .allow_origin(origins)
        .allow_methods([
            Method::GET,
            Method::HEAD,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
        ])
        .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE])
        .expose_headers([header::CONTENT_DISPOSITION])
}

pub async fn run(
    db_dir: Option<PathBuf>,
    token: String,
    port: u16,
) -> Result<u16, crate::error::AppError> {
    dotenvy::dotenv().ok();

    init_tracing();
    tracing::info!("guvercin backend starting");

    let db_state = Arc::new(AppState::initialize(db_dir).await?);
    let imap_state = Arc::new(ImapState::new());

    let mail_state = Arc::new(MailAppState {
        _db: db_state.clone(),
        imap: imap_state.clone(),
        sync_locks: Default::default(),
    });

    tokio::spawn(backup_routes::run_backup_scheduler(db_state.clone()));
    let app = api_router(db_state, mail_state.clone(), token.into());

    // Bind to port 0: the OS assigns a free ephemeral port automatically,
    // which avoids conflicts with AirPlay (macOS 5000) or any other service.
    let listener = TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|e| crate::error::AppError::BadRequest(format!("Bind error: {e}")))?;
    let bound_port = listener
        .local_addr()
        .map_err(|e| crate::error::AppError::BadRequest(format!("Local addr error: {e}")))?;
    tracing::info!("Starting Axum server on {}", bound_port);

    let port = bound_port.port();
    let liveness_tx = liveness_channel().clone();
    let _monitor_handle = spawn_monitored_tasks(
        liveness_tx,
        port,
        async move { axum::serve(listener, app).await },
        offline_routes::run_mail_workers(mail_state),
    );

    Ok(port)
}

/// Build the mounted Axum API router without binding a TCP listener or
/// spawning background workers. Intended for in-process integration tests
/// using `tower::ServiceExt::oneshot`.
pub async fn build_api_router(
    db_dir: Option<PathBuf>,
    token: String,
) -> Result<Router, crate::error::AppError> {
    let db_state = Arc::new(AppState::initialize(db_dir).await?);
    let imap_state = Arc::new(ImapState::new());
    let mail_state = Arc::new(MailAppState {
        _db: db_state.clone(),
        imap: imap_state,
        sync_locks: Default::default(),
    });
    Ok(api_router(db_state, mail_state, token.into()))
}

fn api_router(db_state: Arc<AppState>, mail_state: Arc<MailAppState>, token: Arc<str>) -> Router {
    let cors = api_cors();

    let auth_router = Router::new()
        .route("/health", get(routes::health_check))
        .route("/api/auth/accounts", get(routes::get_accounts))
        .route("/api/unified/list", get(unified_routes::list))
        .route("/api/auth/setup", post(routes::setup_account))
        .route(
            "/api/auth/mailboxes-preview",
            post(routes::preview_mailboxes),
        )
        .route("/api/auth/probe", post(routes::probe_server))
        .route("/api/account/finalize", post(routes::finalize_account))
        .route("/api/oauth/google/config", get(oauth_routes::google_config))
        .route("/api/oauth/google/begin", post(oauth_routes::google_begin))
        .route(
            "/api/oauth/google/status/{flow_id}",
            get(oauth_routes::google_status),
        )
        .route(
            "/api/oauth/google/mailboxes-preview",
            post(oauth_routes::google_mailboxes_preview),
        )
        .route(
            "/api/oauth/google/finalize",
            post(oauth_routes::google_finalize),
        )
        .route(
            "/api/oauth/google/reconnect",
            post(oauth_routes::google_reconnect),
        )
        .route(
            "/api/oauth/microsoft/status",
            get(oauth_routes::microsoft_status),
        )
        .route(
            "/api/oauth/microsoft/start",
            post(oauth_routes::microsoft_start),
        )
        .route(
            "/api/oauth/microsoft/poll/{flow_id}",
            get(oauth_routes::microsoft_poll),
        )
        .route(
            "/api/oauth/microsoft/complete",
            post(oauth_routes::microsoft_complete),
        )
        .route(
            "/api/account/{account_id}/theme",
            post(routes::set_account_theme),
        )
        .route(
            "/api/account/{account_id}/font",
            post(routes::set_account_font),
        )
        .route(
            "/api/account/{account_id}/layout",
            post(routes::set_account_layout),
        )
        .route(
            "/api/account/{account_id}/mailbox-count-display",
            post(routes::set_mailbox_count_display),
        )
        .route(
            "/api/account/{account_id}/conversation-view",
            post(routes::set_conversation_view),
        )
        .route(
            "/api/account/{account_id}/mailbox-order",
            post(routes::set_mailbox_order),
        )
        .route(
            "/api/account/{account_id}/label-order",
            post(routes::set_label_order),
        )
        .route(
            "/api/account/{account_id}/settings",
            get(routes::get_account_settings).patch(routes::update_account_settings),
        )
        .route("/api/account/{account_id}", delete(routes::delete_account))
        .route(
            "/api/contacts/{account_id}",
            get(contacts_routes::list_contacts).post(contacts_routes::create_contact),
        )
        .route(
            "/api/contacts/{account_id}/suggestions",
            get(contacts_routes::suggest_contacts),
        )
        .route(
            "/api/contacts/{account_id}/timeline",
            get(contacts_routes::get_contact_timeline),
        )
        .route(
            "/api/contacts/{account_id}/lists",
            get(contacts_routes::get_lists).post(contacts_routes::create_list),
        )
        .route(
            "/api/contacts/{account_id}/lists/{list_id}",
            axum::routing::put(contacts_routes::rename_list).delete(contacts_routes::delete_list),
        )
        .route(
            "/api/contacts/{account_id}/import",
            post(contacts_routes::import_contacts).layer(DefaultBodyLimit::max(32 * 1024 * 1024)),
        )
        .route(
            "/api/contacts/{account_id}/export",
            get(contacts_routes::export_contacts),
        )
        .route(
            "/api/contacts/{account_id}/{contact_id}",
            get(contacts_routes::get_contact)
                .put(contacts_routes::update_contact)
                .delete(contacts_routes::delete_contact),
        )
        .route(
            "/api/calendar/{account_id}/events",
            get(calendar_routes::list_events).post(calendar_routes::create_event),
        )
        .route(
            "/api/calendar/{account_id}/events/{event_id}",
            get(calendar_routes::get_event)
                .put(calendar_routes::update_event)
                .delete(calendar_routes::delete_event),
        )
        .route(
            "/api/calendar/{account_id}/events/{event_id}/move-occurrence",
            post(calendar_routes::move_occurrence),
        )
        .route(
            "/api/calendar/{account_id}/events/{event_id}/occurrence",
            post(calendar_routes::change_occurrence),
        )
        .route(
            "/api/calendar/{account_id}/calendars",
            get(calendar_routes::get_calendars).post(calendar_routes::create_calendar),
        )
        .route(
            "/api/calendar/{account_id}/calendars/{calendar_id}",
            axum::routing::put(calendar_routes::update_calendar)
                .delete(calendar_routes::delete_calendar),
        )
        .route(
            "/api/calendar/{account_id}/calendars/{calendar_id}/google-access",
            get(google_sync::list_calendar_access).put(google_sync::grant_calendar_access),
        )
        .route(
            "/api/calendar/{account_id}/calendars/{calendar_id}/google-access/{rule_id}",
            delete(google_sync::revoke_calendar_access),
        )
        .route(
            "/api/calendar/{account_id}/import",
            post(calendar_routes::import_events).layer(DefaultBodyLimit::max(32 * 1024 * 1024)),
        )
        .route(
            "/api/calendar/{account_id}/export",
            get(calendar_routes::export_events),
        )
        .route(
            "/api/calendar/{account_id}/backend",
            get(calendar_routes::get_calendar_backend).put(calendar_routes::set_calendar_backend),
        )
        .route(
            "/api/calendar/{account_id}/google-sync",
            post(google_sync::sync_calendar),
        )
        .route(
            "/api/calendar/{account_id}/caldav-sync",
            post(caldav_sync::sync_caldav),
        )
        .route(
            "/api/caldav/{account_id}/config",
            get(caldav_sync::caldav_get_config).put(caldav_sync::caldav_put_config),
        )
        .route(
            "/api/caldav/{account_id}/status",
            get(caldav_sync::caldav_status),
        )
        .route(
            "/api/contacts/{account_id}/google-sync",
            post(google_sync::sync_contacts),
        )
        .route(
            "/api/contacts/{account_id}/carddav-sync",
            post(carddav_sync::sync_carddav),
        )
        .route(
            "/api/contacts/{account_id}/backend",
            get(contacts_routes::get_contacts_backend).put(contacts_routes::set_contacts_backend),
        )
        .route(
            "/api/carddav/{account_id}/config",
            get(carddav_sync::carddav_get_config).put(carddav_sync::carddav_put_config),
        )
        .route(
            "/api/carddav/{account_id}/address-books",
            get(carddav_sync::address_books),
        )
        .route(
            "/api/carddav/{account_id}/status",
            get(carddav_sync::carddav_status),
        )
        .route(
            "/api/tasks/{account_id}",
            get(todo_routes::list_tasks).post(todo_routes::create_task),
        )
        .route(
            "/api/tasks/{account_id}/lists",
            get(todo_routes::get_lists).post(todo_routes::create_list),
        )
        .route(
            "/api/tasks/{account_id}/lists/{list_id}",
            axum::routing::put(todo_routes::update_list).delete(todo_routes::delete_list),
        )
        .route(
            "/api/tasks/{account_id}/lists/{list_id}/reorder",
            post(todo_routes::reorder_task),
        )
        .route(
            "/api/tasks/{account_id}/clear-completed",
            post(todo_routes::clear_completed),
        )
        .route(
            "/api/tasks/{account_id}/google-sync",
            post(google_sync::sync_tasks),
        )
        .route(
            "/api/tasks/{account_id}/caldav-sync",
            post(caldav_tasks::sync_caldav_tasks),
        )
        .route(
            "/api/tasks/{account_id}/backend",
            get(todo_routes::get_tasks_backend).put(todo_routes::set_tasks_backend),
        )
        .route(
            "/api/tasks/{account_id}/{task_id}",
            get(todo_routes::get_task)
                .put(todo_routes::update_task)
                .delete(todo_routes::delete_task),
        )
        .route(
            "/api/google/{account_id}/status",
            get(google_sync::google_status),
        )
        .route(
            "/api/google/{account_id}/calendar-access",
            get(google_sync::calendar_access),
        )
        .route(
            "/api/google/{account_id}/contacts-access",
            get(google_sync::contacts_access),
        )
        .route(
            "/api/google/{account_id}/tasks-access",
            get(google_sync::tasks_access),
        )
        .route("/api/avatar/{account_id}", get(avatar_routes::get_avatar))
        .route(
            "/api/snooze/{account_id}",
            get(snooze_routes::list_snoozes)
                .post(snooze_routes::save_snoozes)
                .delete(snooze_routes::delete_snooze),
        )
        .route(
            "/api/follow-ups/{account_id}",
            get(followup_routes::list_follow_ups)
                .post(followup_routes::save_follow_up)
                .delete(followup_routes::delete_follow_up),
        )
        .route(
            "/api/muted-threads/{account_id}",
            get(followup_routes::list_muted_threads)
                .post(followup_routes::mute_thread)
                .delete(followup_routes::unmute_thread),
        )
        .merge(calendar_routes::router())
        .merge(security_routes::routes())
        .merge(backup_routes::routes())
        .merge(waiting_routes::routes())
        .merge(pgp_routes::routes())
        .merge(local_ai_routes::routes())
        .merge(workspace_routes::routes())
        .merge(workspace_focus_routes::routes())
        .merge(theme_studio_routes::routes())
        .merge(caldav_slots_routes::routes())
        .with_state(db_state);

    let mail_router = Router::new()
        .route("/api/mail/connect", post(mail_routes::connect_imap))
        .route(
            "/api/mail/{account_id}/connect-stored",
            post(mail_routes::connect_imap_stored),
        )
        .route(
            "/api/mail/{account_id}/mailboxes",
            get(mail_routes::get_mailboxes).post(mail_routes::create_mailbox),
        )
        .route(
            "/api/mail/{account_id}/list",
            get(mail_routes::get_mail_list),
        )
        .route(
            "/api/mail/{account_id}/search-advanced",
            post(mail_routes::search_advanced),
        )
        .route(
            "/api/mail/{account_id}/content/{uid}",
            get(mail_routes::get_mail_content),
        )
        .route(
            "/api/mail/list-unsubscribe",
            post(mail_routes::post_list_unsubscribe).layer(DefaultBodyLimit::max(16 * 1024)),
        )
        .route(
            "/api/mail/{account_id}/raw/{uid}",
            get(mail_routes::get_mail_raw),
        )
        .route(
            "/api/mail/{account_id}/import-preview",
            post(mail_routes::post_import_preview).layer(DefaultBodyLimit::max(32 * 1024 * 1024)),
        )
        .route(
            "/api/mail/{account_id}/proxy-image",
            get(mail_routes::get_proxy_image),
        )
        .route(
            "/api/mail/{account_id}/reply-seed/{uid}",
            get(mail_routes::get_reply_seed),
        )
        .route(
            "/api/mail/{account_id}/content/{uid}/attachments/{attachment_index}",
            get(mail_routes::download_attachment),
        )
        .route(
            "/api/mail/{account_id}/disconnect",
            delete(mail_routes::disconnect_imap),
        )
        .route(
            "/api/offline/{account_id}/config",
            get(offline_routes::get_offline_config).put(offline_routes::put_offline_config),
        )
        .route(
            "/api/mail-sync/settings",
            axum::routing::put(offline_routes::put_mail_sync_settings),
        )
        .route(
            "/api/offline/{account_id}/status",
            get(offline_routes::get_offline_status),
        )
        .route(
            "/api/offline/{account_id}/local-mailboxes",
            get(offline_routes::get_local_mailboxes),
        )
        .route(
            "/api/offline/{account_id}/mailbox-counts",
            get(offline_routes::get_mailbox_counts_cached),
        )
        .route(
            "/api/offline/{account_id}/actions",
            post(offline_routes::post_offline_action)
                .layer(DefaultBodyLimit::max(32 * 1024 * 1024)),
        )
        .route(
            "/api/offline/{account_id}/outbox",
            get(offline_routes::get_outbox),
        )
        .route(
            "/api/offline/{account_id}/outbox/{outbox_id}/cancel",
            post(offline_routes::cancel_scheduled_send),
        )
        .route(
            "/api/offline/{account_id}/retry-actions",
            post(offline_routes::retry_offline_actions),
        )
        .route(
            "/api/offline/{account_id}/sync-now",
            post(offline_routes::sync_now),
        )
        .route(
            "/api/offline/{account_id}/sync-mailbox",
            post(offline_routes::sync_mailbox),
        )
        .route(attachments_routes::PATH, get(attachments_routes::list))
        .route(
            "/api/offline/{account_id}/local-list",
            get(offline_routes::get_local_mail_list),
        )
        .route(
            "/api/offline/{account_id}/search-advanced",
            post(offline_routes::search_advanced),
        )
        .route(
            "/api/offline/{account_id}/local-content/{uid}",
            get(offline_routes::get_local_mail_content),
        )
        .route(
            "/api/offline/{account_id}/local-raw/{uid}",
            get(offline_routes::get_local_mail_raw),
        )
        .route(
            "/api/offline/{account_id}/reply-seed/{uid}",
            get(offline_routes::get_local_reply_seed),
        )
        .route(
            "/api/offline/{account_id}/local-content/{uid}/prefetch-inline",
            post(offline_routes::prefetch_local_inline_assets),
        )
        .route(
            "/api/offline/{account_id}/local-content/{uid}/attachments/{attachment_index}",
            get(offline_routes::download_local_attachment),
        )
        .route(
            "/api/offline/{account_id}/inline-assets/{asset_id}",
            get(offline_routes::get_inline_asset),
        )
        .route(
            "/api/offline/{account_id}/spam-settings",
            get(spam_filter::settings).put(spam_filter::update_settings),
        )
        .route(
            "/api/offline/{account_id}/spam-feedback",
            post(spam_filter::save_feedback),
        )
        .route(
            "/api/offline/{account_id}/blocked-senders",
            get(offline_routes::get_blocked_senders).post(offline_routes::add_blocked_sender),
        )
        .route(
            "/api/offline/{account_id}/blocked-senders/{rule_id}",
            delete(offline_routes::delete_blocked_sender)
                .patch(offline_routes::update_blocked_sender),
        )
        .route(
            "/api/saved-searches/{account_id}",
            get(saved_search_routes::list).post(saved_search_routes::create),
        )
        .route(
            "/api/saved-searches/{account_id}/{search_id}",
            delete(saved_search_routes::remove),
        )
        .merge(folders_routes::routes())
        .merge(rules_engine::routes())
        .merge(identity_routes::routes())
        .merge(mbox_routes::routes())
        .merge(import_routes::routes())
        .merge(storage_routes::routes())
        .merge(offline_drafts::recovery_routes())
        .merge(list_routes::routes())
        .merge(thread_routes::routes())
        .merge(subscriptions_routes::routes())
        .merge(cold_vault_routes::routes())
        .merge(search_analyze_routes::routes())
        .merge(rss_routes::routes())
        .merge(alias_routes::routes())
        .merge(private_note_routes::routes())
        .merge(reading_queue_routes::routes())
        .merge(travel_routes::routes())
        .merge(triage_routes::routes())
        .merge(smart_views_routes::routes())
        .merge(cache_budget_routes::routes())
        .merge(inbox_health_routes::routes())
        .merge(jmap_routes::routes())
        .merge(ms_graph_routes::routes())
        .merge(contact_dedupe_routes::routes())
        .merge(rule_engine_v2_routes::routes())
        .merge(attachment_hub_routes::routes())
        .merge(backup_verify_routes::routes())
        .merge(chord_shortcuts_routes::routes())
        .merge(header_forensics_routes::routes())
        .merge(ics_invite_routes::routes())
        .merge(mail_print_routes::routes())
        .merge(migration_planner_routes::routes())
        .merge(pgp_health_routes::routes())
        .merge(privacy_report_routes::routes())
        .merge(scheduled_send_routes::routes())
        .merge(signature_studio_routes::routes())
        .merge(snippet_expander_routes::routes())
        .merge(thread_timeline_routes::routes())
        .merge(sync_engine_routes::routes())
        .with_state(mail_state);

    auth_router
        .merge(mail_router)
        .layer(middleware::from_fn_with_state(token, require_api_token))
        .layer(cors)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BackendLiveness {
    Starting,
    Running { port: u16 },
    Exited { reason: String },
}

fn liveness_channel() -> &'static Arc<tokio::sync::watch::Sender<BackendLiveness>> {
    static CHANNEL: std::sync::OnceLock<Arc<tokio::sync::watch::Sender<BackendLiveness>>> =
        std::sync::OnceLock::new();
    CHANNEL.get_or_init(|| {
        let (tx, _rx) = tokio::sync::watch::channel(BackendLiveness::Starting);
        Arc::new(tx)
    })
}

/// Subscribe to backend server/worker liveness transitions.
pub fn subscribe_backend_liveness() -> tokio::sync::watch::Receiver<BackendLiveness> {
    liveness_channel().subscribe()
}

/// Snapshot the current backend liveness state.
pub fn backend_liveness() -> BackendLiveness {
    liveness_channel().borrow().clone()
}

/// Returns `true` when the backend server and worker tasks are currently running.
pub fn is_backend_alive() -> bool {
    matches!(backend_liveness(), BackendLiveness::Running { .. })
}

/// Wait until the observed backend transitions to `BackendLiveness::Exited` and return the reason.
pub async fn wait_for_backend_exit(
    rx: &mut tokio::sync::watch::Receiver<BackendLiveness>,
) -> String {
    loop {
        if let BackendLiveness::Exited { reason } = rx.borrow_and_update().clone() {
            return reason;
        }
        if rx.changed().await.is_err() {
            return "Backend liveness channel closed".to_string();
        }
    }
}

fn spawn_monitored_tasks<S, W>(
    tx: Arc<tokio::sync::watch::Sender<BackendLiveness>>,
    port: u16,
    server_fut: S,
    worker_fut: W,
) -> tokio::task::JoinHandle<()>
where
    S: std::future::Future<Output = std::io::Result<()>> + Send + 'static,
    W: std::future::Future<Output = ()> + Send + 'static,
{
    tx.send_replace(BackendLiveness::Running { port });
    let mut worker_handle = tokio::spawn(worker_fut);
    let mut server_handle = tokio::spawn(server_fut);

    tokio::spawn(async move {
        let reason = tokio::select! {
            server_res = &mut server_handle => {
                worker_handle.abort();
                match server_res {
                    Ok(Ok(())) => {
                        let detail = "Axum server exited unexpectedly".to_string();
                        tracing::error!("{detail}");
                        detail
                    }
                    Ok(Err(e)) => {
                        let detail = format!("Axum server error: {e}");
                        tracing::error!("{detail}");
                        detail
                    }
                    Err(join_err) => {
                        let detail = if join_err.is_panic() {
                            format!("Axum server task panicked: {join_err}")
                        } else {
                            format!("Axum server task cancelled: {join_err}")
                        };
                        tracing::error!("{detail}");
                        detail
                    }
                }
            }
            worker_res = &mut worker_handle => {
                server_handle.abort();
                match worker_res {
                    Ok(()) => {
                        let detail = "Mail worker task exited unexpectedly".to_string();
                        tracing::error!("{detail}");
                        detail
                    }
                    Err(join_err) => {
                        let detail = if join_err.is_panic() {
                            format!("Mail worker task panicked: {join_err}")
                        } else {
                            format!("Mail worker task cancelled: {join_err}")
                        };
                        tracing::error!("{detail}");
                        detail
                    }
                }
            }
        };
        tx.send_replace(BackendLiveness::Exited { reason });
    })
}

#[cfg(test)]
mod backend_liveness_tests {
    use super::*;

    #[tokio::test]
    async fn liveness_retains_transitions_without_subscribers() {
        let (tx, rx) = tokio::sync::watch::channel(BackendLiveness::Starting);
        drop(rx);
        let tx = Arc::new(tx);
        let (shutdown, server) = tokio::sync::oneshot::channel();
        let monitor = spawn_monitored_tasks(
            tx.clone(),
            43209,
            async move { server.await.unwrap() },
            std::future::pending(),
        );
        assert_eq!(
            *tx.subscribe().borrow(),
            BackendLiveness::Running { port: 43209 }
        );
        shutdown.send(Ok(())).unwrap();
        monitor.await.unwrap();
        assert!(matches!(
            *tx.subscribe().borrow(),
            BackendLiveness::Exited { .. }
        ));
    }

    #[tokio::test]
    async fn liveness_reports_running_and_transitions_on_server_exit() {
        let (tx, mut rx) = tokio::sync::watch::channel(BackendLiveness::Starting);
        let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<std::io::Result<()>>();

        let monitor = spawn_monitored_tasks(
            Arc::new(tx),
            43210,
            async move { shutdown_rx.await.unwrap_or(Ok(())) },
            std::future::pending::<()>(),
        );

        assert_eq!(*rx.borrow(), BackendLiveness::Running { port: 43210 });

        let _ = shutdown_tx.send(Err(std::io::Error::other("listener closed")));
        let reason = wait_for_backend_exit(&mut rx).await;
        monitor.await.unwrap();

        assert!(
            reason.contains("listener closed"),
            "unexpected reason: {reason}"
        );
        assert_eq!(*rx.borrow(), BackendLiveness::Exited { reason });
    }

    #[tokio::test]
    async fn liveness_transitions_to_exited_when_server_panics() {
        let (tx, mut rx) = tokio::sync::watch::channel(BackendLiveness::Starting);

        let monitor = spawn_monitored_tasks(
            Arc::new(tx),
            43211,
            async move {
                tokio::task::yield_now().await;
                panic!("simulated axum panic");
            },
            std::future::pending::<()>(),
        );

        let reason = wait_for_backend_exit(&mut rx).await;
        monitor.await.unwrap();

        assert!(reason.contains("panicked"), "unexpected reason: {reason}");
        assert_eq!(*rx.borrow(), BackendLiveness::Exited { reason });
    }

    #[tokio::test]
    async fn liveness_transitions_to_exited_when_worker_terminates() {
        let (tx, mut rx) = tokio::sync::watch::channel(BackendLiveness::Starting);

        let monitor = spawn_monitored_tasks(
            Arc::new(tx),
            43212,
            std::future::pending::<std::io::Result<()>>(),
            async move {
                tokio::task::yield_now().await;
            },
        );

        let reason = wait_for_backend_exit(&mut rx).await;
        monitor.await.unwrap();

        assert!(
            reason.contains("Mail worker task exited unexpectedly"),
            "unexpected reason: {reason}"
        );
        assert_eq!(*rx.borrow(), BackendLiveness::Exited { reason });
    }
}

#[cfg(test)]
mod api_access_tests {
    use super::*;
    use axum::body::Body;
    use tower::ServiceExt;

    #[tokio::test]
    async fn microsoft_oauth_routes_create_and_reconnect_an_outlook_account() {
        use serde_json::{json, Value};

        let dir = std::env::temp_dir().join(format!("guvercin-outlook-{}", new_api_token()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let db = Arc::new(AppState::initialize(Some(dir.clone())).await.unwrap());
        let mail = Arc::new(MailAppState {
            _db: db.clone(),
            imap: Arc::new(ImapState::new()),
            sync_locks: Default::default(),
        });
        let token = new_api_token();
        let app = api_router(db.clone(), mail.clone(), token.clone().into());
        let call = |method, uri: String, payload: Value| {
            let app = app.clone();
            let request = Request::builder()
                .method(method)
                .uri(uri)
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(payload.to_string()))
                .unwrap();
            async move {
                let response = app.oneshot(request).await.unwrap();
                let status = response.status();
                let bytes = axum::body::to_bytes(response.into_body(), 65536)
                    .await
                    .unwrap();
                (status, serde_json::from_slice::<Value>(&bytes).unwrap())
            }
        };
        let complete_uri = "/api/oauth/microsoft/complete";
        assert_eq!(
            call(
                Method::GET,
                "/api/oauth/microsoft/status".into(),
                Value::Null
            )
            .await,
            (
                StatusCode::OK,
                json!({"configured": true, "provider": "microsoft"})
            )
        );
        let (status, start) = call(
            Method::POST,
            "/api/oauth/microsoft/start".into(),
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(start.as_object().unwrap().len(), 2);
        let auth_url = reqwest::Url::parse(start["auth_url"].as_str().unwrap()).unwrap();
        assert_eq!(auth_url.host_str(), Some("login.microsoftonline.com"));
        let poll_uri = |id: &str| format!("/api/oauth/microsoft/poll/{id}");
        assert_eq!(
            call(
                Method::GET,
                poll_uri(start["flow_id"].as_str().unwrap()),
                Value::Null
            )
            .await,
            (StatusCode::OK, json!({"status": "pending"}))
        );

        let provider = oauth::Provider::Microsoft;
        let fixture_error = oauth::fixture_flow(provider, Err("Consent denied".into()));
        assert_eq!(
            call(Method::GET, poll_uri(&fixture_error), Value::Null).await,
            (
                StatusCode::OK,
                json!({"status": "error", "error": "Consent denied"})
            )
        );

        let email = "outlook-user@example.test";
        let pool = db.require_general_pool().await.unwrap();
        let mut saved_account = None;
        for (name, refresh, access) in [
            ("Outlook User", "first-refresh", "first-access"),
            ("Updated Name", "second-refresh", "second-access"),
        ] {
            let id = oauth::fixture_flow(
                provider,
                Ok(oauth::CompletedFlow {
                    email: email.into(),
                    display_name: name.into(),
                    refresh_token: refresh.into(),
                    access_token: access.into(),
                    access_expires_at: std::time::Instant::now()
                        + std::time::Duration::from_secs(3600),
                }),
            );
            assert_eq!(
                call(Method::GET, poll_uri(&id), Value::Null).await,
                (
                    StatusCode::OK,
                    json!({"status": "ready", "email": email, "display_name": name})
                )
            );
            let payload = json!({
                "flow_id": id,
                "offline": {"enabled": false, "initial_sync_policy": {"mode": "all"}},
            });
            assert_eq!(
                call(
                    Method::POST,
                    "/api/oauth/google/finalize".into(),
                    payload.clone()
                )
                .await
                .0,
                StatusCode::CONFLICT,
            );
            let (status, account) = call(Method::POST, complete_uri.into(), payload.clone()).await;
            assert_eq!(status, StatusCode::OK, "{account}");
            let account_id = account["account_id"].as_i64().unwrap();
            assert_eq!(
                account,
                json!({
                    "status": "success", "account_id": account_id, "provider_type": "microsoft",
                    "email_address": email, "display_name": name,
                    "imap_host": "outlook.office365.com", "imap_port": 993, "ssl_mode": "SSL",
                    "smtp_host": "smtp.office365.com", "smtp_port": 587,
                    "language": "en", "font": "Arial", "theme": "SYSTEM",
                })
            );
            let smtp = offline_send::load_smtp_config(&pool, account_id)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(
                (
                    smtp.smtp_host.as_str(),
                    smtp.smtp_port,
                    smtp.ssl_mode.as_str()
                ),
                ("smtp.office365.com", 587, "STARTTLS")
            );
            assert_eq!(
                offline_send::resolve_smtp_secret(
                    &mail,
                    account_id,
                    &smtp.provider_type,
                    String::new()
                )
                .await
                .unwrap(),
                (access.into(), true),
            );
            let settings = format!("/api/account/{account_id}/settings");
            let (status, stored) = call(Method::GET, settings.clone(), Value::Null).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(stored["imapServer"], "outlook.office365.com");
            assert_eq!(stored["imapPort"], 993);
            assert_eq!(stored["sslMode"], "SSL");
            assert_eq!(stored["smtpSslMode"], "STARTTLS");
            assert_eq!(
                call(
                    Method::PATCH,
                    settings,
                    json!({"password": "ignored-password", "sslMode": "NONE"})
                )
                .await
                .0,
                StatusCode::OK,
            );
            let (status, rejected) = call(
                Method::POST,
                format!("/api/mail/{account_id}/connect-stored"),
                Value::Null,
            )
            .await;
            assert_eq!(status, StatusCode::BAD_GATEWAY);
            assert_eq!(
                rejected["error"],
                "XOAUTH2 requires SSL or STARTTLS; NONE is not allowed."
            );
            let credential: String =
                sqlx::query_scalar("SELECT auth_token FROM accounts WHERE account_id = ?")
                    .bind(account_id)
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            assert_eq!(credential, refresh);
            assert_eq!(
                call(
                    Method::GET,
                    format!("/api/google/{account_id}/calendar-access"),
                    Value::Null
                )
                .await,
                (
                    StatusCode::OK,
                    json!({"gmail": false, "configured": oauth::is_configured(), "granted": false})
                ),
            );
            let (status, diagnostics) =
                call(Method::GET, "/api/security/diagnostics".into(), Value::Null).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(diagnostics["accounts"]["by_provider"]["microsoft"], 1);
            assert!(!diagnostics.to_string().contains(refresh));
            assert!(!diagnostics.to_string().contains(access));
            assert_eq!(
                call(Method::POST, complete_uri.into(), payload).await.0,
                StatusCode::CONFLICT,
            );
            if let Some(previous) = saved_account.replace(account_id) {
                assert_eq!(account_id, previous);
            }
        }

        oauth::invalidate_account_token(saved_account.unwrap());
        pool.close().await;
        drop((app, db, mail));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn release_routes_are_mounted_behind_the_launch_token() {
        let dir = std::env::temp_dir().join(format!("guvercin-router-{}", new_api_token()));
        std::fs::create_dir_all(&dir).unwrap();
        // Plaintext mode keeps the test away from the OS keychain on headless CI.
        std::fs::write(
            dir.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let db = Arc::new(AppState::initialize(Some(dir.clone())).await.unwrap());
        let mail = Arc::new(MailAppState {
            _db: db.clone(),
            imap: Arc::new(ImapState::new()),
            sync_locks: Default::default(),
        });
        let token = new_api_token();
        let router = api_router(db, mail, token.clone().into());

        for (method, uri) in [
            (Method::GET, "/api/oauth/microsoft/status"),
            (Method::POST, "/api/oauth/microsoft/start"),
            (Method::GET, "/api/oauth/microsoft/poll/invalid"),
            (Method::POST, "/api/oauth/microsoft/complete"),
            (Method::POST, "/api/backup/export"),
            (Method::POST, "/api/backup/inspect"),
            (Method::POST, "/api/backup/restore"),
            (Method::POST, "/api/folders/invalid/create"),
            (Method::POST, "/api/folders/invalid/rename"),
            (Method::POST, "/api/folders/invalid/delete"),
            (Method::POST, "/api/folders/invalid/empty"),
            (Method::POST, "/api/folders/invalid/subscribe"),
            (Method::GET, "/api/v2/offline/invalid/messages"),
            (Method::GET, "/api/calendar/invalid/reminders/due"),
            (Method::POST, "/api/calendar/invalid/reminders/ack"),
            (Method::GET, "/api/calendar/invalid/sync-health"),
            (Method::GET, "/api/security/diagnostics"),
            (Method::GET, "/api/offline/invalid/threads/by-message"),
            (Method::GET, "/api/offline/invalid/attachments"),
            (Method::POST, "/api/jmap/validate-url"),
            (Method::POST, "/api/ms-graph/validate"),
            (Method::POST, "/api/calendar/slots/find"),
            (Method::POST, "/api/contacts/dedupe/scan"),
            (Method::POST, "/api/rules/v2/validate"),
            (Method::POST, "/api/attachments/index/summarize"),
            (Method::POST, "/api/backup/verify-manifest"),
            (Method::POST, "/api/shortcuts/validate"),
            (Method::POST, "/api/security/headers/analyze"),
            (Method::POST, "/api/calendar/ics/parse"),
            (Method::POST, "/api/calendar/ics/reply"),
            (Method::POST, "/api/mail/print/build"),
            (Method::POST, "/api/import/migration/plan"),
            (Method::POST, "/api/pgp/health/evaluate"),
            (Method::POST, "/api/pgp/health/keyring-summary"),
            (Method::POST, "/api/privacy/report/summarize"),
            (Method::POST, "/api/compose/schedule/validate"),
            (Method::POST, "/api/compose/schedule/group"),
            (Method::POST, "/api/signatures/render"),
            (Method::POST, "/api/signatures/select"),
            (Method::POST, "/api/snippets/expand"),
            (Method::POST, "/api/snippets/match"),
            (Method::POST, "/api/mail/thread/timeline"),
            (Method::GET, "/api/waiting/invalid"),
            (Method::POST, "/api/waiting/invalid"),
            (Method::PATCH, "/api/waiting/invalid/1"),
            (Method::DELETE, "/api/waiting/invalid/1"),
            (Method::POST, "/api/offline/invalid/import/mbox"),
            (Method::POST, "/api/offline/invalid/import/eml"),
            (Method::GET, "/api/offline/invalid/import/detect"),
            (Method::POST, "/api/offline/invalid/import/local-path"),
            (Method::GET, "/api/storage/invalid/summary"),
            (Method::POST, "/api/storage/invalid/purge-cache"),
            (Method::GET, "/api/pgp/invalid/status"),
            (Method::GET, "/api/pgp/invalid/keys"),
            (Method::POST, "/api/pgp/invalid/keys/import"),
            (
                Method::DELETE,
                "/api/pgp/invalid/keys/51E84FBFBCD4AF80090386D52AD72CCA2C39F415",
            ),
            (Method::POST, "/api/pgp/invalid/encrypt"),
            (Method::POST, "/api/pgp/invalid/verify"),
            (Method::POST, "/api/local-ai/models"),
            (Method::POST, "/api/local-ai/assist"),
        ] {
            for authorization in [
                None,
                Some("Bearer wrong-token".to_owned()),
                Some(format!("Bearer {token}")),
            ] {
                let mut request = Request::builder().method(method.clone()).uri(uri);
                let allowed = authorization
                    .as_deref()
                    .is_some_and(|value| value.strip_prefix("Bearer ") == Some(token.as_str()));
                if let Some(authorization) = authorization {
                    request = request.header(header::AUTHORIZATION, authorization);
                }
                let response = router
                    .clone()
                    .oneshot(request.body(Body::empty()).unwrap())
                    .await
                    .unwrap();
                if allowed {
                    assert!(
                        !matches!(
                            response.status(),
                            StatusCode::UNAUTHORIZED
                                | StatusCode::NOT_FOUND
                                | StatusCode::METHOD_NOT_ALLOWED
                        ),
                        "{method} {uri}: {}",
                        response.status()
                    );
                } else {
                    assert_eq!(
                        response.status(),
                        StatusCode::UNAUTHORIZED,
                        "{method} {uri}"
                    );
                }
            }
        }
        for (method, uri, body) in [
            (
                Method::GET,
                "/api/offline/404/threads/by-message?mailbox=INBOX&uid=1",
                "",
            ),
            (Method::GET, "/api/offline/404/attachments", ""),
            (Method::GET, "/api/waiting/404", ""),
            (
                Method::POST,
                "/api/waiting/404",
                r#"{"mailbox":"Sent","uid":"1"}"#,
            ),
            (
                Method::PATCH,
                "/api/waiting/404/1",
                r#"{"status":"resolved"}"#,
            ),
            (Method::DELETE, "/api/waiting/404/1", ""),
            (Method::POST, "/api/offline/404/import/eml", "Subject: Mail"),
            (
                Method::POST,
                "/api/offline/404/import/mbox",
                "From user\nSubject: Mail",
            ),
            (Method::GET, "/api/pgp/404/status", ""),
            (Method::GET, "/api/pgp/404/keys", ""),
            (
                Method::POST,
                "/api/pgp/404/keys/import",
                r#"{"armored_key":"-----BEGIN PGP PUBLIC KEY BLOCK-----"}"#,
            ),
            (
                Method::DELETE,
                "/api/pgp/404/keys/51E84FBFBCD4AF80090386D52AD72CCA2C39F415",
                "",
            ),
            (
                Method::POST,
                "/api/pgp/404/encrypt",
                r#"{"recipient_emails":["a@example.test"],"plaintext":"hi"}"#,
            ),
            (
                Method::POST,
                "/api/pgp/404/verify",
                r#"{"signed_message":"-----BEGIN PGP SIGNED MESSAGE-----"}"#,
            ),
        ] {
            let response = router
                .clone()
                .oneshot(
                    Request::builder()
                        .method(method.clone())
                        .uri(uri)
                        .header(header::AUTHORIZATION, format!("Bearer {token}"))
                        .header(header::CONTENT_TYPE, "application/json")
                        .body(Body::from(body))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{method} {uri}");
        }
        assert!(!dir.join("404.db").exists());
        drop(router);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn local_api_requires_the_launch_token_and_limits_cors() {
        let token: Arc<str> = new_api_token().into();
        let app = Router::new()
            .route("/health", get(|| async { "ok" }))
            .layer(middleware::from_fn_with_state(
                token.clone(),
                require_api_token,
            ))
            .layer(api_cors());

        let request = |origin: &str| {
            Request::builder()
                .uri("/health")
                .header(header::ORIGIN, origin)
        };
        let denied = app
            .clone()
            .oneshot(request("https://example.test").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);
        assert!(!denied
            .headers()
            .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN));

        let legacy = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/health?_guv_token={token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(legacy.status(), StatusCode::UNAUTHORIZED);

        for origin in [
            "tauri://localhost",
            "http://tauri.localhost",
            "https://tauri.localhost",
            "null",
            "https://example.test",
        ] {
            let response = app
                .clone()
                .oneshot(
                    request(origin)
                        .header(header::AUTHORIZATION, format!("Bearer {token}"))
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let allowed = response.headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN);
            if origin == "null" || origin == "https://example.test" {
                assert!(allowed.is_none());
            } else {
                assert_eq!(allowed.unwrap(), origin);
            }
        }

        let preflight = app
            .oneshot(
                request("tauri://localhost")
                    .method(Method::OPTIONS)
                    .header(header::ACCESS_CONTROL_REQUEST_METHOD, "GET")
                    .header(header::ACCESS_CONTROL_REQUEST_HEADERS, "authorization")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let headers = preflight.headers();
        assert_eq!(
            headers[header::ACCESS_CONTROL_ALLOW_ORIGIN],
            "tauri://localhost"
        );
        let allowed = headers[header::ACCESS_CONTROL_ALLOW_HEADERS]
            .to_str()
            .unwrap();
        assert!(allowed
            .split(',')
            .any(|name| name.trim() == "authorization"));
        assert!(!allowed.split(',').any(|name| name.trim() == "*"));
        assert!(!headers[header::ACCESS_CONTROL_ALLOW_METHODS]
            .to_str()
            .unwrap()
            .contains("CONNECT"));
    }
}
