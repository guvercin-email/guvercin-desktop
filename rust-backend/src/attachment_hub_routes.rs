//! Stateless attachment reports over caller-supplied metadata. No file access.

use std::{collections::BTreeMap, sync::Arc};

use axum::{extract::DefaultBodyLimit, routing::post, Json, Router};
use serde::{Deserialize, Serialize};

use crate::{error::AppError, mail_routes::MailAppState};

pub fn routes() -> Router<Arc<MailAppState>> {
    Router::new()
        .route("/api/attachments/index/summarize", post(summarize))
        .route("/api/attachments/index/duplicates", post(duplicates))
        .layer(DefaultBodyLimit::max(2 * 1024 * 1024))
}

#[derive(Deserialize)]
struct IndexRequest {
    attachments: Vec<Attachment>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Attachment {
    filename: String,
    #[serde(alias = "content_type", alias = "contentType", alias = "mime_type")]
    mime_type: Option<String>,
    #[serde(alias = "size_bytes")]
    size_bytes: u64,
    sha256: Option<String>,
}

// Prefer specific MIME information. Generic types like text/plain and
// application/octet-stream often accompany source files and binary downloads.
fn category(filename: &str, mime: &str) -> &'static str {
    let mime = mime
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    match mime.as_str() {
        "application/pdf" => "pdf",
        "text/calendar" | "application/ics" | "application/ifb" => "calendar",
        "text/csv"
        | "text/tab-separated-values"
        | "application/vnd.ms-excel"
        | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        | "application/vnd.oasis.opendocument.spreadsheet" => "spreadsheet",
        "application/msword"
        | "application/rtf"
        | "text/rtf"
        | "application/vnd.ms-powerpoint"
        | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        | "application/vnd.openxmlformats-officedocument.presentationml.presentation"
        | "application/vnd.oasis.opendocument.text"
        | "application/vnd.oasis.opendocument.presentation" => "document",
        "application/zip"
        | "application/x-zip-compressed"
        | "application/gzip"
        | "application/x-tar"
        | "application/x-7z-compressed"
        | "application/vnd.rar"
        | "application/x-rar-compressed"
        | "application/x-bzip2"
        | "application/x-xz" => "archive",
        "application/json"
        | "application/xml"
        | "application/javascript"
        | "text/javascript"
        | "text/html"
        | "text/css"
        | "text/xml"
        | "application/yaml" => "code",
        m if m.starts_with("image/") => "image",
        m if m.starts_with("audio/") || m.starts_with("video/") => "media",
        m if m.starts_with("text/x-") => "code",
        _ => match filename
            .trim()
            .rsplit_once('.')
            .map(|(_, ext)| ext.to_ascii_lowercase())
            .as_deref()
        {
            Some("pdf") => "pdf",
            Some(
                "jpg" | "jpeg" | "png" | "gif" | "svg" | "webp" | "bmp" | "tif" | "tiff" | "heic"
                | "avif" | "ico",
            ) => "image",
            Some(
                "doc" | "docx" | "docm" | "ppt" | "pptx" | "odt" | "odp" | "rtf" | "txt" | "md"
                | "pages",
            ) => "document",
            Some("xls" | "xlsx" | "xlsm" | "csv" | "tsv" | "ods" | "numbers") => "spreadsheet",
            Some("zip" | "rar" | "tar" | "gz" | "tgz" | "7z" | "bz2" | "xz" | "zst") => "archive",
            Some("ics" | "ical" | "ifb" | "vcs") => "calendar",
            Some(
                "mp3" | "mp4" | "m4a" | "mov" | "avi" | "wav" | "ogg" | "flac" | "webm" | "mkv"
                | "aac",
            ) => "media",
            Some(
                "js" | "jsx" | "ts" | "tsx" | "rs" | "py" | "go" | "java" | "c" | "cpp" | "h"
                | "cs" | "rb" | "php" | "sh" | "sql" | "json" | "xml" | "html" | "css" | "yaml"
                | "yml" | "toml",
            ) => "code",
            _ if mime == "text/plain" => "document",
            _ => "other",
        },
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Summary {
    total_count: usize,
    total_bytes: u64,
    categories: BTreeMap<&'static str, Breakdown>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Breakdown {
    count: usize,
    bytes: u64,
    count_share_percent: f64,
    byte_share_percent: f64,
}

fn add_bytes(total: &mut u64, bytes: u64) -> Result<(), AppError> {
    *total = total
        .checked_add(bytes)
        .ok_or_else(|| AppError::BadRequest("Attachment byte count overflow.".into()))?;
    Ok(())
}

async fn summarize(Json(request): Json<IndexRequest>) -> Result<Json<Summary>, AppError> {
    let mut summary = Summary {
        total_count: request.attachments.len(),
        total_bytes: 0,
        categories: BTreeMap::new(),
    };
    for item in request.attachments {
        add_bytes(&mut summary.total_bytes, item.size_bytes)?;
        let kind = category(
            &item.filename,
            item.mime_type.as_deref().unwrap_or_default(),
        );
        let entry = summary.categories.entry(kind).or_default();
        entry.count += 1;
        entry.bytes += item.size_bytes;
    }
    for entry in summary.categories.values_mut() {
        entry.count_share_percent = 100.0 * entry.count as f64 / summary.total_count as f64;
        if summary.total_bytes > 0 {
            entry.byte_share_percent = 100.0 * entry.bytes as f64 / summary.total_bytes as f64;
        }
    }
    Ok(Json(summary))
}

#[derive(Eq, PartialEq, Ord, PartialOrd, Serialize)]
#[serde(tag = "matchBy", rename_all = "camelCase")]
enum Key {
    Sha256 {
        sha256: String,
    },
    FilenameAndSize {
        filename: String,
        #[serde(rename = "sizeBytes")]
        size_bytes: u64,
    },
}

impl Attachment {
    fn key(&self) -> Result<Key, AppError> {
        if let Some(hash) = self
            .sha256
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(AppError::BadRequest(
                    "sha256 must contain 64 hexadecimal digits.".into(),
                ));
            }
            return Ok(Key::Sha256 {
                sha256: hash.to_ascii_lowercase(),
            });
        }
        let filename = self
            .filename
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase();
        if filename.is_empty() {
            return Err(AppError::BadRequest(
                "A filename is required without sha256.".into(),
            ));
        }
        Ok(Key::FilenameAndSize {
            filename,
            size_bytes: self.size_bytes,
        })
    }
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct DuplicateReport {
    groups: Vec<Group>,
    duplicate_count: usize,
    reclaimable_bytes: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Group {
    #[serde(flatten)]
    key: Key,
    // Zero-based request positions, first copy retained.
    indices: Vec<usize>,
    reclaimable_bytes: u64,
}

async fn duplicates(Json(request): Json<IndexRequest>) -> Result<Json<DuplicateReport>, AppError> {
    let mut buckets = BTreeMap::<Key, Vec<usize>>::new();
    for (index, item) in request.attachments.iter().enumerate() {
        buckets.entry(item.key()?).or_default().push(index);
    }
    let mut report = DuplicateReport::default();
    for (key, indices) in buckets {
        if indices.len() < 2 {
            continue;
        }
        let size = request.attachments[indices[0]].size_bytes;
        let mut reclaimable_bytes = 0;
        for &index in &indices[1..] {
            if request.attachments[index].size_bytes != size {
                return Err(AppError::BadRequest(
                    "Inconsistent sizes for the same sha256.".into(),
                ));
            }
            add_bytes(&mut reclaimable_bytes, size)?;
        }
        add_bytes(&mut report.reclaimable_bytes, reclaimable_bytes)?;
        report.duplicate_count += indices.len() - 1;
        report.groups.push(Group {
            key,
            indices,
            reclaimable_bytes,
        });
    }
    Ok(Json(report))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn request(items: Value) -> Json<IndexRequest> {
        Json(serde_json::from_value(json!({"attachments": items})).unwrap())
    }

    #[test]
    fn classifies_by_extension_and_by_mime_alone() {
        for (name, mime, expected) in [
            ("a.PDF ", "Application/PDF; version=1.7", "pdf"),
            ("a.jpeg", "image/png", "image"),
            ("a.docx", "application/msword", "document"),
            ("a.ods", "text/csv", "spreadsheet"),
            ("a.tar.gz", "application/zip", "archive"),
            ("a.ics", "text/calendar", "calendar"),
            ("a.mp4", "audio/mpeg", "media"),
            ("a.rs", "application/json", "code"),
            ("a.bin", "application/octet-stream", "other"),
        ] {
            assert_eq!(category(name, "application/octet-stream"), expected);
            assert_eq!(category("unnamed", mime), expected);
        }
        assert_eq!(category("a.pdf", " IMAGE/GIF ; charset=utf-8"), "image");
        assert_eq!(category("a.py", "text/plain"), "code");
        assert_eq!(category("pdf", ""), "other");
    }

    #[tokio::test]
    async fn shares_use_separate_denominators_and_accept_cached_fields() {
        let result = summarize(request(json!([
            {"filename":"a.pdf","sizeBytes":1},
            {"filename":"b","content_type":"application/pdf","size_bytes":2},
            {"filename":"c","mimeType":"video/mp4","sizeBytes":9},
            {"filename":"d","sizeBytes":0}
        ])))
        .await
        .unwrap()
        .0;
        let value = serde_json::to_value(result).unwrap();
        assert_eq!(value["totalCount"], 4);
        assert_eq!(value["totalBytes"], 12);
        assert_eq!(
            value["categories"]["pdf"],
            json!({
                "count":2,"bytes":3,"countSharePercent":50.0,"byteSharePercent":25.0
            })
        );
        assert_eq!(value["categories"]["media"]["byteSharePercent"], 75.0);
    }

    #[tokio::test]
    async fn empty_and_zero_byte_reports() {
        let empty = summarize(request(json!([]))).await.unwrap().0;
        assert_eq!(
            serde_json::to_value(empty).unwrap(),
            json!({"totalCount":0,"totalBytes":0,"categories":{}})
        );
        let items = json!([{"filename":"x","sizeBytes":0},{"filename":"X","sizeBytes":0}]);
        let summary = summarize(request(items.clone())).await.unwrap().0;
        assert_eq!(summary.categories["other"].byte_share_percent, 0.0);
        let report = duplicates(request(items)).await.unwrap().0;
        assert_eq!((report.duplicate_count, report.reclaimable_bytes), (1, 0));
        assert!(duplicates(request(json!([])))
            .await
            .unwrap()
            .0
            .groups
            .is_empty());
    }

    #[tokio::test]
    async fn hash_precedence_normalization_and_stable_group_order() {
        let hash = "ab".repeat(32);
        let items = json!([
            {"filename":" A  B.txt ","sizeBytes":5},
            {"filename":"a b.txt","sizeBytes":5,"sha256":hash.to_uppercase()},
            {"filename":"a b.txt","sizeBytes":5,"sha256":" "},
            {"filename":"a b.txt","sizeBytes":6},
            {"filename":"renamed","sizeBytes":5,"sha256":hash},
            {"filename":"a b.txt","sizeBytes":5,"sha256":"c".repeat(64)},
            {"filename":"a b.TXT","sizeBytes":5}
        ]);
        let report = duplicates(request(items)).await.unwrap().0;
        assert_eq!(
            serde_json::to_value(report).unwrap(),
            json!({
                "duplicateCount":3,"reclaimableBytes":15,
                "groups":[
                    {"matchBy":"sha256","sha256":hash,"indices":[1,4],"reclaimableBytes":5},
                    {"matchBy":"filenameAndSize","filename":"a b.txt","sizeBytes":5,"indices":[0,2,6],"reclaimableBytes":10}
                ]
            })
        );
    }

    #[tokio::test]
    async fn rejects_unusable_keys_and_conflicting_metadata() {
        for items in [
            json!([{"filename":" ","sizeBytes":1}]),
            json!([{"filename":"x","sizeBytes":1,"sha256":"ab"}]),
            json!([{"filename":"x","sizeBytes":1,"sha256":"g".repeat(64)}]),
            json!([{"filename":"x","sizeBytes":1,"sha256":"a".repeat(64)},
                   {"filename":"y","sizeBytes":2,"sha256":"a".repeat(64)}]),
        ] {
            assert!(matches!(
                duplicates(request(items)).await,
                Err(AppError::BadRequest(_))
            ));
        }
        assert!(serde_json::from_value::<IndexRequest>(
            json!({"attachments":[{"filename":"x","sizeBytes":-1}]})
        )
        .is_err());
    }

    #[tokio::test]
    async fn rejects_overflow_in_both_reports() {
        let item = json!({"filename":"big","sizeBytes":u64::MAX});
        let items = json!([item, item, item]);
        assert!(matches!(
            summarize(request(items.clone())).await,
            Err(AppError::BadRequest(_))
        ));
        assert!(matches!(
            duplicates(request(items)).await,
            Err(AppError::BadRequest(_))
        ));
    }
}
