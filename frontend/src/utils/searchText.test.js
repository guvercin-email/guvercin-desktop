import test from 'node:test'
import assert from 'node:assert/strict'
import { foldSearchText } from './searchText.js'

test('foldSearchText ignores case and accents', () => {
  assert.equal(foldSearchText('Şifreleme'), 'sifreleme')
  assert.equal(foldSearchText('İLETİM'), 'iletim')
  assert.equal(foldSearchText('Kapalı'), 'kapali')
  assert.equal(foldSearchText('Español'), 'espanol')
  assert.equal(foldSearchText(null), '')
})
