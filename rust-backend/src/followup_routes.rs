//! Follow-up reminders and muted threads, stored per account in the user database.

use std::sync::Arc;

use axum::{
    extract::{Json, Path, Query, State},
    http::StatusCode,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};

use crate::{
    db::{self, AppState},
    error::AppError,
};

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(rename_all = "lowercase")]
pub enum Status {
    Pending,
    Completed,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct FollowUp {
    id: i64,
    message_id: String,
    subject: String,
    recipient: String,
    due_at_ms: i64,
    status: Status,
    created_at: String,
}

#[derive(Serialize)]
pub struct FollowUpList {
    follow_ups: Vec<FollowUp>,
}

/// With an `id` this changes a reminder's status; without one it creates a
/// reminder, or reschedules the one already set on that message.
#[derive(Deserialize)]
#[serde(untagged)]
pub enum SaveFollowUp {
    SetStatus {
        id: i64,
        status: Status,
    },
    Create {
        message_id: String,
        #[serde(default)]
        subject: String,
        #[serde(default)]
        recipient: String,
        due_at_ms: i64,
    },
}

#[derive(Deserialize)]
pub struct FollowUpId {
    id: i64,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct MutedThread {
    thread_key: String,
    muted_at_ms: i64,
}

#[derive(Serialize)]
pub struct MutedThreadList {
    muted_threads: Vec<MutedThread>,
}

#[derive(Deserialize)]
pub struct ThreadKey {
    thread_key: String,
}

const COLUMNS: &str = "id, message_id, subject, recipient, due_at_ms, status, created_at";

pub async fn list_follow_ups(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<FollowUpList>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    let follow_ups = sqlx::query_as::<_, FollowUp>(&format!(
        "SELECT {COLUMNS} FROM follow_ups ORDER BY due_at_ms, id"
    ))
    .fetch_all(&pool)
    .await?;
    Ok(Json(FollowUpList { follow_ups }))
}

pub async fn save_follow_up(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Json(body): Json<SaveFollowUp>,
) -> Result<Json<FollowUp>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    let follow_up = match body {
        SaveFollowUp::SetStatus { id, status } => sqlx::query_as::<_, FollowUp>(&format!(
            "UPDATE follow_ups SET status = ? WHERE id = ? RETURNING {COLUMNS}"
        ))
        .bind(status)
        .bind(id)
        .fetch_optional(&pool)
        .await?
        .ok_or_else(|| AppError::BadRequest("Follow-up not found.".into()))?,
        SaveFollowUp::Create {
            message_id,
            subject,
            recipient,
            due_at_ms,
        } => {
            let message_id = message_id.trim();
            if message_id.is_empty() {
                return Err(AppError::BadRequest("A follow-up needs a message.".into()));
            }
            sqlx::query_as::<_, FollowUp>(&format!(
                "INSERT INTO follow_ups (message_id, subject, recipient, due_at_ms)
                 VALUES (?, ?, ?, ?)
                 ON CONFLICT(message_id) DO UPDATE SET subject = excluded.subject,
                     recipient = excluded.recipient, due_at_ms = excluded.due_at_ms,
                     status = 'pending'
                 RETURNING {COLUMNS}"
            ))
            .bind(message_id)
            .bind(subject)
            .bind(recipient)
            .bind(due_at_ms)
            .fetch_one(&pool)
            .await?
        }
    };
    Ok(Json(follow_up))
}

pub async fn delete_follow_up(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Query(query): Query<FollowUpId>,
) -> Result<StatusCode, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    sqlx::query("DELETE FROM follow_ups WHERE id = ?")
        .bind(query.id)
        .execute(&pool)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn list_muted_threads(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<MutedThreadList>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    let muted_threads = sqlx::query_as::<_, MutedThread>(
        "SELECT thread_key, muted_at_ms FROM muted_threads ORDER BY muted_at_ms DESC, thread_key",
    )
    .fetch_all(&pool)
    .await?;
    Ok(Json(MutedThreadList { muted_threads }))
}

pub async fn mute_thread(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Json(body): Json<ThreadKey>,
) -> Result<StatusCode, AppError> {
    if body.thread_key.trim().is_empty() {
        return Err(AppError::BadRequest("A thread key is required.".into()));
    }
    let pool = db::get_user_db_pool(&state, account_id).await?;
    // Muting again keeps the original time.
    sqlx::query(
        "INSERT INTO muted_threads (thread_key, muted_at_ms) VALUES (?, ?)
         ON CONFLICT(thread_key) DO NOTHING",
    )
    .bind(&body.thread_key)
    .bind(Utc::now().timestamp_millis())
    .execute(&pool)
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn unmute_thread(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Query(query): Query<ThreadKey>,
) -> Result<StatusCode, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    sqlx::query("DELETE FROM muted_threads WHERE thread_key = ?")
        .bind(&query.thread_key)
        .execute(&pool)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    async fn state(name: &str) -> (Arc<AppState>, std::path::PathBuf) {
        let directory = std::env::temp_dir().join(format!("guv-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        // Plaintext mode keeps the test away from the OS keychain.
        std::fs::write(
            directory.join("security_settings.json"),
            r#"{"encryption_enabled":false}"#,
        )
        .unwrap();
        let state = AppState::initialize(Some(directory.clone())).await.unwrap();
        (Arc::new(state), directory)
    }

    async fn save(
        state: &Arc<AppState>,
        body: serde_json::Value,
    ) -> Result<Json<FollowUp>, AppError> {
        let body = serde_json::from_value(body).unwrap();
        save_follow_up(State(state.clone()), Path(1), Json(body)).await
    }

    async fn follow_ups(state: &Arc<AppState>) -> Vec<FollowUp> {
        let list = list_follow_ups(State(state.clone()), Path(1)).await;
        list.unwrap().0.follow_ups
    }

    #[tokio::test]
    async fn follow_ups_are_created_listed_completed_and_deleted() {
        let (state, directory) = state("follow-ups").await;
        let later = json!({ "message_id": "<b@x>", "due_at_ms": 2000 });
        let sooner = json!({ "message_id": "<a@x>", "subject": "Hi",
            "recipient": "a@x.test", "due_at_ms": 1000 });
        let _ = save(&state, later).await.unwrap();
        let id = save(&state, sooner.clone()).await.unwrap().id;

        let list = follow_ups(&state).await;
        assert_eq!(list.len(), 2);
        assert_eq!((list[0].id, list[0].status), (id, Status::Pending));
        assert_eq!(list[0].recipient, "a@x.test");

        let done = save(&state, json!({ "id": id, "status": "completed" })).await;
        assert_eq!(done.unwrap().status, Status::Completed);
        // Setting a reminder again on the same message reopens it.
        let again = save(&state, sooner).await.unwrap();
        assert_eq!((again.id, again.status), (id, Status::Pending));

        delete_follow_up(State(state.clone()), Path(1), Query(FollowUpId { id }))
            .await
            .unwrap();
        assert_eq!(follow_ups(&state).await.len(), 1);
        assert!(save(&state, json!({ "id": id, "status": "completed" }))
            .await
            .is_err());
        assert!(save(&state, json!({ "message_id": " ", "due_at_ms": 1 }))
            .await
            .is_err());
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn threads_are_muted_and_unmuted() {
        let (state, directory) = state("muted").await;
        let key = |value: &str| ThreadKey {
            thread_key: value.into(),
        };
        let list = || async {
            let list = list_muted_threads(State(state.clone()), Path(1)).await;
            list.unwrap().0.muted_threads
        };
        for _ in 0..2 {
            mute_thread(State(state.clone()), Path(1), Json(key("<root@x>")))
                .await
                .unwrap();
        }
        assert_eq!(list().await.len(), 1);
        assert!(mute_thread(State(state.clone()), Path(1), Json(key(" ")))
            .await
            .is_err());
        unmute_thread(State(state.clone()), Path(1), Query(key("<root@x>")))
            .await
            .unwrap();
        assert!(list().await.is_empty());
        std::fs::remove_dir_all(directory).unwrap();
    }
}
