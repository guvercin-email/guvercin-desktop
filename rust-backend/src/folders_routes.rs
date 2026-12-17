use std::sync::Arc;

use axum::{
    extract::{Path, State},
    http::StatusCode,
    routing::post,
    Json, Router,
};
use serde::Deserialize;
use serde_json::Value;
use sqlx::{Sqlite, Transaction};

use crate::{db, error::AppError, imap_session, mail_routes::MailAppState};

pub(crate) fn routes() -> Router<Arc<MailAppState>> {
    Router::new()
        .route("/api/folders/{account_id}/create", post(create))
        .route("/api/folders/{account_id}/rename", post(rename))
        .route("/api/folders/{account_id}/delete", post(delete))
        .route("/api/folders/{account_id}/empty", post(empty))
        .route("/api/folders/{account_id}/subscribe", post(subscribe))
}

#[derive(Deserialize)]
struct FolderBody {
    name: String,
}

#[derive(Deserialize)]
struct RenameBody {
    name: String,
    new_name: String,
}

#[derive(Deserialize)]
struct EmptyBody {
    name: String,
    #[serde(default)]
    confirm: bool,
}

#[derive(Deserialize)]
struct SubscribeBody {
    name: String,
    subscribed: bool,
}

async fn imap<T: Send + 'static>(
    operation: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, AppError> {
    tokio::task::spawn_blocking(operation)
        .await
        .map_err(|error| AppError::BadRequest(error.to_string()))?
        .map_err(AppError::BadRequest)
}

async fn create(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(body): Json<FolderBody>,
) -> Result<StatusCode, AppError> {
    let lock = state.account_sync_lock(account_id).await.lock_owned().await;
    imap(move || {
        let _lock = lock;
        imap_session::create_mailbox(&state.imap, account_id, &body.name)
    })
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn delete(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(body): Json<FolderBody>,
) -> Result<StatusCode, AppError> {
    let lock = state.account_sync_lock(account_id).await.lock_owned().await;
    imap(move || {
        let _lock = lock;
        imap_session::delete_folder(&state.imap, account_id, &body.name)
    })
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn empty(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(body): Json<EmptyBody>,
) -> Result<StatusCode, AppError> {
    let lock = state.account_sync_lock(account_id).await.lock_owned().await;
    imap(move || {
        let _lock = lock;
        imap_session::empty_folder(&state.imap, account_id, &body.name, body.confirm)
    })
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn subscribe(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(body): Json<SubscribeBody>,
) -> Result<StatusCode, AppError> {
    let lock = state.account_sync_lock(account_id).await.lock_owned().await;
    imap(move || {
        let _lock = lock;
        imap_session::set_folder_subscription(&state.imap, account_id, &body.name, body.subscribed)
    })
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn rename(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(body): Json<RenameBody>,
) -> Result<StatusCode, AppError> {
    // The rename must finish even if the HTTP client disconnects mid-command.
    tokio::spawn(async move {
        let lock = state.account_sync_lock(account_id).await;
        let _guard = lock.lock().await;
        let delimiter = imap({
            let state = state.clone();
            let name = body.name.clone();
            let new_name = body.new_name.clone();
            move || imap_session::prepare_folder_rename(&state.imap, account_id, &name, &new_name)
        })
        .await?;

        let pool = db::get_user_db_pool(&state._db, account_id).await?;
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        // Run the local writes first to catch constraint failures before changing the server.
        // They become visible only after IMAP confirms the rename.
        cascade_rename(&mut tx, &body.name, &body.new_name, delimiter.as_deref()).await?;
        imap(move || {
            imap_session::rename_folder(
                &state.imap,
                account_id,
                &body.name,
                &body.new_name,
                delimiter.as_deref(),
            )
        })
        .await?;
        tx.commit().await.map_err(|error| {
            AppError::db(error, "IMAP renamed the folder but the local update failed")
        })?;
        Ok(StatusCode::NO_CONTENT)
    })
    .await
    .map_err(|error| AppError::BadRequest(error.to_string()))?
}

async fn cascade_rename(
    tx: &mut Transaction<'_, Sqlite>,
    old: &str,
    new: &str,
    delimiter: Option<&str>,
) -> Result<(), sqlx::Error> {
    let prefix = delimiter.map(|delimiter| format!("{old}{delimiter}"));
    for (table, column, condition) in [
        ("local_mail_cache", "folder", ""),
        ("sync_checkpoints", "folder_path", ""),
        ("download_mails", "node_path", ""),
        ("blocked_senders", "target_folder", ""),
        ("remote_draft_writes", "folder", ""),
        (
            "offline_sync_queue",
            "target_folder",
            "AND status != 'done'",
        ),
    ] {
        let sql = format!(
            "UPDATE {table} SET {column} = ?1 || substr({column}, length(?2) + 1)
             WHERE ({column} = ?2 OR substr({column}, 1, length(?3)) = ?3) {condition}"
        );
        sqlx::query(&sql)
            .bind(new)
            .bind(old)
            .bind(&prefix)
            .execute(&mut **tx)
            .await?;
    }

    let renamed = |name: &str| {
        if name == old {
            Some(new.to_owned())
        } else {
            name.strip_prefix(old)
                .filter(|suffix| delimiter.is_some_and(|delimiter| suffix.starts_with(delimiter)))
                .map(|suffix| format!("{new}{suffix}"))
        }
    };
    let rewrite = |field: &mut Value| {
        if let Some(name) = field.as_str().and_then(&renamed) {
            *field = Value::String(name);
        }
    };

    rewrite_json_rows(
        tx,
        "SELECT id, actions_json FROM mail_rules",
        "UPDATE mail_rules SET actions_json = ? WHERE id = ?",
        |value| {
            if let Some(actions) = value.as_array_mut() {
                actions
                    .iter_mut()
                    .filter(|action| action["type"] == "move_to_folder")
                    .filter_map(|action| action.get_mut("folder"))
                    .for_each(&rewrite);
            }
        },
    )
    .await?;
    rewrite_json_rows(
        tx,
        "SELECT id, query_json FROM saved_searches",
        "UPDATE saved_searches SET query_json = ? WHERE id = ?",
        |value| {
            if let Some(mailboxes) = value.get_mut("mailboxes").and_then(Value::as_array_mut) {
                mailboxes.iter_mut().for_each(&rewrite);
            }
            if let Some(keywords) = value.get_mut("keywords") {
                if let Some(updated) = keywords
                    .as_str()
                    .and_then(|input| rename_search_filter(input, renamed))
                {
                    *keywords = Value::String(updated);
                }
            }
        },
    )
    .await?;
    rewrite_json_rows(
        tx,
        "SELECT id, payload_json FROM offline_sync_queue
         WHERE status != 'done' AND payload_json IS NOT NULL
         AND action_type IN ('move', 'send', 'forward_bundle')",
        "UPDATE offline_sync_queue SET payload_json = ? WHERE id = ?",
        |value| {
            if let Some(destination) = value.get_mut("destination") {
                rewrite(destination);
            }
            if let Some(mailbox) = value.pointer_mut("/post_send/mark_answered/mailbox") {
                rewrite(mailbox);
            }
            if let Some(targets) = value.get_mut("targets").and_then(Value::as_array_mut) {
                targets
                    .iter_mut()
                    .filter_map(|target| target.get_mut("mailbox"))
                    .for_each(&rewrite);
            }
        },
    )
    .await
}

async fn rewrite_json_rows(
    tx: &mut Transaction<'_, Sqlite>,
    select: &str,
    update: &str,
    rewrite: impl Fn(&mut Value),
) -> Result<(), sqlx::Error> {
    for (id, raw) in sqlx::query_as::<_, (i64, String)>(select)
        .fetch_all(&mut **tx)
        .await?
    {
        let Ok(mut value) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let original = value.clone();
        rewrite(&mut value);
        if value != original {
            sqlx::query(update)
                .bind(value.to_string())
                .bind(id)
                .execute(&mut **tx)
                .await?;
        }
    }
    Ok(())
}

fn rename_search_filter(input: &str, renamed: impl Fn(&str) -> Option<String>) -> Option<String> {
    use crate::search_expression::{keywords, Field, SearchExpression};
    if matches!(keywords(input), SearchExpression::Term(Field::Text, _)) {
        return None;
    }

    let mut chars = input.char_indices().peekable();
    let mut result = String::new();
    let mut last = 0;
    while let Some(&(start, _)) = chars.peek() {
        let mut quoted = false;
        let mut word = String::new();
        let end = loop {
            match chars.next() {
                Some((_, '"')) => quoted = !quoted,
                Some((_, '\\')) if quoted => word.push(chars.next()?.1),
                Some((index, c)) if c.is_whitespace() && !quoted => break index,
                Some((_, c)) => word.push(c),
                None => break input.len(),
            }
        };
        if let Some((field, name)) = word.split_once(':') {
            if field.eq_ignore_ascii_case("in") {
                if let Some(name) = renamed(name) {
                    result.push_str(&input[last..start]);
                    result.push_str(&format!(
                        "in:\"{}\"",
                        name.replace('\\', "\\\\").replace('"', "\\\"")
                    ));
                    last = end;
                }
            }
        }
    }
    if last == 0 {
        return None;
    }
    result.push_str(&input[last..]);
    Some(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use sqlx::{sqlite::SqlitePoolOptions, SqlitePool};

    async fn seeded_pool() -> SqlitePool {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        db::init_user_db(&pool).await.unwrap();
        sqlx::raw_sql(
            r#"
            INSERT INTO local_mail_cache (uid, folder, uid_validity)
            VALUES ('1', 'Work', 8), ('2', 'Work/Child', 9), ('3', 'Workshop', 10);
            INSERT INTO sync_checkpoints (folder_path, last_uid_validity) VALUES ('Work', 8);
            INSERT INTO download_mails (node_path, node_type, rule_type, source)
            VALUES ('Work', 'folder', 'include_prefix', 'user'),
                   ('Work/Child', 'folder', 'exclude_exact', 'user');
            INSERT INTO mail_rules (name, expression, actions_json)
            VALUES ('Work', 'subject:Work', '[{"type":"move_to_folder","folder":"Work"},{"type":"add_label","label":"Work"}]');
            INSERT INTO saved_searches (name, query_json)
            VALUES ('Work', '{"scope":"mailboxes","mailboxes":["Work","Work/Child","Workshop"],"keywords":"subject:Work OR in:Work/Child"}');
            INSERT INTO offline_sync_queue (action_type, target_folder, status, payload_json)
            VALUES ('move', 'Work', 'pending', '{"destination":"Work/Child","comment":"Work"}'),
                   ('move', 'INBOX', 'failed', '{"destination":"Work"}'),
                   ('move', 'Work', 'done', '{"destination":"Work"}'),
                   ('send', NULL, 'pending', '{"post_send":{"mark_answered":{"mailbox":"Work","uid":"1"}}}');
            "#,
        )
        .execute(&pool)
        .await
        .unwrap();
        pool
    }

    async fn json_column(pool: &SqlitePool, query: &str) -> Value {
        let raw: String = sqlx::query_scalar(query).fetch_one(pool).await.unwrap();
        serde_json::from_str(&raw).unwrap()
    }

    #[tokio::test]
    async fn rename_cascades_to_folder_references() {
        let pool = seeded_pool().await;
        let mut tx = pool.begin().await.unwrap();
        cascade_rename(&mut tx, "Work", "New Work", Some("/"))
            .await
            .unwrap();
        tx.commit().await.unwrap();

        let messages: Vec<(String, i64)> =
            sqlx::query_as("SELECT folder, uid_validity FROM local_mail_cache ORDER BY uid")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(
            messages,
            [
                ("New Work".into(), 8),
                ("New Work/Child".into(), 9),
                ("Workshop".into(), 10)
            ]
        );
        let rules: Vec<String> =
            sqlx::query_scalar("SELECT node_path FROM download_mails ORDER BY id")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(rules, ["New Work", "New Work/Child"]);
        assert_eq!(
            json_column(&pool, "SELECT actions_json FROM mail_rules").await,
            json!([
                {"type":"move_to_folder","folder":"New Work"}, {"type":"add_label","label":"Work"}
            ])
        );
        assert_eq!(
            json_column(&pool, "SELECT query_json FROM saved_searches").await,
            json!({
                "scope":"mailboxes", "mailboxes":["New Work","New Work/Child","Workshop"],
                "keywords":"subject:Work OR in:\"New Work/Child\""
            })
        );

        let queue: Vec<(Option<String>, String)> = sqlx::query_as(
            "SELECT target_folder, payload_json FROM offline_sync_queue ORDER BY id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        let queue: Vec<_> = queue
            .into_iter()
            .map(|(folder, payload)| (folder, serde_json::from_str::<Value>(&payload).unwrap()))
            .collect();
        assert_eq!(
            queue,
            [
                (
                    Some("New Work".into()),
                    json!({"destination":"New Work/Child","comment":"Work"})
                ),
                (Some("INBOX".into()), json!({"destination":"New Work"})),
                (Some("Work".into()), json!({"destination":"Work"})),
                (
                    None,
                    json!({"post_send":{"mark_answered":{"mailbox":"New Work","uid":"1"}}})
                ),
            ]
        );
    }

    #[tokio::test]
    async fn a_late_write_error_rolls_back_earlier_updates() {
        let pool = seeded_pool().await;
        sqlx::query(
            "CREATE TRIGGER reject_search_update BEFORE UPDATE ON saved_searches
             BEGIN SELECT RAISE(ABORT, 'test write failure'); END",
        )
        .execute(&pool)
        .await
        .unwrap();
        {
            let mut tx = pool.begin().await.unwrap();
            assert!(cascade_rename(&mut tx, "Work", "New Work", Some("/"))
                .await
                .is_err());
        }
        for query in [
            "SELECT folder FROM local_mail_cache WHERE uid = '1'",
            "SELECT node_path FROM download_mails WHERE id = 1",
            "SELECT json_extract(actions_json, '$[0].folder') FROM mail_rules",
            "SELECT target_folder FROM offline_sync_queue WHERE id = 1",
        ] {
            assert_eq!(
                sqlx::query_scalar::<_, String>(query)
                    .fetch_one(&pool)
                    .await
                    .unwrap(),
                "Work"
            );
        }
    }
}
