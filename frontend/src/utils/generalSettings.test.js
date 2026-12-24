import test from 'node:test'
import assert from 'node:assert/strict'
import { GENERAL_SETTINGS_DEFAULTS, getGeneralSettings, saveGeneralSettings } from './generalSettings.js'

const store = new Map()
globalThis.localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => { store.set(key, String(value)) },
  removeItem: (key) => { store.delete(key) },
}

test('background sync start/end notifications are off on a fresh profile', () => {
  store.clear()
  assert.equal(GENERAL_SETTINGS_DEFAULTS.showSyncNotifications, false)
  assert.equal(getGeneralSettings().showSyncNotifications, false)
  assert.equal(getGeneralSettings(7).showSyncNotifications, false)
  // Settings saved before this key existed also pick up the quiet default.
  store.set('general_settings_global', JSON.stringify({ closeAction: 'quit' }))
  assert.equal(getGeneralSettings().showSyncNotifications, false)
  assert.equal(getGeneralSettings().closeAction, 'quit')
})

test('a user who turned sync notifications on keeps them', () => {
  store.clear()
  store.set('general_settings_global', JSON.stringify({ showSyncNotifications: true }))
  assert.equal(getGeneralSettings().showSyncNotifications, true)
  saveGeneralSettings(3, { ...getGeneralSettings(3), showSyncNotifications: true })
  assert.equal(getGeneralSettings(3).showSyncNotifications, true)
  saveGeneralSettings(3, { ...getGeneralSettings(3), showSyncNotifications: false })
  assert.equal(getGeneralSettings(3).showSyncNotifications, false)
})
