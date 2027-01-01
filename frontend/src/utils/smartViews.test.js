import test from 'node:test'
import assert from 'node:assert/strict'
import {
  STARTER_VIEWS, countSmartView, deleteSmartView, evaluateSmartView, loadSmartViews,
  saveSmartView, setSmartViewPinned, validateSmartView,
} from './smartViews.js'

const now = Date.UTC(2026, 11, 30, 15)
const day = 86400000
const limit = 5 * 1024 ** 2
const mail = Object.freeze({
  id: '1', mailbox: 'INBOX', uid_validity: 42, name: 'Ada Yılmaz', address: 'ada@example.org',
  recipient_to: 'Research Team <team@example.org>', subject: 'İletişim "planı"',
  seen: false, flagged: true, content_type: 'multipart/mixed; boundary=abc',
  size: limit + 1, preview_snippet: 'Signed delivery note', date: new Date(now - day).toISOString(),
})
const read = { ...mail, id: '2', size: limit, seen: true }
const past = { id: '3', date_ms: now - 10 * day, seen: false }
const matches = (query, mails = [mail]) => evaluateSmartView({ query }, mails, now).items

test('starters have stable identities and exact queries, with live totals and unread counts', () => {
  assert.deepEqual(STARTER_VIEWS.map(({ name, query }) => [name, query]), [
    ['Unread this week', 'is:unread newer:7d'],
    ['Large attachments', 'has:attachment larger:5m'],
    ['Starred', 'is:starred'],
    ['Action needed', 'is:unread is:starred'],
  ])
  const cache = Object.freeze([mail, read, past])
  const counts = STARTER_VIEWS.map((view) => {
    const { items, ...stats } = evaluateSmartView(view, cache, now)
    assert.deepEqual(countSmartView(view.query, cache, now), stats)
    assert.equal(items[0], mail)
    return [stats.total, stats.unread]
  })
  assert.deepEqual(counts, [[1, 1], [1, 1], [2, 1], [1, 1]])
  assert.deepEqual(matches('is:starred', [read, mail]), [read, mail])
  assert.deepEqual(matches('is:starred is:unread', [read]), [])
})

test('field scopes, implicit AND, accent folding, escaped quotes and literal operators', () => {
  assert.deepEqual(matches('FROM:"ada yilmaz" to:TEAM subject:"iletisim \\"planı\\""'), [mail])
  assert.deepEqual(matches('from:@example.org "delivery note" has:attachment'), [mail])
  assert.deepEqual(matches('from:team'), [])
  assert.deepEqual(matches('to:ada'), [])
  assert.deepEqual(matches('subject:"delivery note"'), [])
  assert.deepEqual(matches('"from:ada"'), [])
  const literal = { body: 'from:ada' }
  assert.deepEqual(matches('"from:ada"', [literal]), [literal])
  assert.deepEqual(matches('signed note'), [])
  assert.deepEqual(matches('"signed" "note"'), [mail])
  assert.deepEqual(matches('".*"', [mail, { body: '.*' }]), [{ body: '.*' }])
})

test('raw cache columns and alternate mail flags are supported', () => {
  const row = { sender_name: 'Ada', sender_address: 'a@b.org', recipient_to: 'Ben',
    plain_body: 'Important memo', size_bytes: 9999, has_attachments: 1, seen: 0, flagged: 1 }
  assert.deepEqual(matches('from:ada to:ben "important memo" is:starred is:unread larger:1k has:attachment', [row]), [row])
  const item = { from: 'Ada', to: 'Ben', starred: true, unread: false, attachments: [{}] }
  assert.deepEqual(countSmartView('from:Ada to:Ben is:starred has:attachment', [item]), { total: 1, unread: 0, valid: true })
  assert.deepEqual(matches('is:unread', [null, undefined, {}, item]), [{}])
  assert.deepEqual(matches('is:starred', null), [])
})

test('size compares the whole message, strictly above a binary threshold', () => {
  const sizes = [limit - 1, limit, limit + 1].map((size) => ({ size }))
  for (const q of ['larger:5M', 'larger:5120k', 'larger:5242880']) {
    assert.deepEqual(matches(q, sizes), [sizes[2]])
  }
  assert.deepEqual(matches('larger:1g', [{ size: 2 ** 30 }]), [])
  assert.deepEqual(matches('NOT larger:5m', [...sizes, {}, { size: 0 }]), sizes.slice(0, 2))
  assert.equal(countSmartView('larger:9223372036854775807', []).valid, true)
  assert.deepEqual(matches('has:attachment larger:5m', [{ attachments: [{ size: limit + 1 }] }]), [])
})

test('age windows share an inclusive lower bound, exclude unknown dates and advance with time', () => {
  const edge = { date_ms: now - 7 * day }
  const older = { date: edge.date_ms - 1 }
  const cache = [edge, older, { date: 'invalid' }, { date_ms: 0 }, {}]
  assert.deepEqual(matches('newer:7d', cache), [edge])
  assert.deepEqual(matches('older:1W', cache), [older])
  assert.equal(countSmartView('newer:168h', cache, now + 1).total, 0)
  assert.deepEqual(matches('newer:2w older:7d', cache), [older])
})

test('NOT binds before AND, and AND before OR', () => {
  assert.deepEqual(matches('subject:iletisim OR is:unread AND NOT is:starred', [read, past]), [read, past])
  assert.deepEqual(matches('is:starred NOT is:unread', [mail, read, past]), [read])
})

test('invalid expressions fail closed even if only one OR branch is malformed', () => {
  for (const query of [null, 42, '', ' ', '""', 'from:', 'from:" "', 'unknown:value', 'is:other',
    'has:body', 'subject:"open', '"ok"tail', 'subject:a"b', 'is:unread OR from:', 'AND bye',
    'newer:0d', 'older:3', 'newer:-2d', 'older:999999999999999d', 'larger:0', 'larger:03k',
    'larger:1.5m', 'larger:3mb', 'larger:9223372036854775808', 'larger:9999999999999G',
    'from:a NOT', 'a\0b', 'is:unread '.repeat(65)]) {
    assert.deepEqual(evaluateSmartView({ query }, [mail], now), { valid: false, total: 0, unread: 0, items: [] }, String(query))
  }
  assert.equal(countSmartView('is:unread '.repeat(64), [mail], now).total, 1)
})

const draft = { name: 'Research', query: 'from:ada' }

test('name limit counts Unicode characters and query limit counts UTF-8 bytes', () => {
  const valid = { name: '📬'.repeat(100), query: 'é'.repeat(8192) }
  assert.equal(validateSmartView(valid), null)
  assert.equal(validateSmartView({ ...valid, query: valid.query + 'a' }), 'query')
  for (const name of ['', '  ', 42, 'a\nb', 'a\u202eb', valid.name + 'a']) {
    assert.equal(validateSmartView({ ...draft, name }), 'name')
  }
  assert.equal(validateSmartView({ ...draft, name: ' STARRED ' }), 'duplicate')
})

function storage(t) {
  const rows = new Map()
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key) => rows.get(key) ?? null,
    setItem: (key, value) => rows.set(key, value),
  } })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original)
    else delete globalThis.localStorage
  })
  return rows
}

test('custom edits preserve identity, pin and position and never cross accounts', (t) => {
  const rows = storage(t)
  const created = saveSmartView(7, { name: ' Research ', query: ' from:ada ', mails: [mail] }).at(-1)
  assert.deepEqual(created, { ...draft, id: created.id, sortOrder: 4, pinned: false })
  assert.ok(created.id)
  setSmartViewPinned('7', created.id, true)
  saveSmartView(7, { ...created, name: 'Work', query: 'subject:plan' })
  assert.deepEqual(loadSmartViews(7)[0], { ...created, name: 'Work', query: 'subject:plan', pinned: true })
  assert.deepEqual(loadSmartViews(8), STARTER_VIEWS)
  assert.throws(() => deleteSmartView(8, created.id))
  assert.equal(rows.size, 1)
  assert.ok(![...rows.values()][0].includes(mail.address))
  deleteSmartView(7, created.id)
  assert.deepEqual(loadSmartViews(7), STARTER_VIEWS)
})

test('starters only store layout options and sorting is stable across pin changes', (t) => {
  const rows = storage(t)
  setSmartViewPinned(1, 'action-needed', true)
  setSmartViewPinned(1, 'starred', true)
  assert.deepEqual(loadSmartViews(1).map((x) => x.sortOrder), [2, 3, 0, 1])
  assert.ok(![...rows.values()][0].includes('query'))
  assert.throws(() => deleteSmartView(1, 'starred'))
  assert.throws(() => saveSmartView(1, { ...draft, id: 'starred' }))
  assert.throws(() => setSmartViewPinned(1, 'starred', 'false'))
  setSmartViewPinned(1, 'starred', false)
  assert.equal(loadSmartViews(1)[0].id, 'action-needed')
  assert.deepEqual(loadSmartViews(2), STARTER_VIEWS)
})

test('rejects invalid writes, conflicting names, stale edits and missing accounts', (t) => {
  const rows = storage(t)
  const saved = saveSmartView('a', draft)
  const snapshot = [...rows]
  for (const invalid of [draft, { ...draft, name: 'RESEARCH' }, { ...draft, name: '' },
    { name: 'B', query: 'from:' }, { name: 'B', query: 'a'.repeat(16385) }, { ...draft, id: 'gone', name: 'B' }]) {
    assert.throws(() => saveSmartView('a', invalid))
  }
  for (const id of [null, '', '  ', undefined, {}]) assert.throws(() => saveSmartView(id, draft))
  assert.deepEqual([...rows], snapshot)
  assert.deepEqual(loadSmartViews('a'), saved)
})

test('corrupt or unavailable storage cannot replace starters or silently lose data', (t) => {
  const rows = storage(t)
  saveSmartView(1, draft)
  const [key, value] = [...rows][0]
  const data = JSON.parse(value)
  rows.set(key, JSON.stringify([null, { ...data[0], ...draft }, ...data, data.at(-1), { ...data.at(-1), id: 'bad', name: '' }]))
  const views = loadSmartViews(1)
  assert.equal(views.length, 5)
  assert.deepEqual(views[0], STARTER_VIEWS[0])
  rows.set(key, '{')
  assert.deepEqual(loadSmartViews(1), STARTER_VIEWS)
  assert.throws(() => saveSmartView(1, draft))
  assert.equal(rows.get(key), '{')
  localStorage.getItem = () => { throw new Error('unavailable') }
  assert.deepEqual(loadSmartViews(1), STARTER_VIEWS)
  assert.throws(() => setSmartViewPinned(1, 'starred', true))
})
