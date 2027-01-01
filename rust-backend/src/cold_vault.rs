//! Standalone format-1 guvercin cold vaults. No account database or network access.
//!
//! Use create_vault for publication and open_vault for read-only access. The
//! lower-level pool functions accept dedicated keyed databases or private
//! in-memory databases. Only complete, dated RFC 822 messages are accepted.
//! SHA-256 checks consistency against the stored originals. Authenticating
//! encrypted pages is SQLCipher's job.

use std::{path::Path, sync::Arc};

use anyhow::{ensure, Context, Result};
use futures_util::TryStreamExt;
use mailparse::{DispositionType, MailHeaderMap};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{
    sqlite::{SqliteConnectOptions, SqlitePoolOptions},
    ConnectOptions, QueryBuilder, Sqlite, SqliteConnection, SqlitePool,
};
use zeroize::Zeroizing;

const MAX_BYTES: usize = 64 * 1024 * 1024;
const CHUNK_BYTES: usize = 1024 * 1024;
const BATCH_BYTES: usize = 32 * 1024 * 1024;

#[derive(Debug, Serialize, Deserialize, sqlx::FromRow)]
pub struct ColdVaultManifest {
    pub format: i64,
    pub vault_id: String,
    pub source_id: String,
    pub created_ms: i64,
    pub sealed: bool,
    pub message_count: i64,
    pub location_count: i64,
    pub raw_bytes: i64,
    pub inventory_hash: Option<Vec<u8>>,
}

/// One source location. Generation zero is reserved for local imports.
/// Never substitute a cached snippet or a decrypted body for the original.
pub struct VaultMessageRecord {
    pub folder: String,
    pub generation: i64,
    pub uid: String,
    pub raw_rfc822: Vec<u8>,
}

#[derive(Default, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct VaultSearchQuery {
    /// One literal phrase. Prefix matching applies only to the last token.
    pub keywords: String,
    pub prefix: bool,
    pub sender: Option<String>,
    pub folder: Option<String>,
    pub since_ms: Option<i64>,
    pub before_ms: Option<i64>,
    pub has_attachment: Option<bool>,
    /// Exclusive (date_ms, id) of the previous page's last result.
    pub cursor: Option<(i64, i64)>,
}

/// Keep original bytes and full bodies out of search pages.
#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct VaultSearchHit {
    pub id: i64,
    pub date_ms: i64,
    pub subject: String,
    pub sender: String,
    pub recipients: String,
    pub size_bytes: i64,
    pub protected: bool,
    pub has_attachment: bool,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct VaultIntegrityReport {
    pub intact: i64,
    pub corrupted: i64,
    pub inventory_matches: bool,
}

const SCHEMA: &str = r#"
CREATE TABLE vault_meta (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    format INTEGER NOT NULL CHECK(format = 1),
    vault_id TEXT NOT NULL, source_id TEXT NOT NULL, created_ms INTEGER NOT NULL,
    sealed INTEGER NOT NULL DEFAULT 0 CHECK(sealed IN (0,1)),
    message_count INTEGER NOT NULL DEFAULT 0,
    location_count INTEGER NOT NULL DEFAULT 0,
    raw_bytes INTEGER NOT NULL DEFAULT 0,
    inventory_hash BLOB CHECK(length(inventory_hash) = 32),
    CHECK(sealed = (inventory_hash IS NOT NULL))
) STRICT;
CREATE TABLE vault_messages (
    id INTEGER PRIMARY KEY CHECK(id > 0),
    raw_sha256 BLOB NOT NULL UNIQUE CHECK(length(raw_sha256) = 32),
    size_bytes INTEGER NOT NULL CHECK(size_bytes BETWEEN 1 AND 67108864),
    date_ms INTEGER NOT NULL, subject TEXT NOT NULL, sender TEXT NOT NULL,
    recipients TEXT NOT NULL, body TEXT NOT NULL,
    protected INTEGER NOT NULL CHECK(protected IN (0,1)),
    has_attachment INTEGER NOT NULL CHECK(has_attachment IN (0,1)),
    attachment_hashes TEXT NOT NULL,
    CHECK(protected = 0 OR body = '')
) STRICT;
CREATE INDEX vault_date ON vault_messages(date_ms DESC, id DESC);
CREATE TABLE vault_chunks (
    message_id INTEGER NOT NULL REFERENCES vault_messages(id),
    seq INTEGER NOT NULL CHECK(seq >= 0),
    bytes BLOB NOT NULL CHECK(length(bytes) BETWEEN 1 AND 1048576),
    PRIMARY KEY(message_id, seq)
) STRICT, WITHOUT ROWID;
CREATE TABLE vault_locations (
    ordinal INTEGER PRIMARY KEY,
    folder TEXT NOT NULL, generation INTEGER NOT NULL CHECK(generation >= 0),
    uid TEXT NOT NULL, message_id INTEGER NOT NULL REFERENCES vault_messages(id),
    UNIQUE(folder, generation, uid)
) STRICT;
CREATE INDEX vault_location_message ON vault_locations(message_id, folder);
CREATE VIRTUAL TABLE vault_messages_fts USING fts5(
    subject, sender, recipients, body, tokenize='unicode61 remove_diacritics 2'
);
"#;

/// Returns false only for an in-memory database.
async fn require_encryption(conn: &mut SqliteConnection) -> Result<bool> {
    let file: String =
        sqlx::query_scalar("SELECT file FROM pragma_database_list WHERE name='main'")
            .fetch_one(&mut *conn)
            .await?;
    if file.is_empty() {
        return Ok(false);
    }
    // cipher_version alone also succeeds on an unkeyed plaintext connection.
    let version: Option<String> = sqlx::query_scalar("PRAGMA cipher_version")
        .fetch_optional(&mut *conn)
        .await?;
    let page: Option<String> = sqlx::query_scalar("PRAGMA cipher_page_size")
        .fetch_optional(&mut *conn)
        .await?;
    ensure!(
        version.is_some_and(|v| v.starts_with("4.")) && page.as_deref() == Some("4096"),
        "Expected a keyed SQLCipher 4 vault"
    );
    Ok(true)
}

async fn connect_vault(path: &Path, passphrase: &str, read_only: bool) -> Result<SqlitePool> {
    ensure!(
        passphrase.len() <= 1024 && passphrase.chars().count() >= 12,
        "Vault passphrase must be at least 12 characters and at most 1024 bytes"
    );
    let key = Arc::new(Zeroizing::new(passphrase.as_bytes().to_vec()));
    let options = SqliteConnectOptions::new()
        .filename(path)
        .read_only(read_only)
        .create_if_missing(false)
        .disable_statement_logging();
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .after_connect(move |conn, _| {
            let key = Arc::clone(&key);
            Box::pin(async move {
                {
                    let mut handle = conn.lock_handle().await?;
                    // SAFETY: the exclusive handle stops the SQLx worker. SQLCipher
                    // copies the bounded passphrase during this call.
                    let rc = unsafe {
                        libsqlite3_sys::sqlite3_key(
                            handle.as_raw_handle().as_ptr(),
                            key.as_ptr().cast(),
                            key.len() as i32,
                        )
                    };
                    if rc != libsqlite3_sys::SQLITE_OK {
                        return Err(sqlx::Error::Protocol("Could not key vault".into()));
                    }
                }
                for pragma in [
                    "PRAGMA cipher_compatibility=4",
                    "PRAGMA temp_store=MEMORY",
                    "PRAGMA trusted_schema=OFF",
                    "PRAGMA foreign_keys=ON",
                ] {
                    sqlx::query(pragma).execute(&mut *conn).await?;
                }
                if read_only {
                    sqlx::query("PRAGMA query_only=ON")
                        .execute(&mut *conn)
                        .await?;
                } else {
                    sqlx::query("PRAGMA journal_mode=DELETE")
                        .execute(&mut *conn)
                        .await?;
                    sqlx::query("PRAGMA synchronous=FULL")
                        .execute(&mut *conn)
                        .await?;
                }
                Ok(())
            })
        })
        .connect_with(options)
        .await?;
    let mut conn = pool.acquire().await?;
    ensure!(
        require_encryption(&mut conn).await?,
        "Expected a vault file"
    );
    let mode: String = sqlx::query_scalar("PRAGMA journal_mode")
        .fetch_one(&mut *conn)
        .await?;
    ensure!(mode == "delete", "Unsupported vault journal mode");
    Ok(pool)
}

async fn manifest(conn: &mut SqliteConnection) -> Result<ColdVaultManifest> {
    let meta: ColdVaultManifest = sqlx::query_as("SELECT * FROM vault_meta WHERE singleton=1")
        .fetch_one(conn)
        .await?;
    ensure!(meta.format == 1, "Unsupported vault format");
    Ok(meta)
}

async fn check_schema(conn: &mut SqliteConnection) -> Result<()> {
    let names: Vec<String> = sqlx::query_scalar(
        "SELECT type || ':' || name FROM sqlite_schema
                            WHERE sql IS NOT NULL ORDER BY name LIMIT 13",
    )
    .fetch_all(conn)
    .await?;
    ensure!(
        names
            == [
                "table:vault_chunks",
                "index:vault_date",
                "index:vault_location_message",
                "table:vault_locations",
                "table:vault_messages",
                "table:vault_messages_fts",
                "table:vault_messages_fts_config",
                "table:vault_messages_fts_content",
                "table:vault_messages_fts_data",
                "table:vault_messages_fts_docsize",
                "table:vault_messages_fts_idx",
                "table:vault_meta",
            ],
        "Unexpected vault schema"
    );
    Ok(())
}

/// Initialize an empty database, or validate an existing format-1 vault.
/// Never migrate or add tables to an account database.
pub async fn init_vault_schema(pool: &SqlitePool) -> Result<()> {
    let mut tx = pool.begin().await?;
    require_encryption(&mut tx).await?;
    let empty: bool = sqlx::query_scalar("SELECT NOT EXISTS(SELECT 1 FROM sqlite_schema)")
        .fetch_one(&mut *tx)
        .await?;
    if empty {
        sqlx::raw_sql(SCHEMA).execute(&mut *tx).await?;
        sqlx::query(
            "INSERT INTO vault_meta(singleton,format,vault_id,source_id,created_ms)
                     VALUES(1,1,lower(hex(randomblob(16))),lower(hex(randomblob(16))),?)",
        )
        .bind(chrono::Utc::now().timestamp_millis())
        .execute(&mut *tx)
        .await?;
    }
    check_schema(&mut tx).await?;
    manifest(&mut tx).await?;
    tx.commit().await?;
    Ok(())
}

/// Open without running migrations or blocking search on a full verification.
pub async fn open_vault(path: &Path, passphrase: &str) -> Result<SqlitePool> {
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut sidecar = path.as_os_str().to_owned();
        sidecar.push(suffix);
        ensure!(
            !Path::new(&sidecar).try_exists()?,
            "Vault has a database sidecar"
        );
    }
    let pool = connect_vault(path, passphrase, true).await?;
    let mut conn = pool.acquire().await?;
    check_schema(&mut conn).await?;
    ensure!(manifest(&mut conn).await?.sealed, "Unfinished vault");
    Ok(pool)
}

// Keep the standalone reader's folding consistent with offline_search_helpers.
// unicode61 removes accents but does not equate all four Turkish forms of I.
fn fold(text: &str) -> String {
    text.chars()
        .flat_map(char::to_lowercase)
        .filter(|&c| c != '\u{307}')
        .map(|c| match c {
            'ı' => 'i',
            '\0' => ' ',
            _ => c,
        })
        .collect()
}

fn html_text(html: &str) -> String {
    let document = scraper::Html::parse_fragment(html);
    document
        .root_element()
        .descendants()
        .filter_map(|node| {
            let text = node.value().as_text()?;
            let hidden = node
                .ancestors()
                .filter_map(|a| a.value().as_element())
                .any(|e| matches!(e.name(), "script" | "style" | "head" | "template"));
            (!hidden).then_some(text.as_ref())
        })
        .collect::<Vec<_>>()
        .join(" ")
}

#[derive(PartialEq, sqlx::FromRow)]
struct Projection {
    date_ms: i64,
    subject: String,
    sender: String,
    recipients: String,
    body: String,
    protected: bool,
    has_attachment: bool,
    attachment_hashes: String,
}

impl Projection {
    fn parse(raw: &[u8]) -> Result<Self> {
        ensure!(
            (1..=MAX_BYTES).contains(&raw.len()),
            "Invalid vault message size"
        );
        ensure!(
            raw.split(|&b| b == b'\n')
                .filter(|line| {
                    line.get(..13)
                        .is_some_and(|h| h.eq_ignore_ascii_case(b"Content-Type:"))
                })
                .nth(256)
                .is_none(),
            "Too many MIME parts"
        );
        let mail = mailparse::parse_mail(raw)?;
        let header = |name: &str| mail.headers.get_first_value(name).unwrap_or_default();
        let date_ms = chrono::DateTime::parse_from_rfc2822(&header("Date"))?.timestamp_millis();
        let mut body = String::new();
        let mut hashes = Vec::new();
        let mut protected = false;
        for (index, part) in mail.parts().enumerate() {
            ensure!(index < 256, "Too many MIME parts");
            let mime = part.ctype.mimetype.to_ascii_lowercase();
            protected |= matches!(
                mime.as_str(),
                "multipart/encrypted"
                    | "application/pgp-encrypted"
                    | "application/pkcs7-mime"
                    | "application/x-pkcs7-mime"
            );
            if !part.subparts.is_empty() {
                continue;
            }
            let disposition = part.get_content_disposition();
            if disposition.disposition == DispositionType::Attachment
                || disposition.params.contains_key("filename")
                || part.ctype.params.contains_key("name")
                || !matches!(mime.as_str(), "text/plain" | "text/html")
            {
                // The raw chunks already contain the bytes. Retain only the
                // digest of each decoded part, in deterministic MIME order.
                hashes.push(hex::encode(Sha256::digest(part.get_body_raw()?)));
            } else if !protected {
                let text = part.get_body()?;
                if text.contains("-----BEGIN PGP MESSAGE-----") {
                    protected = true;
                    continue;
                }
                if !body.is_empty() {
                    body.push('\n');
                }
                if mime == "text/html" {
                    ensure!(text.len() <= 1024 * 1024, "Vault HTML part too large");
                    body.push_str(&html_text(&text));
                } else {
                    body.push_str(&text);
                }
                ensure!(body.len() <= 8 * 1024 * 1024, "Vault search text too large");
            }
        }
        if protected {
            body.clear();
        }
        let recipients = ["To", "Cc", "Bcc"]
            .into_iter()
            .flat_map(|name| mail.headers.get_all_values(name))
            .collect::<Vec<_>>()
            .join(", ");
        let subject = header("Subject");
        let sender = header("From");
        ensure!(
            subject.len() + sender.len() + recipients.len() <= 256 * 1024,
            "Vault search headers too large"
        );
        Ok(Self {
            date_ms,
            subject,
            sender,
            recipients,
            body,
            protected,
            has_attachment: !hashes.is_empty(),
            attachment_hashes: serde_json::to_string(&hashes)?,
        })
    }

    fn indexed(&self) -> (String, String, String, String) {
        (
            fold(&self.subject),
            fold(&self.sender),
            fold(&self.recipients),
            fold(&self.body),
        )
    }
}

async fn archive_one(conn: &mut SqliteConnection, record: &VaultMessageRecord) -> Result<()> {
    ensure!(
        !record.folder.is_empty() && !record.uid.is_empty() && record.generation >= 0,
        "Invalid vault location"
    );
    let raw = &record.raw_rfc822;
    let fields = Projection::parse(raw)?;
    let digest = Sha256::digest(raw).to_vec();
    let inserted: Option<i64> = sqlx::query_scalar(
        "INSERT INTO vault_messages(raw_sha256,size_bytes,date_ms,subject,sender,recipients,
                                    body,protected,has_attachment,attachment_hashes)
         VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(raw_sha256) DO NOTHING RETURNING id",
    )
    .bind(&digest)
    .bind(raw.len() as i64)
    .bind(fields.date_ms)
    .bind(&fields.subject)
    .bind(&fields.sender)
    .bind(&fields.recipients)
    .bind(&fields.body)
    .bind(fields.protected)
    .bind(fields.has_attachment)
    .bind(&fields.attachment_hashes)
    .fetch_optional(&mut *conn)
    .await?;
    let id = if let Some(id) = inserted {
        for (seq, chunk) in raw.chunks(CHUNK_BYTES).enumerate() {
            sqlx::query("INSERT INTO vault_chunks(message_id,seq,bytes) VALUES(?,?,?)")
                .bind(id)
                .bind(seq as i64)
                .bind(chunk)
                .execute(&mut *conn)
                .await?;
        }
        let (subject, sender, recipients, body) = fields.indexed();
        sqlx::query(
            "INSERT INTO vault_messages_fts(rowid,subject,sender,recipients,body)
                     VALUES(?,?,?,?,?)",
        )
        .bind(id)
        .bind(subject)
        .bind(sender)
        .bind(recipients)
        .bind(body)
        .execute(&mut *conn)
        .await?;
        id
    } else {
        sqlx::query_scalar("SELECT id FROM vault_messages WHERE raw_sha256=?")
            .bind(digest)
            .fetch_one(&mut *conn)
            .await?
    };
    let added = sqlx::query(
        "INSERT INTO vault_locations(folder,generation,uid,message_id) VALUES(?,?,?,?)
         ON CONFLICT(folder,generation,uid) DO NOTHING",
    )
    .bind(&record.folder)
    .bind(record.generation)
    .bind(&record.uid)
    .bind(id)
    .execute(&mut *conn)
    .await?
    .rows_affected();
    if added == 0 {
        let previous: i64 = sqlx::query_scalar(
            "SELECT message_id FROM vault_locations WHERE folder=? AND generation=? AND uid=?",
        )
        .bind(&record.folder)
        .bind(record.generation)
        .bind(&record.uid)
        .fetch_one(&mut *conn)
        .await?;
        ensure!(
            previous == id,
            "Conflicting bytes for the same vault location"
        );
    }
    sqlx::query(
        "UPDATE vault_meta SET message_count=message_count+?,
                 location_count=location_count+?, raw_bytes=raw_bytes+? WHERE singleton=1",
    )
    .bind(i64::from(inserted.is_some()))
    .bind(added as i64)
    .bind(if inserted.is_some() {
        raw.len() as i64
    } else {
        0
    })
    .execute(conn)
    .await?;
    Ok(())
}

/// Atomic per batch. Retry an identical batch safely. The raw digest identifies
/// a message, so two different originals with the same Message-ID both survive.
pub async fn archive_messages_to_vault(
    pool: &SqlitePool,
    records: &[VaultMessageRecord],
) -> Result<()> {
    let mut tx = pool.begin().await?;
    require_encryption(&mut tx).await?;
    ensure!(!manifest(&mut tx).await?.sealed, "Vault is sealed");
    for record in records {
        archive_one(&mut tx, record).await?;
    }
    tx.commit().await?;
    Ok(())
}

fn phrase(value: &str, prefix: bool) -> Result<String> {
    ensure!(value.len() <= 4096, "Vault search phrase too long");
    let folded = fold(value);
    let escaped = folded.replace('"', "\"\"");
    let suffix = if prefix { " *" } else { "" };
    Ok(format!("\"{escaped}\"{suffix}"))
}

/// Dates use the half-open interval [since_ms, before_ms). A blank query
/// lists the newest messages. FTS syntax is always supplied by the engine.
pub async fn search_vault(
    pool: &SqlitePool,
    query: &VaultSearchQuery,
) -> Result<Vec<VaultSearchHit>> {
    let mut sql = QueryBuilder::<Sqlite>::new(
        "SELECT m.id,m.date_ms,m.subject,m.sender,m.recipients,m.size_bytes,m.protected,m.has_attachment
         FROM vault_messages m"
    );
    let mut terms = Vec::new();
    if !query.keywords.trim().is_empty() {
        terms.push(phrase(&query.keywords, query.prefix)?);
    }
    if let Some(sender) = query.sender.as_deref().filter(|s| !s.trim().is_empty()) {
        terms.push(format!("sender : {}", phrase(sender, false)?));
    }
    if terms.is_empty() {
        sql.push(" WHERE 1");
    } else {
        sql.push(" JOIN vault_messages_fts ON vault_messages_fts.rowid=m.id WHERE vault_messages_fts MATCH ")
            .push_bind(terms.join(" AND "));
    }
    if let Some(folder) = &query.folder {
        sql.push(" AND EXISTS(SELECT 1 FROM vault_locations WHERE message_id=m.id AND folder=")
            .push_bind(folder)
            .push(")");
    }
    if let Some(since) = query.since_ms {
        sql.push(" AND m.date_ms>=").push_bind(since);
    }
    if let Some(before) = query.before_ms {
        sql.push(" AND m.date_ms<").push_bind(before);
    }
    if let Some(has_attachment) = query.has_attachment {
        sql.push(" AND m.has_attachment=").push_bind(has_attachment);
    }
    if let Some((date, id)) = query.cursor {
        sql.push(" AND (m.date_ms,m.id)<(")
            .push_bind(date)
            .push(",")
            .push_bind(id)
            .push(")");
    }
    sql.push(" ORDER BY m.date_ms DESC,m.id DESC LIMIT 50");
    Ok(sql
        .build_query_as::<VaultSearchHit>()
        .fetch_all(pool)
        .await?)
}

#[derive(sqlx::FromRow)]
struct Original {
    id: i64,
    size_bytes: i64,
    raw_sha256: Vec<u8>,
}

impl Original {
    /// Reject gaps, truncation and excess bytes before extending the buffer.
    async fn read(&self, conn: &mut SqliteConnection) -> Result<Option<Vec<u8>>> {
        if !(1..=MAX_BYTES as i64).contains(&self.size_bytes) {
            return Ok(None);
        }
        let size = self.size_bytes as usize;
        let mut raw = Vec::with_capacity(size);
        let mut chunks = sqlx::query_as::<_, (i64, Vec<u8>)>(
            "SELECT seq,bytes FROM vault_chunks WHERE message_id=? ORDER BY seq",
        )
        .bind(self.id)
        .fetch(conn);
        let mut expected = 0;
        while let Some((seq, bytes)) = chunks.try_next().await? {
            if seq != expected
                || bytes.is_empty()
                || bytes.len() != CHUNK_BYTES.min(size - raw.len())
            {
                return Ok(None);
            }
            raw.extend_from_slice(&bytes);
            expected += 1;
        }
        if raw.len() != size || Sha256::digest(&raw)[..] != self.raw_sha256[..] {
            return Ok(None);
        }
        Ok(Some(raw))
    }

    async fn verify(&self, conn: &mut SqliteConnection) -> Result<bool> {
        let Some(raw) = self.read(conn).await? else {
            return Ok(false);
        };
        let Ok(expected) = Projection::parse(&raw) else {
            return Ok(false);
        };
        let stored: Projection = sqlx::query_as(
            "SELECT date_ms,subject,sender,recipients,body,protected,has_attachment,attachment_hashes
             FROM vault_messages WHERE id=?"
        ).bind(self.id).fetch_one(&mut *conn).await?;
        if expected != stored {
            return Ok(false);
        }
        let indexed: Option<(String, String, String, String)> = sqlx::query_as(
            "SELECT subject,sender,recipients,body FROM vault_messages_fts WHERE rowid=?",
        )
        .bind(self.id)
        .fetch_optional(conn)
        .await?;
        Ok(indexed == Some(expected.indexed()))
    }
}

/// Return the byte-for-byte original only after verifying its digest.
pub async fn read_vault_message(pool: &SqlitePool, id: i64) -> Result<Vec<u8>> {
    let mut tx = pool.begin().await?;
    let original: Original =
        sqlx::query_as("SELECT id,size_bytes,raw_sha256 FROM vault_messages WHERE id=?")
            .bind(id)
            .fetch_one(&mut *tx)
            .await?;
    let raw = original
        .read(&mut tx)
        .await?
        .context("Corrupt vault message")?;
    tx.commit().await?;
    Ok(raw)
}

// Every accepted location is complete. Length framing keeps folder and UID
// boundaries unambiguous even when they contain arbitrary UTF-8 delimiters.
async fn inventory(conn: &mut SqliteConnection) -> Result<(i64, Vec<u8>)> {
    let mut rows = sqlx::query_as::<_, (String, String, i64, Vec<u8>)>(
        "SELECT l.folder,l.uid,l.generation,m.raw_sha256 FROM vault_locations l
         JOIN vault_messages m ON m.id=l.message_id ORDER BY l.ordinal",
    )
    .fetch(conn);
    let mut count = 0;
    let mut hash = Sha256::new();
    while let Some((folder, uid, generation, digest)) = rows.try_next().await? {
        for field in [folder, uid] {
            hash.update((field.len() as u64).to_be_bytes());
            hash.update(field.as_bytes());
        }
        hash.update(generation.to_be_bytes());
        hash.update(b"complete");
        hash.update(digest);
        count += 1;
    }
    Ok((count, hash.finalize().to_vec()))
}

/// Verify a single snapshot with at most one original in memory. Structural
/// database errors abort verification. Logical mismatches count once per mail.
pub async fn verify_vault_integrity(pool: &SqlitePool) -> Result<VaultIntegrityReport> {
    let mut tx = pool.begin().await?;
    let encrypted = require_encryption(&mut tx).await?;
    check_schema(&mut tx).await?;
    let meta = manifest(&mut tx).await?;
    if encrypted {
        ensure!(
            sqlx::query("PRAGMA cipher_integrity_check")
                .persistent(false)
                .fetch_optional(&mut *tx)
                .await?
                .is_none(),
            "Vault page authentication failed"
        );
    }
    let check: String = sqlx::query_scalar("PRAGMA integrity_check(1)")
        .fetch_one(&mut *tx)
        .await?;
    ensure!(check == "ok", "Vault database integrity check failed");
    ensure!(
        sqlx::query("PRAGMA foreign_key_check")
            .fetch_optional(&mut *tx)
            .await?
            .is_none(),
        "Broken vault references"
    );

    let mut report = VaultIntegrityReport::default();
    let mut last_id = 0;
    let mut bytes = 0;
    loop {
        let page: Vec<Original> = sqlx::query_as(
            "SELECT id,size_bytes,raw_sha256 FROM vault_messages WHERE id>? ORDER BY id LIMIT 256",
        )
        .bind(last_id)
        .fetch_all(&mut *tx)
        .await?;
        if page.is_empty() {
            break;
        }
        for original in page {
            last_id = original.id;
            bytes += original.size_bytes;
            if original.verify(&mut tx).await? {
                report.intact += 1;
            } else {
                report.corrupted += 1;
            }
        }
    }
    let (locations, hash) = inventory(&mut tx).await?;
    let consistent: bool = sqlx::query_scalar(
        "SELECT (SELECT count(*) FROM vault_messages_fts) = ?
            AND NOT EXISTS (SELECT 1 FROM vault_messages m WHERE NOT EXISTS
                (SELECT 1 FROM vault_locations l WHERE l.message_id=m.id))",
    )
    .bind(meta.message_count)
    .fetch_one(&mut *tx)
    .await?;
    report.inventory_matches = consistent
        && report.intact + report.corrupted == meta.message_count
        && meta.raw_bytes == bytes
        && locations == meta.location_count
        && meta.inventory_hash.is_none_or(|expected| expected == hash);
    tx.commit().await?;
    Ok(report)
}

async fn seal(pool: &SqlitePool) -> Result<()> {
    let mut tx = pool.begin().await?;
    let (_, hash) = inventory(&mut tx).await?;
    sqlx::query("INSERT INTO vault_messages_fts(vault_messages_fts) VALUES('integrity-check')")
        .execute(&mut *tx)
        .await?;
    let result = sqlx::query(
        "UPDATE vault_meta SET sealed=1,inventory_hash=? WHERE singleton=1 AND sealed=0",
    )
    .bind(hash)
    .execute(&mut *tx)
    .await?;
    ensure!(result.rows_affected() == 1, "Cannot seal vault");
    tx.commit().await?;
    Ok(())
}

/// Build privately beside the destination. Publish without overwriting only
/// after closing the writer and verifying through an independent reader.
pub async fn create_vault(
    path: &Path,
    passphrase: &str,
    records: impl IntoIterator<Item = VaultMessageRecord>,
) -> Result<ColdVaultManifest> {
    let dir = path
        .parent()
        .filter(|d| !d.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let temporary = tempfile::NamedTempFile::new_in(dir)?;
    let pool = connect_vault(temporary.path(), passphrase, false).await?;
    init_vault_schema(&pool).await?;
    let mut batch = Vec::new();
    let mut bytes = 0;
    for record in records {
        let size = record.raw_rfc822.len();
        ensure!(
            (1..=MAX_BYTES).contains(&size),
            "Invalid vault message size"
        );
        if !batch.is_empty() && (batch.len() == 500 || bytes + size > BATCH_BYTES) {
            archive_messages_to_vault(&pool, &batch).await?;
            batch.clear();
            bytes = 0;
        }
        bytes += size;
        batch.push(record);
    }
    archive_messages_to_vault(&pool, &batch).await?;
    drop(batch);
    seal(&pool).await?;
    pool.close().await;

    let reader = open_vault(temporary.path(), passphrase).await?;
    let report = verify_vault_integrity(&reader).await?;
    ensure!(
        report.corrupted == 0 && report.inventory_matches,
        "Vault verification failed"
    );
    let meta = {
        let mut conn = reader.acquire().await?;
        manifest(&mut conn).await?
    };
    reader.close().await;
    temporary.as_file().sync_all()?;
    temporary.persist_noclobber(path)?;
    #[cfg(unix)]
    std::fs::File::open(dir)?.sync_all()?;
    Ok(meta)
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn memory() -> Result<SqlitePool> {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await?;
        init_vault_schema(&pool).await?;
        Ok(pool)
    }

    fn message(uid: &str, body: &str) -> VaultMessageRecord {
        let raw = format!(
            "Date: Thu, 01 Jan 1970 00:00:01 +0000\r\n\
             Message-ID: <same@example.test>\r\n\
             From: Ali <ali@example.test>\r\n\
             To: Deniz <deniz@example.test>\r\n\
             Subject: =?UTF-8?Q?=C4=B0zin?=\r\n\
             MIME-Version: 1.0\r\n\
             Content-Type: text/plain; charset=utf-8\r\n\r\n{body}"
        );
        VaultMessageRecord {
            folder: "INBOX".into(),
            generation: 7,
            uid: uid.into(),
            raw_rfc822: raw.into_bytes(),
        }
    }

    fn with_attachment() -> VaultMessageRecord {
        let mut record = message("42", "");
        let raw = String::from_utf8(record.raw_rfc822).unwrap().replace(
            "text/plain; charset=utf-8\r\n\r\n",
            "multipart/mixed; boundary=v\r\n\r\n\
             --v\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nFatura\r\n\
             --v\r\nContent-Type: application/octet-stream\r\n\
             Content-Disposition: attachment; filename=test.bin\r\n\
             Content-Transfer-Encoding: base64\r\n\r\nYWJj\r\n--v--\r\n",
        );
        record.raw_rfc822 = raw.into_bytes();
        record
    }

    #[tokio::test]
    async fn schema_is_repeatable_and_rejects_foreign_databases() -> Result<()> {
        let pool = memory().await?;
        init_vault_schema(&pool).await?;
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM vault_meta WHERE format=1")
            .fetch_one(&pool)
            .await?;
        assert_eq!(count, 1);
        let report = verify_vault_integrity(&pool).await?;
        assert_eq!((report.intact, report.corrupted), (0, 0));
        assert!(report.inventory_matches);
        sqlx::query("CREATE TABLE unrelated(x)")
            .execute(&pool)
            .await?;
        assert!(init_vault_schema(&pool).await.is_err());
        Ok(())
    }

    #[tokio::test]
    async fn plaintext_file_is_rejected_before_schema_creation() -> Result<()> {
        let file = tempfile::NamedTempFile::new()?;
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(SqliteConnectOptions::new().filename(file.path()))
            .await?;
        assert!(init_vault_schema(&pool).await.is_err());
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM sqlite_schema")
            .fetch_one(&pool)
            .await?;
        assert_eq!(count, 0);
        pool.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn chunk_boundaries_preserve_bytes_and_gaps_fail_closed() -> Result<()> {
        let pool = memory().await?;
        let record = message("1", &"a ".repeat(CHUNK_BYTES / 2));
        archive_messages_to_vault(&pool, std::slice::from_ref(&record)).await?;
        assert_eq!(read_vault_message(&pool, 1).await?, record.raw_rfc822);
        sqlx::query("UPDATE vault_chunks SET seq=2 WHERE seq=1")
            .execute(&pool)
            .await?;
        assert!(read_vault_message(&pool, 1).await.is_err());
        assert_eq!(verify_vault_integrity(&pool).await?.corrupted, 1);
        Ok(())
    }

    #[tokio::test]
    async fn archive_round_trip_hashes_original_and_decoded_attachment() -> Result<()> {
        let pool = memory().await?;
        let record = with_attachment();
        archive_messages_to_vault(&pool, std::slice::from_ref(&record)).await?;
        let hits = search_vault(&pool, &VaultSearchQuery::default()).await?;
        assert_eq!(hits.len(), 1);
        assert!(hits[0].has_attachment);
        assert_eq!(
            read_vault_message(&pool, hits[0].id).await?,
            record.raw_rfc822
        );
        let (hash, attachments): (Vec<u8>, String) =
            sqlx::query_as("SELECT raw_sha256,attachment_hashes FROM vault_messages")
                .fetch_one(&pool)
                .await?;
        assert_eq!(hash, Sha256::digest(&record.raw_rfc822).to_vec());
        assert_eq!(
            attachments,
            r#"["ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"]"#
        );
        let report = verify_vault_integrity(&pool).await?;
        assert_eq!((report.intact, report.corrupted), (1, 0));
        assert!(report.inventory_matches);
        Ok(())
    }

    #[tokio::test]
    async fn retries_deduplicate_by_bytes_and_preserve_locations() -> Result<()> {
        let pool = memory().await?;
        let mut copy = message("1", "first");
        copy.folder = "Archive".into();
        let records = [message("1", "first"), copy, message("2", "second")];
        for _ in 0..2 {
            archive_messages_to_vault(&pool, &records).await?;
        }
        let hits = search_vault(&pool, &VaultSearchQuery::default()).await?;
        assert_eq!(hits.len(), 2);
        assert!(hits[0].id > hits[1].id);
        let page = VaultSearchQuery {
            folder: Some("Archive".into()),
            cursor: Some((hits[0].date_ms, hits[0].id)),
            ..Default::default()
        };
        assert_eq!(search_vault(&pool, &page).await?.len(), 1);
        let conflicts = [message("3", "another"), message("1", "changed")];
        assert!(archive_messages_to_vault(&pool, &conflicts).await.is_err());
        let counts: (i64, i64) =
            sqlx::query_as("SELECT message_count,location_count FROM vault_meta")
                .fetch_one(&pool)
                .await?;
        assert_eq!(counts, (2, 3));
        seal(&pool).await?;
        assert!(archive_messages_to_vault(&pool, &records).await.is_err());
        let report = verify_vault_integrity(&pool).await?;
        assert_eq!(report.intact, 2);
        assert!(report.inventory_matches);
        Ok(())
    }

    #[tokio::test]
    async fn turkish_search_quotes_operators_and_combines_filters() -> Result<()> {
        let pool = memory().await?;
        archive_messages_to_vault(
            &pool,
            &[
                message("1", "ÇAĞRI IŞIĞI GÖRÜŞTÜ I\u{307}ZMİR"),
                with_attachment(),
            ],
        )
        .await?;
        let mut query = VaultSearchQuery {
            sender: Some("ALI@example.test".into()),
            since_ms: Some(1000),
            before_ms: Some(1001),
            has_attachment: Some(false),
            ..Default::default()
        };
        for text in [
            "cagri isigi",
            "çağrı ışığı",
            "gorustu",
            "İzmir",
            "izin",
            "ÇAĞRI\0IŞIĞI",
        ] {
            query.keywords = text.into();
            let hits = search_vault(&pool, &query).await?;
            assert_eq!(hits.len(), 1, "{text}");
            assert_eq!(hits[0].subject, "İzin");
        }
        query.keywords = "cagri isi".into();
        assert!(search_vault(&pool, &query).await?.is_empty());
        query.prefix = true;
        assert_eq!(search_vault(&pool, &query).await?.len(), 1);
        for text in ["missing\" OR \"izin", "body:izmir", "***", "NEAR(izin)"] {
            query.keywords = text.into();
            assert!(search_vault(&pool, &query).await?.is_empty());
        }
        query.keywords.clear();
        query.has_attachment = Some(true);
        assert_eq!(search_vault(&pool, &query).await?.len(), 1);
        query.before_ms = Some(1000);
        assert!(search_vault(&pool, &query).await?.is_empty());
        query.before_ms = None;
        query.sender = Some("deniz@example.test".into());
        assert!(search_vault(&pool, &query).await?.is_empty());
        query.sender = None;
        assert_eq!(search_vault(&pool, &query).await?.len(), 1);
        Ok(())
    }

    #[tokio::test]
    async fn tampering_with_derived_or_original_data_is_detected() -> Result<()> {
        for change in [
            "UPDATE vault_messages SET body='forged' WHERE id=1",
            "UPDATE vault_messages SET attachment_hashes='[]' WHERE id=1",
            "UPDATE vault_chunks SET bytes=zeroblob(length(bytes)) WHERE message_id=1",
            "DELETE FROM vault_chunks WHERE message_id=1",
            "UPDATE vault_messages_fts SET body='forged' WHERE rowid=1",
        ] {
            let pool = memory().await?;
            archive_messages_to_vault(&pool, &[with_attachment(), message("2", "intact")]).await?;
            sqlx::query(change).execute(&pool).await?;
            let report = verify_vault_integrity(&pool).await?;
            assert_eq!((report.intact, report.corrupted), (1, 1), "{change}");
        }
        Ok(())
    }

    #[tokio::test]
    async fn protected_text_is_excluded_and_location_changes_break_the_seal() -> Result<()> {
        let pool = memory().await?;
        archive_messages_to_vault(
            &pool,
            &[message("1", "-----BEGIN PGP MESSAGE-----\nsecret")],
        )
        .await?;
        seal(&pool).await?;
        let query = VaultSearchQuery {
            keywords: "secret".into(),
            ..Default::default()
        };
        assert!(search_vault(&pool, &query).await?.is_empty());
        sqlx::query("UPDATE vault_locations SET uid='other'")
            .execute(&pool)
            .await?;
        assert!(!verify_vault_integrity(&pool).await?.inventory_matches);
        Ok(())
    }

    #[tokio::test]
    async fn encrypted_file_requires_key_reopens_read_only_and_never_overwrites() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("archive.guvercin-vault");
        let password = "test vault passphrase";
        let meta = create_vault(&path, password, [with_attachment()]).await?;
        assert!(meta.sealed);
        assert_eq!(meta.message_count, 1);
        assert!(!std::fs::read(&path)?.starts_with(b"SQLite format 3"));
        assert!(open_vault(&path, "incorrect password").await.is_err());
        assert!(create_vault(&path, password, []).await.is_err());
        let reader = open_vault(&path, password).await?;
        assert_eq!(verify_vault_integrity(&reader).await?.intact, 1);
        assert!(sqlx::query("UPDATE vault_messages SET body='changed'")
            .execute(&reader)
            .await
            .is_err());
        reader.close().await;
        Ok(())
    }
}
