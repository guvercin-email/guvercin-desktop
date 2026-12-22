import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatServerTimestamp, parseServerTimestamp } from './serverTime.js'

test('SQLite CURRENT_TIMESTAMP values are read as UTC, not local time', () => {
  assert.equal(parseServerTimestamp('2026-12-22 10:30:00'), Date.UTC(2026, 11, 22, 10, 30, 0))
  assert.equal(parseServerTimestamp('2026-12-22T10:30'), Date.UTC(2026, 11, 22, 10, 30, 0))
  assert.equal(parseServerTimestamp('2026-12-22 10:30:00.250'), Date.UTC(2026, 11, 22, 10, 30, 0, 250))
})

test('timestamps with their own offset keep it', () => {
  assert.equal(parseServerTimestamp('2026-12-22T10:30:00+03:00'), Date.UTC(2026, 11, 22, 7, 30, 0))
  assert.equal(parseServerTimestamp('2026-12-22T10:30:00Z'), Date.UTC(2026, 11, 22, 10, 30, 0))
  assert.equal(parseServerTimestamp(1_700_000_000_000), 1_700_000_000_000)
})

test('missing or unreadable timestamps', () => {
  for (const value of [null, undefined, '', 'soon', Number.NaN]) assert.equal(parseServerTimestamp(value), null)
  assert.equal(formatServerTimestamp('soon', 'en'), 'soon')
  assert.equal(formatServerTimestamp(null, 'en'), '')
})

test('formats in the interface language', () => {
  const value = '2026-12-22 10:30:00'
  const options = { dateStyle: 'long', timeZone: 'UTC' }
  assert.equal(formatServerTimestamp(value, 'de', options), '22. Dezember 2026')
  assert.equal(formatServerTimestamp(value, 'en-US', options), 'December 22, 2026')
})
