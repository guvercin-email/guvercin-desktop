import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getSearchSuggestions, parseSearchQuery } from './searchQuery.js'

const defaults = { scope: 'all', mailboxes: [], readStatus: 'all', hasAttachments: false }
const mail = {
    name: 'Ada Yılmaz', address: 'ada@example.org', recipient_to: 'Ali', subject: 'Şifre sıfırla',
    seen: false, flagged: true, content_type: 'multipart/mixed; boundary=test', mailbox: 'Team A',
    size: 5242881, date: '2024-02-29T00:00:00Z', plain_body: 'teslim tutanağı',
}

test('maps positive fields to search-advanced and tests real preview fields locally', () => {
    const query = parseSearchQuery('FROM:"Ada Yılmaz" to:ali subject:"sifre sifirla" has:attachment IS:UNREAD '
        + 'folder:"Team A" after:2024-02-29 before:2024-03-01 is:starred larger:5m smaller:1G')
    assert.deepEqual(query.diagnostics, [])
    assert.deepEqual(query.payload, {
        scope: 'mailboxes', mailboxes: ['Team A'], from: 'Ada Yılmaz', to: 'ali', subject: 'sifre sifirla',
        dateStart: '2024-02-29', dateEnd: '2024-02-29', readStatus: 'unread', hasAttachments: true,
    })
    assert.deepEqual(query.positiveTerms, [])
    assert.equal(query.matches(mail), true)
    for (const change of [{ name: '' }, { seen: true }, { flagged: false }, { mailbox: 'Team ABC' },
        { recipient_to: '' }, { subject: '' }, { content_type: 'text/plain' }]) {
        assert.equal(query.matches({ ...mail, ...change }), false)
    }
    assert.equal(query.postFilter({ flagged: true, size: mail.size }), true)
    assert.equal(query.postFilter({ ...mail, flagged: false }), false)
})

test('quoted operators, escaped quotes and backslashes survive v1 serialization as literals', () => {
    const raw = String.raw`📬 İ "from:ali" -from:"a \"quoted\" \\ name" -"has:attachment" text:"teslim tutanağı"`
    const query = parseSearchQuery(raw)
    const [, , literal, sender] = query.tokens
    assert.equal(literal.kind, 'text')
    assert.equal(literal.start, '📬 İ '.length)
    assert.equal(literal.value, 'from:ali')
    assert.equal(sender.negated, true)
    assert.equal(sender.value, 'a "quoted" \\ name')
    assert.equal(raw.slice(sender.valueStart, sender.valueEnd), String.raw`"a \"quoted\" \\ name"`)
    assert.equal(query.payload.from, undefined)
    assert.deepEqual(query.positiveTerms, ['📬', 'İ', 'from:ali', 'teslim tutanağı'])
    assert.equal(query.payload.keywords, String.raw`"📬" "İ" "from:ali" NOT from:"a \"quoted\" \\ name" NOT "has:attachment" text:"teslim tutanağı"`)
    assert.equal(query.postFilter, null)
    assert.equal(parseSearchQuery('"from:ali"').matches({ from: 'ali' }), false)
    assert.equal(parseSearchQuery('"from:ali"').matches({ subject: 'from:ali' }), true)
})

test('keeps plain searches as a single phrase and treats unknown prefixes as text', () => {
    const query = parseSearchQuery('  teslim tutanagi  ')
    assert.deepEqual(query.payload, { ...defaults, keywords: 'teslim tutanagi' })
    assert.deepEqual(query.positiveTerms, ['teslim tutanagi'])
    assert.equal(query.matches(mail), true)
    assert.equal(query.matches({ subject: 'teslim', body: 'tutanağı' }), false)
    assert.deepEqual(parseSearchQuery('https://example.org').positiveTerms, ['https://example.org'])
    assert.deepEqual(parseSearchQuery('   ').payload, defaults)
})

test('retains v1 NOT > AND > OR, aliases, repeated fields and positive term polarity', () => {
    const query = parseSearchQuery('from:ali OR NOT -text:teslim AND -folder:spam NOT body')
    assert.deepEqual(query.positiveTerms, ['teslim'])
    assert.equal(query.payload.keywords, 'from:"ali" OR text:"teslim" NOT in:"spam" NOT "body"')
    assert.equal(query.matches(mail), true)
    assert.equal(query.matches({ ...mail, mailbox: 'spam' }), false)
    assert.equal(query.matches({ address: 'ali', mailbox: 'spam' }), true)
    assert.deepEqual(parseSearchQuery('from:ada from:org -is:read').payload,
        { ...defaults, from: 'ada', keywords: 'from:"org" NOT is:"read"' })
    assert.equal(parseSearchQuery('cc:bob in:"Team A" has:attachment').matches({
        mailbox: 'Team A', preview: {}, content: { cc: 'Bob', attachments: [{}] },
    }), true)
})

test('local alternatives never become mandatory remote constraints', () => {
    const query = parseSearchQuery('from:other OR is:starred')
    assert.deepEqual(query.payload, defaults)
    assert.equal(query.postFilter(mail), true)
    assert.equal(query.postFilter({ from: 'other' }), true)
    assert.equal(query.postFilter({ ...mail, flagged: false }), false)
})

test('uses UTC date boundaries including leap days, with exclusive before', () => {
    const query = parseSearchQuery('after:2024-02-29 before:2024-03-01')
    assert.equal(query.matches({ date_ms: Date.UTC(2024, 1, 29) }), true)
    assert.equal(query.matches({ date: '2024-02-29T00:00:00+01:00' }), false)
    assert.equal(query.matches({ date: '2024-02-29T23:59:59-01:00' }), false)
    assert.equal(query.matches({ date: '2024-03-01' }), false)
    assert.equal(parseSearchQuery('before:2026-01-01').payload.dateEnd, '2025-12-31')
})

test('compares whole message bytes strictly in base 1024, up to signed i64', () => {
    const sizes = [5242879, 5242880, 5242881].map(size_bytes => ({ size_bytes }))
    assert.deepEqual(sizes.map(parseSearchQuery('larger:5M').matches), [false, false, true])
    assert.deepEqual(sizes.map(parseSearchQuery('smaller:5120k').matches), [true, false, false])
    assert.equal(parseSearchQuery('smaller:9223372036854775807').matches({ size: '9223372036854775806' }), true)
    for (const size of [undefined, null, 0, -1, NaN, 1.5]) {
        assert.equal(parseSearchQuery('-larger:1').matches({ size }), false)
        assert.equal(parseSearchQuery('NOT smaller:1g').postFilter({ size }), false)
    }
})

test('diagnostics include UTF-16 ranges and prevent executing malformed searches', () => {
    for (const [input, code] of [
        ['from:', 'missingValue'], ['to:" "', 'missingValue'], ['"open', 'unclosedQuote'],
        ['is:no', 'invalidValue'], ['has:file', 'invalidValue'], ['before:2023-02-29', 'invalidDate'],
        ['after:2024-2-1', 'invalidDate'], ['AND', 'missingTerm'],
        ...['0', '01', '-1', '1.5m', '1gb', '9223372036854775808', '8589934592g'].map(size => ['larger:' + size, 'invalidSize']),
    ]) {
        const query = parseSearchQuery('🕊️ ' + input)
        assert.deepEqual(query.diagnostics[0], { code, start: '🕊️ '.length, end: query.raw.length })
        assert.equal(query.payload, null)
        assert.equal(query.matches(mail), false)
        assert.deepEqual(query.positiveTerms, [])
    }
})

test('caps input at 64 tokens and handles v1 NOT expansion without losing local checks', () => {
    assert.equal(parseSearchQuery('x '.repeat(64)).diagnostics.length, 0)
    assert.equal(parseSearchQuery('x '.repeat(65)).diagnostics[0].code, 'tooManyTokens')
    const query = parseSearchQuery('-from:sue '.repeat(33) + 'larger:5m')
    assert.deepEqual(query.payload, defaults)
    assert.equal(query.postFilter(mail), true)
    assert.equal(query.postFilter({ ...mail, size: 10 }), false)
    assert.equal(query.postFilter({ ...mail, name: 'sue' }), false)
})

function hints(raw, options, caret) {
    return getSearchSuggestions(parseSearchQuery(raw), caret, options)
}

test('autocomplete uses caret offsets, preserves negation, ignores quoted literals and bounds lists', () => {
    assert.deepEqual(hints('📬 -frozz is:read', {}, '📬 -fro'.length),
        [{ start: 3, end: 9, text: '-from:', complete: false }])
    assert.deepEqual(hints('"from:a"', { contacts: ['ali'] }), [])
    assert.deepEqual(hints('"fro'), [])
    assert.equal(hints('').length, 8)
    assert.equal(hints('from:', { contacts: Array.from({ length: 12 }, (_, i) => String(i)) }).length, 8)
})

test('value hints are local, deduplicated, safely quoted and filtered', () => {
    assert.equal(hints('has:a')[0].text, 'has:attachment')
    assert.equal(hints('-is:st')[0].text, '-is:starred')
    assert.equal(hints('before:', { today: '2026-12-30' })[0].text, 'before:2026-12-30')
    assert.equal(hints('larger:5')[0].text, 'larger:5m')
    assert.equal(hints('from:isi', { contacts: [{ name: 'Işık', email: 'a@example.org' }] })[0].text, 'from:a@example.org')
    const folder = 'Team "A" \\ 2026'
    const values = hints('folder:"te', { folders: ['INBOX', folder, folder, 'team\nother'] })
    assert.equal(values.length, 1)
    assert.deepEqual(parseSearchQuery(values[0].text).payload.mailboxes, [folder])
})
