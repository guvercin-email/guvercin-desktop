import assert from 'node:assert/strict'
import test from 'node:test'
import { emptyTask } from './todoApi.js'
import {
  buildTaskFromActionItem, exportMeetingNoteMarkdown, loadMeetingNote, meetingNoteKey, saveMeetingNote,
} from './meetingNotes.js'

const event = Object.freeze({
  calendarId: 27, uid: 'review@work', title: 'Review', start: '2026-12-30T23:45', end: '2026-12-31T01:00',
  description: 'Public invitation', attendees: [{ email: 'guest@example.org' }],
})
const item = { id: 'a1', text: 'Publish results', done: false, linkedTaskId: null }
const note = { agenda: 'Private agenda', decisions: 'Approved', actionItems: [item] }
const empty = { agenda: '', decisions: '', actionItems: [] }

function memoryStorage() {
  const data = new Map()
  return {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key),
  }
}

test('notes are scoped to account, calendar, exact UID and original occurrence', () => {
  const storage = memoryStorage()
  const occurrence = { ...event, occurrenceStart: 0 }
  saveMeetingNote(1, occurrence, note, storage)
  assert.deepEqual(loadMeetingNote('1', { ...occurrence, calendarId: '27' }, storage), note)
  assert.deepEqual(loadMeetingNote(2, occurrence, storage), empty)
  for (const other of [event, { calendarId: 7 }, { uid: 'Review@work' }, { occurrenceStart: 1 }]) {
    assert.deepEqual(loadMeetingNote(1, { ...event, ...other }, storage), empty)
  }
  assert.notEqual(
    meetingNoteKey(1, { ...event, uid: 'x:y', occurrenceStart: 'z' }),
    meetingNoteKey(1, { ...event, uid: 'x', occurrenceStart: 'y:z' }),
  )
})

test('moving a meeting preserves its key and an instance never falls back to its series', () => {
  const original = { isRecurring: true, card: event, instanceKey: '123@1798640000000', startMs: 1798640000000 }
  const moved = { ...original, card: { ...event, start: '2027-01-01' }, startMs: 1798800000000 }
  assert.equal(meetingNoteKey(3, original), meetingNoteKey(3, moved))
  assert.equal(meetingNoteKey(3, moved), meetingNoteKey(3, { ...event, occurrenceStart: 1798640000000 }))
  assert.notEqual(meetingNoteKey(3, original), meetingNoteKey(3, event))
  assert.equal(meetingNoteKey(3, { ...moved, isRecurring: false }), meetingNoteKey(3, event))
  assert.equal(meetingNoteKey(3, { ...moved, instanceKey: 'broken' }), null)
  assert.equal(buildTaskFromActionItem(moved, item).due, '2027-01-01')
})

test('missing account or event identity never targets a shared default bucket', () => {
  const storage = memoryStorage()
  for (const [account, card] of [[null, event], ['', event], [0, event], [-1, event], [1, null], [1, { uid: 'x' }], [1, { ...event, uid: ' ' }]]) {
    assert.equal(loadMeetingNote(account, card, storage), null)
    assert.throws(() => saveMeetingNote(account, card, note, storage), TypeError)
  }
})

test('storage projects note fields, keeps links, and removes empty notes without editing invitations', () => {
  const storage = memoryStorage()
  const linked = { ...item, done: true, linkedTaskId: 99 }
  const before = JSON.stringify(event)
  saveMeetingNote(1, event, { ...note, ...event, actionItems: [{ ...linked, metadata: 'ignore' }] }, storage)
  const key = meetingNoteKey(1, event)
  assert.deepEqual(JSON.parse(storage.getItem(key)), { ...note, actionItems: [linked] })
  const copy = loadMeetingNote(1, event, storage)
  copy.actionItems[0].text = 'changed'
  assert.deepEqual(loadMeetingNote(1, event, storage).actionItems, [linked])
  assert.equal(JSON.stringify(event), before)
  saveMeetingNote(1, event, empty, storage)
  assert.equal(storage.getItem(key), null)
})

test('corrupt records and denied storage fail closed, write errors propagate for retry', () => {
  const storage = memoryStorage()
  const key = meetingNoteKey(1, event)
  for (const raw of ['{', 'null', '[]', '{"agenda":24}', '{"actionItems":{}}', '{"actionItems":[null]}']) {
    storage.setItem(key, raw)
    assert.equal(loadMeetingNote(1, event, storage), null)
    assert.equal(storage.getItem(key), raw)
  }
  function denied() { throw new Error('blocked') }
  assert.equal(loadMeetingNote(1, event, { getItem: denied }), null)
  assert.throws(() => saveMeetingNote(1, event, note, { setItem: denied }), /blocked/)
})

test('reject duplicate or malformed rows, enforce UTF-8 and row limits before replacing a note', () => {
  const storage = memoryStorage()
  const save = data => saveMeetingNote(1, event, data, storage)
  const rows = Array.from({ length: 200 }, (_, id) => ({ ...item, id }))
  save({ actionItems: rows })
  assert.throws(() => save({ actionItems: [...rows, item] }), RangeError)
  for (const invalid of [item, { id: 'b', text: ' ' }, { ...item, id: 'b', done: 'false' }, { ...item, id: 'b', linkedTaskId: {} }]) {
    assert.throws(() => save({ actionItems: [item, invalid] }), TypeError)
  }
  const agenda = 'ü'.repeat(32768)
  save({ agenda })
  assert.throws(() => save({ agenda, decisions: 'x' }), RangeError)
  assert.throws(() => save({ agenda, actionItems: [item] }), RangeError)
  assert.deepEqual(loadMeetingNote(1, event, storage), { ...empty, agenda })
})

test('a Todo card carries just the requested line, local day and structured event reference', () => {
  const instance = { card: event, isRecurring: true, instanceKey: '7@12000' }
  const task = buildTaskFromActionItem(instance, Object.freeze({ ...item, text: '  Follow up  ', done: true, ...note }))
  assert.deepEqual(task, {
    ...emptyTask(), title: 'Follow up', due: '2026-12-30', completed: true,
    sourceEvent: { calendarId: 27, uid: 'review@work', occurrenceStart: 12000 },
  })
  assert.equal(buildTaskFromActionItem({ ...event, start: '2028-02-29' }, item).due, '2028-02-29')
  assert.equal(buildTaskFromActionItem({ ...event, start: '2027-02-29' }, item).due, '')
  assert.equal(buildTaskFromActionItem({ ...event, start: '', occurrenceStart: 0 }, item).due, '1970-01-01')
  assert.equal(buildTaskFromActionItem(event, item).sourceEvent.occurrenceStart, null)
})

test('no task for a linked, empty or missing action, or an unidentified event', () => {
  for (const linkedTaskId of [0, 42, 'task-1']) {
    assert.equal(buildTaskFromActionItem(event, { ...item, linkedTaskId }), null)
  }
  assert.equal(buildTaskFromActionItem(event, { text: '  ' }), null)
  assert.equal(buildTaskFromActionItem(event, null), null)
  assert.equal(buildTaskFromActionItem(null, item), null)
})

test('Markdown exports only the title, day, populated sections and plain checklist', () => {
  const completed = { ...item, id: 'b2', done: true, text: 'Review budget', linkedTaskId: 123 }
  assert.equal(exportMeetingNoteMarkdown(event, { ...note, actionItems: [item, completed] }), [
    '# Review', '2026-12-30', '## Agenda', 'Private agenda', '## Decisions', 'Approved',
    '## Action Items', '- [ ] Publish results\n- [x] Review budget',
  ].join('\n\n'))
  assert.equal(exportMeetingNoteMarkdown({}, empty), '# Meeting notes')
  assert.equal(exportMeetingNoteMarkdown({}, { agenda: '  ', decisions: 'Yes' }, key => key.toUpperCase()),
    '# MEETING NOTES\n\n## DECISIONS\n\nYes')
})

test('Markdown treats untrusted markup, pasted headings and multiline action text as text', () => {
  const output = exportMeetingNoteMarkdown({ title: 'Planning\r\n# New' }, {
    agenda: '<img>\r\n![image](file)\r\n- list', actionItems: [{ text: 'Do\n# later' }],
  })
  assert.equal(output, [
    '# Planning \\# New', '## Agenda', '\\<img\\>\n!\\[image\\](file)\n\\- list', '## Action Items', '- [ ] Do \\# later',
  ].join('\n\n'))
})
