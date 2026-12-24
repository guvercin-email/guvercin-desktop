import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  setTempAccountForm,
  getTempAccountForm,
  clearTempAccountForm,
  scrubLegacySetupStorage,
  LEGACY_SETUP_STORAGE_KEYS,
  onboardingLanguage,
} from './setupSession.js'

function fakeStorage(initial = {}) {
  const data = { ...initial }
  return {
    data,
    setItem: (k, v) => { data[k] = String(v) },
    getItem: (k) => (k in data ? data[k] : null),
    removeItem: (k) => { delete data[k] },
  }
}

test('setup flow keeps password in memory and never in localStorage', () => {
  const ls = fakeStorage({ language: 'tr' })
  setTempAccountForm({ email: 'a@b.c', password: 'secret-imap-password' }, ls)

  assert.equal(getTempAccountForm().password, 'secret-imap-password')
  assert.equal(JSON.stringify(ls.data).includes('secret-imap-password'), false)
  assert.equal(ls.getItem('temp_account_form'), null)
  assert.equal(ls.getItem('language'), 'tr')

  clearTempAccountForm()
  assert.deepEqual(getTempAccountForm(), {})
})

test('legacy temp_account_form and draft keys are scrubbed on load and setup', () => {
  const ls = fakeStorage({
    temp_account_form: JSON.stringify({ email: 'old@b.c', password: 'old-password' }),
    temp_account_form_draft: JSON.stringify({ email: 'old@b.c' }),
    language: 'tr',
  })
  scrubLegacySetupStorage(ls)
  for (const key of LEGACY_SETUP_STORAGE_KEYS) {
    assert.equal(ls.getItem(key), null)
  }
  assert.equal(ls.getItem('language'), 'tr')

  // Also ensure setTempAccountForm scrubs legacy keys if they reappear
  ls.setItem('temp_account_form', JSON.stringify({ password: 'stale' }))
  setTempAccountForm({ email: 'new@b.c', password: 'fresh' }, ls)
  assert.equal(ls.getItem('temp_account_form'), null)
  assert.equal(JSON.stringify(ls.data).includes('fresh'), false)
  clearTempAccountForm()
})

test('setup pages never persist temp_account_form or password to Web Storage', async () => {
  const pagesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'pages')
  for (const page of ['LoginPage.jsx', 'NotAuthPage.jsx', 'OfflineSetupPage.jsx']) {
    const src = await readFile(path.join(pagesDir, page), 'utf8')
    assert.equal(
      /(localStorage|sessionStorage)\.setItem\([^)]*temp_account_form/.test(src),
      false,
      `${page} must not persist temp_account_form to Web Storage`,
    )
    assert.equal(
      /(localStorage|sessionStorage)\.setItem\([^)]*password/i.test(src),
      false,
      `${page} must not persist password to Web Storage`,
    )
  }
})

test('onboarding keeps the detected language when no explicit choice exists', () => {
  const storage = fakeStorage()
  storage.setItem('temp_language', 'tr')
  assert.equal(onboardingLanguage(storage), 'tr')
  storage.setItem('language', 'de')
  assert.equal(onboardingLanguage(storage), 'de')
  assert.equal(onboardingLanguage({ getItem: () => null }), 'en')
  assert.equal(onboardingLanguage(null), 'en')
  assert.equal(onboardingLanguage({ getItem: () => { throw new Error('denied') } }), 'en')
})
