use crate::{avatar, db::AppState};
use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header::CONTENT_TYPE, StatusCode},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use std::{path::Path as FilePath, sync::Arc};
use tokio::io::AsyncReadExt;

#[derive(Deserialize)]
pub struct AvatarQuery {
    pub email: String,
}

pub async fn get_avatar(
    State(state): State<Arc<AppState>>,
    Path(account_id): Path<i64>,
    Query(q): Query<AvatarQuery>,
) -> impl IntoResponse {
    let email = q.email.trim().to_lowercase();
    if !email.split_once('@').is_some_and(|(local, domain)| {
        !local.is_empty() && !domain.is_empty() && !domain.contains('@')
    }) {
        return (StatusCode::BAD_REQUEST, "Missing or invalid email").into_response();
    }

    let hash = avatar::email_hash(&email);
    let inner = match state.ensure_ready(false).await {
        Ok(inner) => inner,
        Err(e) => return e.into_response(),
    };
    let pool = &inner.general_pool;

    // Address-book photos belong to the selected account. Look them up before
    // reading the shared external cache, including its negative entries.
    let user_pool = match crate::db::get_existing_user_db_pool(&state, account_id).await {
        Ok(pool) => pool,
        Err(error) => return error.into_response(),
    };
    if let Some((data, content_type)) = avatar::try_contact(&user_pool, &email).await {
        return image_response(data, &content_type, "private, no-store");
    }

    if avatar::is_negative_cached(pool, &hash).await {
        return StatusCode::NO_CONTENT.into_response();
    }

    let external = crate::security_routes::external_avatar_lookup(&state).await;
    if let Ok(Some(cached)) = avatar::query_cache(pool, &hash).await {
        let expected = avatar::build_avatar_cache_dir(&state.databases_dir)
            .join(avatar::avatar_filename(&hash, &cached.content_type));
        let data = if expected == FilePath::new(&cached.file_path) {
            read_cached_avatar(&expected, inner.crypto.as_deref()).await
        } else {
            None
        };
        let Some(data) = data else {
            // Drop the unusable entry, otherwise it would never be fetched again.
            let _ = sqlx::query("DELETE FROM avatar_cache WHERE email_hash = ?")
                .bind(&hash)
                .execute(pool)
                .await;
            if external {
                avatar::spawn_resolve(email, state);
                return StatusCode::ACCEPTED.into_response();
            }
            return StatusCode::NO_CONTENT.into_response();
        };

        return image_response(data, &cached.content_type, "private, max-age=86400");
    }

    if !external {
        return StatusCode::NO_CONTENT.into_response();
    }
    avatar::spawn_resolve(email, state);
    StatusCode::ACCEPTED.into_response()
}

async fn read_cached_avatar(
    path: &FilePath,
    crypto: Option<&crate::crypto::CryptoManager>,
) -> Option<Vec<u8>> {
    if !tokio::fs::symlink_metadata(path).await.ok()?.is_file() {
        return None;
    }
    if let Some(crypto) = crypto {
        let key = crypto.file_key("avatar-cache").ok()?;
        return crate::crypto::decrypt_file_to_bytes(&key, path, avatar::MAX_AVATAR_BYTES)
            .await
            .ok();
    }

    let file = tokio::fs::File::open(path).await.ok()?;
    let metadata = file.metadata().await.ok()?;
    if !metadata.is_file() || metadata.len() > avatar::MAX_AVATAR_BYTES as u64 {
        return None;
    }
    let mut data = Vec::new();
    file.take(avatar::MAX_AVATAR_BYTES as u64 + 1)
        .read_to_end(&mut data)
        .await
        .ok()?;
    (data.len() <= avatar::MAX_AVATAR_BYTES).then_some(data)
}

fn image_response(data: Vec<u8>, content_type: &str, cache_control: &'static str) -> Response {
    Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, content_type)
        .header("Cache-Control", cache_control)
        .header("X-Content-Type-Options", "nosniff")
        .header("Content-Security-Policy", "default-src 'none'; sandbox")
        .body(Body::from(data))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_contact_photo_is_visible_only_to_its_account() {
        let dir = std::env::temp_dir().join(format!("guv-avatar-{:016x}", rand::random::<u64>()));
        tokio::fs::create_dir(&dir).await.unwrap();
        tokio::fs::write(
            dir.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .await
        .unwrap();
        let state = Arc::new(AppState::initialize(Some(dir.clone())).await.unwrap());
        let general = state.require_general_pool().await.unwrap();
        sqlx::query("INSERT INTO accounts (account_id, email_address) VALUES (1, 'a@example.test'), (2, 'b@example.test')")
            .execute(&general).await.unwrap();
        let first = crate::db::get_user_db_pool(&state, 1).await.unwrap();
        let email = "sender@example.test";
        sqlx::query("INSERT INTO contacts (mail_address, avatar_data) VALUES (?, ?)")
            .bind(email)
            .bind(b"GIF89afixture".as_slice())
            .execute(&first)
            .await
            .unwrap();
        let hash = avatar::email_hash(email);
        sqlx::query("INSERT INTO avatar_cache (email_hash, email, source, file_path, content_type, last_checked)
                     VALUES (?, ?, 'contact', 'unused', 'image/gif', CURRENT_TIMESTAMP)")
            .bind(&hash).bind(email).execute(&general).await.unwrap();

        let response = async |id| {
            get_avatar(
                State(state.clone()),
                Path(id),
                Query(AvatarQuery {
                    email: email.into(),
                }),
            )
            .await
            .into_response()
        };
        let account_one = response(1).await;
        assert_eq!(account_one.status(), StatusCode::OK);
        assert_eq!(account_one.headers()["cache-control"], "private, no-store");
        assert_eq!(
            account_one.headers()["content-security-policy"],
            "default-src 'none'; sandbox"
        );
        assert_eq!(response(2).await.status(), StatusCode::NO_CONTENT);
        // A stale cache row may point outside the cache directory.
        let other_file = dir.join("unrelated.png");
        tokio::fs::write(&other_file, b"fixture").await.unwrap();
        sqlx::query("UPDATE avatar_cache SET source = 'bimi', file_path = ? WHERE email_hash = ?")
            .bind(other_file.to_str().unwrap())
            .bind(&hash)
            .execute(&general)
            .await
            .unwrap();
        assert_eq!(response(2).await.status(), StatusCode::NO_CONTENT);
        assert_eq!(tokio::fs::read(other_file).await.unwrap(), b"fixture");

        avatar::cache_not_found(&general, email, &hash).await;
        assert!(avatar::is_negative_cached(&general, &hash).await);
        assert_eq!(response(1).await.status(), StatusCode::OK);
        assert_eq!(response(3).await.status(), StatusCode::BAD_REQUEST);
        assert!(!dir.join("3.db").exists());
        drop((state, general, first));
        tokio::fs::remove_dir_all(dir).await.unwrap();
    }
}
