//! Plan from archive metadata only. Paths are display hints and are never opened.
//! POST {"files":[{"path":"Takeout/Mail/Sent.mbox","size_bytes":100}],"available_bytes":220}

use std::sync::Arc;

use axum::{
    extract::DefaultBodyLimit,
    http::{header::CACHE_CONTROL, HeaderValue},
    middleware::map_response,
    response::Response,
    routing::post,
    Json, Router,
};
use serde::{Deserialize, Serialize};

use crate::{error::AppError, mail_routes::MailAppState, offline_search_helpers::fold_for_search};

const LARGE_MBOX: u64 = 4 * 1024 * 1024 * 1024;

pub fn routes() -> Router<Arc<MailAppState>> {
    Router::new()
        .route("/api/import/migration/plan", post(plan))
        .layer(DefaultBodyLimit::max(256 * 1024))
        .layer(map_response(no_store))
}

async fn no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

#[derive(Deserialize)]
struct Request {
    files: Vec<Archive>,
    available_bytes: Option<u64>,
}

#[derive(Deserialize)]
struct Archive {
    path: String,
    size_bytes: u64,
    #[serde(alias = "client")]
    provider: Option<Provider>,
    format: Option<Format>,
    folder: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Provider {
    GmailTakeout,
    Thunderbird,
    AppleMail,
    Outlook,
    Unknown,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Format {
    Mbox,
    Eml,
    Emlx,
    Pst,
    Ost,
    Msg,
    Olm,
    Unknown,
}

#[derive(Serialize)]
struct Plan {
    files: Vec<PlannedArchive>,
    total_bytes: u64,
    required_bytes: u64,
    warnings: Vec<&'static str>,
}

#[derive(Serialize)]
struct PlannedArchive {
    provider: Provider,
    format: Format,
    target_folder: String,
    size_bytes: u64,
    warnings: Vec<&'static str>,
}

fn detect(path: &str, archive: &Archive) -> (Provider, Format) {
    let lower = path.to_ascii_lowercase();
    let name = lower.rsplit('/').next().unwrap_or_default();
    let extension = name.rsplit_once('.').map(|(_, ext)| ext);
    let provider = archive.provider.unwrap_or_else(|| {
        if matches!(extension, Some("pst" | "ost" | "msg" | "olm")) {
            Provider::Outlook
        } else if lower.contains("thunderbird")
            || lower.contains(".sbd/")
            || lower.contains("imapmail/")
        {
            Provider::Thunderbird
        } else if lower.contains("library/mail/")
            || lower.contains(".mbox/")
            || extension == Some("emlx")
            || name == "mbox"
        {
            Provider::AppleMail
        } else if lower.contains("outlook") {
            Provider::Outlook
        } else if lower.contains("takeout")
            || lower.contains("gmail")
            || name.starts_with("all mail including spam and trash")
        {
            Provider::GmailTakeout
        } else {
            Provider::Unknown
        }
    });
    let format = archive.format.unwrap_or_else(|| match extension {
        Some("mbox") => Format::Mbox,
        Some("eml") => Format::Eml,
        Some("emlx") => Format::Emlx,
        Some("pst") => Format::Pst,
        Some("ost") => Format::Ost,
        Some("msg") => Format::Msg,
        Some("olm") => Format::Olm,
        None if name == "mbox" || provider == Provider::Thunderbird => Format::Mbox,
        _ => Format::Unknown,
    });
    (provider, format)
}

fn folder_hint(path: &str, format: Format) -> &str {
    let mut parts = path.rsplit('/');
    let name = parts.next().unwrap_or_default();
    if matches!(format, Format::Eml | Format::Emlx | Format::Msg)
        || name.eq_ignore_ascii_case("mbox")
    {
        parts
            .clone()
            .find(|part| part.to_ascii_lowercase().ends_with(".mbox"))
            .or_else(|| parts.next())
            .unwrap_or("INBOX")
    } else {
        name
    }
}

fn canonical_folder(hint: &str) -> String {
    let leaf = hint.rsplit(['/', '\\']).next().unwrap_or_default().trim();
    let leaf = match leaf.rsplit_once('.') {
        Some((stem, ext))
            if matches!(
                ext.to_ascii_lowercase().as_str(),
                "mbox" | "sbd" | "pst" | "ost" | "olm"
            ) =>
        {
            stem.trim()
        }
        _ => leaf,
    };
    match fold_for_search(leaf).as_str() {
        "" | "." | ".." | "inbox" | "gelen kutusu" => "INBOX",
        "sent"
        | "sent mail"
        | "sent items"
        | "sent messages"
        | "gönderilmiş postalar"
        | "gönderilenler" => "Sent",
        "draft" | "drafts" | "taslaklar" => "Drafts",
        "spam" | "junk" | "junk email" | "junk e-mail" | "istenmeyen" => "Spam",
        "trash" | "bin" | "deleted items" | "deleted messages" | "çöp kutusu" => "Trash",
        "archive" | "archives" | "all mail" | "all mail including spam and trash" | "arşiv" => {
            "Archive"
        }
        _ => leaf,
    }
    .to_owned()
}

async fn plan(Json(request): Json<Request>) -> Result<Json<Plan>, AppError> {
    build_plan(request).map(Json)
}

fn build_plan(request: Request) -> Result<Plan, AppError> {
    if request.files.is_empty() {
        return Err(AppError::BadRequest("Provide at least one archive".into()));
    }
    let mut total_bytes = 0u64;
    let mut files = Vec::with_capacity(request.files.len());
    let overflow = || AppError::BadRequest("Migration size exceeds supported range".into());
    for archive in request.files {
        let path = archive.path.trim().replace('\\', "/");
        let path = path.trim_end_matches('/');
        if path.is_empty()
            || path.contains(char::is_control)
            || archive
                .folder
                .as_deref()
                .is_some_and(|s| s.contains(char::is_control))
        {
            return Err(AppError::BadRequest(
                "Invalid archive path or folder".into(),
            ));
        }
        total_bytes = total_bytes
            .checked_add(archive.size_bytes)
            .ok_or_else(overflow)?;
        let (provider, format) = detect(path, &archive);
        let hint = archive
            .folder
            .as_deref()
            .unwrap_or_else(|| folder_hint(path, format));
        let mut warnings = Vec::new();
        match format {
            Format::Mbox if archive.size_bytes > LARGE_MBOX => warnings.push("large_mbox"),
            Format::Unknown => warnings.push("unknown_format"),
            Format::Pst | Format::Ost | Format::Msg | Format::Olm => {
                warnings.push("conversion_required")
            }
            _ => {}
        }
        files.push(PlannedArchive {
            provider,
            format,
            target_folder: canonical_folder(hint),
            size_bytes: archive.size_bytes,
            warnings,
        });
    }
    // Round up once for the entire migration, without floating-point loss.
    let required_bytes =
        u64::try_from((u128::from(total_bytes) * 11).div_ceil(5)).map_err(|_| overflow())?;
    let mut warnings = Vec::new();
    if request
        .available_bytes
        .is_some_and(|free| free < required_bytes)
    {
        warnings.push("insufficient_disk_space");
    }
    Ok(Plan {
        files,
        total_bytes,
        required_bytes,
        warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn run(value: Value) -> Result<Plan, AppError> {
        build_plan(serde_json::from_value(value).unwrap())
    }

    #[test]
    fn identifies_provider_layouts_and_preserves_input_order() {
        let cases = [
            (
                "Takeout/Mail/All Mail Including Spam and Trash.mbox",
                Provider::GmailTakeout,
                Format::Mbox,
                "Archive",
            ),
            (
                r"C:\Thunderbird\Profiles\x\Mail\Local Folders\Inbox",
                Provider::Thunderbird,
                Format::Mbox,
                "INBOX",
            ),
            (
                "Work.sbd/Project A",
                Provider::Thunderbird,
                Format::Mbox,
                "Project A",
            ),
            (
                "Sent Messages.mbox/mbox",
                Provider::AppleMail,
                Format::Mbox,
                "Sent",
            ),
            (
                "Library/Mail/V10/Junk.mbox/Data/Messages/12.emlx",
                Provider::AppleMail,
                Format::Emlx,
                "Spam",
            ),
            (
                "Outlook/Deleted Items/1.EML",
                Provider::Outlook,
                Format::Eml,
                "Trash",
            ),
            ("Personal.PST", Provider::Outlook, Format::Pst, "Personal"),
            ("Drafts.MBOX", Provider::Unknown, Format::Mbox, "Drafts"),
            ("message.eml", Provider::Unknown, Format::Eml, "INBOX"),
        ];
        let input: Vec<_> = cases
            .iter()
            .map(|(path, ..)| json!({"path":path,"size_bytes":1}))
            .collect();
        let plan = run(json!({"files":input})).unwrap();
        assert_eq!(plan.files.len(), cases.len());
        for (file, (path, provider, format, folder)) in plan.files.iter().zip(cases) {
            assert_eq!(
                (file.provider, file.format, file.target_folder.as_str()),
                (provider, format, folder),
                "{path}"
            );
        }
    }

    #[test]
    fn profile_layout_takes_precedence_over_account_domain() {
        let plan = run(json!({"files":[{"path":"ImapMail/imap.gmail.com/INBOX","size_bytes":1}]}))
            .unwrap();
        assert_eq!(plan.files[0].provider, Provider::Thunderbird);
        assert_eq!(plan.files[0].format, Format::Mbox);
    }

    #[test]
    fn scanner_metadata_and_explicit_folder_override_inference() {
        let plan = run(json!({"files":[{"client":"apple_mail","format":"eml","path":"private/Inbox.mbox","folder":"[Gmail]/ÇÖP KUTUSU","size_bytes":0}]})).unwrap();
        let value = serde_json::to_value(plan).unwrap();
        assert_eq!(
            value["files"][0],
            json!({"provider":"apple_mail","format":"eml","target_folder":"Trash","size_bytes":0,"warnings":[]})
        );
        assert_eq!(canonical_folder("TASLAKLAR"), "Drafts");
        assert_eq!(canonical_folder("Arşiv"), "Archive");
    }

    #[test]
    fn rounds_total_up_and_warns_only_below_required_space() {
        for (free, warn) in [(4, true), (5, false), (6, false)] {
            let plan = run(json!({"files":[{"path":"a.mbox","size_bytes":1},{"path":"b.eml","size_bytes":1}],"available_bytes":free})).unwrap();
            assert_eq!((plan.total_bytes, plan.required_bytes), (2, 5));
            assert_eq!(plan.warnings.contains(&"insufficient_disk_space"), warn);
        }
    }

    #[test]
    fn warnings_are_specific_to_each_archive() {
        let mut files = Vec::new();
        for (path, size) in [
            ("a.mbox", LARGE_MBOX),
            ("b.mbox", LARGE_MBOX + 1),
            ("c.eml", LARGE_MBOX + 1),
            ("mail.ost", 1),
            ("mail.msg", 1),
            ("mail.olm", 1),
            ("Inbox.msf", 1),
        ] {
            files.push(json!({"path":path,"size_bytes":size}));
        }
        let plan = run(json!({"files":files})).unwrap();
        assert!(plan.warnings.is_empty());
        assert!(plan.files[0].warnings.is_empty());
        assert_eq!(plan.files[1].warnings, ["large_mbox"]);
        assert!(plan.files[2].warnings.is_empty());
        for file in &plan.files[3..6] {
            assert_eq!(file.warnings, ["conversion_required"]);
        }
        assert_eq!(plan.files[6].warnings, ["unknown_format"]);
    }

    #[test]
    fn rejects_empty_invalid_and_overflowing_metadata() {
        for files in [
            json!([]),
            json!([{"path":"  ","size_bytes":1}]),
            json!([{"path":"a\0b","size_bytes":1}]),
            json!([{"path":"a","size_bytes":u64::MAX}]),
            json!([{"path":"a","size_bytes":u64::MAX},{"path":"b","size_bytes":1}]),
        ] {
            assert!(matches!(
                run(json!({"files":files})),
                Err(AppError::BadRequest(_))
            ));
        }
        assert!(
            serde_json::from_value::<Request>(json!({"files":[{"path":"a","size_bytes":-1}]}))
                .is_err()
        );
    }

    #[tokio::test]
    async fn responses_disable_caching() {
        let response = no_store(Response::new(axum::body::Body::empty())).await;
        assert_eq!(response.headers()[CACHE_CONTROL], "no-store");
    }
}
