// Browser stand-in for `@tauri-apps/plugin-dialog`, mapped onto the native
// browser dialogs so prompts still look and behave like prompts.

export async function ask(message, options) {
  const title = typeof options === 'string' ? options : options?.title
  // eslint-disable-next-line no-restricted-properties
  return window.confirm(title ? `${title}\n\n${message}` : message)
}

export const confirm = ask

export async function message(text, options) {
  const title = typeof options === 'string' ? options : options?.title
  window.alert(title ? `${title}\n\n${text}` : text)
}

// File pickers need a real filesystem; the demo declines instead.
export async function open() {
  return null
}

export async function save() {
  return null
}

export default { ask, confirm, message, open, save }
