// In-app updates, through Tauri's updater plugin.
//
// Releases publish a signed `latest.json` next to the installers on GitHub. The
// app compares its version with that manifest, and on Windows, macOS and the
// Linux AppImage it can download the new build, verify its signature against
// the public key in tauri.conf.json, install it and restart. A .deb or .rpm
// install cannot replace itself, so there the install step fails and the user
// is sent to the release page instead.
//
// The automatic check runs at most once a day and can be switched off in
// Settings → General. It asks GitHub for one small file and sends nothing else.

import { getGeneralSettings } from './generalSettings.js'

export const RELEASES_URL = 'https://github.com/guvercin-email/guvercin-desktop/releases/latest'
const LAST_CHECK_KEY = 'updater_last_check'
const DISMISSED_KEY = 'updater_dismissed_version'
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000

function isTauri() {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

function readNumber(key) {
  try {
    return Number(localStorage.getItem(key)) || 0
  } catch {
    return 0
  }
}

function write(key, value) {
  try {
    localStorage.setItem(key, String(value))
  } catch {
    // storage unavailable: the check simply runs again next launch
  }
}

// Whether an automatic check is due. Exported for the tests.
export function isAutomaticCheckDue({ enabled, lastCheck, now }) {
  if (!enabled) return false
  return !lastCheck || now - lastCheck >= CHECK_INTERVAL_MS
}

// Looks for a newer release. Resolves to null when there is none (or when not
// running inside the desktop app); otherwise to { version, notes, update }.
export async function checkForUpdate() {
  if (!isTauri()) return null
  const { check } = await import('@tauri-apps/plugin-updater')
  const update = await check()
  write(LAST_CHECK_KEY, Date.now())
  if (!update) return null
  return { version: update.version, notes: update.body || '', update }
}

// The once-a-day check run at startup. Skips a version the user already
// dismissed, so "later" is not asked again for the same release.
export async function checkForUpdateAutomatically() {
  const enabled = getGeneralSettings().autoCheckUpdates
  if (!isAutomaticCheckDue({ enabled, lastCheck: readNumber(LAST_CHECK_KEY), now: Date.now() })) {
    return null
  }
  const found = await checkForUpdate()
  if (!found) return null
  try {
    if (localStorage.getItem(DISMISSED_KEY) === found.version) return null
  } catch {
    // ignore
  }
  return found
}

export function dismissUpdate(version) {
  write(DISMISSED_KEY, version)
}

// Downloads, verifies and installs the update, then restarts into it.
export async function installUpdateAndRestart(found) {
  await found.update.downloadAndInstall()
  const { relaunch } = await import('@tauri-apps/plugin-process')
  await relaunch()
}
