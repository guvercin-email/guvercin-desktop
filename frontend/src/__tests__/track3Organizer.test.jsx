// @vitest-environment jsdom
import { act, useState } from 'react'
import { expect, test, vi } from 'vitest'
import { EventDetail, TimeGridView } from '../components/CalendarSection.jsx'
import { ContactView } from '../components/ContactsSection.jsx'
import { TaskEditor } from '../components/TodoSection.jsx'
import { copyTextToClipboard } from '../utils/externalLinks.js'
import { button, changeValue, click, deferred, render } from './render.jsx'

vi.mock('../utils/externalLinks.js', async (original) => ({ ...await original(), copyTextToClipboard: vi.fn() }))

const t = (key, args) => key.replace(/{{(\w+)}}/g, (_, name) => args[name])

test('Q21 jumps from another week once, respects manual scrolling and consumes each request', async () => {
  vi.useFakeTimers()
  const today = new Date(2026, 11, 28, 14)
  vi.setSystemTime(today)
  const grid = (request, cursor = today) => <TimeGridView nowRequest={request} cursor={cursor}
    weekStart={1} days={7} events={[]} locale="en" t={t} />
  await render(grid(0, new Date(2027, 0, 4)))
  const scroll = document.querySelector('.cal-tg-scroll')
  Object.defineProperties(scroll, { scrollHeight: { value: 1104 }, clientHeight: { value: 300 } })
  expect(scroll.scrollTop).toBe(7 * 46)
  expect(document.querySelector('.cal-now-line')).toBeNull()
  await render(grid(1))
  const line = document.querySelector('.cal-now-line')
  expect(parseFloat(line.style.top) - scroll.scrollTop).toBe(100)
  scroll.scrollTop = 90
  await act(async () => vi.advanceTimersByTime(60_000))
  expect(scroll.scrollTop).toBe(90)
  await render(grid(2))
  expect(parseFloat(line.style.top) - scroll.scrollTop).toBeCloseTo(100)
  await render(null)
  await render(grid(2))
  expect(document.querySelector('.cal-tg-scroll').scrollTop).toBe(7 * 46)
})

function detail(overrides = {}) {
  const card = {
    title: 'Team\nmeeting', location: 'Room 2\nPIN 1234', description: 'private notes',
    attendees: [{ email: 'private@example.test' }], start: '2026-12-28T23:45', end: '2026-12-29T00:15',
    ...overrides,
  }
  return <EventDetail key={card.start} inst={{ card, isRecurring: true }} locale="en-US" t={t} />
}

test('Q22 previews and copies title and both dates, including location only with explicit consent', async () => {
  copyTextToClipboard.mockReset()
  await render(detail())
  const preview = () => document.querySelector('.cal-summary bdi').textContent
  expect(preview()).toMatch(/^Team meeting · Dec 28, 2026.*11:45.*Dec 29, 2026.*12:15/)
  expect(preview()).not.toMatch(/PIN|Room|private|\n/)
  await click('Copy event summary')
  expect(copyTextToClipboard).toHaveBeenCalledExactlyOnceWith(preview(), { throwOnError: true })
  await act(async () => document.querySelector('.cal-summary input').click())
  await click('Copy event summary')
  expect(preview()).toMatch(/ · Room 2 PIN 1234$/)
  expect(copyTextToClipboard).toHaveBeenLastCalledWith(preview(), { throwOnError: true })
  await render(detail({ allDay: true, start: '2027-01-01', end: '2027-01-02' }))
  expect(preview()).toContain('All day')
  expect(preview()).not.toMatch(/:|PIN/)
  copyTextToClipboard.mockRejectedValueOnce(new Error('denied'))
  await click('Copy event summary')
  expect(document.querySelector('.cal-summary [role=status]').textContent).toBe('Could not copy to clipboard')
})

test('Q22 excludes meeting addresses and does not copy invalid dates', async () => {
  for (const location of ['https://meet.test/room', 'Room meet.test', 'person@work.test', 'www.example.test']) {
    await render(detail({ location }))
    expect(document.querySelector('.cal-summary input')).toBeNull()
    expect(document.querySelector('.cal-summary bdi').textContent).not.toContain(location)
  }
  for (const start of ['invalid', '2026-02-30T09:00']) {
    await render(detail({ start }))
    expect(document.querySelector('.cal-summary')).toBeNull()
  }
})

const original = { title: 'Parent', done: true, children: [{ title: 'Child', done: false }] }
function Editor({ due = '', save }) {
  const [draft, setDraft] = useState({
    due, hasDueTime: due.includes('T'), title: 'Task', priority: 'normal', notes: '', subtasks: [original],
  })
  return <TaskEditor t={t} draft={draft} setDraft={setDraft} lists={[]} onSave={() => save(draft)} />
}

const subInput = () => document.querySelector('.td-subrow--add input')
async function paste(text) {
  const event = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', { value: { getData: (type) => type === 'text/plain' ? text : '' } })
  await act(async () => { subInput().dispatchEvent(event) })
  return event.defaultPrevented
}

test('Q23 previews plain text without changing nested subtasks and appends only on confirm', async () => {
  const save = vi.fn()
  await render(<Editor save={save} />)
  await act(async () => changeValue(subInput(), 'unsent'))
  expect(await paste('single')).toBe(false)
  expect(await paste(' A\r\n\r\n<b>x</b>\nA')).toBe(true)
  expect(document.querySelector('.td-sub-preview b')).toBeNull()
  expect(document.querySelectorAll('.td-sub-preview li')).toHaveLength(3)
  expect(button('Save').disabled).toBe(true)
  expect(await paste('ignore\nthis')).toBe(true)
  await act(async () => document.querySelector('.td-sub-actions button').click())
  expect(document.querySelectorAll('[aria-label="Subtask title"]')).toHaveLength(2)
  expect(document.activeElement).toBe(subInput())
  await paste(' A\rB\nA ')
  await click('Add 3 subtasks')
  expect(subInput().value).toBe('unsent')
  expect(document.activeElement).toBe(subInput())
  expect(save).not.toHaveBeenCalled()
  await click('Save')
  expect(save.mock.lastCall[0].subtasks).toEqual([
    original, { title: 'A', done: false }, { title: 'B', done: false }, { title: 'A', done: false },
  ])
})

test('Q23 rejects excessive count, UTF-8 bytes and title length before preview', async () => {
  await render(<Editor />)
  for (const [value, message] of [
    ['x\n'.repeat(51), '51'],
    [('ü'.repeat(200) + '\n').repeat(41), '16 KiB'],
    ['x'.repeat(257) + '\ny', '256'],
  ]) {
    expect(await paste(value)).toBe(true)
    expect(document.querySelector('.td-sub-preview')).toBeNull()
    expect(document.body.textContent).toContain(message)
    expect(button('Save').disabled).toBe(false)
  }
  await paste('🪶'.repeat(256) + '\n' + 'x\n'.repeat(49))
  expect(document.querySelectorAll('.td-sub-preview li')).toHaveLength(50)
})

test('Q24 advances local weekdays with or without a due time and never auto-saves', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 11, 31, 15))
  const save = vi.fn()
  for (const day of ['01', '02', '03']) {
    await render(<Editor key={day} due={'2027-01-' + day + 'T16:45'} save={save} />)
    await click('Next weekday')
    expect(document.querySelector('output').textContent).toBe('2027-01-04')
    expect(document.querySelector('input[type=time]').value).toBe('16:45')
  }
  await render(<Editor save={save} />)
  await click('Next weekday')
  expect(document.querySelector('input[type=date]').value).toBe('2027-01-01')
  expect(document.querySelector('input[type=time]')).toBeNull()
  expect(save).not.toHaveBeenCalled()
})

const contact = (values, pushToast, id = 1) => <ContactView key={id} t={t} pushToast={pushToast} locale="en"
  rec={{ id, card: { emails: values.map((value) => ({ value, label: 'work' })) } }} />

test('Q25 copies trimmed, distinct addresses in order and reports clipboard errors', async () => {
  copyTextToClipboard.mockReset()
  const toast = vi.fn()
  await render(contact([' a@x.test ', '', 'a@x.test', 'B+tag@y.test'], toast))
  await click('Copy all email addresses')
  expect(copyTextToClipboard).toHaveBeenCalledExactlyOnceWith('a@x.test, B+tag@y.test', { throwOnError: true })
  expect(toast).toHaveBeenCalledExactlyOnceWith('Copied')
  toast.mockClear()
  copyTextToClipboard.mockRejectedValueOnce(new Error('denied'))
  await click('Copy all email addresses')
  expect(toast).toHaveBeenCalledExactlyOnceWith('Could not copy to clipboard', 'error')
  const pending = deferred()
  toast.mockClear()
  copyTextToClipboard.mockReturnValueOnce(pending.promise)
  await click('Copy all email addresses')
  await render(contact(['new@x.test'], toast, 2))
  await act(async () => pending.resolve())
  expect(toast).not.toHaveBeenCalled()
})

test('Q25 hides bulk copy for malformed, invisible, empty, and duplicate-only addresses', async () => {
  const valid = ['a@x.test', 'b@y.test']
  for (const values of [[], [''], ['a@x.test'], ['a@x.test', ' a@x.test '],
    ...['invalid', 'e\u202e@x.test', 'e\u0001@x.test', 'e\u200b@x.test', '\ufeffe@x.test'].map((v) => [...valid, v])]) {
    await render(contact(values))
    expect(document.body.textContent).not.toContain('Copy all email addresses')
  }
})
