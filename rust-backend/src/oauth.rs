//! Installed-app OAuth 2.0 for Gmail and Outlook.
//!
//! Mail is accessed through the *existing* IMAP/SMTP pipeline using the
//! SASL `XOAUTH2` mechanism, so almost all of the mail engine is reused. This
//! module owns only the OAuth bits:
//!   * the PKCE loopback authorization flow (opens the system browser, catches
//!     the redirect on `127.0.0.1:<ephemeral port>`),
//!   * exchanging the authorization code for tokens and refreshing them,
//!   * a small in-memory cache of short-lived access tokens keyed by account.
//!
//! ## Credentials
//! The app ships with a default OAuth client so Google sign-in works out of the
//! box for end-users. This is expected for an *installed / desktop* app: Google
//! documents that such clients are not confidential — the "secret" necessarily
//! ships inside the distributed binary. Resolution order for each value:
//!
//! 1. the `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` environment variable
//!    (loaded from `.env` in development),
//! 2. a value baked in at build time via `option_env!`,
//! 3. the shipped `DEFAULT_CLIENT_*` constant below.
//!
//! A fork can override the defaults with its own client via (1) or (2) without
//! touching this file. Microsoft uses only `MICROSOFT_CLIENT_ID` in the same
//! resolution order.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use once_cell::sync::Lazy;

use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64URL;
use base64::Engine as _;
use rand::RngCore;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tracing::{info, warn};

/// Shared by every Google API call so connections are pooled and no request
/// can hang forever.
pub(crate) static HTTP: Lazy<reqwest::Client> = Lazy::new(|| {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .expect("failed to initialise the TLS backend")
});

const GOOGLE_AUTH_ENDPOINT: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_ENDPOINT: &str = "https://oauth2.googleapis.com/token";
const USERINFO_ENDPOINT: &str = "https://openidconnect.googleapis.com/v1/userinfo";

/// Full mailbox access (required for IMAP/SMTP), Calendar and Contacts (for the
/// optional one-way sync in `google_sync`), plus identity to learn the address we
/// just authorized. Existing accounts keep their old (mail-only) refresh token
/// until the user signs in again — Calendar/Contacts sync simply reports that a
/// reconnect is needed until then.
const GOOGLE_SCOPES: &str = "https://mail.google.com/ https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/contacts https://www.googleapis.com/auth/tasks openid email profile";

const MICROSOFT_AUTH_ENDPOINT: &str =
    "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
const MICROSOFT_TOKEN_ENDPOINT: &str = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
const MICROSOFT_SCOPES: &str = "offline_access openid email profile https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send";
const DEFAULT_MICROSOFT_CLIENT_ID: &str = "54f51c49-3e3b-43de-87e7-423e02e49450";

/// Gmail connection defaults used when creating an account.
pub const GMAIL_IMAP_HOST: &str = "imap.gmail.com";
pub const GMAIL_IMAP_PORT: i64 = 993;
pub const GMAIL_SMTP_HOST: &str = "smtp.gmail.com";
pub const GMAIL_SMTP_PORT: i64 = 465;
pub const GMAIL_SSL_MODE: &str = "SSL";
pub const PROVIDER_GMAIL: &str = "gmail";
pub const PROVIDER_MICROSOFT: &str = "microsoft";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Provider {
    Google,
    Microsoft,
}

impl Provider {
    fn from_account(value: &str) -> Option<Self> {
        match value {
            PROVIDER_GMAIL => Some(Self::Google),
            PROVIDER_MICROSOFT => Some(Self::Microsoft),
            _ => None,
        }
    }

    pub(crate) fn account_type(self) -> &'static str {
        match self {
            Self::Google => PROVIDER_GMAIL,
            Self::Microsoft => PROVIDER_MICROSOFT,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Google => "Google",
            Self::Microsoft => "Microsoft",
        }
    }

    pub(crate) fn client_id(self) -> Option<String> {
        match self {
            Self::Google => client_id(),
            Self::Microsoft => env_or_baked(
                "MICROSOFT_CLIENT_ID",
                option_env!("MICROSOFT_CLIENT_ID"),
                DEFAULT_MICROSOFT_CLIENT_ID,
            ),
        }
    }

    fn token_request(self, params: &[(&str, &str)]) -> Result<reqwest::RequestBuilder, String> {
        let mut params = params.to_vec();
        let secret;
        let endpoint = match self {
            Self::Google => {
                secret = client_secret()
                    .ok_or_else(|| "Google sign-in is not configured".to_string())?;
                params.push(("client_secret", &secret));
                GOOGLE_TOKEN_ENDPOINT
            }
            Self::Microsoft => {
                params.push(("scope", MICROSOFT_SCOPES));
                MICROSOFT_TOKEN_ENDPOINT
            }
        };
        Ok(TOKEN_HTTP.post(endpoint).form(&params))
    }
}

pub(crate) fn uses_xoauth2(provider_type: &str) -> bool {
    Provider::from_account(provider_type).is_some()
}

// Token requests carry credentials and must stay at the selected endpoint.
static TOKEN_HTTP: Lazy<reqwest::Client> = Lazy::new(|| {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("failed to initialise the TLS backend")
});

/// How long a not-yet-completed authorization flow is retained.
const FLOW_TTL: Duration = Duration::from_secs(15 * 60);
/// How long we wait for the user to complete consent in the browser.
const CONSENT_TIMEOUT: Duration = Duration::from_secs(5 * 60);
/// Refresh access tokens this long before their real expiry.
const TOKEN_SKEW: Duration = Duration::from_secs(60);

// ---------------------------------------------------------------------------
// Credential loading
// ---------------------------------------------------------------------------

/// Default OAuth client shipped with the app (installed/desktop client — not
/// confidential). Override via env or `option_env!` for forks; see module docs.
const DEFAULT_CLIENT_ID: &str =
    "531714045390-4d8bq7fcj4ko4vkg9i81e49okhhhgrph.apps.googleusercontent.com";
const DEFAULT_CLIENT_SECRET: &str = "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";

fn env_or_baked(
    runtime: &str,
    baked: Option<&'static str>,
    default: &'static str,
) -> Option<String> {
    std::env::var(runtime)
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| baked.map(|s| s.to_string()))
        .filter(|s| !s.trim().is_empty())
        .or_else(|| Some(default.to_string()))
        .filter(|s| !s.trim().is_empty())
}

fn client_id() -> Option<String> {
    env_or_baked(
        "GOOGLE_CLIENT_ID",
        option_env!("GOOGLE_CLIENT_ID"),
        DEFAULT_CLIENT_ID,
    )
}

fn client_secret() -> Option<String> {
    env_or_baked(
        "GOOGLE_CLIENT_SECRET",
        option_env!("GOOGLE_CLIENT_SECRET"),
        DEFAULT_CLIENT_SECRET,
    )
}

/// Whether Google sign-in is available in this build/environment.
pub fn is_configured() -> bool {
    client_id().is_some() && client_secret().is_some()
}

// ---------------------------------------------------------------------------
// Flow + token state
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct ReadyTokens {
    email: String,
    display_name: String,
    refresh_token: String,
    access_token: String,
    /// Instant at which `access_token` stops being valid.
    access_expires_at: Instant,
}

enum FlowState {
    Pending,
    Ready(ReadyTokens),
    Error(String),
}

struct PendingFlow {
    provider: Provider,
    state: FlowState,
    created_at: Instant,
}

static FLOWS: Lazy<Mutex<HashMap<String, PendingFlow>>> = Lazy::new(|| Mutex::new(HashMap::new()));

#[derive(Clone)]
struct CachedToken {
    provider: Provider,
    refresh_token_hash: [u8; 32],
    access_token: String,
    expires_at: Instant,
}

static ACCOUNT_TOKENS: Lazy<Mutex<HashMap<i64, CachedToken>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/// Public snapshot of a flow's progress for the frontend.
pub enum FlowStatus {
    Pending,
    Ready { email: String, display_name: String },
    Error(String),
    Unknown,
}

fn prune_flows(map: &mut HashMap<String, PendingFlow>) {
    let now = Instant::now();
    map.retain(|_, f| now.duration_since(f.created_at) < FLOW_TTL);
}

fn set_flow(flow_id: &str, state: FlowState) {
    let mut map = FLOWS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(f) = map.get_mut(flow_id) {
        f.state = state;
    }
}

// ---------------------------------------------------------------------------
// Token response shapes
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    expires_in: Option<u64>,
    id_token: Option<String>,
}

#[derive(Deserialize)]
struct UserInfo {
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    name: Option<String>,
}

// ---------------------------------------------------------------------------
// PKCE helpers
// ---------------------------------------------------------------------------

fn random_b64url(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    B64URL.encode(buf)
}

fn code_challenge_s256(verifier: &str) -> String {
    let digest = Sha256::digest(verifier.as_bytes());
    B64URL.encode(digest)
}

// ---------------------------------------------------------------------------
// Public API: begin / status / finalize consumption
// ---------------------------------------------------------------------------

pub struct BeginResult {
    pub flow_id: String,
    pub auth_url: String,
}

fn authorization_url(
    provider: Provider,
    client_id: &str,
    redirect_uri: &str,
    verifier: &str,
    state: &str,
) -> Result<String, String> {
    let challenge = code_challenge_s256(verifier);
    let (endpoint, scopes) = match provider {
        Provider::Google => (GOOGLE_AUTH_ENDPOINT, GOOGLE_SCOPES),
        Provider::Microsoft => (MICROSOFT_AUTH_ENDPOINT, MICROSOFT_SCOPES),
    };
    let mut params = vec![
        ("client_id", client_id),
        ("redirect_uri", redirect_uri),
        ("response_type", "code"),
        ("scope", scopes),
        ("code_challenge", challenge.as_str()),
        ("code_challenge_method", "S256"),
        ("state", state),
    ];
    match provider {
        Provider::Google => params.extend([("access_type", "offline"), ("prompt", "consent")]),
        Provider::Microsoft => params.push(("response_mode", "query")),
    }
    reqwest::Url::parse_with_params(endpoint, params)
        .map(|url| url.to_string())
        .map_err(|e| format!("Could not build authorization URL: {e}"))
}

/// Start an authorization flow: bind a loopback listener, build the consent
/// URL and await the provider's callback in a background task.
pub(crate) async fn begin_flow(provider: Provider) -> Result<BeginResult, String> {
    let client_id = provider
        .client_id()
        .ok_or_else(|| format!("{} sign-in is not configured", provider.name()))?;

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Could not open loopback listener: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Could not read loopback address: {e}"))?
        .port();
    let redirect_uri = match provider {
        Provider::Google => format!("http://127.0.0.1:{port}"),
        Provider::Microsoft => format!("http://localhost:{port}"),
    };

    let flow_id = random_b64url(18);
    let csrf_state = random_b64url(18);
    let verifier = random_b64url(48);
    let auth_url = authorization_url(provider, &client_id, &redirect_uri, &verifier, &csrf_state)?;

    {
        let mut map = FLOWS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        prune_flows(&mut map);
        map.insert(
            flow_id.clone(),
            PendingFlow {
                provider,
                state: FlowState::Pending,
                created_at: Instant::now(),
            },
        );
    }

    // The browser is deliberately *not* opened here. The consent URL is handed
    // back to the frontend, which shows it to the user and lets them open it,
    // copy it, or cancel — sending someone to an external site is their call to
    // make, and the URL is worth seeing before it is followed. The redirect
    // catcher below is already listening either way.

    // Spawn the redirect catcher.
    let flow_id_task = flow_id.clone();
    tokio::spawn(async move {
        let result = wait_for_redirect_and_exchange(
            provider,
            listener,
            &client_id,
            &redirect_uri,
            &verifier,
            &csrf_state,
        )
        .await;
        match result {
            Ok(tokens) => set_flow(&flow_id_task, FlowState::Ready(tokens)),
            Err(e) => {
                warn!("{} OAuth flow failed: {e}", provider.name());
                set_flow(&flow_id_task, FlowState::Error(e));
            }
        }
    });

    Ok(BeginResult { flow_id, auth_url })
}

/// Non-consuming progress check for the frontend.
pub(crate) fn flow_status(provider: Provider, flow_id: &str) -> FlowStatus {
    let mut map = FLOWS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    prune_flows(&mut map);
    match map.get(flow_id).filter(|f| f.provider == provider) {
        None => FlowStatus::Unknown,
        Some(f) => match &f.state {
            FlowState::Pending => FlowStatus::Pending,
            FlowState::Error(e) => FlowStatus::Error(e.clone()),
            FlowState::Ready(t) => FlowStatus::Ready {
                email: t.email.clone(),
                display_name: t.display_name.clone(),
            },
        },
    }
}

/// Read a ready flow's access token without consuming it (used for the
/// mailbox preview during onboarding, before the account exists).
pub fn peek_ready(flow_id: &str) -> Option<(String, String)> {
    let mut map = FLOWS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    prune_flows(&mut map);
    match map.get(flow_id) {
        Some(PendingFlow {
            provider: Provider::Google,
            state: FlowState::Ready(t),
            ..
        }) => Some((t.email.clone(), t.access_token.clone())),
        _ => None,
    }
}

/// Details captured by a completed flow, consumed exactly once at finalize.
pub struct CompletedFlow {
    pub email: String,
    pub display_name: String,
    pub refresh_token: String,
    pub access_token: String,
    pub access_expires_at: Instant,
}

/// Consume a ready flow so the account can be created.
pub(crate) fn take_completed(provider: Provider, flow_id: &str) -> Option<CompletedFlow> {
    let mut map = FLOWS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    prune_flows(&mut map);
    let is_ready = matches!(
        map.get(flow_id).filter(|f| f.provider == provider),
        Some(PendingFlow {
            state: FlowState::Ready(_),
            ..
        })
    );
    if !is_ready {
        return None;
    }
    let removed = map.remove(flow_id)?;
    if let FlowState::Ready(t) = removed.state {
        Some(CompletedFlow {
            email: t.email,
            display_name: t.display_name,
            refresh_token: t.refresh_token,
            access_token: t.access_token,
            access_expires_at: t.access_expires_at,
        })
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// Loopback redirect handling + token exchange
// ---------------------------------------------------------------------------

async fn wait_for_redirect_and_exchange(
    provider: Provider,
    listener: TcpListener,
    client_id: &str,
    redirect_uri: &str,
    verifier: &str,
    expected_state: &str,
) -> Result<ReadyTokens, String> {
    let code = tokio::time::timeout(
        CONSENT_TIMEOUT,
        accept_redirect(provider, listener, expected_state),
    )
    .await
    .map_err(|_| format!("Timed out waiting for {} sign-in", provider.name()))??;

    let token = send_token_request(provider.token_request(&[
        ("code", &code),
        ("client_id", client_id),
        ("redirect_uri", redirect_uri),
        ("grant_type", "authorization_code"),
        ("code_verifier", verifier),
    ])?)
    .await?;

    let refresh_token = token
        .refresh_token
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("{} did not return a refresh token", provider.name()))?;
    let (email, display_name) = match provider {
        Provider::Google => google_identity(&token.access_token).await?,
        Provider::Microsoft => microsoft_identity(
            token
                .id_token
                .as_deref()
                .ok_or("Microsoft did not return an ID token")?,
            client_id,
        )?,
    };
    info!("{} OAuth completed", provider.name());

    Ok(ReadyTokens {
        email,
        display_name,
        refresh_token,
        access_expires_at: expiry_from(token.expires_in),
        access_token: token.access_token,
    })
}

async fn send_token_request(request: reqwest::RequestBuilder) -> Result<TokenResponse, String> {
    let response = request
        .send()
        .await
        .map_err(|e| format!("Token request failed: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("Token request rejected ({})", response.status()));
    }
    let token: TokenResponse = response
        .json()
        .await
        .map_err(|_| "Could not parse token response".to_string())?;
    if token.access_token.is_empty() {
        return Err("Provider returned an empty access token".into());
    }
    Ok(token)
}

async fn google_identity(access_token: &str) -> Result<(String, String), String> {
    let userinfo: UserInfo = HTTP
        .get(USERINFO_ENDPOINT)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| format!("Userinfo request failed: {e}"))?
        .error_for_status()
        .map_err(|e| format!("Userinfo request rejected: {e}"))?
        .json()
        .await
        .map_err(|e| format!("Could not parse userinfo: {e}"))?;

    let email = userinfo
        .email
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Google account has no email address".to_string())?;
    let display_name = userinfo.name.unwrap_or_else(|| email.clone());

    Ok((email, display_name))
}

/// Accept a callback with the flow's state and reply with a small HTML page.
async fn accept_redirect(
    provider: Provider,
    listener: TcpListener,
    expected_state: &str,
) -> Result<String, String> {
    loop {
        let (mut stream, _) = listener
            .accept()
            .await
            .map_err(|e| format!("Loopback accept failed: {e}"))?;

        let mut request = String::new();
        let read = tokio::time::timeout(
            Duration::from_secs(5),
            BufReader::new((&mut stream).take(8192)).read_line(&mut request),
        )
        .await;
        if !matches!(read, Ok(Ok(n)) if n > 0 && request.ends_with('\n')) {
            continue;
        }
        let mut fields = request.split_whitespace();
        let (Some("GET"), Some(path)) = (fields.next(), fields.next()) else {
            continue;
        };
        if !path.starts_with("/?") {
            let _ = respond(&mut stream, "Waiting for sign-in…").await;
            continue;
        }
        let Ok(parsed) = reqwest::Url::parse(&format!("http://127.0.0.1{path}")) else {
            continue;
        };
        let mut code = None;
        let mut state = None;
        let mut rejected = false;
        for (k, v) in parsed.query_pairs() {
            match k.as_ref() {
                "code" => code = Some(v.into_owned()),
                "state" => state = Some(v.into_owned()),
                "error" => rejected = true,
                _ => {}
            }
        }

        if state.as_deref() != Some(expected_state) {
            let _ = respond(
                &mut stream,
                "This callback does not match the active sign-in.",
            )
            .await;
            continue;
        }
        if rejected {
            let _ = respond(&mut stream, "Sign-in was cancelled or denied.").await;
            return Err(format!(
                "{} sign-in was cancelled or denied",
                provider.name()
            ));
        }
        let Some(code) = code.filter(|value| !value.is_empty()) else {
            let _ = respond(&mut stream, "Missing authorization code.").await;
            continue;
        };
        let _ = respond(
            &mut stream,
            "Sign-in callback received. Return to guvercin to continue.",
        )
        .await;
        return Ok(code);
    }
}

async fn respond(stream: &mut tokio::net::TcpStream, message: &str) -> std::io::Result<()> {
    let body = format!(
        "<!doctype html><html><head><meta charset=\"utf-8\">\
         <title>guvercin</title></head>\
         <body style=\"font-family:system-ui,sans-serif;text-align:center;padding:48px;color:#333\">\
         <h2>{message}</h2></body></html>"
    );
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body
    );
    stream.write_all(response.as_bytes()).await?;
    stream.flush().await
}

fn expiry_from(expires_in: Option<u64>) -> Instant {
    let secs = expires_in.unwrap_or(3600);
    Instant::now() + Duration::from_secs(secs)
}

// ---------------------------------------------------------------------------
// Per-account access tokens (used by the IMAP/SMTP layers at runtime)
// ---------------------------------------------------------------------------

/// Seed the cache with the access token obtained during onboarding so the
/// first connection after account creation doesn't need a refresh round-trip.
pub(crate) fn seed_account_token(
    account_id: i64,
    provider: Provider,
    refresh_token: &str,
    access_token: String,
    expires_at: Instant,
) {
    ACCOUNT_TOKENS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .insert(
            account_id,
            CachedToken {
                provider,
                refresh_token_hash: Sha256::digest(refresh_token.as_bytes()).into(),
                access_token,
                expires_at,
            },
        );
}

/// Drop any cached token for an account (e.g. on deletion).
pub fn invalidate_account_token(account_id: i64) {
    ACCOUNT_TOKENS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .remove(&account_id);
}

/// Resolve the account's OAuth provider and refresh its access token when needed.
pub async fn access_token_for_account(
    pool: &SqlitePool,
    account_id: i64,
    expected_provider: &str,
) -> Result<String, String> {
    access_token_with(pool, account_id, expected_provider, send_token_request).await
}

async fn access_token_with<F, Fut>(
    pool: &SqlitePool,
    account_id: i64,
    expected_provider: &str,
    send: F,
) -> Result<String, String>
where
    F: FnOnce(reqwest::RequestBuilder) -> Fut,
    Fut: std::future::Future<Output = Result<TokenResponse, String>>,
{
    let (provider_type, refresh_token): (String, Option<String>) =
        sqlx::query_as("SELECT provider_type, auth_token FROM accounts WHERE account_id = ?")
            .bind(account_id)
            .fetch_optional(pool)
            .await
            .map_err(|e| format!("Database error: {e}"))?
            .ok_or_else(|| "Account not found".to_string())?;
    if provider_type != expected_provider {
        return Err("Account provider changed. Retry the connection.".into());
    }
    let provider = Provider::from_account(&provider_type)
        .ok_or_else(|| "Account does not use OAuth for mail".to_string())?;
    let refresh_token = refresh_token.filter(|s| !s.is_empty()).ok_or_else(|| {
        format!(
            "No {} refresh token stored for this account",
            provider.name()
        )
    })?;

    let refresh_token_hash: [u8; 32] = Sha256::digest(refresh_token.as_bytes()).into();
    if let Some(tok) = ACCOUNT_TOKENS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(&account_id)
    {
        if tok.provider == provider
            && tok.refresh_token_hash == refresh_token_hash
            && tok.expires_at.saturating_duration_since(Instant::now()) > TOKEN_SKEW
        {
            return Ok(tok.access_token.clone());
        }
    }

    let client_id = provider
        .client_id()
        .ok_or_else(|| format!("{} sign-in is not configured", provider.name()))?;
    let token = send(provider.token_request(&[
        ("client_id", &client_id),
        ("refresh_token", &refresh_token),
        ("grant_type", "refresh_token"),
    ])?)
    .await?;
    let refresh_token = match token
        .refresh_token
        .filter(|value| !value.is_empty() && *value != refresh_token)
    {
        Some(replacement) => {
            // A concurrent reconnect or refresh may have already replaced this token.
            let changed = sqlx::query(
                "UPDATE accounts SET auth_token = ? WHERE account_id = ? AND provider_type = ? AND auth_token = ?",
            )
            .bind(&replacement)
            .bind(account_id)
            .bind(&provider_type)
            .bind(&refresh_token)
            .execute(pool)
            .await
            .map_err(|e| format!("Database error: {e}"))?;
            if changed.rows_affected() == 0 {
                return Err(
                    "Account credentials changed during token refresh. Retry the connection."
                        .into(),
                );
            }
            replacement
        }
        None => refresh_token,
    };
    seed_account_token(
        account_id,
        provider,
        &refresh_token,
        token.access_token.clone(),
        expiry_from(token.expires_in),
    );
    Ok(token.access_token)
}

#[derive(Deserialize)]
struct MicrosoftClaims {
    aud: String,
    iss: String,
    tid: String,
    exp: i64,
    email: Option<String>,
    preferred_username: Option<String>,
    upn: Option<String>,
    name: Option<String>,
}

fn microsoft_identity(id_token: &str, client_id: &str) -> Result<(String, String), String> {
    let invalid = || "Microsoft returned an invalid ID token".to_string();
    let mut parts = id_token.split('.');
    let (Some(header), Some(payload), Some(signature), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(invalid());
    };
    if header.is_empty() || signature.is_empty() {
        return Err(invalid());
    }
    let payload = B64URL.decode(payload).map_err(|_| invalid())?;
    let claims: MicrosoftClaims = serde_json::from_slice(&payload).map_err(|_| invalid())?;

    // The ID token comes directly from the verified HTTPS token endpoint.
    // Microsoft uses a tenant-specific v2 issuer even for /common.
    if claims.aud != client_id
        || claims.exp <= chrono::Utc::now().timestamp()
        || claims.iss != format!("https://login.microsoftonline.com/{}/v2.0", claims.tid)
    {
        return Err(invalid());
    }
    let email = [claims.email, claims.preferred_username, claims.upn]
        .into_iter()
        .flatten()
        .map(|value| value.trim().to_string())
        .find(|value| {
            let Some((local, domain)) = value.split_once('@') else {
                return false;
            };
            !local.is_empty()
                && !domain.is_empty()
                && !domain.contains('@')
                && !value.chars().any(|c| c.is_whitespace() || c.is_control())
        })
        .ok_or_else(|| "Microsoft account has no email address".to_string())?;
    let display_name = claims
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    Ok((email.clone(), display_name.unwrap_or(&email).to_string()))
}

#[cfg(test)]
pub(crate) fn fixture_flow(provider: Provider, ready: Result<CompletedFlow, String>) -> String {
    let flow_id = random_b64url(18);
    let state = match ready {
        Ok(completed) => FlowState::Ready(ReadyTokens {
            email: completed.email,
            display_name: completed.display_name,
            refresh_token: completed.refresh_token,
            access_token: completed.access_token,
            access_expires_at: completed.access_expires_at,
        }),
        Err(error) => FlowState::Error(error),
    };
    FLOWS.lock().unwrap().insert(
        flow_id.clone(),
        PendingFlow {
            provider,
            state,
            created_at: Instant::now(),
        },
    );
    flow_id
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn id_token(claims: Value) -> String {
        let mut payload = json!({
            "aud": DEFAULT_MICROSOFT_CLIENT_ID,
            "tid": "9188040d-6c67-4c5b-b112-36a304b66dad",
            "iss": "https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0",
            "exp": chrono::Utc::now().timestamp() + 3600,
        });
        payload
            .as_object_mut()
            .unwrap()
            .extend(claims.as_object().unwrap().clone());
        format!("header.{}.signature", B64URL.encode(payload.to_string()))
    }

    #[test]
    fn microsoft_id_token_extracts_email_and_name_with_fallbacks() {
        for (claims, email, name) in [
            (
                json!({"email": "primary@example.test", "preferred_username": "other@example.test", "name": " Ada Örnek "}),
                "primary@example.test",
                "Ada Örnek",
            ),
            (
                json!({"email": "", "preferred_username": "work@example.test"}),
                "work@example.test",
                "work@example.test",
            ),
            (
                json!({"preferred_username": "opaque", "upn": "user@example.test", "name": " "}),
                "user@example.test",
                "user@example.test",
            ),
        ] {
            assert_eq!(
                microsoft_identity(&id_token(claims), DEFAULT_MICROSOFT_CLIENT_ID).unwrap(),
                (email.into(), name.into())
            );
        }
    }

    #[test]
    fn microsoft_id_token_rejects_invalid_claims_and_payloads() {
        for token in [
            id_token(json!({"email": "a@example.test", "aud": "other"})),
            id_token(json!({"email": "a@example.test", "iss": "https://example.test"})),
            id_token(json!({"email": "a@example.test", "exp": 0})),
            id_token(json!({"email": "a\x01@example.test"})),
            "header.?.signature".into(),
            "header.payload".into(),
        ] {
            assert!(microsoft_identity(&token, DEFAULT_MICROSOFT_CLIENT_ID).is_err());
        }
    }

    #[test]
    fn microsoft_authorization_uses_s256_and_one_mail_resource() {
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        let redirect = "http://localhost:54718";
        let url = authorization_url(
            Provider::Microsoft,
            DEFAULT_MICROSOFT_CLIENT_ID,
            redirect,
            verifier,
            "fixture-state",
        )
        .unwrap();
        let (endpoint, _) = url.split_once('?').unwrap();
        let url = reqwest::Url::parse(&url).unwrap();
        let query: HashMap<_, _> = url.query_pairs().collect();
        assert_eq!(
            endpoint,
            "https://login.microsoftonline.com/common/oauth2/v2.0/authorize"
        );
        assert_eq!(query["client_id"], "54f51c49-3e3b-43de-87e7-423e02e49450");
        assert_eq!(query["redirect_uri"], redirect);
        assert_eq!(query["response_type"], "code");
        assert_eq!(query["response_mode"], "query");
        assert_eq!(query["state"], "fixture-state");
        assert_eq!(query["code_challenge_method"], "S256");
        assert_eq!(
            query["code_challenge"],
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        assert_eq!(query["scope"], "offline_access openid email profile https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send");
        assert!(!query.contains_key("client_secret"));
        assert!(!query.contains_key("code_verifier"));
    }

    #[tokio::test]
    async fn microsoft_callback_rejects_wrong_state_and_reports_consent_denial() {
        let flow = begin_flow(Provider::Microsoft).await.unwrap();
        let url = reqwest::Url::parse(&flow.auth_url).unwrap();
        let query: HashMap<_, _> = url.query_pairs().collect();
        let redirect = reqwest::Url::parse(&query["redirect_uri"]).unwrap();
        assert_eq!(redirect.host_str(), Some("localhost"));
        let address = ("127.0.0.1", redirect.port().unwrap());

        for state in ["wrong", query["state"].as_ref()] {
            let mut socket = tokio::net::TcpStream::connect(address).await.unwrap();
            let request = format!(
                "GET /?error=access_denied&state={state} HTTP/1.1\r\nHost: localhost\r\n\r\n"
            );
            socket.write_all(request.as_bytes()).await.unwrap();
            let mut response = String::new();
            socket.read_to_string(&mut response).await.unwrap();
            assert!(response.starts_with("HTTP/1.1 200"));
            if state == "wrong" {
                assert!(matches!(
                    flow_status(Provider::Microsoft, &flow.flow_id),
                    FlowStatus::Pending
                ));
            }
        }
        let error = tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if let FlowStatus::Error(error) = flow_status(Provider::Microsoft, &flow.flow_id) {
                    break error;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(error.contains("cancelled or denied"));
        assert!(matches!(
            flow_status(Provider::Google, &flow.flow_id),
            FlowStatus::Unknown
        ));
    }

    #[tokio::test]
    async fn refresh_dispatches_by_provider_and_persists_microsoft_rotation() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::raw_sql(
            "CREATE TABLE accounts (account_id INTEGER, provider_type TEXT, auth_token TEXT);
             INSERT INTO accounts VALUES (4001, 'microsoft', 'old-ms'), (4002, 'gmail', 'old-google');",
        ).execute(&pool).await.unwrap();
        assert!(access_token_for_account(&pool, 4001, PROVIDER_GMAIL)
            .await
            .is_err());

        for (id, provider, endpoint, original, rotated) in [
            (
                4001,
                PROVIDER_MICROSOFT,
                MICROSOFT_TOKEN_ENDPOINT,
                "old-ms",
                Some("new-ms"),
            ),
            (
                4002,
                PROVIDER_GMAIL,
                GOOGLE_TOKEN_ENDPOINT,
                "old-google",
                None,
            ),
        ] {
            let access = access_token_with(&pool, id, provider, |request| async move {
                let request = request.build().unwrap();
                assert_eq!(request.url().as_str(), endpoint);
                let body = request.body().unwrap().as_bytes().unwrap();
                let form = reqwest::Url::parse(&format!(
                    "http://localhost/?{}",
                    std::str::from_utf8(body).unwrap()
                ))
                .unwrap();
                let params: HashMap<_, _> = form.query_pairs().collect();
                assert_eq!(params["grant_type"], "refresh_token");
                assert_eq!(params["refresh_token"], original);
                if provider == PROVIDER_MICROSOFT {
                    assert_eq!(params["scope"], MICROSOFT_SCOPES);
                    assert!(!params.contains_key("client_secret"));
                } else {
                    assert!(params.contains_key("client_secret"));
                    assert!(!params.contains_key("scope"));
                }
                Ok(TokenResponse {
                    access_token: format!("access-{id}"),
                    refresh_token: rotated.map(str::to_string),
                    expires_in: Some(3600),
                    id_token: None,
                })
            })
            .await
            .unwrap();
            assert_eq!(access, format!("access-{id}"));
            let stored: String =
                sqlx::query_scalar("SELECT auth_token FROM accounts WHERE account_id = ?")
                    .bind(id)
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            assert_eq!(stored, rotated.unwrap_or(original));
            assert_eq!(
                access_token_with(&pool, id, provider, |_| async {
                    panic!("cache miss");
                })
                .await
                .unwrap(),
                access
            );
            invalidate_account_token(id);
        }
    }
}
