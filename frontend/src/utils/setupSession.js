// In-memory holder for account setup data (including the IMAP password).
// Never persisted: lives only until completion/unload.
let tempAccountForm = null

export const LEGACY_SETUP_STORAGE_KEYS = [
  'temp_account_form',
  'temp_account_form_draft',
]

function getDefaultStorage() {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage
  } catch {
    return null
  }
}

export function scrubLegacySetupStorage(storage = getDefaultStorage()) {
  try {
    for (const key of LEGACY_SETUP_STORAGE_KEYS) {
      storage?.removeItem(key)
    }
  } catch {
    // ignore storage failures
  }
}

export function setTempAccountForm(form, storage = getDefaultStorage()) {
  scrubLegacySetupStorage(storage)
  tempAccountForm = form ? { ...form } : null
}

export function getTempAccountForm() {
  return tempAccountForm ? { ...tempAccountForm } : {}
}

export function clearTempAccountForm() {
  tempAccountForm = null
}

if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('pagehide', clearTempAccountForm)
  window.addEventListener('beforeunload', clearTempAccountForm)
}
scrubLegacySetupStorage()
