# Changelog

All notable changes to Güvercin Desktop are documented in this file.

## [0.5.0] - 2026-12-17

### New Features
- **Cross-Folder Conversation Threading (`ThreadConversationView`):** Groups INBOX, Sent, Archive, and custom-folder replies into one chronological thread via `Message-ID` / `In-Reply-To` / `References` graph traversal with localized (`Re:/Fwd:/Ynt:/İlt:`) subject fallback, excluding Trash/Spam unless anchored there.
- **Attachments Hub (`AttachmentsHub`):** Account-wide non-inline attachment gallery/list with category filters (Images, Documents, Archives, Other), Turkish case-insensitive search with literal `%`/`_` escaping, authorized downloads, and jump-to-message navigation.
- **Waiting For / Awaiting Reply Tracker (`WaitingForPanel`):** Tracks sent emails awaiting replies, auto-resolves when a matching reply arrives via `In-Reply-To`/`References`, and provides Overdue badges, Nudge follow-up, and Snooze controls.
- **MBOX & EML Bulk Migration / Import (`MailImportModal`):** Launch-token-protected MBOX and `.eml` importer with 50 MiB batch cap, `>From ` unescaping, per-folder `Message-ID` deduplication, synthetic non-colliding local UIDs, Thunderbird/Apple Mail export guidance, and Settings + Sidebar wiring.
- **Dark-Mode HTML Email Readability:** Automatic dark-theme adaptation for light-only HTML emails preserving images and sender-authored dark styles, with a per-message "View in light mode" toggle.

### Performance, UX & Quality
- **Virtualized Mail List & SQLite Tuning:** Windowed rendering for large mail folders (`mailListWindow.js`) preserving selection, drag-and-drop, and J/K scroll-into-view, paired with bounded SQLite `cache_size` (16 MiB), `temp_store = MEMORY`, `busy_timeout = 5000`, and WAL tuning.
- **Deferred Source Editor:** Verified Monaco (`editor.api`) stays deferred off the startup bundle path and loads only on HTML Source mode.
- **Compose, Print/PDF & Settings Polish:** Drag-and-drop attachment dropzone overlay, 20 MiB total attachment warning, `Cmd/Ctrl+Enter` send, clean `@media print` / PDF output expanding folded quotes and full headers, and expanded Settings search with `EmptyState`.
- **Calendar, Contacts & Tasks UX Polish:** Calendar keyboard navigation (`ArrowLeft`/`ArrowRight`/`t`) and recurring badges, deterministic initial-avatar fallbacks and `EmptyState` in Contacts, overdue highlights and quick sort in Tasks.
- **Browser Demo & i18n Parity:** Synced `frontend/src/demo` with all v0.4.0 and v0.5.0 workflows (`npm run build:demo`), completed **1,573/1,573 EN/TR** translation parity, and expanded automated test coverage to **340 Rust tests** and **386 frontend tests**.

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
