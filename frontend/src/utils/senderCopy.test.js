import assert from 'node:assert/strict'
import test from 'node:test'
import { copyableSenderAddress, hasInvisibleOrControl } from './senderCopy.js'

test('Q05 copies a single mailbox unchanged', () => {
  assert.equal(copyableSenderAddress('Ada+X@firma.test'), 'Ada+X@firma.test')
  assert.equal(copyableSenderAddress('  ada@example.com '), 'ada@example.com')
  assert.equal(copyableSenderAddress('ayşe@örnek.com.tr'), 'ayşe@örnek.com.tr')
})

test('Q05 refuses display names, lists and malformed values', () => {
  for (const value of [
    '', null, undefined, 42, 'Ada <ada@example.com>', 'a@example.com, b@example.com', 'a@example.com; b@example.com',
    'ada@localhost', 'ada@@example.com', 'ada example@example.com', `${'a'.repeat(250)}@example.com`,
  ]) assert.equal(copyableSenderAddress(value), null, String(value))
})

test('Q05 blocks invisible direction and control characters instead of stripping them', () => {
  for (const hidden of ['\u202e', '\u2066', '\u200b', '\u200f', '\u061c', '\u00ad', '\ufeff', '\u0007', '\u0085', '\u2028']) {
    const value = `ada${hidden}@example.com`
    assert.equal(hasInvisibleOrControl(value), true, JSON.stringify(hidden))
    assert.equal(copyableSenderAddress(value), null, JSON.stringify(hidden))
  }
})
