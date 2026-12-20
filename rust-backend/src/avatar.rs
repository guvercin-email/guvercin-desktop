use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use once_cell::sync::Lazy;
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;

use crate::crypto::CryptoManager;
use crate::db::AppState;
use crate::safe_fetch;

pub fn email_hash(email: &str) -> String {
    let mut h = Sha256::new();
    h.update(email.to_lowercase().trim().as_bytes());
    hex::encode(h.finalize())
}

fn email_domain(email: &str) -> Option<String> {
    let (_, domain) = email.rsplit_once('@')?;
    let url::Host::Domain(domain) = url::Host::parse(domain.trim()).ok()? else {
        return None;
    };
    // These destinations are built from an email domain, not a URL authority.
    domain
        .trim_end_matches('.')
        .split('.')
        .all(|label| {
            !label.is_empty()
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
        .then_some(domain)
}

pub(crate) const MAX_AVATAR_BYTES: usize = 5 * 1024 * 1024;
const MAX_DOCUMENT_BYTES: usize = 2 * 1024 * 1024;

/// Returns the body, its declared type and the URL after redirects.
async fn fetch(url: &str, max: usize) -> Option<(Vec<u8>, String, reqwest::Url)> {
    let response = safe_fetch::get(reqwest::Url::parse(url).ok()?).await.ok()?;
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let final_url = response.url().clone();
    let bytes = safe_fetch::read_limited(response, max).await.ok()?;
    Some((bytes, content_type, final_url))
}

async fn fetch_image(url: &str) -> AvatarResult {
    let (bytes, content_type, _) = fetch(url, MAX_AVATAR_BYTES).await?;
    (content_type.starts_with("image/") && !bytes.is_empty()).then_some((bytes, content_type))
}

#[derive(Debug)]
pub struct CachedAvatar {
    pub file_path: String,
    pub content_type: String,
}

pub async fn query_cache(pool: &SqlitePool, hash: &str) -> sqlx::Result<Option<CachedAvatar>> {
    let row: Option<(String, String, bool, String)> = sqlx::query_as(
        r#"
        SELECT file_path, content_type, not_found, last_checked
        FROM avatar_cache
        WHERE email_hash = ? AND source <> 'contact'
          AND datetime(last_checked, '+30 days') > datetime('now')
        "#,
    )
    .bind(hash)
    .fetch_optional(pool)
    .await?;

    match row {
        Some((fp, ct, not_found, _)) if !not_found && !fp.is_empty() => Ok(Some(CachedAvatar {
            file_path: fp,
            content_type: ct,
        })),

        Some((_, _, true, _)) => Ok(None),
        _ => Ok(None),
    }
}

pub async fn is_negative_cached(pool: &SqlitePool, hash: &str) -> bool {
    let row: Option<bool> = sqlx::query_scalar(
        r#"
        SELECT not_found FROM avatar_cache
        WHERE email_hash = ? AND source <> 'contact'
          AND datetime(last_checked, '+30 days') > datetime('now')
        "#,
    )
    .bind(hash)
    .fetch_optional(pool)
    .await
    .unwrap_or(None);

    row.unwrap_or(false)
}

/// Where a fetched avatar gets written: the database row, the on-disk cache
/// directory, and the key the file is encrypted with (when the account has one).
#[derive(Clone, Copy)]
pub struct AvatarStore<'a> {
    pub pool: &'a SqlitePool,
    pub cache_dir: &'a Path,
    pub crypto: Option<&'a CryptoManager>,
}

pub(crate) fn avatar_filename(hash: &str, content_type: &str) -> String {
    let extension = if content_type.contains("svg") {
        "svg"
    } else if content_type.contains("png") {
        "png"
    } else if content_type.contains("webp") {
        "webp"
    } else if content_type.contains("gif") {
        "gif"
    } else {
        "jpg"
    };
    format!("{hash}.{extension}")
}

pub async fn cache_avatar(
    store: AvatarStore<'_>,
    email: &str,
    hash: &str,
    data: &[u8],
    content_type: &str,
    source: &str,
) -> anyhow::Result<PathBuf> {
    let AvatarStore {
        pool,
        cache_dir,
        crypto,
    } = store;
    tokio::fs::create_dir_all(cache_dir).await?;

    let path = cache_dir.join(avatar_filename(hash, content_type));

    if let Some(crypto) = crypto {
        let key = crypto.file_key("avatar-cache")?;
        crate::crypto::encrypt_bytes_to_file(&key, data, &path).await?;
    } else {
        crate::db::write_private_file(&path, data).await?;
    }

    sqlx::query(
        r#"
        INSERT INTO avatar_cache (email_hash, email, file_path, content_type, source, not_found, last_checked)
        VALUES (?, ?, ?, ?, ?, 0, CURRENT_TIMESTAMP)
        ON CONFLICT(email_hash) DO UPDATE SET
            file_path    = excluded.file_path,
            content_type = excluded.content_type,
            source       = excluded.source,
            not_found    = 0,
            last_checked = CURRENT_TIMESTAMP
        "#,
    )
    .bind(hash)
    .bind(email)
    .bind(path.to_string_lossy().as_ref())
    .bind(content_type)
    .bind(source)
    .execute(pool)
    .await?;

    Ok(path)
}

pub async fn cache_not_found(pool: &SqlitePool, email: &str, hash: &str) {
    let _ = sqlx::query(
        r#"
        INSERT INTO avatar_cache (email_hash, email, file_path, content_type, source, not_found, last_checked)
        VALUES (?, ?, '', '', 'none', 1, CURRENT_TIMESTAMP)
        ON CONFLICT(email_hash) DO UPDATE SET
            file_path    = '',
            content_type = '',
            source       = 'none',
            not_found    = 1,
            last_checked = CURRENT_TIMESTAMP
        "#,
    )
    .bind(hash)
    .bind(email)
    .execute(pool)
    .await;
}

type AvatarResult = Option<(Vec<u8>, String)>;

/// Contact photos are only served when the bytes really are a raster image.
fn sniff_image_type(data: &[u8]) -> Option<&'static str> {
    match data {
        [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, ..] => Some("image/png"),
        [0xff, 0xd8, 0xff, ..] => Some("image/jpeg"),
        [b'G', b'I', b'F', b'8', b'7' | b'9', b'a', ..] => Some("image/gif"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some("image/webp"),
        _ => None,
    }
}

fn decode_data_url(photo: &str) -> Option<Vec<u8>> {
    use base64::Engine;

    let (meta, data) = photo.trim().strip_prefix("data:")?.split_once(',')?;
    if !meta.ends_with(";base64") {
        return None;
    }
    let mut encoded = Vec::new();
    for byte in data.bytes().filter(|byte| !byte.is_ascii_whitespace()) {
        if encoded.len() == MAX_AVATAR_BYTES.div_ceil(3) * 4 {
            return None;
        }
        encoded.push(byte);
    }
    base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .ok()
        .filter(|bytes| bytes.len() <= MAX_AVATAR_BYTES)
}

/// The address book keeps photos in the card; `avatar_data` is the older column.
pub(crate) async fn try_contact(user_pool: &SqlitePool, email: &str) -> AvatarResult {
    let rows: Vec<(Option<String>, Option<Vec<u8>>)> = sqlx::query_as(
        "SELECT CASE WHEN json_valid(card_json) THEN json_extract(card_json, '$.photo') END,
                CASE WHEN length(avatar_data) <= ? THEN avatar_data END
         FROM contacts WHERE LOWER(mail_address) = LOWER(?) AND deleted = 0",
    )
    .bind(MAX_AVATAR_BYTES as i64)
    .bind(email)
    .fetch_all(user_pool)
    .await
    .unwrap_or_default();

    rows.into_iter()
        .flat_map(|(photo, blob)| [photo.as_deref().and_then(decode_data_url), blob])
        .flatten()
        .find_map(|data| sniff_image_type(&data).map(|mime| (data, mime.to_string())))
}

async fn try_bimi(domain: &str) -> AvatarResult {
    let host = format!("default._bimi.{domain}");
    let doh_url = format!(
        "https://dns.google/resolve?name={}&type=TXT",
        urlencoding_simple(&host)
    );
    let (body, _, _) = fetch(&doh_url, MAX_DOCUMENT_BYTES).await?;
    let json: serde_json::Value = serde_json::from_slice(&body).ok()?;
    for logo_url in bimi_logo_urls(&json) {
        if let Some(image) = fetch_image(&logo_url).await {
            return Some(image);
        }
    }
    None
}

fn bimi_logo_urls(answer: &serde_json::Value) -> impl Iterator<Item = String> + '_ {
    answer
        .get("Answer")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|answer| {
            let data = answer.get("data")?.as_str()?;
            if !data.contains("v=BIMI1") {
                return None;
            }
            extract_bimi_logo(data)
        })
        .take(5)
}

fn extract_bimi_logo(txt: &str) -> Option<String> {
    for part in txt.split(';') {
        let kv: Vec<&str> = part.splitn(2, '=').collect();
        if kv.len() == 2 && kv[0].trim().to_lowercase() == "l" {
            let url = kv[1].trim().trim_matches('"').trim();
            if !url.is_empty() && url.starts_with("http") {
                return Some(url.to_string());
            }
        }
    }
    None
}

async fn try_google_profile(email: &str) -> AvatarResult {
    let url = format!(
        "https://profiles.google.com/s2/photos/profile/{}",
        urlencoding_simple(email)
    );
    let (bytes, content_type, final_url) = fetch(&url, MAX_AVATAR_BYTES).await?;
    let is_photo = final_url.as_str().contains("/photo/") || final_url.as_str().contains("s96-c");
    (is_photo && content_type.starts_with("image/") && !bytes.is_empty())
        .then_some((bytes, content_type))
}

async fn try_gravatar(email: &str) -> AvatarResult {
    let hash = format!("{:x}", md5::compute(email.to_lowercase().trim()));
    fetch_image(&format!(
        "https://www.gravatar.com/avatar/{hash}?d=404&s=128"
    ))
    .await
}

async fn try_google_favicon(domain: &str) -> AvatarResult {
    let url = format!(
        "https://www.google.com/s2/favicons?domain={}&sz=128",
        urlencoding_simple(domain)
    );
    fetch_image(&url)
        .await
        .filter(|(bytes, _)| bytes.len() >= 200)
}

async fn try_og_image(domain: &str) -> AvatarResult {
    let root = format!("https://{domain}");
    let (body, _, final_url) = fetch(&root, MAX_DOCUMENT_BYTES).await?;
    let html = String::from_utf8_lossy(&body).into_owned();

    let candidate_urls: Vec<String> = {
        let doc = scraper::Html::parse_document(&html);
        let selectors: &[(&str, &str)] = &[
            ("meta[property='og:image']", "content"),
            ("meta[name='og:image']", "content"),
            ("link[rel='apple-touch-icon']", "href"),
            ("link[rel='apple-touch-icon-precomposed']", "href"),
        ];
        let mut urls = Vec::new();
        for (selector_str, attr) in selectors {
            if let Ok(sel) = scraper::Selector::parse(selector_str) {
                for el in doc.select(&sel) {
                    if let Some(val) = el.value().attr(attr) {
                        if let Some(url) = resolve_url(val, &final_url) {
                            urls.push(url.to_string());
                        }
                    }
                }
            }
        }
        urls
    };

    // A hostile page must not be able to make us issue unbounded requests.
    for img_url in candidate_urls.iter().take(5) {
        if let Some(image) = fetch_image(img_url).await {
            return Some(image);
        }
    }
    None
}

async fn try_favicon_ico(domain: &str) -> AvatarResult {
    fetch_image(&format!("https://{domain}/favicon.ico")).await
}

async fn resolve_external(email: &str, domain: &str) -> Option<(Vec<u8>, String, &'static str)> {
    macro_rules! attempt {
        ($source:literal, $lookup:expr) => {
            if let Some((data, content_type)) = $lookup.await {
                return Some((data, content_type, $source));
            }
        };
    }
    attempt!("bimi", try_bimi(domain));
    attempt!("google", try_google_profile(email));
    attempt!("gravatar", try_gravatar(email));
    attempt!("google_favicon", try_google_favicon(domain));
    attempt!("og_image", try_og_image(domain));
    attempt!("favicon", try_favicon_ico(domain));
    None
}

async fn run_waterfall(email: String, state: Arc<AppState>) {
    let hash = email_hash(&email);
    let Some(inner) = state.ready_or_none().await else {
        return;
    };
    let pool = &inner.general_pool;

    if let Ok(Some(_)) = query_cache(pool, &hash).await {
        return;
    }

    let cache_dir = build_avatar_cache_dir(&state.databases_dir);
    let store = AvatarStore {
        pool,
        cache_dir: &cache_dir,
        crypto: inner.crypto.as_deref(),
    };

    // Not negative-cached when off, so that enabling lookups takes effect at once.
    if !crate::security_routes::external_avatar_lookup(&state).await {
        return;
    }

    let found = match email_domain(&email) {
        Some(domain) => resolve_external(&email, &domain).await,
        None => None,
    };
    match found {
        Some((data, ct, source)) => {
            let _ = cache_avatar(store, &email, &hash, &data, &ct, source).await;
        }
        None => cache_not_found(pool, &email, &hash).await,
    }
}

pub fn build_avatar_cache_dir(databases_dir: &Path) -> PathBuf {
    // Never a shared temporary directory: fall back to the app's own data.
    dirs::cache_dir()
        .map(|dir| dir.join("guvercin"))
        .unwrap_or_else(|| databases_dir.to_path_buf())
        .join("avatars")
}

type InFlight = Mutex<HashSet<String>>;

static IN_FLIGHT: Lazy<Arc<InFlight>> = Lazy::new(Default::default);

struct Claim(Arc<InFlight>, String);

impl Drop for Claim {
    fn drop(&mut self) {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.1);
    }
}

/// Runs `work` unless the same key is already running. Returns whether it started.
fn spawn_single_flight<F>(in_flight: &Arc<InFlight>, key: String, work: F) -> bool
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    if !in_flight
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(key.clone())
    {
        return false;
    }
    let claim = Claim(in_flight.clone(), key);
    tokio::spawn(async move {
        let _claim = claim;
        work.await;
    });
    true
}

pub fn spawn_resolve(email: String, state: Arc<AppState>) {
    let key = format!("{}|{}", state.databases_dir.display(), email_hash(&email));
    spawn_single_flight(&IN_FLIGHT, key, run_waterfall(email, state));
}

fn urlencoding_simple(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

fn resolve_url(href: &str, base: &reqwest::Url) -> Option<reqwest::Url> {
    let url = base.join(href.trim()).ok()?;
    safe_fetch::is_public_image_url(&url).then_some(url)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn concurrent_lookups_for_one_sender_run_once() {
        let in_flight: Arc<InFlight> = Default::default();
        let runs = Arc::new(AtomicUsize::new(0));
        let (release, gate) = tokio::sync::watch::channel(false);
        let start = |key: &str| {
            let (runs, mut gate) = (runs.clone(), gate.clone());
            spawn_single_flight(&in_flight, key.into(), async move {
                runs.fetch_add(1, Ordering::SeqCst);
                let _ = gate.wait_for(|open| *open).await;
            })
        };
        let started = (0..20).filter(|_| start("a")).count();
        assert_eq!(started, 1);
        assert!(start("b"));
        release.send(true).unwrap();
        while !in_flight.lock().unwrap().is_empty() {
            tokio::task::yield_now().await;
        }
        assert_eq!(runs.load(Ordering::SeqCst), 2);
        assert!(start("a"), "a finished lookup can be repeated");
    }

    #[test]
    fn cache_lives_outside_shared_temporary_directories() {
        let dir = build_avatar_cache_dir(Path::new("/data"));
        assert!(dir.ends_with("guvercin/avatars") || dir == Path::new("/data/avatars"));
        assert!(!dir.starts_with("/tmp"));
    }

    #[test]
    fn bimi_skips_invalid_records_and_limits_logo_attempts() {
        let mut answers = vec![serde_json::json!({"type": 16})];
        answers.extend((0..8).map(|i| {
            serde_json::json!({
                "data": format!("v=BIMI1;l=https://example.test/{i}.svg")
            })
        }));
        let answer = serde_json::json!({"Answer": answers});
        let urls: Vec<_> = bimi_logo_urls(&answer).collect();
        assert_eq!(urls.len(), 5);
        assert_eq!(urls[0], "https://example.test/0.svg");
    }

    #[test]
    fn avatar_domains_are_dns_names_and_relative_images_use_the_final_page() {
        assert_eq!(
            email_domain("name@EXAMPLE.test").as_deref(),
            Some("example.test")
        );
        for email in [
            "no-at",
            "name@example.test:443",
            "name@example.test/elsewhere",
            "name@127.0.0.1",
        ] {
            assert!(email_domain(email).is_none(), "{email}");
        }
        let base = reqwest::Url::parse("https://www.example.test/profile/page").unwrap();
        assert_eq!(
            resolve_url("photo.png", &base).unwrap().as_str(),
            "https://www.example.test/profile/photo.png"
        );
        assert!(resolve_url("data:image/png;base64,AA==", &base).is_none());
    }

    #[tokio::test]
    async fn contact_photo_type_comes_from_its_bytes() {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::query("CREATE TABLE contacts (mail_address TEXT, card_json TEXT, avatar_data BLOB, deleted INTEGER)")
            .execute(&pool).await.unwrap();
        // PNG bytes mislabelled as JPEG, and a payload that is not an image.
        for (mail, photo) in [
            ("Png@example.test", "data:image/jpeg;base64,iVBORw0KGgo="),
            ("text@example.test", "data:image/png;base64,PHN2Zz4="),
        ] {
            sqlx::query("INSERT INTO contacts VALUES (?, json_object('photo', ?), NULL, 0)")
                .bind(mail)
                .bind(photo)
                .execute(&pool)
                .await
                .unwrap();
        }
        assert_eq!(
            try_contact(&pool, "png@example.test").await.unwrap().1,
            "image/png"
        );
        assert!(try_contact(&pool, "text@example.test").await.is_none());
        let mut oversized = vec![0_u8; MAX_AVATAR_BYTES + 1];
        oversized[..6].copy_from_slice(b"GIF89a");
        sqlx::query("INSERT INTO contacts VALUES ('large@example.test', NULL, ?, 0)")
            .bind(&oversized)
            .execute(&pool)
            .await
            .unwrap();
        assert!(try_contact(&pool, "large@example.test").await.is_none());
        let photo = format!(
            "data:image/gif;base64,{}",
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &oversized,)
        );
        assert!(decode_data_url(&photo).is_none());
        assert_eq!(
            sniff_image_type(&[0xff, 0xd8, 0xff, 0xe0]),
            Some("image/jpeg")
        );
        assert_eq!(sniff_image_type(b"GIF89a.."), Some("image/gif"));
        assert_eq!(sniff_image_type(b"RIFF0000WEBP"), Some("image/webp"));
    }
}
