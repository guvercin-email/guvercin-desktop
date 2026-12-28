import assert from 'node:assert/strict'
import test from 'node:test'
import { countQuoteLines, splitPlainQuote } from './quoteDetect.js'

test('Q08 counts quote lines apart from the signature', () => {
  const split = splitPlainQuote('Merhaba\r\n\r\n-- \r\nAda\r\n\r\n> Bir\r\n> İki\r\n> Üç\r\n')
  assert.ok(split.signature.includes('Ada'))
  assert.equal(countQuoteLines(split.quote), 3)
})

test('Q08 counts blank lines and the attribution inside the quote, not trailing ones', () => {
  assert.equal(countQuoteLines('On Mon, Ada wrote:\n> one\n>\n> three\n\n\n'), 4)
  assert.equal(countQuoteLines('> a\r> b'), 2)
  assert.equal(countQuoteLines(''), 0)
  assert.equal(countQuoteLines('  \n\n'), 0)
  assert.equal(countQuoteLines(undefined), 0)
})
