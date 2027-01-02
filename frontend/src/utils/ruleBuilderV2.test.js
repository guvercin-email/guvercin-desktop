import assert from 'node:assert/strict'
import test from 'node:test'
import { dryRunRule, evaluateRule, validateRule } from './ruleBuilderV2.js'

const MB = 1024 * 1024
const mail = {
  id: '42',
  name: 'Jane Doe',
  address: 'Jane@Work.Example',
  recipient_to: '"Smith, Sam" <sam@example.org>, alerts@work.example',
  subject: 'Quarterly report',
  size: 2 * MB,
  content_type: 'multipart/mixed; boundary=parts',
}
const subject = { field: 'subject', operator: 'contains', value: 'report' }
const domain = { field: 'domain', operator: 'equals', value: 'work.example' }
const rule = { name: 'Reports', logic: 'AND', conditions: [domain, subject], actions: [{ type: 'star' }] }
const matches = (condition, message = mail) => evaluateRule({ conditions: [condition] }, message)

for (const [operator, yes, no] of [
  ['contains', 'TERLY RE', '.*'],
  ['equals', ' quarterly REPORT ', 'quarterly'],
  ['starts_with', 'quar', 'report'],
  ['ends_with', 'PORT', 'quarterly'],
  ['not_contains', 'memo', 'Report'],
]) {
  test(`${operator} is literal, case insensitive and trims the search value`, () => {
    assert.equal(matches({ ...subject, operator, value: yes }), true)
    assert.equal(matches({ ...subject, operator, value: no }), false)
  })
}

test('from matches the sender name or address and domain only examines the address', () => {
  const from = { field: 'from', operator: 'equals', value: 'jane@work.example' }
  assert.equal(matches(from), true)
  assert.equal(matches({ ...from, value: 'JANE DOE' }), true)
  assert.equal(matches(domain), true)
  assert.equal(matches(domain, { from: 'Jane <jane@WORK.EXAMPLE>' }), true)
  assert.equal(matches(from, { from: { name: 'Jane', address: mail.address } }), true)
  assert.equal(matches(domain, { sender: 'jane@work.example.org' }), false)
  assert.equal(matches(domain, { address: 'work.example' }), false)
  assert.equal(matches(domain, { name: 'jane@work.example', address: 'jane@elsewhere.org' }), false)
})

test('to evaluates individual recipients and negates across the whole list', () => {
  const to = { field: 'to', operator: 'equals', value: 'SAM@EXAMPLE.ORG' }
  assert.equal(matches(to), true)
  assert.equal(matches(to, { to: ['other@example.org', { address: 'sam@example.org' }] }), true)
  assert.equal(matches({ ...to, operator: 'starts_with', value: 'alerts@' }), true)
  assert.equal(matches({ ...to, operator: 'not_contains', value: 'sam@' }), false)
  assert.equal(matches({ ...to, operator: 'not_contains', value: 'elsewhere' }), true)
})

test('attachment predicates use cached metadata and fall back to the list MIME type', () => {
  const attached = { field: 'has_attachment', operator: 'equals', value: true }
  assert.equal(matches(attached), true)
  assert.equal(matches(attached, { has_attachments: true }), true)
  assert.equal(matches(attached, { hasAttachments: true }), true)
  assert.equal(matches(attached, { attachments: [{ name: 'doc' }] }), true)
  assert.equal(matches(attached, { ...mail, attachments: [] }), false)
  assert.equal(matches(attached, { ...mail, has_attachments: false }), false)
  assert.equal(matches({ ...attached, value: false }, { content_type: 'text/plain' }), true)
})

test('larger than uses a strict byte boundary and supports fractional MB', () => {
  const large = { field: 'larger_than_mb', value: 2 }
  assert.equal(matches(large), false)
  assert.equal(matches(large, { size: 2 * MB + 1 }), true)
  assert.equal(matches({ ...large, value: '0.5' }, { size_bytes: MB }), true)
  assert.equal(matches(large, { estimated_bytes: 3 * MB }), true)
  assert.equal(matches(large, {}), false)
  assert.equal(matches(large, { size: Infinity }), false)
})

test('AND requires all rows, OR counts a message once even when both match', () => {
  const cache = [
    mail,
    { ...mail, id: '43', subject: 'Memo' },
    { ...mail, id: '44', address: 'a@other.example' },
    { ...mail, id: '45', subject: 'Memo', address: 'a@other.example' },
  ]
  assert.deepEqual(dryRunRule(rule, cache), {
    matchCount: 1,
    sampleMatches: [{ id: '42', subject: mail.subject, sender: mail.address }],
  })
  const preview = dryRunRule({ ...rule, logic: 'OR' }, cache)
  assert.equal(preview.matchCount, 3)
  assert.deepEqual(preview.sampleMatches.map(({ id }) => id), ['42', '43', '44'])
})

test('preview is independent of actions and name, counts all matches and copies just five samples', () => {
  const draft = Object.freeze({ conditions: Object.freeze([Object.freeze(domain)]) })
  const cache = Object.freeze(Array.from({ length: 20 }, (_, id) =>
    Object.freeze({ id, sender: mail.address, subject: String(id), body: 'private', seen: false })))
  const preview = dryRunRule(draft, cache)
  assert.equal(preview.matchCount, 20)
  assert.deepEqual(preview.sampleMatches, cache.slice(0, 5).map(({ id, subject, sender }) => ({ id, subject, sender })))
  preview.sampleMatches[0].subject = 'changed'
  assert.equal(cache[0].subject, '0')
  assert.equal(dryRunRule(draft, cache).sampleMatches[0].subject, '0')
})

test('empty caches, malformed entries and missing subjects are safe', () => {
  for (const cache of [null, {}, undefined, [], [null, false]]) {
    assert.deepEqual(dryRunRule(rule, cache), { matchCount: 0, sampleMatches: [] })
  }
  assert.deepEqual(dryRunRule({ conditions: [domain] }, [{ uid: 7, from: { address: mail.address } }]),
    { matchCount: 1, sampleMatches: [{ id: 7, subject: '', sender: mail.address }] })
})

test('validates the name, group and selected actions independently', () => {
  assert.deepEqual(validateRule(rule), { valid: true, errors: [] })
  assert.equal(validateRule(null).errors.length, 3)
  for (const patch of [
    { name: ' \t ' }, { name: 1 }, { conditions: [] }, { logic: 'XOR' },
    { actions: [] }, { actions: Array(1) }, { actions: null }, { actions: [null] }, { actions: [{ type: 'delete' }] },
    { actions: [{ type: 'star' }, { type: 'move_to_folder', folder: ' ' }] },
    { actions: [{ type: 'add_label' }] },
  ]) {
    assert.equal(validateRule({ ...rule, ...patch }).valid, false, JSON.stringify(patch))
  }
})

test('all six actions can be combined and a dry run never applies them', () => {
  const actions = [
    { type: 'move_to_folder', folder: 'Finance' }, { type: 'add_label', label: 'Reports' },
    { type: 'mark_read' }, { type: 'star' }, { type: 'archive' }, { type: 'skip_inbox' },
  ]
  const draft = Object.freeze({ ...rule, actions: Object.freeze(actions.map(Object.freeze)) })
  const cached = Object.freeze({ ...mail, labels: Object.freeze([]), seen: false, flagged: false })
  assert.equal(validateRule(draft).valid, true)
  assert.equal(dryRunRule(draft, Object.freeze([cached])).matchCount, 1)
  assert.deepEqual(cached, { ...mail, labels: [], seen: false, flagged: false })
})

test('empty or invalid groups never match, even when an OR sibling would match', () => {
  const badRows = [
    null, {}, { ...subject, field: 'body' }, { ...subject, operator: 'toString' },
    { ...subject, value: '  ' }, { ...subject, value: null },
    { field: 'has_attachment', value: 'false' }, { field: 'has_attachment', operator: 'contains', value: true },
    ...[0, -1, ' ', null, true, NaN, Infinity, 'five'].map((value) => ({ field: 'larger_than_mb', value })),
  ]
  for (const draft of [null, {}, { ...rule, conditions: [] }, { ...rule, conditions: Array(1) }, { ...rule, logic: 'XOR' },
    ...badRows.map((bad) => ({ ...rule, logic: 'OR', conditions: [domain, bad] }))]) {
    assert.equal(validateRule(draft).valid, false)
    assert.equal(evaluateRule(draft, mail), false)
    assert.deepEqual(dryRunRule(draft, [mail]), { matchCount: 0, sampleMatches: [] })
  }
})
