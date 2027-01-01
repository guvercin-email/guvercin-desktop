import test from 'node:test'
import assert from 'node:assert/strict'
import { buildPaletteIndex, searchCommandPalette } from './commandPaletteV2.js'

const commands = [
    { id: 'compose', label: 'New Mail', shortcut: 'Ctrl+N', keywords: ['oluştur'] },
    { id: 'section-mail', label: 'Mail' },
    { id: 'section-calendar', label: 'Calendar' },
    { id: 'section-contacts', label: 'Contacts' },
    { id: 'section-todo', label: 'Tasks' },
    { id: 'theme', label: 'Toggle theme', category: 'Appearance' },
]

function keys(index, query, options) {
    return searchCommandPalette(index, query, options).flatMap(({ items }) => items.map(({ key }) => key))
}

test('searches all six modules, preserving the original record and its module even for shared IDs', () => {
    const sources = {
        mail: [{ id: 7, subject: 'Deniz', address: 'deniz@example.test' }],
        events: [{ id: 7, card: { title: 'Deniz meeting', start: '2027-01-02' } }],
        contacts: [{ id: 7, card: { displayName: 'Deniz Yılmaz' } }],
        tasks: [{ id: 7, card: { title: 'Call Deniz' } }],
        smartViews: [{ id: 7, name: 'From Deniz' }],
        commands: [{ id: 7, label: 'Email Deniz' }],
    }
    const sections = searchCommandPalette(buildPaletteIndex(sources), 'deniz')
    assert.deepEqual(sections.map(({ id }) => id), ['mail', 'calendar', 'contacts', 'tasks', 'smartViews', 'commands'])
    for (const { id, items } of sections) {
        assert.equal(items.length, 1)
        assert.equal(items[0].kind, id)
        assert.equal(items[0].key, 7)
        assert.equal(items[0].source, sources[id === 'calendar' ? 'events' : id][0])
        assert.ok(items[0].title.includes('Deniz'))
    }
    assert.equal(sections[0].items[0].snippet, 'deniz@example.test')
})

test('folds dotted and dotless I, Turkish accents, decomposed text and case in either direction', () => {
    const index = buildPaletteIndex({ contacts: [
        { id: 1, name: 'Işık İpek' },
        { id: 2, name: 'Çiğdem Öztürk' },
        { id: 3, name: 'sogut' },
    ] })
    for (const query of ['ışık', 'ISIK', 'isik', 'ipek', 'I\u0307PEK', 'ışık   İpek']) {
        assert.deepEqual(keys(index, query), [1])
    }
    assert.deepEqual(keys(index, 'cigdem ozturk'), [2])
    assert.deepEqual(keys(index, 'SÖĞÜT'), [3])
})

test('ranks exact, prefix, Unicode word boundary, substring and fuzzy subsequence in descending tiers', () => {
    const subjects = ['C-a-l', 'öcal', 're: calendar', 'Calendar', 'Cal', 'local / call', 'lac']
    const index = buildPaletteIndex({ mail: subjects.map((subject) => ({ id: subject, subject })) })
    const [{ items }] = searchCommandPalette(index, 'cal', { limit: 10 })
    assert.deepEqual(items.map((item) => item.title), ['Cal', 'Calendar', 're: calendar', 'local / call', 'öcal', 'C-a-l'])
    const scores = items.map(({ score }) => score)
    assert.ok(scores[0] > scores[1] && scores[1] > scores[2])
    assert.equal(scores[2], scores[3])
    assert.ok(scores[3] > scores[4] && scores[4] > scores[5])
})

test('ranks groups by their best hit, caps each independently after scoring and keeps equal scores stable', () => {
    const index = buildPaletteIndex({
        tasks: ['big budget', 'budget review', 'budget draft', 'budget copy'].map((title) => ({ id: title, title })),
        contacts: ['Budget One', 'Budget Two', 'Budget Three', 'Budget Four', 'Budget'].map((name) => ({ id: name, name })),
    })
    assert.deepEqual(keys(index, 'budget'), ['Budget', 'Budget One', 'Budget Two', 'budget review', 'budget draft', 'budget copy'])
    assert.deepEqual(keys(index, 'budget', { limit: 1 }), ['Budget', 'budget review'])
    assert.deepEqual(keys(index, 'budget', { limit: 0 }), [])
})

test('all tokens must match, including across different fields of local previews and cards', () => {
    const index = buildPaletteIndex({
        mail: [{ id: 'mail', subject: 'Invoice', from: { name: 'Güneş', address: 'info@example.test' }, preview_snippet: 'Bakiye' }],
        events: [{ id: 'event', card: { title: 'Review', location: 'Ankara', attendees: [{ name: 'Özge', email: 'oz@example.test' }] } }],
        contacts: [{ id: 'contact', card: { name: { first: 'Ada', last: 'Öz' }, emails: [{ value: 'ada@work.test' }, { value: 'home@example.test' }], organization: { company: 'Çınar' } } }],
        tasks: [{ id: 'task', card: { title: 'Finish', notes: 'tasarım' } }, { id: 'other', title: 'Plan', description: 'launch' }],
        smartViews: [{ id: 'view', label: 'Unpaid', keywords: ['ödeme'] }],
        commands,
    })
    for (const [query, key] of [
        ['gunes    bakiye info@', 'mail'], ['ozge ankara oz@', 'event'], ['cinar home@ ada', 'contact'],
        ['finish tasarim', 'task'], ['launch', 'other'], ['odeme', 'view'], ['appearance', 'theme'],
    ]) {
        assert.deepEqual(keys(index, query), [key])
    }
    assert.deepEqual(keys(index, 'ankara bakiye'), [])
})

test('only a leading > limits results to commands, including a bare > and fuzzy keyword searches', () => {
    const index = buildPaletteIndex({ commands, mail: [{ id: 'message', subject: 'New Mail > work' }] })
    assert.deepEqual(keys(index, '  >  '), ['compose', 'section-mail', 'section-calendar'])
    assert.deepEqual(keys(index, ' >mail'), ['section-mail', 'compose'])
    assert.deepEqual(keys(index, '> olstr'), ['compose'])
    assert.deepEqual(keys(index, '>work'), [])
    assert.deepEqual(keys(index, 'mail > work'), ['message'])
    assert.deepEqual(keys(index, 'olustur'), ['compose'])
})

test('empty query resolves recent IDs against current commands, deduplicates, caps and offers quick jumps', () => {
    const index = buildPaletteIndex({ commands, tasks: [{ title: 'Private' }] })
    const options = { recentIds: ['removed', 'section-mail', 'section-mail', 'compose', 'theme'], limit: 2 }
    const sections = searchCommandPalette(index, '   ', options)
    assert.deepEqual(sections.map(({ id }) => id), ['recent', 'quickJumps'])
    assert.deepEqual(keys(index, '', options), ['section-mail', 'compose', 'section-calendar', 'section-contacts'])
    assert.deepEqual(keys(index, ''), ['section-mail', 'section-calendar', 'section-contacts'])
    assert.deepEqual(keys(buildPaletteIndex({ commands: [commands[0], { id: 'files', label: 'Files', quickJump: true }] }), ''), ['files'])
    assert.deepEqual(keys(buildPaletteIndex({ commands: [commands[0]] }), ''), ['compose'])
})

test('keeps explicit account boundaries and excludes private or non-searchable fields', () => {
    const index = buildPaletteIndex({
        accountId: 2,
        mail: [
            { id: 1, account_id: 1, subject: 'Other mailbox' },
            { id: 2, accountId: '2', subject: 'My mailbox', body: 'classified' },
        ],
        contacts: [{ id: 3, card: { displayName: 'Alice', personal: { notes: 'classified' } } }],
        smartViews: [{ id: 4, name: 'Sales', query: { text: 'classified' } }],
    })
    assert.deepEqual(keys(index, 'mailbox'), [2])
    assert.deepEqual(keys(index, 'classified'), [])
})

test('no results for empty or malformed sources, no mutation or command execution while searching', () => {
    const action = Object.freeze({ id: 'safe', label: 'Stable', onSelect: () => assert.fail('executed') })
    const index = buildPaletteIndex({ commands: Object.freeze([null, {}, action]), mail: 'broken', contacts: [{ emails: [null] }] })
    assert.deepEqual(keys(index, '>stable'), ['safe'])
    assert.deepEqual(keys(index, 'missing'), [])
    assert.deepEqual(keys(buildPaletteIndex(), ''), [])
    assert.deepEqual(keys(buildPaletteIndex(), '>'), [])
})
