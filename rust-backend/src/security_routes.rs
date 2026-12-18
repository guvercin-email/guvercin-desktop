#[allow(dead_code)]
#[path = "diagnostics.rs"]
pub mod diagnostics;

use std::{path::PathBuf, sync::Arc};

use axum::{
    extract::{Json, State},
    http::{header, HeaderValue, StatusCode},
    response::IntoResponse,
    routing::get,
    Router,
};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::{db::AppState, error::AppError};

/* ─── Persistent settings file ──────────────────────────────────── */

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SecuritySettings {
    /// Configured encryption mode.
    #[serde(default = "default_true")]
    pub data_encrypted: bool,
    /// Sender photos from third parties. Off unless the user turns it on,
    /// because each lookup discloses who wrote to them.
    #[serde(default)]
    pub external_avatar_lookup: bool,
}

fn default_true() -> bool {
    true
}

impl Default for SecuritySettings {
    fn default() -> Self {
        Self {
            data_encrypted: true,
            external_avatar_lookup: false,
        }
    }
}

fn settings_path(state: &AppState) -> PathBuf {
    state.databases_dir.join("security_settings.json")
}

async fn load_settings(state: &AppState) -> SecuritySettings {
    let path = settings_path(state);
    match tokio::fs::read_to_string(&path).await {
        Ok(s) => serde_json::from_str(&s).unwrap_or_default(),
        Err(_) => SecuritySettings::default(),
    }
}

pub async fn external_avatar_lookup(state: &AppState) -> bool {
    load_settings(state).await.external_avatar_lookup
}

async fn save_settings(state: &AppState, settings: &SecuritySettings) -> std::io::Result<()> {
    let path = settings_path(state);
    let json = serde_json::to_vec_pretty(settings)?;
    crate::db::write_private_file(&path, &json).await
}

/* ─── Handlers ───────────────────────────────────────────────────── */

#[derive(Serialize)]
pub struct SecurityStatus {
    #[serde(flatten)]
    settings: SecuritySettings,
    encryption_pending_databases: Vec<String>,
}

async fn security_status(
    state: &AppState,
    mut settings: SecuritySettings,
) -> std::io::Result<SecurityStatus> {
    let plaintext = state.plaintext_databases().await?;
    settings.data_encrypted = state.encryption_enabled && plaintext.is_empty();
    Ok(SecurityStatus {
        settings,
        encryption_pending_databases: if state.encryption_enabled {
            plaintext
        } else {
            Vec::new()
        },
    })
}

pub async fn get_security_settings(
    State(state): State<Arc<AppState>>,
) -> Result<Json<SecurityStatus>, AppError> {
    let settings = load_settings(&state).await;
    security_status(&state, settings)
        .await
        .map(Json)
        .map_err(|error| AppError::db(error.into(), state.databases_dir.display().to_string()))
}

#[derive(Debug, Deserialize)]
pub struct SecuritySettingsUpdate {
    /// Omitted by clients that only manage encryption; the stored value is kept.
    pub external_avatar_lookup: Option<bool>,
}

pub async fn put_security_settings(
    State(state): State<Arc<AppState>>,
    Json(body): Json<SecuritySettingsUpdate>,
) -> impl IntoResponse {
    let result = async {
        let mut settings = load_settings(&state).await;
        if let Some(enabled) = body.external_avatar_lookup {
            settings.external_avatar_lookup = enabled;
        }
        let status = security_status(&state, settings.clone()).await?;
        if body.external_avatar_lookup.is_some() {
            save_settings(&state, &settings).await?;
        }
        Ok::<_, std::io::Error>(status)
    }
    .await;
    match result {
        Ok(status) => (
            StatusCode::OK,
            Json(json!({ "status": "ok", "settings": status })),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({
                "status": "error",
                "message": diagnostics::redact_sensitive_text(&e.to_string()),
            })),
        )
            .into_response(),
    }
}

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route(
            "/api/security/settings",
            get(get_security_settings).put(put_security_settings),
        )
        .route("/api/security/diagnostics", get(get_diagnostics))
}

pub async fn get_diagnostics(
    State(state): State<Arc<AppState>>,
) -> Result<impl IntoResponse, AppError> {
    let bundle = diagnostics::collect_diagnostics(&state).await?;
    Ok((
        StatusCode::OK,
        [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
        Json(bundle),
    ))
}

/* ─── AppError compat ────────────────────────────────────────────── */
impl From<AppError> for (StatusCode, Json<serde_json::Value>) {
    fn from(e: AppError) -> Self {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({
                "status": "error",
                "message": diagnostics::redact_sensitive_text(&e.to_string()),
            })),
        )
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn avatar_preference_preserves_encryption_setting_and_replaces_a_link() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = std::env::temp_dir().join(format!("guv-settings-{:016x}", rand::random::<u64>()));
        tokio::fs::create_dir(&dir).await.unwrap();
        let source = dir.join("original.json");
        let settings = dir.join("security_settings.json");
        let initial = r#"{"data_encrypted":false}"#;
        tokio::fs::write(&source, initial).await.unwrap();
        symlink(&source, &settings).unwrap();
        let state = Arc::new(AppState::initialize(Some(dir.clone())).await.unwrap());

        let response = put_security_settings(
            State(state.clone()),
            Json(SecuritySettingsUpdate {
                external_avatar_lookup: Some(true),
            }),
        )
        .await
        .into_response();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(tokio::fs::read_to_string(&source).await.unwrap(), initial);
        assert_eq!(
            std::fs::metadata(&settings).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(external_avatar_lookup(&state).await);
        let restarted = AppState::initialize(Some(dir.clone())).await.unwrap();
        assert!(!restarted.encryption_enabled);
        drop((state, restarted));
        tokio::fs::remove_dir_all(dir).await.unwrap();
    }
}
