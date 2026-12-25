use std::{
    collections::BTreeMap,
    ffi::{OsStr, OsString},
    fs::File,
    io::{self, BufRead, BufReader, Read, Seek},
    path::{Component, Path as FilePath, PathBuf},
    sync::Arc,
};

use axum::{
    body::{Body, Bytes},
    extract::{DefaultBodyLimit, Path, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use futures_util::{stream, Stream, StreamExt};
use mailparse::MailHeaderMap;
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use tokio::io::AsyncWriteExt;

use crate::{
    db,
    error::AppError,
    imap_session,
    mail_models::mailbox_identity,
    mail_routes::MailAppState,
    mbox::{message_metadata, MboxFormat, MboxReader},
};

const MAX_IMPORT_BYTES: usize = 50 * 1024 * 1024;
const MAX_MBOX_UPLOAD_BYTES: u64 = 10 * 1024 * 1024 * 1024;
const MAX_REPORTED_ERRORS: usize = 25;

#[derive(Deserialize)]
struct ImportQuery {
    mailbox: Option<String>,
}

#[derive(Debug, Default, Serialize)]
struct ImportSummary {
    imported: usize,
    skipped_duplicates: usize,
    failed: usize,
    mailbox: String,
    errors: Vec<ImportError>,
}

#[derive(Debug, Serialize)]
struct ImportError {
    record: usize,
    message: &'static str,
}

impl ImportSummary {
    fn fail(&mut self, record: usize, message: &'static str) {
        self.failed += 1;
        if self.errors.len() < MAX_REPORTED_ERRORS {
            self.errors.push(ImportError { record, message });
        }
    }
}

fn read_headers(raw: &[u8]) -> Result<Vec<mailparse::MailHeader<'_>>, &'static str> {
    let malformed = "Invalid RFC 5322 message.";
    let (headers, body_start) = mailparse::parse_headers(raw).map_err(|_| malformed)?;
    // mailparse accepts colonless header lines. Reject them so an arbitrary
    // text file or damaged archive record cannot become a blank cache entry.
    let has_invalid_field = raw[..body_start]
        .split(|&byte| byte == b'\n')
        .map(|line| line.strip_suffix(b"\r").unwrap_or(line))
        .filter(|line| !line.is_empty() && !matches!(line[0], b' ' | b'\t'))
        .any(|line| !line.contains(&b':'));
    if headers.is_empty()
        || has_invalid_field
        || headers.iter().any(|header| {
            let key = header.get_key_ref();
            key.is_empty() || !key.bytes().all(|byte| matches!(byte, 33..=57 | 59..=126))
        })
    {
        return Err(malformed);
    }

    Ok(headers)
}

async fn import_records(
    pool: &SqlitePool,
    mailbox: &str,
    records: impl Stream<Item = io::Result<Bytes>>,
    is_mbox: bool,
) -> Result<ImportSummary, AppError> {
    let mut summary = ImportSummary {
        mailbox: mailbox.to_owned(),
        ..Default::default()
    };
    // Serialize the duplicate check and inserts with other cache writers.
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    // Keep the duplicate index in SQLite so the Rust process does not retain
    // every Message-ID in a large target mailbox.
    sqlx::query("CREATE TEMP TABLE import_message_ids (id TEXT PRIMARY KEY) WITHOUT ROWID")
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "INSERT OR IGNORE INTO import_message_ids
         SELECT TRIM(message_id) FROM local_mail_cache
         WHERE (folder = ? OR (? = 'INBOX' AND folder = 'INBOX' COLLATE NOCASE))
           AND message_id IS NOT NULL AND TRIM(message_id) != ''",
    )
    .bind(mailbox)
    .bind(mailbox)
    .execute(&mut *tx)
    .await?;

    let records = records.enumerate();
    futures_util::pin_mut!(records);
    while let Some((index, record)) = records.next().await {
        let raw = match record {
            Ok(raw) => raw,
            Err(err) => {
                let message = match (is_mbox, err.kind()) {
                    (true, io::ErrorKind::FileTooLarge) => "MBOX message exceeds 64 MiB.",
                    (true, io::ErrorKind::InvalidData) => "Missing MBOX envelope.",
                    (false, io::ErrorKind::UnexpectedEof) => "Invalid Apple Mail message.",
                    _ => return Err(AppError::db(sqlx::Error::Io(err), "mail import")),
                };
                summary.fail(index + 1, message);
                continue;
            }
        };
        let headers = match read_headers(&raw) {
            Ok(headers) => headers,
            Err(message) => {
                summary.fail(index + 1, message);
                continue;
            }
        };
        let parsed = match imap_session::parse_bounded_mime(&raw) {
            Ok(parsed) => parsed,
            Err(mailparse::MailParseError::Generic("Message has too many MIME parts.")) => {
                summary.fail(index + 1, "Message has too many MIME parts.");
                continue;
            }
            Err(_) => {
                summary.fail(index + 1, "Invalid RFC 5322 message.");
                continue;
            }
        };
        let value = |name| headers.get_first_value(name).unwrap_or_default();
        let message_id = value("Message-ID");
        let message_id = message_id.trim();
        if !message_id.is_empty()
            && sqlx::query("INSERT OR IGNORE INTO import_message_ids VALUES (?)")
                .bind(message_id)
                .execute(&mut *tx)
                .await?
                .rows_affected()
                == 0
        {
            summary.skipped_duplicates += 1;
            continue;
        }

        let content = imap_session::build_mail_content(String::new(), &parsed);
        let date_ms = mailparse::dateparse(&content.date)
            .ok()
            .and_then(|seconds| seconds.checked_mul(1000))
            .unwrap_or_default();
        let (seen, flagged, labels) = if is_mbox {
            let metadata = message_metadata(&headers);
            (
                metadata.seen,
                metadata.flagged,
                serde_json::to_string(&metadata.labels).expect("string labels serialize"),
            )
        } else {
            (true, false, "[]".into())
        };

        // Reserve a local UID namespace and use the cache table's monotonic
        // sequence so deleting imported mail never makes its UID reusable.
        sqlx::query(
            "INSERT INTO local_mail_cache (
                uid, folder, message_id, in_reply_to, references_value,
                sender_name, sender_address, recipient_to, subject, seen, flagged, labels_json,
                date_value, date_ms, size_bytes, content_type,
                cc_value, bcc_value, plain_body, html_body, raw_rfc822
            ) VALUES (
                'local-import-' || (COALESCE(
                    (SELECT seq FROM sqlite_sequence WHERE name = 'local_mail_cache'), 0
                ) + 1), ?, NULLIF(?, ''), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
            )",
        )
        .bind(mailbox)
        .bind(message_id)
        .bind(value("In-Reply-To"))
        .bind(value("References"))
        .bind(content.from_name)
        .bind(content.from_address)
        .bind(value("To"))
        .bind(content.subject)
        .bind(seen)
        .bind(flagged)
        .bind(labels)
        .bind(content.date)
        .bind(date_ms)
        .bind(raw.len() as i64)
        .bind(value("Content-Type"))
        .bind(content.cc)
        .bind(content.bcc)
        .bind(content.plain_body)
        .bind(content.html_body)
        .bind(raw.as_ref())
        .execute(&mut *tx)
        .await?;
        summary.imported += 1;
    }
    sqlx::query("DROP TABLE import_message_ids")
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(summary)
}

enum ImportSource {
    Mbox(File),
    Messages(Vec<io::Result<Bytes>>),
}

fn mbox_records(reader: impl BufRead + Send + 'static) -> impl Stream<Item = io::Result<Bytes>> {
    stream::unfold(
        Some(MboxReader::new(reader, MboxFormat::MboxRd)),
        |reader| async {
            let mut reader = reader?;
            match tokio::task::spawn_blocking(move || (reader.next(), reader)).await {
                Ok((record, reader)) => {
                    record.map(|record| (record.map(Bytes::from), Some(reader)))
                }
                Err(error) => Some((Err(io::Error::other(error)), None)),
            }
        },
    )
}

async fn import(
    pool: SqlitePool,
    query: ImportQuery,
    source: ImportSource,
) -> Result<Json<ImportSummary>, AppError> {
    let mailbox = query.mailbox.as_deref().map(str::trim).unwrap_or_default();
    let mailbox = if mailbox.is_empty() {
        "Imported"
    } else {
        mailbox
    };
    if mailbox.chars().count() > 255 || mailbox.chars().any(char::is_control) {
        return Err(AppError::BadRequest("Invalid target mailbox name.".into()));
    }
    let mailbox = mailbox_identity(mailbox);
    let summary = match source {
        ImportSource::Mbox(file) => {
            let records = mbox_records(BufReader::with_capacity(256 * 1024, file));
            import_records(&pool, mailbox, records, true).await?
        }
        ImportSource::Messages(records) => {
            import_records(&pool, mailbox, stream::iter(records), false).await?
        }
    };
    Ok(Json(summary))
}

async fn import_mbox(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Query(query): Query<ImportQuery>,
    body: Body,
) -> Result<Response, AppError> {
    let pool = db::get_existing_user_db_pool(&state._db, account_id).await?;
    let staging_error = |err| AppError::db(sqlx::Error::Io(err), "MBOX import tempfile");
    let file = tokio::task::spawn_blocking(tempfile::tempfile)
        .await
        .map_err(io::Error::other)
        .map_err(staging_error)?
        .map_err(staging_error)?;
    let mut file = tokio::fs::File::from_std(file);
    let mut upload = body.into_data_stream();
    let mut length = 0_u64;
    while let Some(chunk) = upload.next().await {
        let chunk =
            chunk.map_err(|_| AppError::BadRequest("Could not read MBOX upload.".into()))?;
        length = length.saturating_add(chunk.len() as u64);
        if length > MAX_MBOX_UPLOAD_BYTES {
            return Ok((
                StatusCode::PAYLOAD_TOO_LARGE,
                "The MBOX archive exceeds 10 GiB.",
            )
                .into_response());
        }
        file.write_all(&chunk).await.map_err(staging_error)?;
    }
    if length == 0 {
        return Err(AppError::BadRequest("The mail file is empty.".into()));
    }
    file.flush().await.map_err(staging_error)?;
    tokio::io::AsyncSeekExt::rewind(&mut file)
        .await
        .map_err(staging_error)?;
    Ok(
        import(pool, query, ImportSource::Mbox(file.into_std().await))
            .await?
            .into_response(),
    )
}

async fn import_eml(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Query(query): Query<ImportQuery>,
    body: Bytes,
) -> Result<Json<ImportSummary>, AppError> {
    if body.is_empty() {
        return Err(AppError::BadRequest("The mail file is empty.".into()));
    }
    let pool = db::get_existing_user_db_pool(&state._db, account_id).await?;
    import(pool, query, ImportSource::Messages(vec![Ok(body)])).await
}

const MAX_SCAN_DEPTH: usize = 24;
const MAX_SCAN_ENTRIES: usize = 16_000;
const MAX_DETECTED_ARCHIVES: usize = 200;

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Client {
    Thunderbird,
    AppleMail,
}

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Format {
    Mbox,
    Eml,
}

#[derive(Serialize)]
struct DetectedArchive {
    client: Client,
    label: String,
    path: PathBuf,
    size_bytes: u64,
    format: Format,
}

#[derive(Deserialize)]
struct LocalPathRequest {
    path: PathBuf,
    mailbox: Option<String>,
}

fn profile_roots(home: &FilePath) -> Vec<(PathBuf, Client)> {
    let mut roots = vec![
        (
            home.join("Library/Thunderbird/Profiles"),
            Client::Thunderbird,
        ),
        (home.join(".thunderbird"), Client::Thunderbird),
        (home.join("Library/Mail"), Client::AppleMail),
    ];
    if cfg!(windows) {
        if let Some(relative) = std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .and_then(|path| path.strip_prefix(home).ok().map(FilePath::to_owned))
            .filter(|path| normal_components(path))
        {
            roots.push((
                home.join(relative).join("Thunderbird/Profiles"),
                Client::Thunderbird,
            ));
        }
    }
    roots
}

fn normal_components(path: &FilePath) -> bool {
    path.components().all(|part| match part {
        Component::Normal(name) => {
            // Reject Windows alternate data streams and implicit normalization.
            !cfg!(windows)
                || !name.to_string_lossy().ends_with(['.', ' '])
                    && !name.to_string_lossy().contains(':')
        }
        _ => false,
    })
}

fn denied_path() -> io::Error {
    io::Error::new(
        io::ErrorKind::PermissionDenied,
        "Invalid local archive path.",
    )
}

struct Directory {
    file: File,
    #[cfg(windows)]
    path: PathBuf,
}

impl Directory {
    fn home(path: &FilePath) -> io::Result<Self> {
        #[cfg(windows)]
        let file = open_windows(path)?;
        #[cfg(windows)]
        return Self::new(file, path);
        #[cfg(not(windows))]
        {
            let root = FilePath::new("/");
            let relative = path.strip_prefix(root).map_err(|_| denied_path())?;
            if !normal_components(relative) {
                return Err(denied_path());
            }
            let mut dir = Self::new(File::open(root)?, root)?;
            for component in relative.iter() {
                dir = Self::new(dir.open(component)?, path)?;
            }
            Ok(dir)
        }
    }

    fn new(file: File, _path: &FilePath) -> io::Result<Self> {
        if !file.metadata()?.is_dir() {
            return Err(denied_path());
        }
        Ok(Self {
            file,
            #[cfg(windows)]
            path: _path.to_owned(),
        })
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    fn open(&self, name: &OsStr) -> io::Result<File> {
        use std::{
            ffi::{c_char, c_int, CString},
            os::{
                fd::{AsRawFd, FromRawFd},
                unix::ffi::OsStrExt,
            },
        };

        unsafe extern "C" {
            fn openat(dir: c_int, name: *const c_char, flags: c_int, ...) -> c_int;
        }
        #[cfg(target_os = "macos")]
        const FLAGS: c_int = 0x0100_0000 | 0x0100 | 0x0004; // CLOEXEC | NOFOLLOW | NONBLOCK
        #[cfg(all(target_os = "linux", any(target_arch = "arm", target_arch = "aarch64")))]
        const FLAGS: c_int = 0x80000 | 0x8000 | 0x800;
        #[cfg(all(
            target_os = "linux",
            not(any(target_arch = "arm", target_arch = "aarch64"))
        ))]
        const FLAGS: c_int = 0x80000 | 0x20000 | 0x800;

        let name = CString::new(name.as_bytes()).map_err(|_| denied_path())?;
        // The validated name is one component, and openat anchors it to the
        // already-open parent even if a profile is being renamed.
        let fd = unsafe { openat(self.file.as_raw_fd(), name.as_ptr(), FLAGS) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // A successful openat transfers ownership of this descriptor.
        Ok(unsafe { File::from_raw_fd(fd) })
    }

    #[cfg(windows)]
    fn open(&self, name: &OsStr) -> io::Result<File> {
        open_windows(&self.path.join(name))
    }

    #[cfg(target_os = "linux")]
    fn names(&self, limit: usize) -> io::Result<Vec<OsString>> {
        use std::os::fd::AsRawFd;
        directory_names(
            FilePath::new(&format!("/proc/self/fd/{}", self.file.as_raw_fd())),
            limit,
        )
    }

    #[cfg(windows)]
    fn names(&self, limit: usize) -> io::Result<Vec<OsString>> {
        // Keep the non-share-delete handle alive during enumeration.
        let _handle = &self.file;
        directory_names(&self.path, limit)
    }

    #[cfg(target_os = "macos")]
    fn names(&self, limit: usize) -> io::Result<Vec<OsString>> {
        use std::{
            ffi::{c_int, c_void},
            os::{
                fd::{AsRawFd, IntoRawFd},
                unix::ffi::OsStrExt,
            },
        };

        #[repr(C)]
        struct Dirent {
            inode: u64,
            offset: u64,
            record_length: u16,
            name_length: u16,
            kind: u8,
            name: [u8; 1024],
        }
        unsafe extern "C" {
            fn fdopendir(fd: c_int) -> *mut c_void;
            #[cfg_attr(target_arch = "x86_64", link_name = "readdir$INODE64")]
            fn readdir(dir: *mut c_void) -> *const Dirent;
            fn closedir(dir: *mut c_void) -> c_int;
        }

        let fd = self.file.try_clone()?;
        // fdopendir takes ownership only on success. Each readdir entry is
        // copied before advancing, and closedir releases the descriptor.
        let dir = unsafe { fdopendir(fd.as_raw_fd()) };
        if dir.is_null() {
            return Err(io::Error::last_os_error());
        }
        let _ = fd.into_raw_fd();
        let mut names = Vec::new();
        while names.len() < limit {
            let entry = unsafe { readdir(dir) };
            if entry.is_null() {
                break;
            }
            // A dirent may have a shorter record than the full struct.
            let len = usize::from(unsafe { (*entry).name_length }).min(1024);
            let name = unsafe {
                std::slice::from_raw_parts(std::ptr::addr_of!((*entry).name).cast::<u8>(), len)
            };
            if name != b"." && name != b".." {
                names.push(OsStr::from_bytes(name).to_owned());
            }
        }
        unsafe { closedir(dir) };
        Ok(names)
    }
}

#[cfg(any(windows, target_os = "linux"))]
fn directory_names(path: &FilePath, limit: usize) -> io::Result<Vec<OsString>> {
    std::fs::read_dir(path)?
        .take(limit)
        .map(|entry| entry.map(|entry| entry.file_name()))
        .collect()
}

#[cfg(windows)]
fn open_windows(path: &FilePath) -> io::Result<File> {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};

    let handle = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0x1 | 0x2) // Read/write sharing, without sharing rename or delete.
        .custom_flags(0x0200_0000 | 0x0020_0000) // BACKUP_SEMANTICS | OPEN_REPARSE_POINT
        .open(path)?;
    if handle.metadata()?.file_attributes() & 0x400 != 0 {
        return Err(denied_path()); // FILE_ATTRIBUTE_REPARSE_POINT includes junctions.
    }
    Ok(handle)
}

fn open_profile_path(home: &FilePath, path: &FilePath) -> io::Result<(Vec<Directory>, File)> {
    let relative = path.strip_prefix(home).map_err(|_| denied_path())?;
    if !normal_components(relative) {
        return Err(denied_path());
    }
    let mut parts = relative.iter().peekable();
    let mut parents = vec![Directory::home(home)?];
    let mut current = home.to_owned();
    while let Some(name) = parts.next() {
        let file = parents.last().expect("home directory").open(name)?;
        if parts.peek().is_none() {
            return Ok((parents, file));
        }
        current.push(name);
        parents.push(Directory::new(file, &current)?);
    }
    Err(denied_path())
}

fn extension_is(path: &FilePath, expected: &str) -> bool {
    path.extension()
        .and_then(OsStr::to_str)
        .is_some_and(|extension| extension.eq_ignore_ascii_case(expected))
}

fn archive_format(client: Client, relative: &FilePath) -> Option<Format> {
    let name = relative.file_name()?.to_str()?;
    if client == Client::Thunderbird {
        let in_mail_store = relative
            .iter()
            .nth(1)
            .is_some_and(|part| part == "Mail" || part == "ImapMail");
        return (relative.components().count() >= 2
            && !name.starts_with('.')
            && !extension_is(relative, "msf")
            && (in_mail_store
                || relative.extension().is_none()
                || extension_is(relative, "mbox")))
        .then_some(Format::Mbox);
    }
    if extension_is(relative, "emlx") || extension_is(relative, "eml") {
        return Some(Format::Eml);
    }
    (name == "mbox" || extension_is(relative, "mbox")).then_some(Format::Mbox)
}

fn walk_files(
    dir: &Directory,
    relative: &FilePath,
    remaining: &mut usize,
    visit: &mut impl FnMut(&FilePath, File, u64) -> io::Result<()>,
) -> io::Result<()> {
    if *remaining == 0 || relative.components().count() >= MAX_SCAN_DEPTH {
        return Ok(());
    }
    let mut names = dir.names(*remaining)?;
    names.sort_unstable();
    *remaining -= names.len();
    for name in names {
        let Ok(file) = dir.open(&name) else { continue };
        let Ok(metadata) = file.metadata() else {
            continue;
        };
        let path = relative.join(name);
        if metadata.is_dir() {
            let child = Directory::new(file, &dir_path(dir, &path))?;
            match walk_files(&child, &path, remaining, visit) {
                Err(err) if err.kind() == io::ErrorKind::PermissionDenied => (),
                other => other?,
            }
        } else if metadata.is_file() && metadata.len() > 0 {
            visit(&path, file, metadata.len())?;
        }
    }
    Ok(())
}

#[cfg(windows)]
fn dir_path(dir: &Directory, path: &FilePath) -> PathBuf {
    dir.path.join(path.file_name().expect("child filename"))
}

#[cfg(not(windows))]
fn dir_path(_: &Directory, path: &FilePath) -> PathBuf {
    path.to_owned()
}

fn apple_package(path: &FilePath) -> Option<&FilePath> {
    path.ancestors()
        .skip(1)
        .find(|parent| extension_is(parent, "mbox"))
}

fn discover(home: &FilePath) -> Vec<DetectedArchive> {
    if home.to_str().is_none() {
        return Vec::new();
    }
    let mut result = Vec::new();
    for (root, client) in profile_roots(home) {
        let Ok((_parents, file)) = open_profile_path(home, &root) else {
            continue;
        };
        let Ok(dir) = Directory::new(file, &root) else {
            continue;
        };
        let mut archives = BTreeMap::<PathBuf, DetectedArchive>::new();
        let mut remaining = MAX_SCAN_ENTRIES;
        let _ = walk_files(
            &dir,
            FilePath::new(""),
            &mut remaining,
            &mut |relative, mut file, size| {
                let Some(format) = archive_format(client, relative) else {
                    return Ok(());
                };
                let relative = if client == Client::AppleMail && format == Format::Eml {
                    apple_package(relative).unwrap_or(relative)
                } else {
                    relative
                };
                let Some(label) = relative.to_str() else {
                    return Ok(());
                };
                let path = root.join(relative);
                if let Some(archive) = archives.get_mut(&path) {
                    archive.size_bytes += size;
                } else if archives.len() < MAX_DETECTED_ARCHIVES {
                    if format == Format::Mbox {
                        let mut prefix = [0; 5];
                        if file.read_exact(&mut prefix).is_err() || &prefix != b"From " {
                            return Ok(());
                        }
                    }
                    archives.insert(
                        path.clone(),
                        DetectedArchive {
                            client,
                            label: label.to_owned(),
                            path,
                            size_bytes: size,
                            format,
                        },
                    );
                }
                Ok(())
            },
        );
        result.extend(archives.into_values());
    }
    result.sort_by(|a, b| a.path.cmp(&b.path));
    if result.len() > MAX_DETECTED_ARCHIVES {
        let apple_count = result
            .iter()
            .filter(|archive| archive.client == Client::AppleMail)
            .count();
        let thunderbird_count = result.len() - apple_count;
        let apple_limit = MAX_DETECTED_ARCHIVES - thunderbird_count.min(MAX_DETECTED_ARCHIVES / 2);
        let thunderbird_limit = MAX_DETECTED_ARCHIVES - apple_count.min(MAX_DETECTED_ARCHIVES / 2);
        let (mut apple_seen, mut thunderbird_seen) = (0, 0);
        result.retain(|archive| {
            if archive.client == Client::AppleMail {
                apple_seen += 1;
                apple_seen <= apple_limit
            } else {
                thunderbird_seen += 1;
                thunderbird_seen <= thunderbird_limit
            }
        });
    }
    result
}

fn read_mail(file: File, remaining: &mut usize) -> io::Result<Bytes> {
    let mut bytes = Vec::new();
    file.take(*remaining as u64 + 1).read_to_end(&mut bytes)?;
    *remaining = remaining.checked_sub(bytes.len()).ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::FileTooLarge,
            "The mail archive exceeds 50 MiB.",
        )
    })?;
    Ok(Bytes::from(bytes))
}

fn emlx_record(bytes: Bytes) -> io::Result<Bytes> {
    let message = (|| {
        let newline = bytes.iter().take(24).position(|&byte| byte == b'\n')?;
        let length: usize = std::str::from_utf8(&bytes[..newline])
            .ok()?
            .trim()
            .parse()
            .ok()?;
        let start = newline + 1;
        let end = start.checked_add(length)?;
        (length > 0 && end <= bytes.len()).then(|| bytes.slice(start..end))
    })();
    message.ok_or_else(|| io::Error::from(io::ErrorKind::UnexpectedEof))
}

fn read_local_source(home: &FilePath, path: &FilePath) -> io::Result<ImportSource> {
    let (relative, client) = profile_roots(home)
        .into_iter()
        .find_map(|(root, client)| {
            path.strip_prefix(root)
                .ok()
                .map(|relative| (relative, client))
        })
        .filter(|(relative, _)| {
            normal_components(relative) && relative.components().count() <= MAX_SCAN_DEPTH
        })
        .ok_or_else(denied_path)?;
    let (_parents, mut file) = open_profile_path(home, path)?;
    let metadata = file.metadata()?;
    let mut bytes_left = MAX_IMPORT_BYTES;

    if metadata.is_dir() && client == Client::AppleMail && extension_is(relative, "mbox") {
        let dir = Directory::new(file, path)?;
        let mut records = Vec::new();
        let mut entries_left = MAX_SCAN_ENTRIES;
        walk_files(
            &dir,
            relative,
            &mut entries_left,
            &mut |message, file, _| {
                if apple_package(message) == Some(relative)
                    && archive_format(client, message) == Some(Format::Eml)
                {
                    let bytes = read_mail(file, &mut bytes_left)?;
                    records.push(if extension_is(message, "emlx") {
                        emlx_record(bytes)
                    } else {
                        Ok(bytes)
                    });
                }
                Ok(())
            },
        )?;
        if entries_left == 0 {
            return Err(io::Error::new(
                io::ErrorKind::FileTooLarge,
                "The mail archive has too many files.",
            ));
        }
        if !records.is_empty() {
            return Ok(ImportSource::Messages(records));
        }
    } else if metadata.is_file() && metadata.len() > 0 {
        return match archive_format(client, relative).ok_or_else(denied_path)? {
            Format::Mbox => {
                let mut prefix = [0; 5];
                file.read_exact(&mut prefix)?;
                if &prefix != b"From " {
                    return Err(denied_path());
                }
                file.rewind()?;
                Ok(ImportSource::Mbox(file))
            }
            Format::Eml => {
                let bytes = read_mail(file, &mut bytes_left)?;
                let record = if extension_is(relative, "emlx") {
                    emlx_record(bytes)
                } else {
                    Ok(bytes)
                };
                Ok(ImportSource::Messages(vec![record]))
            }
        };
    }
    Err(denied_path())
}

async fn detect(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
) -> Result<Json<Vec<DetectedArchive>>, AppError> {
    let pool = state._db.require_general_pool().await?;
    let exists: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM accounts WHERE account_id = ?)")
            .bind(account_id)
            .fetch_one(&pool)
            .await?;
    if !exists {
        return Err(AppError::BadRequest(crate::i18n::tr("Account not found")));
    }
    let archives = tokio::task::spawn_blocking(|| {
        dirs::home_dir()
            .map(|home| discover(&home))
            .unwrap_or_default()
    })
    .await
    .map_err(|err| sqlx::Error::Protocol(err.to_string()))?;
    Ok(Json(archives))
}

async fn import_local_path(
    State(state): State<Arc<MailAppState>>,
    Path(account_id): Path<i64>,
    Json(request): Json<LocalPathRequest>,
) -> Result<Json<ImportSummary>, AppError> {
    let pool = db::get_existing_user_db_pool(&state._db, account_id).await?;
    let source = tokio::task::spawn_blocking(move || {
        let home = dirs::home_dir().ok_or_else(denied_path)?;
        read_local_source(&home, &request.path)
    })
    .await
    .map_err(|err| sqlx::Error::Protocol(err.to_string()))?
    .map_err(|err| {
        AppError::BadRequest(if err.kind() == io::ErrorKind::FileTooLarge {
            err.to_string()
        } else {
            "Choose an available archive in a local Thunderbird or Apple Mail profile.".into()
        })
    })?;
    import(
        pool,
        ImportQuery {
            mailbox: request.mailbox,
        },
        source,
    )
    .await
}

pub(crate) fn routes() -> Router<Arc<MailAppState>> {
    Router::new()
        .route("/api/offline/{account_id}/import/eml", post(import_eml))
        .layer(DefaultBodyLimit::max(MAX_IMPORT_BYTES))
        .route("/api/offline/{account_id}/import/mbox", post(import_mbox))
        .route("/api/offline/{account_id}/import/detect", get(detect))
        .route(
            "/api/offline/{account_id}/import/local-path",
            post(import_local_path),
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::{to_bytes, Body},
        http::{header, Request, StatusCode},
    };
    use serde_json::{json, Value};
    use tower::ServiceExt;

    const EML: &[u8] = b"From: Alice <alice@example.test>\r\nTo: Bob <bob@example.test>\r\n\
        Subject: =?UTF-8?B?Q2Fmw6k=?=\r\nDate: Thu, 1 Jan 1970 00:00:01 +0000\r\n\
        Message-ID: <same@example.test>\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nCaf=C3=A9";

    async fn pool() -> SqlitePool {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        db::init_user_db(&pool).await.unwrap();
        pool
    }

    fn fixture_home() -> PathBuf {
        let path = std::env::temp_dir().join(format!("guvercin-detect-{}", crate::new_api_token()));
        std::fs::create_dir_all(&path).unwrap();
        // macOS exposes its temporary directory through the /var symlink.
        #[cfg(unix)]
        return path.canonicalize().unwrap();
        #[cfg(not(unix))]
        path
    }

    #[tokio::test]
    async fn discovers_thunderbird_mbox_and_imports_apple_mail_packages_without_plist() {
        let home = fixture_home();
        let tb = home.join(".thunderbird/example.default/Mail/Local Folders");
        let apple = home.join("Library/Mail/V10/Example/Inbox.mbox");
        let messages = apple.join("Data/1/Messages");
        std::fs::create_dir_all(&tb).unwrap();
        std::fs::create_dir_all(&messages).unwrap();
        std::fs::write(tb.join("Inbox"), b"From test\nSubject: Inbox\n\nBody").unwrap();
        std::fs::write(tb.join("Inbox.msf"), b"From index").unwrap();
        std::fs::write(
            tb.join("Archive.2024"),
            b"From test\nSubject: Archive\n\nBody",
        )
        .unwrap();
        std::fs::write(tb.join("prefs"), b"arbitrary profile file").unwrap();
        let mut raw = format!("{}\n", EML.len()).into_bytes();
        raw.extend_from_slice(EML);
        raw.extend_from_slice(b"<plist>Apple Mail metadata</plist>");
        std::fs::write(messages.join("1.emlx"), &raw).unwrap();
        std::fs::write(messages.join("2.emlx"), b"50\ninvalid length").unwrap();

        let detected = discover(&home);
        assert_eq!(detected.len(), 3);
        assert!(detected
            .iter()
            .any(|archive| archive.path == tb.join("Archive.2024")));
        assert!(detected.iter().any(|archive| {
            archive.path == tb.join("Inbox")
                && archive.client == Client::Thunderbird
                && archive.format == Format::Mbox
        }));
        assert!(detected.iter().any(|archive| {
            archive.path == apple
                && archive.client == Client::AppleMail
                && archive.format == Format::Eml
        }));
        let pool = pool().await;
        let source = read_local_source(&home, &apple).unwrap();
        let Json(summary) = import(pool.clone(), ImportQuery { mailbox: None }, source)
            .await
            .unwrap();
        assert_eq!((summary.imported, summary.failed), (1, 1));
        let body: Vec<u8> = sqlx::query_scalar("SELECT raw_rfc822 FROM local_mail_cache")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(body, EML);
        pool.close().await;
        std::fs::remove_dir_all(home).unwrap();
    }

    #[tokio::test]
    async fn local_mbox_opens_archives_larger_than_the_eml_limit_and_reads_one_record() {
        let home = fixture_home();
        let tb = home.join(".thunderbird/example.default/Mail/Local Folders");
        std::fs::create_dir_all(&tb).unwrap();
        let archive = tb.join("Archive");
        let mut file = File::create(&archive).unwrap();
        let first = b"Subject: First\nStatus: O\nX-Status: F\n\nbody\n";
        crate::mbox::write_mbox(
            &mut file,
            [first.as_slice(), b"Subject: Second\n\n"],
            MboxFormat::MboxRd,
        )
        .unwrap();
        file.set_len(MAX_IMPORT_BYTES as u64 + 1).unwrap();
        drop(file);

        let ImportSource::Mbox(file) = read_local_source(&home, &archive).unwrap() else {
            panic!("expected an open MBOX file");
        };
        let records = mbox_records(BufReader::with_capacity(7, file));
        let pool = pool().await;
        let summary = import_records(&pool, "Archive", records.take(1), true)
            .await
            .unwrap();
        assert_eq!(summary.imported, 1);
        let row: (bool, bool, Vec<u8>) =
            sqlx::query_as("SELECT seen, flagged, raw_rfc822 FROM local_mail_cache")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(row, (false, true, first.to_vec()));
        std::fs::remove_dir_all(home).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn discovery_and_import_reject_symlinked_files_profiles_and_traversal() {
        use std::{fs, os::unix::fs::symlink};

        let home = fixture_home();
        let inbox = home.join(".thunderbird/example.default");
        let external = fixture_home();
        fs::create_dir_all(&inbox).unwrap();
        let archive = external.join("Inbox");
        fs::write(&archive, b"From test\nSubject: Inbox\n\nBody").unwrap();
        let linked_file = inbox.join("Linked");
        let linked_profile = home.join(".thunderbird/linked.default");
        symlink(&archive, &linked_file).unwrap();
        symlink(&external, &linked_profile).unwrap();
        fs::create_dir(home.join("Library")).unwrap();
        symlink(&external, home.join("Library/Mail")).unwrap();

        assert!(discover(&home).is_empty());
        for path in [
            archive,
            linked_file,
            linked_profile.join("Inbox"),
            home.join("Library/Mail/Inbox"),
            inbox.join("../../outside.mbox"),
        ] {
            assert!(read_local_source(&home, &path).is_err(), "{path:?}");
        }
        fs::remove_dir_all(home).unwrap();
        fs::remove_dir_all(external).unwrap();
    }

    #[tokio::test]
    async fn imports_multiple_records_and_unescapes_mboxrd_body_lines() {
        let pool = pool().await;
        let raw = b"From sender Thu Jan  1 00:00:00 1970\r\nSubject: One\r\n\r\n\
            >From first\r\n>>From quoted\r\n\r\nFrom sender Thu Jan  1 00:00:01 1970\n\
            Subject: Two\n\nsecond";
        let records = MboxReader::new(raw.as_slice(), MboxFormat::MboxRd)
            .map(|record| record.map(Bytes::from));
        let summary = import_records(&pool, "Imported", stream::iter(records), true)
            .await
            .unwrap();
        assert_eq!((summary.imported, summary.failed), (2, 0));
        let rows: Vec<(String, String, Vec<u8>, Option<i64>)> = sqlx::query_as(
            "SELECT uid, plain_body, raw_rfc822, uid_validity FROM local_mail_cache ORDER BY id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(rows[0].1, "From first\r\n>From quoted\r\n");
        assert_eq!(
            rows[0].2,
            b"Subject: One\r\n\r\nFrom first\r\n>From quoted\r\n"
        );
        assert_eq!(rows[1].1, "second");
        assert_ne!(rows[0].0, rows[1].0);
        assert!(rows
            .iter()
            .all(|row| row.0.parse::<u32>().is_err() && row.3.is_none()));
    }

    #[tokio::test]
    async fn local_uids_do_not_collide_with_server_uids_or_reuse_deleted_ids() {
        let pool = pool().await;
        let records = || std::iter::once(Ok(Bytes::from_static(EML)));
        sqlx::query(
            "INSERT INTO local_mail_cache (uid, folder) VALUES ('1', 'INBOX'), ('-2', 'INBOX')",
        )
        .execute(&pool)
        .await
        .unwrap();
        import_records(&pool, "INBOX", stream::iter(records()), false)
            .await
            .unwrap();
        let uid = || {
            sqlx::query_scalar::<_, String>(
                "SELECT uid FROM local_mail_cache WHERE message_id = '<same@example.test>'",
            )
        };
        let first = uid().fetch_one(&pool).await.unwrap();
        sqlx::query("DELETE FROM local_mail_cache WHERE uid = ?")
            .bind(&first)
            .execute(&pool)
            .await
            .unwrap();
        import_records(&pool, "INBOX", stream::iter(records()), false)
            .await
            .unwrap();
        let second = uid().fetch_one(&pool).await.unwrap();
        assert_eq!(first, "local-import-3");
        assert_eq!(second, "local-import-4");
    }

    #[tokio::test]
    async fn skips_existing_and_batch_duplicates_only_in_the_target_mailbox() {
        let pool = pool().await;
        sqlx::query("INSERT INTO local_mail_cache (uid, folder, message_id) VALUES ('1', 'INBOX', '<same@example.test>')")
            .execute(&pool)
            .await
            .unwrap();
        let messages = || [Ok(Bytes::from_static(EML)), Ok(Bytes::from_static(EML))].into_iter();
        let inbox = import_records(&pool, "INBOX", stream::iter(messages()), false)
            .await
            .unwrap();
        assert_eq!((inbox.imported, inbox.skipped_duplicates), (0, 2));
        let other = import_records(&pool, "Archive", stream::iter(messages()), false)
            .await
            .unwrap();
        assert_eq!((other.imported, other.skipped_duplicates), (1, 1));
    }

    #[tokio::test]
    async fn failed_import_rolls_back_cache_and_discards_the_duplicate_index() {
        let pool = pool().await;
        sqlx::query("CREATE TRIGGER reject_import BEFORE INSERT ON local_mail_cache BEGIN SELECT RAISE(ABORT, 'fixture rejection'); END")
            .execute(&pool).await.unwrap();
        let records = || std::iter::once(Ok(Bytes::from_static(EML)));
        assert!(
            import_records(&pool, "Imported", stream::iter(records()), false)
                .await
                .is_err()
        );
        sqlx::query("DROP TRIGGER reject_import")
            .execute(&pool)
            .await
            .unwrap();
        let summary = import_records(&pool, "Imported", stream::iter(records()), false)
            .await
            .unwrap();
        assert_eq!((summary.imported, summary.skipped_duplicates), (1, 0));
        let retry = import_records(&pool, "Imported", stream::iter(records()), false)
            .await
            .unwrap();
        assert_eq!((retry.imported, retry.skipped_duplicates), (0, 1));
    }

    #[tokio::test]
    async fn a_malformed_archive_record_does_not_lose_other_messages() {
        let pool = pool().await;
        let raw = b"From a\nSubject: Before\n\nfirst\n\nFrom b\nnot a header\n\n\
            From c\nSubject: After\n\nlast";
        let records = MboxReader::new(raw.as_slice(), MboxFormat::MboxRd)
            .map(|record| record.map(Bytes::from));
        let summary = import_records(&pool, "Imported", stream::iter(records), true)
            .await
            .unwrap();
        assert_eq!((summary.imported, summary.failed), (2, 1));
        assert_eq!(summary.errors[0].record, 2);
        let subjects: Vec<String> =
            sqlx::query_scalar("SELECT subject FROM local_mail_cache ORDER BY id")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(subjects, ["Before", "After"]);
    }

    #[tokio::test]
    async fn real_router_protects_both_routes_and_imports_a_single_eml() {
        let token = crate::new_api_token();
        let dir = std::env::temp_dir().join(format!("guvercin-import-{token}"));
        std::fs::create_dir_all(&dir).unwrap();
        // Plaintext mode keeps the test away from the OS keychain on headless CI.
        std::fs::write(
            dir.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .unwrap();
        let db = Arc::new(db::AppState::initialize(Some(dir.clone())).await.unwrap());
        let general = db.require_general_pool().await.unwrap();
        sqlx::query("INSERT INTO accounts (account_id) VALUES (1)")
            .execute(&general)
            .await
            .unwrap();
        let mail = Arc::new(MailAppState {
            _db: db.clone(),
            imap: Arc::new(imap_session::ImapState::new()),
            sync_locks: Default::default(),
        });
        let router = crate::api_router(db.clone(), mail, token.clone().into());

        for format in ["mbox", "eml"] {
            for authorization in [None, Some("Bearer wrong-token")] {
                let mut request = Request::post(format!("/api/offline/1/import/{format}"));
                if let Some(authorization) = authorization {
                    request = request.header(header::AUTHORIZATION, authorization);
                }
                let response = router
                    .clone()
                    .oneshot(request.body(Body::from(EML)).unwrap())
                    .await
                    .unwrap();
                assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
            }
        }

        let response = router
            .clone()
            .oneshot(
                Request::post("/api/offline/1/import/eml")
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .body(Body::from(EML))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap(),
            json!({"imported": 1, "skipped_duplicates": 0, "failed": 0, "mailbox": "Imported", "errors": []})
        );
        let pool = db::get_user_db_pool(&db, 1).await.unwrap();
        let row: (String, String, String, i64, Vec<u8>) = sqlx::query_as(
            "SELECT subject, sender_address, plain_body, date_ms, raw_rfc822 FROM local_mail_cache",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            row,
            (
                "Café".into(),
                "alice@example.test".into(),
                "Café".into(),
                1000,
                EML.to_vec()
            )
        );

        let response = router
            .oneshot(
                Request::post("/api/offline/1/import/mbox?mailbox=Archive")
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .body(Body::from_stream(stream::iter([
                        Ok::<_, io::Error>(Bytes::from_static(b"Fr")),
                        Ok(Bytes::from_static(b"om a\nSubject: Archive\nX-Gmail-Labels: Inbox,Unread,Starred,Work\n\nbody")),
                    ])))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap(),
            json!({"imported": 1, "skipped_duplicates": 0, "failed": 0, "mailbox": "Archive", "errors": []})
        );
        let metadata: (bool, bool, String) = sqlx::query_as(
            "SELECT seen, flagged, labels_json FROM local_mail_cache WHERE folder = 'Archive'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(metadata, (false, true, "[\"Work\"]".into()));
        pool.close().await;
        general.close().await;
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
