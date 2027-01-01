import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildItipReplyIcs,
  detectCalendarConflicts,
  extractMeetingLinks,
  foldIcsLine,
  parseIcsInvite,
  summarizeRecurrence,
  unfoldIcsLines,
} from './icsInviteInspector.js'

const SAMPLE_REQUEST = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//example//Calendar//EN',
  'METHOD:REQUEST',
  'BEGIN:VEVENT',
  'UID:sprint-planning-42@example.com',
  'SEQUENCE:3',
  'DTSTAMP:20270310T090000Z',
  'DTSTART:20270315T140000Z',
  'DTEND:20270315T150000Z',
  'SUMMARY:Q2 Sprint\\, Planning',
  '  & Roadmap',
  'DESCRIPTION:Agenda:\\n1. Review milestones\\;\\n2. Join via https://us02web.z',
  '\toom.us/j/123456789?pwd=abc.',
  'LOCATION:Room 4B / https://meet.google.com/abc-defg-hij',
  'ORGANIZER;CN="Ada Lovelace":mailto:ada@example.com',
  'ATTENDEE;CN="Grace Hopper";PARTSTAT=ACCEPTED;ROLE=REQ-PARTICIPANT;RSVP=TRUE',
  ' :mailto:grace@example.com',
  'ATTENDEE;CN="Alan Turing";PARTSTAT=NEEDS-ACTION;ROLE=OPT-PARTICIPANT:mailto:',
  ' alan@example.com',
  'RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR;COUNT=6',
  'BEGIN:VALARM',
  'ACTION:DISPLAY',
  'SUMMARY:Alarm summary must not clobber event summary',
  'DESCRIPTION:Alarm description must not clobber event description',
  'TRIGGER:-PT15M',
  'END:VALARM',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n')

test('unfoldIcsLines unfolds CRLF+space and CRLF+tab continuations', () => {
  const folded = 'SUMMARY:Hello\r\n  World\r\n\tAgain\r\nUID:abc\r\n'
  assert.deepEqual(unfoldIcsLines(folded), ['SUMMARY:Hello WorldAgain', 'UID:abc'])
  assert.deepEqual(unfoldIcsLines(''), [])
  assert.deepEqual(unfoldIcsLines(null), [])
})

test('parseIcsInvite extracts RFC 5545 properties, attendees, recurrence, and safe meeting links', () => {
  const invite = parseIcsInvite(SAMPLE_REQUEST)
  assert.ok(invite)
  assert.equal(invite.method, 'REQUEST')
  assert.equal(invite.uid, 'sprint-planning-42@example.com')
  assert.equal(invite.sequence, 3)
  assert.equal(invite.isCancelled, false)
  assert.equal(invite.summary, 'Q2 Sprint, Planning & Roadmap')
  assert.equal(
    invite.description,
    'Agenda:\n1. Review milestones;\n2. Join via https://us02web.zoom.us/j/123456789?pwd=abc.',
  )
  assert.equal(invite.location, 'Room 4B / https://meet.google.com/abc-defg-hij')
  assert.deepEqual(invite.organizer, {
    email: 'ada@example.com',
    cn: 'Ada Lovelace',
    raw: 'mailto:ada@example.com',
  })
  assert.equal(invite.attendees.length, 2)
  assert.deepEqual(invite.attendees[0], {
    email: 'grace@example.com',
    cn: 'Grace Hopper',
    partstat: 'ACCEPTED',
    role: 'REQ-PARTICIPANT',
    rsvp: true,
    cutype: 'INDIVIDUAL',
  })
  assert.deepEqual(invite.attendees[1], {
    email: 'alan@example.com',
    cn: 'Alan Turing',
    partstat: 'NEEDS-ACTION',
    role: 'OPT-PARTICIPANT',
    rsvp: false,
    cutype: 'INDIVIDUAL',
  })
  assert.equal(invite.dtstart.kind, 'utc')
  assert.equal(invite.startMs, Date.UTC(2027, 2, 15, 14, 0, 0))
  assert.equal(invite.endMs, Date.UTC(2027, 2, 15, 15, 0, 0))
  assert.equal(invite.allDay, false)
  assert.equal(invite.timeZone, 'UTC')
  assert.equal(invite.rrule, 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR;COUNT=6')
  assert.equal(invite.recurrence.summary, 'Every 2 weeks on Mon, Wed, Fri · 6 times')
  assert.deepEqual(
    invite.meetingLinks.map((l) => ({ provider: l.provider, label: l.label, url: l.url })),
    [
      {
        provider: 'google-meet',
        label: 'Google Meet',
        url: 'https://meet.google.com/abc-defg-hij',
      },
      {
        provider: 'zoom',
        label: 'Zoom',
        url: 'https://us02web.zoom.us/j/123456789?pwd=abc',
      },
    ],
  )
})

test('parseIcsInvite supports TZID, floating, all-day DATE, DURATION, and CANCEL methods', () => {
  // March 15, 2027 is in EDT (UTC-4) for America/New_York
  const tzidIcs = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'METHOD:REQUEST',
    'BEGIN:VTIMEZONE',
    'TZID:America/New_York',
    'BEGIN:DAYLIGHT',
    'TZOFFSETFROM:-0500',
    'TZOFFSETTO:-0400',
    'END:DAYLIGHT',
    'END:VTIMEZONE',
    'BEGIN:VEVENT',
    'UID:tz-1',
    'DTSTART;TZID=America/New_York:20270315T100000',
    'DURATION:PT45M',
    'SUMMARY:NY Standup',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')

  const tzInvite = parseIcsInvite(tzidIcs)
  assert.equal(tzInvite.dtstart.kind, 'tzid')
  assert.equal(tzInvite.timeZone, 'America/New_York')
  assert.equal(tzInvite.startMs, Date.UTC(2027, 2, 15, 14, 0, 0))
  assert.equal(tzInvite.endMs, Date.UTC(2027, 2, 15, 14, 45, 0))
  assert.equal(tzInvite.timezones.length, 1)

  const floatingIcs = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    'UID:float-1',
    'DTSTART:20270401T093000',
    'DTEND:20270401T103000',
    'SUMMARY:Floating Coffee',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')
  const floatInvite = parseIcsInvite(floatingIcs)
  assert.equal(floatInvite.dtstart.kind, 'floating')
  assert.equal(floatInvite.timeZone, null)
  assert.equal(floatInvite.endMs - floatInvite.startMs, 60 * 60 * 1000)

  const allDayIcs = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'METHOD:CANCEL',
    'BEGIN:VEVENT',
    'UID:holiday-1',
    'DTSTART;VALUE=DATE:20270501',
    'SUMMARY:Offsite',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')
  const cancelInvite = parseIcsInvite(allDayIcs)
  assert.equal(cancelInvite.method, 'CANCEL')
  assert.equal(cancelInvite.isCancelled, true)
  assert.equal(cancelInvite.allDay, true)
  assert.equal(cancelInvite.dtstart.iso, '2027-05-01')
  assert.equal(cancelInvite.dtend.iso, '2027-05-02')

  assert.equal(parseIcsInvite('not a calendar'), null)
  assert.equal(parseIcsInvite('BEGIN:VCALENDAR\r\nEND:VCALENDAR'), null)
})

test('extractMeetingLinks detects Zoom, Meet, Teams, Jitsi and rejects spoofed or unsafe URLs', () => {
  const links = extractMeetingLinks(
    'Join https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc',
    'Backup https://meet.jit.si/guvercin-standup)',
    'Unsafe http://zoom.us/j/12345 javascript:alert(1)',
    'Creds https://user:pass@zoom.us/j/99999',
    'Spoof https://zoom.us.evil.example.com/j/12345 https://meet.google.com/',
    'Duplicate https://meet.jit.si/guvercin-standup',
  )
  assert.deepEqual(
    links.map((l) => [l.provider, l.url]),
    [
      ['teams', 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc'],
      ['jitsi', 'https://meet.jit.si/guvercin-standup'],
    ],
  )
})

test('summarizeRecurrence parses complex RRULEs deterministically without external deps', () => {
  const weekly = summarizeRecurrence('FREQ=WEEKLY;BYDAY=MO,WE,FR;UNTIL=20270630T235959Z')
  assert.deepEqual(
    {
      freq: weekly.freq,
      interval: weekly.interval,
      byDay: weekly.byDay,
      count: weekly.count,
      until: weekly.until,
      summary: weekly.summary,
    },
    {
      freq: 'WEEKLY',
      interval: 1,
      byDay: ['MO', 'WE', 'FR'],
      count: null,
      until: '2027-06-30T23:59:59Z',
      summary: 'Weekly on Mon, Wed, Fri · until 2027-06-30',
    },
  )

  const monthly = summarizeRecurrence('RRULE:FREQ=MONTHLY;INTERVAL=3;BYDAY=-1FR;COUNT=4')
  assert.equal(monthly.freq, 'MONTHLY')
  assert.equal(monthly.interval, 3)
  assert.deepEqual(monthly.byDay, ['-1FR'])
  assert.equal(monthly.count, 4)
  assert.equal(monthly.summary, 'Every 3 months on -1 Fri · 4 times')

  const daily = summarizeRecurrence('FREQ=DAILY')
  assert.equal(daily.summary, 'Daily')

  assert.equal(summarizeRecurrence(''), null)
  assert.equal(summarizeRecurrence('INTERVAL=2'), null)
  assert.equal(summarizeRecurrence('FREQ=BOGUS'), null)
})

test('detectCalendarConflicts finds overlaps and adjacent back-to-back events while ignoring cancelled, free, and same UID', () => {
  const invite = parseIcsInvite(SAMPLE_REQUEST)
  // Invite is 2027-03-15 14:00Z - 15:00Z
  const existing = [
    // Exact overlap (30 min)
    {
      uid: 'evt-overlap',
      card: { title: 'Design Review', status: 'confirmed', busy: true },
      startMs: Date.UTC(2027, 2, 15, 14, 30, 0),
      endMs: Date.UTC(2027, 2, 15, 15, 30, 0),
    },
    // Back-to-back immediately before (0 min gap)
    {
      uid: 'evt-before-0',
      title: '1:1 Sync',
      start: '2027-03-15T13:30:00Z',
      end: '2027-03-15T14:00:00Z',
    },
    // Adjacent 15 min after (inclusive boundary)
    {
      uid: 'evt-after-15',
      title: 'Customer Demo',
      start: '2027-03-15T15:15:00Z',
      end: '2027-03-15T15:45:00Z',
    },
    // 16 min after (outside 15 min window -> ignored)
    {
      uid: 'evt-far',
      title: 'Later Sync',
      start: '2027-03-15T15:16:00Z',
      end: '2027-03-15T16:00:00Z',
    },
    // Same UID -> ignored
    {
      uid: 'sprint-planning-42@example.com',
      title: 'Previous revision of same meeting',
      startMs: Date.UTC(2027, 2, 15, 14, 0, 0),
      endMs: Date.UTC(2027, 2, 15, 15, 0, 0),
    },
    // Cancelled -> ignored
    {
      uid: 'evt-cancelled',
      card: { title: 'Cancelled Sync', status: 'cancelled', busy: true },
      startMs: Date.UTC(2027, 2, 15, 14, 0, 0),
      endMs: Date.UTC(2027, 2, 15, 15, 0, 0),
    },
    // Free / transparent -> ignored
    {
      uid: 'evt-free',
      title: 'OOO Reminder',
      busy: false,
      startMs: Date.UTC(2027, 2, 15, 14, 0, 0),
      endMs: Date.UTC(2027, 2, 15, 15, 0, 0),
    },
  ]

  const result = detectCalendarConflicts(invite, existing)
  assert.equal(result.hasConflicts, true)
  assert.equal(result.hasAdjacent, true)
  assert.equal(result.overlaps.length, 1)
  assert.equal(result.overlaps[0].title, 'Design Review')
  assert.equal(result.overlaps[0].overlapMinutes, 30)

  assert.equal(result.adjacent.length, 2)
  assert.deepEqual(
    result.adjacent.map((a) => ({ title: a.title, relation: a.relation, gapMinutes: a.gapMinutes })),
    [
      { title: '1:1 Sync', relation: 'before', gapMinutes: 0 },
      { title: 'Customer Demo', relation: 'after', gapMinutes: 15 },
    ],
  )

  // Cancelled invite produces no conflicts
  const cancelled = { ...invite, method: 'CANCEL', status: 'CANCELLED' }
  const cancelledResult = detectCalendarConflicts(cancelled, existing)
  assert.equal(cancelledResult.hasConflicts, false)
  assert.equal(cancelledResult.hasAdjacent, false)
})

test('buildItipReplyIcs emits RFC 5546 METHOD:REPLY with CRLF, <=75 octet folding, and lowercase guvercin PRODID', () => {
  const invite = parseIcsInvite(SAMPLE_REQUEST)
  const now = new Date('2027-03-11T08:15:30Z')
  const reply = buildItipReplyIcs(
    invite,
    'alan@example.com',
    'TENTATIVE',
    'Alan "Test"\r\nTuring 🕊️ with a deliberately long attendee display name for folding',
    { now },
  )

  // Strict CRLF endings only
  assert.ok(reply.endsWith('\r\n'))
  assert.equal(reply.replace(/\r\n/g, '').includes('\n'), false)
  assert.equal(reply.replace(/\r\n/g, '').includes('\r'), false)

  // Every physical line <= 75 UTF-8 octets
  const encoder = new TextEncoder()
  const physicalLines = reply.slice(0, -2).split('\r\n')
  for (const line of physicalLines) {
    assert.ok(
      encoder.encode(line).length <= 75,
      `Line exceeded 75 octets (${encoder.encode(line).length}): ${line}`,
    )
  }

  // Brand name strictly lowercase guvercin
  assert.ok(reply.includes('PRODID:-//guvercin//Calendar//EN\r\n'))
  assert.equal(/Guvercin|Güvercin/.test(reply), false)

  // Round-trip through parseIcsInvite
  const reparsed = parseIcsInvite(reply)
  assert.ok(reparsed)
  assert.equal(reparsed.method, 'REPLY')
  assert.equal(reparsed.uid, 'sprint-planning-42@example.com')
  assert.equal(reparsed.sequence, 3)
  assert.equal(reparsed.dtstamp, '20270311T081530Z')
  assert.equal(reparsed.organizer.email, 'ada@example.com')
  assert.equal(reparsed.attendees.length, 1)
  assert.equal(reparsed.attendees[0].email, 'alan@example.com')
  assert.equal(reparsed.attendees[0].partstat, 'TENTATIVE')
  assert.equal(reparsed.attendees[0].cn.includes('\n'), false)

  // Validation errors
  assert.throws(() => buildItipReplyIcs(invite, 'alan@example.com', 'MAYBE'))
  assert.throws(() => buildItipReplyIcs(invite, 'not-an-email', 'ACCEPTED'))
  assert.throws(() => buildItipReplyIcs({ summary: 'No UID' }, 'alan@example.com', 'DECLINED'))
})

test('foldIcsLine never splits multi-byte UTF-8 characters across fold boundaries', () => {
  const line = `SUMMARY:${'ğ'.repeat(60)}`
  const folded = foldIcsLine(line)
  const encoder = new TextEncoder()
  for (const part of folded.split('\r\n')) {
    assert.ok(encoder.encode(part).length <= 75)
  }
  assert.equal(unfoldIcsLines(folded)[0], line)
})
