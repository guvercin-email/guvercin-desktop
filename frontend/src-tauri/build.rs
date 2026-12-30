const APP_COMMANDS: &[&str] = &[
    "open_mail_window",
    "get_mail_window_data",
    "close_mail_window",
    "open_compose_window",
    "attach_files_to_compose",
    "get_compose_window_data",
    "close_compose_window",
    "save_export_file",
    "get_link_click_behavior",
    "set_link_click_behavior",
    "get_domain_link_behavior",
    "set_domain_link_behavior",
    "remove_domain_link_behavior",
    "get_all_domain_link_behaviors",
    "open_ephemeral_peek_window",
    "open_external_url",
    "set_as_default_mail_client",
    "is_default_mail_client",
    "register_file_context_menu",
    "unregister_file_context_menu",
    "is_file_context_menu_registered",
    "get_launch_at_login",
    "set_launch_at_login",
    "copy_to_clipboard",
    "set_unread_badge",
    "list_user_themes",
    "read_user_theme",
    "write_user_theme",
    "get_backend_connection",
    "open_startup_logs",
    "restart_after_startup_failure",
    "read_eml_file",
    "take_launch_files",
    "uninstall_app",
    "installed_app_location",
    "list_user_data_paths",
];

fn main() {
    let manifest = tauri_build::AppManifest::new().commands(APP_COMMANDS);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("failed to configure Tauri build");
}
