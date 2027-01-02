//! Multi-archive catalog, separate from standalone format-1 vault files.
//! SQLCipher protects whole pages (including FTS and blobs). SHA-256 checks
//! consistency, not authenticity. Pass restored records to cold_vault for export.

use crate::cold_vault::{VaultIntegrityReport, VaultMessageRecord};
use anyhow::{ensure, Result};
use mailparse::MailHeaderMap;
use rusqlite::{params, Connection, OptionalExtension};
use sha2::{Digest, Sha256};

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS cold_vault_archives(
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 source_id TEXT NOT NULL CHECK(length(source_id)>0),
 created_ms INTEGER NOT NULL,
 encryption TEXT NOT NULL CHECK(encryption IN ('sqlcipher-4','memory')),
 message_count INTEGER NOT NULL CHECK(message_count>0),
 raw_bytes INTEGER NOT NULL DEFAULT 0,
 inventory_hash BLOB CHECK(length(inventory_hash)=32)
) STRICT;
CREATE INDEX IF NOT EXISTS cold_vault_source ON cold_vault_archives(source_id,created_ms DESC);
CREATE TABLE IF NOT EXISTS cold_vault_entries(
 id INTEGER PRIMARY KEY,
 archive_id INTEGER NOT NULL REFERENCES cold_vault_archives(id) ON DELETE CASCADE,
 folder TEXT NOT NULL CHECK(length(folder)>0),
 generation INTEGER NOT NULL CHECK(generation>=0),
 uid TEXT NOT NULL CHECK(length(uid)>0),
 subject TEXT NOT NULL, sender TEXT NOT NULL,
 sha256 BLOB NOT NULL CHECK(length(sha256)=32),
 size_bytes INTEGER NOT NULL CHECK(size_bytes BETWEEN 1 AND 67108864),
 raw_rfc822 BLOB NOT NULL,
 UNIQUE(archive_id,folder,generation,uid)
) STRICT;
CREATE INDEX IF NOT EXISTS cold_vault_digest ON cold_vault_entries(archive_id,sha256);
CREATE VIRTUAL TABLE IF NOT EXISTS cold_vault_fts USING fts5(subject,sender);
CREATE TRIGGER IF NOT EXISTS cold_vault_insert AFTER INSERT ON cold_vault_entries BEGIN
 INSERT INTO cold_vault_fts(rowid,subject,sender) VALUES(new.id,new.subject,new.sender);
END;
CREATE TRIGGER IF NOT EXISTS cold_vault_remove AFTER DELETE ON cold_vault_entries BEGIN
 DELETE FROM cold_vault_fts WHERE rowid=old.id;
END;
"#;

#[derive(Debug)]
pub struct Archive {
    pub id: i64,
    pub source_id: String,
    pub created_ms: i64,
    pub encryption: String,
    pub message_count: i64,
    pub raw_bytes: i64,
}

pub struct ColdVaultStore {
    db: Connection,
    encryption: &'static str,
}

// Length-prefix variable fields to bind each original to its exact location.
fn accumulate(hash: &mut Sha256, record: &VaultMessageRecord, digest: &[u8]) {
    for field in [&record.folder, &record.uid] {
        hash.update((field.len() as u64).to_be_bytes());
        hash.update(field.as_bytes());
    }
    hash.update(record.generation.to_be_bytes());
    hash.update(digest);
}

impl ColdVaultStore {
    /// Take ownership of a dedicated, already keyed connection. Only private
    /// memory databases may omit SQLCipher. Never change the host user_version.
    pub fn migrate(mut db: Connection) -> Result<Self> {
        let path: String = db.query_row(
            "SELECT file FROM pragma_database_list WHERE name='main'",
            [],
            |r| r.get(0),
        )?;
        let encryption = if path.is_empty() {
            "memory"
        } else {
            let version: Option<String> = db
                .query_row("PRAGMA cipher_version", [], |r| r.get(0))
                .optional()?;
            let page: Option<String> = db
                .query_row("PRAGMA cipher_page_size", [], |r| r.get(0))
                .optional()?;
            ensure!(
                version.is_some_and(|s| s.starts_with("4.")) && page.as_deref() == Some("4096"),
                "Expected keyed SQLCipher 4"
            );
            "sqlcipher-4"
        };
        db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY;")?;
        ensure!(
            db.query_row("PRAGMA foreign_keys", [], |r| r.get::<_, bool>(0))?,
            "Foreign keys disabled"
        );
        let tx = db.transaction()?;
        tx.execute_batch(SCHEMA)?;
        tx.commit()?;
        Ok(Self { db, encryption })
    }

    pub fn archive(
        &mut self,
        source: &str,
        created_ms: i64,
        records: &[VaultMessageRecord],
    ) -> Result<i64> {
        ensure!(!records.is_empty(), "Empty archive");
        let tx = self.db.transaction()?;
        tx.execute(
            "INSERT INTO cold_vault_archives(source_id,created_ms,encryption,message_count)
               VALUES(?,?,?,?)",
            params![source, created_ms, self.encryption, records.len() as i64],
        )?;
        let id = tx.last_insert_rowid();
        let mut inventory = Sha256::new();
        let mut bytes = 0i64;
        for record in records {
            let raw = &record.raw_rfc822;
            ensure!((1..=67108864).contains(&raw.len()), "Invalid message size");
            let (headers, _) = mailparse::parse_headers(raw)?;
            let header = |key: &str| headers.get_first_value(key).unwrap_or_default();
            chrono::DateTime::parse_from_rfc2822(&header("Date"))?;
            let digest = Sha256::digest(raw);
            accumulate(&mut inventory, record, &digest);
            bytes += raw.len() as i64;
            tx.execute(
                "INSERT INTO cold_vault_entries(archive_id,folder,generation,uid,
              subject,sender,sha256,size_bytes,raw_rfc822)
               VALUES(?,?,?,?,?,?,?,?,?)",
                params![
                    id,
                    record.folder,
                    record.generation,
                    record.uid,
                    header("Subject"),
                    header("From"),
                    &digest[..],
                    raw.len() as i64,
                    raw
                ],
            )?;
        }
        tx.execute(
            "UPDATE cold_vault_archives SET raw_bytes=?,inventory_hash=? WHERE id=?",
            params![bytes, &inventory.finalize()[..], id],
        )?;
        tx.commit()?;
        Ok(id)
    }

    pub fn list(&self) -> Result<Vec<Archive>> {
        let mut stmt = self.db.prepare(
            "SELECT id,source_id,created_ms,encryption,message_count,raw_bytes
               FROM cold_vault_archives ORDER BY created_ms DESC,id DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(Archive {
                id: r.get(0)?,
                source_id: r.get(1)?,
                created_ms: r.get(2)?,
                encryption: r.get(3)?,
                message_count: r.get(4)?,
                raw_bytes: r.get(5)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Literal phrase search returns entry IDs only, without reading message blobs.
    pub fn search(&self, id: i64, phrase: &str) -> Result<Vec<i64>> {
        ensure!(
            !phrase.trim().is_empty() && !phrase.contains('\0'),
            "Invalid search"
        );
        let query = format!("\"{}\"", phrase.replace('"', "\"\""));
        let mut stmt = self.db.prepare(
            "SELECT e.id
               FROM cold_vault_fts
               JOIN cold_vault_entries e ON e.id=cold_vault_fts.rowid
               WHERE cold_vault_fts MATCH ? AND e.archive_id=? ORDER BY e.id",
        )?;
        let rows = stmt.query_map(params![query, id], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn verify(&mut self, id: i64) -> Result<VaultIntegrityReport> {
        self.scan(id, |_| {})
    }

    pub fn restore(&mut self, id: i64) -> Result<Vec<VaultMessageRecord>> {
        let mut records = Vec::new();
        let report = self.scan(id, |record| records.push(record))?;
        ensure!(
            report.inventory_matches && report.corrupted == 0,
            "Damaged archive"
        );
        Ok(records)
    }

    // Check and restore in a single snapshot, streaming one record at a time for verify.
    fn scan(
        &mut self,
        id: i64,
        mut accept: impl FnMut(VaultMessageRecord),
    ) -> Result<VaultIntegrityReport> {
        let tx = self.db.transaction()?;
        let (count, size, expected, mode): (i64, i64, Vec<u8>, String) = tx.query_row(
            "SELECT message_count,raw_bytes,inventory_hash,encryption
               FROM cold_vault_archives
               WHERE id=?",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?;
        let mut report = VaultIntegrityReport::default();
        let mut inventory = Sha256::new();
        let mut bytes = 0i64;
        {
            let mut stmt = tx.prepare(
                "SELECT folder,generation,uid,raw_rfc822,sha256,size_bytes
               FROM cold_vault_entries
               WHERE archive_id=? ORDER BY id",
            )?;
            let mut rows = stmt.query([id])?;
            while let Some(row) = rows.next()? {
                let record = VaultMessageRecord {
                    folder: row.get(0)?,
                    generation: row.get(1)?,
                    uid: row.get(2)?,
                    raw_rfc822: row.get(3)?,
                };
                let digest = Sha256::digest(&record.raw_rfc822);
                let len = record.raw_rfc822.len() as i64;
                bytes += len;
                accumulate(&mut inventory, &record, &digest);
                if row.get::<_, Vec<u8>>(4)? == digest[..] && row.get::<_, i64>(5)? == len {
                    report.intact += 1;
                    accept(record);
                } else {
                    report.corrupted += 1;
                }
            }
        }
        report.inventory_matches = mode == self.encryption
            && report.intact + report.corrupted == count
            && bytes == size
            && expected == inventory.finalize()[..];
        tx.commit()?;
        Ok(report)
    }

    pub fn delete(&mut self, id: i64) -> Result<bool> {
        // SQLite includes cascades and FTS triggers in this statement's transaction.
        Ok(self
            .db
            .execute("DELETE FROM cold_vault_archives WHERE id=?", [id])?
            == 1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn store() -> ColdVaultStore {
        ColdVaultStore::migrate(Connection::open_in_memory().unwrap()).unwrap()
    }
    fn message(uid: &str) -> VaultMessageRecord {
        let raw = b"Date: Tue, 2 Jan 2024 10:00:00 +0000\r\nSubject: Quarterly Report\r\nFrom: Ada <ada@example.org>\r\n\r\nsecret\xff".to_vec();
        VaultMessageRecord {
            folder: "Inbox".into(),
            generation: 7,
            uid: uid.into(),
            raw_rfc822: raw,
        }
    }
    #[test]
    fn migration_roundtrip_and_search() -> Result<()> {
        let mut s = store();
        let id = s.archive("a", 1, &[message("1"), message("2")])?;
        let mut s = ColdVaultStore::migrate(s.db)?;
        let other = s.archive("b", 2, &[message("1")])?;
        let list = s.list()?;
        assert_eq!(list[0].id, other);
        assert_eq!(list[1].message_count, 2);
        assert_eq!(list[1].raw_bytes, 2 * message("1").raw_rfc822.len() as i64);
        assert_eq!(s.search(id, "Quarterly Report")?.len(), 2);
        assert_eq!(s.search(other, "Ada")?.len(), 1);
        assert!(s.search(id, "secret")?.is_empty());
        assert!(s.search(id, "Ada OR Report")?.is_empty());
        assert_eq!(s.verify(id)?.intact, 2);
        let rows = s.restore(id)?;
        assert_eq!(rows[1].uid, "2");
        assert_eq!(rows[1].generation, 7);
        assert_eq!(rows[1].raw_rfc822, message("2").raw_rfc822);
        Ok(())
    }
    #[test]
    fn failed_batch_rolls_back_every_table() -> Result<()> {
        let mut s = store();
        assert!(s.archive("a", 0, &[]).is_err());
        assert!(s.archive("a", 0, &[message("1"), message("1")]).is_err());
        let mut bad = message("2");
        bad.raw_rfc822.clear();
        assert!(s.archive("a", 0, &[message("1"), bad]).is_err());
        assert!(s.list()?.is_empty());
        assert_eq!(
            s.db.query_row("SELECT count(*) FROM cold_vault_fts", [], |r| r
                .get::<_, i64>(0))?,
            0
        );
        Ok(())
    }
    #[test]
    fn corruption_never_returns_partial_restore() -> Result<()> {
        for sql in [
            "UPDATE cold_vault_entries SET raw_rfc822=x'00' WHERE id=2",
            "UPDATE cold_vault_entries SET sha256=zeroblob(32) WHERE id=2",
            "DELETE FROM cold_vault_entries WHERE id=2",
            "UPDATE cold_vault_entries SET uid='3' WHERE id=2",
            "UPDATE cold_vault_archives SET raw_bytes=1",
        ] {
            let mut s = store();
            let id = s.archive("a", 0, &[message("1"), message("2")])?;
            s.db.execute(sql, [])?;
            let report = s.verify(id)?;
            assert!(report.corrupted > 0 || !report.inventory_matches);
            assert!(s.restore(id).is_err());
        }
        Ok(())
    }
    #[test]
    fn delete_is_scoped_and_cascades() -> Result<()> {
        let mut s = store();
        let id = s.archive("a", 0, &[message("1")])?;
        let keep = s.archive("b", 0, &[message("1")])?;
        assert!(s.delete(id)?);
        assert!(!s.delete(id)?);
        assert!(s.verify(id).is_err());
        assert!(s.restore(id).is_err());
        assert_eq!(s.restore(keep)?.len(), 1);
        assert_eq!(
            s.db.query_row("SELECT count(*) FROM cold_vault_fts", [], |r| r
                .get::<_, i64>(0))?,
            1
        );
        Ok(())
    }
}
