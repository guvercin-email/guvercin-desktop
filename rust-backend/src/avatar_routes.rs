use crate::{avatar, db::AppState};
use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header::CONTENT_TYPE, StatusCode},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use std::sync::Arc;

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
    if email.is_empty() || !email.contains('@') {
        return (StatusCode::BAD_REQUEST, "Missing or invalid email").into_response();
    }

    let hash = avatar::email_hash(&email);
    let inner = match state.ensure_ready(false).await {
        Ok(inner) => inner,
        Err(e) => return e.into_response(),
    };
    let pool = &inner.general_pool;

    if avatar::is_negative_cached(pool, &hash).await {
        return StatusCode::NO_CONTENT.into_response();
    }

    // With external lookups off only the local address book is consulted, which
    // is quick enough to answer in this request.
    let external = crate::security_routes::external_avatar_lookup(&state).await;
    if !external && !matches!(avatar::query_cache(pool, &hash).await, Ok(Some(_))) {
        avatar::run_waterfall(email.clone(), account_id, state.clone()).await;
    }

    if let Ok(Some(cached)) = avatar::query_cache(pool, &hash).await {
        let data = if let Some(crypto) = inner.crypto.as_ref() {
            let key = match crypto.file_key("avatar-cache") {
                Ok(k) => k,
                Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
            };
            crate::crypto::decrypt_file_to_bytes(&key, cached.file_path.as_ref())
                .await
                .ok()
        } else {
            // Unencrypted mode: read raw file
            tokio::fs::read(cached.file_path.as_str()).await.ok()
        };
        let Some(data) = data else {
            // Drop the unusable entry, otherwise it would never be fetched again.
            let _ = sqlx::query("DELETE FROM avatar_cache WHERE email_hash = ?")
                .bind(&hash)
                .execute(pool)
                .await;
            avatar::spawn_resolve(email, account_id, state);
            return StatusCode::ACCEPTED.into_response();
        };

        return Response::builder()
            .status(StatusCode::OK)
            .header(CONTENT_TYPE, cached.content_type)
            .header("Cache-Control", "public, max-age=86400")
            .body(Body::from(data))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
    }

    if !external {
        return StatusCode::NO_CONTENT.into_response();
    }
    avatar::spawn_resolve(email, account_id, state);
    StatusCode::ACCEPTED.into_response()
}
