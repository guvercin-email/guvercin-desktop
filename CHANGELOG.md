# Changelog

All notable changes to guvercin are documented in this file.

## [0.10.0] - 2027-01-02

### New Features
- **Command Palette v2 & Navigation Chord HUD (`CommandPaletteV2`, `ShortcutChordHud`):** Unified cross-module search (`Ctrl/⌘+K`) across commands, mail, contacts, calendar events, and tasks, paired with a live two-key navigation chord HUD and backend shortcut profile validator.
- **Delivery & Header Forensics (`HeaderForensicsModal`):** Local multi-hop SMTP/TLS delivery waterfall with per-hop latency, TLS protocol versions, clock-skew detection, SPF/DKIM/DMARC/ARC verdict chain analysis, and plaintext-hop or domain-alignment anomaly warnings.
- **Live ICS Invite Inspector & iTIP Replies (`IcsInviteCard`):** Inline calendar invitation cards parsing `.ics` attachments with local calendar conflict checks and Accept / Tentative / Decline iTIP reply builders.
- **Lossless Contact Duplicate Merge Wizard (`ContactMergeModal`):** Detects duplicate contact groups by email, phone, or folded name (including Turkish diacritics) with side-by-side comparison and lossless merged previews.
- **Attachment Hub Drawer & Local Previews (`AttachmentHubDrawer`, `AttachmentPreviewModal`):** Account-wide local attachment index with category filters, sorting, SHA-256 duplicate grouping, storage breakdown, bounded local file previews (including CSV tables), and local outgoing JPEG EXIF metadata stripping.
- **Encrypted Cold Vault & SHA-256 Archive Proofs (`ColdVaultModal`, `ArchiveProofModal`):** Standalone SQLCipher Cold Vault archive with retention planning, offline FTS5 search, SHA-256 integrity verification, deterministic message archive proofs, and verified conversation exports.
- **Calm Triage, Smart Views & Visual Rules v2 (`ScreenerQueueModal`, `SenderDossierCard`, `SmartViewsModal`, `InboxHealthModal`, `RuleBuilderModal`, `RulePacksModal`, `ReceiptRadarModal`):** First-sender review queue with quiet bundles, expandable local sender relationship dossiers, account-scoped smart views, inbox health cleanup advisor, visual rule builder with dry-run preview, sanitized rule/snippet packs (imported rules start paused), and offline receipt/renewal/trial radar.
- **Compose, Signatures, Snippets & Scheduling (`ScheduledSendDrawer`, `SnippetStudioModal`, `TemplateFillModal`, `SignatureStudioCard`, `AliasManagerModal`):** Dedicated scheduled-send queue drawer, slash-command snippet expander and studio, interactive variable templates with six starter templates, multi-identity signature studio v2 with auto-selection, and local plus/catch-all alias directory.
- **Reader, Print & Workspace Ergonomics (`ThreadTimelineBar`, `SearchQueryBar`, `ReaderTypographyPopover`, `MailPrintPreviewModal`, `ReadingQueueModal`, `PrivateNoteCard`, `WorkspaceSwitcherModal`, `ThemeStudioModal`):** Thread timeline scrubber, structured search query chips with safe reader highlights, reversible dark-mode contrast rescue and typography controls, privacy-safe print/PDF preview, pinned favorite folders, device-local reading list and encrypted private notes, focus workspace switcher with notification digests and VIP quiet hours, and WCAG-AA-checked Theme Studio.
- **Security, Privacy & Recovery Dashboards (`PrivacyShieldReportCard`, `PgpKeyHealthCard`, `BackupRecoveryCard`, `SenderTrustAlert`, `TravelReadinessCard`):** Local privacy and tracker shield audit, OpenPGP keyring algorithm/expiry health dashboard, `.guvercin-backup` manifest verifier with recovery fingerprint and versioned workspace extras, offline sender impersonation checks with restricted BIMI SVG Tiny PS validation, isolated external link previews, and offline travel readiness audit.
- **Organizer, RSS & Migration (`TaskKanbanBoard`, `MeetingNotesPanel`, `RssReaderModal`, `MigrationPlannerCard`, `WorkflowTourModal`):** Accessible three-column Task Kanban board, local-only calendar meeting notes with one-click action-item tasks and free-busy slot search, SSRF-hardened local RSS/Atom reader with OPML support, provider migration planner with folder-mapping previews, TLS-only Mozilla ISPDB autoconfig support, and interactive 60-second workflow tour.
- **Local AI v2 & Protocol Sync Foundations:** Opt-in localhost-only Ollama v2 actions (structured action items, meeting-time suggestions, cited summaries, and reply tone polishing), bounded IMAP `CONDSTORE`/`QRESYNC` delta reconciliation, standalone read-only JMAP and Microsoft Graph v1.0 clients/routes, and unified protocol sync engine adapter.

### Accessibility, Localization & Demo Quality
- **64-Locale Parity & WCAG 2.2 AA:** Completed 100% key parity across all 64 locales (2,858 keys each), fixed Settings notification checkbox target-size compliance for WCAG 2.2 AA, and expanded Playwright + `axe-core` accessibility and zero-egress test suites.
- **Enriched Browser Demo:** Updated demo store fixtures with multi-hop TLS/auth raw headers, a live `.ics` meeting invite attachment, SHA-256/`sizeBytes` attachment metadata, and a duplicate contact candidate so v0.10.0 features work out of the box in demo mode.

## [0.8.0] - 2026-12-22

### New Features
- **SQLite FTS5 Full-Text Search & Clean Message Snippets:** Upgraded `local_mail_fts` to `unicode61 remove_diacritics 2` (diacritic-insensitive Turkish & multilingual matching), BM25 relevance ranking, prefix search, hostile-symbol safety, and clean 160-character `preview_snippet` extraction across v1, v2, advanced search, and unified inbox lists.
- **Newsletter & Subscription Hub (`SubscriptionsModal`):** Dedicated manager grouping mailing-list and newsletter senders with SSRF-safe RFC 8058 one-click unsubscribe, persisted unsubscribed state, and per-sender bulk Archive / Move to Trash actions.
- **Automated Scheduled Local Encrypted Backups:** Configurable daily, weekly, or monthly encrypted `.guvercin-backup` schedules with 1–30 retention pruning, OS-keychain-only passphrase storage, atomic writes, background runner, and Settings UI.
- **Cryptographic S/MIME PKCS#7 Verification:** Offline OpenSSL CMS verification for both `multipart/signed` and `application/pkcs7-mime` messages with system trust-bundle checks, tampered-body detection, unsigned-HTML-wrapping protection, and expandable certificate badges in `MailAuthBanner`.

### Security, Reliability & Platform Fixes
- **OpenPGP & MBOX Hardening:** Blocked WKD cross-identity key planting, enforced MDC tamper integrity on GnuPG decryption (EFAIL protection), fixed MBOX splitting on unquoted `From ` body lines, and rejected unknown account IDs on MBOX export.
- **Desktop Shell, Launch-at-Login & Packaging:** Added native macOS/Windows/Linux launch-at-login IPC commands wired to Tauri v2 `invoke`, protected against running launch-at-login/uninstall from mounted DMGs, App Translocation, or Flatpak `/app`, enforced `.deb`/`.rpm` updater signatures in `latest.json`, fixed symlinked release scripts, and synced AUR/Winget license metadata.
- **Mail, Calendar, Contacts, DAV & RTL Fixes:** Fixed Turkish UTF-8 IMAP folder decoding, RTL infinite list growth & resize handles, Calendar list clearing on event actions, CardDAV list loss, comma-quoted recipient chips, CalDAV/CardDAV conditional writes & series alarm preservation, immediate sidebar count updates after bulk actions, search-box clear/Escape, and 64/64 locale parity (1,774 keys).

## [0.5.0] - 2026-12-17

### New Features
- **Cross-Folder Conversation Threading (`ThreadConversationView`):** Groups INBOX, Sent, Archive, and custom-folder replies into one chronological thread via `Message-ID` / `In-Reply-To` / `References` graph traversal with localized (`Re:/Fwd:/Ynt:/İlt:`) subject fallback, excluding Trash/Spam unless anchored there.
- **Attachments Hub (`AttachmentsHub`):** Account-wide non-inline attachment gallery/list with category filters (Images, Documents, Archives, Other), Turkish case-insensitive search with literal `%`/`_` escaping, authorized downloads, and jump-to-message navigation.
- **Waiting For / Awaiting Reply Tracker (`WaitingForPanel`):** Tracks sent emails awaiting replies, auto-resolves when a matching reply arrives via `In-Reply-To`/`References`, and provides Overdue badges, Nudge follow-up, and Snooze controls.
- **MBOX & EML Bulk Migration / Import (`MailImportModal`):** Launch-token-protected MBOX and `.eml` importer with 50 MiB batch cap, `>From ` unescaping, per-folder `Message-ID` deduplication, synthetic non-colliding local UIDs, Thunderbird/Apple Mail export guidance, and Settings + Sidebar wiring.
- **Dark-Mode HTML Email Readability:** Automatic dark-theme adaptation for light-only HTML emails preserving images and sender-authored dark styles, with a per-message "View in light mode" toggle.
- **IMAP IDLE Push Sync:** RFC 2177 `IDLE` on INBOX with capability detection, automatic fallback to polling, debounced incremental sync on `EXISTS`/`EXPUNGE`/`FETCH`, 24-minute re-IDLE, bounded exponential backoff, and clean shutdown on account delete.
- **Full Encrypted Profile Backup (`.guvercin-backup` Full Mode):** Extends `.guvercin-backup` with a `full` mode exporting cached mail, calendar, contacts, and tasks alongside settings/rules inside the same AEAD-authenticated envelope (never exporting passwords, OAuth tokens, or keys) while keeping v1 lightweight backups 100% compatible.
- **OpenPGP Public Key Management & Crypto Bridge:** Pure-Rust RFC 4880 ASCII-armored key parser with CRC-24 verification, v4 SHA-1 fingerprint & User ID extraction, private-key rejection guard, safe stdin/stdout `gpg` bridge, launch-token-protected `/api/pgp/*` routes, and Settings `PgpKeyManager` UI.
- **Opt-In Localhost-Only Local AI (Ollama):** Disabled by default and strictly restricted to `127.0.0.1`/`localhost`/`::1` (no external egress, no redirects, no proxy), supporting Ollama and local OpenAI-compatible servers for Summarize, Action Items, and Draft Reply suggestions.

### Performance, UX & Quality
- **Behavior-Preserving Modular Split:** Extracted 10 cohesive backend/frontend modules (`offline_drafts.rs`, `offline_rules.rs`, `offline_send.rs`, `settings/SecurityDataCards.jsx`, `settings/ServerSettingsCard.jsx`, `dashboard/MailDialogs.jsx`, `ReadingHtmlMail.jsx`, etc.) with zero regressions.
- **Virtualized Mail List & SQLite Tuning:** Windowed rendering for large mail folders (`mailListWindow.js`) preserving selection, drag-and-drop, and J/K scroll-into-view, paired with bounded SQLite `cache_size` (16 MiB), `temp_store = MEMORY`, `busy_timeout = 5000`, and WAL tuning.
- **Deferred Source Editor:** Verified Monaco (`editor.api`) stays deferred off the startup bundle path and loads only on HTML Source mode.
- **Compose, Print/PDF & Settings Polish:** Drag-and-drop attachment dropzone overlay, 20 MiB total attachment warning, `Cmd/Ctrl+Enter` send, clean `@media print` / PDF output expanding folded quotes and full headers, and expanded Settings search with `EmptyState`.
- **Calendar, Contacts & Tasks UX Polish:** Calendar keyboard navigation (`ArrowLeft`/`ArrowRight`/`t`) and recurring badges, deterministic initial-avatar fallbacks and `EmptyState` in Contacts, overdue highlights and quick sort in Tasks.
- **Playwright E2E & `axe-core` Accessibility Suite:** Automated end-to-end demo workflow tests and `axe-core` accessibility verification with zero critical/serious violations.
- **Browser Demo & Full 64-Locale Parity:** Synced `frontend/src/demo` with all v0.4.0 and v0.5.0 workflows (`npm run build:demo`), completed **100% key parity across all 64 language catalogs** (1,643 keys each, 0 missing, 0 extra), and expanded automated test coverage across Rust, Frontend, and E2E.

## [0.4.0] - 2026-12-17

### Data Safety & Critical Bug Fixes
- **Safe mail deletion:** Normal Delete now moves messages to the resolved Trash folder; targeted `UID EXPUNGE` runs only after explicit Permanent Delete confirmation.
- **Scoped bulk operations:** Bulk Delete/Move and drag-and-drop act strictly on the intersection of selected and currently visible messages.
- **Scoped task clearing:** "Clear completed" deletes only the exact visible completed task IDs confirmed in the dialog inside a single SQLite transaction.
- **CalDAV / CardDAV / Google sync protection:** Partial, empty, or failed CalDAV REPORT responses preserve local events and tasks; Google contacts sync preserves CardDAV contacts; ICS parsing isolates `VALARM` fields from parent `VEVENT`/`VTODO` summaries and descriptions.
- **DAV conflict & concurrency hardening:** Removed unconditional PUT/DELETE after HTTP 412 conflicts; preserved in-flight dirty local edits using revision checks; scoped CalDAV UID fallback to the active collection; wrapped last-calendar and last-todo-list deletions in atomic `BEGIN IMMEDIATE` transactions.
- **SMTP acceptance durability & Sent copies:** Persisted SMTP acceptance immediately before any IMAP follow-up work and added idempotent Sent-folder `APPEND` (skipping providers that auto-save Sent).
- **Native export & macOS WebKit downloads:** Aligned export/download IPC across main and detached windows and sanitized download filenames against path traversal and Unicode BiDi control characters.

### Security & Storage Hardening
- **In-memory setup credentials:** Removed IMAP setup passwords from `localStorage` and scrubbed legacy keys automatically.
- **SQLCipher & account DB lifecycle:** Staged recovery validation before atomic replacement; unified account-deletion and pool-init lifecycle locking; disabled SQLx statement logging on keyed connections; checked all numbered DBs before creating new keys; tracked per-DB encryption migration state; minimized `accounts_cache.json` with `0600` Unix permissions.
- **Auth, TLS & SSRF hardening:** Preserved Gmail OAuth tokens during settings updates; rejected cleartext SMTP `XOAUTH2`; separated IMAP/SMTP security modes with a unified SMTP resolver; enforced HTTPS for non-loopback DAV Basic auth; blocked HTTPS-to-HTTP redirect downgrades in image/avatar fetches.
- **Compose & reader isolation:** Scoped CID/attachment preloads strictly to the open message's `(accountId, mailbox, uid, uidValidity)`; locked down compose HTML preview with strict CSP and `no-referrer`; routed main-view attachment downloads through authorized `apiFetch`; bound detached compose windows to unique labels and open-time accounts while preserving reply/forward/schedule draft metadata.
- **Backend liveness monitoring:** Monitored Axum server and background worker tasks so Tauri transitions out of `Ready` cleanly if a backend task exits or panics.

### New Features
- **Live Mail Rules Engine:** Automatic rule execution on newly synced inbox mail, dry-run match preview before retroactive apply, and bounded rule activity log.
- **Full IMAP Folder Management:** Create, rename (with atomic SQLite cascade across cached messages, rules, saved searches, and queue), delete, protected-folder guards, safe Trash/Spam empty, and subscribe/unsubscribe.
- **Inline Quick Reply & Quote/Signature Folding:** Quick reply box in the reading pane (`ComposeInline`) and Gmail/Outlook/Apple Mail/Thunderbird/Yahoo/TR-EN-DE quote & signature folding (`QuoteFold`) with full-body safety guard.
- **High-Volume List v2 & Virtualized Message List:** Keyset-paginated `/api/v2/offline/:account_id/messages` API (`O(log N + limit)`) and zero-dependency `VirtualMailList` built for 50k–100k+ messages.
- **Multi-Account Notifications & Switching:** Silent initial-sync baseline, deduplicated notifications, passive-account exact-message deep links, aggregate unread counts, isolated account sync failures, and `Ctrl/⌘+1..9` quick account switching.
- **Outbox Queue Panel:** Visibility and controls for queued, scheduled, failed, and uncertain sends with duplicate-send guard.
- **Encrypted Profile Backup (`.guvercin-backup`):** Authenticated encrypted export, dry-run inspect, and credential-safe restore wired into Settings.
- **Guided Setup Wizard:** 5-step onboarding stepper with 14+ provider auto-config presets, app-password guidance, remote plaintext warnings, and connection error diagnosis.
- **Deduplicated Reminders & Sync Health:** Persistent `fired_reminders` tracking to prevent double-firing across restarts plus sync health summary.
- **Local Diagnostics Exporter:** Telemetry-free, PII/secret-redacted diagnostics bundle export.

### UX, Accessibility, i18n & Quality Gates
- Standardized Turkish UI terminology (`E-posta`, `Eşitle`, `Spam`) with 1,337/1,337 strict EN/TR parity (`check:translations`), outbound URL audit (`check:egress`), and 121/121 light/dark theme token parity (`check:theme-tokens`).
- Added global `ErrorBoundary`, centralized `notify` toast bus (sweeping raw `alert()` dialogs), shared `EmptyState`, `:focus-visible` rings, `prefers-reduced-motion`, modal `focusTrap`, and keyboard shortcut registry (`J/K/E/S`, `G I`/`G S`).
- Expanded automated test suite to **307 Rust tests** and **267+ frontend unit/component tests**.
