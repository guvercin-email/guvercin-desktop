import test from 'node:test'
import assert from 'node:assert/strict'
import { getUIPreferences, MESSAGE_LIST_DENSITIES, saveUIPreferences } from './uiPreferences.js'

const store = new Map()
globalThis.localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => { store.set(key, String(value)) },
  removeItem: (key) => { store.delete(key) },
}

test('every message list density round-trips; unknown ones fall back to normal', () => {
  assert.deepEqual([...MESSAGE_LIST_DENSITIES], ['compact', 'normal', 'comfortable'])
  for (const density of MESSAGE_LIST_DENSITIES) {
    saveUIPreferences(3, { messageListDensity: density })
    assert.equal(getUIPreferences(3).messageListDensity, density)
  }
  assert.equal(saveUIPreferences(3, { messageListDensity: 'spacious' }).messageListDensity, 'normal')
  store.set('ui_preferences_3', JSON.stringify({ messageListDensity: 42 }))
  assert.equal(getUIPreferences(3).messageListDensity, 'normal')
})
