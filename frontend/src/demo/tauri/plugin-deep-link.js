// Browser stand-in for `@tauri-apps/plugin-deep-link`.
// The web demo is never launched from a `mailto:` link or a dropped file.

export async function onOpenUrl() {
  return async () => {}
}

export async function getCurrent() {
  return null
}

export async function register() {}
export async function unregister() {}
export async function isRegistered() {
  return false
}

export default { onOpenUrl, getCurrent, register, unregister, isRegistered }
