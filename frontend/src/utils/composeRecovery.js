import { apiFetch } from './api.js'
import { sanitizeDraftForLocalRecovery } from './draftRecovery.js'

/**
 * Crash recovery for unsent compose drafts (inline, tab and detached).
 *
 * On the desktop app the copy lives in the account's encrypted database,
 * through `/api/offline/{accountId}/draft-recovery/{slot}`; the backend keeps
 * only subject, To/Cc, the body and its format, never Bcc or attachment bytes.
 * Nothing is written to plaintext localStorage any more. A copy written there
 * by an older build is moved into the encrypted store the first time its slot
 * is read, and removed once the backend has committed it.
 *
 * The browser demo has no backend store: it keeps the copy for the browser
 * session only (sessionStorage, or memory when that is unavailable). When the
 * desktop backend cannot store a copy (a locked or unencrypted profile, an
 * older backend), the copy is kept in memory and the caller is told, so the
 * window can show that recovery is not saved on this device.
 */

export const RECOVERY_SLOTS = Object.freeze(['inline', 'tab', 'detached'])
export const RECOVERY_MAX_AGE_MS = 7 * 86_400_000

const memory = new Map()
const lastWritten = new Map()
const queues = new Map()

const isDemoMode = () => import.meta.env?.MODE === 'demo'

/** The localStorage key older builds wrote this slot's plaintext copy to. */
export function legacyRecoveryKey(accountId, slot) {
  return `compose_recovery_${accountId ?? 'default'}_${slot}`
}

const storeKey = (accountId, slot) => legacyRecoveryKey(accountId || 'default', slot)

function backendAccount(accountId) {
  if (isDemoMode()) return null
  const id = String(accountId ?? '').trim()
  return /^\d+$/.test(id) ? id : null
}

const recoveryPath = (accountId, slot) => (
  `/api/offline/${encodeURIComponent(accountId)}/draft-recovery/${encodeURIComponent(slot)}`
)

function readSession(key) {
  if (memory.has(key)) return memory.get(key)
  if (!isDemoMode()) return null
  try {
    const raw = globalThis.sessionStorage?.getItem(key)
    if (raw) return JSON.parse(raw)
  } catch { /* nothing stored */ }
  return null
}

// Only the demo keeps a session copy; the desktop app without a backend
// account (no account selected yet) keeps it in memory.
function writeSession(key, entry) {
  memory.set(key, entry)
  if (!isDemoMode()) return
  try { globalThis.sessionStorage?.setItem(key, JSON.stringify(entry)) } catch { /* memory copy stays */ }
}

function forgetSession(key) {
  memory.delete(key)
  try { globalThis.sessionStorage?.removeItem(key) } catch { /* ignore */ }
}

function readLegacy(key) {
  try {
    const raw = globalThis.localStorage?.getItem(key)
    return raw ? { raw, entry: JSON.parse(raw) } : null
  } catch {
    return null
  }
}

function removeLegacy(key, expectedRaw) {
  try {
    const storage = globalThis.localStorage
    if (!storage) return
    // Only remove what was migrated: a newer value written meanwhile stays.
    if (expectedRaw === undefined || storage.getItem(key) === expectedRaw) storage.removeItem(key)
  } catch { /* ignore */ }
}

const isFresh = (entry, maxAgeMs) => Boolean(entry?.draft)
  && Date.now() - Number(entry.savedAt || 0) < maxAgeMs

/** Run recovery operations on one slot strictly one after another. */
function enqueue(key, task) {
  const previous = queues.get(key) || Promise.resolve()
  const run = previous.catch(() => {}).then(task)
  const tail = run.catch(() => {})
  queues.set(key, tail)
  tail.then(() => { if (queues.get(key) === tail) queues.delete(key) })
  return run
}

async function putBackend(accountId, slot, draft) {
  const response = await apiFetch(recoveryPath(accountId, slot), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ draft }),
    cache: 'no-store',
  })
  if (!response.ok) throw new Error(`Draft recovery could not be saved (${response.status}).`)
}

/**
 * Save a recovery copy. Resolves to `{ ok, storage }`, where `storage` is
 * 'encrypted', 'session' (demo), or 'memory' (no account yet, or the backend
 * could not store it, in which case `ok` is false). Writes of an unchanged
 * draft are skipped.
 */
export function saveComposeRecovery({ accountId, slot, draft }) {
  const key = storeKey(accountId, slot)
  const sanitized = sanitizeDraftForLocalRecovery(draft)
  const serialized = JSON.stringify(sanitized)
  return enqueue(key, async () => {
    const entry = { savedAt: Date.now(), draft: sanitized }
    const account = backendAccount(accountId)
    if (!account) {
      writeSession(key, entry)
      lastWritten.set(key, serialized)
      return { ok: true, storage: isDemoMode() ? 'session' : 'memory' }
    }
    if (lastWritten.get(key) === serialized) return { ok: true, storage: 'encrypted' }
    try {
      await putBackend(account, slot, sanitized)
      lastWritten.set(key, serialized)
      memory.delete(key)
      // The encrypted copy is newer than anything an older build left behind.
      removeLegacy(key)
      return { ok: true, storage: 'encrypted' }
    } catch (error) {
      lastWritten.delete(key)
      memory.set(key, entry)
      return { ok: false, storage: 'memory', error }
    }
  })
}

/**
 * Load the recovery copy for a slot, or null. A plaintext copy left in
 * localStorage by an older build is migrated into the encrypted store first
 * (and removed only after the backend committed it); an expired one is removed.
 */
export function loadComposeRecovery({ accountId, slot, maxAgeMs = RECOVERY_MAX_AGE_MS }) {
  const key = storeKey(accountId, slot)
  return enqueue(key, async () => {
    const account = backendAccount(accountId)
    const legacy = readLegacy(key)
    if (legacy && !isFresh(legacy.entry, maxAgeMs)) {
      removeLegacy(key, legacy.raw)
    } else if (legacy) {
      const draft = sanitizeDraftForLocalRecovery(legacy.entry.draft)
      if (account) {
        try {
          await putBackend(account, slot, draft)
          lastWritten.set(key, JSON.stringify(draft))
          removeLegacy(key, legacy.raw)
        } catch {
          // Keep the legacy copy until the encrypted store can take it.
        }
      } else {
        writeSession(key, { savedAt: Number(legacy.entry.savedAt) || Date.now(), draft })
        removeLegacy(key, legacy.raw)
      }
      return { draft, savedAt: Number(legacy.entry.savedAt) || Date.now() }
    }

    if (!account) {
      const entry = readSession(key)
      if (isFresh(entry, maxAgeMs)) return entry
      if (entry) forgetSession(key)
      return null
    }

    const pending = memory.get(key)
    if (isFresh(pending, maxAgeMs)) return pending
    try {
      const response = await apiFetch(recoveryPath(account, slot), { cache: 'no-store' })
      if (!response.ok) return null
      const body = await response.json().catch(() => null)
      const entry = { savedAt: Number(body?.savedAt) || 0, draft: body?.draft ?? null }
      if (!isFresh(entry, maxAgeMs)) return null
      lastWritten.set(key, JSON.stringify(entry.draft))
      return entry
    } catch {
      return null
    }
  })
}

/** Remove the recovery copy for a slot everywhere it may be stored. */
export function clearComposeRecovery({ accountId, slot }) {
  const key = storeKey(accountId, slot)
  // Forget synchronously, so a load right after a clear finds nothing even
  // before the backend delete completes.
  forgetSession(key)
  removeLegacy(key)
  lastWritten.delete(key)
  return enqueue(key, async () => {
    // A save that was already running may have left a copy behind.
    forgetSession(key)
    lastWritten.delete(key)
    const account = backendAccount(accountId)
    if (!account) return { ok: true }
    try {
      const response = await apiFetch(recoveryPath(account, slot), { method: 'DELETE', cache: 'no-store' })
      return { ok: response.ok || response.status === 404 }
    } catch (error) {
      return { ok: false, error }
    }
  })
}

/** Test hook: forget in-memory state between cases. */
export function resetComposeRecoveryStateForTests() {
  memory.clear()
  lastWritten.clear()
  queues.clear()
}
