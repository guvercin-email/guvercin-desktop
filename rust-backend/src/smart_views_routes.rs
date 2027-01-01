//! Pinned mail queries in each account's SQLite database.

use std::sync::Arc;

use axum::{
    extract::{Path, State},
    routing::{get, patch},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::SqlitePool;

use crate::{db, error::AppError, mail_routes::MailAppState};

const MAX_NAME_CHARS: usize = 80;
const MAX_QUERY_CHARS: usize = 1024;

pub fn routes() -> Router<Arc<MailAppState>> {
    Router::new()
        .route("/api/smart-views/{account_id}", get(list).post(create))
        .route(
            "/api/smart-views/{account_id}/{view_id}",
            patch(update).delete(remove),
        )
}

#[derive(Debug, PartialEq, Serialize, sqlx::FromRow)]
struct SmartView {
    id: i64,
    name: String,
    query: String,
    pinned: bool,
    sort_order: i64,
    updated_at: String,
}

#[derive(Deserialize)]
struct CreateSmartView {
    name: String,
    query: String,
    #[serde(default)]
    pinned: bool,
    sort_order: Option<i64>,
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct UpdateSmartView {
    name: Option<String>,
    pinned: Option<bool>,
    sort_order: Option<i64>,
}

async fn ensure_table(pool: &SqlitePool) -> Result<(), AppError> {
    // SQLite's length() stops at the first NUL, so exclude it explicitly.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS smart_views (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80 AND instr(name, char(0)) = 0),
            query TEXT NOT NULL CHECK (length(query) BETWEEN 1 AND 1024 AND instr(query, char(0)) = 0),
            pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
            sort_order INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        )",
    )
    .execute(pool)
    .await?;
    Ok(())
}

fn validate_text<'a>(field: &str, value: &'a str, limit: usize) -> Result<&'a str, AppError> {
    let trimmed = value.trim();
    if trimmed.is_empty() || value.contains('\0') || value.chars().count() > limit {
        return Err(AppError::BadRequest(format!(
            "{field} must be between 1 and {limit} characters and contain no NULs."
        )));
    }
    Ok(trimmed)
}

async fn fetch_all(pool: &SqlitePool) -> Result<Vec<SmartView>, AppError> {
    ensure_table(pool).await?;
    Ok(sqlx::query_as(
        "SELECT id, name, query, pinned, sort_order, updated_at
         FROM smart_views ORDER BY pinned DESC, sort_order, id",
    )
    .fetch_all(pool)
    .await?)
}

async fn insert(pool: &SqlitePool, payload: CreateSmartView) -> Result<SmartView, AppError> {
    let name = validate_text("Name", &payload.name, MAX_NAME_CHARS)?;
    let query = validate_text("Query", &payload.query, MAX_QUERY_CHARS)?;
    ensure_table(pool).await?;
    Ok(sqlx::query_as(
        "INSERT INTO smart_views (name, query, pinned, sort_order)
         VALUES (?, ?, ?, COALESCE(?, (
             SELECT CAST(COALESCE(MAX(sort_order), 0) + 1 AS INTEGER) FROM smart_views
         )))
         RETURNING id, name, query, pinned, sort_order, updated_at",
    )
    .bind(name)
    .bind(query)
    .bind(payload.pinned)
    .bind(payload.sort_order)
    .fetch_one(pool)
    .await?)
}

async fn update_by_id(
    pool: &SqlitePool,
    id: i64,
    payload: UpdateSmartView,
) -> Result<SmartView, AppError> {
    let name = payload
        .name
        .as_deref()
        .map(|name| validate_text("Name", name, MAX_NAME_CHARS))
        .transpose()?;
    if name.is_none() && payload.pinned.is_none() && payload.sort_order.is_none() {
        return Err(AppError::BadRequest(
            "No smart view changes provided.".into(),
        ));
    }
    ensure_table(pool).await?;
    sqlx::query_as(
        "UPDATE smart_views
         SET name = COALESCE(?, name), pinned = COALESCE(?, pinned),
             sort_order = COALESCE(?, sort_order),
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?
         RETURNING id, name, query, pinned, sort_order, updated_at",
    )
    .bind(name)
    .bind(payload.pinned)
    .bind(payload.sort_order)
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| AppError::NotFound("Smart view not found.".into()))
}

async fn delete_by_id(pool: &SqlitePool, id: i64) -> Result<(), AppError> {
    ensure_table(pool).await?;
    let result = sqlx::query("DELETE FROM smart_views WHERE id = ?")
        .bind(id)
        .execute(pool)
        .await?;
    if result.rows_affected() == 0 {
        return Err(AppError::NotFound("Smart view not found.".into()));
    }
    Ok(())
}

async fn list(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<Vec<SmartView>>, AppError> {
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    Ok(Json(fetch_all(&pool).await?))
}

async fn create(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(payload): Json<CreateSmartView>,
) -> Result<Json<SmartView>, AppError> {
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    Ok(Json(insert(&pool, payload).await?))
}

async fn update(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, view_id)): Path<(i64, i64)>,
    Json(payload): Json<UpdateSmartView>,
) -> Result<Json<SmartView>, AppError> {
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    Ok(Json(update_by_id(&pool, view_id, payload).await?))
}

async fn remove(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, view_id)): Path<(i64, i64)>,
) -> Result<Json<Value>, AppError> {
    let pool = db::get_user_db_pool(&state._db, account_id).await?;
    delete_by_id(&pool, view_id).await?;
    Ok(Json(json!({ "status": "ok" })))
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn pool() -> SqlitePool {
        sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap()
    }

    fn payload(name: &str, query: &str) -> CreateSmartView {
        serde_json::from_value(json!({ "name": name, "query": query })).unwrap()
    }

    async fn ids(pool: &SqlitePool) -> Vec<i64> {
        fetch_all(pool)
            .await
            .unwrap()
            .into_iter()
            .map(|view| view.id)
            .collect()
    }

    #[tokio::test]
    async fn creates_lists_renames_and_deletes_per_account() {
        let first = pool().await;
        let second = pool().await;
        assert!(fetch_all(&first).await.unwrap().is_empty());
        let view = insert(&first, payload("  Unread  ", " is:unread "))
            .await
            .unwrap();
        assert_eq!(view.name, "Unread");
        assert_eq!(view.query, "is:unread");
        assert!(!view.pinned);
        assert!(!view.updated_at.is_empty());
        assert!(fetch_all(&second).await.unwrap().is_empty());

        // Use a known old timestamp so this assertion doesn't depend on clock resolution.
        sqlx::query("UPDATE smart_views SET updated_at = '2000-01-01T00:00:00.000Z'")
            .execute(&first)
            .await
            .unwrap();
        let rename = UpdateSmartView {
            name: Some("  New mail ".into()),
            ..Default::default()
        };
        let renamed = update_by_id(&first, view.id, rename).await.unwrap();
        assert_eq!(renamed.name, "New mail");
        assert_eq!(renamed.query, view.query);
        assert_eq!(renamed.sort_order, view.sort_order);
        assert_ne!(renamed.updated_at, "2000-01-01T00:00:00.000Z");
        assert_eq!(fetch_all(&first).await.unwrap(), [renamed]);

        delete_by_id(&first, view.id).await.unwrap();
        assert!(fetch_all(&first).await.unwrap().is_empty());
        assert!(matches!(
            delete_by_id(&first, view.id).await,
            Err(AppError::NotFound(_))
        ));
    }

    #[tokio::test]
    async fn missing_views_on_a_fresh_database_return_not_found() {
        let pin = UpdateSmartView {
            pinned: Some(true),
            ..Default::default()
        };
        assert!(matches!(
            update_by_id(&pool().await, 1, pin).await,
            Err(AppError::NotFound(_))
        ));
        assert!(matches!(
            delete_by_id(&pool().await, 1).await,
            Err(AppError::NotFound(_))
        ));
    }

    #[tokio::test]
    async fn sorts_pinned_first_then_by_order_and_id() {
        let pool = pool().await;
        let a = insert(&pool, payload("A", "from:alice")).await.unwrap();
        let b = insert(&pool, payload("B", "from:bob")).await.unwrap();
        let c = insert(
            &pool,
            CreateSmartView {
                pinned: true,
                sort_order: Some(10),
                ..payload("C", "from:carol")
            },
        )
        .await
        .unwrap();
        assert!(a.sort_order < b.sort_order);
        assert_eq!(ids(&pool).await, [c.id, a.id, b.id]);

        let pin = serde_json::from_value(json!({ "pinned": true, "sort_order": 10 })).unwrap();
        let pinned = update_by_id(&pool, b.id, pin).await.unwrap();
        assert!(pinned.pinned);
        assert_eq!(pinned.sort_order, 10);
        assert_eq!(pinned.name, b.name);
        assert_eq!(ids(&pool).await, [b.id, c.id, a.id]);

        let reorder = serde_json::from_value(json!({ "sort_order": 0 })).unwrap();
        let moved = update_by_id(&pool, c.id, reorder).await.unwrap();
        assert!(moved.pinned);
        assert_eq!(ids(&pool).await, [c.id, b.id, a.id]);

        let unpin = serde_json::from_value(json!({ "pinned": false })).unwrap();
        let unpinned = update_by_id(&pool, c.id, unpin).await.unwrap();
        assert!(!unpinned.pinned);
        assert_eq!(unpinned.sort_order, 0);
        assert_eq!(ids(&pool).await, [b.id, c.id, a.id]);
    }

    #[tokio::test]
    async fn accepts_exact_unicode_limits_and_rejects_invalid_text() {
        let pool = pool().await;
        let name = "🐦".repeat(80);
        let query = "ş".repeat(1024);
        let view = insert(&pool, payload(&name, &query)).await.unwrap();
        assert_eq!(view.name, name);
        assert_eq!(view.query, query);

        for invalid in [
            payload("", "mail"),
            payload(" \t", "mail"),
            payload("Work", "  \n"),
            payload("a\0b", "mail"),
            payload("Work", "a\0b"),
            payload(&"🐦".repeat(81), "mail"),
            payload("Work", &"ş".repeat(1025)),
        ] {
            assert!(matches!(
                insert(&pool, invalid).await,
                Err(AppError::BadRequest(_))
            ));
        }
        assert_eq!(fetch_all(&pool).await.unwrap(), [view]);
    }

    #[tokio::test]
    async fn invalid_patches_leave_all_fields_unchanged() {
        let pool = pool().await;
        let view = insert(&pool, payload("Work", "from:alice")).await.unwrap();
        for patch in [
            json!({}),
            json!({ "name": "  ", "pinned": true }),
            json!({ "name": "x".repeat(81), "sort_order": 99 }),
        ] {
            let changes = serde_json::from_value(patch).unwrap();
            assert!(matches!(
                update_by_id(&pool, view.id, changes).await,
                Err(AppError::BadRequest(_))
            ));
        }
        assert!(serde_json::from_value::<UpdateSmartView>(json!({ "query": "other" })).is_err());
        assert_eq!(fetch_all(&pool).await.unwrap(), [view]);
    }

    #[tokio::test]
    async fn sqlite_enforces_bounds_even_for_direct_writes() {
        let pool = pool().await;
        ensure_table(&pool).await.unwrap();
        for (name, query) in [
            ("x".repeat(81), "mail".into()),
            ("Work".into(), "x".repeat(1025)),
            ("Work".into(), format!("a\0{}", "x".repeat(1025))),
        ] {
            let error = sqlx::query("INSERT INTO smart_views (name, query) VALUES (?, ?)")
                .bind(name)
                .bind(query)
                .execute(&pool)
                .await
                .unwrap_err();
            assert!(error.as_database_error().unwrap().is_check_violation());
        }
    }
}
