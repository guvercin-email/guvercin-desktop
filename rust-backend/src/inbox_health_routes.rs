//! Account-local inbox hygiene. Each eligible cache row counts once, including
//! mail without a usable sender or date when computing the overall score.

use std::sync::Arc;

use axum::{
    extract::{Path, State},
    routing::get,
    Json, Router,
};
use serde::Serialize;
use sqlx::SqlitePool;

use crate::{
    db, error::AppError, mail_routes::MailAppState, offline_search_helpers::fold_for_search,
};

pub fn routes() -> Router<Arc<MailAppState>> {
    Router::new().route("/api/offline/{account_id}/inbox-health", get(inbox_health))
}

async fn inbox_health(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<InboxHealth>, AppError> {
    let pool = db::get_existing_user_db_pool(&state._db, account_id).await?;
    Ok(Json(summarize(&pool).await?))
}

#[derive(Serialize)]
struct InboxHealth {
    noisy_senders: Vec<NoisySender>,
    arrival_histogram: [u32; 24],
    suggested_quiet_hours: Option<QuietHours>,
    hygiene_score: u8,
}

#[derive(Serialize, sqlx::FromRow)]
struct NoisySender {
    sender_address: String,
    total_count: i64,
    unread_count: i64,
    unread_ratio: f64,
    total_raw_bytes: i64,
}

/// Local clock hours, with an exclusive end that can wrap past midnight.
#[derive(Debug, PartialEq, Eq, Serialize)]
struct QuietHours {
    start_hour: usize,
    end_hour: usize,
}

fn suggest_quiet_hours(histogram: &[u32; 24]) -> Option<QuietHours> {
    if histogram.iter().all(|&count| count == 0) {
        return None;
    }

    // Match the 22:00–07:00 notification default in duration and break ties
    // by proximity to its start time.
    const HOURS: usize = 9;
    let start_hour = (0..24usize).min_by_key(|&start| {
        let arrivals: u64 = (start..start + HOURS)
            .map(|hour| u64::from(histogram[hour % 24]))
            .sum();
        let distance = start.abs_diff(22);
        (arrivals, distance.min(24 - distance))
    })?;
    Some(QuietHours {
        start_hour,
        end_hour: (start_hour + HOURS) % 24,
    })
}

// Match mailbox leaves such as [Gmail]/Spam and INBOX.Drafts. Use the same
// case folding as offline search for localized mailbox names.
fn excluded_folder(folder: &str) -> bool {
    let leaf = folder.rsplit(['/', '.']).next().unwrap_or_default().trim();
    matches!(
        fold_for_search(leaf).as_str(),
        "trash"
            | "bin"
            | "deleted"
            | "deleted items"
            | "deleted messages"
            | "çöp kutusu"
            | "spam"
            | "junk"
            | "junk email"
            | "junk e-mail"
            | "istenmeyen"
            | "istenmeyen e-posta"
            | "drafts"
            | "taslaklar"
    )
}

// Materialize only the address, flag and byte length so SQLite's GROUP BY
// sorter never needs to carry the raw message blobs.
const SENDERS: &str = "
    WITH mail AS MATERIALIZED (
        SELECT LOWER(TRIM(sender_address)) AS address,
               COALESCE(seen, 0) = 0 AS unread,
               COALESCE(LENGTH(raw_rfc822), 0) AS raw_bytes
        FROM local_mail_cache
        WHERE folder NOT IN (SELECT value FROM json_each(?))
          AND TRIM(sender_address) <> ''
    )
    SELECT address AS sender_address, COUNT(*) AS total_count,
           SUM(unread) AS unread_count, AVG(unread) AS unread_ratio,
           SUM(raw_bytes) AS total_raw_bytes
    FROM mail
    GROUP BY address
    ORDER BY unread_ratio DESC, total_count DESC, address
    LIMIT 20";

// date_ms = 0 marks an unparseable date. Keep the NULL group for scoring
// without inventing an arrival hour for these messages.
const ARRIVALS: &str = "
    SELECT CASE WHEN date_ms > 0 THEN
               CAST(strftime('%H', date_ms / 1000, 'unixepoch', 'localtime') AS INTEGER)
           END AS hour,
           COUNT(*), SUM(COALESCE(seen, 0) <> 0)
    FROM local_mail_cache
    WHERE folder NOT IN (SELECT value FROM json_each(?))
    GROUP BY hour";

async fn summarize(pool: &SqlitePool) -> Result<InboxHealth, sqlx::Error> {
    let mut snapshot = pool.begin().await?;
    let mut folders =
        sqlx::query_scalar::<_, String>("SELECT DISTINCT folder FROM local_mail_cache")
            .fetch_all(&mut *snapshot)
            .await?;
    folders.retain(|folder| excluded_folder(folder));
    let excluded =
        serde_json::to_string(&folders).map_err(|err| sqlx::Error::Encode(Box::new(err)))?;

    let noisy_senders = sqlx::query_as::<_, NoisySender>(SENDERS)
        .bind(&excluded)
        .fetch_all(&mut *snapshot)
        .await?;
    let arrivals = sqlx::query_as::<_, (Option<i64>, i64, i64)>(ARRIVALS)
        .bind(&excluded)
        .fetch_all(&mut *snapshot)
        .await?;
    snapshot.commit().await?;

    let mut arrival_histogram = [0; 24];
    let (mut total, mut read) = (0_i64, 0_i64);
    for (hour, count, read_count) in arrivals {
        total += count;
        read += read_count;
        if let Some(hour @ 0..=23) = hour {
            arrival_histogram[hour as usize] = u32::try_from(count).unwrap_or(u32::MAX);
        }
    }

    // Rounded percentage read across all eligible mail. An empty cache has
    // no unread backlog.
    let hygiene_score = if total == 0 {
        100
    } else {
        (100.0 * read as f64 / total as f64).round() as u8
    };
    Ok(InboxHealth {
        noisy_senders,
        arrival_histogram,
        suggested_quiet_hours: suggest_quiet_hours(&arrival_histogram),
        hygiene_score,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn pool() -> SqlitePool {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        db::init_user_db(&pool).await.unwrap();
        pool
    }

    #[tokio::test]
    async fn excludes_trash_spam_and_drafts_from_every_metric() {
        let pool = pool().await;
        for folder in [
            "Trash",
            "sPaM",
            "Drafts",
            "[Gmail]/Trash",
            "INBOX.Spam",
            "INBOX/DRAFTS",
            "Junk Email",
            "Çöp Kutusu",
            "İstenmeyen",
            "Taslaklar",
        ] {
            sqlx::query(
                "INSERT INTO local_mail_cache (uid, folder, sender_address, seen, date_ms)
                 VALUES ('1', ?, 'ignored@example.org', 0, 1700000000000)",
            )
            .bind(folder)
            .execute(&pool)
            .await
            .unwrap();
        }
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, folder, sender_address, seen, date_ms)
             VALUES ('1', 'INBOX', 'keep@example.org', 1, 1700000000000)",
        )
        .execute(&pool)
        .await
        .unwrap();

        let health = summarize(&pool).await.unwrap();
        assert_eq!(health.noisy_senders.len(), 1);
        assert_eq!(health.noisy_senders[0].sender_address, "keep@example.org");
        assert_eq!(health.arrival_histogram.iter().sum::<u32>(), 1);
        assert_eq!(health.hygiene_score, 100);
    }

    #[tokio::test]
    async fn ranks_by_unread_fraction_then_volume_and_sums_only_cached_raw_bytes() {
        let pool = pool().await;
        sqlx::query(
            "INSERT INTO local_mail_cache
                (uid, folder, sender_address, seen, raw_rfc822, size_bytes) VALUES
             ('1', 'INBOX', ' News@Example.org ', 0, X'0001FF', 300),
             ('2', 'Archive', 'news@example.org', 1, X'0203', 200),
             ('3', 'INBOX', 'news@example.org', 0, NULL, 100),
             ('4', 'INBOX', 'alerts@example.org', 0, NULL, 100),
             ('5', 'INBOX', 'z@example.org', 0, NULL, 0),
             ('6', 'INBOX', 'z@example.org', NULL, NULL, 0)",
        )
        .execute(&pool)
        .await
        .unwrap();

        let health = summarize(&pool).await.unwrap();
        let senders = &health.noisy_senders;
        assert_eq!(senders.len(), 3);
        assert_eq!(senders[0].sender_address, "z@example.org");
        assert_eq!(senders[0].unread_count, 2);
        assert_eq!(senders[0].total_raw_bytes, 0);
        assert_eq!(senders[1].sender_address, "alerts@example.org");
        assert_eq!(senders[2].sender_address, "news@example.org");
        assert_eq!(senders[2].total_count, 3);
        assert_eq!(senders[2].unread_count, 2);
        assert!((senders[2].unread_ratio - 2.0 / 3.0).abs() < f64::EPSILON);
        assert_eq!(senders[2].total_raw_bytes, 5);
        assert_eq!(health.hygiene_score, 17);
        assert_eq!(health.arrival_histogram, [0; 24]);
        assert_eq!(health.suggested_quiet_hours, None);
    }

    #[tokio::test]
    async fn limits_only_the_sender_list_and_breaks_ties_by_address() {
        let pool = pool().await;
        for index in (0..21).rev() {
            sqlx::query(
                "INSERT INTO local_mail_cache (uid, folder, sender_address, seen, date_ms)
                 VALUES (?, 'INBOX', ?, 0, 1700000000000)",
            )
            .bind(index.to_string())
            .bind(format!("sender{index:02}@example.org"))
            .execute(&pool)
            .await
            .unwrap();
        }
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, folder, sender_address, seen, date_ms)
             VALUES ('a', 'INBOX', NULL, 1, 1700000000000),
                    ('b', 'INBOX', '  ', 1, 1700000000000)",
        )
        .execute(&pool)
        .await
        .unwrap();

        let health = summarize(&pool).await.unwrap();
        assert_eq!(health.noisy_senders.len(), 20);
        assert_eq!(
            health.noisy_senders[19].sender_address,
            "sender19@example.org"
        );
        assert_eq!(health.arrival_histogram.iter().sum::<u32>(), 23);
        assert_eq!(health.hygiene_score, 9);
    }

    #[tokio::test]
    async fn buckets_local_hours_across_days_and_suggests_an_overnight_window() {
        let pool = pool().await;
        // Generate timestamps from local wall time so the test is independent
        // of the machine's UTC offset.
        for hour in 6..=20 {
            sqlx::query(
                "INSERT INTO local_mail_cache (uid, folder, date_ms)
                 VALUES (?, 'INBOX', unixepoch(?, 'utc') * 1000 + 999)",
            )
            .bind(hour.to_string())
            .bind(format!("2025-01-15 {hour:02}:59:59"))
            .execute(&pool)
            .await
            .unwrap();
        }
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, folder, date_ms)
             VALUES ('next', 'INBOX', unixepoch('2025-01-16 06:00:00', 'utc') * 1000),
                    ('unknown', 'INBOX', NULL)",
        )
        .execute(&pool)
        .await
        .unwrap();

        let health = summarize(&pool).await.unwrap();
        let mut expected = [0; 24];
        expected[6..=20].fill(1);
        expected[6] = 2;
        assert_eq!(health.arrival_histogram, expected);
        assert_eq!(
            health.suggested_quiet_hours,
            Some(QuietHours {
                start_hour: 21,
                end_hour: 6,
            })
        );
        assert_eq!(health.hygiene_score, 0);
    }

    #[test]
    fn equally_busy_windows_prefer_the_notification_default() {
        assert_eq!(
            suggest_quiet_hours(&[u32::MAX; 24]),
            Some(QuietHours {
                start_hour: 22,
                end_hour: 7,
            })
        );
    }

    #[tokio::test]
    async fn empty_cache_has_no_backlog_or_quiet_hours_evidence() {
        let pool = pool().await;
        let health = summarize(&pool).await.unwrap();
        assert!(health.noisy_senders.is_empty());
        assert_eq!(health.arrival_histogram, [0; 24]);
        assert_eq!(health.suggested_quiet_hours, None);
        assert_eq!(health.hygiene_score, 100);
    }
}
