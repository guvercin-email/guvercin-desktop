// Browser stand-in for `@tauri-apps/plugin-notification`, backed by the Web
// Notification API where the page has permission.

export async function isPermissionGranted() {
  try {
    return typeof Notification !== 'undefined' && Notification.permission === 'granted'
  } catch {
    return false
  }
}

export async function requestPermission() {
  try {
    if (typeof Notification === 'undefined') return 'denied'
    return await Notification.requestPermission()
  } catch {
    return 'denied'
  }
}

export function sendNotification(options) {
  try {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
    const opts = typeof options === 'string' ? { title: options } : options || {}
    new Notification(opts.title || '', { body: opts.body || '' })
  } catch {
    // Notifications are a nicety — never let one break the caller.
  }
}

export async function removeActive() {}
export async function active() {
  return []
}

export default { isPermissionGranted, requestPermission, sendNotification, removeActive, active }
