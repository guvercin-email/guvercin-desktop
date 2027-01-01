//! Local verification of { manifest, actualChecksums } from backupIntegrity.js.
//! The caller hashes the files. Only a precomputed recovery digest belongs here.

use std::{
    collections::BTreeMap,
    sync::{Arc, LazyLock},
};

use axum::{
    extract::{rejection::JsonRejection, DefaultBodyLimit},
    routing::post,
    Json, Router,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use subtle::ConstantTimeEq;

use crate::{error::AppError, mail_routes::MailAppState};

pub fn routes() -> Router<Arc<MailAppState>> {
    Router::new()
        .route("/api/backup/verify-manifest", post(verify_manifest))
        .layer(DefaultBodyLimit::max(2 * 1024 * 1024))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    manifest: Manifest,
    actual_checksums: BTreeMap<String, String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    schema_version: u64,
    app_version: String,
    sections: BTreeMap<String, Value>,
    file_checksums: BTreeMap<String, String>,
    #[serde(alias = "recoveryKeyFingerprint")]
    recovery_fingerprint: Option<String>,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Compatibility {
    Compatible,
    NeedsMigration,
    NewerUnsupported,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    compatibility: Compatibility,
    recovery_fingerprint: Option<String>,
    checksums: Checksums,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Checksums {
    ok: bool,
    verified_count: usize,
    missing_files: Vec<String>,
    mismatched_files: Vec<String>,
    extra_files: Vec<String>,
}

async fn verify_manifest(
    body: Result<Json<Request>, JsonRejection>,
) -> Result<Json<Report>, AppError> {
    // Deserializer diagnostics can contain submitted values.
    let Json(request) =
        body.map_err(|_| AppError::BadRequest("Invalid backup verification request".into()))?;
    verify(request)
        .map(Json)
        .map_err(|message| AppError::BadRequest(message.into()))
}

fn compatibility(schema: u64, version: &str) -> Option<Compatibility> {
    // Match the frontend restore target, comparing only the numeric core.
    const CURRENT: [u64; 3] = [0, 10, 0];
    static VERSION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"^([0-9]+)\.([0-9]+)\.([0-9]+)",
            r"(?:-[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?",
            r"(?:\+[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$"
        ))
        .unwrap()
    });
    let captures = VERSION.captures(version.trim())?;
    let core = [
        captures[1].parse::<u64>().ok()?,
        captures[2].parse().ok()?,
        captures[3].parse().ok()?,
    ];
    if schema == 0 || core.iter().any(|&n| n > 9_007_199_254_740_991) {
        return None;
    }
    Some(if schema > 2 || core > CURRENT {
        Compatibility::NewerUnsupported
    } else if core[..2] < CURRENT[..2] {
        Compatibility::NeedsMigration
    } else {
        Compatibility::Compatible
    })
}

fn valid_section(value: &Value) -> bool {
    match value {
        Value::Object(fields) => fields.iter().all(|(name, value)| match name.as_str() {
            "included" | "enabled" => value.is_boolean(),
            "count" | "itemCount" | "bytes" | "sizeBytes" => value.is_null() || value.is_u64(),
            _ => true,
        }),
        _ => value.is_boolean() || value.is_u64(),
    }
}

fn safe_path(path: &str) -> bool {
    path.trim() == path
        && !path.contains(['\0', ':'])
        && !matches!(path, "__proto__" | "prototype" | "constructor")
        && path
            .split(['/', '\\'])
            .all(|s| !matches!(s, "" | "." | ".."))
}

fn digest(hex: &str) -> Option<[u8; 32]> {
    let mut bytes = [0; 32];
    hex::decode_to_slice(hex.trim(), &mut bytes).ok()?;
    Some(bytes)
}

fn fingerprint(input: &str) -> Result<String, &'static str> {
    let compact: String = input
        .chars()
        .filter(|c| !c.is_whitespace() && !matches!(c, '-' | ':'))
        .collect();
    let bytes = digest(&compact).ok_or("Invalid recovery fingerprint")?;
    Ok(bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(hex::encode_upper)
        .collect::<Vec<_>>()
        .join("-"))
}

fn verify(request: Request) -> Result<Report, &'static str> {
    let manifest = request.manifest;
    let compatibility = compatibility(manifest.schema_version, &manifest.app_version)
        .ok_or("Invalid schemaVersion or appVersion")?;
    if manifest
        .sections
        .iter()
        .any(|(name, value)| name.trim().is_empty() || !valid_section(value))
    {
        return Err("Invalid backup sections");
    }
    let recovery_fingerprint = manifest
        .recovery_fingerprint
        .as_deref()
        .map(fingerprint)
        .transpose()?;
    let expected = manifest.file_checksums;
    let actual = request.actual_checksums;
    if !expected
        .keys()
        .chain(actual.keys())
        .all(|path| safe_path(path))
    {
        return Err("Invalid checksum path");
    }
    let mut checksums = Checksums::default();
    for (path, hash) in &expected {
        let wanted = digest(hash).ok_or("Invalid manifest SHA-256 checksum")?;
        match actual.get(path) {
            None => checksums.missing_files.push(path.clone()),
            Some(raw) => {
                if digest(raw)
                    .is_some_and(|got| bool::from(wanted.as_slice().ct_eq(got.as_slice())))
                {
                    checksums.verified_count += 1;
                } else {
                    checksums.mismatched_files.push(path.clone());
                }
            }
        }
    }
    checksums.extra_files = actual
        .into_keys()
        .filter(|path| !expected.contains_key(path))
        .collect();
    checksums.ok = checksums.missing_files.is_empty()
        && checksums.mismatched_files.is_empty()
        && checksums.extra_files.is_empty();
    Ok(Report {
        compatibility,
        recovery_fingerprint,
        checksums,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const HASH: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

    fn fixture() -> Value {
        json!({
            "manifest": {
                "schemaVersion":2, "appVersion":"0.10.0",
                "sections":{"mail":1,"contacts":false,"coldVault":{"included":true,"count":2,"bytes":32}},
                "fileChecksums":{"mail/a":HASH}
            },
            "actualChecksums":{"mail/a":HASH.to_uppercase()}
        })
    }

    fn run(value: Value) -> Result<Report, &'static str> {
        verify(serde_json::from_value(value).map_err(|_| "Invalid request")?)
    }

    #[test]
    fn compatibility_boundaries() {
        use Compatibility::*;
        for (schema, version, status) in [
            (1, "0.10.0", Compatible),
            (2, "0.10.0-rc.1+local", Compatible),
            (2, "0.9.99", NeedsMigration),
            (3, "0.9.0", NewerUnsupported),
            (2, "0.10.1", NewerUnsupported),
            (1, "1.0.0", NewerUnsupported),
        ] {
            assert_eq!(compatibility(schema, version), Some(status));
        }
        for bad in [
            "",
            "0.10",
            "v0.10.0",
            "0.10.-1",
            "0.10.0+",
            "0.10.0.1",
            "9007199254740992.0.0",
        ] {
            assert_eq!(compatibility(1, bad), None);
        }
    }

    #[test]
    fn rejects_invalid_manifest_fields() {
        for (name, value) in [
            ("schemaVersion", json!(0)),
            ("schemaVersion", json!(-1)),
            ("schemaVersion", json!(1.5)),
            ("appVersion", json!(10)),
            ("sections", json!([])),
            ("sections", json!({"mail":-1})),
            ("sections", json!({"mail":{"enabled":1}})),
            ("sections", json!({"mail":{"itemCount":0.1}})),
            ("sections", json!({"notes":{"sizeBytes":-2}})),
            ("sections", json!({"mail":"yes"})),
            ("fileChecksums", json!({"mail":"a".repeat(63)})),
            ("fileChecksums", json!({"mail":"x".repeat(64)})),
        ] {
            let mut input = fixture();
            input["manifest"][name] = value;
            assert!(run(input).is_err(), "{name}");
        }
    }

    #[test]
    fn reports_only_display_digest_and_integrity_results() {
        let mut input = fixture();
        input["manifest"]["rawKey"] = json!("never display");
        input["manifest"]["recoveryKeyFingerprint"] = json!(HASH.replace("ba78", "ba78: "));
        let report = serde_json::to_value(run(input).unwrap()).unwrap();
        assert_eq!(
            report,
            json!({
                "compatibility":"compatible",
                "recoveryFingerprint":"BA78-16BF-8F01-CFEA-4141-40DE-5DAE-2223-B003-61A3-9617-7A9C-B410-FF61-F200-15AD",
                "checksums":{"ok":true,"verifiedCount":1,"missingFiles":[],"mismatchedFiles":[],"extraFiles":[]}
            })
        );
    }

    #[test]
    fn rejects_non_digest_fingerprints_without_echoing_input() {
        for bad in ["secret", "", &"f".repeat(65), &"g".repeat(64)] {
            assert_eq!(fingerprint(bad), Err("Invalid recovery fingerprint"));
        }
        assert!(run(fixture()).unwrap().recovery_fingerprint.is_none());
    }

    #[test]
    fn collects_all_differences_in_path_order() {
        let mut input = fixture();
        input["manifest"]["fileChecksums"] =
            json!({"z":HASH,"b":HASH,"a":HASH,"c":HASH,"d":HASH,"mail/a":HASH});
        input["actualChecksums"] = json!({"a":HASH,"b":HASH.replacen('b',"0",1),"c":format!("{}0",&HASH[..63]),"d":"bad","extra":HASH});
        let result = run(input).unwrap().checksums;
        assert!(!result.ok);
        assert_eq!(result.verified_count, 1);
        assert_eq!(result.missing_files, ["mail/a", "z"]);
        assert_eq!(result.mismatched_files, ["b", "c", "d"]);
        assert_eq!(result.extra_files, ["extra"]);
    }

    #[test]
    fn rejects_unsafe_paths_in_both_maps() {
        for path in [
            "",
            "/root",
            "a/../b",
            r"C:\mail",
            r"..\mail",
            "a//b",
            "__proto__",
            "a\0b",
        ] {
            for pointer in ["/manifest/fileChecksums", "/actualChecksums"] {
                let mut input = fixture();
                input.pointer_mut(pointer).unwrap()[path] = json!(HASH);
                assert!(run(input).is_err());
            }
        }
    }
}
