// Browser stand-in for `@tauri-apps/api/core`.
//
// The demo build has no Rust side, so `invoke` answers each command with the
// value the UI would treat as "nothing to do" instead of rejecting — an
// unhandled rejection here would trip the fatal overlay installed in main.jsx.
// In demo mode api.js never asks for the backend connection; it throws anyway
// so anything that does ask learns there is no backend at once.

const NOT_TAURI = () => {
  throw new Error('Not running inside Tauri (web demo).')
}

const storedWindowData = (key) => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

const ANSWERS = {
  get_backend_connection: NOT_TAURI,

  get_launch_at_login: () => false,
  set_launch_at_login: () => null,
  is_default_mail_client: () => false,
  set_as_default_mail_client: () => null,
  list_user_data_paths: () => [],

  // Detached windows do not exist on the web; the caller keeps the mail or the
  // composer inline instead.
  open_mail_window: NOT_TAURI,
  open_compose_window: NOT_TAURI,
  close_mail_window: () => null,
  close_compose_window: () => null,
  // A page that sets `window.__GUV_DETACHED__` can still render a detached
  // window (screenshots, tests): its data comes from localStorage, the way
  // the composer already falls back to `compose_data_<label>`.
  get_mail_window_data: ({ label } = {}) => storedWindowData(`mail_data_${label}`),
  get_compose_window_data: () => null,
  attach_file_to_compose: () => null,

  read_eml_file: NOT_TAURI,
  save_export_file_to_path: NOT_TAURI,
  write_user_theme: () => null,
  set_unread_badge: () => null,
  uninstall_app: NOT_TAURI,
}

export async function invoke(command, args) {
  const answer = ANSWERS[command]
  if (typeof answer === 'function') return answer(args)
  return null
}

export function convertFileSrc(path) {
  return path
}

export const transformCallback = () => 0

export default { invoke, convertFileSrc, transformCallback }
