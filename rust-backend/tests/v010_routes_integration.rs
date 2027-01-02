//! Exhaustive live Axum integration tests exercising every mounted v0.10.0
//! HTTP route via `tower::ServiceExt::oneshot` against the real `api_router`.

use std::path::PathBuf;

use axum::{
    body::{to_bytes, Body},
    http::{header, HeaderMap, Method, Request, StatusCode},
    response::Response,
    Router,
};
use chrono::Local;
use rust_backend::{
    build_api_router,
    cold_vault::{self, VaultMessageRecord},
    cold_vault_store::ColdVaultStore,
    new_api_token,
};
use serde_json::{json, Value};
use sqlx::{sqlite::SqliteConnectOptions, SqlitePool};
use tempfile::TempDir;
use tower::ServiceExt;

const DAY_MS: i64 = 86_400_000;
const SHA256_ABC: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

struct TestHarness {
    router: Router,
    token: String,
    root: PathBuf,
    _dir: TempDir,
}

impl TestHarness {
    async fn new() -> Self {
        let dir = tempfile::tempdir().expect("create tempdir");
        // macOS maps /var -> /private/var; canonicalize so Cold Vault's strict
        // symlink-free ancestor validation accepts files under this temp dir.
        #[cfg(unix)]
        let root = dir.path().canonicalize().expect("canonicalize tempdir");
        #[cfg(not(unix))]
        let root = dir.path().to_path_buf();

        std::fs::write(
            root.join("security_settings.json"),
            r#"{"data_encrypted":false}"#,
        )
        .expect("write plaintext security_settings.json");

        let token = new_api_token();
        let router = build_api_router(Some(root.clone()), token.clone())
            .await
            .expect("build real api_router");

        // Seed two accounts directly in general.db for stateful per-account routes.
        let general = Self::connect_sqlite(&root.join("general.db")).await;
        sqlx::query(
            "INSERT INTO accounts (account_id, email_address, display_name)
             VALUES (1, 'alice@example.org', 'Alice'), (2, 'bob@example.org', 'Bob')",
        )
        .execute(&general)
        .await
        .expect("seed accounts");
        general.close().await;

        Self {
            router,
            token,
            root,
            _dir: dir,
        }
    }

    async fn connect_sqlite(path: &std::path::Path) -> SqlitePool {
        let opts = SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(false);
        SqlitePool::connect_with(opts)
            .await
            .expect("connect sqlite")
    }

    async fn user_db(&self, account_id: i64) -> SqlitePool {
        Self::connect_sqlite(&self.root.join(format!("{account_id}.db"))).await
    }

    async fn send_raw(
        &self,
        method: Method,
        uri: &str,
        auth: Option<&str>,
        content_type: Option<&str>,
        body: Body,
    ) -> Response {
        let mut builder = Request::builder().method(method).uri(uri);
        if let Some(auth_val) = auth {
            builder = builder.header(header::AUTHORIZATION, auth_val);
        }
        if let Some(ct) = content_type {
            builder = builder.header(header::CONTENT_TYPE, ct);
        }
        let req = builder.body(body).expect("build request");
        self.router.clone().oneshot(req).await.expect("oneshot")
    }

    async fn send_authed(&self, method: Method, uri: &str, body: Option<String>) -> Response {
        let auth = format!("Bearer {}", self.token);
        let ct = body.as_ref().map(|_| "application/json");
        let payload = body.map(Body::from).unwrap_or_else(Body::empty);
        let response = self.send_raw(method, uri, Some(&auth), ct, payload).await;
        assert_eq!(
            response
                .headers()
                .get("referrer-policy")
                .and_then(|v| v.to_str().ok()),
            Some("no-referrer"),
            "missing referrer-policy on {uri}"
        );
        assert_eq!(
            response
                .headers()
                .get("x-content-type-options")
                .and_then(|v| v.to_str().ok()),
            Some("nosniff"),
            "missing x-content-type-options on {uri}"
        );
        response
    }

    async fn call_json(
        &self,
        method: Method,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, HeaderMap, Value) {
        let serialized = body.map(|v| v.to_string());
        let response = self.send_authed(method, uri, serialized).await;
        let status = response.status();
        let headers = response.headers().clone();
        let bytes = to_bytes(response.into_body(), 4 * 1024 * 1024)
            .await
            .expect("read body");
        let parsed = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes)
                .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
        };
        (status, headers, parsed)
    }

    async fn get(&self, uri: &str) -> (StatusCode, HeaderMap, Value) {
        self.call_json(Method::GET, uri, None).await
    }

    async fn post(&self, uri: &str, body: Value) -> (StatusCode, HeaderMap, Value) {
        self.call_json(Method::POST, uri, Some(body)).await
    }

    async fn put(&self, uri: &str, body: Value) -> (StatusCode, HeaderMap, Value) {
        self.call_json(Method::PUT, uri, Some(body)).await
    }

    async fn patch(&self, uri: &str, body: Value) -> (StatusCode, HeaderMap, Value) {
        self.call_json(Method::PATCH, uri, Some(body)).await
    }

    async fn delete(&self, uri: &str) -> (StatusCode, HeaderMap, Value) {
        self.call_json(Method::DELETE, uri, None).await
    }
}

fn assert_no_store(headers: &HeaderMap, context: &str) {
    assert_eq!(
        headers
            .get(header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("no-store"),
        "expected Cache-Control: no-store on {context}"
    );
}

/* ─── 1. Auth middleware, CORS, and mounted route guardrails ─────── */

#[tokio::test]
async fn auth_middleware_cors_and_security_headers_guard_all_v010_routes() {
    let app = TestHarness::new().await;

    let mounted_v010_routes: &[(Method, &str)] = &[
        (Method::POST, "/api/cold-vault/1/plan"),
        (Method::POST, "/api/cold-vault/1/search"),
        (Method::POST, "/api/cold-vault/1/verify"),
        (Method::POST, "/api/cold-vault/verify-store"),
        (Method::POST, "/api/cold-vault/archive-preview"),
        (Method::POST, "/api/sync/protocol/plan"),
        (Method::POST, "/api/sync/protocol/checkpoint"),
        (Method::POST, "/api/jmap/validate-url"),
        (Method::POST, "/api/jmap/discover"),
        (Method::POST, "/api/jmap/mailboxes"),
        (Method::POST, "/api/jmap/sync/changes"),
        (Method::POST, "/api/jmap/messages/preview"),
        (Method::POST, "/api/jmap/requests/build"),
        (Method::POST, "/api/jmap/responses/validate"),
        (Method::POST, "/api/ms-graph/validate"),
        (Method::POST, "/api/ms-graph/folders"),
        (Method::POST, "/api/ms-graph/folders/parse"),
        (Method::POST, "/api/ms-graph/delta"),
        (Method::POST, "/api/ms-graph/delta/parse"),
        (Method::POST, "/api/ms-graph/messages/fetch"),
        (Method::POST, "/api/ms-graph/messages/parse"),
        (Method::POST, "/api/calendar/slots/find"),
        (Method::POST, "/api/calendar/slots/conflicts"),
        (Method::POST, "/api/calendar/slots/summary"),
        (Method::POST, "/api/calendar/ics/parse"),
        (Method::POST, "/api/calendar/ics/reply"),
        (Method::POST, "/api/contacts/dedupe/scan"),
        (Method::POST, "/api/contacts/dedupe/merge-preview"),
        (Method::POST, "/api/rules/v2/validate"),
        (Method::POST, "/api/rules/v2/dry-run"),
        (Method::POST, "/api/attachments/index/summarize"),
        (Method::POST, "/api/attachments/index/duplicates"),
        (Method::POST, "/api/security/headers/analyze"),
        (Method::POST, "/api/backup/verify-manifest"),
        (Method::POST, "/api/pgp/health/evaluate"),
        (Method::POST, "/api/pgp/health/keyring-summary"),
        (Method::POST, "/api/signatures/render"),
        (Method::POST, "/api/signatures/select"),
        (Method::POST, "/api/compose/schedule/validate"),
        (Method::POST, "/api/compose/schedule/group"),
        (Method::POST, "/api/privacy/report/summarize"),
        (Method::POST, "/api/mail/thread/timeline"),
        (Method::POST, "/api/mail/print/build"),
        (Method::POST, "/api/snippets/expand"),
        (Method::POST, "/api/snippets/match"),
        (Method::POST, "/api/import/migration/plan"),
        (Method::POST, "/api/shortcuts/validate"),
        (Method::GET, "/api/offline/1/inbox-health"),
        (Method::GET, "/api/studio/themes"),
        (Method::POST, "/api/studio/themes"),
        (Method::DELETE, "/api/studio/themes/99999"),
        (Method::GET, "/api/storage/1/budget"),
        (Method::POST, "/api/storage/1/evict-local"),
        (Method::GET, "/api/focus/workspaces"),
        (Method::PUT, "/api/focus/workspaces"),
        (Method::GET, "/api/focus/gatekeeper"),
        (Method::PUT, "/api/focus/gatekeeper"),
        (Method::GET, "/api/smart-views/1"),
        (Method::POST, "/api/smart-views/1"),
        (Method::PATCH, "/api/smart-views/1/99999"),
        (Method::DELETE, "/api/smart-views/1/99999"),
        (Method::GET, "/api/triage/1/decisions"),
        (Method::PUT, "/api/triage/1/decisions"),
        (Method::DELETE, "/api/triage/1/decisions/example.org"),
        (Method::GET, "/api/triage/1/bundles"),
        (Method::PUT, "/api/triage/1/bundles"),
        (Method::GET, "/api/offline/1/travel-readiness"),
        (Method::GET, "/api/reading-queue/1"),
        (Method::POST, "/api/reading-queue/1"),
        (Method::DELETE, "/api/reading-queue/1"),
        (Method::GET, "/api/private-notes/1"),
        (Method::PUT, "/api/private-notes/1"),
        (Method::DELETE, "/api/private-notes/1"),
        (Method::GET, "/api/aliases/1"),
        (Method::POST, "/api/aliases/1"),
        (Method::PATCH, "/api/aliases/1/99999"),
        (Method::DELETE, "/api/aliases/1/99999"),
        (Method::POST, "/api/search/1/analyze"),
        (Method::POST, "/api/rss/1/fetch"),
    ];

    for (method, uri) in mounted_v010_routes {
        // Missing token -> 401
        let unauth = app
            .send_raw(method.clone(), uri, None, None, Body::empty())
            .await;
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED, "{method} {uri}");

        // Wrong token -> 401
        let wrong = app
            .send_raw(
                method.clone(),
                uri,
                Some("Bearer not-the-real-token"),
                None,
                Body::empty(),
            )
            .await;
        assert_eq!(wrong.status(), StatusCode::UNAUTHORIZED, "{method} {uri}");

        // Valid token -> route is mounted (never 401 or 405; and not router 404 unless entity lookup)
        let ok = app.send_authed(method.clone(), uri, None).await;
        assert_ne!(ok.status(), StatusCode::UNAUTHORIZED, "{method} {uri}");
        assert_ne!(
            ok.status(),
            StatusCode::METHOD_NOT_ALLOWED,
            "{method} {uri}"
        );
        if !uri.contains("99999") {
            assert_ne!(ok.status(), StatusCode::NOT_FOUND, "{method} {uri}");
        }
    }

    // Legacy query token is rejected.
    let legacy = app
        .send_raw(
            Method::GET,
            &format!("/api/studio/themes?_guv_token={}", app.token),
            None,
            None,
            Body::empty(),
        )
        .await;
    assert_eq!(legacy.status(), StatusCode::UNAUTHORIZED);

    // CORS allows tauri://localhost and denies untrusted origins.
    let trusted_req = Request::builder()
        .method(Method::GET)
        .uri("/api/studio/themes")
        .header(header::ORIGIN, "tauri://localhost")
        .header(header::AUTHORIZATION, format!("Bearer {}", app.token))
        .body(Body::empty())
        .unwrap();
    let trusted_res = app.router.clone().oneshot(trusted_req).await.unwrap();
    assert_eq!(trusted_res.status(), StatusCode::OK);
    assert_eq!(
        trusted_res.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
        "tauri://localhost"
    );

    let untrusted_req = Request::builder()
        .method(Method::GET)
        .uri("/api/studio/themes")
        .header(header::ORIGIN, "https://attacker.example")
        .header(header::AUTHORIZATION, format!("Bearer {}", app.token))
        .body(Body::empty())
        .unwrap();
    let untrusted_res = app.router.clone().oneshot(untrusted_req).await.unwrap();
    assert!(!untrusted_res
        .headers()
        .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN));
}

/* ─── 2. Cold Vault routes ───────────────────────────────────────── */

#[tokio::test]
async fn cold_vault_routes_plan_search_verify_store_and_archive_preview() {
    let app = TestHarness::new().await;

    // Trigger creation/migration of 1.db via plan on an empty cache first.
    let (status, headers, empty_plan) = app.post("/api/cold-vault/1/plan", json!({})).await;
    assert_eq!(status, StatusCode::OK);
    assert_no_store(&headers, "/api/cold-vault/1/plan");
    assert_eq!(empty_plan["candidate_count"], 0);

    // Seed local_mail_cache & offline_sync_queue in 1.db.
    let pool = app.user_db(1).await;
    sqlx::query(
        "INSERT INTO local_mail_cache (uid, folder, uid_validity, date_ms, raw_rfc822) VALUES
         ('10', 'INBOX', 7, 1000, X'01020304'),
         ('11', 'INBOX', 7, 2000, X'0506'),
         ('12', 'INBOX', 7, 1000, NULL),
         ('13', 'INBOX', 7, 1000, X'07'),
         ('14', 'Archive', 7, 1000, X'08')",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO offline_sync_queue (action_type, target_uid, target_folder, uid_validity)
         VALUES ('delete', '13', 'INBOX', 7)",
    )
    .execute(&pool)
    .await
    .unwrap();
    pool.close().await;

    // Plan filters by folder + before_ms and excludes pending-delete UID 13.
    let (status, headers, plan) = app
        .post(
            "/api/cold-vault/1/plan",
            json!({"folder": "inbox", "before_ms": 2000}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_no_store(&headers, "cold-vault plan");
    assert_eq!(plan["candidate_count"], 1);
    assert_eq!(plan["raw_bytes"], 4);
    assert_eq!(plan["skipped_count"], 1);
    assert_eq!(plan["candidates"][0]["uid"], "10");

    // Unknown account fails closed without creating 999.db.
    let (status, headers, _) = app.post("/api/cold-vault/999/plan", json!({})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_no_store(&headers, "cold-vault unknown account");
    assert!(!app.root.join("999.db").exists());

    // Standalone encrypted .guvercin-vault search & verify.
    let vault_path = app.root.join("archive.guvercin-vault");
    let passphrase = "guvercin-strong-vault-passphrase";
    cold_vault::create_vault(
        &vault_path,
        passphrase,
        [VaultMessageRecord {
            folder: "INBOX".into(),
            generation: 7,
            uid: "10".into(),
            raw_rfc822: b"Date: Thu, 01 Jan 2026 10:00:00 +0000\r\nFrom: boss@example.org\r\nSubject: Boarding Pass\r\n\r\nGate A12"
                .to_vec(),
        }],
    )
    .await
    .expect("create vault");

    let (status, headers, hits) = app
        .post(
            "/api/cold-vault/1/search",
            json!({
                "path": vault_path,
                "passphrase": passphrase,
                "query": {"keywords": "Gate"}
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_no_store(&headers, "cold-vault search");
    assert_eq!(hits.as_array().unwrap().len(), 1);
    assert_eq!(hits[0]["subject"], "Boarding Pass");

    let (status, headers, report) = app
        .post(
            "/api/cold-vault/1/verify",
            json!({"path": vault_path, "passphrase": passphrase}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_no_store(&headers, "cold-vault verify");
    assert_eq!(
        report,
        json!({"intact": 1, "corrupted": 0, "inventory_matches": true})
    );

    // Wrong passphrase never leaks passphrase or filename in error response.
    let wrong_secret = "leaked-wrong-passphrase-9876";
    let (status, headers, err) = app
        .post(
            "/api/cold-vault/1/verify",
            json!({"path": vault_path, "passphrase": wrong_secret}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_no_store(&headers, "cold-vault wrong passphrase");
    assert!(!err.to_string().contains(wrong_secret));
    assert!(!err.to_string().contains("archive.guvercin-vault"));

    // Path traversal, wrong extension, and symlink rejection.
    for bad_path in [
        PathBuf::from("relative.guvercin-vault"),
        app.root.join("sub/../archive.guvercin-vault"),
        app.root.join("archive.db"),
    ] {
        let (status, headers, _) = app
            .post(
                "/api/cold-vault/1/verify",
                json!({"path": bad_path, "passphrase": passphrase}),
            )
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad_path:?}");
        assert_no_store(&headers, "cold-vault bad path");
    }

    #[cfg(unix)]
    {
        let symlink_path = app.root.join("symlink.guvercin-vault");
        std::os::unix::fs::symlink(&vault_path, &symlink_path).unwrap();
        let (status, headers, _) = app
            .post(
                "/api/cold-vault/1/verify",
                json!({"path": symlink_path, "passphrase": passphrase}),
            )
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_no_store(&headers, "cold-vault symlink");
    }

    // Encrypted catalog ColdVaultStore verify-store.
    let catalog_path = app.root.join("catalog.guvercin-vault");
    let catalog_key = "catalog-passphrase-2026";
    let archive_id = {
        let conn = rusqlite::Connection::open(&catalog_path).unwrap();
        conn.execute_batch(&format!(
            "PRAGMA key='{catalog_key}'; PRAGMA cipher_compatibility=4;"
        ))
        .unwrap();
        let mut store = ColdVaultStore::migrate(conn).unwrap();
        store
            .archive(
                "local-1",
                1_700_000_000_000,
                &[VaultMessageRecord {
                    folder: "INBOX".into(),
                    generation: 1,
                    uid: "1".into(),
                    raw_rfc822: b"Date: Tue, 2 Jan 2024 10:00:00 +0000\r\nSubject: Hi\r\n\r\nBody"
                        .to_vec(),
                }],
            )
            .unwrap()
    };
    let (status, headers, verify_store_ok) = app
        .post(
            "/api/cold-vault/verify-store",
            json!({
                "path": catalog_path,
                "passphrase": catalog_key,
                "archive_id": archive_id
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_no_store(&headers, "cold-vault verify-store");
    assert_eq!(verify_store_ok["intact"], 1);
    assert_eq!(verify_store_ok["inventory_matches"], true);

    let (status, headers, _) = app
        .post(
            "/api/cold-vault/verify-store",
            json!({
                "path": catalog_path,
                "passphrase": "wrong-catalog-passphrase",
                "archive_id": archive_id
            }),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_no_store(&headers, "cold-vault verify-store wrong key");

    // Archive preview: happy path + duplicate rejection + empty rejection.
    let raw_bytes: Vec<u8> = b"Date: Tue, 2 Jan 2024 10:00:00 +0000\r\n\r\nhello".to_vec();
    let rec = json!({
        "folder": "INBOX",
        "generation": 1,
        "uid": "100",
        "raw_rfc822": raw_bytes
    });
    let (status, headers, preview) = app
        .post(
            "/api/cold-vault/archive-preview",
            json!({"source_id": "account-1", "records": [rec.clone()]}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_no_store(&headers, "cold-vault archive-preview");
    assert_eq!(preview["message_count"], 1);
    assert_eq!(preview["integrity"]["inventory_matches"], true);

    let (status, _, _) = app
        .post(
            "/api/cold-vault/archive-preview",
            json!({"source_id": "account-1", "records": [rec.clone(), rec]}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Oversized body (> 16 KiB on /plan) -> 413 PAYLOAD_TOO_LARGE + no-store.
    let (status, headers, _) = app
        .post(
            "/api/cold-vault/1/plan",
            json!({"folder": "x".repeat(20 * 1024)}),
        )
        .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_no_store(&headers, "cold-vault oversized");

    // Malformed JSON -> 400 BAD_REQUEST.
    let bad_json = app
        .send_authed(Method::POST, "/api/cold-vault/1/plan", Some("{".into()))
        .await;
    assert_eq!(bad_json.status(), StatusCode::BAD_REQUEST);
    assert_no_store(bad_json.headers(), "cold-vault malformed json");
}

/* ─── 3. Sync Engine routes ──────────────────────────────────────── */

#[tokio::test]
async fn sync_engine_routes_plan_and_checkpoint_across_imap_jmap_and_ms_graph() {
    let app = TestHarness::new().await;

    // IMAP CONDSTORE/QRESYNC plan + checkpoint advance + UIDVALIDITY reset.
    let imap_cp = json!({
        "protocol": "imap",
        "uid_validity": 4,
        "highest_modseq": 7,
        "last_uid": 3,
        "qresync_supported": true
    });
    let (status, headers, planned) = app
        .post("/api/sync/protocol/plan", json!({"checkpoint": imap_cp}))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_no_store(&headers, "sync plan imap");
    assert_eq!(planned["protocol"], "imap");
    assert!(planned["fetch_flags"]
        .as_str()
        .unwrap()
        .contains("CHANGEDSINCE 7"));

    let imap_page = json!({
        "protocol": "imap",
        "uid_validity": 4,
        "local_uids": [1, 2, 3],
        "vanished": [1],
        "flags": [[2, 9, true, false]],
        "new_uids": [5, 4]
    });
    let (status, headers, advanced) = app
        .post(
            "/api/sync/protocol/checkpoint",
            json!({"checkpoint": imap_cp, "page": imap_page}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_no_store(&headers, "sync checkpoint imap");
    assert_eq!(advanced["full_resync"], false);
    assert_eq!(advanced["checkpoint"]["highest_modseq"], 9);
    assert_eq!(advanced["checkpoint"]["last_uid"], 5);

    // UIDVALIDITY change triggers full_resync.
    let mut reset_page = imap_page.clone();
    reset_page["uid_validity"] = json!(99);
    let (status, _, reset) = app
        .post(
            "/api/sync/protocol/checkpoint",
            json!({"checkpoint": imap_cp, "page": reset_page}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(reset["full_resync"], true);
    assert!(reset["checkpoint"].is_null());

    // Regressing highest_modseq is rejected.
    let mut stale_page = imap_page.clone();
    stale_page["highest_modseq"] = json!(6);
    let (status, headers, _) = app
        .post(
            "/api/sync/protocol/checkpoint",
            json!({"checkpoint": imap_cp, "page": stale_page}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_no_store(&headers, "sync stale modseq");

    // JMAP plan + state advance + mismatched accountId rejection.
    let jmap_cp = json!({"protocol": "jmap", "account_id": "acc1", "state": "s1"});
    let (status, headers, jmap_plan) = app
        .post(
            "/api/sync/protocol/plan",
            json!({"checkpoint": jmap_cp, "max_changes": 25}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_no_store(&headers, "sync plan jmap");
    assert_eq!(jmap_plan["request"]["methodCalls"][0][0], "Email/changes");
    assert_eq!(jmap_plan["request"]["methodCalls"][0][1]["maxChanges"], 25);

    let (status, _, jmap_adv) = app
        .post(
            "/api/sync/protocol/checkpoint",
            json!({
                "checkpoint": jmap_cp,
                "page": {
                    "protocol": "jmap",
                    "changes": {
                        "accountId": "acc1",
                        "oldState": "s1",
                        "newState": "s2",
                        "hasMoreChanges": true,
                        "created": ["m1"],
                        "updated": [],
                        "destroyed": []
                    }
                }
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(jmap_adv["checkpoint"]["state"], "s2");
    assert_eq!(jmap_adv["has_more"], true);

    // MS Graph nextLink -> deltaLink + untrusted host rejection (SSRF guard).
    let graph_cp = json!({"protocol": "microsoft_graph", "folder_id": "inbox"});
    let next_link =
        "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=tok1";
    let (status, headers, graph_adv) = app
        .post(
            "/api/sync/protocol/checkpoint",
            json!({
                "checkpoint": graph_cp,
                "page": {
                    "protocol": "microsoft_graph",
                    "folder_id": "inbox",
                    "delta": {"value": [], "@odata.nextLink": next_link}
                }
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_no_store(&headers, "sync graph next");
    assert_eq!(graph_adv["has_more"], true);
    let next_cp = graph_adv["checkpoint"].clone();

    let (status, _, resumed) = app
        .post("/api/sync/protocol/plan", json!({"checkpoint": next_cp}))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(resumed["resume_url"], next_link);

    for evil_link in [
        "https://127.0.0.1/v1.0/me/messages/delta?$deltatoken=x",
        "https://evil.example/v1.0/me/messages/delta?$deltatoken=x",
    ] {
        let (status, _, _) = app
            .post(
                "/api/sync/protocol/checkpoint",
                json!({
                    "checkpoint": graph_cp,
                    "page": {
                        "protocol": "microsoft_graph",
                        "folder_id": "inbox",
                        "delta": {"value": [], "@odata.deltaLink": evil_link}
                    }
                }),
            )
            .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{evil_link}");
    }

    // Malformed JSON -> 400.
    let bad = app
        .send_authed(Method::POST, "/api/sync/protocol/plan", Some("{bad".into()))
        .await;
    assert_eq!(bad.status(), StatusCode::BAD_REQUEST);
    assert_no_store(bad.headers(), "sync malformed json");
}

/* ─── 4. JMAP routes + SSRF defenses ─────────────────────────────── */

#[tokio::test]
async fn jmap_routes_validation_discovery_builders_and_ssrf_defenses() {
    let app = TestHarness::new().await;

    // 1) /api/jmap/validate-url: valid public HTTPS + same-origin apiUrl.
    let (status, headers, ok) = app
        .post(
            "/api/jmap/validate-url",
            json!({
                "sessionUrl": "https://jmap.example.org/.well-known/jmap",
                "apiUrl": "https://jmap.example.org/jmap/api/"
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_no_store(&headers, "jmap validate-url");
    assert_eq!(ok["valid"], true);
    assert_eq!(ok["sameOrigin"], true);

    // SSRF & unsafe URL rejections.
    for unsafe_url in [
        "http://jmap.example.org/.well-known/jmap",
        "https://127.0.0.1/.well-known/jmap",
        "https://[::1]/.well-known/jmap",
        "https://10.0.0.1/.well-known/jmap",
        "https://172.16.0.1/.well-known/jmap",
        "https://192.168.1.1/.well-known/jmap",
        "https://169.254.169.254/latest/meta-data",
        "https://localhost/.well-known/jmap",
        "https://user:pass@jmap.example.org/.well-known/jmap",
        "https://jmap.example.org/.well-known/jmap#frag",
    ] {
        let (status, headers, err) = app
            .post("/api/jmap/validate-url", json!({"sessionUrl": unsafe_url}))
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{unsafe_url}");
        assert_eq!(err["code"], "unsafe_url", "{unsafe_url}");
        assert_no_store(&headers, "jmap ssrf reject");
    }

    // Cross-origin apiUrl rejected.
    let (status, _, err) = app
        .post(
            "/api/jmap/validate-url",
            json!({
                "sessionUrl": "https://jmap.example.org/.well-known/jmap",
                "apiUrl": "https://evil.example.org/jmap/api/"
            }),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(err["code"], "untrusted_origin");

    // 2) /api/jmap/discover (offline sessionDocument).
    let session_doc = json!({
        "capabilities": {
            "urn:ietf:params:jmap:core": {},
            "urn:ietf:params:jmap:mail": {}
        },
        "accounts": {
            "u1": {
                "name": "alice@example.org",
                "isPersonal": true,
                "isReadOnly": false,
                "accountCapabilities": {
                    "urn:ietf:params:jmap:mail": {}
                }
            }
        },
        "primaryAccounts": {
            "urn:ietf:params:jmap:mail": "u1"
        },
        "username": "alice@example.org",
        "apiUrl": "https://jmap.example.org/api/",
        "downloadUrl": "https://jmap.example.org/dl/{accountId}/{blobId}/{name}",
        "uploadUrl": "https://jmap.example.org/ul/{accountId}/",
        "eventSourceUrl": "https://jmap.example.org/events/",
        "state": "st-1"
    });
    let (status, headers, disc) = app
        .post(
            "/api/jmap/discover",
            json!({
                "sessionUrl": "https://jmap.example.org/.well-known/jmap",
                "sessionDocument": session_doc
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{disc}");
    assert_no_store(&headers, "jmap discover");
    assert_eq!(disc["primaryMailAccount"], "u1");
    assert_eq!(disc["coreCapability"], true);
    assert_eq!(disc["mailCapability"], true);

    // Discover with cross-origin sessionDocument apiUrl fails.
    let mut bad_doc = session_doc.clone();
    bad_doc["apiUrl"] = json!("https://attacker.example/api/");
    let (status, _, err) = app
        .post(
            "/api/jmap/discover",
            json!({
                "sessionUrl": "https://jmap.example.org/.well-known/jmap",
                "sessionDocument": bad_doc
            }),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(err["code"], "untrusted_origin");

    // 3) /api/jmap/mailboxes, /api/jmap/sync/changes, /api/jmap/messages/preview SSRF + token leak checks.
    let bad_secret = "jmap-secret-token\r\nX-Injected: 1";
    for (uri, payload) in [
        (
            "/api/jmap/mailboxes",
            json!({"sessionUrl": "https://127.0.0.1/.well-known/jmap", "token": "validtoken"}),
        ),
        (
            "/api/jmap/mailboxes",
            json!({"sessionUrl": "https://jmap.example.org/.well-known/jmap", "token": bad_secret}),
        ),
        (
            "/api/jmap/sync/changes",
            json!({"sessionUrl": "https://10.0.0.2/.well-known/jmap", "token": "validtoken", "sinceState": "s1"}),
        ),
        (
            "/api/jmap/sync/changes",
            json!({"sessionUrl": "https://jmap.example.org/.well-known/jmap", "token": "validtoken", "sinceState": " ", "maxChanges": 10}),
        ),
        (
            "/api/jmap/messages/preview",
            json!({"sessionUrl": "https://169.254.169.254/jmap", "token": "validtoken", "ids": ["m1"]}),
        ),
        (
            "/api/jmap/messages/preview",
            json!({"sessionUrl": "https://jmap.example.org/.well-known/jmap", "token": "validtoken", "ids": ["m1"], "mailboxId": "mb1"}),
        ),
        (
            "/api/jmap/messages/preview",
            json!({"sessionUrl": "https://jmap.example.org/.well-known/jmap", "token": "validtoken", "ids": ["m1", "m1"]}),
        ),
    ] {
        let (status, headers, err) = app.post(uri, payload).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{uri}");
        assert_no_store(&headers, uri);
        assert!(!err.to_string().contains("jmap-secret-token"));
    }

    // 4) /api/jmap/requests/build across all 5 operations.
    for (op, payload) in [
        (
            "mailbox_get",
            json!({"operation": "mailbox_get", "accountId": "u1"}),
        ),
        (
            "email_query",
            json!({"operation": "email_query", "accountId": "u1", "mailboxId": "mb1", "limit": 20}),
        ),
        (
            "email_get",
            json!({"operation": "email_get", "accountId": "u1", "ids": ["e1", "e2"]}),
        ),
        (
            "email_query_get",
            json!({"operation": "email_query_get", "accountId": "u1", "limit": 10}),
        ),
        (
            "email_changes",
            json!({"operation": "email_changes", "accountId": "u1", "sinceState": "s1", "maxChanges": 50}),
        ),
    ] {
        let (status, headers, built) = app.post("/api/jmap/requests/build", payload).await;
        assert_eq!(status, StatusCode::OK, "{op}");
        assert_no_store(&headers, "jmap build");
        assert_eq!(built["operation"], op);
        assert!(built["methodCallCount"].as_u64().unwrap() >= 1);
    }

    // 5) /api/jmap/responses/validate: Mailbox/get happy path + cannotCalculateChanges -> 409.
    let (status, headers, validated) = app
        .post(
            "/api/jmap/responses/validate",
            json!({
                "operation": "mailbox_get",
                "accountId": "u1",
                "response": {
                    "sessionState": "st-1",
                    "methodResponses": [[
                        "Mailbox/get",
                        {
                            "accountId": "u1",
                            "state": "mb-1",
                            "list": [{
                                "id": "mb1",
                                "name": "Inbox",
                                "role": "inbox",
                                "totalEmails": 12,
                                "unreadEmails": 3
                            }],
                            "notFound": []
                        },
                        "m1"
                    ]]
                }
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{validated}");
    assert_no_store(&headers, "jmap validate response");
    assert_eq!(
        validated["result"]["mailboxes"][0]["specialUseRole"],
        "inbox"
    );

    let (status, headers, conflict) = app
        .post(
            "/api/jmap/responses/validate",
            json!({
                "operation": "email_changes",
                "accountId": "u1",
                "sinceState": "old",
                "response": {
                    "sessionState": "st-2",
                    "methodResponses": [[
                        "error",
                        {"type": "cannotCalculateChanges"},
                        "c1"
                    ]]
                }
            }),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT, "{conflict}");
    assert_no_store(&headers, "jmap cannotCalculateChanges");
    assert_eq!(conflict["requiresFullSync"], true);

    // Oversized body on control route (> 32 KiB) -> 413 PAYLOAD_TOO_LARGE.
    let (status, headers, _) = app
        .post(
            "/api/jmap/validate-url",
            json!({"sessionUrl": "a".repeat(40 * 1024)}),
        )
        .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_no_store(&headers, "jmap oversized");
}

/* ─── 5. MS Graph routes + scope & SSRF defenses ─────────────────── */

#[tokio::test]
async fn ms_graph_routes_validation_parsers_scope_guards_and_ssrf_defenses() {
    let app = TestHarness::new().await;
    let delta_cursor =
        "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=dt1";
    let next_cursor =
        "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=sk1";

    // 1) /api/ms-graph/validate happy path.
    let (status, headers, ok) = app
        .post(
            "/api/ms-graph/validate",
            json!({
                "accessToken": "opaque-ms-token-abc",
                "scopes": ["openid", "https://graph.microsoft.com/Mail.Read"],
                "operation": "fetch_message_mime",
                "cursorUrl": delta_cursor,
                "resourceId": "sentItems"
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{ok}");
    assert_no_store(&headers, "ms-graph validate");
    assert_eq!(ok["valid"], true);
    assert_eq!(ok["cursorKindHint"], "delta");
    assert_eq!(ok["wellKnownRole"], "sent");
    assert!(!ok.to_string().contains("opaque-ms-token-abc"));

    // Mail.ReadBasic is insufficient for fetch_message_mime -> 403.
    let (status, headers, err) = app
        .post(
            "/api/ms-graph/validate",
            json!({
                "scopes": ["Mail.ReadBasic"],
                "operation": "fetch_message_mime"
            }),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(err["code"], "insufficient_scope");
    assert_no_store(&headers, "ms-graph insufficient scope");

    // Wrong resource scope, SSRF cursor URLs, traversal IDs, and CRLF tokens rejected without leaks.
    let crlf_secret = "ms-secret-999\r\nX-Evil: 1";
    for (uri, payload, expected_status) in [
        (
            "/api/ms-graph/validate",
            json!({"accessToken": crlf_secret}),
            StatusCode::BAD_REQUEST,
        ),
        (
            "/api/ms-graph/validate",
            json!({"scopes": ["https://outlook.office.com/IMAP.AccessAsUser.All"]}),
            StatusCode::BAD_REQUEST,
        ),
        (
            "/api/ms-graph/validate",
            json!({"cursorUrl": "https://127.0.0.1/v1.0/me/messages/delta?$skiptoken=x"}),
            StatusCode::BAD_REQUEST,
        ),
        (
            "/api/ms-graph/validate",
            json!({"cursorUrl": "https://169.254.169.254/latest/meta-data"}),
            StatusCode::BAD_REQUEST,
        ),
        (
            "/api/ms-graph/validate",
            json!({"resourceId": ".."}),
            StatusCode::BAD_REQUEST,
        ),
        (
            "/api/ms-graph/folders",
            json!({"accessToken": "tok", "parentId": "a", "folderId": "b"}),
            StatusCode::BAD_REQUEST,
        ),
        (
            "/api/ms-graph/folders",
            json!({"accessToken": "tok", "nextLink": "https://evil.example/v1.0/me/mailFolders"}),
            StatusCode::BAD_REQUEST,
        ),
        (
            "/api/ms-graph/delta",
            json!({"accessToken": "tok"}),
            StatusCode::BAD_REQUEST,
        ),
        (
            "/api/ms-graph/delta",
            json!({"accessToken": "tok", "cursorUrl": "https://10.0.0.1/v1.0/me/messages/delta"}),
            StatusCode::BAD_REQUEST,
        ),
        (
            "/api/ms-graph/messages/fetch",
            json!({"accessToken": "tok", "messageId": "m1", "includeMime": true, "scopes": ["Mail.ReadBasic"]}),
            StatusCode::FORBIDDEN,
        ),
        (
            "/api/ms-graph/messages/fetch",
            json!({"accessToken": "tok", "messageId": "..", "includeMime": false}),
            StatusCode::BAD_REQUEST,
        ),
        (
            "/api/ms-graph/messages/fetch",
            json!({"accessToken": "tok", "messageId": "m1", "includeMime": false, "maxMimeBytes": 100}),
            StatusCode::BAD_REQUEST,
        ),
    ] {
        let (status, headers, err) = app.post(uri, payload).await;
        assert_eq!(status, expected_status, "{uri}");
        assert_no_store(&headers, uri);
        assert!(!err.to_string().contains("ms-secret-999"));
    }

    // 2) /api/ms-graph/folders/parse happy path + spoofed nextLink -> 422.
    let (status, headers, folders) = app
        .post(
            "/api/ms-graph/folders/parse",
            json!({
                "payload": {
                    "value": [{
                        "id": "f1",
                        "displayName": "Inbox",
                        "totalItemCount": 10,
                        "unreadItemCount": 2,
                        "wellKnownName": "inbox"
                    }],
                    "@odata.nextLink": next_cursor
                }
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{folders}");
    assert_no_store(&headers, "ms-graph folders parse");
    assert_eq!(folders["hasMore"], true);
    assert_eq!(folders["folders"][0]["role"], "inbox");

    let (status, _, _) = app
        .post(
            "/api/ms-graph/folders/parse",
            json!({
                "payload": {
                    "value": [],
                    "@odata.nextLink": "https://attacker.example/v1.0/me/mailFolders"
                }
            }),
        )
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    // 3) /api/ms-graph/delta/parse happy path (upsert + removed + deltaLink).
    let (status, headers, delta) = app
        .post(
            "/api/ms-graph/delta/parse",
            json!({
                "payload": {
                    "value": [
                        {"id": "msg-1", "subject": "Hello", "isRead": false},
                        {"id": "msg-2", "@removed": {"reason": "deleted"}}
                    ],
                    "@odata.deltaLink": delta_cursor
                }
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{delta}");
    assert_no_store(&headers, "ms-graph delta parse");
    assert_eq!(delta["upsertCount"], 1);
    assert_eq!(delta["removedCount"], 1);
    assert_eq!(delta["cursor"]["kind"], "delta");

    // 4) /api/ms-graph/messages/parse happy path + invalid payload -> 422.
    let (status, headers, msg) = app
        .post(
            "/api/ms-graph/messages/parse",
            json!({
                "payload": {
                    "id": "msg-1",
                    "subject": "Quarterly Report",
                    "from": {"emailAddress": {"name": "Alice", "address": "alice@example.org"}},
                    "isRead": true
                }
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{msg}");
    assert_no_store(&headers, "ms-graph messages parse");
    assert_eq!(msg["subject"], "Quarterly Report");

    let (status, _, _) = app
        .post("/api/ms-graph/messages/parse", json!({"payload": {}}))
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    // Oversized body (> 32 KiB) -> 413 PAYLOAD_TOO_LARGE.
    let (status, headers, _) = app
        .post(
            "/api/ms-graph/validate",
            json!({"resourceId": "a".repeat(40 * 1024)}),
        )
        .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_no_store(&headers, "ms-graph oversized");
}

/* ─── 6. CalDAV Slots & ICS Invite routes ────────────────────────── */

#[tokio::test]
async fn caldav_slots_and_ics_invite_routes() {
    let app = TestHarness::new().await;

    // Slots find: ranks 10:00 and 14:00 peaks.
    let (status, _, found) = app
        .post(
            "/api/calendar/slots/find",
            json!({
                "rangeStart": "2026-06-01T00:00:00Z",
                "rangeEnd": "2026-06-02T00:00:00Z",
                "workingHours": {"startMinute": 540, "endMinute": 1020, "weekdays": [1]},
                "durationMinutes": 30,
                "bufferMinutes": 15,
                "timezoneOffsetMinutes": 0,
                "maxResults": 3,
                "busy": [{"start": "2026-06-01T11:30:00Z", "end": "2026-06-01T12:30:00Z"}]
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{found}");
    assert_eq!(found["slots"][0]["start"], "2026-06-01T10:00:00Z");
    assert_eq!(found["slots"][1]["start"], "2026-06-01T14:00:00Z");

    // Non-UTC timestamp rejected.
    let (status, _, _) = app
        .post(
            "/api/calendar/slots/find",
            json!({
                "rangeStart": "2026-06-01T00:00:00+03:00",
                "rangeEnd": "2026-06-02T00:00:00Z",
                "workingHours": {"startMinute": 540, "endMinute": 1020, "weekdays": [1]},
                "durationMinutes": 30,
                "maxResults": 5,
                "busy": []
            }),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Slots conflicts: overlap vs <15m pressure.
    let (status, _, conf) = app
        .post(
            "/api/calendar/slots/conflicts",
            json!({
                "proposed": {"start": "2026-06-01T10:00:00Z", "end": "2026-06-01T11:00:00Z"},
                "busy": [
                    {"start": "2026-06-01T09:50:00Z", "end": "2026-06-01T10:00:00Z"},
                    {"start": "2026-06-01T10:30:00Z", "end": "2026-06-01T11:30:00Z"}
                ]
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(conf, json!({"overlaps": [1], "pressure": [0]}));

    // Slots summary: en + tr + invalid locale rejection.
    for (locale, expected_header) in [("en", "Meeting options"), ("tr", "Toplantı seçenekleri")] {
        let (status, _, sum) = app
            .post(
                "/api/calendar/slots/summary",
                json!({
                    "slots": [{"start": "2026-06-01T10:00:00Z", "end": "2026-06-01T10:30:00Z"}],
                    "locale": locale,
                    "timezoneOffsetMinutes": 180
                }),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert!(sum["text"].as_str().unwrap().contains(expected_header));
    }
    let (status, _, _) = app
        .post(
            "/api/calendar/slots/summary",
            json!({
                "slots": [{"start": "2026-06-01T10:00:00Z", "end": "2026-06-01T10:30:00Z"}],
                "locale": "xx"
            }),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // ICS parse & reply round-trip.
    let sample_ics = concat!(
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nMETHOD:REQUEST\r\n",
        "BEGIN:VEVENT\r\nUID:evt-42@example.org\r\nSEQUENCE:2\r\n",
        "SUMMARY:Design\\, Sync\r\n  Notes\r\n",
        "ORGANIZER;CN=\"Lead\":mailto:lead@example.org\r\n",
        "ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alice@example.org\r\n",
        "DTSTART;TZID=Europe/Istanbul:20270110T090000\r\n",
        "DTEND;TZID=Europe/Istanbul:20270110T100000\r\n",
        "BEGIN:VALARM\r\nSUMMARY:IgnoreMe\r\nEND:VALARM\r\n",
        "END:VEVENT\r\nEND:VCALENDAR\r\n"
    );
    let (status, _, parsed) = app
        .post("/api/calendar/ics/parse", json!({"ics": sample_ics}))
        .await;
    assert_eq!(status, StatusCode::OK, "{parsed}");
    assert_eq!(parsed["uid"], "evt-42@example.org");
    assert_eq!(parsed["summary"], "Design, Sync Notes");
    assert_eq!(parsed["dtstartTzid"], "Europe/Istanbul");

    let (status, _, replied) = app
        .post(
            "/api/calendar/ics/reply",
            json!({
                "ics": sample_ics,
                "attendeeEmail": "alice@example.org",
                "partstat": "accepted",
                "comment": "See you there"
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{replied}");
    let reply_ics = replied["ics"].as_str().unwrap();
    assert!(reply_ics.contains("PRODID:-//guvercin//Calendar//EN"));
    assert!(reply_ics.contains("METHOD:REPLY"));
    assert!(reply_ics.contains("PARTSTAT=ACCEPTED"));

    // Invalid PARTSTAT and malformed ICS rejected.
    let (status, _, _) = app
        .post(
            "/api/calendar/ics/reply",
            json!({
                "ics": sample_ics,
                "attendeeEmail": "alice@example.org",
                "partstat": "MAYBE"
            }),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, _, _) = app
        .post("/api/calendar/ics/parse", json!({"ics": "NOT-AN-ICS"}))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Oversized > 512 KiB -> rejected by DefaultBodyLimit (mapped via JsonRejection to 400).
    let (status, _, over_err) = app
        .post(
            "/api/calendar/ics/parse",
            json!({"ics": "x".repeat(600 * 1024)}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(
        over_err
            .to_string()
            .to_ascii_lowercase()
            .contains("length limit"),
        "expected length limit error, got: {over_err}"
    );
}

/* ─── 7. Contact Dedupe & Rule Engine v2 routes ──────────────────── */

#[tokio::test]
async fn contact_dedupe_and_rule_engine_v2_routes() {
    let app = TestHarness::new().await;

    // Contact Dedupe scan: Gmail dot/plus normalization + phone + fuzzy name.
    let contacts = json!([
        {"displayName": "Alice Smith", "emails": ["a.smith+news@gmail.com"], "notes": "First"},
        {"card": {"displayName": "Smith, Alice", "emails": [{"value": "asmith@googlemail.com"}], "phones": ["+1 202-555-0199"], "isFavorite": true, "notes": "Second"}},
        {"displayName": "Bob Jones", "emails": ["bob@example.org"]}
    ]);
    let (status, _, scan) = app
        .post("/api/contacts/dedupe/scan", json!({"contacts": contacts}))
        .await;
    assert_eq!(status, StatusCode::OK, "{scan}");
    assert_eq!(scan["clusters"].as_array().unwrap().len(), 1);
    assert_eq!(scan["clusters"][0]["members"], json!([0, 1]));
    assert_eq!(scan["clusters"][0]["confidence"], 1.0);

    // Merge preview preserves diff and merges notes & isFavorite.
    let (status, _, merged) = app
        .post(
            "/api/contacts/dedupe/merge-preview",
            json!({"contacts": [contacts[0], contacts[1]]}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{merged}");
    assert_eq!(merged["merged"]["isFavorite"], true);
    assert_eq!(merged["merged"]["notes"], "First\n\nSecond");
    assert!(merged["diff"]["emails"].is_array());

    // < 2 contacts for merge preview -> 400.
    let (status, _, _) = app
        .post(
            "/api/contacts/dedupe/merge-preview",
            json!({"contacts": [contacts[0]]}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Rule Engine v2 validate + dry-run.
    let rule = json!({
        "conditions": {
            "matchAll": [
                {"field": "from", "operator": "endsWith", "value": "@billing.example"},
                {"field": "headers", "header": "X-Invoice", "operator": "regex", "value": "^inv-[0-9]+$"}
            ]
        },
        "actions": [{"type": "add_label", "label": "Invoices"}, {"type": "mark_read"}]
    });
    let (status, _, val) = app
        .post("/api/rules/v2/validate", json!({"rule": rule}))
        .await;
    assert_eq!(status, StatusCode::OK, "{val}");
    assert_eq!(val["valid"], true);
    assert_eq!(val["clauseCount"], 2);

    let (status, _, dry) = app
        .post(
            "/api/rules/v2/dry-run",
            json!({
                "rule": rule,
                "messages": [
                    {"id": "m1", "from": "pay@billing.example", "headers": {"x-invoice": "INV-42"}},
                    {"id": "m2", "from": "other@example.org", "headers": {"x-invoice": "INV-42"}}
                ]
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{dry}");
    assert_eq!(dry["matchedMessageIds"], json!(["m1"]));
    assert_eq!(
        dry["matchReasons"][0]["conditions"],
        json!(["/conditions/matchAll/0", "/conditions/matchAll/1"])
    );
    assert_eq!(dry["projectedActions"][0]["count"], 1);

    // Contradictory conditions, move-retrigger loop, and move+delete conflict -> 400.
    for bad_rule in [
        json!({
            "conditions": {"matchAll": [
                {"field": "hasAttachments", "operator": "equals", "value": true},
                {"field": "hasAttachments", "operator": "equals", "value": false}
            ]},
            "actions": [{"type": "mark_read"}]
        }),
        json!({
            "conditions": {"field": "subject", "operator": "contains", "value": "hi"},
            "actions": [{"type": "move_to_folder", "folder": "Archive"}]
        }),
        json!({
            "conditions": {"field": "subject", "operator": "contains", "value": "hi"},
            "actions": [{"type": "move_to_folder", "folder": "Archive"}, {"type": "delete"}]
        }),
    ] {
        let (status, _, _) = app
            .post("/api/rules/v2/validate", json!({"rule": bad_rule}))
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad_rule}");
    }

    // Oversized > 512 KiB on rules dry-run -> 413.
    let (status, _, _) = app
        .post(
            "/api/rules/v2/dry-run",
            json!({"rule": rule, "messages": [{"id": "x".repeat(600 * 1024)}]}),
        )
        .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
}

/* ─── 8. Attachment Hub & Header Forensics routes ────────────────── */

#[tokio::test]
async fn attachment_hub_and_header_forensics_routes() {
    let app = TestHarness::new().await;

    let (status, _, summary) = app
        .post(
            "/api/attachments/index/summarize",
            json!({
                "attachments": [
                    {"filename": "invoice.pdf", "mimeType": "application/pdf", "sizeBytes": 100},
                    {"filename": "main.rs", "mimeType": "text/plain", "sizeBytes": 300},
                    {"filename": "photo.png", "sizeBytes": 600}
                ]
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{summary}");
    assert_eq!(summary["totalCount"], 3);
    assert_eq!(summary["totalBytes"], 1000);
    assert_eq!(summary["categories"]["pdf"]["byteSharePercent"], 10.0);
    assert_eq!(summary["categories"]["code"]["count"], 1);
    assert_eq!(summary["categories"]["image"]["byteSharePercent"], 60.0);

    let (status, _, dupes) = app
        .post(
            "/api/attachments/index/duplicates",
            json!({
                "attachments": [
                    {"filename": "a.pdf", "sizeBytes": 500, "sha256": SHA256_ABC},
                    {"filename": "copy.pdf", "sizeBytes": 500, "sha256": SHA256_ABC.to_uppercase()},
                    {"filename": "notes.txt", "sizeBytes": 40},
                    {"filename": "NOTES.TXT", "sizeBytes": 40}
                ]
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{dupes}");
    assert_eq!(dupes["duplicateCount"], 2);
    assert_eq!(dupes["reclaimableBytes"], 540);

    // Invalid SHA-256 & conflicting sizes for same hash -> 400.
    let (status, _, _) = app
        .post(
            "/api/attachments/index/duplicates",
            json!({"attachments": [{"filename": "a.bin", "sizeBytes": 10, "sha256": "zzzz"}]}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, _, _) = app
        .post(
            "/api/attachments/index/duplicates",
            json!({
                "attachments": [
                    {"filename": "a.bin", "sizeBytes": 10, "sha256": SHA256_ABC},
                    {"filename": "b.bin", "sizeBytes": 20, "sha256": SHA256_ABC}
                ]
            }),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Header Forensics: prepend order, TLS vs unencrypted, clock skew, ARC, mismatch detection.
    let raw_headers = concat!(
        "Received: from relay.example by final.example with ESMTP; Mon, 15 Jun 2026 10:00:05 +0000\r\n",
        "Received: from origin.example by relay.example with ESMTPSA; Mon, 15 Jun 2026 10:00:10 +0000\r\n",
        "Authentication-Results: mx.example; spf=pass; dkim=pass header.d=example.org; dmarc=pass\r\n",
        "ARC-Authentication-Results: i=1; arc.example; spf=pass\r\n",
        "DKIM-Signature: v=1; d=example.org; s=sel1; b=abc==\r\n",
        "From: \"CEO\" <ceo@example.org>\r\n",
        "Reply-To: attacker@phish.example\r\n",
        "Return-Path: <bounce@other.example>\r\n"
    );
    let (status, _, forensics) = app
        .post(
            "/api/security/headers/analyze",
            json!({"rawHeaders": raw_headers}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{forensics}");
    assert_eq!(forensics["hops"].as_array().unwrap().len(), 2);
    assert_eq!(forensics["hops"][0]["tls"], true);
    assert_eq!(forensics["hops"][1]["unencrypted"], true);
    assert_eq!(forensics["hops"][1]["clock_skew"], true);
    assert_eq!(forensics["dkim_signing_domains"], json!(["example.org"]));
    assert_eq!(forensics["reply_to_mismatch"], true);
    assert_eq!(forensics["return_path_mismatch"], true);
    assert_eq!(forensics["arc_authentication_results"][0]["instance"], 1);

    // Empty headers -> 400.
    let (status, _, _) = app
        .post("/api/security/headers/analyze", json!({"raw_headers": ""}))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

/* ─── 9. Backup Verify (constant-time SHA-256) & PGP Health ──────── */

#[tokio::test]
async fn backup_verify_constant_time_and_pgp_health_routes() {
    let app = TestHarness::new().await;

    // Valid manifest verification.
    let (status, _, ok) = app
        .post(
            "/api/backup/verify-manifest",
            json!({
                "manifest": {
                    "schemaVersion": 2,
                    "appVersion": "0.10.0",
                    "sections": {"mail": {"included": true, "count": 10, "bytes": 4096}},
                    "fileChecksums": {"mail/general.db": SHA256_ABC},
                    "recoveryKeyFingerprint": SHA256_ABC
                },
                "actualChecksums": {"mail/general.db": SHA256_ABC.to_uppercase()}
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{ok}");
    assert_eq!(ok["compatibility"], "compatible");
    assert_eq!(ok["checksums"]["ok"], true);
    assert_eq!(ok["checksums"]["verifiedCount"], 1);
    assert!(ok["recoveryFingerprint"]
        .as_str()
        .unwrap()
        .starts_with("BA78-16BF"));

    // Tampered SHA-256 constant-time rejection + missing & extra files.
    let tampered_last_nibble = format!("{}0", &SHA256_ABC[..63]);
    let (status, _, tampered) = app
        .post(
            "/api/backup/verify-manifest",
            json!({
                "manifest": {
                    "schemaVersion": 2,
                    "appVersion": "0.9.5",
                    "sections": {"mail": 1},
                    "fileChecksums": {
                        "mail/ok.db": SHA256_ABC,
                        "mail/tampered.db": SHA256_ABC,
                        "mail/missing.db": SHA256_ABC
                    }
                },
                "actualChecksums": {
                    "mail/ok.db": SHA256_ABC,
                    "mail/tampered.db": tampered_last_nibble,
                    "mail/injected.db": SHA256_ABC
                }
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{tampered}");
    assert_eq!(tampered["compatibility"], "needs_migration");
    assert_eq!(tampered["checksums"]["ok"], false);
    assert_eq!(tampered["checksums"]["verifiedCount"], 1);
    assert_eq!(
        tampered["checksums"]["mismatchedFiles"],
        json!(["mail/tampered.db"])
    );
    assert_eq!(
        tampered["checksums"]["missingFiles"],
        json!(["mail/missing.db"])
    );
    assert_eq!(
        tampered["checksums"]["extraFiles"],
        json!(["mail/injected.db"])
    );

    // Path traversal, prototype pollution, and secret fingerprint non-echo rejection.
    for bad_path in ["../escape.db", "__proto__", "/etc/passwd"] {
        let (status, _, _) = app
            .post(
                "/api/backup/verify-manifest",
                json!({
                    "manifest": {
                        "schemaVersion": 2,
                        "appVersion": "0.10.0",
                        "sections": {},
                        "fileChecksums": {bad_path: SHA256_ABC}
                    },
                    "actualChecksums": {}
                }),
            )
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad_path}");
    }

    let secret_recovery = "MY-SECRET-PASSPHRASE-DO-NOT-ECHO";
    let (status, _, err) = app
        .post(
            "/api/backup/verify-manifest",
            json!({
                "manifest": {
                    "schemaVersion": 2,
                    "appVersion": "0.10.0",
                    "sections": {},
                    "fileChecksums": {},
                    "recoveryKeyFingerprint": secret_recovery
                },
                "actualChecksums": {}
            }),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(!err.to_string().contains(secret_recovery));

    // PGP Health evaluate & keyring-summary.
    let now_ms = 1_800_000_000_000_i64;
    let strong_key = json!({
        "fingerprint": "51E84FBFBCD4AF80090386D52AD72CCA2C39F415",
        "displayName": "Alice",
        "email": "alice@example.org",
        "algorithm": "Ed25519",
        "selfSigHash": "SHA-256",
        "expiresAt": now_ms + 180 * DAY_MS,
        "capabilities": ["certify", "sign"],
        "subkeys": [{
            "keyId": "1122334455667788",
            "algorithm": "Cv25519",
            "expiresAt": now_ms + 180 * DAY_MS,
            "capabilities": ["encrypt"]
        }]
    });
    let weak_key = json!({
        "fingerprint": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        "displayName": "Legacy",
        "email": "legacy@example.org",
        "algorithm": "RSA",
        "bits": 1024,
        "selfSigHash": "SHA-1",
        "expiresAt": now_ms - DAY_MS
    });

    let (status, _, eval_strong) = app
        .post(
            "/api/pgp/health/evaluate",
            json!({"key": strong_key, "nowMs": now_ms}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{eval_strong}");
    assert_eq!(eval_strong["grade"], "strong");
    assert_eq!(eval_strong["needsAction"], false);

    let (status, _, eval_weak) = app
        .post(
            "/api/pgp/health/evaluate",
            json!({"key": weak_key, "nowMs": now_ms}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{eval_weak}");
    assert_eq!(eval_weak["grade"], "critical");
    assert_eq!(eval_weak["rotationChecklist"]["strategy"], "replace_key");

    let (status, _, ring) = app
        .post(
            "/api/pgp/health/keyring-summary",
            json!({"keys": [strong_key, weak_key], "nowMs": now_ms}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{ring}");
    assert_eq!(ring["overallGrade"], "critical");
    assert_eq!(ring["counts"]["total"], 2);
    assert_eq!(ring["counts"]["strong"], 1);
    assert_eq!(ring["counts"]["critical"], 1);
    assert_eq!(ring["prioritized"].as_array().unwrap().len(), 1);
}

/* ─── 10. Signature Studio (XSS stripping) & Scheduled Send ──────── */

#[tokio::test]
async fn signature_studio_xss_stripping_and_scheduled_send_routes() {
    let app = TestHarness::new().await;

    // XSS payloads in both template HTML and variable context are stripped/escaped.
    let (status, _, rendered) = app
        .post(
            "/api/signatures/render",
            json!({
                "signature": {
                    "html": concat!(
                        "<script>alert('xss')</script>",
                        "<iframe srcdoc='<script>evil()</script>'></iframe>",
                        "<svg onload=alert(1)><text>bad</text></svg>",
                        "<img src=x onerror=alert(2)>",
                        "<p onclick='steal()'><strong>{{name}}</strong> ",
                        "<a href='javascript:alert(3)'>BadLink</a> ",
                        "<a href='https://guvercin.example/card'>Card</a></p>"
                    )
                },
                "context": {
                    "name": "<b class='x'>Ada</b>"
                }
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{rendered}");
    let html = rendered["html"].as_str().unwrap();
    let lower = html.to_ascii_lowercase();
    for forbidden in [
        "<script",
        "<iframe",
        "<svg",
        "<img",
        "onerror",
        "onclick",
        "javascript:",
        "alert(",
    ] {
        assert!(
            !lower.contains(forbidden),
            "XSS leaked `{forbidden}`: {html}"
        );
    }
    assert!(html.contains("&lt;b class='x'&gt;Ada&lt;/b&gt;"));
    assert!(html.contains(r#"<a href="https://guvercin.example/card">Card</a>"#));
    assert!(rendered["plainText"].as_str().unwrap().starts_with("-- \n"));

    // Template expansion bomb -> 400.
    let (status, _, _) = app
        .post(
            "/api/signatures/render",
            json!({
                "html": "{{name}}".repeat(600),
                "context": {"name": "A".repeat(1024)}
            }),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Signature selection precedence + reply override.
    let (status, _, selected) = app
        .post(
            "/api/signatures/select",
            json!({
                "accountId": 1,
                "recipientDomains": ["team.acme.example"],
                "isReply": true,
                "signatures": [
                    {"id": "global", "isGlobalDefault": true},
                    {"id": "wild", "accountId": 1, "recipientDomains": ["*.acme.example"], "replySignatureId": "short"},
                    {"id": "short", "accountId": 1}
                ]
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{selected}");
    assert_eq!(selected["signatureId"], "short");

    // Scheduled Send validate + group.
    let now_ms = 1_800_000_000_000_i64;
    let (status, _, sched_ok) = app
        .post(
            "/api/compose/schedule/validate",
            json!({
                "nowMs": now_ms,
                "targetMs": now_ms + 3_600_000,
                "userTzOffsetMin": 180,
                "recipientTzOffsetMin": -300
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{sched_ok}");
    assert_eq!(sched_ok["valid"], true);
    assert!(sched_ok["presets"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["id"] == "recipient_morning"));

    let (status, _, sched_past) = app
        .post(
            "/api/compose/schedule/validate",
            json!({"nowMs": now_ms, "targetMs": now_ms - 1000}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(sched_past["valid"], false);
    assert_eq!(sched_past["reason"], "IN_PAST");

    let (status, _, grouped) = app
        .post(
            "/api/compose/schedule/group",
            json!({
                "nowMs": now_ms,
                "isOnline": false,
                "items": [
                    {"id": "due1", "scheduledAt": now_ms - 5000},
                    {"id": "week1", "scheduledAt": now_ms + 2 * DAY_MS},
                    {"id": "done1", "status": "sent", "scheduledAt": now_ms}
                ]
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{grouped}");
    assert_eq!(grouped["groups"]["due_now"].as_array().unwrap().len(), 1);
    assert_eq!(
        grouped["groups"]["upcoming_week"].as_array().unwrap().len(),
        1
    );
    assert_eq!(grouped["risk"]["reason"], "offline_with_overdue");
}

/* ─── 11. Privacy Report, Thread Timeline & Mail Print (XSS + Bcc) ─ */

#[tokio::test]
async fn privacy_report_thread_timeline_and_mail_print_routes() {
    let app = TestHarness::new().await;
    let now_ms = chrono::Utc::now().timestamp_millis();

    // Privacy report: 7/30/90 windows + known pixel ranking + unknown host non-disclosure.
    let (status, headers, privacy) = app
        .post(
            "/api/privacy/report/summarize",
            json!({
                "samples": [
                    {
                        "timestamp_ms": now_ms - 1000,
                        "tracker_domain": "sub.mailtrack.io",
                        "trackers": {"detected": 3, "protected": 3},
                        "remote_images": {"detected": 1, "protected": 0}
                    },
                    {
                        "timestamp_ms": now_ms - 1000,
                        "tracker_domain": "secret-recipient-id.private.example",
                        "trackers": {"detected": 2, "protected": 2}
                    }
                ]
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{privacy}");
    assert_no_store(&headers, "privacy report");
    assert_eq!(privacy["windows"].as_array().unwrap().len(), 3);
    assert_eq!(
        privacy["windows"][0]["top_tracker_domains"][0]["domain"],
        "mailtrack.io"
    );
    assert!(!privacy.to_string().contains("secret-recipient-id"));

    // protected > detected -> 400 with Cache-Control: no-store.
    let (status, headers, _) = app
        .post(
            "/api/privacy/report/summarize",
            json!({"samples": [{"timestamp_ms": now_ms, "exif": {"detected": 1, "protected": 2}}]}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_no_store(&headers, "privacy report invalid");

    // Thread timeline: chronological sort, day/week dividers, quote ratio, body omission.
    let (status, headers, timeline) = app
        .post(
            "/api/mail/thread/timeline",
            json!({
                "current_index": 1,
                "messages": [
                    {"date_ms": 10 * DAY_MS, "from": "bob@example.org", "is_unread": true, "body": "reply\n> quoted"},
                    {"date_ms": 0, "from": {"address": " Alice@Example.org "}, "is_unread": false, "body": "SUPER_PRIVATE_BODY"}
                ]
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{timeline}");
    assert_no_store(&headers, "thread timeline");
    assert_eq!(timeline["next_unread_index"], 0);
    assert_eq!(timeline["messages"][1]["divider"], "week");
    assert_eq!(timeline["messages"][1]["quoted_text_ratio"], 0.5);
    assert!(!timeline.to_string().contains("SUPER_PRIVATE_BODY"));

    // Mail Print: XSS stripping + strict Bcc & private_notes exclusion invariant + no-store.
    let (status, headers, printed) = app
        .post(
            "/api/mail/print/build",
            json!({
                "messages": [{
                    "subject": "</title><script>alert(1)</script>Status",
                    "from_name": "Alice",
                    "from_address": "alice@example.org",
                    "to": ["bob@example.org"],
                    "cc": "carol@example.org",
                    "bcc": "hidden-bcc-1@secret.example",
                    "Bcc": "hidden-bcc-2@secret.example",
                    "headers": {"BCC": "hidden-bcc-3@secret.example"},
                    "private_notes": "TOP_SECRET_PRIVATE_NOTE",
                    "html_body": concat!(
                        "<ScRiPt>evil()</ScRiPt>",
                        "<iframe srcdoc='<script>x</script>'></iframe>",
                        "<style>@import 'https://evil.example/a.css'</style>",
                        "<img src='https://tracker.example/pixel.gif' width='1' height='1'>",
                        "<p onclick='steal()' style='background:url(evil)'>",
                        "<a href='javascript:alert(9)'><b>Clean Content</b></a></p>"
                    ),
                    "attachments": [{"filename": "report.pdf", "data": "RAW_ATTACHMENT_SECRET"}]
                }],
                "options": {"compactMode": true, "allowRemoteImages": true}
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{printed}");
    assert_no_store(&headers, "mail print");
    assert_eq!(printed["page_count"], 1);
    let html = printed["html"].as_str().unwrap();
    let lower = html.to_ascii_lowercase();
    assert!(html.starts_with("<!doctype html>"));
    assert!(html.contains("default-src 'none'"));
    assert!(html.contains("<footer>guvercin</footer>"));
    assert!(html.contains("<b>Clean Content</b>"));
    assert!(html.contains("report.pdf"));

    // Assert BOTH XSS stripping AND Bcc/private_notes exclusion invariants!
    for forbidden in [
        "<script>",
        "evil()",
        "<iframe",
        "tracker.example",
        "onclick",
        "javascript:",
        "hidden-bcc-1",
        "hidden-bcc-2",
        "hidden-bcc-3",
        "bcc",
        "top_secret_private_note",
        "raw_attachment_secret",
    ] {
        assert!(!lower.contains(forbidden), "print leaked `{forbidden}`");
    }

    // Oversized > 1 MiB on mail print -> 413.
    let (status, _, _) = app
        .post(
            "/api/mail/print/build",
            json!({"messages": [{"plain_body": "a".repeat(1_100_000)}]}),
        )
        .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
}

/* ─── 12. Snippet Expander, Migration Planner & Chord Shortcuts ──── */

#[tokio::test]
async fn snippet_expander_migration_planner_and_chord_shortcuts_routes() {
    let app = TestHarness::new().await;

    // Snippet expand (UTF-16 emoji offset + literal non-recursive context).
    let (status, headers, expanded) = app
        .post(
            "/api/snippets/expand",
            json!({
                "shortcut": "intro",
                "body": "🙂 Hi {{recipientFirstName}}{{cursor}} from {{senderName}}",
                "context": {
                    "recipientFirstName": "Ada",
                    "senderName": "{{today}}"
                }
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{expanded}");
    assert_no_store(&headers, "snippets expand");
    assert_eq!(expanded["text"], "🙂 Hi Ada from {{today}}");
    assert_eq!(expanded["cursorOffset"], 9);

    // Snippet match + duplicate shortcut rejection.
    let (status, headers, matched) = app
        .post(
            "/api/snippets/match",
            json!({"text": "🙂 /Hi", "cursorPos": 6, "shortcuts": ["hill", "bye", "hi"]}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{matched}");
    assert_no_store(&headers, "snippets match");
    assert_eq!(matched["trigger"]["query"], "hi");
    assert_eq!(matched["matches"], json!(["hi", "hill"]));

    let (status, headers, _) = app
        .post(
            "/api/snippets/match",
            json!({"text": "/", "cursorPos": 1, "shortcuts": ["hi", "hi"]}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_no_store(&headers, "snippets duplicate");

    // Oversized > 256 KiB -> 413 + no-store.
    let (status, headers, _) = app
        .post(
            "/api/snippets/expand",
            json!({"body": "a".repeat(300 * 1024)}),
        )
        .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_no_store(&headers, "snippets oversized");

    // Migration planner: multi-provider detection, Turkish folder mapping, space warning.
    let (status, headers, plan) = app
        .post(
            "/api/import/migration/plan",
            json!({
                "available_bytes": 100,
                "files": [
                    {"path": "Takeout/Mail/All Mail Including Spam and Trash.mbox", "size_bytes": 40},
                    {"path": "Outlook/Personal.pst", "size_bytes": 30},
                    {"path": "Library/Mail/V10/Taslaklar.mbox/mbox", "size_bytes": 10}
                ]
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{plan}");
    assert_no_store(&headers, "migration plan");
    assert_eq!(plan["total_bytes"], 80);
    assert_eq!(plan["required_bytes"], 176);
    assert_eq!(plan["warnings"], json!(["insufficient_disk_space"]));
    assert_eq!(plan["files"][0]["provider"], "gmail_takeout");
    assert_eq!(plan["files"][0]["target_folder"], "Archive");
    assert_eq!(plan["files"][1]["warnings"], json!(["conversion_required"]));
    assert_eq!(plan["files"][2]["target_folder"], "Drafts");

    let (status, headers, _) = app
        .post("/api/import/migration/plan", json!({"files": []}))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_no_store(&headers, "migration plan empty");

    // Chord shortcuts: canonicalization + Turkish İ/ı folding + built-in collision + oversized.
    let (status, headers, valid_chords) = app
        .post(
            "/api/shortcuts/validate",
            json!({
                "bindings": [
                    {"keys": "  X  İ ", "action": "custom_inbox", "label": "Inbox"}
                ]
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{valid_chords}");
    assert_no_store(&headers, "shortcuts validate");
    assert_eq!(valid_chords["valid"], true);
    assert_eq!(valid_chords["profile"]["bindings"][0]["keys"], "x i");

    let (status, headers, collision) = app
        .post(
            "/api/shortcuts/validate",
            json!({
                "bindings": [
                    {"keys": "g i", "action": "override_inbox"},
                    {"keys": "c x", "action": "shadow_compose"}
                ]
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_no_store(&headers, "shortcuts collision");
    assert_eq!(collision["valid"], false);
    assert_eq!(collision["errors"][0]["code"], "builtin_collision");
    assert_eq!(collision["errors"][1]["code"], "builtin_collision");

    let (status, headers, _) = app
        .post(
            "/api/shortcuts/validate",
            json!({"bindings": [{"keys": "x y", "action": "a".repeat(70 * 1024)}]}),
        )
        .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_no_store(&headers, "shortcuts oversized");
}

/* ─── 13. Stateful DB routes: Inbox Health, Cache Budget, Travel ─── */

#[tokio::test]
async fn stateful_db_routes_inbox_health_cache_budget_and_travel_readiness() {
    let app = TestHarness::new().await;

    // Initialize 1.db by calling budget once.
    let (status, _, empty_budget) = app.get("/api/storage/1/budget").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(empty_budget["cached_raw_bytes"], 0);

    let now_ms = Local::now().timestamp_millis();
    let local_ms = Local::now().naive_local().and_utc().timestamp_millis();
    let old_ms = now_ms - 20 * DAY_MS;

    let pool = app.user_db(1).await;
    sqlx::query(
        "INSERT INTO local_mail_cache
            (uid, folder, uid_validity, sender_address, seen, flagged, date_ms, raw_rfc822)
         VALUES
            ('1', 'INBOX', 5, 'noisy@news.example', 0, 0, ?, zeroblob(100)),
            ('2', 'INBOX', 5, 'noisy@news.example', 0, 1, ?, zeroblob(80)),
            ('3', 'INBOX', 5, 'quiet@friend.example', 1, 0, ?, zeroblob(60)),
            ('4', 'Trash', 5, 'spam@junk.example', 0, 0, ?, zeroblob(50))",
    )
    .bind(old_ms)
    .bind(old_ms - DAY_MS)
    .bind(now_ms - DAY_MS)
    .bind(old_ms)
    .execute(&pool)
    .await
    .unwrap();

    sqlx::query("CREATE TABLE IF NOT EXISTS events (start_ms INTEGER)")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO events (start_ms) VALUES (?)")
        .bind(local_ms + 2 * DAY_MS)
        .execute(&pool)
        .await
        .unwrap();
    pool.close().await;

    // Inbox health: Trash excluded, noisy@news.example ranked #1, hygiene_score = 33 (1/3 read).
    let (status, _, health) = app.get("/api/offline/1/inbox-health").await;
    assert_eq!(status, StatusCode::OK, "{health}");
    assert_eq!(
        health["noisy_senders"][0]["sender_address"],
        "noisy@news.example"
    );
    assert_eq!(health["hygiene_score"], 33);
    assert!(health["suggested_quiet_hours"].is_object());
    assert!(!health.to_string().contains("spam@junk.example"));

    // Travel readiness: all 4 recent messages have raw_rfc822, upcoming_events = 1, clamps days.
    let (status, _, travel) = app.get("/api/offline/1/travel-readiness?days=999").await;
    assert_eq!(status, StatusCode::OK, "{travel}");
    assert_eq!(travel["days"], 90);
    assert_eq!(travel["ready"], true);
    assert_eq!(travel["upcoming_events"], 1);

    let (status, _, clamped) = app.get("/api/offline/1/travel-readiness?days=-5").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(clamped["days"], 1);

    let (status, _, _) = app.get("/api/offline/999/travel-readiness").await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Cache budget + evict-local (evicts oldest unstarred uid 1 & Trash uid 4, keeps starred uid 2 & recent uid 3).
    let (status, _, budget) = app.get("/api/storage/1/budget").await;
    assert_eq!(status, StatusCode::OK, "{budget}");
    assert_eq!(budget["cached_raw_bytes"], 290);
    assert_eq!(budget["message_count"], 4);

    let (status, _, evicted) = app
        .post(
            "/api/storage/1/evict-local",
            json!({
                "target_max_bytes": 140,
                "preserve_starred": true,
                "preserve_recent_days": 7
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{evicted}");
    assert_eq!(evicted["evicted_count"], 2);
    assert_eq!(evicted["bytes_reclaimed"], 150);
    assert_eq!(evicted["remaining_bytes"], 140);
}

/* ─── 14. Theme Studio WCAG & Workspace Focus routes ─────────────── */

#[tokio::test]
async fn stateful_crud_routes_theme_studio_wcag_and_workspace_focus() {
    let app = TestHarness::new().await;

    // Theme Studio: empty list -> create dark -> update -> delete -> 404.
    let (status, _, empty) = app.get("/api/studio/themes").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(empty["themes"], json!([]));

    let valid_theme = json!({
        "format": "guvercin.theme",
        "version": 2,
        "name": "midnight-ink",
        "label": "Midnight Ink",
        "base": "dark",
        "vars": {"--c-text-1": "#ffffff"}
    });
    let (status, _, created) = app.post("/api/studio/themes", valid_theme.clone()).await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let theme_id = created["theme_id"].as_i64().unwrap();

    // Update existing theme -> 200 OK.
    let mut updated_req = valid_theme.clone();
    updated_req["theme_id"] = json!(theme_id);
    updated_req["label"] = json!("Midnight Updated");
    let (status, _, updated) = app.post("/api/studio/themes", updated_req).await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["label"], "Midnight Updated");

    // WCAG contrast rejection (< 4.5:1 text on dark bg & < 3.0:1 focus ring), CSS injection, XSS label, reserved name.
    for bad_theme in [
        json!({"name": "low-text", "base": "dark", "vars": {"--c-text-1": "#222222"}}),
        json!({"name": "low-ring", "base": "light", "vars": {"--c-focus-ring": "#eeeeee"}}),
        json!({"name": "css-inj", "base": "dark", "vars": {"--c-text-1": "url(http://evil)"}}),
        json!({"name": "xss-lbl", "label": "<script>x</script>", "base": "dark", "vars": {"--c-text-1": "#fff"}}),
        json!({"name": "dark", "base": "dark", "vars": {"--c-text-1": "#fff"}}),
    ] {
        let (status, _, _) = app.post("/api/studio/themes", bad_theme.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad_theme}");
    }

    // Duplicate JSON key in vars rejected (prevents CSS smuggling).
    let dup_key = app
        .send_authed(
            Method::POST,
            "/api/studio/themes",
            Some(
                r##"{"name":"dup","base":"dark","vars":{"--c-text-1":"url(http://evil)","--c-text-1":"#fff"}}"##
                    .into(),
            ),
        )
        .await;
    assert!(matches!(
        dup_key.status(),
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY
    ));

    let (status, _, _) = app.delete(&format!("/api/studio/themes/{theme_id}")).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _, _) = app.delete(&format!("/api/studio/themes/{theme_id}")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Workspace Focus: workspaces + gatekeeper GET/PUT + validation.
    let (status, _, ws_default) = app.get("/api/focus/workspaces").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(ws_default["active_workspace"], "all");

    let (status, _, ws_saved) = app
        .put(
            "/api/focus/workspaces",
            json!({
                "active_workspace": "auto",
                "schedule": {
                    "work_account_ids": [1],
                    "personal_account_ids": [2],
                    "weekdays": [1, 2, 3, 4, 5],
                    "start_hour": 9,
                    "end_hour": 17
                }
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{ws_saved}");
    assert_eq!(ws_saved["active_workspace"], "auto");

    // Overlapping work & personal account IDs -> 400.
    let (status, _, _) = app
        .put(
            "/api/focus/workspaces",
            json!({
                "active_workspace": "work",
                "schedule": {
                    "work_account_ids": [1],
                    "personal_account_ids": [1],
                    "weekdays": [1],
                    "start_hour": 9,
                    "end_hour": 17
                }
            }),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, _, gk_default) = app.get("/api/focus/gatekeeper").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(gk_default["gatekeeper"]["enabled"], false);

    let (status, _, gk_saved) = app
        .put(
            "/api/focus/gatekeeper",
            json!({
                "gatekeeper": {"enabled": true, "start_unix": 1_800_000_000, "end_unix": 1_800_100_000},
                "vip_list": ["vip@example.org"]
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{gk_saved}");
    assert_eq!(gk_saved["vip_list"], json!(["vip@example.org"]));

    // Reversed vacation window & invalid VIP email -> 400.
    let (status, _, _) = app
        .put(
            "/api/focus/gatekeeper",
            json!({
                "gatekeeper": {"enabled": true, "start_unix": 200, "end_unix": 100},
                "vip_list": []
            }),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

/* ─── 15. Smart Views, Triage, Reading Queue, Private Notes, Aliases */

#[tokio::test]
async fn stateful_crud_routes_smart_views_triage_reading_queue_private_notes_and_aliases() {
    let app = TestHarness::new().await;

    // 1) Smart Views CRUD.
    let (status, _, created_sv) = app
        .post(
            "/api/smart-views/1",
            json!({"name": "VIP Unread", "query": "is:unread from:boss", "pinned": true}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{created_sv}");
    let sv_id = created_sv["id"].as_i64().unwrap();

    let (status, _, list_sv) = app.get("/api/smart-views/1").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list_sv.as_array().unwrap().len(), 1);

    let (status, _, patched_sv) = app
        .patch(
            &format!("/api/smart-views/1/{sv_id}"),
            json!({"name": "Urgent", "sort_order": 5}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{patched_sv}");
    assert_eq!(patched_sv["name"], "Urgent");

    // Empty PATCH & NUL byte in name -> 400.
    let (status, _, _) = app
        .patch(&format!("/api/smart-views/1/{sv_id}"), json!({}))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, _, _) = app.delete(&format!("/api/smart-views/1/{sv_id}")).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = app.delete(&format!("/api/smart-views/1/{sv_id}")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // 2) Triage decisions & bundles CRUD.
    let (status, _, dec) = app
        .put(
            "/api/triage/1/decisions",
            json!({"sender_key": " @NEWS.EXAMPLE ", "scope": "domain", "decision": "feed"}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{dec}");
    assert_eq!(dec["sender_key"], "news.example");

    let (status, _, dec_list) = app.get("/api/triage/1/decisions").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(dec_list["decisions"].as_array().unwrap().len(), 1);

    // Scope mismatch -> 400; oversized > 16 KiB -> 413.
    let (status, _, _) = app
        .put(
            "/api/triage/1/decisions",
            json!({"sender_key": "alice@example.org", "scope": "domain", "decision": "inbox"}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, _, _) = app
        .put(
            "/api/triage/1/bundles",
            json!({"category": "x".repeat(20 * 1024), "bundled": true}),
        )
        .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);

    let (status, _, _) = app.delete("/api/triage/1/decisions/news.example").await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    let (status, _, bun) = app
        .put(
            "/api/triage/1/bundles",
            json!({"category": "  Receipts ", "bundled": true}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(bun["category"], "receipts");
    let (status, _, bun_list) = app.get("/api/triage/1/bundles").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(bun_list["bundles"].as_array().unwrap().len(), 1);

    // 3) Reading Queue CRUD.
    let (status, _, _) = app
        .post(
            "/api/reading-queue/1",
            json!({
                "mailbox": "inbox",
                "uid": "42",
                "uid_validity": 7,
                "subject": "Long Article",
                "sender": "writer@example.org"
            }),
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    let (status, _, rq) = app.get("/api/reading-queue/1").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(rq["items"][0]["mailbox"], "INBOX");
    assert_eq!(rq["items"][0]["done"], false);

    // Mark done.
    let (status, _, _) = app
        .post(
            "/api/reading-queue/1",
            json!({"mailbox": "INBOX", "uid": "42", "uid_validity": 7, "done": true}),
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _, rq_done) = app.get("/api/reading-queue/1").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(rq_done["items"][0]["done"], true);

    // Invalid uid_validity = 0 -> 400.
    let (status, _, _) = app
        .post(
            "/api/reading-queue/1",
            json!({"mailbox": "INBOX", "uid": "42", "uid_validity": 0}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, _, _) = app
        .delete("/api/reading-queue/1?mailbox=inbox&uid=42&uid_validity=7")
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    // 4) Private Notes: MUST fail closed (428 PRECONDITION_REQUIRED) on plaintext profile.
    for (method, uri, body) in [
        (Method::GET, "/api/private-notes/2", None),
        (
            Method::PUT,
            "/api/private-notes/2",
            Some(json!({"mailbox": "INBOX", "uid": "1", "uid_validity": 1, "body": "secret"})),
        ),
        (
            Method::DELETE,
            "/api/private-notes/2?mailbox=INBOX&uid=1&uid_validity=1",
            None,
        ),
    ] {
        let (status, _, _) = app.call_json(method, uri, body).await;
        assert_eq!(status, StatusCode::PRECONDITION_REQUIRED, "{uri}");
    }
    assert!(!app.root.join("2.db").exists());

    // 5) Aliases CRUD: first POST on a brand-new account DB must atomically create
    //    table + unique lower(address) index before INSERT ... ON CONFLICT(lower(address)).
    let (status, _, explicit) = app
        .post(
            "/api/aliases/1",
            json!({"address": "Shop@relay.example", "service_label": "Shop", "note": "Orders"}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{explicit}");
    let alias_id = explicit["id"].as_i64().unwrap();

    // Case-insensitive duplicate rejected.
    let (status, _, _) = app
        .post("/api/aliases/1", json!({"address": "shop@RELAY.example"}))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Auto-generated plus address derived from alice@example.org.
    let (status, _, generated) = app
        .post("/api/aliases/1", json!({"service_label": "Newsletter"}))
        .await;
    assert_eq!(status, StatusCode::OK, "{generated}");
    let gen_addr = generated["address"].as_str().unwrap();
    assert!(gen_addr.starts_with("alice+") && gen_addr.ends_with("@example.org"));

    let (status, _, alias_list) = app.get("/api/aliases/1").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(alias_list.as_array().unwrap().len(), 2);

    let (status, _, patched_alias) = app
        .patch(
            &format!("/api/aliases/1/{alias_id}"),
            json!({"active": false, "note": "Retired"}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{patched_alias}");
    assert_eq!(patched_alias["active"], false);
    assert_eq!(patched_alias["note"], "Retired");

    let (status, _, _) = app.delete(&format!("/api/aliases/1/{alias_id}")).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = app.delete(&format!("/api/aliases/1/{alias_id}")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

/* ─── 16. Search Analyze & RSS Fetch SSRF routes ─────────────────── */

#[tokio::test]
async fn search_analyze_and_rss_fetch_ssrf_routes() {
    let app = TestHarness::new().await;

    let (status, _, analysis) = app
        .post(
            "/api/search/1/analyze",
            json!({"query": "from:alice has:attachment"}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{analysis}");
    assert!(analysis["tokens"].is_array());

    // > 2 KiB query -> 400; > 16 KiB body -> 413.
    let (status, _, _) = app
        .post("/api/search/1/analyze", json!({"query": "a".repeat(3000)}))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, _, _) = app
        .post(
            "/api/search/1/analyze",
            json!({"query": "a".repeat(20 * 1024)}),
        )
        .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);

    // RSS Fetch SSRF defenses: loopback, private IPs, metadata, .localhost, tracking pixel, credentials.
    for blocked_url in [
        "http://127.0.0.1/feed.xml",
        "http://[::1]/feed.xml",
        "https://10.0.0.1/rss",
        "https://192.168.1.5/rss",
        "http://169.254.169.254/latest/meta-data",
        "https://app.localhost/feed.xml",
        "https://service.internal/feed.xml",
        "https://mailtrack.io/feed.xml",
        "https://user:pass@example.org/feed.xml",
    ] {
        let (status, _, _) = app
            .post("/api/rss/1/fetch", json!({"url": blocked_url}))
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{blocked_url}");
    }

    // Oversized > 8 KiB -> 413.
    let (status, _, _) = app
        .post(
            "/api/rss/1/fetch",
            json!({"url": format!("https://example.org/{}", "a".repeat(9000))}),
        )
        .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
}
