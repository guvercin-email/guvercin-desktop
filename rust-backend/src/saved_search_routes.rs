//! Named mail searches, stored per account.

use std::sync::Arc;

use axum::{
    extract::{Path, State},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::SqlitePool;

use crate::{db, error::AppError, mail_models::AdvancedSearchRequest, mail_routes::MailAppState};

const MAX_NAME_CHARS: usize = 100;
const MAX_QUERY_BYTES: usize = 16 * 1024;

#[derive(Debug, Serialize)]
pub struct SavedSearch {
    id: i64,
    name: String,
    /// An advanced-search request body, returned as it was saved.
    query: Value,
    created_at: String,
}

#[derive(Debug, Deserialize)]
pub struct CreateSavedSearch {
    name: String,
    query: Value,
}

type Row = (i64, String, String, String);

fn record((id, name, query_json, created_at): Row) -> Result<SavedSearch, AppError> {
    let query = serde_json::from_str(&query_json)
        .map_err(|_| AppError::BadRequest("Saved search is corrupted.".into()))?;
    Ok(SavedSearch {
        id,
        name,
        query,
        created_at,
    })
}

async fn fetch_all(pool: &SqlitePool) -> Result<Vec<SavedSearch>, AppError> {
    sqlx::query_as::<_, Row>(
        "SELECT id, name, query_json, CAST(created_at AS TEXT)
         FROM saved_searches ORDER BY name COLLATE NOCASE, id",
    )
    .fetch_all(pool)
    .await?
    .into_iter()
    .map(record)
    .collect()
}

async fn insert(pool: &SqlitePool, payload: CreateSavedSearch) -> Result<SavedSearch, AppError> {
    let name = payload.name.trim();
    if name.is_empty() || name.chars().count() > MAX_NAME_CHARS {
        return Err(AppError::BadRequest(
            "Name must be between 1 and 100 characters.".into(),
        ));
    }
    let query_json = payload.query.to_string();
    if !payload.query.is_object()
        || query_json.len() > MAX_QUERY_BYTES
        || serde_json::from_value::<AdvancedSearchRequest>(payload.query).is_err()
    {
        return Err(AppError::BadRequest("Invalid search query.".into()));
    }

    let row = sqlx::query_as::<_, Row>(
        "INSERT INTO saved_searches (name, query_json) VALUES (?, ?)
         ON CONFLICT(name) DO NOTHING
         RETURNING id, name, query_json, CAST(created_at AS TEXT)",
    )
    .bind(name)
    .bind(query_json)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| AppError::BadRequest("A saved search with this name exists.".into()))?;
    record(row)
}

async fn delete_by_id(pool: &SqlitePool, id: i64) -> Result<(), AppError> {
    let result = sqlx::query("DELETE FROM saved_searches WHERE id = ?")
        .bind(id)
        .execute(pool)
        .await?;
    if result.rows_affected() == 0 {
        return Err(AppError::BadRequest("Saved search not found.".into()));
    }
    Ok(())
}

pub async fn list(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<Vec<SavedSearch>>, AppError> {
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    Ok(Json(fetch_all(&pool).await?))
}

pub async fn create(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(payload): Json<CreateSavedSearch>,
) -> Result<Json<SavedSearch>, AppError> {
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    Ok(Json(insert(&pool, payload).await?))
}

pub async fn remove(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, search_id)): Path<(i64, i64)>,
) -> Result<Json<Value>, AppError> {
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    delete_by_id(&pool, search_id).await?;
    Ok(Json(json!({ "status": "ok" })))
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn pool() -> SqlitePool {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        db::init_user_db(&pool).await.unwrap();
        pool
    }

    fn payload(name: &str, query: Value) -> CreateSavedSearch {
        CreateSavedSearch {
            name: name.into(),
            query,
        }
    }

    #[tokio::test]
    async fn creates_lists_and_deletes_saved_searches() {
        let pool = pool().await;
        let query = json!({ "keywords": "is:unread from:alice", "hasAttachments": true });
        let second = insert(&pool, payload(" work ", query.clone()))
            .await
            .unwrap();
        insert(&pool, payload("Archive", json!({}))).await.unwrap();

        let saved = fetch_all(&pool).await.unwrap();
        let names: Vec<_> = saved.iter().map(|search| search.name.as_str()).collect();
        assert_eq!(names, ["Archive", "work"]);
        assert_eq!(saved[1].query, query);

        delete_by_id(&pool, second.id).await.unwrap();
        assert_eq!(fetch_all(&pool).await.unwrap().len(), 1);
        assert!(delete_by_id(&pool, second.id).await.is_err());
    }

    #[tokio::test]
    async fn rejects_invalid_or_duplicate_saved_searches() {
        let pool = pool().await;
        insert(&pool, payload("work", json!({}))).await.unwrap();
        for invalid in [
            payload("work", json!({})),
            payload("  ", json!({})),
            payload(&"x".repeat(101), json!({})),
            payload("text", json!("is:unread")),
            payload("type", json!({ "hasAttachments": "yes" })),
        ] {
            assert!(insert(&pool, invalid).await.is_err());
        }
        assert_eq!(fetch_all(&pool).await.unwrap().len(), 1);
    }
}
