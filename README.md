<div align="right"><strong>English</strong> · <a href="README.tr.md">Türkçe</a></div>

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/logo-dark.svg">
  <img src="docs/logo-light.svg" alt="guvercin" width="72">
</picture>

# guvercin

**your inbox, on your desktop**

a source-available desktop mail client for macOS, windows and linux — with a
calendar, contacts and tasks built in. your mail lives on your machine, not on ours.

**[download](https://github.com/guvercin-email/guvercin-desktop/releases/latest)**
· [guvercin.email](https://guvercin.email)
· [try it in your browser](https://try.guvercin.email)
· [build from source](#build-from-source)

<sub>the try-it build is the real interface over an in-browser mock: no imap, no
smtp, no database, no account — nothing leaves the tab, and a reload resets it.</sub>

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/shot-mail-dark.webp">
  <img src="docs/shot-mail-light.webp" alt="the mail view: a folder tree on the left, a message list in the middle, and the selected message open in a reading pane on the right" width="880">
</picture>

</div>

---

## what it is

a desktop mail client that also carries the three things email is useless without:
an address book, a calendar and a task list. one window, one theme, one search bar.
rust and tauri underneath, react on top, sqlite all the way down.

**local first.** every message, contact, event and task sits in a sqlite database on
your disk. the app works with the network unplugged, queues what you do, and replays
it when the connection comes back — including attachments, inline images and search.

**encrypted at rest.** the databases are sqlcipher-encrypted and cached files are
sealed with xchacha20-poly1305. this cannot be switched off. read
[what that does and does not protect](#what-the-encryption-actually-protects)
before you rely on it.

**no cloud in the middle.** the app talks straight to your provider. no telemetry,
no crash reporting, no account to create, nothing of yours passes through a server
of ours. the only request the app makes on its own is a once-a-day look at
github for a newer release, which you can switch off in settings → general.

---

## features

**mail** — any imap/smtp account, or one-click google sign-in over oauth2
(`xoauth2`, pkce in your system browser, no password typed into the app).
special-use folder detection, a conversation view you can switch off, a reading
pane you can move, advanced search, `.eml` import and export, a message source
viewer, and blocked senders. scripts, frames and inline event handlers are
stripped out of every message before it is displayed, and remote images are
withheld until you ask for them — so opening a message does not tell the sender
you opened it.

**compose** — a rich-text wysiwyg surface with a formatting ribbon, drag-and-drop
attachments, and a window you can pop out. right-click a file anywhere in your file
manager and pick *send with guvercin* to start a message with it attached.

**calendar, contacts, tasks** — month, week, day and agenda views with recurrence
and reminders; an address book with lists and vcard import/export; task lists with
due dates, priorities and subtasks. each one syncs two-way against google or your
own caldav/carddav server, or stays entirely local — your choice, per account.

**yours to shape** — light and dark themes plus follow-the-system, custom themes
imported from a json file, a per-account compose font, and every keyboard shortcut
rebindable. 64 interface languages ship with the app.

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/shot-calendar-dark.webp">
  <img src="docs/shot-calendar-light.webp" alt="the calendar view, showing a month grid with events" width="270">
</picture>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/shot-contacts-dark.webp">
  <img src="docs/shot-contacts-light.webp" alt="the contacts view, showing a contact list beside a contact card" width="270">
</picture>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/shot-tasks-dark.webp">
  <img src="docs/shot-tasks-light.webp" alt="the tasks view, showing a task list with due dates and subtasks" width="270">
</picture>
</div>

---

## install

grab an installer from the
[latest release](https://github.com/guvercin-email/guvercin-desktop/releases/latest):
a `.dmg` on macos, an `.exe` on windows, a `.deb`, `.rpm` or `.appimage` on linux.
there is no separate backend to install or run — it is compiled into the binary.

the builds are **unsigned**. if macOS blocks the first launch of a copy you
downloaded from the official release, follow Apple’s instructions for
**System Settings → Privacy & Security → Open Anyway**. on Windows, SmartScreen
may offer **More info → Run anyway**. [Apple’s guide](https://support.apple.com/en-us/102445)

to upgrade from 0.1.0, quit guvercin and install the new package over the old
one. for an AppImage, replace the file. later releases are offered inside the
app on macos, windows and the appimage: guvercin checks github once a day,
verifies the download's signature and installs it on request. with the `.deb` or
`.rpm`, install the new package over the old one. on Linux,
keep a Secret Service provider running and the keyring unlocked so guvercin
can open encrypted mail and migrate the old database key.

the same desktop integrations are set up on all three: guvercin can become your
default `mailto:` and `.eml` handler, installs *send with guvercin* into the file
manager on first launch (a finder quick action, an explorer context-menu entry,
drop-ins for nautilus, dolphin, nemo and thunar), shows unread count on the dock,
launcher or taskbar, and uninstalls itself from settings → advanced.

on linux the launcher count goes out over the `com.canonical.Unity.LauncherEntry`
d-bus signal — what kde's task manager, dash to dock, cinnamon and the docks all
listen for — rather than through `libunity`, which only a real unity session has.

## build from source

**prerequisites**

- node.js 20.19+, 22.12+ or 24+ (vite 7's floor)
- rust 1.77.2+
- a c toolchain — sqlcipher is compiled from source
- macos: xcode command line tools
- windows: msvc build tools and the webview2 runtime
- debian/ubuntu:

```bash
sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget file libssl-dev libayatana-appindicator3-dev librsvg2-dev pkg-config
```

**then**

```bash
git clone https://github.com/guvercin-email/guvercin-desktop.git
cd guvercin-desktop
npm install && npm --prefix frontend install
npm run app:build
```

installers land in `frontend/src-tauri/target/release/bundle/`.

---

## development

```bash
npm run app:dev
```

one command: vite dev server, rust backend compiled and launched inside the tauri
process, hot reload on the frontend.

| | command | from |
| --- | --- | --- |
| frontend only, in a browser | `npm run dev` | root |
| browser demo (mock backend) | `npm run dev:demo` / `npm run build:demo` | root |
| lint | `npm run lint` | root or `frontend/` |
| frontend tests | `npm test` | root or `frontend/` |
| backend tests | `cargo test` | `rust-backend/` |
| backend lints | `cargo clippy` | `rust-backend/` |
| backend on its own | `GUVERCIN_KEEP_ALIVE=1 cargo run` | `rust-backend/` |
| shell tests + lints | `cargo test` / `cargo clippy` | `frontend/src-tauri/` |

frontend code is in `frontend/src` (pages, section components, utils, and 64
locale directories); the tauri shell — tray, deep links, file associations, window
state — is in `frontend/src-tauri`, with everything os-specific behind one facade in
[src/platform](frontend/src-tauri/src/platform/mod.rs): `shared.rs` holds the
platform-neutral halves (and their tests, which run on any host), `macos.rs`,
`windows.rs` and `unix.rs` hold the calls that genuinely differ. the axum backend is
in `rust-backend/src`, where [lib.rs](rust-backend/src/lib.rs) registers every route.

lint is clean and ci enforces it, along with `npm test` and `cargo clippy`. ci also
builds and tests the tauri shell on all three operating systems, since each one
compiles a different half of the platform module. eslint, clippy and the vite
build all run warning-free; the two `react-hooks/exhaustive-deps` cases that are
deliberate carry an inline disable explaining why.

the startup chunk carries the app core and nothing else. english is the only
locale bundled — the other 63 are fetched per language — and the settings screens,
the detached windows, the calendar/contacts/tasks sections and the pdf export path
are all loaded on demand. keep it that way when adding a screen: reach for
`lazy()` unless the first paint genuinely needs it.

### the browser demo

[try.guvercin.email](https://try.guvercin.email) is this same frontend built with
`vite --mode demo`. in that mode [vite.config.js](frontend/vite.config.js) points
every `@tauri-apps/*` import at a browser stand-in in
[src/demo/tauri](frontend/src/demo/tauri), and `main.jsx` installs
[src/demo/server.js](frontend/src/demo/server.js) in front of `window.fetch`, so
api requests are answered from an in-memory dataset and nothing leaves the tab.
the desktop build resolves the same hooks to [src/demo/desktop.js](frontend/src/demo/desktop.js),
which does nothing, so none of the demo ships in the app. ci builds the demo on
every push; when a backend route changes shape, update the mock in `server.js`
with it. the
[guvercin-try](https://github.com/guvercin-email/guvercin-try) repository only
holds the workflow that builds this repository's demo and publishes it.

---

## how it works

one process. the tauri shell owns the window and the os integrations, starts the
axum server on a background thread, and hands the frontend the port it landed on.

```mermaid
flowchart LR
    subgraph desktop["Tauri desktop process"]
        UI["React 19 / Vite"]
        OS["shell: tray · deep links<br>notifications · window state"]
        API["Axum on 127.0.0.1:ephemeral"]
        DB[("SQLCipher databases")]
    end
    REMOTE["your mail and DAV servers"]

    UI -- "fetch" --> API
    UI -- "invoke" --> OS
    OS -- "get_backend_connection" --> API
    API --> DB
    API <-- "IMAP · SMTP · CalDAV · CardDAV · TLS" --> REMOTE
```

the desktop backend binds to a free loopback port. the webview obtains that
port and a per-launch API token through the tauri `get_backend_connection`
command. requests to the loopback API require the token.
see [api.js](frontend/src/utils/api.js).

for browser-only development, export the same random 64-character hex string
as `GUVERCIN_API_TOKEN` and `VITE_API_TOKEN` in the environments that launch
the backend and Vite. the standalone backend listens on `127.0.0.1:5500` by
default. set `GUVERCIN_API_PORT` and the matching `VITE_API_URL` to override it.

---

## your data

| | |
| --- | --- |
| databases | `~/.guvercin/databases/` — `general.db` plus one `<account_id>.db` per account |
| master key | OS credential store, item `com.guvercin.app / database-master-key` |

every sqlite file is opened through sqlcipher with a key derived per database from
a 256-bit master key held in zeroizing memory. attachments, inline assets and
avatars cached on disk are sealed with xchacha20-poly1305 in 64 kib chunks, each
with its own authentication tag ([crypto.rs](rust-backend/src/crypto.rs)). oauth
tokens are exchanged by the backend and never pass through the interface.

per-account databases mean deleting an account is deleting one file. set
`DATABASE_DIR` to move all of it somewhere else, an external volume included.
deleting the credential makes the encrypted databases unreadable. keep the
credential available when restoring the data.

### what the encryption actually protects

the key is stored in Keychain on macOS, Credential Manager on Windows, or a
running Secret Service on Linux. an earlier `master.key` file is migrated and
removed after the credential has been written and verified. the database files
retain their existing keys.

the OS credential store controls access to the key. access by software running
inside the user's unlocked session depends on the operating system and its
credential policy.

one more thing worth knowing: **the shipped google oauth client secret is
public.** it is compiled into the binary because an installed desktop app has
nowhere to hide it; pkce is what actually protects that flow.

the full threat model, and where to report a vulnerability, is in
[SECURITY.md](SECURITY.md).

---

## configuration

read from a git-ignored `.env` at the repository root in development, or baked in
at build time via `option_env!`.

| variable | purpose |
| --- | --- |
| `DATABASE_DIR` | move the databases (default `~/.guvercin/databases`) |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | use your own google oauth client |
| `GUVERCIN_KEEP_ALIVE` | keep a standalone backend running |
| `RUST_LOG` | backend log filter |

the app ships with a working oauth client, so gmail sign-in needs no setup. forks
wanting their own: create a **desktop app** client in the
[google cloud console](https://console.cloud.google.com/), enable the gmail api,
and copy `.env.example` to `.env`. no redirect uri to register — the loopback port
is random each time. resolution order is environment variable, build-time value,
shipped default; the client lives in [oauth.rs](rust-backend/src/oauth.rs).

---

## contributing

issues and pull requests are welcome. run `npm run lint`, `npm test` and
`cargo clippy` before opening one — ci runs the same three.

user-facing strings go through i18next: add the english key in
`frontend/src/locales/en/translation.json` and leave the other 63 files to a
translation pass. new locale directories are picked up automatically by the glob in
[i18n.js](frontend/src/i18n.js), so nothing else belongs under `src/locales/`. to
switch language at runtime use `changeLanguage()` from that module rather than
`i18n.changeLanguage()`, so the locale is loaded before the switch.

anything touching `crypto.rs`, `keystore/`, `db.rs`, `oauth.rs` or the mail html
sanitiser needs a clear note on the security implications — see
[SECURITY.md](SECURITY.md).

---

## license

apache license 2.0 with a **commons clause** condition. use it, modify it,
redistribute it. you may not sell it, or sell a product or service whose value
derives substantially from it.

the commons clause makes this **source available, not open source** in the osi
sense — if that distinction matters to you, it should matter here. full terms in
[LICENSE](LICENSE).

copyright (c) 2026 hidayet erdem.
