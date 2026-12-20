// Manual update checks for Settings → General → Updates.
//
// Wraps `@tauri-apps/plugin-updater` so the settings card can show the current
// version, look for a release on demand, follow the download and restart into
// it. Every call degrades to a harmless result outside the desktop app (the
// browser demo, a plain `vite` dev server, tests), where there is nothing to
// update. The once-a-day background check lives in ./updater.js.
//
// The plugin verifies each download against the minisign public key in
// tauri.conf.json before installing, so a tampered bundle is refused.

export const UPDATE_STATUS = Object.freeze({
  UNSUPPORTED: 'unsupported',
  UP_TO_DATE: 'up-to-date',
  AVAILABLE: 'available',
})

function hasTauriRuntime() {
  return typeof window !== 'undefined' && window !== null && '__TAURI_INTERNALS__' in window
}

const defaultDeps = {
  isDesktop: hasTauriRuntime,
  loadUpdater: () => import('@tauri-apps/plugin-updater'),
  loadProcess: () => import('@tauri-apps/plugin-process'),
  loadApp: () => import('@tauri-apps/api/app'),
}

function resolveDeps(deps) {
  return { ...defaultDeps, ...(deps || {}) }
}

export function isUpdaterSupported(deps) {
  return Boolean(resolveDeps(deps).isDesktop())
}

// The running app's version, or '' outside the desktop app or on failure.
export async function getCurrentVersion(deps) {
  const d = resolveDeps(deps)
  if (!d.isDesktop()) return ''
  try {
    const { getVersion } = await d.loadApp()
    return String((await getVersion()) || '')
  } catch {
    return ''
  }
}

/**
 * Asks the release endpoint for a newer version.
 *
 * Resolves to one of
 *   { status: 'unsupported' }
 *   { status: 'up-to-date' }
 *   { status: 'available', version, currentVersion, notes, date, update }
 * and rejects when the endpoint cannot be reached or the manifest is invalid.
 */
export async function checkForAppUpdate(deps) {
  const d = resolveDeps(deps)
  if (!d.isDesktop()) return { status: UPDATE_STATUS.UNSUPPORTED }
  const { check } = await d.loadUpdater()
  const update = await check()
  if (!update) return { status: UPDATE_STATUS.UP_TO_DATE }
  return {
    status: UPDATE_STATUS.AVAILABLE,
    version: String(update.version || ''),
    currentVersion: String(update.currentVersion || ''),
    notes: typeof update.body === 'string' ? update.body : '',
    date: update.date || '',
    update,
  }
}

/**
 * Folds the plugin's download events into `{ downloaded, total, percent }`.
 * `total` and `percent` are null while the server has not sent a length.
 */
export function createProgressTracker(onProgress) {
  let downloaded = 0
  let total = null
  const emit = (finished = false) => {
    let percent = null
    if (finished) percent = 100
    else if (total) percent = Math.min(100, Math.floor((downloaded / total) * 100))
    onProgress?.({ downloaded, total, percent, finished })
  }
  return (event) => {
    switch (event?.event) {
      case 'Started': {
        const length = Number(event.data?.contentLength)
        total = Number.isFinite(length) && length > 0 ? length : null
        downloaded = 0
        emit()
        break
      }
      case 'Progress': {
        const chunk = Number(event.data?.chunkLength)
        if (Number.isFinite(chunk) && chunk > 0) downloaded += chunk
        emit()
        break
      }
      case 'Finished':
        emit(true)
        break
      default:
        break
    }
  }
}

/**
 * Downloads, verifies and installs `found.update`, then restarts into it.
 * On Windows the installer quits the app itself, so the restart may never run.
 * Rejects when the install fails — e.g. a .deb/.rpm install that cannot
 * replace itself, or a signature that does not match.
 */
export async function downloadAndInstallUpdate(found, { onProgress, restart = true } = {}, deps) {
  const d = resolveDeps(deps)
  if (!d.isDesktop()) throw new Error('Updates can only be installed in the desktop app')
  const update = found?.update
  if (!update || typeof update.downloadAndInstall !== 'function') {
    throw new Error('No update to install')
  }
  await update.downloadAndInstall(createProgressTracker(onProgress))
  if (!restart) return
  const { relaunch } = await d.loadProcess()
  await relaunch()
}

// Releases the Rust-side handle of an update the user chose not to install.
export async function discardUpdate(found) {
  try {
    await found?.update?.close?.()
  } catch {
    // already released
  }
}

// "12.3 MB"-style size for the progress line.
export function formatBytes(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n < 0) return ''
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB']
  let value = n / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`
}
