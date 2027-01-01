//! Local audit of caller-supplied public key metadata. This does not authenticate
//! identities or verify signatures. POST {key, nowMs?} or {keys, nowMs?}.
//! Expiration and revocation accept RFC 3339, Unix seconds or milliseconds.

use std::{collections::BTreeSet, sync::Arc};

use axum::{routing::post, Json, Router};
use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{error::AppError, mail_routes::MailAppState};

const DAY: i64 = 86_400_000;

pub fn routes() -> Router<Arc<MailAppState>> {
    Router::new()
        .route("/api/pgp/health/evaluate", post(evaluate_key))
        .route("/api/pgp/health/keyring-summary", post(keyring_summary))
}

#[derive(Deserialize)]
struct Evaluation {
    key: Key,
    #[serde(rename = "nowMs", alias = "now_ms")]
    now: Option<i64>,
}

#[derive(Deserialize)]
struct Keyring {
    keys: Vec<Key>,
    #[serde(rename = "nowMs", alias = "now_ms")]
    now: Option<i64>,
}

fn clock(now: Option<i64>) -> i64 {
    now.unwrap_or_else(|| Utc::now().timestamp_millis())
}

async fn evaluate_key(Json(input): Json<Evaluation>) -> Result<Json<Health>, AppError> {
    Ok(Json(evaluate(input.key, clock(input.now))?))
}

async fn keyring_summary(Json(input): Json<Keyring>) -> Result<Json<Value>, AppError> {
    Ok(Json(summarize(input.keys, clock(input.now))?))
}

#[derive(Deserialize)]
struct Key {
    #[serde(flatten)]
    primary: Component,
    #[serde(
        default,
        rename = "displayName",
        alias = "display_name",
        alias = "name"
    )]
    display_name: String,
    #[serde(default)]
    email: String,
    #[serde(default)]
    subkeys: Vec<Component>,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Component {
    #[serde(alias = "fpr")]
    fingerprint: String,
    #[serde(alias = "key_id", alias = "id")]
    key_id: String,
    #[serde(alias = "algo")]
    algorithm: String,
    #[serde(
        alias = "key_bits",
        alias = "keyBits",
        alias = "key_size",
        alias = "keySize"
    )]
    bits: Option<u32>,
    #[serde(
        alias = "self_sig_hash",
        alias = "selfSignatureHash",
        alias = "hashAlgorithm",
        alias = "hash_algorithm"
    )]
    self_sig_hash: Option<String>,
    #[serde(alias = "expires_at", alias = "expiration", alias = "expiry")]
    expires_at: Option<Timestamp>,
    #[serde(alias = "is_revoked", alias = "isRevoked")]
    revoked: bool,
    #[serde(alias = "revoked_at")]
    revoked_at: Option<Timestamp>,
    status: Option<String>,
    #[serde(alias = "trustLevel", alias = "trust_level")]
    trust: Option<String>,
    #[serde(alias = "usage")]
    capabilities: Option<Flags>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Timestamp {
    Number(i64),
    Text(String),
}

fn timestamp(value: Option<Timestamp>) -> Result<Option<DateTime<Utc>>, AppError> {
    let invalid = || AppError::BadRequest("Invalid OpenPGP timestamp".into());
    let number = match value {
        None => return Ok(None),
        Some(Timestamp::Number(n)) => n,
        Some(Timestamp::Text(s)) => {
            let s = s.trim();
            if matches!(
                s.to_ascii_lowercase().as_str(),
                "" | "none" | "never" | "null"
            ) {
                return Ok(None);
            }
            if let Ok(date) = DateTime::parse_from_rfc3339(s) {
                return Ok(Some(date.with_timezone(&Utc)));
            }
            s.parse::<i64>().map_err(|_| invalid())?
        }
    };
    let ms = match number {
        0 => return Ok(None),
        1..=99_999_999_999 => number * 1000,
        100_000_000_000.. => number,
        _ => return Err(invalid()),
    };
    DateTime::from_timestamp_millis(ms)
        .map(Some)
        .ok_or_else(invalid)
}

fn hex(raw: &str) -> String {
    let upper = raw.trim().to_ascii_uppercase();
    let mut digits = upper.strip_prefix("0X").unwrap_or(&upper).to_owned();
    digits.retain(|c| !c.is_whitespace() && c != ':' && c != '-');
    if digits.bytes().all(|b| b.is_ascii_hexdigit()) {
        digits
    } else {
        String::new()
    }
}

fn format_fingerprint(digits: &str) -> String {
    let mut result = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && i % 4 == 0 {
            result.push(' ');
            if matches!(digits.len(), 40 | 64) && i == digits.len() / 2 {
                result.push(' ');
            }
        }
        result.push(c);
    }
    result
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Flags {
    One(String),
    Many(Vec<String>),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
enum Capability {
    Certify,
    Sign,
    Encrypt,
    Auth,
}

fn capabilities(flags: Option<Flags>) -> BTreeSet<Capability> {
    use Capability::*;
    let mut found = BTreeSet::new();
    let values = match flags {
        None => return found,
        Some(Flags::One(s)) => vec![s],
        Some(Flags::Many(values)) => values,
    };
    for value in values {
        for token in value
            .to_ascii_lowercase()
            .split(|c: char| c.is_whitespace() || ",;/|".contains(c))
        {
            let compact = match token {
                "cert" | "certify" => "c",
                "sign" | "signing" => "s",
                "enc" | "encr" | "encrypt" | "encryption" => "e",
                "auth" | "authenticate" | "authentication" => "a",
                s if s.chars().all(|c| "csea".contains(c)) => s,
                _ => continue,
            };
            for flag in compact.chars() {
                found.insert(match flag {
                    'c' => Certify,
                    's' => Sign,
                    'e' => Encrypt,
                    _ => Auth,
                });
            }
        }
    }
    found
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Algorithm {
    family: &'static str,
    label: String,
    bits: Option<u32>,
    status: &'static str,
    self_sig_hash: Option<String>,
    has_weak_self_sig: bool,
    has_weak_algorithm: bool,
    reasons: Vec<&'static str>,
}

fn compact(raw: &str) -> String {
    raw.chars()
        .filter(|c| !c.is_whitespace() && !matches!(c, '-' | '_' | '/'))
        .collect::<String>()
        .to_ascii_lowercase()
}

fn inspect(key: &Component) -> Algorithm {
    let name = compact(&key.algorithm);
    let prefix = name.trim_end_matches(|c: char| c.is_ascii_digit());
    let mut bits = key.bits.or_else(|| name[prefix.len()..].parse().ok());
    let (family, mut status, reason) = match name.as_str() {
        "ed25519" => {
            bits = Some(255);
            ("Ed25519", "strong", None)
        }
        "cv25519" | "x25519" | "curve25519" => {
            bits = Some(255);
            ("Cv25519", "strong", None)
        }
        "ed448" => ("Ed448", "strong", None),
        "cv448" | "x448" | "curve448" => ("Cv448", "strong", None),
        _ if prefix == "rsa" => match bits {
            Some(0..=2047) => ("RSA", "weak", Some("weak_rsa_size")),
            Some(2048..=3071) => ("RSA", "acceptable", Some("rsa_2048_legacy")),
            Some(_) => ("RSA", "strong", None),
            None => ("RSA", "unknown", Some("unknown_rsa_size")),
        },
        _ if prefix == "dsa" => ("DSA", "weak", Some("deprecated_dsa")),
        _ if matches!(prefix, "elg" | "elgamal" | "elge" | "elgamale") => {
            ("ElGamal", "weak", Some("deprecated_elgamal"))
        }
        _ => ("Unknown", "unknown", Some("unknown_algorithm")),
    };
    let self_sig_hash = key.self_sig_hash.as_deref().map(|s| {
        let hash = compact(s).to_ascii_uppercase();
        match hash.strip_prefix("SHA") {
            Some(n) => format!("SHA-{n}"),
            None => hash,
        }
    });
    let has_weak_self_sig = matches!(
        self_sig_hash.as_deref(),
        Some("SHA-1" | "MD5" | "RIPEMD160")
    );
    let has_weak_algorithm = status == "weak";
    let mut reasons: Vec<_> = reason.into_iter().collect();
    if has_weak_self_sig {
        reasons.push("weak_self_signature");
        status = "weak";
    }
    let label = match (family, bits) {
        ("RSA" | "DSA" | "ElGamal", Some(n)) => format!("{family} {n}"),
        _ if key.algorithm.is_empty() => family.to_owned(),
        _ => key.algorithm.clone(),
    };
    Algorithm {
        family,
        label,
        bits,
        status,
        self_sig_hash,
        has_weak_self_sig,
        has_weak_algorithm,
        reasons,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Assessment {
    algorithm: Algorithm,
    expiry_status: &'static str,
    expires_at: Option<String>,
    days_until_expiry: Option<i64>,
    revoked: bool,
    revoked_at: Option<String>,
    is_active: bool,
    capabilities: BTreeSet<Capability>,
}

fn assess(key: Component, now: i64) -> Result<Assessment, AppError> {
    let algorithm = inspect(&key);
    let expiry = timestamp(key.expires_at)?;
    let remaining = expiry.map(|date| date.timestamp_millis().saturating_sub(now));
    let expiry_status = match remaining {
        None => "no_expiry",
        Some(ms) if ms <= 0 => "expired",
        Some(ms) if ms <= 30 * DAY => "expiring_soon",
        _ => "valid",
    };
    let days_until_expiry = remaining.map(|ms| ms / DAY + (ms % DAY).signum());
    let revoked_at = timestamp(key.revoked_at)?;
    let revoked = key.revoked
        || revoked_at.is_some()
        || [key.status, key.trust]
            .into_iter()
            .flatten()
            .any(|s| s.trim().eq_ignore_ascii_case("revoked"));
    let iso = |date: DateTime<Utc>| date.to_rfc3339_opts(SecondsFormat::Millis, true);
    Ok(Assessment {
        algorithm,
        expiry_status,
        expires_at: expiry.map(iso),
        days_until_expiry,
        revoked,
        revoked_at: revoked_at.map(iso),
        is_active: !revoked && expiry_status != "expired",
        capabilities: capabilities(key.capabilities),
    })
}

#[derive(Serialize)]
struct Subkey {
    id: String,
    #[serde(flatten)]
    assessment: Assessment,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Health {
    fingerprint: String,
    formatted_fingerprint: String,
    key_id: String,
    display_name: String,
    email: String,
    #[serde(flatten)]
    primary: Assessment,
    subkeys: Vec<Subkey>,
    grade: &'static str,
    issues: Vec<&'static str>,
    needs_action: bool,
    priority_score: i64,
    rotation_checklist: Checklist,
}

#[derive(Serialize)]
struct Checklist {
    strategy: &'static str,
    urgency: &'static str,
    steps: Vec<&'static str>,
}

fn checklist(primary: &Assessment, grade: &'static str, issues: &[&str]) -> Checklist {
    let mut steps = vec!["Back up your keyring and revocation certificate offline."];
    let strategy = if primary.revoked || primary.algorithm.status == "weak" {
        steps.push("Stop using this key. Create a fresh Ed25519 primary and Cv25519 encryption subkey with finite expiry.");
        "replace_key"
    } else {
        let mut strategy = "routine_rotation";
        if primary.algorithm.status == "unknown" {
            steps.push("Inspect the algorithm locally before trusting this key.");
            strategy = "inspect_algorithm";
        }
        if primary.algorithm.status == "acceptable" {
            steps.push("Plan migration to Ed25519 or RSA 3072+.");
            strategy = "upgrade_algorithm";
        }
        if primary.expiry_status == "no_expiry" {
            steps.push("Set a finite expiration date.");
            if strategy == "routine_rotation" {
                strategy = "set_expiry";
            }
        } else if primary.expiry_status != "valid" {
            steps.push("Extend the primary key only if still secure, or replace it.");
            strategy = "extend_or_rotate_subkey";
        }
        if issues
            .iter()
            .any(|s| s.starts_with("subkey_") || *s == "missing_encrypt_capability")
        {
            steps.push(
                "Replace weak or expiring subkeys and check for an active encryption subkey.",
            );
            strategy = "rotate_subkey";
        }
        if strategy == "routine_rotation" {
            steps.push("Review subkey rotation dates.");
        }
        strategy
    };
    steps.extend([
        "Revoke compromised keys and retired weak subkeys.",
        "Verify the full fingerprint with contacts out of band.",
        "Import the verified public key into guvercin.",
    ]);
    Checklist {
        strategy,
        urgency: if grade == "strong" { "routine" } else { grade },
        steps,
    }
}

fn evaluate(key: Key, now: i64) -> Result<Health, AppError> {
    let fingerprint = hex(&key.primary.fingerprint);
    let formatted_fingerprint = format_fingerprint(&fingerprint);
    let mut key_id = hex(&key.primary.key_id);
    if key_id.is_empty() {
        // V6 uses the high 64 bits, V4 the low 64 bits.
        key_id = match fingerprint.len() {
            64 => fingerprint[..16].to_owned(),
            40 => fingerprint[24..].to_owned(),
            _ => String::new(),
        };
    }
    let mut primary = assess(key.primary, now)?;
    if !primary.is_active {
        primary.capabilities.clear();
    }
    let mut subkeys = Vec::new();
    let mut had_encrypt = false;
    let mut weak_subkey = false;
    let mut soonest = None;
    for (i, sub) in key.subkeys.into_iter().enumerate() {
        let id = if !sub.fingerprint.is_empty() {
            sub.fingerprint.clone()
        } else if !sub.key_id.is_empty() {
            sub.key_id.clone()
        } else {
            format!("subkey-{}", i + 1)
        };
        let mut assessment = assess(sub, now)?;
        assessment.is_active &= primary.is_active;
        had_encrypt |= assessment.capabilities.contains(&Capability::Encrypt);
        if assessment.is_active {
            primary
                .capabilities
                .extend(assessment.capabilities.iter().copied());
            weak_subkey |= assessment.algorithm.status == "weak";
            if assessment.expiry_status == "expiring_soon" {
                soonest = soonest
                    .into_iter()
                    .chain(assessment.days_until_expiry)
                    .min();
            }
        }
        subkeys.push(Subkey { id, assessment });
    }

    let mut issues = Vec::new();
    let mut priority_score = 0;
    if primary.revoked {
        issues.push("revoked");
        priority_score += 300;
    }
    if primary.expiry_status == "expired" {
        issues.push("expired");
        priority_score += 250;
    }
    if primary.algorithm.has_weak_self_sig {
        issues.push("weak_self_signature");
    }
    if primary.algorithm.has_weak_algorithm {
        issues.push("weak_algorithm");
    }
    if weak_subkey {
        issues.push("subkey_weak_algorithm");
    }
    if weak_subkey || primary.algorithm.status == "weak" {
        priority_score += 200;
    }
    let critical = !issues.is_empty();

    match primary.expiry_status {
        "expiring_soon" => {
            issues.push("expiring_soon");
            priority_score += 180 - primary.days_until_expiry.unwrap_or_default();
        }
        "no_expiry" => {
            issues.push("no_expiry");
            priority_score += 30;
        }
        _ => {}
    }
    match primary.algorithm.status {
        "acceptable" => {
            issues.push("legacy_rsa_2048");
            priority_score += 60;
        }
        "unknown" => {
            issues.push("unknown_algorithm");
            priority_score += 60;
        }
        _ => {}
    }
    if let Some(days) = soonest {
        if primary.expiry_status != "expiring_soon" {
            issues.push("subkey_expiring_soon");
        }
        priority_score += 150 - days;
    }
    if primary.is_active && had_encrypt && !primary.capabilities.contains(&Capability::Encrypt) {
        issues.push("missing_encrypt_capability");
    }
    let needs_action = !issues.is_empty();
    let grade = if critical {
        priority_score += 1000;
        "critical"
    } else if needs_action {
        priority_score += 500;
        "attention"
    } else {
        "strong"
    };
    let rotation_checklist = checklist(&primary, grade, &issues);
    Ok(Health {
        fingerprint,
        formatted_fingerprint,
        key_id,
        display_name: key.display_name,
        email: key.email,
        primary,
        subkeys,
        grade,
        issues,
        needs_action,
        priority_score,
        rotation_checklist,
    })
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Counts {
    total: usize,
    strong: usize,
    attention: usize,
    critical: usize,
    expired: usize,
    expiring_soon: usize,
    no_expiry: usize,
    revoked: usize,
    weak_algorithm: usize,
    needs_action: usize,
}

fn summarize(keys: Vec<Key>, now: i64) -> Result<Value, AppError> {
    let mut keys = keys
        .into_iter()
        .map(|k| evaluate(k, now))
        .collect::<Result<Vec<_>, _>>()?;
    keys.sort_by_cached_key(|k| {
        let name = if k.display_name.is_empty() {
            &k.email
        } else {
            &k.display_name
        };
        (
            std::cmp::Reverse(k.priority_score),
            name.to_lowercase(),
            k.fingerprint.clone(),
        )
    });
    let mut counts = Counts::default();
    let mut prioritized = Vec::new();
    for key in &keys {
        counts.total += 1;
        match key.grade {
            "critical" => counts.critical += 1,
            "attention" => counts.attention += 1,
            _ => counts.strong += 1,
        }
        match key.primary.expiry_status {
            "expired" => counts.expired += 1,
            "expiring_soon" => counts.expiring_soon += 1,
            "no_expiry" => counts.no_expiry += 1,
            _ => {}
        }
        if key.primary.revoked {
            counts.revoked += 1;
        }
        if key.primary.algorithm.status == "weak" || key.issues.contains(&"subkey_weak_algorithm") {
            counts.weak_algorithm += 1;
        }
        if key.needs_action {
            prioritized.push(key);
        }
    }
    counts.needs_action = prioritized.len();
    let overall = keys.first().map_or("empty", |k| k.grade);
    Ok(json!({"counts":counts,"overallGrade":overall,"keys":keys,"prioritized":prioritized}))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_800_000_000_000;
    fn key(value: Value) -> Key {
        serde_json::from_value(value).unwrap()
    }
    fn audit(value: Value) -> Health {
        evaluate(key(value), NOW).unwrap()
    }

    #[test]
    fn modern_algorithms_and_rsa_thresholds() {
        for name in [
            "Ed25519", "Cv25519", "Ed448", "x25519", "RSA 3072", "rsa4096",
        ] {
            let h =
                audit(json!({"algorithm":name,"expires_at":NOW+31*DAY,"self_sig_hash":"SHA-256"}));
            assert_eq!(h.grade, "strong", "{name}");
            assert!(!h.needs_action);
            assert_eq!(h.rotation_checklist.strategy, "routine_rotation");
        }
        for (bits, status, grade) in [
            (1024, "weak", "critical"),
            (2047, "weak", "critical"),
            (2048, "acceptable", "attention"),
            (3071, "acceptable", "attention"),
            (3072, "strong", "strong"),
        ] {
            let h = audit(json!({"algorithm":"RSA","bits":bits,"expiresAt":NOW+90*DAY}));
            assert_eq!((h.primary.algorithm.status, h.grade), (status, grade));
        }
        for name in ["RSA", "ECDSA", "unrecognized"] {
            assert_eq!(
                audit(json!({"algorithm":name,"expiresAt":NOW+60*DAY})).grade,
                "attention"
            );
        }
    }

    #[test]
    fn weak_algorithms_and_digests_override_good_expiry() {
        for name in ["RSA-1024", "DSA 3072", "ElGamal", "elg-e"] {
            let h = audit(json!({"algorithm":name,"expiresAt":NOW+90*DAY}));
            assert_eq!(h.grade, "critical");
            assert!(h.issues.contains(&"weak_algorithm"));
            assert_eq!(h.rotation_checklist.strategy, "replace_key");
        }
        for hash in ["sha1", "SHA-1", "sha_1", "Md5"] {
            let h = audit(json!({"algorithm":"Ed448","selfSigHash":hash,"expiresAt":NOW+90*DAY}));
            assert_eq!(h.grade, "critical");
            assert_eq!(h.issues, ["weak_self_signature"]);
        }
    }

    #[test]
    fn expiry_cutoffs_and_rounding() {
        for (delta, status, days) in [
            (-1, "expired", -1),
            (0, "expired", 0),
            (1, "expiring_soon", 1),
            (30 * DAY, "expiring_soon", 30),
            (30 * DAY + 1, "valid", 31),
        ] {
            let h = audit(json!({"algorithm":"Ed25519","expiresAt":NOW+delta}));
            assert_eq!(h.primary.expiry_status, status);
            assert_eq!(h.primary.days_until_expiry, Some(days));
        }
        for value in [json!(null), json!("never"), json!(0)] {
            let h = audit(json!({"algorithm":"Ed25519","expiresAt":value}));
            assert_eq!(h.primary.expiry_status, "no_expiry");
            assert_eq!(h.rotation_checklist.strategy, "set_expiry");
        }
        for value in [
            json!(NOW / 1000),
            json!("1800000000"),
            json!("2027-01-15T08:00:00Z"),
        ] {
            assert_eq!(
                audit(json!({"expires_at":value})).primary.days_until_expiry,
                Some(0)
            );
        }
        assert!(evaluate(key(json!({"expiresAt":"bad date"})), NOW).is_err());
    }

    #[test]
    fn fingerprints_and_key_ids() {
        let v4 = audit(json!({"fingerprint":"0x51e84fbfbcd4af800903:86d52ad72cca2c39f415"}));
        assert_eq!(
            v4.formatted_fingerprint,
            "51E8 4FBF BCD4 AF80 0903  86D5 2AD7 2CCA 2C39 F415"
        );
        assert_eq!(v4.key_id, "2AD72CCA2C39F415");
        let v6 = audit(json!({"fingerprint":format!("{}{}","a".repeat(32),"b".repeat(32))}));
        assert_eq!(
            v6.formatted_fingerprint,
            "AAAA AAAA AAAA AAAA AAAA AAAA AAAA AAAA  BBBB BBBB BBBB BBBB BBBB BBBB BBBB BBBB"
        );
        assert_eq!(v6.key_id, "AAAAAAAAAAAAAAAA");
        assert!(hex("abcd!").is_empty());
    }

    #[test]
    fn revoked_primary_disables_all_capabilities() {
        for mut value in [
            json!({"revoked":true}),
            json!({"trust":"Revoked"}),
            json!({"revoked_at":NOW-1}),
        ] {
            value["capabilities"] = json!("CS");
            value["subkeys"] = json!([{"usage":"encrypt"}]);
            let h = audit(value);
            assert_eq!(h.grade, "critical");
            assert!(h.primary.capabilities.is_empty());
            assert!(!h.subkeys[0].assessment.is_active);
            assert_eq!(h.rotation_checklist.strategy, "replace_key");
        }
    }

    #[test]
    fn active_subkeys_only_and_stable_capability_order() {
        let mut value = json!({"algorithm":"Ed25519","expiresAt":NOW+90*DAY,"capabilities":"sC","subkeys":[
            {"algorithm":"DSA","usage":"e","revoked":true},
            {"algorithm":"RSA1024","usage":"encrypt","expiresAt":NOW},
            {"algorithm":"Ed448","usage":["auth","sign"],"expiresAt":NOW+DAY}
        ]});
        let h = audit(value.clone());
        assert_eq!(h.grade, "attention");
        assert!(h.issues.contains(&"missing_encrypt_capability"));
        assert!(h.issues.contains(&"subkey_expiring_soon"));
        value["subkeys"][0]["revoked"] = json!(false);
        let h = audit(value);
        assert_eq!(h.grade, "critical");
        assert!(h.issues.contains(&"subkey_weak_algorithm"));
        assert_eq!(
            json!(h.primary.capabilities),
            json!(["Certify", "Sign", "Encrypt", "Auth"])
        );
        assert_eq!(h.rotation_checklist.strategy, "rotate_subkey");
    }

    #[test]
    fn summary_counts_overlaps_once_and_orders_actionable_keys() {
        let empty = summarize(vec![], NOW).unwrap();
        assert_eq!(empty["overallGrade"], "empty");
        assert_eq!(empty["prioritized"], json!([]));
        let keys = vec![
            key(json!({"algorithm":"Ed448","expiresAt":NOW+40*DAY})),
            key(json!({"algorithm":"Ed448","expiresAt":NOW+20*DAY})),
            key(json!({"algorithm":"Ed448","expiresAt":NOW+DAY})),
            key(json!({"algorithm":"DSA","subkeys":[{"algorithm":"DSA"}]})),
            key(json!({"algorithm":"Ed448","revoked":true,"expiresAt":NOW})),
        ];
        let result = summarize(keys, NOW).unwrap();
        assert_eq!(result["overallGrade"], "critical");
        assert_eq!(
            result["counts"],
            json!({"total":5,"strong":1,"attention":2,"critical":2,"needsAction":4,"noExpiry":1,"expired":1,"expiringSoon":2,"revoked":1,"weakAlgorithm":1})
        );
        let list = result["prioritized"].as_array().unwrap();
        assert_eq!(list.len(), 4);
        assert_eq!(list[0]["revoked"], true);
        assert_eq!(list[2]["daysUntilExpiry"], 1);
        assert_eq!(list[3]["daysUntilExpiry"], 20);
    }
}
