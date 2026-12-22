import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'

// react-dom looks for a DOM once, at import time; without one its focus and
// input handling falls back to legacy IE code paths.
const bootstrap = new JSDOM('')
Object.assign(globalThis, { window: bootstrap.window, document: bootstrap.window.document })
const { createRoot } = await import('react-dom/client')
delete globalThis.window
delete globalThis.document

register('../../scripts/jsx-loader.mjs', import.meta.url)

const { OfflineSyncProvider } = await import('../context/OfflineSyncContext.jsx')
const { default: CalendarSection } = await import('./CalendarSection.jsx')
const { default: CalendarInvitation } = await import('./CalendarInvitation.jsx')

function setupDom(t, fetchImpl) {
  const { window } = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  const oldGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    sessionStorage: globalThis.sessionStorage,
    fetch: globalThis.fetch,
    HTMLElement: globalThis.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window,
    document: window.document,
    localStorage: window.localStorage,
    sessionStorage: window.sessionStorage,
    HTMLElement: window.HTMLElement,
    fetch: fetchImpl,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const rootEl = window.document.querySelector('#root')
  const root = createRoot(rootEl)
  t.after(() => {
    act(() => root.unmount())
    window.close()
    Object.assign(globalThis, oldGlobals)
  })
  return { window, root, rootEl }
}

test('CalendarSection hides all events when every calendar is unchecked and labels mini-month & swatch controls', async (t) => {
  const eventFetches = []
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const startIso = `${y}-${m}-15T10:00`
  const endIso = `${y}-${m}-15T11:00`
  const startMs = Date.UTC(y, now.getMonth(), 15, 10, 0)
  const endMs = Date.UTC(y, now.getMonth(), 15, 11, 0)

  const { root, rootEl } = setupDom(t, async (url) => {
    const s = String(url)
    if (s.includes('/api/calendar/1/calendars')) {
      return new Response(JSON.stringify({
        calendars: [{ calendarId: 1, name: 'Personal', color: '#246bce', isVisible: true, isDefault: true, count: 1 }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (s.includes('/api/calendar/1/events')) {
      eventFetches.push(s)
      return new Response(JSON.stringify([
        {
          id: 99,
          calendarId: 1,
          calendarName: 'Personal',
          calendarColor: '#246bce',
          isRecurring: false,
          instanceKey: `99@${startMs}`,
          startMs,
          endMs,
          card: { calendarId: 1, title: 'Dentist Visit', allDay: false, start: startIso, end: endIso },
        },
      ]), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (s.includes('/backend')) {
      return new Response(JSON.stringify({ backend: 'local' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })

  await act(async () => {
    root.render(createElement(OfflineSyncProvider, null, createElement(CalendarSection, { accountId: '1' })))
  })
  for (let i = 0; i < 30 && !/Dentist Visit/.test(rootEl.textContent); i += 1) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
  }

  assert.match(rootEl.textContent, /Dentist Visit/)

  // MiniMonth prev/next buttons have accessible labels
  const miniButtons = Array.from(rootEl.querySelectorAll('.cal-mini-head button'))
  assert.equal(miniButtons.length, 2)
  assert.ok(miniButtons.every((b) => b.getAttribute('aria-label')))

  // ColorDot swatches have aria-label when opened
  const dotBtn = rootEl.querySelector('.cal-colordot')
  assert.ok(dotBtn)
  await act(async () => { dotBtn.click() })
  const swatches = Array.from(rootEl.querySelectorAll('.cal-colorpop-swatch'))
  assert.ok(swatches.length > 0)
  assert.ok(swatches.every((b) => b.getAttribute('aria-label')))

  // Uncheck the only visible calendar -> events should clear without an unfiltered fetch
  const fetchesBeforeUncheck = eventFetches.length
  const checkbox = rootEl.querySelector('.cal-cal-main input[type="checkbox"]')
  assert.ok(checkbox)
  await act(async () => {
    checkbox.click()
    await new Promise((r) => setTimeout(r, 30))
  })
  assert.doesNotMatch(rootEl.textContent, /Dentist Visit/)
  assert.equal(eventFetches.length, fetchesBeforeUncheck)
})

test('CalendarInvitation accepts text/calendar MIME types with parameters', async (t) => {
  const { root, rootEl } = setupDom(t, async () => new Response('', { status: 200 }))
  const ics = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'METHOD:REQUEST',
    'BEGIN:VEVENT',
    'UID:inv-1@example.test',
    'SUMMARY:Design Review',
    'ORGANIZER:mailto:org@example.test',
    'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:me@example.test',
    'DTSTART:20260601T100000Z',
    'DTEND:20260601T110000Z',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')
  const base64 = Buffer.from(ics, 'utf8').toString('base64')

  await act(async () => {
    root.render(createElement(CalendarInvitation, {
      accountId: '1',
      email: 'me@example.test',
      attachment: {
        filename: 'invite',
        content_type: 'text/calendar; method=REQUEST; charset=UTF-8',
        size: ics.length,
        data_base64: base64,
      },
    }))
  })

  assert.ok(rootEl.querySelector('details'), 'CalendarInvitation should render for text/calendar with MIME parameters')
})

test('CalendarSection keeps its calendars and events while creating and saving an event', async (t) => {
  const now = new Date()
  const startMs = Date.UTC(now.getFullYear(), now.getMonth(), 15, 10, 0)
  const iso = (ms) => new Date(ms).toISOString().slice(0, 16)
  const event = {
    id: 99, calendarId: 1, calendarName: 'Personal', calendarColor: '#246bce', isRecurring: false,
    instanceKey: `99@${startMs}`, startMs, endMs: startMs + 3600000,
    card: { calendarId: 1, title: 'Dentist Visit', allDay: false, start: iso(startMs), end: iso(startMs + 3600000) },
  }
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  const { root, rootEl } = setupDom(t, async (url, options = {}) => {
    const s = String(url)
    if (s.includes('/api/calendar/1/calendars')) {
      return json({ calendars: [{ calendarId: 1, name: 'Personal', color: '#246bce', isVisible: true, isDefault: true, count: 1 }] })
    }
    if (s.includes('/api/calendar/1/events') && options.method === 'POST') return json({ ...event, id: 100 })
    if (s.includes('/api/calendar/1/events')) return json([event])
    if (s.includes('/backend')) return json({ backend: 'local' })
    return json({})
  })

  const settle = async (done) => {
    for (let i = 0; i < 30 && !done(); i += 1) {
      await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    }
  }
  await act(async () => {
    root.render(createElement(OfflineSyncProvider, null, createElement(CalendarSection, { accountId: '1' })))
  })
  await settle(() => /Dentist Visit/.test(rootEl.textContent))
  const calendarNames = () => Array.from(rootEl.querySelectorAll('.cal-cal-name')).map((el) => el.textContent)
  assert.deepEqual(calendarNames(), ['Personal'])

  const newEvent = Array.from(rootEl.querySelectorAll('button')).find((b) => b.textContent.trim() === 'New event')
  assert.ok(newEvent)
  await act(async () => { newEvent.click() })
  const editor = rootEl.querySelector('.cal-editor')
  assert.ok(editor, 'the event editor should open')
  assert.deepEqual(calendarNames(), ['Personal'], 'opening the editor must not drop the calendar list')
  assert.match(rootEl.textContent, /Dentist Visit/, 'opening the editor must not drop the events')
  const calendarOptions = Array.from(editor.querySelectorAll('select option')).map((option) => option.textContent)
  assert.ok(calendarOptions.includes('Personal'), `the editor should offer the calendar, got ${JSON.stringify(calendarOptions)}`)

  const save = Array.from(editor.querySelectorAll('button')).find((b) => b.textContent.trim() === 'Save')
  await act(async () => { save.click() })
  await settle(() => !rootEl.querySelector('.cal-editor'))
  await settle(() => calendarNames().length > 0)
  assert.equal(rootEl.querySelector('.cal-editor'), null)
  assert.deepEqual(calendarNames(), ['Personal'], 'saving must not drop the calendar list')
  assert.match(rootEl.textContent, /Dentist Visit/)
})
