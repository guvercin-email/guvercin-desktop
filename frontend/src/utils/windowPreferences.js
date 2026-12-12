/**
 * Manages window size and position preferences.
 * Stores in localStorage so preferences persist across app restarts.
 */

const WINDOW_PREFS_KEY = 'window_preferences'
const WINDOW_FIRST_LAUNCH_KEY = 'window_first_launch'

function getStorageKey() {
  return WINDOW_PREFS_KEY
}

function isFirstLaunch() {
  try {
    const val = localStorage.getItem(WINDOW_FIRST_LAUNCH_KEY)
    return val !== 'false'
  } catch {
    return true
  }
}

function markFirstLaunchDone() {
  try {
    localStorage.setItem(WINDOW_FIRST_LAUNCH_KEY, 'false')
  } catch {
    // storage unavailable, ignore
  }
}

export function getSavedWindowPreferences() {
  try {
    const raw = localStorage.getItem(getStorageKey())
    if (!raw) return null
    const parsed = JSON.parse(raw)
    // Validate the shape
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.width === 'number' &&
      typeof parsed.height === 'number' &&
      typeof parsed.x === 'number' &&
      typeof parsed.y === 'number'
    ) {
      return parsed
    }
  } catch {
    // parse error or storage unavailable
  }
  return null
}

export function saveWindowPreferences(width, height, x, y) {
  try {
    const prefs = {
      width: Math.round(width),
      height: Math.round(height),
      x: Math.round(x),
      y: Math.round(y),
      sizeKind: 'inner',
      timestamp: Date.now(),
    }
    localStorage.setItem(getStorageKey(), JSON.stringify(prefs))
  } catch {
    // storage unavailable, ignore
  }
}

export function shouldUseFullscreen() {
  return isFirstLaunch()
}

export function markAuthenticationComplete() {
  markFirstLaunchDone()
}

export async function restoreSavedWindowGeometry(win) {
  const saved = getSavedWindowPreferences()
  if (!saved) return false

  const { PhysicalSize, PhysicalPosition } = await import('@tauri-apps/api/dpi')
  try {
    await win.setPosition(new PhysicalPosition(saved.x, saved.y))
  } catch {
    // Some window managers decline positioning but still allow resizing.
  }

  let { width, height } = saved
  if (saved.sizeKind !== 'inner') {
    // Older preferences stored frame-inclusive dimensions.
    const [outer, inner] = await Promise.all([win.outerSize(), win.innerSize()])
    width = Math.max(1, width - Math.max(0, outer.width - inner.width))
    height = Math.max(1, height - Math.max(0, outer.height - inner.height))
  }
  await win.setSize(new PhysicalSize(width, height))
  return true
}
