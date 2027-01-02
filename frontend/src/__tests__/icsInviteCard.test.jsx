// @vitest-environment jsdom
import { act } from 'react'
import { expect, test, vi } from 'vitest'
import IcsInviteCard from '../components/IcsInviteCard.jsx'
import { parseIcsInvite } from '../utils/icsInviteInspector.js'
import { button, click, deferred, render } from './render.jsx'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key, vars) => (vars ? key.replace(/\{\{(\w+)\}\}/g, (_, name) => String(vars[name] ?? '')) : key),
    i18n: { language: 'en-US' },
  }),
}))

const SAMPLE_ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'METHOD:REQUEST',
  'BEGIN:VEVENT',
  'UID:design-sync-99@example.com',
  'SEQUENCE:1',
  'DTSTART:20270315T140000Z',
  'DTEND:20270315T150000Z',
  'SUMMARY:Architecture Review',
  'LOCATION:Studio 2',
  'DESCRIPTION:Join here: https://meet.jit.si/guvercin-arch-review',
  'ORGANIZER;CN="Ada Lovelace":mailto:ada@example.com',
  'ATTENDEE;CN="Grace Hopper";PARTSTAT=ACCEPTED:mailto:grace@example.com',
  'ATTENDEE;CN="Alan Turing";PARTSTAT=NEEDS-ACTION:mailto:alan@example.com',
  'RRULE:FREQ=WEEKLY;BYDAY=MO,TH;COUNT=8',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n')

test('returns null when ICS text is empty or invalid', async () => {
  await render(<IcsInviteCard icsText="" />)
  expect(document.querySelector('section')).toBeNull()

  await render(<IcsInviteCard icsText="not valid ics" />)
  expect(document.querySelector('section')).toBeNull()
})

test('renders invite title, time range, recurrence badge, meeting link, organizer, and attendees locally', async () => {
  const fetchSpy = vi.fn()
  vi.stubGlobal('fetch', fetchSpy)
  const onOpenMeetingLink = vi.fn()

  await render(
    <IcsInviteCard
      icsText={SAMPLE_ICS}
      attendeeEmail="alan@example.com"
      onOpenMeetingLink={onOpenMeetingLink}
    />,
  )

  const card = document.querySelector('section.ics-invite-card')
  expect(card).not.toBeNull()
  const heading = document.getElementById(card.getAttribute('aria-labelledby'))
  expect(heading.textContent).toBe('Architecture Review')

  expect(card.textContent).toContain('Weekly on Mon, Thu · 8 times')
  expect(card.textContent).toContain('UTC')
  expect(card.textContent).toContain('Studio 2')
  expect(card.textContent).toContain('Ada Lovelace (ada@example.com)')
  expect(card.textContent).toContain('2 attendees')
  expect(card.textContent).toContain('1 accepted, 1 pending')
  expect(card.textContent).toContain('Inspected locally in guvercin')
  expect(card.textContent).not.toMatch(/Guvercin|Güvercin/)

  // Safe video meeting link callback
  const meetingBtn = document.querySelector('.ics-invite-card__meeting-link')
  expect(meetingBtn.textContent).toContain('Jitsi Meet')
  await act(async () => meetingBtn.click())
  expect(onOpenMeetingLink).toHaveBeenCalledTimes(1)
  expect(onOpenMeetingLink.mock.calls[0][0].url).toBe('https://meet.jit.si/guvercin-arch-review')

  // No conflict alerts when calendar is free
  expect(document.querySelector('[role="alert"]')).toBeNull()
  expect(fetchSpy).not.toHaveBeenCalled()
})

test('shows conflict warning banner for overlapping events and back-to-back notice for adjacent events', async () => {
  const existingEvents = [
    {
      uid: 'local-1',
      title: 'Security Audit',
      startMs: Date.UTC(2027, 2, 15, 14, 15, 0),
      endMs: Date.UTC(2027, 2, 15, 15, 0, 0),
    },
    {
      uid: 'local-2',
      title: 'Morning Standup',
      startMs: Date.UTC(2027, 2, 15, 13, 30, 0),
      endMs: Date.UTC(2027, 2, 15, 13, 50, 0),
    },
    // Ignored: cancelled
    {
      uid: 'local-cancelled',
      title: 'Cancelled Sync',
      status: 'cancelled',
      startMs: Date.UTC(2027, 2, 15, 14, 0, 0),
      endMs: Date.UTC(2027, 2, 15, 15, 0, 0),
    },
    // Ignored: same UID
    {
      uid: 'design-sync-99@example.com',
      title: 'Self Event',
      startMs: Date.UTC(2027, 2, 15, 14, 0, 0),
      endMs: Date.UTC(2027, 2, 15, 15, 0, 0),
    },
  ]

  await render(
    <IcsInviteCard
      icsText={SAMPLE_ICS}
      existingEvents={existingEvents}
      attendeeEmail="alan@example.com"
    />,
  )

  const alert = document.querySelector('.ics-invite-card__conflict--overlap[role="alert"]')
  expect(alert).not.toBeNull()
  expect(alert.textContent).toContain('Conflicts with 1 local calendar event')
  expect(alert.textContent).toContain('Security Audit')
  expect(alert.textContent).toContain('45 min overlap')
  expect(alert.textContent).not.toContain('Cancelled Sync')
  expect(alert.textContent).not.toContain('Self Event')

  const adjacent = document.querySelector('.ics-invite-card__conflict--adjacent[role="status"]')
  expect(adjacent).not.toBeNull()
  expect(adjacent.textContent).toContain('Morning Standup')
  expect(adjacent.textContent).toContain('Ends 10 min before')
})

test('Accept, Tentative, and Decline buttons generate RFC 5546 REPLY ICS and handle async states', async () => {
  const pending = deferred()
  const onRespond = vi.fn(() => pending.promise)
  const fixedNow = new Date('2027-03-11T10:00:00Z')

  await render(
    <IcsInviteCard
      icsText={SAMPLE_ICS}
      attendeeEmail="alan@example.com"
      attendeeName="Alan Turing"
      onRespond={onRespond}
      now={fixedNow}
    />,
  )

  expect(button('Accept').getAttribute('aria-pressed')).toBe('false')
  expect(button('Tentative').getAttribute('aria-pressed')).toBe('false')
  expect(button('Decline').getAttribute('aria-pressed')).toBe('false')

  await click('Accept')
  expect(button('Accept').disabled).toBe(true)
  expect(button('Tentative').disabled).toBe(true)
  expect(button('Decline').disabled).toBe(true)
  expect(document.querySelector('[role="group"]').getAttribute('aria-busy')).toBe('true')

  await act(async () => pending.resolve())

  expect(onRespond).toHaveBeenCalledTimes(1)
  const payload = onRespond.mock.calls[0][0]
  expect(payload.partstat).toBe('ACCEPTED')
  expect(payload.replyIcs).toContain('METHOD:REPLY\r\n')
  expect(payload.replyIcs).toContain('PRODID:-//guvercin//Calendar//EN\r\n')
  expect(payload.replyIcs).toContain('PARTSTAT=ACCEPTED:mailto:alan@example.com\r\n')

  const parsedReply = parseIcsInvite(payload.replyIcs)
  expect(parsedReply.uid).toBe('design-sync-99@example.com')
  expect(parsedReply.attendees[0].partstat).toBe('ACCEPTED')

  expect(button('Accept').getAttribute('aria-pressed')).toBe('true')
  expect(document.querySelector('.ics-invite-card__status[role="status"]').textContent).toBe('Response set to Accepted.')
})

test('failed response surfaces an alert and remains retryable', async () => {
  const onRespond = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined)

  await render(
    <IcsInviteCard
      icsText={SAMPLE_ICS}
      attendeeEmail="alan@example.com"
      onRespond={onRespond}
    />,
  )

  await click('Decline')
  expect(document.querySelector('.ics-invite-card__error[role="alert"]').textContent).toBe('Could not record your response.')
  expect(button('Decline').disabled).toBe(false)
  expect(button('Decline').getAttribute('aria-pressed')).toBe('false')

  await click('Decline')
  expect(document.querySelector('.ics-invite-card__error')).toBeNull()
  expect(button('Decline').getAttribute('aria-pressed')).toBe('true')
  expect(document.querySelector('.ics-invite-card__status').textContent).toBe('Response set to Declined.')
})

test('cancelled invitations hide response actions and suppress conflict alerts', async () => {
  const cancelledIcs = SAMPLE_ICS.replace('METHOD:REQUEST', 'METHOD:CANCEL')
  const existingEvents = [
    {
      uid: 'local-1',
      title: 'Overlapping Event',
      startMs: Date.UTC(2027, 2, 15, 14, 0, 0),
      endMs: Date.UTC(2027, 2, 15, 15, 0, 0),
    },
  ]

  await render(<IcsInviteCard icsText={cancelledIcs} existingEvents={existingEvents} />)

  const card = document.querySelector('section.ics-invite-card')
  expect(card.classList.contains('ics-invite-card--cancelled')).toBe(true)
  expect(card.textContent).toContain('Cancelled event')
  expect(document.querySelector('[role="group"]')).toBeNull()
  expect(document.querySelector('[role="alert"]')).toBeNull()
})
