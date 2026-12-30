import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MAX_PACK_BYTES, STARTER_PACKS, exportRulePack, validateRulePack } from './rulePacks.js'

const star = { type: 'star' }
const rule = { name: 'Review', expression: 'subject:"review requested"', actions: [star] }
const snippet = { name: 'Follow up', plain: 'Hello {name},\nSee you on {date}.', shortcut: '/follow' }
const pack = { format: 'guvercin-pack-v1', rules: [rule], snippets: [snippet] }
const read = patch => validateRulePack(JSON.stringify({ ...pack, ...patch }))
const rejectRule = patch => assert.throws(() => read({ rules: [{ ...rule, ...patch }] }), TypeError)
const rejectSnippet = patch => assert.throws(() => read({ snippets: [{ ...snippet, ...patch }] }), TypeError)

test('export projects account DTOs to plain portable data and preserves originals', () => {
  const input = {
    accountId: 94231,
    rules: [{
      ...rule, id: 9021, account_id: 94231, position: 48, enabled: true, created_at: 'private',
      name: 'Review jo+1@work.example', stop_processing: true,
      expression: 'from:"İpek@iş.example" AND to:me@local cc:team@work.example',
      actions: [
        { type: 'add_label', label: 'For user@server.org', id: 82 },
        { type: 'move_to_folder', folder: 'Private/Clients', accountId: 94231 },
        { type: 'mark_read', uid: 'private' },
      ],
    }],
    snippets: [
      { kind: 'signature', name: 'private', plain: 'Signature' },
      {
        ...snippet, id: 123, kind: 'template', accountId: 94231, html: '<img src="private">',
        name: 'To maïl@example.org', subject: 'Contact <me@example.net>',
        plain: 'Write to İpek@iş.example, or another+test@example.org\nThanks {name}!',
        shortcut: 'user@example.test',
      },
    ],
  }
  const original = structuredClone(input)
  const json = exportRulePack(input)
  assert.deepEqual(input, original)
  assert.doesNotMatch(json, /@|private|signature|account|enabled|position|created_at|html|\bid\b|\buid\b|94231/i)
  assert.deepEqual(JSON.parse(json), {
    format: pack.format,
    rules: [{
      name: 'Review [email]', expression: 'from:{{manager}} AND to:{{me}} cc:{{me}}', stop_processing: true,
      actions: [
        { type: 'add_label', label: 'For [email]' },
        { type: 'move_to_folder', folder: '{{target}}' }, { type: 'mark_read' },
      ],
    }],
    snippets: [{
      name: 'To [email]', subject: 'Contact [email]', shortcut: null,
      plain: 'Write to [email], or [email]\nThanks {name}!',
    }],
  })
  assert.equal(exportRulePack(validateRulePack(json)), json)
})

test('export fails closed for unsupported rules, empty packs, HTML-only templates and residual private data', () => {
  for (const input of [
    {}, { snippets: [{ ...snippet, kind: 'signature' }] },
    { rules: [{ ...rule, actions: [{ type: 'delete' }] }] },
    { rules: [{ ...rule, expression: 'in:Private' }] },
    { snippets: [{ ...snippet, html: '<b>private</b>', plain: '' }] },
    { snippets: [{ ...snippet, plain: 'Call +90 (555) 000 00 00' }] },
    { snippets: [{ ...snippet, subject: 'me%40mail.example' }] },
    { snippets: [{ ...snippet, plain: 'Account ID: 85' }] },
    { rules: [{ ...rule, name: 'bbe5ac7f-a4f7-4da7-88bd-87d821f411bc' }] },
  ]) assert.throws(() => exportRulePack(input))
})

test('every rule is explicitly disabled, templates are plain and no input data is mutated', () => {
  const rules = [true, false, undefined].map((enabled, i) => ({ ...rule, name: String(i), enabled }))
  const result = read({ rules })
  assert.deepEqual(result.rules.map(item => item.enabled), [false, false, false])
  assert.equal(rules[0].enabled, true)
  assert.equal(result.rules[0].stop_processing, false)
  assert.deepEqual(result.snippets, [{ ...snippet, kind: 'template', subject: '', html: '' }])
  assert.equal(read({ rules: [] }).snippets.length, 1)
  assert.equal(read({ snippets: [] }).rules.length, 1)
})

test('malformed, ambiguous and unversioned inputs fail without reflecting raw JSON', () => {
  const json = JSON.stringify(pack)
  for (const input of [
    null, pack, '', 'null', '[]', '42', '{', json + 'private', json + json,
    json.replace('"name"', '"name":"private","n\\u0061me"'),
    json.replace('"rules"', '"rules":[],"rules"'),
    json.replace('"type"', '"__proto__":{},"type"'),
    json.replace('"type"', '"type":"delete","type"'),
    '['.repeat(13000) + ']'.repeat(13000),
  ]) assert.throws(() => validateRulePack(input), { name: 'TypeError', message: 'Invalid rule pack' })
  for (const patch of [
    { format: 'guvercin-pack-v2' }, { format: undefined }, { accountId: null }, { rules: {} },
    { snippets: undefined }, { rules: [], snippets: [] }, { rules: [null] }, { snippets: ['x'] },
    { constructor: 'x' }, { prototype: {} }, { token: 'secret' },
  ]) assert.throws(() => read(patch), TypeError)
  const plain = 'A "quoted" key: "name" [ ] ' + '['.repeat(20)
  assert.equal(read({ snippets: [{ ...snippet, plain }] }).snippets[0].plain, plain)
})

test('UTF-8 byte limits count non-ASCII accurately and include whitespace', () => {
  const raw = JSON.stringify({ ...pack, snippets: [{ ...snippet, plain: 'ş'.repeat(1000) }] })
  const exact = raw + ' '.repeat(256 * 1024 - Buffer.byteLength(raw))
  assert.equal(MAX_PACK_BYTES, 256 * 1024)
  assert.doesNotThrow(() => validateRulePack(exact))
  assert.throws(() => validateRulePack(exact + ' '), RangeError)
  assert.throws(() => exportRulePack({ snippets: [{ ...snippet, plain: 'ş'.repeat(131072) }] }), RangeError)
  assert.doesNotThrow(() => read({ rules: [{ ...rule, expression: 'ş'.repeat(1024) }] }))
  rejectRule({ expression: 'ş'.repeat(1025) })
})

test('enforces per-kind item limits, action bounds, names and unique shortcuts', () => {
  const rows = (item, length) => Array.from({ length }, (_, i) => ({ ...item, name: String(i), shortcut: undefined }))
  const rules = rows(rule, 100)
  const snippets = rows(snippet, 100)
  assert.equal(read({ rules, snippets }).rules.length, 100)
  assert.throws(() => read({ rules: [...rules, rule] }))
  assert.throws(() => read({ snippets: [...snippets, snippet] }))
  assert.throws(() => read({ rules: [rule, rule] }))
  assert.throws(() => read({ snippets: [snippet, { ...snippet, name: 'Other' }] }))
  assert.throws(() => read({ snippets: [snippet, { ...snippet, shortcut: null }] }))
  assert.doesNotThrow(() => read({ rules: [{ ...rule, name: '🕊'.repeat(100), actions: Array(16).fill(star) }] }))
  for (const actions of [[], {}, null, [null], Array(17).fill(star)]) rejectRule({ actions })
})

test('unknown metadata and malformed fields are rejected at every level, including the last item', () => {
  for (const patch of [
    { id: 1 }, { account_id: 7 }, { position: 0 }, { created_at: null }, { enabled: 1 },
    { enabled: 'true' }, { stop_processing: null }, { stop_processing: 0 }, { expression: 3 },
  ]) rejectRule(patch)
  for (const patch of [
    { html: '' }, { kind: 'signature' }, { id: 1 }, { accountId: 2 }, { subject: null },
    { subject: 'a'.repeat(999) }, { plain: '' }, { plain: [] }, { plain: '{{manager}}' },
    { shortcut: '' }, { shortcut: '../path' }, { shortcut: 'two words' }, { shortcut: 3 },
  ]) rejectSnippet(patch)
  for (const name of [' ', 'x'.repeat(101), [], null, 1, undefined]) {
    rejectRule({ name })
    rejectSnippet({ name })
  }
  assert.throws(() => read({ rules: [rule, { ...rule, name: 'Last', token: true }] }))
})

test('the action allowlist requires exact tagged fields', () => {
  for (const action of [
    {}, { type: 'delete' }, { type: 'forward' }, { type: 'exec' }, { type: 'archive' },
    { type: 'constructor' }, { type: 'star', enabled: false }, { type: 'mark_read', label: 'x' },
    { type: 'move_to_folder', folder: '/secret' }, { type: 'move_to_folder', folder: 'x{{target}}' },
    { type: 'add_label', folder: 'Archive' }, { type: 'add_label', label: ' ' },
    { type: 'add_label', label: '{{me}}' }, { type: 'add_label', label: 'A', id: 3 },
  ]) rejectRule({ actions: [star, action] })
})

test('only well-formed portable expressions and whole address slots pass', () => {
  for (const expression of [
    ' ', 'from:', 'from:"unfinished', 'OR hello', 'subject:x AND', 'to:{{me}} OR AND test',
    'subject:{{manager}}', 'from:prefix{{me}}', 'to:{{target}}', 'from:{{other}}',
    'is:bad', 'has:bad', 'after:2026-02-29', 'before:tomorrow', 'a '.repeat(65), 'foo:bar',
  ]) rejectRule({ expression })
  for (const expression of [
    'after:2024-02-29 NOT is:read', 'has:attachment in:INBOX', 'plain phrase',
    'from:{{manager}} AND to:{{me}} OR subject:"release plan"',
  ]) assert.equal(read({ rules: [{ ...rule, expression }] }).rules[0].expression, expression)
})

test('controls, direction overrides, HTML, links, paths and PII fail in nested text too', () => {
  for (const value of [
    'x\x00', 'x\u202e', 'x\u2066', 'x\u200b', '\ud800', '<img src=x>', '<b>test</b>',
    'file:secret', 'javascript:alert(1)', 'https://example.org', 'www.example.org',
    '/tmp/doc', 'C:\\tmp', 'me@work', 'x＠mail.test', '+1 212 555 0123', 'api_key=secret',
  ]) {
    rejectRule({ name: value })
    rejectRule({ expression: value })
    rejectRule({ actions: [{ type: 'add_label', label: value }] })
    rejectSnippet({ subject: value })
    rejectSnippet({ plain: value })
  }
  rejectSnippet({ subject: 'First\nBcc: hidden' })
  assert.doesNotThrow(() => read({ snippets: [{ ...snippet, plain: 'مرحباً\r\n{name}' }] }))
})

test('each starter uses the file boundary and returns fresh, paused records', () => {
  assert.deepEqual(STARTER_PACKS.map(item => item.name), ['Developer', 'Freelancer', 'Calm Newsletters'])
  for (const { json } of STARTER_PACKS) {
    const { rules, snippets } = validateRulePack(json)
    assert.ok(rules.length && snippets.length)
    assert.ok(rules.every(item => item.enabled === false))
    rules[0].enabled = true
    assert.equal(validateRulePack(json).rules[0].enabled, false)
  }
  assert.deepEqual(validateRulePack(STARTER_PACKS[2].json).rules[0].actions, [
    { type: 'add_label', label: 'Newsletters' }, { type: 'move_to_folder', folder: 'Archive' },
  ])
})
