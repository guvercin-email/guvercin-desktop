export async function confirmDialog(message, title) {
  if (typeof window === 'undefined') return false

  if (window.__TAURI_INTERNALS__) {
    try {
      const { confirm } = await import('@tauri-apps/plugin-dialog')
      return await confirm(message, title)
    } catch (error) {
      console.error('Could not show the confirmation dialog:', error)
      return false
    }
  }

  // Browser fallback when the Tauri dialog plugin is unavailable.
  // eslint-disable-next-line no-restricted-properties
  return window.confirm(message) === true
}

const requests = []
const listeners = new Set()
let nextPromptId = 0

export function promptDialog(message, defaultValue = '') {
  return new Promise((resolve) => {
    requests.push({ id: ++nextPromptId, message, defaultValue, resolve })
    if (requests.length === 1) listeners.forEach((listener) => listener())
  })
}

export function subscribeToPrompts(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getActivePrompt() {
  return requests[0] ?? null
}

export function finishPrompt(id, value) {
  if (getActivePrompt()?.id !== id) return
  requests.shift().resolve(value)
  listeners.forEach((listener) => listener())
}
