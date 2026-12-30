import assert from 'node:assert/strict'
import test from 'node:test'
import { mailKey } from './mailIdentity.js'
import {
  buildRadarTask, dismissRadarItem, readRadarDismissals, scanReceiptRadar, summarizeReceiptSpend,
} from './receiptRadar.js'

const preview = { id: '14', date: '2026-12-29', subject: 'Invoice', sender: '"Kuzey" <sales@example.org>' }
const detect = (fields, options) => scanReceiptRadar([{ ...preview, ...fields }], options)[0]

test('English and Turkish classifications include inflections and Turkish capital I', () => {
  const cases = {
    receipt: ['RECEIPT', 'Invoice #4', 'e-Fatura', 'E-ARŞİV FATURANIZ', 'Dekontunuz', 'Ödeme makbuzu', 'Ödemenizin dekontu'],
    renewal: ['Subscription renewal', 'Your plan automatically renews', 'Abonelik yenileme', 'Aboneliğiniz yenilendi', 'ABONELİĞİNİZ YENİLENECEK'],
    trial: ['Free trial ending', 'Your trial is about to expire', 'Deneme süresi bitiyor', 'Deneme süreniz 3 gün içinde sona eriyor'],
  }
  for (const [kind, subjects] of Object.entries(cases)) {
    for (const subject of subjects) assert.equal(detect({ subject })?.kind, kind, subject)
  }
})

test('skips unrelated, ambiguous and malformed previews, even when they include amounts', () => {
  assert.deepEqual(scanReceiptRadar(null), [])
  assert.deepEqual(scanReceiptRadar([
    null, undefined, 2, { subject: {}, snippet: false },
    ...['Read receipt', 'Delivery receipt', 'Your free trial starts today', 'Save $9.99 now!',
      'Subtrial ends', 'Invoiceable hours', 'Arşiv dosyası', 'New subscription', 'Abonelik iptali']
      .map(subject => ({ subject })),
  ]), [])
})

test('reads only cached metadata, never invokes fetch, and keeps the original preview', t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected request') })
  const mail = Object.freeze({
    id: '3', uid_validity: 4, mailbox: 'Archive', subject: 'Account update', name: 'Kuzey', address: 'a@b.test',
    preview_snippet: 'Your trial ends on January 12, 2027. Your plan renews at $9.99.',
    get body() { throw Error('body accessed') },
    get htmlBody() { throw Error('HTML accessed') },
  })
  const [result] = scanReceiptRadar(Object.freeze([mail]))
  assert.equal(result.mail, mail)
  assert.equal(result.mailKey, mailKey(mail))
  assert.equal(result.vendor, 'Kuzey')
  assert.equal(result.kind, 'trial')
  assert.equal(result.eventDate, '2027-01-12')
  assert.equal(result.confidence, 'medium')
  assert.equal(fetch.mock.callCount(), 0)
})

test('extracts vendor from display names, addresses and structured senders', () => {
  assert.equal(detect({}).vendor, 'Kuzey')
  assert.equal(detect({ sender: 'billing@EXAMPLE.org' }).vendor, 'example.org')
  assert.equal(detect({ sender: { name: 'Acme', address: 'hello@acme.test' } }).vendor, 'Acme')
  assert.equal(detect({ sender: '', from: 'İstanbul Ltd <billing@company.test>' }).vendor, 'İstanbul Ltd')
  assert.equal(detect({ sender: null }).vendor, '')
  assert.equal(detect({ subject: 'Update', snippet: 'invoice' }).confidence, 'low')
  assert.equal(detect({}).confidence, 'medium')
  assert.equal(detect({ snippet: 'Total 1,99 TL' }).confidence, 'high')
})

test('parses both placements of supported currencies without mixing decimal and thousands separators', () => {
  for (const [snippet, currency, amount] of [
    ['1.299,90 TL', 'TRY', 1299.9], ['₺1.499', 'TRY', 1499], ['TRY 100,5', 'TRY', 100.5],
    ['12,00₺', 'TRY', 12], ['19.99 USD', 'USD', 19.99], ['$1,299.90', 'USD', 1299.9],
    ['USD 1,234,567.89', 'USD', 1234567.89], ['0.00$', 'USD', 0], ['€12,34', 'EUR', 12.34],
    ['30 EUR', 'EUR', 30], ['GBP 9.99', 'GBP', 9.99], ['99.01 £', 'GBP', 99.01],
    ['£1,299', 'GBP', 1299], ['KDV 5 TL Genel Toplam: 105,50 TL', 'TRY', 105.5],
    ['Subtotal $18.00 Total paid: $20.50', 'USD', 20.5], ['12.00 EUR 21.01.2027', 'EUR', 12],
    ['February 12, 2027 $19.99', 'USD', 19.99], ['#234 USD 19.99', 'USD', 19.99],
    ['31.01.2027 ₺ 12,35', 'TRY', 12.35], ['20.00 USD 2027-06-03', 'USD', 20],
  ]) {
    const result = detect({ snippet })
    assert.deepEqual([result.currency, result.amount], [currency, amount], snippet)
  }
  assert.equal(detect({ subject: 'Invoice #502', snippet: '$4' }).amount, 4)
})

test('rejects unsupported, ambiguous and malformed amounts without guessing a currency', () => {
  for (const snippet of ['19.99', 'TRY', 'CAD 12.89', 'Try 30 days', '12.34.56 TL', '$100.9999', '99999999999999999 EUR']) {
    const result = detect({ snippet })
    assert.deepEqual([result.currency, result.amount], [null, null], snippet)
  }
})

test('resolves relative days against the message, validates dates and preserves local calendar days', () => {
  for (const [subject, expected] of [
    ['Trial ends in 3 days', '2027-01-01'], ['Your trial ends tomorrow', '2026-12-30'],
    ['Deneme süreniz 3 gün içinde sona eriyor', '2027-01-01'],
    ['Aboneliğiniz 14 Ocak’ta yenilenecek', '2027-01-14'],
    ['Yenileme tarihi 11 Şubat 2027', '2027-02-11'],
    ['Subscription renewal 31.01.2027', '2027-01-31'],
    ['Subscription renews on 2027-01-01', '2027-01-01'],
    ['Trial ends on February 29th, 2028', '2028-02-29'],
    ['Subscription renewal 31.02.2027', null], ['Trial ends 2027-02-29', null],
    ['Subscription renewal for USD 19.30', null], ['Invoice 2026-12-29', null],
    ['Invoice due 2027-01-05', '2027-01-05'],
  ]) assert.equal(detect({ subject }).eventDate, expected, subject)
  assert.equal(detect({ subject: 'Trial ends in 4 days', date: 'invalid' }).eventDate, null)
  assert.equal(detect({ subject: 'Trial ends January 12', date: null }).eventDate, null)
  assert.equal(detect({ subject: 'Trial ends 2027-01-12', date: null }).eventDate, '2027-01-12')
  assert.equal(detect({ subject: 'Subscription renewal 04/06/2027' }, { locale: 'tr' }).eventDate, '2027-06-04')
  assert.equal(detect({ subject: 'Subscription renewal 04/06/2027' }).eventDate, '2027-04-06')
  assert.equal(detect({ subject: 'Trial started 2026-12-11 and ends 2027-01-11' }).eventDate, '2027-01-11')
})

test('identity includes UID validity, folder, kind and normalized vendor, including missing UID fallback', () => {
  const items = scanReceiptRadar([
    preview, { ...preview, id: 14, mailbox: 'inbox', name: 'KUZEY' },
    { ...preview, uid_validity: 3 }, { ...preview, mailbox: 'Archive' },
    { ...preview, name: 'South' }, { ...preview, subject: 'Trial ends tomorrow' },
    { ...preview, id: null }, { ...preview, id: null }, { ...preview, id: null, snippet: 'other' },
  ])
  assert.equal(items.length, 7)
  assert.equal(new Set(items.map(item => item.id)).size, 7)
  assert.equal(items[0].mail, preview)
})

test('dismissals survive reload per account without writing message contents, and tolerate unavailable storage', t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original)
    else delete globalThis.localStorage
  })
  const storage = new Map()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
  })
  const mail = { ...preview, id: null, snippet: 'private details' }
  const [item] = scanReceiptRadar([mail])
  dismissRadarItem(1, item.id)
  const [key, stored] = [...storage][0]
  assert.doesNotMatch(stored, /Kuzey|private|Invoice/i)
  assert.deepEqual(scanReceiptRadar([mail], { dismissed: readRadarDismissals('1') }), [])
  assert.equal(scanReceiptRadar([mail], { dismissed: readRadarDismissals(2) }).length, 1)
  storage.set(key, 'invalid JSON')
  assert.equal(readRadarDismissals(1).size, 0)
  storage.set(key, '{}')
  assert.equal(readRadarDismissals(1).size, 0)
  dismissRadarItem(null, item.id)
  assert.equal(storage.size, 1)
  Object.defineProperty(globalThis, 'localStorage', { get() { throw Error('blocked') } })
  const dismissed = dismissRadarItem(1, item.id)
  assert.deepEqual(scanReceiptRadar([mail], { dismissed }), [])
})

test('spend uses integer cents, receipt dates, and separate currency totals excluding future charges', () => {
  const items = scanReceiptRadar([
    { ...preview, id: 1, snippet: '$0.1' }, { ...preview, id: 2, snippet: '0.20 USD' },
    { ...preview, id: 3, snippet: '€19.99', date: '2025-12-01' },
    { ...preview, id: 4, snippet: '30 TL', date: null }, { ...preview, id: 5, snippet: '£0' },
    { ...preview, id: 6, subject: 'Subscription renewal $80' },
    { ...preview, id: 7, subject: 'Trial ends tomorrow €8' }, preview,
  ])
  assert.deepEqual(summarizeReceiptSpend(items, '2026-12'), [
    { currency: 'USD', monthly: 0.3, total: 0.3 }, { currency: 'EUR', monthly: 0, total: 19.99 },
    { currency: 'TRY', monthly: 0, total: 30 }, { currency: 'GBP', monthly: 0, total: 0 },
  ])
})

test('Todo payload has a date-only reminder three local calendar days before the event', () => {
  const now = new Date(2026, 11, 28, 23, 59)
  const item = detect({ subject: 'Trial ends 2027-01-02', snippet: 'Sensitive info. $12.50' })
  assert.deepEqual(buildRadarTask(item, now), {
    uid: '', listId: null, title: 'Kuzey — Trial ends 2027-01-02', notes: '2027-01-02\n12.50 USD',
    due: '2026-12-30', hasDueTime: false, priority: 'none', completed: false, starred: false, subtasks: [],
  })
  assert.equal(buildRadarTask(detect({ subject: 'Subscription renewal 2028-03-03' }), now).due, '2028-02-29')
  assert.equal(buildRadarTask(detect({ subject: 'Subscription renewal 2027-03-16' }), now).due, '2027-03-13')
  assert.equal(buildRadarTask(detect({ subject: 'Trial ends 2026-12-29' }), now).due, '2026-12-28')
  assert.equal(buildRadarTask(detect({}), now).due, '2026-12-28')
})
