//! App-wide focus settings. Each PUT replaces the same document returned by GET.
//! The caller supplies local civil time for work hours and Unix seconds for vacation.

use std::{collections::HashSet, sync::Arc};

use axum::{extract::State, routing::get, Json, Router};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sqlx::SqlitePool;

use crate::{db::AppState, error::AppError};

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route(
            "/api/focus/workspaces",
            get(read_settings::<WorkspaceSettings>).put(write_settings::<WorkspaceSettings>),
        )
        .route(
            "/api/focus/gatekeeper",
            get(read_settings::<GatekeeperSettings>).put(write_settings::<GatekeeperSettings>),
        )
}

#[derive(Debug, Default, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Workspace {
    #[default]
    All,
    Work,
    Personal,
    Auto,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceSettings {
    pub active_workspace: Workspace,
    pub schedule: WorkspaceSchedule,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct WorkspaceSchedule {
    pub work_account_ids: Vec<i64>,
    pub personal_account_ids: Vec<i64>,
    /// Days on which a shift starts, with Sunday = 0 and Saturday = 6.
    pub weekdays: Vec<u8>,
    pub start_hour: u8,
    /// Exclusive. Use 24 for midnight or a smaller hour for an overnight shift.
    pub end_hour: u8,
}

impl Default for WorkspaceSchedule {
    fn default() -> Self {
        Self {
            work_account_ids: Vec::new(),
            personal_account_ids: Vec::new(),
            weekdays: vec![1, 2, 3, 4, 5],
            start_hour: 9,
            end_hour: 17,
        }
    }
}

/// Manual selection overrides the schedule. Auto hides only work accounts
/// outside work hours. Unassigned accounts remain visible in every mode.
pub fn is_account_hidden_by_workspace(
    account_id: i64,
    active_workspace: Workspace,
    schedule: &WorkspaceSchedule,
    local_hour: u8,
    weekday: u8,
) -> bool {
    match active_workspace {
        Workspace::All => false,
        Workspace::Work => schedule.personal_account_ids.contains(&account_id),
        Workspace::Personal => schedule.work_account_ids.contains(&account_id),
        Workspace::Auto => {
            if !schedule.work_account_ids.contains(&account_id) || local_hour > 23 || weekday > 6 {
                return false;
            }
            let today = schedule.weekdays.contains(&weekday);
            let working = if schedule.start_hour > schedule.end_hour {
                let yesterday = (weekday + 6) % 7;
                (today && local_hour >= schedule.start_hour)
                    || (schedule.weekdays.contains(&yesterday) && local_hour < schedule.end_hour)
            } else {
                today && (schedule.start_hour..schedule.end_hour).contains(&local_hour)
            };
            !working
        }
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GatekeeperSettings {
    pub gatekeeper: VacationGatekeeper,
    pub vip_list: Vec<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VacationGatekeeper {
    pub enabled: bool,
    pub start_unix: i64,
    pub end_unix: i64,
}

fn single_address(sender: &str) -> Option<String> {
    mailparse::addrparse(sender.trim())
        .ok()?
        .extract_single_info()
        .map(|mailbox| mailbox.addr)
}

/// Only a single matching mailbox can bypass a hold during [start_unix, end_unix).
pub fn is_notification_held_by_gatekeeper(
    sender: &str,
    vip_list: &[String],
    gatekeeper: &VacationGatekeeper,
    now_unix: i64,
) -> bool {
    if !gatekeeper.enabled || !(gatekeeper.start_unix..gatekeeper.end_unix).contains(&now_unix) {
        return false;
    }
    if vip_list.is_empty() {
        return true;
    }
    single_address(sender).is_none_or(|address| {
        !vip_list
            .iter()
            .any(|vip| vip.trim().eq_ignore_ascii_case(&address))
    })
}

// Only these two types supply SQL identifiers. Keeping each settings document
// in one row makes replacement atomic, including its account or VIP lists.
trait FocusSettings: Default + DeserializeOwned + Serialize {
    const TABLE: &'static str;
    fn validate(&self) -> Result<(), AppError>;
}

impl FocusSettings for WorkspaceSettings {
    const TABLE: &'static str = "focus_workspaces";

    fn validate(&self) -> Result<(), AppError> {
        let schedule = &self.schedule;
        if schedule.start_hour > 23
            || schedule.end_hour > 24
            || schedule.start_hour == schedule.end_hour
            || schedule.weekdays.is_empty()
            || schedule.weekdays.iter().any(|&day| day > 6)
        {
            return Err(AppError::BadRequest(
                "Invalid work hours or weekdays.".into(),
            ));
        }
        let mut seen = HashSet::new();
        for &id in schedule
            .work_account_ids
            .iter()
            .chain(&schedule.personal_account_ids)
        {
            if id <= 0 || !seen.insert(id) {
                return Err(AppError::BadRequest(
                    "Account IDs must be positive and unique across workspaces.".into(),
                ));
            }
        }
        Ok(())
    }
}

impl FocusSettings for GatekeeperSettings {
    const TABLE: &'static str = "vacation_gatekeeper";

    fn validate(&self) -> Result<(), AppError> {
        if self.gatekeeper.enabled && self.gatekeeper.start_unix >= self.gatekeeper.end_unix {
            return Err(AppError::BadRequest(
                "Vacation must end after it starts.".into(),
            ));
        }
        for vip in &self.vip_list {
            let email = vip.trim();
            if email.is_empty()
                || email.len() > 254
                || email.chars().any(char::is_control)
                || single_address(email).as_deref() != Some(email)
            {
                return Err(AppError::BadRequest(
                    "Each VIP must be an email address.".into(),
                ));
            }
        }
        Ok(())
    }
}

async fn settings_pool<T: FocusSettings>(state: &AppState) -> Result<SqlitePool, AppError> {
    let pool = state.require_general_pool().await?;
    sqlx::query(&format!(
        "CREATE TABLE IF NOT EXISTS {} (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            settings TEXT NOT NULL
        )",
        T::TABLE
    ))
    .execute(&pool)
    .await?;
    Ok(pool)
}

async fn read_settings<T: FocusSettings>(
    State(state): State<Arc<AppState>>,
) -> Result<Json<T>, AppError> {
    let pool = settings_pool::<T>(&state).await?;
    let row =
        sqlx::query_scalar::<_, String>(&format!("SELECT settings FROM {} WHERE id = 1", T::TABLE))
            .fetch_optional(&pool)
            .await?;
    let settings = match row {
        Some(json) => serde_json::from_str(&json).map_err(|e| sqlx::Error::Decode(Box::new(e)))?,
        None => T::default(),
    };
    Ok(Json(settings))
}

async fn write_settings<T: FocusSettings>(
    State(state): State<Arc<AppState>>,
    Json(settings): Json<T>,
) -> Result<Json<T>, AppError> {
    settings.validate()?;
    let pool = settings_pool::<T>(&state).await?;
    let json = serde_json::to_string(&settings).map_err(|e| sqlx::Error::Encode(Box::new(e)))?;
    sqlx::query(&format!(
        "INSERT INTO {} (id, settings) VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET settings = excluded.settings",
        T::TABLE
    ))
    .bind(json)
    .execute(&pool)
    .await?;
    Ok(Json(settings))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::{to_bytes, Body},
        http::{Request, StatusCode},
    };
    use serde_json::{json, Value};
    use tower::ServiceExt;

    fn schedule() -> WorkspaceSchedule {
        WorkspaceSchedule {
            work_account_ids: vec![1],
            personal_account_ids: vec![2],
            ..Default::default()
        }
    }

    #[test]
    fn auto_hides_only_work_outside_scheduled_hours() {
        let schedule = schedule();
        let hidden = |id, hour, day| {
            is_account_hidden_by_workspace(id, Workspace::Auto, &schedule, hour, day)
        };
        assert!(hidden(1, 8, 1));
        assert!(!hidden(1, 9, 1));
        assert!(!hidden(1, 16, 5));
        assert!(hidden(1, 17, 5));
        assert!(hidden(1, 12, 6));
        assert!(hidden(1, 12, 0));
        assert!(!hidden(2, 12, 1));
        assert!(!hidden(2, 18, 1));
        assert!(!hidden(3, 18, 1));
    }

    #[test]
    fn overnight_shift_uses_the_day_it_started() {
        let schedule = WorkspaceSchedule {
            weekdays: vec![6],
            start_hour: 22,
            end_hour: 6,
            ..schedule()
        };
        let hidden =
            |hour, day| is_account_hidden_by_workspace(1, Workspace::Auto, &schedule, hour, day);
        assert!(hidden(5, 6));
        assert!(!hidden(22, 6));
        assert!(!hidden(5, 0));
        assert!(hidden(6, 0));
        assert!(hidden(22, 0));
    }

    #[test]
    fn manual_workspaces_override_hours_and_keep_unassigned_accounts() {
        let schedule = schedule();
        let hidden = |id, mode| is_account_hidden_by_workspace(id, mode, &schedule, 23, 0);
        assert!(!hidden(1, Workspace::All));
        assert!(!hidden(1, Workspace::Work));
        assert!(hidden(2, Workspace::Work));
        assert!(hidden(1, Workspace::Personal));
        assert!(!hidden(2, Workspace::Personal));
        assert!(!hidden(3, Workspace::Work));
        assert!(!hidden(3, Workspace::Personal));
    }

    #[test]
    fn vacation_holds_only_while_enabled_and_in_range() {
        let mut gate = VacationGatekeeper {
            enabled: true,
            start_unix: 100,
            end_unix: 200,
        };
        let held = |now| is_notification_held_by_gatekeeper("user@example.org", &[], &gate, now);
        assert!(!held(99));
        assert!(held(100));
        assert!(held(199));
        assert!(!held(200));
        gate.enabled = false;
        assert!(!is_notification_held_by_gatekeeper(
            "user@example.org",
            &[],
            &gate,
            150
        ));
    }

    #[test]
    fn vip_bypass_requires_an_exact_single_mailbox() {
        let gate = VacationGatekeeper {
            enabled: true,
            start_unix: 100,
            end_unix: 200,
        };
        let vips = vec![" VIP@example.org ".to_owned()];
        let held = |sender| is_notification_held_by_gatekeeper(sender, &vips, &gate, 150);
        assert!(!held("vip@example.org"));
        assert!(!held("Alice <vip@EXAMPLE.org>"));
        assert!(held("vip@example.org.invalid"));
        assert!(held(r#""vip@example.org" <other@example.org>"#));
        assert!(held("vip@example.org, other@example.org"));
        assert!(held(""));
    }

    const WORKSPACES: &str = "/api/focus/workspaces";
    const GATEKEEPER: &str = "/api/focus/gatekeeper";

    fn database_dir() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        dir
    }

    async fn open(dir: &tempfile::TempDir) -> (Router, SqlitePool) {
        let state = Arc::new(
            AppState::initialize(Some(dir.path().to_owned()))
                .await
                .unwrap(),
        );
        let pool = state.require_general_pool().await.unwrap();
        (routes().with_state(state), pool)
    }

    async fn request(app: &Router, path: &str, put: Option<&Value>, status: StatusCode) -> Value {
        let request = match put {
            Some(value) => Request::put(path)
                .header("content-type", "application/json")
                .body(Body::from(value.to_string())),
            None => Request::get(path).body(Body::empty()),
        };
        let response = app.clone().oneshot(request.unwrap()).await.unwrap();
        assert_eq!(response.status(), status);
        let bytes = to_bytes(response.into_body(), 8192).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    async fn table_count(pool: &SqlitePool) -> i64 {
        sqlx::query_scalar(
            "SELECT count(*) FROM sqlite_master WHERE type = 'table'
             AND name IN ('focus_workspaces', 'vacation_gatekeeper')",
        )
        .fetch_one(pool)
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn first_reads_create_only_the_requested_table_and_return_safe_defaults() {
        let dir = database_dir();
        let (app, pool) = open(&dir).await;
        assert_eq!(table_count(&pool).await, 0);
        let defaults = request(&app, WORKSPACES, None, StatusCode::OK).await;
        assert_eq!(defaults["active_workspace"], "all");
        assert_eq!(table_count(&pool).await, 1);
        let disabled = request(&app, GATEKEEPER, None, StatusCode::OK).await;
        assert_eq!(disabled["gatekeeper"]["enabled"], false);
        assert_eq!(table_count(&pool).await, 2);
        pool.close().await;
    }

    #[tokio::test]
    async fn both_settings_survive_reopening_and_can_be_replaced() {
        let dir = database_dir();
        let (app, pool) = open(&dir).await;
        let workspaces = json!({
            "active_workspace": "auto",
            "schedule": {
                "work_account_ids": [7, 8], "personal_account_ids": [9],
                "weekdays": [1, 3, 5], "start_hour": 8, "end_hour": 16
            }
        });
        let vacation = json!({
            "gatekeeper": {"enabled": true, "start_unix": 100, "end_unix": 200},
            "vip_list": ["vip@example.org"]
        });
        for (path, value) in [(WORKSPACES, &workspaces), (GATEKEEPER, &vacation)] {
            assert_eq!(
                request(&app, path, Some(value), StatusCode::OK).await,
                *value
            );
        }
        pool.close().await;
        let (app, pool) = open(&dir).await;
        assert_eq!(
            request(&app, WORKSPACES, None, StatusCode::OK).await,
            workspaces
        );
        assert_eq!(
            request(&app, GATEKEEPER, None, StatusCode::OK).await,
            vacation
        );

        for (path, value) in [
            (WORKSPACES, json!(WorkspaceSettings::default())),
            (GATEKEEPER, json!(GatekeeperSettings::default())),
        ] {
            request(&app, path, Some(&value), StatusCode::OK).await;
            assert_eq!(request(&app, path, None, StatusCode::OK).await, value);
        }
        pool.close().await;
    }

    #[tokio::test]
    async fn rejected_updates_leave_previous_settings_intact() {
        let dir = database_dir();
        let (app, pool) = open(&dir).await;
        let workspaces = json!({"active_workspace": "work", "schedule": schedule()});
        let vacation = json!({
            "gatekeeper": {"enabled": true, "start_unix": 100, "end_unix": 200},
            "vip_list": ["vip@example.org"]
        });
        request(&app, WORKSPACES, Some(&workspaces), StatusCode::OK).await;
        request(&app, GATEKEEPER, Some(&vacation), StatusCode::OK).await;
        let mut invalid = workspaces.clone();
        invalid["schedule"]["personal_account_ids"] = json!([1]);
        request(&app, WORKSPACES, Some(&invalid), StatusCode::BAD_REQUEST).await;
        invalid["schedule"]["personal_account_ids"] = json!([]);
        invalid["schedule"]["end_hour"] = json!(25);
        request(&app, WORKSPACES, Some(&invalid), StatusCode::BAD_REQUEST).await;
        let mut invalid = vacation.clone();
        invalid["gatekeeper"]["end_unix"] = json!(100);
        request(&app, GATEKEEPER, Some(&invalid), StatusCode::BAD_REQUEST).await;
        invalid["gatekeeper"]["end_unix"] = json!(200);
        invalid["vip_list"] = json!([""]);
        request(&app, GATEKEEPER, Some(&invalid), StatusCode::BAD_REQUEST).await;
        assert_eq!(
            request(&app, WORKSPACES, None, StatusCode::OK).await,
            workspaces
        );
        assert_eq!(
            request(&app, GATEKEEPER, None, StatusCode::OK).await,
            vacation
        );

        pool.close().await;
    }
}
