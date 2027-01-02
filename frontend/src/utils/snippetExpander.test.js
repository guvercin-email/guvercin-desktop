import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAX_IMPORT_BYTES,
  SHORTCUT_MAX_LENGTH,
  SNIPPET_VARIABLES,
  STARTER_SNIPPETS,
  applySnippetExpansion,
  detectSlashTrigger,
  duplicateSnippetRecord,
  expandSnippetBody,
  exportSnippetsJson,
  importSnippetsJson,
  matchSnippets,
  normalizeSnippetTags,
  validateSnippetShortcut,
} from './snippetExpander.js'

test('detectSlashTrigger detects active /shortcut at start or after whitespace', () => {
  assert.deepEqual(detectSlashTrigger('/intro', 6), {
    start: 0,
    end: 6,
    raw: '/intro',
    query: 'intro',
  })
  assert.deepEqual(detectSlashTrigger('/', 1), {
    start: 0,
    end: 1,
    raw: '/',
    query: '',
  })
  assert.deepEqual(detectSlashTrigger('Hello /follow-up_2', 18), {
    start: 6,
    end: 18,
    raw: '/follow-up_2',
    query: 'follow-up_2',
  })
  assert.deepEqual(detectSlashTrigger('Line 1\n/Thanks', 14), {
    start: 7,
    end: 14,
    raw: '/Thanks',
    query: 'thanks',
  })
  assert.deepEqual(detectSlashTrigger('Hello /intro world', 12), {
    start: 6,
    end: 12,
    raw: '/intro',
    query: 'intro',
  })
})

test('detectSlashTrigger ignores URLs, paths, comments, and invalid cursor positions', () => {
  assert.equal(detectSlashTrigger('https://foo/bar', 15), null)
  assert.equal(detectSlashTrigger('https://foo/bar', 11), null)
  assert.equal(detectSlashTrigger('Visit http://example.org/intro now', 30), null)
  assert.equal(detectSlashTrigger('foo/bar', 7), null)
  assert.equal(detectSlashTrigger('//comment', 9), null)
  assert.equal(detectSlashTrigger('/etc/hosts', 10), null)
  assert.equal(detectSlashTrigger('Hi /foo.bar', 11), null)
  assert.equal(detectSlashTrigger('Hi /' + 'a'.repeat(SHORTCUT_MAX_LENGTH + 1), 4 + SHORTCUT_MAX_LENGTH + 1), null)
  assert.equal(detectSlashTrigger('/intro', 0), null)
  assert.equal(detectSlashTrigger('/intro', -1), null)
  assert.equal(detectSlashTrigger('/intro', 99), null)
  assert.equal(detectSlashTrigger('/intro', 2.5), null)
  assert.equal(detectSlashTrigger(null, 1), null)
})

test('matchSnippets ranks by exact shortcut, prefix, title/tag, substring, and usageCount', () => {
  const snippets = [
    { id: '1', shortcut: 'my-follow', title: 'Other', tags: [], usageCount: 50 },
    { id: '2', shortcut: 'follow-up', title: 'Follow-up note', tags: ['work'], usageCount: 3 },
    { id: '3', shortcut: 'follow', title: 'Base follow', tags: [], usageCount: 1 },
    { id: '4', shortcut: 'follow-quick', title: 'Fast check', tags: [], usageCount: 10 },
    { id: '5', shortcut: 'ping', title: 'Follow team', tags: ['urgent'], usageCount: 20 },
    { id: '6', shortcut: 'nudge', title: 'Gentle check', tags: ['follow'], usageCount: 5 },
    { id: '7', shortcut: 'unrelated', title: 'Invoice', tags: ['billing'], usageCount: 99 },
  ]

  const result = matchSnippets(snippets, '/follow')
  assert.deepEqual(
    result.map((item) => item.shortcut),
    ['follow', 'follow-quick', 'follow-up', 'ping', 'nudge', 'my-follow'],
  )

  const allByUsage = matchSnippets(snippets, '')
  assert.deepEqual(
    allByUsage.map((item) => item.shortcut),
    ['unrelated', 'my-follow', 'ping', 'follow-quick', 'nudge', 'follow-up', 'follow'],
  )

  const byTag = matchSnippets(snippets, 'billing')
  assert.deepEqual(byTag.map((item) => item.shortcut), ['unrelated'])
  assert.deepEqual(matchSnippets([], 'follow'), [])
})

test('expandSnippetBody expands all safe variables and computes exact cursorOffset', () => {
  const body = [
    'Hi {{recipientFirstName}} ({{recipientEmail}}),',
    'Re: {{subject}} — {{today}} -> {{tomorrow}}',
    'Note: {{cursor}}Thanks!',
    'Best, {{senderName}}',
  ].join('\n')

  const expanded = expandSnippetBody(body, {
    recipientFirstName: 'Ada',
    recipientEmail: 'ada@example.org',
    senderName: 'Deniz',
    subject: 'v0.10.0 release',
    now: new Date(2026, 11, 31, 15, 30, 0),
  })

  const expected = [
    'Hi Ada (ada@example.org),',
    'Re: v0.10.0 release — 2026-12-31 -> 2027-01-01',
    'Note: Thanks!',
    'Best, Deniz',
  ].join('\n')

  assert.equal(expanded.text, expected)
  assert.equal(expanded.text.slice(0, expanded.cursorOffset), [
    'Hi Ada (ada@example.org),',
    'Re: v0.10.0 release — 2026-12-31 -> 2027-01-01',
    'Note: ',
  ].join('\n'))
  assert.equal(expanded.text.slice(expanded.cursorOffset), 'Thanks!\nBest, Deniz')
})

test('expandSnippetBody parses mailbox context, supports spaces, keeps first cursor, and blocks re-expansion', () => {
  const withMailbox = expandSnippetBody('Hi {{ recipientFirstName }} <{{ recipientEmail }}> {{ cursor }}and {{cursor}}done', {
    recipient: '"Lovelace, Ada" <ada@example.org>',
    sender: { displayName: 'Deniz' },
  })
  assert.equal(withMailbox.text, 'Hi Ada <ada@example.org> and done')
  assert.equal(withMailbox.text.slice(0, withMailbox.cursorOffset), 'Hi Ada <ada@example.org> ')

  const noCursor = expandSnippetBody('Hello {{senderName}}', { senderName: 'Deniz' })
  assert.deepEqual(noCursor, { text: 'Hello Deniz', cursorOffset: 11 })

  const injected = expandSnippetBody('Hi {{recipientFirstName}} — {{unknown}} {{__proto__}} {{constructor}}', {
    recipientFirstName: '{{cursor}} $& {{senderName}}',
    senderName: 'SECRET',
  })
  assert.equal(
    injected.text,
    'Hi {{cursor}} $& {{senderName}} — {{unknown}} {{__proto__}} {{constructor}}',
  )
  assert.equal(injected.cursorOffset, injected.text.length)
})

test('applySnippetExpansion replaces the active /query span cleanly and positions the caret', () => {
  const text = 'Hello /intro, see you soon!'
  const cursorPos = 12
  const trigger = detectSlashTrigger(text, cursorPos)
  assert.ok(trigger)

  const expanded = expandSnippetBody('{{recipientFirstName}} ({{cursor}})', {
    recipientFirstName: 'Ada',
  })
  const applied = applySnippetExpansion(text, cursorPos, trigger, expanded)

  assert.equal(applied.nextText, 'Hello Ada (), see you soon!')
  assert.equal(applied.nextCursorPos, 11)
  assert.equal(applied.nextText.slice(0, applied.nextCursorPos), 'Hello Ada (')
  assert.equal(applied.nextText.slice(applied.nextCursorPos), '), see you soon!')

  assert.deepEqual(applySnippetExpansion(text, 5, null, expanded), {
    nextText: text,
    nextCursorPos: 5,
  })
})

test('validateSnippetShortcut enforces format, length 2..32, and duplicate rejection', () => {
  const existing = [{ id: 'a', shortcut: 'intro' }, { id: 'b', shortcut: 'follow-up_1' }]

  assert.equal(validateSnippetShortcut('thanks', existing).valid, true)
  assert.equal(validateSnippetShortcut('ab', existing).valid, true)
  assert.equal(validateSnippetShortcut('a'.repeat(32), existing).valid, true)

  assert.equal(validateSnippetShortcut('', existing).error, 'required')
  assert.equal(validateSnippetShortcut('   ', existing).error, 'required')
  assert.equal(validateSnippetShortcut('a', existing).error, 'too_short')
  assert.equal(validateSnippetShortcut('a'.repeat(33), existing).error, 'too_long')
  assert.equal(validateSnippetShortcut('Intro', existing).error, 'invalid_chars')
  assert.equal(validateSnippetShortcut('my snippet', existing).error, 'invalid_chars')
  assert.equal(validateSnippetShortcut('/intro', existing).error, 'invalid_chars')
  assert.equal(validateSnippetShortcut('intro.1', existing).error, 'invalid_chars')

  assert.equal(validateSnippetShortcut('intro', existing).error, 'duplicate')
  assert.equal(validateSnippetShortcut('intro', existing, 'a').valid, true)
  assert.equal(validateSnippetShortcut('intro', ['intro']).error, 'duplicate')
})

test('tags, duplicate record, and JSON export/import round-trip safely with lowercase guvercin brand', () => {
  assert.deepEqual(normalizeSnippetTags(' Work, follow-up, work , , Outreach '), ['work', 'follow-up', 'outreach'])

  const copy1 = duplicateSnippetRecord(STARTER_SNIPPETS[0], STARTER_SNIPPETS)
  assert.equal(copy1.shortcut, 'intro-copy')
  const copy2 = duplicateSnippetRecord(STARTER_SNIPPETS[0], [...STARTER_SNIPPETS, copy1])
  assert.equal(copy2.shortcut, 'intro-copy-2')

  const json = exportSnippetsJson(STARTER_SNIPPETS)
  const parsed = JSON.parse(json)
  assert.equal(parsed.app, 'guvercin')
  assert.equal(parsed.version, 1)
  assert.equal(parsed.snippets.length, STARTER_SNIPPETS.length)
  assert.equal(SNIPPET_VARIABLES.length, 7)

  const mergeSame = importSnippetsJson(json, STARTER_SNIPPETS, { mode: 'merge' })
  assert.equal(mergeSame.ok, false)
  assert.equal(mergeSame.skipped, STARTER_SNIPPETS.length)

  const incoming = JSON.stringify({
    app: 'guvercin',
    version: 1,
    snippets: [
      { shortcut: 'intro', title: 'Duplicate', body: 'Should skip' },
      { shortcut: 'status', title: 'Status update', body: 'Update for {{today}}', tags: ['team'] },
      { shortcut: 'BAD!', title: 'Invalid', body: 'Nope' },
    ],
  })
  const merged = importSnippetsJson(incoming, STARTER_SNIPPETS, { mode: 'merge' })
  assert.equal(merged.ok, true)
  assert.equal(merged.imported, 1)
  assert.equal(merged.skipped, 2)
  assert.equal(merged.nextSnippets.length, STARTER_SNIPPETS.length + 1)

  const replaced = importSnippetsJson(incoming, STARTER_SNIPPETS, { mode: 'replace' })
  assert.equal(replaced.ok, true)
  assert.equal(replaced.imported, 2)
  assert.equal(replaced.skipped, 1)
  assert.equal(replaced.nextSnippets.length, 2)

  assert.equal(importSnippetsJson('{bad json', []).error, 'invalid_json')
  assert.equal(importSnippetsJson('{"foo": 1}', []).error, 'invalid_format')
  assert.equal(importSnippetsJson('x'.repeat(MAX_IMPORT_BYTES + 1), []).error, 'too_large')
})
