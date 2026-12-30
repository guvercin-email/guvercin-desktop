use super::{
    detached_window_label, mail_window_label, unique_compose_label, COMPOSE_WINDOW_PREFIX,
};
use std::collections::{BTreeMap, BTreeSet};
use tauri::ipc::Origin;
use tauri::utils::acl::{capability::Capability, manifest::Manifest, APP_ACL_KEY};

const MAIN: &str = "main";
const READER: &str = "detached-mail";
const COMPOSER: &str = "detached-compose";

#[test]
fn detached_labels_match_their_native_roles() {
    assert_eq!(mail_window_label("mail-1").unwrap(), "detached-mail-1");
    assert_eq!(
        mail_window_label("import-mail-2").unwrap(),
        "detached-mail-import-2"
    );
    assert_eq!(
        mail_window_label("mail-notification-Ab_3").unwrap(),
        "detached-mail-notification-Ab_3"
    );
    assert_eq!(mail_window_label("").unwrap(), "detached-mail-default");
    assert_eq!(
        detached_window_label("compose-1", COMPOSE_WINDOW_PREFIX, "compose-").unwrap(),
        "detached-compose-1"
    );
    for label in [
        "main",
        "compose-1",
        "mail-",
        "import-mail-",
        "mail-/1",
        "mail-é",
        "mail-*",
    ] {
        assert!(mail_window_label(label).is_err(), "accepted {label}");
    }
    for label in [
        "main",
        "mail-1",
        "compose-",
        "detached-compose-",
        "compose-a/b",
    ] {
        assert!(detached_window_label(label, COMPOSE_WINDOW_PREFIX, "compose-").is_err());
    }
}

#[test]
fn registered_app_commands_have_explicit_acl_entries() {
    let source = include_str!("lib.rs");
    let commands = source
        .split_once(".invoke_handler(tauri::generate_handler![")
        .unwrap()
        .1
        .split_once(']')
        .unwrap()
        .0;
    let registered: BTreeSet<_> = commands
        .split(',')
        .map(str::trim)
        .filter(|cmd| !cmd.is_empty())
        .collect();

    let manifests: BTreeMap<String, Manifest> = serde_json::from_str(include_str!(concat!(
        env!("OUT_DIR"),
        "/acl-manifests.json"
    )))
    .unwrap();
    let app = &manifests[APP_ACL_KEY];
    assert!(app.default_permission.is_none());
    assert!(app.permission_sets.is_empty());
    let declared: BTreeSet<_> = app
        .permissions
        .values()
        .filter_map(|permission| {
            if !permission.identifier.starts_with("allow-") {
                return None;
            }
            assert!(permission.commands.deny.is_empty());
            assert_eq!(permission.commands.allow.len(), 1);
            Some(permission.commands.allow[0].as_str())
        })
        .collect();
    assert_eq!(registered, declared);

    let granted: BTreeSet<_> = [MAIN_COMMANDS, READER_COMMANDS, COMPOSER_COMMANDS]
        .into_iter()
        .flat_map(str::split_whitespace)
        .filter(|command| !command.starts_with("plugin:"))
        .collect();
    assert_eq!(registered, granted);
}

#[test]
fn desktop_acl_grants_only_reviewed_ipc_to_each_local_window_role() {
    let roles = [
        (MAIN, MAIN_COMMANDS),
        (READER, READER_COMMANDS),
        (COMPOSER, COMPOSER_COMMANDS),
    ];
    let mut context = super::app_context();
    assert_eq!(context.config().app.windows[0].label, MAIN);
    assert!(!context.config().app.with_global_tauri);
    let configured = serde_json::to_value(&context.config().app.security.capabilities).unwrap();
    assert_eq!(configured, serde_json::json!([MAIN, READER, COMPOSER]));

    let capabilities: BTreeMap<String, Capability> =
        serde_json::from_str(include_str!(concat!(env!("OUT_DIR"), "/capabilities.json"))).unwrap();
    assert_eq!(capabilities.len(), roles.len());
    let manifests: BTreeMap<String, Manifest> = serde_json::from_str(include_str!(concat!(
        env!("OUT_DIR"),
        "/acl-manifests.json"
    )))
    .unwrap();
    for (role, expected) in roles {
        let capability = &capabilities[role];
        let pattern = if role == MAIN {
            MAIN.to_owned()
        } else {
            format!("{role}-*")
        };
        assert_eq!(capability.windows, [pattern]);
        assert!(capability.local);
        assert!(capability.remote.is_none());
        assert!(capability.webviews.is_empty());
        assert!(capability.platforms.is_none());

        let mut commands = BTreeSet::new();
        for entry in &capability.permissions {
            let id = entry.identifier();
            let namespace = id.get_prefix().unwrap_or(APP_ACL_KEY);
            let permission = &manifests[namespace].permissions[id.get_base()];
            assert!(permission.identifier.starts_with("allow-"));
            assert!(permission.commands.deny.is_empty());
            assert_eq!(permission.commands.allow.len(), 1);
            let command = &permission.commands.allow[0];
            let ipc = if namespace == APP_ACL_KEY {
                command.clone()
            } else {
                format!(
                    "plugin:{}|{command}",
                    namespace.strip_prefix("core:").unwrap_or(namespace)
                )
            };
            assert!(commands.insert(ipc), "duplicate grant in {role}");
        }
        assert_eq!(
            commands,
            expected.split_whitespace().map(str::to_owned).collect(),
            "{role}"
        );
    }

    let authority = context.runtime_authority_mut();
    let remote = Origin::Remote {
        url: "https://example.com".parse().unwrap(),
    };
    let attachment = unique_compose_label("detached-compose-attach");
    let (peek, profile) = super::unique_peek_identity();
    let (other_peek, other_profile) = super::unique_peek_identity();
    assert!(peek.starts_with("peek-"));
    assert_ne!(peek, other_peek);
    assert_ne!(profile, other_profile);
    let all_commands: BTreeSet<_> = roles
        .into_iter()
        .flat_map(|(_, cmds)| cmds.split_whitespace())
        .collect();
    for (label, expected) in [
        (MAIN, MAIN_COMMANDS),
        ("detached-mail-1", READER_COMMANDS),
        ("detached-mail-import-1", READER_COMMANDS),
        ("detached-mail-notification-Ab_3", READER_COMMANDS),
        ("detached-compose-1", COMPOSER_COMMANDS),
        (&attachment, COMPOSER_COMMANDS),
        // No IPC even if a preview ever loads a local origin.
        (&peek, ""),
        ("peek-main", ""),
        ("compose-1", ""),
        ("mail-1", ""),
        ("unmatched", ""),
    ] {
        let expected: BTreeSet<_> = expected.split_whitespace().collect();
        for command in all_commands.iter().copied().chain([
            "plugin:app|exit",
            "plugin:process|exit",
            "plugin:deep-link|register",
            "plugin:webview|webview_close",
            "plugin:updater|download",
            "plugin:updater|install",
            "plugin:dialog|open",
            "plugin:dialog|save",
        ]) {
            assert_eq!(
                authority
                    .resolve_access(command, label, label, &Origin::Local)
                    .is_some(),
                expected.contains(command),
                "{label}: {command}"
            );
            assert!(
                authority
                    .resolve_access(command, label, label, &remote)
                    .is_none(),
                "remote {label}: {command}"
            );
        }
    }
}

// IPC methods used by each role, including calls made by the Tauri SDK.
// main.jsx mounts ThemeProvider in all three windows. It lists and loads native
// themes and can write a legacy WebView theme during startup migration.
const MAIN_COMMANDS: &str = "
    attach_files_to_compose
    copy_to_clipboard
    get_all_domain_link_behaviors
    get_backend_connection
    get_domain_link_behavior
    get_launch_at_login
    get_link_click_behavior
    installed_app_location
    is_default_mail_client
    is_file_context_menu_registered
    list_user_data_paths
    list_user_themes
    open_compose_window
    open_ephemeral_peek_window
    open_external_url
    open_mail_window
    open_startup_logs
    read_eml_file
    read_user_theme
    register_file_context_menu
    remove_domain_link_behavior
    restart_after_startup_failure
    save_export_file
    set_as_default_mail_client
    set_domain_link_behavior
    set_launch_at_login
    set_link_click_behavior
    set_unread_badge
    take_launch_files
    uninstall_app
    unregister_file_context_menu
    write_user_theme
    plugin:app|version
    plugin:event|listen
    plugin:event|unlisten
    plugin:resources|close
    plugin:window|center
    plugin:window|close
    plugin:window|inner_size
    plugin:window|is_focused
    plugin:window|maximize
    plugin:window|outer_position
    plugin:window|outer_size
    plugin:window|set_position
    plugin:window|set_resizable
    plugin:window|set_size
    plugin:window|unmaximize
    plugin:deep-link|get_current
    plugin:dialog|message
    plugin:log|log
    plugin:notification|is_permission_granted
    plugin:notification|notify
    plugin:notification|register_listener
    plugin:notification|remove_active
    plugin:notification|remove_listener
    plugin:notification|request_permission
    plugin:process|restart
    plugin:updater|check
    plugin:updater|download_and_install
";

const READER_COMMANDS: &str = "
    close_mail_window
    copy_to_clipboard
    get_backend_connection
    get_domain_link_behavior
    get_link_click_behavior
    get_mail_window_data
    list_user_themes
    open_compose_window
    open_ephemeral_peek_window
    open_external_url
    read_user_theme
    save_export_file
    set_domain_link_behavior
    set_link_click_behavior
    write_user_theme
    plugin:dialog|message
    plugin:log|log
    plugin:notification|is_permission_granted
";

const COMPOSER_COMMANDS: &str = "
    close_compose_window
    get_backend_connection
    get_compose_window_data
    list_user_themes
    read_user_theme
    write_user_theme
    plugin:event|emit
    plugin:event|listen
    plugin:event|unlisten
    plugin:window|close
    plugin:window|destroy
    plugin:dialog|message
    plugin:log|log
    plugin:notification|is_permission_granted
";
