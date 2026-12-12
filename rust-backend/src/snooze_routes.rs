//! Snoozed messages, stored per account in the (encrypted) user database.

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

#[derive(Debug, Serialize, Deserialize, sqlx::FromRow)]
pub struct Snooze {
    key: String,
    #[serde(default)]
    subject: String,
    /// Milliseconds since the Unix epoch.
    until: i64,
}

#[derive(Serialize)]
pub struct SnoozeList {
    snoozes: Vec<Snooze>,
}

#[derive(Deserialize)]
pub struct SaveSnoozes {
    entries: Vec<Snooze>,
    /// Keep what is already stored; used when importing older local data.
    #[serde(default)]
    if_absent: bool,
}

#[derive(Deserialize)]
pub struct SnoozeKey {
    key: String,
}

pub async fn list_snoozes(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<SnoozeList>, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    sqlx::query("DELETE FROM snoozes WHERE until_ms <= ?")
        .bind(Utc::now().timestamp_millis())
        .execute(&pool)
        .await?;
    let snoozes = sqlx::query_as::<_, Snooze>(
        "SELECT key, subject, until_ms AS until FROM snoozes ORDER BY until_ms, key",
    )
    .fetch_all(&pool)
    .await?;
    Ok(Json(SnoozeList { snoozes }))
}

pub async fn save_snoozes(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Json(body): Json<SaveSnoozes>,
) -> Result<StatusCode, AppError> {
    if body.entries.iter().any(|entry| entry.key.is_empty()) {
        return Err(AppError::BadRequest("A snooze needs a message key.".into()));
    }
    let pool = db::get_user_db_pool(&state, account_id).await?;
    let sql = if body.if_absent {
        "INSERT INTO snoozes (key, subject, until_ms) VALUES (?, ?, ?)
         ON CONFLICT(key) DO NOTHING"
    } else {
        "INSERT INTO snoozes (key, subject, until_ms) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET subject = excluded.subject, until_ms = excluded.until_ms"
    };
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    for entry in &body.entries {
        sqlx::query(sql)
            .bind(&entry.key)
            .bind(&entry.subject)
            .bind(entry.until)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn delete_snooze(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Query(query): Query<SnoozeKey>,
) -> Result<StatusCode, AppError> {
    let pool = db::get_user_db_pool(&state, account_id).await?;
    sqlx::query("DELETE FROM snoozes WHERE key = ?")
        .bind(&query.key)
        .execute(&pool)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn save(key: &str, subject: &str, until: i64, if_absent: bool) -> Json<SaveSnoozes> {
        Json(SaveSnoozes {
            entries: vec![Snooze {
                key: key.into(),
                subject: subject.into(),
                until,
            }],
            if_absent,
        })
    }

    #[tokio::test]
    async fn snoozes_round_trip_and_a_closed_account_stays_closed() {
        let directory = std::env::temp_dir().join(format!("guv-snooze-{}", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        // Plaintext mode keeps the test away from the OS keychain.
        std::fs::write(
            directory.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let state = Arc::new(AppState::initialize(Some(directory.clone())).await.unwrap());
        // Far enough ahead that a slow run cannot expire it mid-test.
        let later = Utc::now().timestamp_millis() + 86_400_000;

        for body in [
            save("a", "first", later, false),
            save("a", "imported", later, true),
            save("old", "expired", 1, false),
        ] {
            save_snoozes(State(state.clone()), Path(1), body)
                .await
                .unwrap();
        }
        let list = list_snoozes(State(state.clone()), Path(1)).await.unwrap();
        assert_eq!(list.snoozes.len(), 1);
        assert_eq!(list.snoozes[0].subject, "first");

        delete_snooze(
            State(state.clone()),
            Path(1),
            Query(SnoozeKey { key: "a".into() }),
        )
        .await
        .unwrap();
        let list = list_snoozes(State(state.clone()), Path(1)).await.unwrap();
        assert!(list.snoozes.is_empty());

        let pool = db::get_user_db_pool(&state, 1).await.unwrap();
        db::close_user_db_pool(&state, 1).await;
        assert!(pool.is_closed());
        assert!(db::get_user_db_pool(&state, 1).await.is_err());
        std::fs::remove_dir_all(directory).unwrap();
    }
}
