use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_log::{Target, TargetKind};

mod platform;

#[cfg(test)]
mod capability_tests;

/// Event carrying `.eml`/`.msg` files the OS asked us to open while running.
/// (Attachment requests need no event: the compose window is opened here.)
const EVENT_OPEN_FILE: &str = "os://open-file";

const MAIN_WINDOW_LABEL: &str = "main";
const MAIL_WINDOW_PREFIX: &str = "detached-mail-";
const COMPOSE_WINDOW_PREFIX: &str = "detached-compose-";
const TRAY_ID: &str = "guvercin-tray";

/// Startup status and the connection details once the local server is listening.
#[derive(Default)]
struct BackendPort(Mutex<BackendConnection>);

#[derive(Default)]
enum BackendConnection {
    #[default]
    Starting,
    Ready(u16, String),
    Failed(String),
}

/// WebKitGTK builds its context menu before the page sees the event, so a
/// `preventDefault()` in the webview does not always suppress it — the guard in
/// `main.jsx` (which is what handles this on macOS and Windows, where WKWebView
/// and WebView2 do respect it) needs this native backstop here. Editable fields
/// keep their menu on every platform, so copy/paste still works.
#[cfg(any(
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "netbsd",
    target_os = "openbsd"
))]
fn disable_native_webview_context_menus(window: &tauri::WebviewWindow) {
    use webkit2gtk::{ContextMenuExt, HitTestResultExt, WebViewExt};

    let _ = window.with_webview(|webview| {
        let wv = webview.inner();
        wv.connect_context_menu(|_, menu, _, hit_test| {
            // Allow native menu for editable fields (copy/paste), disable everywhere else.
            if hit_test.context_is_editable() {
                return false;
            }

            // Extra safety: clear any items that might have been appended by default handlers.
            menu.remove_all();
            true
        });
    });
}

/// Shared state that maps window labels → mail data JSON.
/// The new window calls `get_mail_window_data` to consume its entry.
#[derive(Default)]
struct MailWindowStore(Mutex<HashMap<String, String>>);

impl MailWindowStore {
    fn reserve(&self, label: &str, payload: String) -> bool {
        let mut payloads = self.0.lock().unwrap();
        if let std::collections::hash_map::Entry::Vacant(entry) = payloads.entry(label.to_owned()) {
            entry.insert(payload);
            true
        } else {
            false
        }
    }

    fn contains(&self, label: &str) -> bool {
        self.0.lock().unwrap().contains_key(label)
    }
}

/// Shared state that maps window labels → compose data JSON.
#[derive(Default)]
struct ComposeWindowStore(Mutex<HashMap<String, String>>);

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum LinkClickBehavior {
    #[default]
    Ask,
    Open,
    Copy,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Preferences {
    #[serde(default)]
    link_click_behavior: LinkClickBehavior,
    #[serde(default)]
    domain_behaviors: HashMap<String, LinkClickBehavior>,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            link_click_behavior: LinkClickBehavior::Ask,
            domain_behaviors: HashMap::new(),
        }
    }
}

struct ContextMenuStore {
    registered_path: PathBuf,
}

impl ContextMenuStore {
    fn new(path: PathBuf) -> Self {
        Self {
            registered_path: path,
        }
    }

    fn is_registered(&self) -> bool {
        self.registered_path.exists()
    }

    fn mark_registered(&self) -> Result<(), String> {
        if let Some(parent) = self.registered_path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::write(&self.registered_path, "1").map_err(|e| e.to_string())?;
        Ok(())
    }
}

struct PreferencesStore {
    path: PathBuf,
    prefs: Mutex<Preferences>,
}

impl PreferencesStore {
    fn load(path: PathBuf) -> Self {
        let prefs = match fs::read_to_string(&path) {
            Ok(raw) => serde_json::from_str::<Preferences>(&raw).unwrap_or_default(),
            Err(_) => Preferences::default(),
        };
        Self {
            path,
            prefs: Mutex::new(prefs),
        }
    }

    fn set_behavior(&self, behavior: LinkClickBehavior) -> Result<(), String> {
        self.update(|prefs| prefs.link_click_behavior = behavior)
    }

    fn get_behavior(&self) -> LinkClickBehavior {
        self.prefs.lock().unwrap().link_click_behavior
    }

    fn set_domain_behavior(
        &self,
        domain: String,
        behavior: LinkClickBehavior,
    ) -> Result<(), String> {
        self.update(|prefs| {
            prefs.domain_behaviors.insert(domain, behavior);
        })
    }

    fn get_domain_behavior(&self, domain: &str) -> Option<LinkClickBehavior> {
        self.prefs
            .lock()
            .unwrap()
            .domain_behaviors
            .get(domain)
            .copied()
    }

    fn remove_domain_behavior(&self, domain: &str) -> Result<(), String> {
        self.update(|prefs| {
            prefs.domain_behaviors.remove(domain);
        })
    }

    fn get_all_domain_behaviors(&self) -> HashMap<String, LinkClickBehavior> {
        self.prefs.lock().unwrap().domain_behaviors.clone()
    }

    fn update(&self, change: impl FnOnce(&mut Preferences)) -> Result<(), String> {
        let mut current = self.prefs.lock().unwrap();
        let mut updated = current.clone();
        change(&mut updated);
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let raw = serde_json::to_string_pretty(&updated).map_err(|e| e.to_string())?;
        write_json_file(&self.path, &raw)?;
        *current = updated;
        Ok(())
    }
}

/// Host names are case-insensitive and may carry a trailing root dot, so
/// `Example.COM.` and `example.com` share one remembered choice.
fn normalize_domain(domain: &str) -> Option<String> {
    let domain = domain.trim().trim_end_matches('.').to_ascii_lowercase();
    (!domain.is_empty() && !domain.chars().any(|c| c.is_whitespace() || c.is_control()))
        .then_some(domain)
}

fn parse_behavior(input: &str) -> Option<LinkClickBehavior> {
    match input.trim().to_lowercase().as_str() {
        "ask" => Some(LinkClickBehavior::Ask),
        "open" => Some(LinkClickBehavior::Open),
        "copy" => Some(LinkClickBehavior::Copy),
        _ => None,
    }
}

/// The URL to hand to the OS, or `None` when it may not be opened. Surrounding
/// whitespace (common in hand-written `href`s) is dropped here, so the string
/// that is opened is the one that was checked — `open " https://…"` would be
/// read as a file path by the OS launcher.
fn external_url(url: &str) -> Option<&str> {
    is_allowed_external_url(url).then(|| url.trim())
}

fn is_allowed_external_url(url: &str) -> bool {
    if url.chars().any(char::is_control) {
        return false;
    }
    tauri::Url::parse(url.trim()).is_ok_and(|url| match url.scheme() {
        "http" | "https" => {
            url.host().is_some() && url.username().is_empty() && url.password().is_none()
        }
        "mailto" | "tel" => true,
        _ => false,
    })
}

fn peek_url(input: &str) -> Option<tauri::Url> {
    // Reject ambiguous input before the URL parser can repair it.
    let (scheme, rest) = input.split_once("://")?;
    if !scheme.eq_ignore_ascii_case("https") && !scheme.eq_ignore_ascii_case("http") {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next()?;
    if authority.is_empty()
        || authority.contains('@')
        || input.contains('\\')
        || input.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return None;
    }
    let url = tauri::Url::parse(input).ok()?;
    // Reuse the mail image policy for schemes, credentials and canonical IP
    // literals, including non-decimal IPv4 and IPv4-mapped IPv6.
    if !rust_backend::safe_fetch::is_public_image_url(&url) {
        return None;
    }
    if let Some(domain) = url.domain() {
        let host = domain.strip_suffix('.').unwrap_or(domain);
        if !host.contains('.')
            || host.split('.').any(|label| {
                label.is_empty()
                    || label.len() > 63
                    || label.starts_with('-')
                    || label.ends_with('-')
                    || !label
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            })
            || [".localhost", ".local", ".internal", ".lan", ".home.arpa"]
                .iter()
                .any(|suffix| host.ends_with(suffix))
            || host == "home.arpa"
        {
            return None;
        }
    }
    Some(url)
}

fn public_peek_addresses(url: &tauri::Url, ips: impl Iterator<Item = std::net::IpAddr>) -> bool {
    let mut candidate = url.clone();
    let mut ips = ips.peekable();
    ips.peek().is_some()
        && ips.all(|ip| {
            candidate.set_ip_host(ip).is_ok()
                && rust_backend::safe_fetch::is_public_image_url(&candidate)
        })
}

fn allow_peek_navigation(initial: &tauri::Url, next: &tauri::Url) -> bool {
    // Only the initial host has passed DNS preflight. Permit its normal
    // HTTP-to-HTTPS upgrade, but never follow a redirect to another host.
    rust_backend::safe_fetch::is_public_image_url(next)
        && (next.origin() == initial.origin()
            || (initial.scheme() == "http"
                && next.scheme() == "https"
                && initial.host() == next.host()
                && initial.port().is_none()
                && next.port().is_none()))
}

fn unique_peek_identity() -> (String, [u8; 16]) {
    static SEQ: AtomicU64 = AtomicU64::new(1);
    let id = SEQ.fetch_add(1, Ordering::Relaxed);
    (format!("peek-{id}"), u128::from(id).to_be_bytes())
}

/// Files the OS handed us on the command line, kept until the frontend is up.
///
/// A cold start races the UI: the OS launches us *because* the user opened a
/// message file or picked "Send with guvercin", so the paths arrive before any
/// webview exists to receive an event. They are parked here and drained by the
/// frontend through `take_launch_files` / `attach_files_to_compose`; while the
/// app is already running the same paths arrive as events instead.
#[derive(Default)]
struct LaunchQueue {
    files: Mutex<Vec<String>>,
    attachments: Mutex<Vec<String>>,
    message_paths: Mutex<HashMap<String, PathBuf>>,
}

impl LaunchQueue {
    fn authorize_messages(&self, files: Vec<String>) -> Vec<String> {
        let mut approved = self
            .message_paths
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        files
            .into_iter()
            .filter(|path| {
                let path = path.as_str();
                let Ok(resolved) = message_file_path(Path::new(path)) else {
                    return false;
                };
                approved.insert(path.to_owned(), resolved);
                true
            })
            .collect()
    }

    fn take_message_path(&self, path: &str) -> Result<PathBuf, String> {
        self.message_paths
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(path)
            .ok_or_else(|| "Open the message file from the file manager first.".to_string())
    }

    fn push(&self, files: Vec<String>, attachments: Vec<String>) {
        if !files.is_empty() {
            self.files.lock().unwrap().extend(files);
        }
        if !attachments.is_empty() {
            self.attachments.lock().unwrap().extend(attachments);
        }
    }
}

fn is_message_file(path: &str) -> bool {
    Path::new(path)
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("eml") || ext.eq_ignore_ascii_case("msg"))
}

/// Convert local file URLs, preserving ordinary native paths.
fn launch_path(arg: &str) -> Option<String> {
    if arg.trim().is_empty() {
        return None;
    }
    if matches!(arg.as_bytes(), [drive, b':', b'/' | b'\\', ..] if drive.is_ascii_alphabetic()) {
        return Some(arg.to_owned());
    }
    match tauri::Url::parse(arg) {
        Ok(url) => {
            if url.scheme() != "file"
                || url.host_str().is_some_and(|host| host != "localhost")
                || url.query().is_some()
                || url.fragment().is_some()
            {
                return None;
            }
            url.to_file_path().ok()?.into_os_string().into_string().ok()
        }
        Err(_) => Some(arg.to_owned()),
    }
}

fn resolve_launch_paths(paths: Vec<String>, cwd: Option<&Path>) -> Vec<String> {
    paths
        .into_iter()
        .map(|path| match cwd {
            Some(dir) if Path::new(&path).is_relative() => {
                dir.join(&path).to_string_lossy().into_owned()
            }
            _ => path,
        })
        .collect()
}

/// Splits a process argument list into `(message files, attachment paths)`.
///
/// Windows and Linux hand both kinds of request over as arguments — Explorer
/// and the file managers run `guvercin --file-attachment <path>`, and opening a
/// `.eml` runs `guvercin <path>`. (macOS delivers both as `file://` deep links
/// instead, which the deep-link plugin surfaces on its own.) URLs are left
/// alone here; they belong to the deep-link plugin on every platform.
///
/// Every path after `--file-attachment` is an attachment, because a file
/// manager expands a multi-file selection into one argument each — and nothing
/// else on the command line can follow that flag.
fn parse_launch_args<I>(args: I) -> (Vec<String>, Vec<String>)
where
    I: IntoIterator<Item = String>,
{
    let mut files = vec![];
    let mut attachments = vec![];
    let mut collecting_attachments = false;

    for arg in args.into_iter().skip(1) {
        if collecting_attachments {
            attachments.extend(launch_path(&arg));
            continue;
        }
        if arg == "--file-attachment" {
            collecting_attachments = true;
            continue;
        }
        if let Some(path) = arg.strip_prefix("--file-attachment=") {
            collecting_attachments = true;
            attachments.extend(launch_path(path));
            continue;
        }
        if arg.starts_with('-') {
            continue;
        }
        // A file manager launching us through the desktop entry's `%U` sends paths
        // as `file://` URLs; everything downstream works on plain paths.
        files.extend(launch_path(&arg).filter(|path| is_message_file(path)));
    }

    (files, attachments)
}

/// Handles a launch (or a second launch forwarded by the single-instance
/// plugin) that carries file arguments. `running` decides whether the paths go
/// out as events or wait in the queue for the frontend to ask for them.
fn handle_launch_args(
    handle: &tauri::AppHandle,
    args: Vec<String>,
    launch_dir: Option<&Path>,
    running: bool,
) {
    let (files, attachments) = parse_launch_args(args);
    let files = handle
        .state::<LaunchQueue>()
        .authorize_messages(resolve_launch_paths(files, launch_dir));
    let attachments = resolve_launch_paths(attachments, launch_dir);
    if files.is_empty() && attachments.is_empty() {
        return;
    }
    log::info!(
        "launch: {} message file(s), {} attachment(s) from the command line",
        files.len(),
        attachments.len()
    );

    if !running {
        handle.state::<LaunchQueue>().push(files, attachments);
        return;
    }

    if !files.is_empty() {
        let _ = handle.emit(EVENT_OPEN_FILE, files);
    }
    if !attachments.is_empty() {
        let handle = handle.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(e) = open_attachment_compose(handle, attachments, false).await {
                log::warn!("compose: could not attach the files from the file manager: {e}");
            }
        });
    }
}

/// Drains the message files the app was launched with.
#[tauri::command]
fn take_launch_files(window: tauri::WebviewWindow, queue: State<'_, LaunchQueue>) -> Vec<String> {
    if window.label() == MAIN_WINDOW_LABEL {
        std::mem::take(&mut *queue.files.lock().unwrap())
    } else {
        Vec::new()
    }
}

/// Map the frontend's existing labels into the native capability namespace.
fn detached_window_label(label: &str, prefix: &str, legacy: &str) -> Result<String, String> {
    let suffix = label
        .strip_prefix(prefix)
        .or_else(|| label.strip_prefix(legacy))
        .filter(|suffix| {
            !suffix.is_empty()
                && suffix
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        })
        .ok_or("Invalid detached window label.")?;
    Ok(format!("{prefix}{suffix}"))
}

fn mail_window_label(label: &str) -> Result<String, String> {
    if label.trim().is_empty() {
        Ok(format!("{MAIL_WINDOW_PREFIX}default"))
    } else if label.starts_with("import-mail-") {
        detached_window_label(label, "detached-mail-import-", "import-mail-")
    } else {
        detached_window_label(label, MAIL_WINDOW_PREFIX, "mail-")
    }
}

#[tauri::command]
async fn open_mail_window(
    caller: tauri::WebviewWindow,
    label: String,
    mail_data_json: String,
) -> Result<(), String> {
    if caller.label() != MAIN_WINDOW_LABEL {
        return Err("Only the main window can open detached mail.".into());
    }
    let label = mail_window_label(&label)?;
    let handle = caller.app_handle();

    if let Some(window) = handle.get_webview_window(&label) {
        if !handle.state::<MailWindowStore>().contains(&label) {
            return Err("The window label is already in use.".into());
        }
        log::info!("win[{label}]: mail window already open, showing and focusing it");
        window.show().map_err(|e| e.to_string())?;
        let _ = window.set_focus();
        return Ok(());
    }

    log::info!("win[{label}]: opening detached mail window");

    // Store the payload in shared app state so the new window can retrieve it
    // via `get_mail_window_data`. We cannot use localStorage (isolated per webview)
    // or URL query parameters (PathBuf strips them on App protocol).
    let store = handle.state::<MailWindowStore>();
    if !store.reserve(&label, mail_data_json) {
        return Err("The mail window is already opening.".into());
    }

    let init_script = format!(
        "window.__GUV_DETACHED__ = {{ kind: 'mail', label: {} }};",
        serde_json::to_string(&label).unwrap_or_else(|_| "\"\"".to_string())
    );

    WebviewWindowBuilder::new(handle, &label, WebviewUrl::App(PathBuf::from("index.html")))
        .title("guvercin - Mail")
        .devtools(false)
        .initialization_script(init_script)
        .visible(true)
        // Use a sensible default size for detached mail windows and a comfortable
        // minimum so users don't resize to an unusably small viewport.
        .inner_size(1200.0, 800.0)
        .min_inner_size(900.0, 640.0)
        .build()
        .map_err(|e| e.to_string())
        .map(|window| {
            let app = handle.clone();
            let closed_label = label.clone();
            window.on_window_event(move |event| {
                if matches!(event, WindowEvent::Destroyed) {
                    app.state::<MailWindowStore>()
                        .0
                        .lock()
                        .unwrap()
                        .remove(&closed_label);
                }
            });
            #[cfg(any(
                target_os = "linux",
                target_os = "dragonfly",
                target_os = "freebsd",
                target_os = "netbsd",
                target_os = "openbsd"
            ))]
            disable_native_webview_context_menus(&window);
            #[cfg(not(any(
                target_os = "linux",
                target_os = "dragonfly",
                target_os = "freebsd",
                target_os = "netbsd",
                target_os = "openbsd"
            )))]
            let _ = window;
        })
        .inspect_err(|_| {
            store.0.lock().unwrap().remove(&label);
        })?;

    Ok(())
}

fn detached_payload(
    window_label: &str,
    requested_label: &str,
    payloads: &Mutex<HashMap<String, String>>,
) -> Option<String> {
    if window_label != requested_label {
        return None;
    }
    payloads
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(window_label)
        .cloned()
}

/// Called by the new window on startup to fetch its mail data.
#[tauri::command]
fn get_mail_window_data(
    window: tauri::WebviewWindow,
    label: String,
    store: State<'_, MailWindowStore>,
) -> Option<String> {
    detached_payload(window.label(), &label, &store.0)
}

#[tauri::command]
fn close_mail_window(window: tauri::WebviewWindow, label: String) -> Result<(), String> {
    close_detached_window(window, &label)
}

/// Top-level system directories (`/etc`, `/dev`, …). They are only refused at
/// the root (or under macOS' `/private`): a folder the user named `dev` or
/// `etc` inside their home is an ordinary place to save or attach files.
const ROOT_SYSTEM_DIRS: [&str; 4] = ["etc", "proc", "sys", "dev"];

fn validate_user_file_path(path: &Path) -> Result<(), String> {
    let mut depth = 0usize;
    let mut under_private = false;
    if !path.is_absolute()
        || path.components().any(|component| match component {
            Component::ParentDir | Component::CurDir => true,
            #[cfg(windows)]
            Component::Prefix(prefix) => !matches!(
                prefix.kind(),
                std::path::Prefix::Disk(_)
                    | std::path::Prefix::VerbatimDisk(_)
                    | std::path::Prefix::UNC(..)
                    | std::path::Prefix::VerbatimUNC(..)
            ),
            Component::Normal(name) => {
                let name = name.to_string_lossy();
                let name = name.trim_end_matches([' ', '.']).to_ascii_lowercase();
                depth += 1;
                let at_system_root = depth == 1 || (depth == 2 && under_private);
                if depth == 1 {
                    under_private = name == "private";
                }
                name.starts_with('.')
                    || name.contains(':')
                    || name.chars().any(char::is_control)
                    || name.is_empty()
                    || matches!(
                        name.as_str(),
                        "launchagents" | "launchdaemons" | "keychains" | "appdata" | "system32"
                    )
                    || (at_system_root && ROOT_SYSTEM_DIRS.contains(&name.as_str()))
            }
            _ => false,
        })
    {
        return Err("This file location is restricted".into());
    }
    Ok(())
}

#[tauri::command]
async fn attach_files_to_compose(window: tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != MAIN_WINDOW_LABEL {
        return Err("This action is only available in the main window.".into());
    }
    let handle = window.app_handle().clone();
    let paths = std::mem::take(
        &mut *handle
            .state::<LaunchQueue>()
            .attachments
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner),
    );
    if paths.is_empty() {
        return Ok(());
    }
    open_attachment_compose(handle, paths, false).await
}

fn handle_attachment_urls(handle: &tauri::AppHandle, urls: Vec<tauri::Url>) {
    let paths: Vec<String> = urls
        .iter()
        .filter(|url| url.scheme() == "guvercin" && url.host_str() == Some("attach-file"))
        .flat_map(|url| url.query_pairs())
        .filter(|(key, _)| key == "path")
        .map(|(_, path)| path.into_owned())
        .collect();
    if !paths.is_empty() {
        let handle = handle.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(error) = open_attachment_compose(handle, paths, true).await {
                log::warn!("Could not attach files from the link: {error}");
            }
        });
    }
}

async fn open_attachment_compose(
    handle: tauri::AppHandle,
    file_paths: Vec<String>,
    confirm: bool,
) -> Result<(), String> {
    use base64::Engine as _;

    let mut errors = Vec::new();

    let paths: Vec<_> = file_paths
        .into_iter()
        .map(PathBuf::from)
        .filter(|path| match validate_user_file_path(path) {
            Ok(()) => true,
            Err(error) => {
                errors.push(error);
                false
            }
        })
        .collect();

    // A protocol URL can originate in a browser or be emitted via IPC.
    if confirm && !paths.is_empty() {
        let selection = paths
            .iter()
            .map(|path| format!("{path:?}"))
            .collect::<Vec<_>>()
            .join("\n");
        let dialog = handle
            .dialog()
            .message(format!(
                "Attach these files to a new message?\n\n{selection}"
            ))
            .title("Attach files")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancel);
        if !tauri::async_runtime::spawn_blocking(move || dialog.blocking_show())
            .await
            .map_err(|error| error.to_string())?
        {
            return Ok(());
        }
    }

    let (attachments, errors) = tauri::async_runtime::spawn_blocking(move || {
        let mut remaining = MAX_MESSAGE_FILE_BYTES;
        let mut attachments = Vec::new();
        for path in paths {
            // Resolve only after approval. Even inspecting a path can access
            // a network share on Windows or trigger a filesystem automount.
            let result = path.canonicalize().map_err(|error| error.to_string()).and_then(|resolved| {
                validate_user_file_path(&resolved)?;
                read_regular_file(&resolved, remaining, "Attachments must total 50 MB or less.")
            });
            match result {
                Ok(bytes) => {
                    remaining -= bytes.len() as u64;
                    attachments.push(serde_json::json!({
                        "name": path.file_name().and_then(|name| name.to_str()).unwrap_or("attachment"),
                        "data_base64": base64::engine::general_purpose::STANDARD.encode(&bytes),
                        "mimeType": ""
                    }));
                }
                Err(error) => errors.push(error),
            }
        }
        (attachments, errors)
    })
    .await
    .map_err(|error| error.to_string())?;

    if attachments.is_empty() {
        return Err(if errors.is_empty() {
            "No file to attach".to_string()
        } else {
            errors.join("; ")
        });
    }
    if !errors.is_empty() {
        log::warn!(
            "compose: {} selected file(s) could not be attached",
            errors.len()
        );
    }

    let compose_data = serde_json::json!({ "attachments": attachments });

    // Every file-manager attach gets its own window: reusing a fixed label would
    // focus an already open compose window and silently drop these files.
    build_compose_window(
        &handle,
        unique_compose_label("detached-compose-attach"),
        None,
        compose_data.to_string(),
    )?;

    // The "Send with guvercin" flow is initiated from the file manager, not the
    // app, so the user wants just the compose window — hide the main window (only
    // the window, not the whole app, so the compose window keeps focus on macOS).
    if let Some(main) = handle.get_webview_window(MAIN_WINDOW_LABEL) {
        log::info!(
            "win[{MAIN_WINDOW_LABEL}]: hiding main window behind the attachment compose window"
        );
        let _ = main.hide();
    }

    Ok(())
}

static COMPOSE_WINDOW_SEQ: AtomicU64 = AtomicU64::new(0);

/// A window label no other compose window has used in this process.
fn unique_compose_label(base: &str) -> String {
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = COMPOSE_WINDOW_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{base}-{millis}-{seq}")
}

impl ComposeWindowStore {
    fn reserve(
        &self,
        mut label: String,
        payload: String,
        window_exists: impl Fn(&str) -> bool,
    ) -> String {
        loop {
            if !window_exists(&label) {
                let mut payloads = self
                    .0
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if let std::collections::hash_map::Entry::Vacant(entry) =
                    payloads.entry(label.clone())
                {
                    entry.insert(payload);
                    return label;
                }
            }
            label = unique_compose_label(&label);
        }
    }

    fn remove(&self, label: &str) {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(label);
    }
}

/// Opens a detached compose window and returns the label it was opened under.
///
/// Each call opens a new window with its own payload. When the requested label
/// is already taken (a stale counter after a reload, a repeated request), a
/// fresh label is used instead of focusing the existing window — focusing it
/// would drop the new draft payload while the caller believes it was opened.
/// Callers wait for the window's payload-receipt event on the returned label
/// before discarding their own copy of the draft.
#[tauri::command]
async fn open_compose_window(
    caller: tauri::WebviewWindow,
    label: String,
    compose_data_json: String,
) -> Result<String, String> {
    let handle = caller.app_handle();
    let caller_label = caller.label();
    if caller_label != MAIN_WINDOW_LABEL
        && !(caller_label.starts_with(MAIL_WINDOW_PREFIX)
            && handle.state::<MailWindowStore>().contains(caller_label))
    {
        return Err("Only the main window or a detached reader can open compose.".into());
    }
    let native_label = if label.trim().is_empty() {
        unique_compose_label("detached-compose-default")
    } else {
        detached_window_label(&label, COMPOSE_WINDOW_PREFIX, "compose-")?
    };
    let legacy_storage_label = label.starts_with("compose-").then_some(label.as_str());
    build_compose_window(
        handle,
        native_label,
        legacy_storage_label,
        compose_data_json,
    )
}

fn build_compose_window(
    handle: &tauri::AppHandle,
    label: String,
    legacy_storage_label: Option<&str>,
    compose_data_json: String,
) -> Result<String, String> {
    let store = handle.state::<ComposeWindowStore>();
    let requested_label = label.clone();
    let label = store.reserve(label, compose_data_json, |label| {
        handle.get_webview_window(label).is_some()
    });
    log::info!("win[{label}]: opening compose window");

    let mut init_script = format!(
        "window.__GUV_DETACHED__ = {{ kind: 'compose', label: {} }};",
        serde_json::to_string(&label).unwrap_or_else(|_| "\"\"".to_string())
    );
    // The opener's storage fallback uses its original label until it receives
    // our ACK. Alias that read for the allocated label without copying a draft
    // into a second persistent storage key. A collision uses only its own IPC payload.
    if label == requested_label {
        if let Some(legacy) = legacy_storage_label {
            let key = serde_json::json!(format!("compose_data_{label}"));
            let legacy_key = serde_json::json!(format!("compose_data_{legacy}"));
            init_script.push_str(&format!(
                r#"
                (() => {{
                    const read = Storage.prototype.getItem;
                    Storage.prototype.getItem = function (key) {{
                        const value = read.call(this, key);
                        if (value === null && key === {key} && this === window.localStorage) {{
                            return read.call(this, {legacy_key});
                        }}
                        return value;
                    }};
                }})();
                "#
            ));
        }
    }

    WebviewWindowBuilder::new(handle, &label, WebviewUrl::App(PathBuf::from("index.html")))
        .title("guvercin - Compose")
        .devtools(false)
        .disable_drag_drop_handler()
        .initialization_script(init_script)
        .visible(true)
        .inner_size(800.0, 650.0)
        .build()
        .map_err(|e| e.to_string())
        .map(|window| {
            let app = handle.clone();
            let closed_label = label.clone();
            window.on_window_event(move |event| {
                if matches!(event, WindowEvent::Destroyed) {
                    app.state::<ComposeWindowStore>().remove(&closed_label);
                }
            });
            #[cfg(any(
                target_os = "linux",
                target_os = "dragonfly",
                target_os = "freebsd",
                target_os = "netbsd",
                target_os = "openbsd"
            ))]
            disable_native_webview_context_menus(&window);
            #[cfg(not(any(
                target_os = "linux",
                target_os = "dragonfly",
                target_os = "freebsd",
                target_os = "netbsd",
                target_os = "openbsd"
            )))]
            let _ = window;
        })
        .inspect_err(|_| store.remove(&label))?;

    Ok(label)
}

#[tauri::command]
fn get_compose_window_data(
    window: tauri::WebviewWindow,
    label: String,
    store: State<'_, ComposeWindowStore>,
) -> Option<String> {
    detached_payload(window.label(), &label, &store.0)
}

#[tauri::command]
fn close_compose_window(window: tauri::WebviewWindow, label: String) -> Result<(), String> {
    close_detached_window(window, &label)
}

fn close_detached_window(
    window: tauri::WebviewWindow,
    requested_label: &str,
) -> Result<(), String> {
    if window.label() != requested_label {
        return Err("Only the owning window can close a detached window.".into());
    }
    window.close().map_err(|error| error.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum ExportSaveResult {
    Saved,
    Cancelled,
}

#[tauri::command]
async fn save_export_file(
    window: tauri::WebviewWindow,
    suggested_name: String,
    bytes: Vec<u8>,
) -> Result<ExportSaveResult, String> {
    let mut name = Path::new(&suggested_name).components();
    if !matches!(name.next(), Some(Component::Normal(_)))
        || name.next().is_some()
        || suggested_name.contains(['/', '\\', ':'])
        || suggested_name.chars().any(char::is_control)
        || suggested_name.starts_with('.')
    {
        return Err("Invalid export filename".into());
    }

    tauri::async_runtime::spawn_blocking(move || {
        let Some(selected) = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("Save File")
            .set_file_name(suggested_name)
            .blocking_save_file()
        else {
            return Ok(ExportSaveResult::Cancelled);
        };
        let path = selected.into_path().map_err(|error| error.to_string())?;
        validate_user_file_path(&path)?;
        let parent = path
            .parent()
            .ok_or("Invalid export path")?
            .canonicalize()
            .map_err(|error| error.to_string())?;
        validate_user_file_path(&parent)?;
        let target = parent.join(path.file_name().ok_or("Missing export filename")?);
        match fs::symlink_metadata(&target) {
            Ok(metadata) if !metadata.is_file() => {
                return Err("Only regular files can be replaced".into())
            }
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                return Err(error.to_string())
            }
            _ => {}
        }
        // Replace the selected directory entry without following a target symlink
        // or writing through an existing hard link.
        let mut export =
            tempfile::NamedTempFile::new_in(&parent).map_err(|error| error.to_string())?;
        export
            .write_all(&bytes)
            .map_err(|error| error.to_string())?;
        export
            .as_file()
            .sync_all()
            .map_err(|error| error.to_string())?;
        export.persist(&target).map_err(|error| error.to_string())?;
        Ok(ExportSaveResult::Saved)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
fn get_link_click_behavior(store: State<'_, PreferencesStore>) -> String {
    match store.get_behavior() {
        LinkClickBehavior::Ask => "ask".to_string(),
        LinkClickBehavior::Open => "open".to_string(),
        LinkClickBehavior::Copy => "copy".to_string(),
    }
}

#[tauri::command]
fn set_link_click_behavior(
    behavior: String,
    store: State<'_, PreferencesStore>,
) -> Result<(), String> {
    let parsed = parse_behavior(&behavior).ok_or_else(|| "Invalid behavior".to_string())?;
    store.set_behavior(parsed)
}

#[tauri::command]
fn get_domain_link_behavior(domain: String, store: State<'_, PreferencesStore>) -> Option<String> {
    store
        .get_domain_behavior(&normalize_domain(&domain)?)
        .map(|b| match b {
            LinkClickBehavior::Ask => "ask".to_string(),
            LinkClickBehavior::Open => "open".to_string(),
            LinkClickBehavior::Copy => "copy".to_string(),
        })
}

#[tauri::command]
fn set_domain_link_behavior(
    domain: String,
    behavior: String,
    store: State<'_, PreferencesStore>,
) -> Result<(), String> {
    let parsed = parse_behavior(&behavior).ok_or_else(|| "Invalid behavior".to_string())?;
    let domain = normalize_domain(&domain).ok_or_else(|| "Invalid domain".to_string())?;
    store.set_domain_behavior(domain, parsed)
}

#[tauri::command]
fn remove_domain_link_behavior(
    domain: String,
    store: State<'_, PreferencesStore>,
) -> Result<(), String> {
    match normalize_domain(&domain) {
        Some(domain) => store.remove_domain_behavior(&domain),
        None => Ok(()),
    }
}

#[tauri::command]
fn get_all_domain_link_behaviors(store: State<'_, PreferencesStore>) -> HashMap<String, String> {
    store
        .get_all_domain_behaviors()
        .into_iter()
        .map(|(k, v)| {
            let v_str = match v {
                LinkClickBehavior::Ask => "ask".to_string(),
                LinkClickBehavior::Open => "open".to_string(),
                LinkClickBehavior::Copy => "copy".to_string(),
            };
            (k, v_str)
        })
        .collect()
}

/// Reads a `.eml`/`.msg` file the OS opened us with (via file association) and
/// returns its contents base64-encoded. Accepts either a plain filesystem path
/// or a `file://` URL (macOS delivers file associations as `file://` deep links).
/// Only message file extensions are allowed so this can't be used to read
/// arbitrary files off disk.
#[tauri::command]
async fn read_eml_file(window: tauri::WebviewWindow, path: String) -> Result<String, String> {
    if window.label() != MAIN_WINDOW_LABEL {
        return Err("This action is only available in the main window.".into());
    }
    let approved = window.state::<LaunchQueue>().take_message_path(&path)?;
    tokio::task::spawn_blocking(move || read_message_file(&approved))
        .await
        .map_err(|e| format!("Could not read the message file: {e}"))?
}

const MAX_MESSAGE_FILE_BYTES: u64 = 50_000_000;
const MESSAGE_FILE_TOO_LARGE: &str = "Message files must be 50 MB or smaller.";

// Validate the resolved path too, so a message extension on a symlink is
// insufficient to authorize access to its target.
fn message_file_path(path: &Path) -> Result<PathBuf, String> {
    validate_user_file_path(path)?;
    let resolved = path.canonicalize().map_err(|error| error.to_string())?;
    validate_user_file_path(&resolved)?;
    if !is_message_file(&path.to_string_lossy()) || !is_message_file(&resolved.to_string_lossy()) {
        return Err("Only .eml or .msg files can be opened".into());
    }
    if !resolved.is_file() {
        return Err("Only regular message files can be opened.".into());
    }
    Ok(resolved)
}

fn read_message_file(path: &Path) -> Result<String, String> {
    use base64::Engine as _;

    if message_file_path(path)? != path {
        return Err("The selected message path changed.".into());
    }
    let bytes = read_regular_file(path, MAX_MESSAGE_FILE_BYTES, MESSAGE_FILE_TOO_LARGE)?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

fn open_regular_file(path: &Path) -> Result<(fs::File, fs::Metadata), String> {
    if !fs::symlink_metadata(path)
        .map_err(|error| error.to_string())?
        .is_file()
    {
        return Err("Only regular files can be opened.".into());
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path).map_err(|error| error.to_string())?;
    let metadata = file.metadata().map_err(|error| error.to_string())?;
    if !metadata.is_file() {
        return Err("Only regular files can be opened.".into());
    }
    Ok((file, metadata))
}

fn read_regular_file(path: &Path, max: u64, size_error: &str) -> Result<Vec<u8>, String> {
    let (file, metadata) = open_regular_file(path)?;
    if metadata.len() > max {
        return Err(size_error.into());
    }
    let mut bytes = Vec::new();
    file.take(max + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    if bytes.len() as u64 > max {
        return Err(size_error.into());
    }
    Ok(bytes)
}

/// Event emitted when the embedded backend fails to start or exits unexpectedly.
const EVENT_BACKEND_EXITED: &str = "backend://exited";

impl BackendPort {
    fn set_ready(&self, port: u16, token: String) {
        *self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) =
            BackendConnection::Ready(port, token);
    }

    fn set_failed(&self, reason: String) {
        *self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = BackendConnection::Failed(reason);
    }

    fn connection_result(&self) -> Result<Option<(u16, String)>, String> {
        match &*self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
        {
            BackendConnection::Starting => Ok(None),
            BackendConnection::Ready(port, token) => Ok(Some((*port, token.clone()))),
            BackendConnection::Failed(error) => Err(error.clone()),
        }
    }
}

async fn track_backend_liveness<F>(
    state: &BackendPort,
    port: u16,
    token: String,
    rx: &mut tokio::sync::watch::Receiver<rust_backend::BackendLiveness>,
    on_exit: F,
) -> String
where
    F: FnOnce(&str),
{
    if !matches!(*rx.borrow(), rust_backend::BackendLiveness::Exited { .. }) {
        state.set_ready(port, token);
    }
    let reason = rust_backend::wait_for_backend_exit(rx).await;
    state.set_failed(reason.clone());
    on_exit(&reason);
    reason
}

#[cfg(test)]
mod backend_liveness_tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn compose_reservations_keep_separate_payloads_and_survive_poisoning() {
        let store = ComposeWindowStore::default();
        let _ = std::panic::catch_unwind(|| {
            let _guard = store.0.lock().unwrap();
            panic!("simulate an interrupted compose command");
        });
        let first = store.reserve("detached-compose-1".into(), "draft one".into(), |_| false);
        let second = store.reserve("detached-compose-1".into(), "draft two".into(), |_| false);
        assert_eq!(first, "detached-compose-1");
        assert_ne!(first, second);
        {
            let payloads = store.0.lock().unwrap_err().into_inner();
            assert_eq!(payloads[&first], "draft one");
            assert_eq!(payloads[&second], "draft two");
        }
        store.remove(&first);
        assert_eq!(
            store.reserve(first.clone(), "draft three".into(), |_| false),
            first
        );
    }

    #[test]
    fn failed_backend_can_clear_a_poisoned_connection_and_recover() {
        let state = BackendPort::default();
        state.set_ready(45123, "stale".into());
        let _ = std::panic::catch_unwind(|| {
            let _guard = state.0.lock().unwrap();
            panic!("simulate an interrupted backend command");
        });
        state.set_failed("backend exited".into());
        assert_eq!(state.connection_result(), Err("backend exited".into()));
        state.set_ready(45124, "fresh".into());
        assert_eq!(state.connection_result(), Ok(Some((45124, "fresh".into()))));
    }

    #[tokio::test]
    async fn backend_port_transitions_from_ready_to_failed_and_clears_stale_connection() {
        let state = Arc::new(BackendPort::default());
        assert_eq!(state.connection_result(), Ok(None));

        let (tx, mut rx) =
            tokio::sync::watch::channel(rust_backend::BackendLiveness::Running { port: 45123 });

        let state_for_task = Arc::clone(&state);
        let emitted = Arc::new(Mutex::new(None::<String>));
        let emitted_for_task = Arc::clone(&emitted);

        let monitor = tokio::spawn(async move {
            track_backend_liveness(
                &state_for_task,
                45123,
                "ephemeral-token".to_string(),
                &mut rx,
                |reason| {
                    *emitted_for_task.lock().unwrap() = Some(reason.to_string());
                },
            )
            .await
        });

        // Wait briefly for the monitor to mark Ready.
        tokio::task::yield_now().await;
        assert_eq!(
            state.connection_result(),
            Ok(Some((45123, "ephemeral-token".to_string())))
        );

        let _ = tx.send(rust_backend::BackendLiveness::Exited {
            reason: "Axum server task panicked: boom".to_string(),
        });

        let exit_reason = monitor.await.unwrap();
        assert_eq!(exit_reason, "Axum server task panicked: boom");
        assert_eq!(
            state.connection_result(),
            Err("Axum server task panicked: boom".to_string())
        );
        assert_eq!(
            emitted.lock().unwrap().as_deref(),
            Some("Axum server task panicked: boom")
        );
    }

    #[tokio::test]
    async fn backend_port_skips_ready_when_backend_already_exited() {
        let state = BackendPort::default();
        let (_tx, mut rx) = tokio::sync::watch::channel(rust_backend::BackendLiveness::Exited {
            reason: "early server crash".to_string(),
        });
        let mut notified = None;

        let reason =
            track_backend_liveness(&state, 45124, "stale-token".to_string(), &mut rx, |err| {
                notified = Some(err.to_string());
            })
            .await;

        assert_eq!(reason, "early server crash");
        assert_eq!(
            state.connection_result(),
            Err("early server crash".to_string())
        );
        assert_eq!(notified.as_deref(), Some("early server crash"));
    }
}

#[tauri::command]
fn get_backend_connection(state: State<'_, BackendPort>) -> Result<Option<(u16, String)>, String> {
    state.connection_result()
}

#[tauri::command]
fn open_startup_logs(window: tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != MAIN_WINDOW_LABEL {
        return Err("This action is only available in the main window.".to_string());
    }
    let path = window.path().app_log_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&path).map_err(|e| e.to_string())?;
    open::that_detached(path).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn restart_after_startup_failure(window: tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != MAIN_WINDOW_LABEL
        || matches!(
            window.state::<BackendPort>().connection_result(),
            Ok(Some(_))
        )
    {
        return Err("The backend is already running or this is not the main window.".to_string());
    }
    window.app_handle().request_restart();
    Ok(())
}

#[tauri::command]
async fn open_ephemeral_peek_window(
    caller: tauri::WebviewWindow,
    url: String,
) -> Result<(), String> {
    let handle = caller.app_handle();
    let label = caller.label();
    if label != MAIN_WINDOW_LABEL
        && !(label.starts_with(MAIL_WINDOW_PREFIX)
            && handle.state::<MailWindowStore>().contains(label))
    {
        return Err("Only the main window or a detached reader can open a preview.".into());
    }

    const BLOCKED: &str = "Cannot preview this address.";
    let target = peek_url(&url).ok_or(BLOCKED)?;
    if let Some(domain) = target.domain() {
        // Fail closed on empty, mixed or unavailable answers. The native
        // webview resolves independently, so this is not DNS pinning.
        let lookup = tokio::net::lookup_host((domain, 0));
        let addresses = tokio::time::timeout(std::time::Duration::from_secs(5), lookup)
            .await
            .map_err(|_| BLOCKED)?
            .map_err(|_| BLOCKED)?;
        if !public_peek_addresses(&target, addresses.map(|addr| addr.ip())) {
            return Err(BLOCKED.into());
        }
    }

    let (label, _profile) = unique_peek_identity();
    let builder = WebviewWindowBuilder::new(handle, label, WebviewUrl::External(target.clone()))
        .parent(&caller)
        .map_err(|_| "Cannot attach preview window.")?
        .title(format!("guvercin — {}", target.host_str().ok_or(BLOCKED)?))
        .inner_size(960.0, 720.0)
        .incognito(true)
        .disable_drag_drop_handler()
        .disable_javascript()
        .general_autofill_enabled(false)
        .devtools(false)
        .on_navigation(move |next| allow_peek_navigation(&target, next))
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .on_permission_request(|_, _| tauri::webview::PermissionResponse::Deny)
        .on_download(|_, _| false);

    // Older WebView2 runtimes ignore InPrivate controller options. Give
    // concurrent previews independent profiles on supported runtimes.
    #[cfg(windows)]
    let builder = {
        let version = tauri::webview_version().map_err(|_| BLOCKED)?;
        let major = version
            .split('.')
            .next()
            .and_then(|v| v.parse::<u32>().ok());
        if major.is_none_or(|v| v < 101) {
            return Err(BLOCKED.into());
        }
        builder.profile_identifier(_profile)
    };
    #[cfg(target_os = "macos")]
    let builder = builder.allow_link_preview(false);

    builder
        .build()
        .map(|_| ())
        .map_err(|_| "Cannot open private preview.".into())
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let Some(url) = external_url(&url) else {
        return Err("URL scheme not allowed".to_string());
    };
    // Detached: `xdg-open` on Linux keeps running for as long as the browser it
    // started, so waiting on the child would block this command.
    open::that_detached(url).map_err(|e| e.to_string())?;
    Ok(())
}

/// Makes guvercin the OS default handler for `mailto:` links and `.eml` files.
/// Implemented for all three desktop platforms — see `platform` for how each
/// one grants it, and what Windows makes the user confirm themselves.
#[tauri::command]
fn set_as_default_mail_client(
    app: tauri::AppHandle,
) -> Result<platform::DefaultMailOutcome, String> {
    platform::set_as_default_mail_client(&app)
}

#[tauri::command]
fn is_default_mail_client(app: tauri::AppHandle) -> bool {
    platform::is_default_mail_client(&app)
}

/// Installs the file manager's "Send with guvercin" entry (Finder Quick Action,
/// Explorer context menu, Nautilus/Dolphin/Nemo).
#[tauri::command]
fn register_file_context_menu(app: tauri::AppHandle) -> Result<(), String> {
    platform::register_context_menu(&app)
}

#[tauri::command]
fn unregister_file_context_menu(app: tauri::AppHandle) -> Result<(), String> {
    platform::unregister_context_menu(&app)
}

#[tauri::command]
fn is_file_context_menu_registered(app: tauri::AppHandle) -> bool {
    platform::is_context_menu_registered(&app)
}

/// Whether guvercin starts at login (Settings → General).
#[tauri::command]
fn get_launch_at_login(app: tauri::AppHandle) -> bool {
    platform::launch_at_login_enabled(&app)
}

#[tauri::command]
fn set_launch_at_login(window: tauri::WebviewWindow, enabled: bool) -> Result<(), String> {
    if window.label() != MAIN_WINDOW_LABEL {
        return Err("This action is only available in the main window.".into());
    }
    platform::set_launch_at_login(window.app_handle(), enabled)
}

#[tauri::command]
fn copy_to_clipboard(text: String) -> Result<(), String> {
    // X11 and Wayland have no clipboard server: the *application* owns the
    // selection and serves it to whoever pastes. arboard's `wait()` keeps that
    // ownership alive on a background thread until another app takes over —
    // without it the copied text vanishes the moment the Clipboard is dropped,
    // so copying silently did nothing on Linux while working on macOS/Windows.
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        use arboard::SetExtLinux;

        // `wait()` blocks for as long as we own the selection, so it runs on its
        // own thread; the channel only carries whether the clipboard could be
        // opened at all, which is the one failure the user needs to hear about.
        let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
        std::thread::spawn(move || {
            let mut clipboard = match arboard::Clipboard::new() {
                Ok(clipboard) => {
                    let _ = tx.send(Ok(()));
                    clipboard
                }
                Err(e) => {
                    let _ = tx.send(Err(e.to_string()));
                    return;
                }
            };
            if let Err(e) = clipboard.set().wait().text(text) {
                log::warn!("clipboard: stopped serving the copied text: {e}");
            }
        });

        match rx.recv_timeout(std::time::Duration::from_secs(2)) {
            Ok(result) => result,
            // A clipboard that is merely slow to open is not a failure to report.
            Err(_) => Ok(()),
        }
    }
    #[cfg(not(all(unix, not(target_os = "macos"))))]
    {
        let mut clipboard = arboard::Clipboard::new().map_err(|e| e.to_string())?;
        clipboard.set_text(text).map_err(|e| e.to_string())?;
        Ok(())
    }
}

/// Brings the main window back from the tray: unhides the app (macOS), then
/// unminimizes, shows and focuses the window.
fn show_main_window(app: &tauri::AppHandle) {
    log::info!("win[{MAIN_WINDOW_LABEL}]: restoring main window");
    // On macOS the window is hidden by hiding the whole application (see the
    // close-to-tray handler), so it must be unhidden before the window can show.
    #[cfg(target_os = "macos")]
    if let Err(e) = app.show() {
        log::warn!("app: unhide failed: {e}");
    }
    match app.get_webview_window(MAIN_WINDOW_LABEL) {
        Some(window) => {
            let _ = window.unminimize();
            if let Err(e) = window.show() {
                log::warn!("win[{MAIN_WINDOW_LABEL}]: show failed: {e}");
            }
            let _ = window.set_focus();
            log::info!(
                "win[{MAIN_WINDOW_LABEL}]: restored (visible={:?})",
                window.is_visible()
            );
        }
        None => log::warn!("win[{MAIN_WINDOW_LABEL}]: cannot restore — main window is gone"),
    }
}

/// Updates the unread-mail indicator: the OS badge (the macOS dock, the Linux
/// launcher, the Windows taskbar overlay) and the tray tooltip. A count of 0
/// clears both.
#[tauri::command]
fn set_unread_badge(app: tauri::AppHandle, count: u32) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        platform::set_unread_badge(&window, count);
    }

    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let tooltip = if count == 0 {
            "guvercin".to_string()
        } else {
            format!("guvercin — {count} unread")
        };
        let _ = tray.set_tooltip(Some(tooltip));
    }

    Ok(())
}

fn sanitize_theme_name(input: &str) -> String {
    let mut out = String::new();
    for ch in input.trim().to_lowercase().chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch);
        } else if ch.is_whitespace() {
            out.push('-');
        }
    }
    while out.contains("--") {
        out = out.replace("--", "-");
    }
    out.trim_matches('-').to_string()
}

fn user_theme_dir(handle: &tauri::AppHandle) -> Result<PathBuf, String> {
    let base = handle.path().app_data_dir().map_err(|e| e.to_string())?;
    let dir = base.join("themes");
    for path in [&dir, &dir.join("user")] {
        fs::create_dir_all(path).map_err(|e| e.to_string())?;
        if !fs::symlink_metadata(path)
            .map_err(|e| e.to_string())?
            .is_dir()
        {
            return Err("Invalid theme directory".into());
        }
    }
    Ok(dir.join("user"))
}

fn validate_theme_json(raw: &str) -> Result<Value, String> {
    let mut value: Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    let obj = value
        .as_object_mut()
        .ok_or_else(|| "Theme JSON must be an object".to_string())?;

    let name = obj
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if name.is_empty() {
        return Err("Theme JSON missing name".to_string());
    }

    let vars = obj
        .get("vars")
        .and_then(|v| v.as_object())
        .ok_or_else(|| "Theme JSON missing vars".to_string())?;
    if vars.is_empty() {
        return Err("Theme JSON vars is empty".to_string());
    }

    for (k, v) in vars.iter() {
        if !k.starts_with("--") {
            return Err("Theme vars keys must start with --".to_string());
        }
        if !v.is_string() {
            return Err("Theme vars values must be strings".to_string());
        }
    }

    Ok(value)
}

#[tauri::command]
fn list_user_themes(handle: tauri::AppHandle) -> Result<Vec<String>, String> {
    theme_names_in(&user_theme_dir(&handle)?)
}

/// Theme names in `dir`. A file someone copied in by hand (`My Theme.json`)
/// is skipped: `read_user_theme` sanitizes the name it is given, so listing it
/// would offer a theme that then fails to load with "file not found".
fn theme_names_in(dir: &Path) -> Result<Vec<String>, String> {
    let mut out: Vec<String> = vec![];
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        if !entry.file_type().map_err(|e| e.to_string())?.is_file()
            || path.extension().and_then(|e| e.to_str()) != Some("json")
        {
            continue;
        }
        if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
            if !stem.is_empty() && sanitize_theme_name(stem) == stem {
                out.push(stem.to_string());
            }
        }
    }
    out.sort();
    out.dedup();
    Ok(out)
}

#[tauri::command]
fn read_user_theme(handle: tauri::AppHandle, name: String) -> Result<String, String> {
    let safe = sanitize_theme_name(&name);
    if safe.is_empty() {
        return Err("Invalid theme name".to_string());
    }
    let dir = user_theme_dir(&handle)?;
    read_theme_file(&dir.join(format!("{safe}.json")))
}

fn read_theme_file(path: &Path) -> Result<String, String> {
    let (mut file, _) = open_regular_file(path)?;
    let mut json = String::new();
    file.read_to_string(&mut json)
        .map_err(|error| error.to_string())?;
    Ok(json)
}

fn write_json_file(path: &Path, json: &str) -> Result<(), String> {
    let parent = path.parent().ok_or("Invalid JSON file path")?;
    let mut file = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    file.write_all(json.as_bytes()).map_err(|e| e.to_string())?;
    file.as_file().sync_all().map_err(|e| e.to_string())?;
    file.persist(path).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn write_user_theme(handle: tauri::AppHandle, name: String, json: String) -> Result<(), String> {
    let safe = sanitize_theme_name(&name);
    if safe.is_empty() {
        return Err("Invalid theme name".to_string());
    }
    let mut value = validate_theme_json(&json)?;

    if let Some(obj) = value.as_object_mut() {
        obj.insert("name".to_string(), Value::String(safe.clone()));
    }

    let dir = user_theme_dir(&handle)?;
    let path = dir.join(format!("{safe}.json"));
    write_json_file(
        &path,
        &serde_json::to_string_pretty(&value).map_err(|e| e.to_string())?,
    )
}

/// Every directory this app writes user data into. Resolved through Tauri's
/// path API rather than hardcoded, because the real locations are derived from
/// the bundle identifier (`com.guvercin.app`) and differ per platform — the
/// previous hardcoded `~/Library/Application Support/Guvercin` never existed,
/// which is why uninstalling used to leave all data behind.
fn user_data_dirs(handle: &tauri::AppHandle) -> Vec<PathBuf> {
    let path = handle.path();
    let mut dirs: Vec<PathBuf> = vec![];
    for dir in [
        path.app_data_dir(),
        path.app_local_data_dir(),
        path.app_config_dir(),
        path.app_cache_dir(),
        path.app_log_dir(),
    ]
    .into_iter()
    .flatten()
    {
        if !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }
    dirs
}

/// Lists the user-data directories that currently exist, so the frontend can
/// tell the user exactly what would be removed before they decide.
#[tauri::command]
fn list_user_data_paths(handle: tauri::AppHandle) -> Vec<String> {
    user_data_dirs(&handle)
        .into_iter()
        .filter(|dir| dir.exists())
        .map(|dir| dir.to_string_lossy().to_string())
        .collect()
}

/// Deletes every user-data directory without touching the installed app.
fn delete_user_data(handle: tauri::AppHandle) -> Result<(), String> {
    let mut failures: Vec<String> = vec![];
    for dir in user_data_dirs(&handle) {
        if !dir.exists() {
            continue;
        }
        if let Err(e) = fs::remove_dir_all(&dir) {
            failures.push(format!("{}: {e}", dir.display()));
        }
    }
    if failures.is_empty() {
        Ok(())
    } else {
        Err(failures.join("; "))
    }
}

/// Where this copy of guvercin is installed — the `.app` bundle on macOS, the
/// install directory on Windows, the AppImage or executable on Linux. Shown to
/// the user before an uninstall.
#[tauri::command]
fn installed_app_location(handle: tauri::AppHandle) -> Option<String> {
    platform::installed_app_path(&handle).map(|path| path.to_string_lossy().to_string())
}

/// Removes the installed application. `delete_data` decides whether the user's
/// local data (accounts, cached mail, settings) goes with it — the caller must
/// ask the user explicitly, since keeping the data lets them reinstall and
/// continue where they left off.
///
/// How the app itself goes away differs per platform (macOS deletes its own
/// bundle, Windows hands over to the installer's uninstaller, a packaged Linux
/// install has to be removed by the package manager), so the answer says what
/// actually happened: when `removed` is false the app stays running and the
/// message explains what is left to do.
#[tauri::command]
fn uninstall_app(
    window: tauri::WebviewWindow,
    delete_data: bool,
) -> Result<platform::AppRemoval, String> {
    if window.label() != MAIN_WINDOW_LABEL {
        return Err("This action is only available in the main window.".into());
    }
    let handle = window.app_handle().clone();
    // Data first: it is the part the user explicitly asked about, and it must not
    // depend on whether the app itself could be removed. A file the running
    // process still holds open (the log, on Windows) can refuse to go — that is
    // worth reporting, but not worth cancelling the uninstall over, since what is
    // left behind goes with the installer's own cleanup.
    let mut leftover_data: Option<String> = None;
    if delete_data {
        if let Err(e) = delete_user_data(handle.clone()) {
            log::warn!("uninstall: some user data could not be removed: {e}");
            leftover_data = Some(e);
        }
    }

    let mut outcome = platform::remove_installed_app(&handle)?;
    // Windows already checks that the login entry belongs to the running copy.
    #[cfg(not(target_os = "windows"))]
    if outcome.removed {
        if let Err(e) = platform::set_launch_at_login(&handle, false) {
            log::warn!("uninstall: could not remove the launch-at-login entry: {e}");
        }
    }
    if let Some(e) = leftover_data {
        outcome.message = format!(
            "{} Some of your data could not be removed while guvercin was running: {e}",
            outcome.message
        );
    }
    if !outcome.removed {
        log::info!("uninstall: {}", outcome.message);
        return Ok(outcome);
    }

    let quit_handle = handle.clone();
    std::thread::spawn(move || {
        // Give the frontend a moment to show the result before the window goes.
        std::thread::sleep(std::time::Duration::from_millis(500));
        quit_handle.exit(0);
    });

    Ok(outcome)
}

fn app_context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default();

    // Single-instance must be registered first so a second launch (e.g. the OS
    // spawning us to handle a `mailto:` link) is forwarded to the already-running
    // instance instead of opening a duplicate. Its `deep-link` feature hands the
    // URL to the deep-link plugin, which the frontend receives via `onOpenUrl`.
    // macOS delivers deep links to the running instance natively, so this is only
    // needed on Windows and Linux.
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            let handle = app.app_handle().clone();
            // Launching guvercin while it is already running means the user wants it
            // in front — the same thing macOS asks for with its Reopen event.
            show_main_window(&handle);
            // Files from Explorer / the file managers: "Send with guvercin", or a
            // double-clicked .eml.
            handle_launch_args(&handle, argv, Some(Path::new(&cwd)), true);
        }));
    }

    #[cfg(target_os = "macos")]
    {
        builder = builder.plugin(
            tauri::plugin::Builder::<_, ()>::new("native-file-authorization")
                .on_event(|app, event| {
                    if let tauri::RunEvent::Opened { urls } = event {
                        let files = urls
                            .iter()
                            .filter_map(|url| launch_path(url.as_str()))
                            .filter(|path| is_message_file(path))
                            .collect();
                        app.state::<LaunchQueue>().authorize_messages(files);
                    }
                })
                .build(),
        );
    }

    builder
    .plugin(tauri_plugin_deep_link::init())
    .plugin(tauri_plugin_notification::init())
    .plugin(
      tauri_plugin_log::Builder::new()
        .level(log::LevelFilter::Info)
        .targets([
          Target::new(TargetKind::Stdout),
          Target::new(TargetKind::LogDir { file_name: None }),
          Target::new(TargetKind::Webview),
        ])
        .build(),
    )
    .plugin(tauri_plugin_dialog::init())
    // Updates are checked from the frontend (src/utils/updater.js) against the
    // signed latest.json each release publishes; `process` restarts into them.
    .plugin(tauri_plugin_updater::Builder::new().build())
    .plugin(tauri_plugin_process::init())
    .setup(|app| {
      let _app_handle = app.handle().clone();

      // System tray: keeps the app reachable while its window is hidden in the
      // background (see the close-to-tray handler below). Left-clicking the icon
      // restores the window; the context menu offers quick actions.
      //
      // Linux is the exception: its trays speak StatusNotifierItem, which
      // reports menu activations and nothing else — a left click never reaches
      // `on_tray_icon_event`, so on Linux the click opens the menu (whose first
      // item is "Show guvercin") instead of leaving the icon dead.
      {
        #[cfg(all(unix, not(target_os = "macos")))]
        const MENU_ON_LEFT_CLICK: bool = true;
        #[cfg(not(all(unix, not(target_os = "macos"))))]
        const MENU_ON_LEFT_CLICK: bool = false;

        let show_i = MenuItem::with_id(app, "show", "Show guvercin", true, None::<&str>)?;
        let compose_i = MenuItem::with_id(app, "compose", "New Mail", true, None::<&str>)?;
        let reply_i = MenuItem::with_id(app, "quick-reply", "Quick Reply", true, None::<&str>)?;
        let calendar_i = MenuItem::with_id(app, "calendar", "Calendar", true, None::<&str>)?;
        let tasks_i = MenuItem::with_id(app, "tasks", "Tasks", true, None::<&str>)?;
        let settings_i = MenuItem::with_id(app, "settings", "Settings", true, None::<&str>)?;
        let sep = PredefinedMenuItem::separator(app)?;
        let quit_i = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
        let menu = Menu::with_items(app, &[&show_i, &compose_i, &reply_i, &calendar_i, &tasks_i, &settings_i, &sep, &quit_i])?;

        let mut tray_builder = TrayIconBuilder::with_id(TRAY_ID)
          .tooltip("guvercin")
          .menu(&menu)
          .show_menu_on_left_click(MENU_ON_LEFT_CLICK)
          .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main_window(app),
            "compose" => {
              show_main_window(app);
              let _ = app.emit("tray://new-mail", ());
            }
            "quick-reply" => {
              show_main_window(app);
              let _ = app.emit("tray://quick-reply", ());
            }
            "calendar" => {
              show_main_window(app);
              let _ = app.emit("tray://workspace", "calendar");
            }
            "tasks" => {
              show_main_window(app);
              let _ = app.emit("tray://workspace", "todo");
            }
            "settings" => {
              show_main_window(app);
              let _ = app.emit("tray://settings", ());
            }
            "quit" => app.exit(0),
            _ => {}
          })
          .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
              button: MouseButton::Left,
              button_state: MouseButtonState::Up,
              ..
            } = event
            {
              show_main_window(tray.app_handle());
            }
          });

        if let Some(icon) = app.default_window_icon().cloned() {
          tray_builder = tray_builder.icon(icon);
        }
        if let Err(error) = tray_builder.build(app) {
          log::warn!("Could not create the system tray icon: {error}");
        }
      }

      // Close-to-background: closing the main window (its close button or Cmd+W)
      // hides it instead of quitting, so background mail sync and notifications
      // keep running. Detached mail and compose windows stay open, matching the
      // platform convention that closing a window is not quitting the app. A
      // real quit is available via the tray menu's "Quit" item; the dock icon,
      // the tray icon or a notification click brings the window back through
      // show_main_window().
      if let Some(main_window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let handle_for_close = app.handle().clone();
        main_window.on_window_event(move |event| {
          match event {
            WindowEvent::Focused(focused) => {
              log::debug!("win[{MAIN_WINDOW_LABEL}]: focus changed (focused={focused})")
            }
            WindowEvent::Resized(size) => {
              log::debug!("win[{MAIN_WINDOW_LABEL}]: resized to {}x{}", size.width, size.height)
            }
            WindowEvent::Moved(pos) => {
              log::debug!("win[{MAIN_WINDOW_LABEL}]: moved to {},{}", pos.x, pos.y)
            }
            WindowEvent::Destroyed => log::info!("win[{MAIN_WINDOW_LABEL}]: destroyed"),
            _ => {}
          }
          if let WindowEvent::CloseRequested { api, .. } = event {
            log::info!("win[{MAIN_WINDOW_LABEL}]: close requested (Cmd+W / close button / JS close)");
            // macOS: while other windows (compose / detached mail) are still on
            // screen, only this window goes away. When it is the last one, hide
            // the whole application instead of ordering the window out — an
            // ordered-out window is not restored when the app is unhidden, so
            // hiding at the app level is what lets a dock click, Cmd+Tab or a
            // notification bring the window back.
            #[cfg(target_os = "macos")]
            {
              let others_visible = handle_for_close
                .webview_windows()
                .iter()
                .any(|(label, win)| {
                  label != MAIN_WINDOW_LABEL && win.is_visible().unwrap_or(false)
                });
              if others_visible {
                if let Some(win) = handle_for_close.get_webview_window(MAIN_WINDOW_LABEL) {
                  let _ = win.hide();
                }
              } else {
                let _ = handle_for_close.hide();
              }
            }
            #[cfg(not(target_os = "macos"))]
            {
              if handle_for_close.tray_by_id(TRAY_ID).is_none() {
                return;
              }
              if let Some(win) = handle_for_close.get_webview_window(MAIN_WINDOW_LABEL) {
                let _ = win.hide();
              }
            }
            api.prevent_close();
          }
        });
      }

      #[cfg(target_os = "windows")]
      if let Err(e) = app.deep_link().register_all() {
        log::warn!("Failed to register deep-link schemes: {e}");
      }

      let prefs_path = app
        .path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join("preferences.json"))
        .unwrap_or_else(|| PathBuf::from("preferences.json"));
      app.manage(PreferencesStore::load(prefs_path));

      // "Send with guvercin" in the file manager, installed once on first
      // launch. Every platform gets it: a Finder Quick Action on macOS, an
      // Explorer context-menu verb on Windows, drop-in files for
      // Nautilus/Dolphin/Nemo on Linux. A failure here is never fatal — the
      // marker is only written when the registration actually succeeded, so a
      // later launch tries again.
      let context_menu_marker = app
        .path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join(".context_menu_registered"))
        .unwrap_or_else(|| PathBuf::from(".context_menu_registered"));
      let context_menu_store = ContextMenuStore::new(context_menu_marker);

      platform::refresh_launch_at_login(app.handle());

      if !context_menu_store.is_registered() {
        match platform::register_context_menu(app.handle())
          .and_then(|_| context_menu_store.mark_registered())
        {
          Ok(()) => log::info!("context menu: \"Send with guvercin\" is installed"),
          Err(e) => log::warn!("context menu: could not install the entry: {e}"),
        }
      }

      // The desktop entry advertises mailto. On Linux startup only selects
      // a handler for the private scheme used by Guvercin's own links.
      #[cfg(target_os = "linux")]
      if let Err(e) = platform::register_private_deep_link() {
        log::warn!("Failed to register the guvercin deep-link scheme: {e}");
      }

      // Files the OS launched us with. On Windows and Linux these arrive as
      // arguments (macOS sends them to the deep-link plugin as file:// URLs),
      // and they arrive before the webview exists — so they wait in the queue
      // until the frontend asks for them.
      handle_launch_args(
        app.handle(),
        std::env::args_os().map(|arg| arg.into_string().unwrap_or_default()).collect(),
        std::env::current_dir().ok().as_deref(),
        false,
      );
      let handle = app.handle().clone();
      app.deep_link().on_open_url(move |event| handle_attachment_urls(&handle, event.urls()));
      if let Ok(Some(urls)) = app.deep_link().get_current() {
        handle_attachment_urls(app.handle(), urls);
      }

      // Get app data directory for database
      let db_dir = app.path().app_data_dir().ok().map(|path| {
        let db_path = path.join("databases");
        let _ = std::fs::create_dir_all(&db_path);
        db_path
      });

      // Spawn backend in a separate thread
      std::thread::spawn(move || {
        let rt = match tokio::runtime::Runtime::new() {
          Ok(runtime) => runtime,
          Err(error) => {
            log::error!("Could not initialize the backend runtime: {error}");
            let reason = error.to_string();
            let state = _app_handle.state::<BackendPort>();
            state.set_failed(reason.clone());
            let _ = _app_handle.emit(EVENT_BACKEND_EXITED, &reason);
            return;
          }
        };
        rt.block_on(async {
          loop {
            let token = rust_backend::new_api_token();
            match rust_backend::run(db_dir.clone(), token.clone(), 0).await {
              Ok(port) => {
                // Observe backend server/worker liveness so BackendConnection leaves Ready
                // and notifies the frontend if the spawned tasks exit or panic.
                let mut liveness_rx = rust_backend::subscribe_backend_liveness();
                let state = _app_handle.state::<BackendPort>();
                track_backend_liveness(&state, port, token, &mut liveness_rx, |reason| {
                  log::error!("Backend task exited: {reason}");
                  let _ = _app_handle.emit(EVENT_BACKEND_EXITED, reason);
                })
                .await;

                // The webview can still be holding the old connection. Give
                // the user a way to recover without discarding open drafts
                // unless they choose to restart.
                let restart = _app_handle.dialog()
                  .message(rust_backend::i18n::tr("The mail service stopped. Restart guvercin to reconnect."))
                  .title("guvercin")
                  .kind(MessageDialogKind::Warning)
                  .buttons(MessageDialogButtons::OkCancelCustom(
                    rust_backend::i18n::tr("Restart"),
                    rust_backend::i18n::tr("Cancel"),
                  ))
                  .blocking_show();
                if restart {
                  _app_handle.request_restart();
                }
                break;
              }
              Err(rust_backend::error::AppError::KeyringDenied(_)) => {
                log::warn!("Keyring access denied; prompting user to retry or quit");
                let confirmed = _app_handle.dialog()
                  .message(rust_backend::i18n::tr("Access to the secure storage was denied. guvercin needs this access to protect your account data."))
                  .title(rust_backend::i18n::tr("Keyring Access Required"))
                  .kind(MessageDialogKind::Warning)
                  .buttons(MessageDialogButtons::OkCancelCustom("Retry".to_string(), "Quit".to_string()))
                  .blocking_show();

                if confirmed {
                    // Retry selected (OkCustom)
                    continue;
                } else {
                    // Quit selected (CancelCustom)
                    _app_handle.exit(0);
                    break;
                }
              }
              Err(e) => {
                log::error!("Backend error: {}", e);
                let reason = e.to_string();
                let state = _app_handle.state::<BackendPort>();
                state.set_failed(reason.clone());
                let _ = _app_handle.emit(EVENT_BACKEND_EXITED, &reason);
                break;
              }
            }
          }
        });
      });

      #[cfg(any(
        target_os = "linux",
        target_os = "dragonfly",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd"
      ))]
      {
        for (_, window) in app.webview_windows() {
          disable_native_webview_context_menus(&window);
        }
      }

      Ok(())
    })
    .invoke_handler(tauri::generate_handler![
      open_mail_window,
      get_mail_window_data,
      close_mail_window,
      open_compose_window,
      attach_files_to_compose,
      get_compose_window_data,
      close_compose_window,
      save_export_file,
      get_link_click_behavior,
      set_link_click_behavior,
      get_domain_link_behavior,
      set_domain_link_behavior,
      remove_domain_link_behavior,
      get_all_domain_link_behaviors,
      open_ephemeral_peek_window,
      open_external_url,
      set_as_default_mail_client,
      is_default_mail_client,
      register_file_context_menu,
      unregister_file_context_menu,
      is_file_context_menu_registered,
      get_launch_at_login,
      set_launch_at_login,
      copy_to_clipboard,
      set_unread_badge,
      list_user_themes,
      read_user_theme,
      write_user_theme,
      get_backend_connection,
      open_startup_logs,
      restart_after_startup_failure,
      read_eml_file,
      take_launch_files,
      uninstall_app,
      installed_app_location,
      list_user_data_paths
    ])
    .manage(MailWindowStore::default())
    .manage(ComposeWindowStore::default())
    .manage(BackendPort::default())
    .manage(LaunchQueue::default())
    .build(app_context())
    .expect("error while building tauri application")
    .run(|app_handle, event| {
      // macOS delivers a Reopen event when the user clicks the dock icon while
      // the app is already running. Because closing the window only hides it
      // (close-to-tray), the window won't come back on its own — so bring it
      // back explicitly here.
      #[cfg(target_os = "macos")]
      if let tauri::RunEvent::Reopen { .. } = event {
        show_main_window(app_handle);
      }
      #[cfg(not(target_os = "macos"))]
      {
        // Windows and Linux get the same "brought to the front again" signal
        // from the single-instance plugin instead (see `run`'s builder above).
        let _ = (app_handle, event);
      }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detached_payloads_are_only_readable_by_the_owning_window() {
        let payloads = Mutex::new(HashMap::from([(
            "detached-compose-1".into(),
            "draft".into(),
        )]));
        assert_eq!(
            detached_payload("main", "detached-compose-1", &payloads),
            None
        );
        assert_eq!(
            detached_payload("detached-compose-2", "detached-compose-1", &payloads),
            None
        );
        assert_eq!(
            detached_payload("detached-compose-1", "detached-compose-1", &payloads).as_deref(),
            Some("draft")
        );
    }

    #[test]
    fn export_save_result_uses_the_frontend_status_values() {
        assert_eq!(
            serde_json::to_value(ExportSaveResult::Saved).unwrap(),
            "saved"
        );
        assert_eq!(
            serde_json::to_value(ExportSaveResult::Cancelled).unwrap(),
            "cancelled"
        );
    }

    #[test]
    fn message_reads_require_a_native_path_and_enforce_the_size_limit() {
        // Windows tempdir() lives under AppData\Local\Temp, which validate_user_file_path rejects.
        let dir = tempfile::Builder::new()
            .prefix("guvercin-test-")
            .tempdir_in(std::env::current_dir().unwrap())
            .unwrap();
        let path = dir.path().join("message.EML");
        fs::write(&path, b"test").unwrap();
        let input = path.to_str().unwrap().to_owned();
        let queue = LaunchQueue::default();
        assert!(queue.take_message_path(&input).is_err());
        assert_eq!(
            queue.authorize_messages(vec![input.clone()]),
            std::slice::from_ref(&input)
        );
        let approved = queue.take_message_path(&input).unwrap();
        assert!(queue.take_message_path(&input).is_err());
        assert_eq!(read_message_file(&approved).unwrap(), "dGVzdA==");

        fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(MAX_MESSAGE_FILE_BYTES + 1)
            .unwrap();
        assert_eq!(
            read_message_file(&approved).unwrap_err(),
            MESSAGE_FILE_TOO_LARGE
        );
    }

    #[test]
    fn concurrent_preferences_changes_are_all_persisted() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("preferences.json");
        let store = PreferencesStore::load(path.clone());
        std::thread::scope(|scope| {
            for index in 0..12 {
                let store = &store;
                scope.spawn(move || {
                    store
                        .set_domain_behavior(
                            format!("example{index}.test"),
                            LinkClickBehavior::Copy,
                        )
                        .unwrap();
                });
            }
        });
        assert_eq!(
            PreferencesStore::load(path)
                .get_all_domain_behaviors()
                .len(),
            12
        );
    }

    #[test]
    fn failed_preferences_write_keeps_the_last_applied_value() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("preferences.json");
        let store = PreferencesStore::load(path.clone());
        fs::create_dir(&path).unwrap();
        assert!(store.set_behavior(LinkClickBehavior::Open).is_err());
        assert!(matches!(store.get_behavior(), LinkClickBehavior::Ask));
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn message_paths_are_authorized_by_their_exact_spelling() {
        let dir = tempfile::Builder::new()
            .prefix("guvercin-test-")
            .tempdir_in(std::env::current_dir().unwrap())
            .unwrap();
        let file = dir.path().join("sample.eml");
        fs::write(&file, b"mail").unwrap();
        let input = file.to_str().unwrap().to_owned();
        let with_space = format!("{input} ");
        let queue = LaunchQueue::default();
        assert!(queue
            .authorize_messages(vec![with_space.clone()])
            .is_empty());
        assert_eq!(
            queue.authorize_messages(vec![input.clone()]),
            std::slice::from_ref(&input)
        );
        assert!(queue.take_message_path(&with_space).is_err());
        assert!(queue.take_message_path(&input).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn attachment_reads_refuse_symlinks_and_nonregular_files() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("attachment.txt");
        let link = dir.path().join("alias.txt");
        fs::write(&file, b"data").unwrap();
        std::os::unix::fs::symlink(&file, &link).unwrap();
        assert!(read_regular_file(&link, 4, "too large").is_err());
        assert!(read_regular_file(dir.path(), 4, "too large").is_err());
    }

    #[test]
    fn attachment_reads_enforce_the_remaining_byte_budget() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("attachment.txt");
        fs::write(&file, b"data").unwrap();
        assert_eq!(read_regular_file(&file, 4, "too large").unwrap(), b"data");
        assert_eq!(
            read_regular_file(&file, 3, "too large").unwrap_err(),
            "too large"
        );
    }

    #[cfg(unix)]
    #[test]
    fn message_file_aliases_cannot_authorize_other_file_types() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::Builder::new()
            .prefix("guvercin-test-")
            .tempdir()
            .unwrap();
        let secret = dir.path().join("fixture.txt");
        let alias = dir.path().join("message.eml");
        fs::write(&secret, b"fixture").unwrap();
        symlink(&secret, &alias).unwrap();
        let queue = LaunchQueue::default();
        assert!(queue
            .authorize_messages(vec![alias.to_str().unwrap().into()])
            .is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn theme_files_do_not_read_or_overwrite_symlink_targets() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let original = dir.path().join("original");
        let theme = dir.path().join("theme.json");
        fs::write(&original, "original").unwrap();
        symlink(&original, &theme).unwrap();
        assert!(read_theme_file(&theme).is_err());
        write_json_file(&theme, "theme").unwrap();
        assert_eq!(read_theme_file(&theme).unwrap(), "theme");
        assert_eq!(fs::read_to_string(original).unwrap(), "original");
    }

    #[test]
    fn export_and_attachment_paths_reject_sensitive_and_traversal_components() {
        #[cfg(windows)]
        let home = PathBuf::from(r"C:\Users\guvercin");
        #[cfg(not(windows))]
        let home = PathBuf::from("/home/guvercin");
        for path in [
            PathBuf::from("relative.eml"),
            home.join("documents").join("..").join("report.pdf"),
            home.join(".zshrc"),
            home.join("Library").join("LaunchAgents").join("app.plist"),
        ] {
            assert!(validate_user_file_path(&path).is_err(), "{path:?}");
        }
        assert!(validate_user_file_path(&home.join("report.pdf")).is_ok());
    }

    #[test]
    fn system_directory_names_are_only_restricted_at_the_root() {
        #[cfg(windows)]
        let (root, home) = (PathBuf::from(r"C:\"), PathBuf::from(r"C:\Users\guvercin"));
        #[cfg(not(windows))]
        let (root, home) = (PathBuf::from("/"), PathBuf::from("/home/guvercin"));
        // Folders a user named like a system directory are ordinary places.
        for path in [
            home.join("dev").join("report.pdf"),
            home.join("Projects").join("etc").join("notes.eml"),
            home.join("sys").join("proc").join("a.png"),
        ] {
            assert!(validate_user_file_path(&path).is_ok(), "{path:?}");
        }
        for path in [
            root.join("etc").join("passwd"),
            root.join("dev").join("null"),
            root.join("proc").join("self").join("environ"),
            root.join("sys").join("kernel"),
            // macOS canonicalizes /etc to /private/etc.
            root.join("private").join("etc").join("hosts"),
            home.join("AppData").join("Roaming").join("x.json"),
        ] {
            assert!(validate_user_file_path(&path).is_err(), "{path:?}");
        }
        assert!(validate_user_file_path(
            &root.join("private").join("tmp").join("dev").join("a.eml")
        )
        .is_ok());
    }

    #[test]
    fn peek_requires_explicit_public_web_addresses() {
        for url in [
            "https://example.com/a?b=1#top",
            "HTTP://example.com.:8080/",
            "https://8.8.8.8/",
            "https://[2606:4700:4700::1111]/",
        ] {
            assert!(peek_url(url).is_some(), "{url}");
        }
        for url in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,test",
            "tauri://localhost/",
            "asset://localhost/",
            "mailto:user@example.com",
            "tel:123",
            "//example.com",
            "https:example.com",
            "http:example.com/a://b",
            "https:///example.com",
            "https://example.com\n",
            "https://example.com\\@other.example",
            "https://user:pass@example.com",
            "https://@example.com",
            "https://intranet",
            "http://LOCALHOST.",
            "http://tauri.localhost",
            "http://printer.local",
            "https://metadata.google.internal",
            "http://0.0.0.0",
            "http://127.0.0.1",
            "http://127.1",
            "http://2130706433",
            "http://0x7f000001",
            "http://0177.0.0.1",
            "http://169.254.169.254/",
            "http://10.0.0.1",
            "http://100.64.0.1",
            "http://172.31.255.255",
            "http://192.168.1.1",
            "http://[::1]",
            "http://[::ffff:127.0.0.1]",
            "https://[fd00::1]",
            "https://[fe80::1]",
        ] {
            assert!(peek_url(url).is_none(), "{url}");
        }
    }

    #[test]
    fn peek_rejects_empty_and_mixed_dns_answers() {
        let url = peek_url("https://example.com").unwrap();
        let public = "8.8.8.8".parse().unwrap();
        let private = "10.0.0.1".parse().unwrap();
        assert!(!public_peek_addresses(&url, std::iter::empty()));
        assert!(public_peek_addresses(&url, [public].into_iter()));
        assert!(!public_peek_addresses(&url, [public, private].into_iter()));
    }

    #[test]
    fn peek_navigation_stays_on_the_checked_origin_or_its_https_upgrade() {
        let initial = peek_url("http://example.com").unwrap();
        let secure = peek_url("https://example.com/path").unwrap();
        assert!(allow_peek_navigation(&initial, &secure));
        assert!(allow_peek_navigation(
            &secure,
            &secure.join("/next").unwrap()
        ));
        for url in [
            "http://example.com",
            "https://example.com:8443",
            "https://other.example.com",
            "https://user@example.com",
            "http://127.0.0.1",
            "tauri://localhost",
            "file:///etc/passwd",
            "blob:https://example.com/id",
        ] {
            assert!(
                !allow_peek_navigation(&secure, &url.parse().unwrap()),
                "{url}"
            );
        }
    }

    #[test]
    fn external_urls_are_opened_exactly_as_validated() {
        assert_eq!(
            external_url("  https://example.com/a b  "),
            Some("https://example.com/a b")
        );
        assert_eq!(
            external_url(" mailto:a@example.com"),
            Some("mailto:a@example.com")
        );
        assert_eq!(external_url(" file:///etc/passwd"), None);
        assert_eq!(external_url("https://example.com\t"), None);
    }

    #[test]
    fn listed_themes_can_all_be_read_back_by_name() {
        let dir = tempfile::tempdir().unwrap();
        for name in [
            "ocean.json",
            "My Theme.json",
            "Dusk.json",
            "notes.txt",
            "-.json",
        ] {
            fs::write(dir.path().join(name), "{}").unwrap();
        }
        fs::create_dir(dir.path().join("folder.json")).unwrap();
        let names = theme_names_in(dir.path()).unwrap();
        assert_eq!(names, ["ocean"]);
        for name in names {
            let safe = sanitize_theme_name(&name);
            assert!(read_theme_file(&dir.path().join(format!("{safe}.json"))).is_ok());
        }
    }

    #[test]
    fn remembered_link_domains_are_case_and_root_dot_insensitive() {
        assert_eq!(
            normalize_domain(" Example.COM. ").as_deref(),
            Some("example.com")
        );
        assert_eq!(normalize_domain("").as_deref(), None);
        assert_eq!(normalize_domain(" . ").as_deref(), None);
        assert_eq!(normalize_domain("a b.com").as_deref(), None);

        let dir = tempfile::tempdir().unwrap();
        let store = PreferencesStore::load(dir.path().join("preferences.json"));
        store
            .set_domain_behavior(
                normalize_domain("Docs.Example.com").unwrap(),
                LinkClickBehavior::Open,
            )
            .unwrap();
        assert!(matches!(
            store.get_domain_behavior(&normalize_domain("docs.example.COM.").unwrap()),
            Some(LinkClickBehavior::Open)
        ));
    }

    /// Every command the frontend invokes must be registered with the invoke
    /// handler — an unregistered one only fails at runtime, inside the desktop
    /// app, which is how the "Launch at login" toggle silently did nothing.
    #[test]
    fn every_command_the_frontend_invokes_is_registered() {
        let source = include_str!("lib.rs");
        let handler_start = source
            .find(concat!("generate_handler", "!["))
            .expect("invoke handler");
        let handler_end = handler_start + source[handler_start..].find(']').unwrap();
        let registered: std::collections::HashSet<&str> = source[handler_start..handler_end]
            .split(['[', ',', '\n'])
            .map(str::trim)
            .filter(|name| !name.is_empty() && !name.contains('!'))
            .collect();

        fn visit(dir: &Path, out: &mut Vec<PathBuf>) {
            for entry in fs::read_dir(dir).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    // The web demo stubs `invoke` itself; it calls nothing.
                    if path.file_name().is_some_and(|name| name != "demo") {
                        visit(&path, out);
                    }
                } else if path
                    .extension()
                    .is_some_and(|ext| ext == "js" || ext == "jsx")
                    && !path.to_string_lossy().ends_with(".test.js")
                {
                    out.push(path);
                }
            }
        }
        let mut files = vec![];
        visit(
            &Path::new(env!("CARGO_MANIFEST_DIR")).join("../src"),
            &mut files,
        );
        assert!(!files.is_empty());

        let mut invoked = vec![];
        for file in files {
            let text = fs::read_to_string(&file).unwrap();
            let mut call_prefixes = vec!["invoke(", "invokeTauri(", "tryInvoke("];
            if file.ends_with("externalLinks.js") {
                call_prefixes.extend(["await write(", "await open(", "await copy("]);
            }
            if file.ends_with("fileContextMenu.js") {
                call_prefixes.extend(["invoke(enabled ? ", " : "]);
            }
            for prefix in call_prefixes {
                for (index, _) in text.match_indices(prefix) {
                    let rest = text[index + prefix.len()..].trim_start();
                    let Some(quote) = rest.chars().next().filter(|c| matches!(c, '\'' | '"'))
                    else {
                        continue;
                    };
                    let name: String = rest[1..].chars().take_while(|&c| c != quote).collect();
                    if !name.is_empty() && name.chars().all(|c| c.is_ascii_lowercase() || c == '_')
                    {
                        invoked.push((name, file.clone()));
                    }
                }
            }
        }
        assert!(invoked.len() > 10, "found only {invoked:?}");
        let missing: Vec<_> = invoked
            .iter()
            .filter(|(name, _)| !registered.contains(name.as_str()))
            .collect();
        assert!(missing.is_empty(), "unregistered commands: {missing:?}");
    }

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn launch_args_pick_up_message_files() {
        let (files, attachments) = parse_launch_args(args(&["guvercin.exe", r"C:\mail\note.EML"]));
        assert_eq!(files, vec![r"C:\mail\note.EML".to_string()]);
        assert!(attachments.is_empty());

        let (files, _) = parse_launch_args(args(&["guvercin", "/home/u/a.msg", "/home/u/b.eml"]));
        assert_eq!(files.len(), 2);
    }

    #[test]
    fn launch_args_pick_up_attachments_in_both_forms() {
        let (files, attachments) =
            parse_launch_args(args(&["guvercin", "--file-attachment", "/tmp/report.pdf"]));
        assert!(files.is_empty());
        assert_eq!(attachments, vec!["/tmp/report.pdf".to_string()]);

        let (_, attachments) =
            parse_launch_args(args(&["guvercin", "--file-attachment=/tmp/a b.png"]));
        assert_eq!(attachments, vec!["/tmp/a b.png".to_string()]);
    }

    #[test]
    fn launch_args_take_a_whole_multi_file_selection() {
        // Dolphin and Nemo expand a multi-file selection into one argument each.
        let (files, attachments) = parse_launch_args(args(&[
            "guvercin",
            "--file-attachment",
            "/tmp/one.pdf",
            "/tmp/two.png",
            "/tmp/three.eml",
        ]));
        assert!(files.is_empty(), "an attachment is not a message to open");
        assert_eq!(
            attachments,
            vec![
                "/tmp/one.pdf".to_string(),
                "/tmp/two.png".to_string(),
                "/tmp/three.eml".to_string(),
            ]
        );
    }

    #[test]
    fn launch_args_keep_dash_prefixed_attachment_names() {
        let (files, attachments) = parse_launch_args(args(&[
            "guvercin",
            "--file-attachment",
            "-report.pdf",
            "draft.eml",
        ]));
        assert!(files.is_empty());
        assert_eq!(attachments, ["-report.pdf", "draft.eml"]);
    }

    #[test]
    fn launch_args_ignore_urls_flags_and_the_program_name() {
        // argv[0] is the program; a .eml-looking program name must not be opened.
        let (files, attachments) = parse_launch_args(args(&["/opt/note.eml"]));
        assert!(files.is_empty() && attachments.is_empty());

        // URLs belong to the deep-link plugin, not to us.
        let (files, attachments) = parse_launch_args(args(&[
            "guvercin",
            "mailto:someone@example.com",
            "guvercin://attach-file?path=%2Ftmp%2Fx",
            "--verbose",
            "note.txt",
        ]));
        assert!(files.is_empty(), "only message files are ours");
        assert!(attachments.is_empty());
    }

    #[test]
    fn launch_args_survive_a_missing_attachment_path() {
        let (files, attachments) = parse_launch_args(args(&["guvercin", "--file-attachment"]));
        assert!(files.is_empty());
        assert!(attachments.is_empty());
    }

    #[cfg(not(windows))]
    #[test]
    fn launch_args_accept_the_file_urls_a_desktop_entry_sends() {
        // `%U` in the desktop entry means a double-clicked message arrives as a URL.
        let (files, _) = parse_launch_args(args(&["guvercin", "file:///home/u/a%20note.eml"]));
        assert_eq!(files, vec!["/home/u/a note.eml".to_string()]);

        // Non-ASCII names survive: they are percent-encoded UTF-8 bytes.
        let (files, _) = parse_launch_args(args(&["guvercin", "file:///tmp/%C3%BCst.eml"]));
        assert_eq!(files, vec!["/tmp/üst.eml".to_string()]);

        // Attachments come through the same path.
        let (_, attachments) = parse_launch_args(args(&[
            "guvercin",
            "--file-attachment",
            "file:///tmp/report%202.pdf",
        ]));
        assert_eq!(attachments, vec!["/tmp/report 2.pdf".to_string()]);

        let (_, attachments) = parse_launch_args(args(&[
            "guvercin",
            "--file-attachment=file:///tmp/rapor%20%C3%BC.pdf",
            "file:///tmp/ikinci%20ek.png",
        ]));
        assert_eq!(
            attachments,
            vec![
                "/tmp/rapor ü.pdf".to_string(),
                "/tmp/ikinci ek.png".to_string()
            ],
        );
    }

    #[test]
    fn native_launch_paths_exclude_remote_urls_and_use_the_sender_directory() {
        let (files, attachments) = parse_launch_args(args(&[
            "guvercin",
            "https://example.test/note.eml",
            "file://host/share.eml",
            "mailto:note.eml",
            "note.eml",
            "--file-attachment=report.pdf",
        ]));
        let cwd = std::env::current_dir().unwrap();
        assert_eq!(
            resolve_launch_paths(files, Some(&cwd)),
            [cwd.join("note.eml").to_str().unwrap()]
        );
        assert_eq!(
            resolve_launch_paths(attachments, Some(&cwd)),
            [cwd.join("report.pdf").to_str().unwrap()]
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_file_paths_preserve_verbatim_disks_and_reject_devices() {
        assert_eq!(
            launch_path("file:///C:/Users/Example/a%20note.eml").as_deref(),
            Some(r"C:\Users\Example\a note.eml")
        );
        assert!(validate_user_file_path(Path::new(r"\\?\C:\Users\Example\note.eml")).is_ok());
        assert!(
            validate_user_file_path(Path::new(r"\\?\C:\Users\Example\AppData\note.eml")).is_err()
        );
        assert!(validate_user_file_path(Path::new(r"\\.\PhysicalDrive0")).is_err());
    }

    #[test]
    fn detached_mail_payload_cannot_be_overwritten_during_window_creation() {
        let store = MailWindowStore::default();
        assert!(store.reserve("detached-mail-1", "first".into()));
        assert!(!store.reserve("detached-mail-1", "second".into()));
        assert_eq!(
            detached_payload("detached-mail-1", "detached-mail-1", &store.0).as_deref(),
            Some("first")
        );
    }

    #[test]
    fn external_url_schemes_are_restricted() {
        assert!(is_allowed_external_url("https://example.com"));
        assert!(is_allowed_external_url("mailto:a@example.com"));
        assert!(!is_allowed_external_url("file:///etc/passwd"));
        assert!(!is_allowed_external_url("javascript:alert(1)"));
        assert!(!is_allowed_external_url("https://"));
        assert!(!is_allowed_external_url(
            "https://user:private@example.com/"
        ));
        assert!(!is_allowed_external_url("mailto:a@example.com\n"));
    }

    /// The desktop crate builds `rust-backend` from source, so it cannot
    /// promise an older toolchain than that crate requires — a declared 1.92
    /// let an older toolchain start a build that could only fail.
    #[test]
    fn declared_msrv_covers_the_backend_dependency() {
        fn rust_version(manifest: &str) -> (u32, u32) {
            let line = manifest
                .lines()
                .find_map(|line| line.trim().strip_prefix("rust-version"))
                .expect("rust-version is declared");
            let version = line.trim_start_matches([' ', '=']).trim().trim_matches('"');
            let mut parts = version.split('.').map(|part| part.parse::<u32>().unwrap());
            (parts.next().unwrap(), parts.next().unwrap_or(0))
        }
        let desktop = rust_version(include_str!("../Cargo.toml"));
        let backend = rust_version(include_str!("../../../rust-backend/Cargo.toml"));
        assert!(
            desktop >= backend,
            "desktop rust-version {desktop:?} is older than rust-backend's {backend:?}"
        );
    }

    /// The in-app updater only works when the release build emits signed
    /// updater bundles, trusts a minisign key and knows where `latest.json`
    /// lives — and when the webview may call it and restart afterwards.
    #[test]
    fn updater_is_configured_end_to_end() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(config["bundle"]["createUpdaterArtifacts"], true);

        let updater = &config["plugins"]["updater"];
        let pubkey = updater["pubkey"].as_str().unwrap_or_default();
        let decoded = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, pubkey)
            .expect("updater pubkey is base64");
        assert!(String::from_utf8_lossy(&decoded).contains("minisign public key"));

        let endpoints = updater["endpoints"].as_array().unwrap();
        assert!(!endpoints.is_empty());
        for endpoint in endpoints {
            let endpoint = endpoint.as_str().unwrap();
            assert!(endpoint.starts_with("https://"), "{endpoint}");
            assert!(endpoint.ends_with("/latest.json"), "{endpoint}");
        }

        let capability: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/main.json")).unwrap();
        let permissions = capability["permissions"].as_array().unwrap();
        for wanted in [
            "updater:allow-check",
            "updater:allow-download-and-install",
            "process:allow-restart",
        ] {
            assert!(
                permissions.iter().any(|p| p == wanted),
                "missing capability {wanted}"
            );
        }
    }
}
