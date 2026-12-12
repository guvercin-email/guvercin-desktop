# Security

## Reporting a vulnerability

Do not open a public issue. Use GitHub's
[private vulnerability reporting](https://github.com/guvercin-email/guvercin-desktop/security/advisories/new)
for anything that affects the confidentiality or integrity of a user's mail,
credentials or local databases.

Include what you did, what happened, and the platform and commit you were on. A
first reply should come within a week. There is no bounty programme.

## What the threat model actually covers

guvercin is a single-user desktop application. Everything below is a statement
about the current code, not an aspiration.

**Covered.**

- Data at rest against another *local user account* on the same machine, and
  against anyone reading the disk without the master key. Every SQLite database
  is opened through SQLCipher with a key derived per database from a 256-bit
  master key; cached attachments, inline assets and avatars are sealed with
  XChaCha20-Poly1305 in 64 KiB chunks, each chunk carrying its own
  authentication tag (`rust-backend/src/crypto.rs`).
- Network confidentiality. IMAP runs over TLS via `native-tls`; SMTP (lettre)
  and all HTTP (reqwest, sqlx) use rustls. OAuth uses the authorization code
  flow with PKCE in the system browser; the token exchange happens in the
  backend and the app never sees or stores a Google password.
- Script execution from mail. Before a message is written into the reading
  pane, `frontend/src/utils/externalLinks.js` removes `script`, `iframe`,
  `object`, `embed`, `applet`, `form` and `link[rel=import]` elements, strips
  every `on*` attribute, and neutralises `javascript:` URLs. Links are rewritten
  to `data-external-href` and opened through a confirmation prompt rather than
  navigating the pane.
- Tracking pixels. Remote images, remote `url()` backgrounds in inline styles
  and remote stylesheets are withheld from the reading pane; their URLs are
  parked on the element and only restored when the reader clicks "load
  images". `cid:` and `data:` assets, which cost the sender no request, are
  untouched. The default is per-message prompting; Settings → Remote Images
  can make it always-load or never-load.
- Local network exposure. The HTTP API binds `127.0.0.1:0` and is an in-process
  boundary, not a service. Nothing listens on an external interface. Every
  request must carry the per-launch API token, and CORS admits only the app's
  own origins.

**Not covered — read this before trusting the encryption claim.**

- **The master key is held by the OS credential store.** Existing key files
  migrate after the new credential has been read back and verified. Software
  running in the user's session can request the credential under the OS access
  policy. Full-disk encryption provides additional protection for a locked
  device.
- **The shipped Google OAuth client secret is public.** It is compiled into the
  binary (`rust-backend/src/oauth.rs`) because an installed desktop app has
  nowhere to hide it; Google's desktop client type is designed on that
  assumption and PKCE is what actually protects the flow. Treat the value as
  published, not secret.
- **Withholding remote images hides the fact that you opened a message, not
  your IP.** Once you click "load images" the request goes out from your
  machine directly — there is no relay. The `proxy-image` endpoint exists but
  is used only by the PDF/print export, and it would not help anyway: it runs
  on the same machine.
- **Mail HTML is filtered by a denylist.** The filter described above removes
  known-dangerous elements and attributes rather than allowing only known-safe
  ones. Two layers sit behind it: the reading-pane iframes carry
  `sandbox="allow-same-origin"` without `allow-scripts`, so script in a message
  does not run even if it gets past the filter, and the webview enforces a
  Content Security Policy (`frontend/src-tauri/tauri.conf.json`) that allows
  scripts only from the app bundle and API requests only to the loopback
  backend. `allow-same-origin` is what lets the parent attach its link and
  resize listeners inside the frame, so the frame shares the app's origin; a
  gap in the filter that also defeated the sandbox and the CSP would mean
  script execution in that origin. This is the highest-value place to look
  for a bug, and reports here are especially welcome.
- Deleting the OS master-key credential destroys access to the encrypted databases.
  Recovery requires a backed-up copy of the key.

## Changes that need review

Any pull request touching `rust-backend/src/crypto.rs`,
`rust-backend/src/keystore/`, `rust-backend/src/db.rs`,
`rust-backend/src/oauth.rs`, or the HTML sanitisation path must spell out its
security implications in the description.
