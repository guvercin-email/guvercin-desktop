//! Read-only travel readiness for an account's existing local cache.

use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    routing::get,
    Json, Router,
};
use chrono::Local;
use serde::{Deserialize, Serialize};
use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions, Connection, SqliteConnection};

use crate::{error::AppError, mail_routes::MailAppState};

const DAY_MS: i64 = 86_400_000;

#[derive(Deserialize)]
struct TravelQuery {
    days: Option<i64>,
}

#[derive(Debug, Default, Serialize, PartialEq, Eq)]
pub struct TravelReadinessReport {
    pub days: i64,
    pub total_messages: i64,
    pub full_raw_count: i64,
    pub missing_raw_count: i64,
    pub upcoming_events: i64,
    pub total_bytes: i64,
    pub ready: bool,
}

pub fn routes() -> Router<Arc<MailAppState>> {
    Router::new().route(
        "/api/offline/{account_id}/travel-readiness",
        get(travel_readiness),
    )
}

async fn travel_readiness(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Query(query): Query<TravelQuery>,
) -> Result<Json<TravelReadinessReport>, AppError> {
    let days = query.days.unwrap_or(30).clamp(1, 90);
    // Opening the normal account pool can create the cache, migrate it and
    // start a preview backfill. Only inspect an already unlocked profile.
    let db = &state._db;
    let inner = db.ready_or_none().await.ok_or_else(|| {
        AppError::KeyringUnavailable("Unlock the profile to check travel readiness".into())
    })?;
    let exists: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM accounts WHERE account_id = ?)")
            .bind(account_id)
            .fetch_one(&inner.general_pool)
            .await?;
    if !exists {
        return Err(AppError::NotFound(crate::i18n::tr("Account not found")));
    }

    let path = db.databases_dir.join(format!("{account_id}.db"));
    if !tokio::fs::try_exists(&path)
        .await
        .map_err(sqlx::Error::Io)?
    {
        return Ok(Json(TravelReadinessReport {
            days,
            ..Default::default()
        }));
    }
    let mut options = SqliteConnectOptions::new()
        .filename(path)
        .read_only(true)
        .create_if_missing(false)
        .disable_statement_logging();
    if let Some(crypto) = &inner.crypto {
        let key = crypto
            .sqlcipher_key_hex()
            .map_err(|e| AppError::KeyringUnavailable(e.to_string()))?;
        options = options.pragma("key", format!("\"x'{key}'\""));
    }
    let mut conn = SqliteConnection::connect_with(&options).await?;
    let now = Local::now();
    // Calendar start_ms stores local wall time interpreted as UTC.
    let local_ms = now.naive_local().and_utc().timestamp_millis();
    Ok(Json(
        audit(&mut conn, days, now.timestamp_millis(), local_ms).await?,
    ))
}

#[derive(Debug, sqlx::FromRow)]
struct MailCounts {
    full_raw: i64,
    body_only: i64,
    headers_only: i64,
    total_bytes: i64,
}

async fn count_mail(
    conn: &mut SqliteConnection,
    cutoff_ms: i64,
    now_ms: i64,
) -> sqlx::Result<MailCounts> {
    // Measure cached payloads as bytes, including both decoded bodies when
    // present. The server's size_bytes can describe mail never downloaded.
    sqlx::query_as(
        "WITH sizes AS (
             SELECT COALESCE(length(raw_rfc822), 0) AS raw_bytes,
                    COALESCE(length(CAST(plain_body AS BLOB)), 0)
                  + COALESCE(length(CAST(html_body AS BLOB)), 0) AS body_bytes
             FROM local_mail_cache WHERE date_ms BETWEEN ? AND ?
         )
         SELECT COUNT(*) FILTER (WHERE raw_bytes > 0) AS full_raw,
                COUNT(*) FILTER (WHERE raw_bytes = 0 AND body_bytes > 0) AS body_only,
                COUNT(*) FILTER (WHERE raw_bytes = 0 AND body_bytes = 0) AS headers_only,
                COALESCE(SUM(raw_bytes + body_bytes), 0) AS total_bytes
         FROM sizes",
    )
    .bind(cutoff_ms)
    .bind(now_ms)
    .fetch_one(conn)
    .await
}

async fn audit(
    conn: &mut SqliteConnection,
    days: i64,
    now_ms: i64,
    local_ms: i64,
) -> sqlx::Result<TravelReadinessReport> {
    let mut snapshot = conn.begin().await?;
    let mail = count_mail(&mut snapshot, now_ms - days * DAY_MS, now_ms).await?;
    let has_events: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'events')",
    )
    .fetch_one(&mut *snapshot)
    .await?;
    let upcoming_events = if has_events {
        sqlx::query_scalar("SELECT COUNT(*) FROM events WHERE start_ms >= ? AND start_ms < ?")
            .bind(local_ms)
            .bind(local_ms + 14 * DAY_MS)
            .fetch_one(&mut *snapshot)
            .await?
    } else {
        0
    };
    snapshot.commit().await?;

    let missing_raw_count = mail.body_only + mail.headers_only;
    Ok(TravelReadinessReport {
        days,
        total_messages: mail.full_raw + missing_raw_count,
        full_raw_count: mail.full_raw,
        missing_raw_count,
        upcoming_events,
        total_bytes: mail.total_bytes,
        ready: mail.full_raw > 0 && missing_raw_count == 0,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::{to_bytes, Body},
        http::{Request, StatusCode},
    };
    use tower::ServiceExt;

    const NOW: i64 = 1_800_000_000_000;
    const LOCAL: i64 = NOW + 3 * 3_600_000;
    const MAIL_SCHEMA: &str = "CREATE TABLE local_mail_cache (
        date_ms INTEGER, raw_rfc822 BLOB, plain_body TEXT, html_body TEXT
    )";

    async fn cache() -> SqliteConnection {
        let mut conn = SqliteConnection::connect("sqlite::memory:").await.unwrap();
        sqlx::query(MAIL_SCHEMA).execute(&mut conn).await.unwrap();
        conn
    }

    #[tokio::test]
    async fn empty_cache_without_calendar_is_not_ready() {
        let mut conn = cache().await;
        assert_eq!(
            audit(&mut conn, 30, NOW, LOCAL).await.unwrap(),
            TravelReadinessReport {
                days: 30,
                ..Default::default()
            }
        );
    }

    #[tokio::test]
    async fn includes_exact_thirty_day_cutoff_and_now_but_no_future_mail() {
        let mut conn = cache().await;
        let cutoff = NOW - 30 * DAY_MS;
        sqlx::query(
            "INSERT INTO local_mail_cache (date_ms, raw_rfc822) VALUES
             (?, NULL), (?, X'0001'), (?, X'42'), (?, NULL)",
        )
        .bind(cutoff - 1)
        .bind(cutoff)
        .bind(NOW)
        .bind(NOW + 1)
        .execute(&mut conn)
        .await
        .unwrap();

        let report = audit(&mut conn, 30, NOW, LOCAL).await.unwrap();
        assert_eq!(report.total_messages, 2);
        assert_eq!(report.full_raw_count, 2);
        assert_eq!(report.missing_raw_count, 0);
        assert_eq!(report.total_bytes, 3);
        assert!(report.ready);
        assert_eq!(
            audit(&mut conn, 29, NOW, LOCAL)
                .await
                .unwrap()
                .total_messages,
            1
        );
    }

    #[tokio::test]
    async fn decoded_bodies_cannot_substitute_for_missing_or_empty_raw() {
        let mut conn = cache().await;
        sqlx::query(
            "INSERT INTO local_mail_cache (date_ms, raw_rfc822, plain_body, html_body) VALUES
             (?1, X'41', 'a', 'b'), (?1, NULL, 'café', NULL), (?1, X'', NULL, '<p>')",
        )
        .bind(NOW)
        .execute(&mut conn)
        .await
        .unwrap();
        let report = audit(&mut conn, 30, NOW, LOCAL).await.unwrap();
        assert_eq!(report.total_messages, 3);
        assert_eq!(report.full_raw_count, 1);
        assert_eq!(report.missing_raw_count, 2);
        assert_eq!(report.total_bytes, 11);
        assert!(!report.ready);

        sqlx::query(
            "INSERT INTO local_mail_cache (date_ms, raw_rfc822, plain_body) VALUES
             (?1, NULL, NULL), (?1, X'', '')",
        )
        .bind(NOW)
        .execute(&mut conn)
        .await
        .unwrap();
        let mail = count_mail(&mut conn, NOW - 30 * DAY_MS, NOW).await.unwrap();
        assert_eq!(mail.body_only, 2);
        assert_eq!(mail.headers_only, 2);
        let report = audit(&mut conn, 30, NOW, LOCAL).await.unwrap();
        assert_eq!(report.missing_raw_count, 4);
        assert_eq!(report.total_messages, 5);
        assert!(!report.ready);
    }

    #[tokio::test]
    async fn events_use_a_half_open_fourteen_day_local_window() {
        let mut conn = cache().await;
        sqlx::query("CREATE TABLE events (start_ms INTEGER)")
            .execute(&mut conn)
            .await
            .unwrap();
        let end = LOCAL + 14 * DAY_MS;
        sqlx::query("INSERT INTO events (start_ms) VALUES (?), (?), (?), (?), (?)")
            .bind(LOCAL - 1)
            .bind(LOCAL)
            .bind(end - 2)
            .bind(end - 1)
            .bind(end)
            .execute(&mut conn)
            .await
            .unwrap();
        let report = audit(&mut conn, 1, NOW, LOCAL).await.unwrap();
        assert_eq!(report.upcoming_events, 3);
        assert!(!report.ready);
    }

    #[tokio::test]
    async fn route_clamps_days_without_creating_or_migrating_account_databases() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(
            root.path().join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let db = crate::db::AppState::initialize(Some(root.path().to_owned()))
            .await
            .unwrap();
        let general = db.require_general_pool().await.unwrap();
        sqlx::query("INSERT INTO accounts (account_id) VALUES (1), (2)")
            .execute(&general)
            .await
            .unwrap();
        let path = root.path().join("1.db");
        let options = SqliteConnectOptions::new()
            .filename(&path)
            .create_if_missing(true);
        let mut conn = SqliteConnection::connect_with(&options).await.unwrap();
        sqlx::query(MAIL_SCHEMA).execute(&mut conn).await.unwrap();
        sqlx::query("INSERT INTO local_mail_cache (date_ms, raw_rfc822) VALUES (?, X'01')")
            .bind(Local::now().timestamp_millis() - 2 * DAY_MS)
            .execute(&mut conn)
            .await
            .unwrap();
        conn.close().await.unwrap();
        let original = std::fs::read(&path).unwrap();
        let router = routes().with_state(Arc::new(MailAppState {
            _db: Arc::new(db),
            imap: Arc::new(crate::imap_session::ImapState::new()),
            sync_locks: Default::default(),
        }));
        for (id, query, days, ready) in [
            (1, "", 30, true),
            (1, "?days=-1", 1, false),
            (1, "?days=999", 90, true),
            (2, "", 30, false),
        ] {
            let request = Request::get(format!("/api/offline/{id}/travel-readiness{query}"))
                .body(Body::empty())
                .unwrap();
            let response = router.clone().oneshot(request).await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let body = to_bytes(response.into_body(), 4096).await.unwrap();
            let report: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(report["days"], days);
            assert_eq!(report["ready"], ready);
        }
        assert_eq!(std::fs::read(path).unwrap(), original);
        assert!(!root.path().join("2.db").exists());
        general.close().await;
    }
}
