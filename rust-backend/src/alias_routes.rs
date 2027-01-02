//! Local, per-account alias records. POST accepts an existing masked address
//! or generates a random plus-address for the account when address is omitted.
//! Creating or disabling a record does not change forwarding at the provider.

use std::{
    net::{Ipv4Addr, Ipv6Addr},
    sync::Arc,
};

use axum::{
    extract::{Path, State},
    routing::{get, patch},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::SqlitePool;

use crate::{db, error::AppError, mail_routes::MailAppState};

#[derive(Debug, PartialEq, Serialize, sqlx::FromRow)]
struct MaskedAlias {
    id: i64,
    address: String,
    service_label: String,
    note: String,
    active: bool,
    created_at: String,
    last_used_at: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateAlias {
    address: Option<String>,
    #[serde(default)]
    service_label: String,
    #[serde(default)]
    note: String,
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct AliasPatch {
    active: Option<bool>,
    service_label: Option<String>,
    note: Option<String>,
}

async fn init_aliases(pool: &SqlitePool) -> Result<(), AppError> {
    let mut tx = pool.begin().await?;
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS masked_aliases (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            address TEXT NOT NULL,
            service_label TEXT NOT NULL DEFAULT '',
            note TEXT NOT NULL DEFAULT '',
            active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            last_used_at TEXT
        )",
    )
    .execute(&mut *tx)
    .await?;
    // Addresses are ASCII, so SQLite's lower() covers the entire address.
    sqlx::query(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_masked_aliases_address
         ON masked_aliases(lower(address))",
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

async fn open(state: &MailAppState, account_id: i64) -> Result<SqlitePool, AppError> {
    let pool = db::get_existing_user_db_pool(&state._db, account_id).await?;
    init_aliases(&pool).await?;
    Ok(pool)
}

// RFC 5322 dot-atom or quoted string, without comments or folded whitespace.
fn valid_local_part(local: &str) -> bool {
    if local.is_empty() || local.len() > 64 {
        return false;
    }
    if let Some(quoted) = local.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
        let mut bytes = quoted.bytes();
        while let Some(byte) = bytes.next() {
            if byte == b'\\' {
                if !matches!(bytes.next(), Some(b' '..=b'~')) {
                    return false;
                }
            } else if byte == b'"' || !(b' '..=b'~').contains(&byte) {
                return false;
            }
        }
        return true;
    }
    local.split('.').all(|atom| {
        !atom.is_empty()
            && atom
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-/=?^_`{|}~".contains(&b))
    })
}

fn valid_domain(domain: &str) -> bool {
    if let Some(ip) = domain.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
        return ip.parse::<Ipv4Addr>().is_ok()
            || ip.split_once(':').is_some_and(|(kind, addr)| {
                kind.eq_ignore_ascii_case("IPv6") && addr.parse::<Ipv6Addr>().is_ok()
            });
    }
    domain.contains('.')
        && domain.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

fn address_parts(address: &str) -> Result<(&str, &str), AppError> {
    // A quoted local part may itself contain '@'. Never trim away CR or LF.
    address
        .rsplit_once('@')
        .filter(|(local, domain)| {
            address.len() <= 254 && valid_local_part(local) && valid_domain(domain)
        })
        .ok_or_else(|| AppError::BadRequest("Invalid alias address.".into()))
}

async fn generate_plus_address(general: &SqlitePool, account_id: i64) -> Result<String, AppError> {
    let email = sqlx::query_scalar::<_, Option<String>>(
        "SELECT email_address FROM accounts WHERE account_id = ?",
    )
    .bind(account_id)
    .fetch_optional(general)
    .await?
    .flatten()
    .ok_or_else(|| AppError::BadRequest("Missing account address.".into()))?;
    let (local, domain) = address_parts(email.trim_matches(' '))?;
    let tag = rand::random::<u64>();
    let address = match local.strip_suffix('"') {
        Some(quoted) => format!("{quoted}+{tag:016x}\"@{domain}"),
        None => format!("{local}+{tag:016x}@{domain}"),
    };
    address_parts(&address)?;
    Ok(address)
}

fn clean_text(value: &str) -> Result<&str, AppError> {
    if value.chars().any(char::is_control) {
        return Err(AppError::BadRequest("Invalid alias label or note.".into()));
    }
    Ok(value.trim())
}

async fn list_aliases(pool: &SqlitePool) -> Result<Vec<MaskedAlias>, AppError> {
    Ok(
        sqlx::query_as("SELECT * FROM masked_aliases ORDER BY id DESC")
            .fetch_all(pool)
            .await?,
    )
}

async fn insert_alias(
    pool: &SqlitePool,
    address: &str,
    service_label: &str,
    note: &str,
) -> Result<MaskedAlias, AppError> {
    let address = address.trim_matches(' ');
    address_parts(address)?;
    sqlx::query_as(
        "INSERT INTO masked_aliases (address, service_label, note)
         VALUES (?, ?, ?)
         ON CONFLICT(lower(address)) DO NOTHING
         RETURNING *",
    )
    .bind(address)
    .bind(clean_text(service_label)?)
    .bind(clean_text(note)?)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| AppError::BadRequest("Alias address already exists.".into()))
}

async fn update_alias(
    pool: &SqlitePool,
    id: i64,
    input: AliasPatch,
) -> Result<MaskedAlias, AppError> {
    if input.active.is_none() && input.service_label.is_none() && input.note.is_none() {
        return Err(AppError::BadRequest("No alias changes provided.".into()));
    }
    // Omitted fields stay untouched. Send an empty string to clear text.
    sqlx::query_as(
        "UPDATE masked_aliases SET active = COALESCE(?, active),
             service_label = COALESCE(?, service_label), note = COALESCE(?, note)
         WHERE id = ? RETURNING *",
    )
    .bind(input.active)
    .bind(input.service_label.as_deref().map(clean_text).transpose()?)
    .bind(input.note.as_deref().map(clean_text).transpose()?)
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| AppError::NotFound("Alias not found.".into()))
}

async fn delete_alias(pool: &SqlitePool, id: i64) -> Result<(), AppError> {
    let result = sqlx::query("DELETE FROM masked_aliases WHERE id = ?")
        .bind(id)
        .execute(pool)
        .await?;
    if result.rows_affected() == 0 {
        return Err(AppError::NotFound("Alias not found.".into()));
    }
    Ok(())
}

async fn get_aliases(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<Vec<MaskedAlias>>, AppError> {
    let pool = open(&state, account_id).await?;
    Ok(Json(list_aliases(&pool).await?))
}

async fn post_alias(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(input): Json<CreateAlias>,
) -> Result<Json<MaskedAlias>, AppError> {
    let pool = open(&state, account_id).await?;
    let address = match input.address {
        Some(address) => address,
        None => {
            let general = state._db.require_general_pool().await?;
            generate_plus_address(&general, account_id).await?
        }
    };
    Ok(Json(
        insert_alias(&pool, &address, &input.service_label, &input.note).await?,
    ))
}

async fn patch_alias(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, alias_id)): Path<(i64, i64)>,
    Json(input): Json<AliasPatch>,
) -> Result<Json<MaskedAlias>, AppError> {
    let pool = open(&state, account_id).await?;
    Ok(Json(update_alias(&pool, alias_id, input).await?))
}

async fn remove_alias(
    State(state): State<Arc<MailAppState>>,
    Path((account_id, alias_id)): Path<(i64, i64)>,
) -> Result<Json<Value>, AppError> {
    let pool = open(&state, account_id).await?;
    delete_alias(&pool, alias_id).await?;
    Ok(Json(json!({ "status": "ok" })))
}

pub fn routes() -> Router<Arc<MailAppState>> {
    Router::new()
        .route(
            "/api/aliases/{account_id}",
            get(get_aliases).post(post_alias),
        )
        .route(
            "/api/aliases/{account_id}/{alias_id}",
            patch(patch_alias).delete(remove_alias),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn memory_pool() -> SqlitePool {
        sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap()
    }

    async fn test_pool() -> SqlitePool {
        let pool = memory_pool().await;
        init_aliases(&pool).await.unwrap();
        pool
    }

    fn active(value: bool) -> AliasPatch {
        AliasPatch {
            active: Some(value),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn creates_lists_edits_and_deletes_aliases() {
        let pool = test_pool().await;
        assert!(list_aliases(&pool).await.unwrap().is_empty());

        let first = insert_alias(&pool, " Mask@relay.example ", " Shop ", " Orders ")
            .await
            .unwrap();
        assert_eq!(first.address, "Mask@relay.example");
        assert_eq!(first.service_label, "Shop");
        assert_eq!(first.note, "Orders");
        assert!(first.active);
        assert!(!first.created_at.is_empty());
        assert_eq!(first.last_used_at, None);

        // Opening the same account again must preserve its existing rows.
        init_aliases(&pool).await.unwrap();
        let second = insert_alias(&pool, "me+news@example.com", "", "")
            .await
            .unwrap();
        let patch = AliasPatch {
            service_label: Some(" Receipts ".into()),
            note: Some(String::new()),
            ..Default::default()
        };
        let updated = update_alias(&pool, first.id, patch).await.unwrap();
        assert_eq!(updated.address, first.address);
        assert_eq!(updated.created_at, first.created_at);
        assert_eq!(updated.service_label, "Receipts");
        assert!(updated.note.is_empty());
        assert!(updated.active);
        assert_eq!(list_aliases(&pool).await.unwrap(), [second, updated]);

        delete_alias(&pool, first.id).await.unwrap();
        assert_eq!(list_aliases(&pool).await.unwrap().len(), 1);
        assert!(matches!(
            delete_alias(&pool, first.id).await,
            Err(AppError::NotFound(_))
        ));
        assert!(matches!(
            update_alias(&pool, first.id, active(false)).await,
            Err(AppError::NotFound(_))
        ));
    }

    #[tokio::test]
    async fn toggles_active_without_changing_metadata_or_usage() {
        let pool = test_pool().await;
        let mut expected = insert_alias(&pool, "me+news@example.com", "News", "Weekly")
            .await
            .unwrap();
        let used = "2026-05-01 09:30:00";
        sqlx::query("UPDATE masked_aliases SET last_used_at = ? WHERE id = ?")
            .bind(used)
            .bind(expected.id)
            .execute(&pool)
            .await
            .unwrap();
        expected.last_used_at = Some(used.into());

        for enabled in [false, false, true] {
            expected.active = enabled;
            let row = update_alias(&pool, expected.id, active(enabled))
                .await
                .unwrap();
            assert_eq!(row, expected);
            assert_eq!(list_aliases(&pool).await.unwrap(), [row]);
        }
    }

    #[tokio::test]
    async fn uniqueness_is_case_insensitive_and_scoped_to_one_account() {
        let pool = test_pool().await;
        let other = test_pool().await;
        let first = insert_alias(&pool, "Me+Shop@Example.com", "Shop", "")
            .await
            .unwrap();
        let disabled = update_alias(&pool, first.id, active(false)).await.unwrap();
        let address = "me+shop@example.COM";
        assert!(matches!(
            insert_alias(&pool, address, "Duplicate", "").await,
            Err(AppError::BadRequest(_))
        ));
        assert!(
            sqlx::query("INSERT INTO masked_aliases (address) VALUES (?)")
                .bind(address)
                .execute(&pool)
                .await
                .is_err()
        );
        assert_eq!(list_aliases(&pool).await.unwrap(), [disabled]);

        let independent = insert_alias(&other, address, "Other", "").await.unwrap();
        delete_alias(&pool, first.id).await.unwrap();
        assert!(list_aliases(&pool).await.unwrap().is_empty());
        assert_eq!(list_aliases(&other).await.unwrap(), [independent]);
        insert_alias(&pool, address, "Reused", "").await.unwrap();
    }

    #[tokio::test]
    async fn rejects_malformed_and_unsafe_addresses_without_writing() {
        let pool = test_pool().await;
        for address in [
            "",
            " ",
            "no-at-sign",
            "@example.com",
            "me@",
            "a@b@example.com",
            "a..b@example.com",
            ".a@example.com",
            "a.@example.com",
            "a b@example.com",
            "a,b@example.com",
            "Name <me@example.com>",
            "a(comment)@example.com",
            "a@example",
            "a@.com",
            "a@example.",
            "a@ex..com",
            "a@-ex.com",
            "a@ex-.com",
            "a@bad_domain.com",
            "a@ex ample.com",
            "a@[bad]",
            "a@[IPv6:xyz]",
            "a@[256.0.0.1]",
            "é@example.com",
            "user@exämple.com",
            "\rme@example.com",
            "me@example.com\n",
            "me@example.com\r\nBcc: a@example.com",
            "a\0@example.com",
            "a\t@example.com",
            "a@example.com\x7f",
            "\"unterminated@example.com",
            "\"bad\"quote\"@example.com",
            "\"a\nb\"@example.com",
        ] {
            assert!(
                matches!(
                    insert_alias(&pool, address, "", "").await,
                    Err(AppError::BadRequest(_))
                ),
                "{address:?}"
            );
        }
        assert!(list_aliases(&pool).await.unwrap().is_empty());
    }

    #[test]
    fn accepts_atoms_quoted_local_parts_and_ip_literals() {
        for address in [
            "a.!#$%&'*+-/=?^_`{|}~@mail-2.example.com",
            r#""a@b \"quoted\""@example.com"#,
            "user@[192.0.2.1]",
            "user@[IPv6:2001:db8::1]",
        ] {
            assert!(address_parts(address).is_ok(), "{address:?}");
        }
    }

    #[test]
    fn enforces_address_local_part_and_dns_label_length_limits() {
        let local = "a".repeat(64);
        let label = "b".repeat(63);
        let last = "c".repeat(61);
        let at_limit = format!("{local}@{label}.{label}.{last}");
        assert_eq!(at_limit.len(), 254);
        assert!(address_parts(&at_limit).is_ok());
        assert!(address_parts(&format!("{at_limit}d")).is_err());
        assert!(address_parts(&format!("{local}a@example.com")).is_err());
        assert!(address_parts(&format!("a@{label}b.com")).is_err());
    }

    #[tokio::test]
    async fn rejects_empty_or_unsafe_updates_atomically() {
        let pool = test_pool().await;
        let address = "a@example.com";
        assert!(insert_alias(&pool, address, "bad\n", "").await.is_err());
        let row = insert_alias(&pool, address, "Shop", "Orders")
            .await
            .unwrap();
        let unsafe_patch = AliasPatch {
            note: Some("bad\r\n".into()),
            ..active(false)
        };
        for patch in [unsafe_patch, AliasPatch::default()] {
            assert!(matches!(
                update_alias(&pool, row.id, patch).await,
                Err(AppError::BadRequest(_))
            ));
        }
        assert_eq!(list_aliases(&pool).await.unwrap(), [row]);
    }

    #[tokio::test]
    async fn generates_a_valid_plus_address_from_the_requested_account() {
        let general = memory_pool().await;
        sqlx::query("CREATE TABLE accounts (account_id INTEGER PRIMARY KEY, email_address TEXT)")
            .execute(&general)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO accounts VALUES
             (1, '\"other user\"@example.com'), (2, 'Me@example.org'), (3, NULL), (4, ?)",
        )
        .bind(format!("{}@example.org", "a".repeat(64)))
        .execute(&general)
        .await
        .unwrap();

        let quoted = generate_plus_address(&general, 1).await.unwrap();
        assert!(quoted.starts_with("\"other user+"));
        assert!(quoted.ends_with("\"@example.com"));
        let address = generate_plus_address(&general, 2).await.unwrap();
        let (local, domain) = address_parts(&address).unwrap();
        assert_eq!(domain, "example.org");
        let tag = local.strip_prefix("Me+").unwrap();
        assert_eq!(tag.len(), 16);
        assert!(tag.bytes().all(|b| b.is_ascii_hexdigit()));
        let pool = test_pool().await;
        let created = insert_alias(&pool, &address, "Shop", "").await.unwrap();
        assert_eq!(created.address, address);
        for id in [3, 4, 5] {
            assert!(matches!(
                generate_plus_address(&general, id).await,
                Err(AppError::BadRequest(_))
            ));
        }
    }

    #[test]
    fn routes_and_request_shapes() {
        let _ = routes();
        let generate: CreateAlias =
            serde_json::from_value(json!({"service_label": "Shop"})).unwrap();
        assert!(generate.address.is_none());
        assert!(generate.note.is_empty());
        let patch: AliasPatch = serde_json::from_value(json!({"active": false})).unwrap();
        assert_eq!(patch.active, Some(false));
        assert!(patch.note.is_none());
        assert!(
            serde_json::from_value::<AliasPatch>(json!({"address": "new@example.com"})).is_err()
        );
    }
}
