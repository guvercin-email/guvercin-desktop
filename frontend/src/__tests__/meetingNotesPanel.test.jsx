// @vitest-environment jsdom
import { act } from 'react'
import { expect, test, vi } from 'vitest'
import MeetingNotesPanel from '../components/MeetingNotesPanel.jsx'
import { loadMeetingNote, meetingNoteKey, saveMeetingNote } from '../utils/meetingNotes.js'
import { button, changeValue, click, deferred, render } from './render.jsx'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key, vars) => key.replace('{{name}}', vars?.name) }),
}))

const event = Object.freeze({
  calendarId: 5, uid: 'weekly', occurrenceStart: 1800000000000,
  title: 'Budget', start: '2027-01-15T09:00', description: 'Public description',
})

const mount = (props = {}) => render(<MeetingNotesPanel accountId={1} event={event} {...props} />)
const agenda = () => document.querySelectorAll('textarea')[0]
const decisions = () => document.querySelectorAll('textarea')[1]
const newItem = () => document.querySelector('input[type="text"]')
const checkbox = () => document.querySelector('input[type="checkbox"]')
const status = () => document.querySelector('[role="status"]').textContent
const read = () => loadMeetingNote(1, event)
const type = (field, value) => act(async () => changeValue(field, value))

async function add(text) {
  await type(newItem(), text)
  await click('Add')
}

test('labels, local-only notice, editable fields and separate drafts by account and occurrence', async () => {
  await mount()
  const region = document.querySelector('section')
  expect(document.getElementById(region.getAttribute('aria-labelledby')).textContent).toBe('Meeting notes')
  expect(region.textContent).toContain('Local only — not shared with attendees')
  expect(agenda().labels[0].textContent).toBe('Agenda')
  expect(decisions().labels[0].textContent).toBe('Decisions')
  expect(newItem().getAttribute('aria-label')).toBe('New action item')
  expect(newItem().dir).toBe('auto')
  await type(agenda(), 'Costs')
  await type(decisions(), 'Approved')
  await type(newItem(), 'Unsubmitted action')
  await mount({ accountId: 2 })
  expect(agenda().value).toBe('')
  expect(decisions().value).toBe('')
  expect(newItem().value).toBe('')
  await type(agenda(), 'Other account')
  await mount({ event: { ...event, occurrenceStart: event.occurrenceStart + 1 } })
  expect(agenda().value).toBe('')
  await mount()
  expect(agenda().value).toBe('Costs')
  expect(decisions().value).toBe('Approved')
  expect(event.description).toBe('Public description')
  expect(loadMeetingNote(2, event).agenda).toBe('Other account')
})

test('Enter adds once, skips IME composition and blank input, and focus returns after deletion', async () => {
  await mount()
  await type(newItem(), '   ')
  expect(button('Add').disabled).toBe(true)
  await type(newItem(), '  اكتب التقرير  ')
  const enter = isComposing => new KeyboardEvent('keydown', { key: 'Enter', isComposing, bubbles: true, cancelable: true })
  await act(async () => newItem().dispatchEvent(enter(true)))
  expect(checkbox()).toBeNull()
  const key = enter(false)
  await act(async () => newItem().dispatchEvent(key))
  expect(key.defaultPrevented).toBe(true)
  expect(document.activeElement).toBe(newItem())
  expect(newItem().value).toBe('')
  expect(checkbox().labels[0].textContent).toBe('اكتب التقرير')
  expect(button('Create task').disabled).toBe(true)
  expect(button('Delete').getAttribute('aria-label')).toBe('Delete اكتب التقرير')
  await act(async () => checkbox().click())
  expect(read().actionItems).toEqual([{ id: expect.any(String), text: 'اكتب التقرير', done: true, linkedTaskId: null }])
  await click('Delete')
  expect(document.activeElement).toBe(newItem())
  expect(read().actionItems).toEqual([])
  expect(localStorage.length).toBe(0)
})

test('double clicks create one task and keep concurrent edits, with a durable link after reopening', async () => {
  const task = deferred()
  const onCreateTask = vi.fn(() => task.promise)
  await mount({ onCreateTask })
  await type(agenda(), 'Private agenda')
  await add('Send report')
  const create = button('Create task')
  expect(document.getElementById(create.getAttribute('aria-describedby')).textContent).toBe('Send report')
  await act(async () => { create.click(); create.click() })
  expect(onCreateTask).toHaveBeenCalledTimes(1)
  expect(onCreateTask).toHaveBeenCalledWith(expect.objectContaining({
    title: 'Send report', due: '2027-01-15', notes: '',
    sourceEvent: { calendarId: 5, uid: 'weekly', occurrenceStart: event.occurrenceStart },
  }))
  expect(JSON.stringify(onCreateTask.mock.calls)).not.toMatch(/Private agenda|Public description/)
  expect(create.getAttribute('aria-busy')).toBe('true')
  expect(button('Delete').disabled).toBe(true)
  await type(decisions(), 'Decision made while waiting')
  await act(async () => checkbox().click())
  await add('Other item')
  await act(async () => task.resolve({ id: 15 }))
  expect(read().decisions).toBe('Decision made while waiting')
  expect(read().actionItems).toMatchObject([{ done: true, linkedTaskId: 15 }, { linkedTaskId: null }])
  expect(status()).toBe('Task added')
  await render(null)
  await mount({ onCreateTask })
  expect(button('Task linked').getAttribute('aria-disabled')).toBe('true')
  await click('Task linked')
  expect(onCreateTask).toHaveBeenCalledTimes(1)
})

test('late task completion updates only the original account, even with identical line IDs', async () => {
  const task = deferred()
  const onCreateTask = vi.fn(() => task.promise)
  await mount({ onCreateTask })
  await add('Follow up')
  saveMeetingNote(2, event, read())
  await click('Create task')
  await mount({ accountId: 2, onCreateTask })
  await type(agenda(), 'Second account')
  await act(async () => task.resolve('task-abc'))
  expect(agenda().value).toBe('Second account')
  expect(button('Create task').getAttribute('aria-disabled')).toBe('false')
  expect(loadMeetingNote(2, event).actionItems[0].linkedTaskId).toBeNull()
  expect(read().actionItems[0].linkedTaskId).toBe('task-abc')
  expect(status()).toBe('')
})

test('failed task callbacks and missing IDs are retryable, never marked linked', async () => {
  const onCreateTask = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({}).mockReturnValueOnce(8)
  await mount({ onCreateTask })
  await add('Send report')
  for (let i = 0; i < 2; i++) {
    await click('Create task')
    expect(status()).toBe('Could not create the task.')
    expect(read().actionItems[0].linkedTaskId).toBeNull()
  }
  await click('Create task')
  expect(read().actionItems[0].linkedTaskId).toBe(8)
})

test('copy is explicit, includes checked items, excludes metadata, and reports clipboard failure', async () => {
  const writeText = vi.fn().mockResolvedValueOnce().mockRejectedValueOnce(new Error('denied'))
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  await mount()
  await type(agenda(), 'Cost review')
  await add('Send report')
  await act(async () => checkbox().click())
  expect(writeText).not.toHaveBeenCalled()
  await click('Copy as Markdown')
  expect(writeText).toHaveBeenCalledWith('# Budget\n\n2027-01-15\n\n## Agenda\n\nCost review\n\n## Action Items\n\n- [x] Send report')
  expect(status()).toBe('Copied')
  await click('Copy as Markdown')
  expect(status()).toBe('Could not copy to clipboard')
})

test('another window can update a note without dropping focus or duplicating an existing task', async () => {
  const onCreateTask = vi.fn()
  await mount({ onCreateTask })
  await add('Send report')
  agenda().focus()
  const next = read()
  next.actionItems[0].linkedTaskId = 13
  next.decisions = 'New decision'
  saveMeetingNote(1, event, next)
  await click('Create task')
  expect(onCreateTask).not.toHaveBeenCalled()
  await act(async () => window.dispatchEvent(new StorageEvent('storage', { key: meetingNoteKey(1, event) })))
  expect(document.activeElement).toBe(agenda())
  expect(decisions().value).toBe('New decision')
  expect(button('Task linked')).toBeTruthy()
})

test('a storage write failure preserves a created task ID for retry without creating a second task', async () => {
  const onCreateTask = vi.fn(() => 9)
  await mount({ onCreateTask })
  await add('Follow up')
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full') })
  await click('Create task')
  expect(document.querySelector('[role="alert"]').textContent).toContain('Changes could not be saved')
  expect(button('Task linked').disabled).toBe(true)
  write.mockRestore()
  await click('Retry')
  expect(read().actionItems[0].linkedTaskId).toBe(9)
  expect(document.querySelector('[role="alert"]')).toBeNull()
  expect(onCreateTask).toHaveBeenCalledTimes(1)
})

test('invalid identity and unreadable notes never expose an editable fallback', async () => {
  await mount({ accountId: null })
  expect(agenda()).toBeUndefined()
  localStorage.setItem(meetingNoteKey(1, event), '{')
  await mount()
  expect(agenda()).toBeUndefined()
  expect(document.querySelector('[role="alert"]').textContent).toBe('Meeting notes are unavailable.')
  expect(localStorage.getItem(meetingNoteKey(1, event))).toBe('{')
})

test('a task in progress in another window is never queued a second time', async () => {
  const request = vi.fn()
    .mockImplementationOnce((key, options, run) => run(null))
    .mockImplementationOnce((key, options, run) => run({ name: key }))
  vi.stubGlobal('navigator', { locks: { request } })
  const onCreateTask = vi.fn(() => ({ id: 45 }))
  await mount({ onCreateTask })
  await add('Book a room')
  await click('Create task')
  expect(request).toHaveBeenCalledWith(expect.any(String), { ifAvailable: true }, expect.any(Function))
  expect(onCreateTask).not.toHaveBeenCalled()
  await click('Create task')
  expect(onCreateTask).toHaveBeenCalledTimes(1)
  expect(read().actionItems[0].linkedTaskId).toBe(45)
})

test('oversize edits leave the previous note intact and explain the limit', async () => {
  await mount()
  await type(agenda(), 'Saved')
  await type(decisions(), 'ü'.repeat(32768))
  expect(document.querySelector('[role="alert"]').textContent).toContain('64 KiB')
  expect(read()).toMatchObject({ agenda: 'Saved', decisions: '' })
  await type(decisions(), 'Approved')
  expect(document.querySelector('[role="alert"]')).toBeNull()
  expect(read().decisions).toBe('Approved')
})
