import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DAY_GAP_MS,
  WEEK_GAP_MS,
  buildThreadTimeline,
  computeAvatarInitials,
  computeQuotedTextRatio,
  findNextUnreadMessageId,
  summarizeThreadParticipants,
} from './threadTimeline.js'

const BASE_MS = Date.parse('2026-06-01T10:00:00.000Z')

test('buildThreadTimeline returns empty structure for missing or empty input', () => {
  for (const input of [undefined, null, [], [null, 'bad', 42]]) {
    const timeline = buildThreadTimeline(input)
    assert.deepEqual(timeline.nodes, [])
    assert.deepEqual(timeline.participants, [])
    assert.equal(timeline.stats.totalMessages, 0)
    assert.equal(timeline.stats.participantCount, 0)
    assert.equal(timeline.stats.unreadCount, 0)
    assert.equal(timeline.stats.starredCount, 0)
    assert.equal(timeline.stats.totalAttachments, 0)
    assert.equal(timeline.stats.quotedRatio, 0)
    assert.equal(timeline.stats.firstTimestampMs, null)
    assert.equal(timeline.stats.lastTimestampMs, null)
    assert.equal(timeline.stats.spanMs, 0)
  }
})

test('buildThreadTimeline sorts messages chronologically with deterministic tie-breaking and undated placement', () => {
  const messages = [
    { id: '20', date: '2026-06-01T12:00:00Z', from: { name: 'Grace Hopper', address: 'grace@example.org' } },
    { id: 'undated', date: 'not-a-date', from: 'Alan Turing <alan@example.org>' },
    { id: '10', date_ms: BASE_MS, from: { name: 'Ada Lovelace', address: 'ada@example.org' } },
    { id: '12', date_ms: BASE_MS, from: { name: 'Ada Lovelace', address: 'ada@example.org' } },
    { id: '2', date_ms: BASE_MS, from: { name: 'Ada Lovelace', address: 'ada@example.org' } },
  ]

  const timeline = buildThreadTimeline(messages)
  assert.deepEqual(
    timeline.nodes.map((node) => node.id),
    ['2', '10', '12', '20', 'undated'],
  )
  assert.equal(timeline.nodes[0].gapMs, null)
  assert.equal(timeline.nodes[3].gapMs, 2 * 60 * 60 * 1000)
  // Undated message must not produce a bogus multi-decade time gap divider.
  assert.equal(timeline.nodes[4].timestampMs, null)
  assert.equal(timeline.nodes[4].gapMs, null)
  assert.equal(timeline.nodes[4].gapDivider, null)
})

test('buildThreadTimeline flags >24h and >7d time gaps accurately on exact boundaries', () => {
  const messages = [
    { id: 'm1', dateMs: BASE_MS, address: 'a@example.org' },
    // Exactly 24h: NOT >24h
    { id: 'm2', dateMs: BASE_MS + DAY_GAP_MS, address: 'b@example.org' },
    // 24h + 1ms: >24h ('day')
    { id: 'm3', dateMs: BASE_MS + DAY_GAP_MS * 2 + 1, address: 'a@example.org' },
    // Exactly 7d after m3: still 'day', NOT >7d
    { id: 'm4', dateMs: BASE_MS + DAY_GAP_MS * 2 + 1 + WEEK_GAP_MS, address: 'b@example.org' },
    // 7d + 1ms after m4: >7d ('week')
    { id: 'm5', dateMs: BASE_MS + DAY_GAP_MS * 2 + 2 + WEEK_GAP_MS * 2, address: 'a@example.org' },
  ]

  const timeline = buildThreadTimeline(messages)
  assert.deepEqual(
    timeline.nodes.map((node) => node.gapDivider),
    [null, null, 'day', 'day', 'week'],
  )
  assert.equal(timeline.stats.dayGapCount, 2)
  assert.equal(timeline.stats.weekGapCount, 1)
  assert.equal(timeline.nodes[2].gapHours, 24)
  assert.equal(timeline.nodes[4].gapDays, 7)
})

test('buildThreadTimeline extracts attachment counts, unread, and starred markers across guvercin message shapes', () => {
  const messages = [
    {
      uid: '1',
      date_ms: BASE_MS,
      from: { name: 'Ada Lovelace', address: 'Ada@Example.ORG' },
      is_unread: true,
      is_starred: true,
      attachments: [
        { filename: 'spec.pdf', is_inline: false },
        { filename: 'logo.png', is_inline: true },
        { filename: 'budget.csv', isInline: false },
      ],
    },
    {
      id: '2',
      date_ms: BASE_MS + 60_000,
      name: 'Ada Lovelace',
      address: 'ada@example.org',
      seen: false,
      flagged: true,
      attachment_count: 3,
    },
    {
      id: '3',
      date_ms: BASE_MS + 120_000,
      from: '"Grace Hopper" <grace@example.org>',
      flags: ['\\Seen', '\\Flagged'],
      has_attachments: true,
    },
    {
      id: '4',
      date_ms: BASE_MS + 180_000,
      from: 'grace@example.org',
      seen: true,
      starred: false,
      attachments: [],
    },
  ]

  const timeline = buildThreadTimeline(messages)
  assert.deepEqual(timeline.nodes.map((n) => n.isUnread), [true, true, false, false])
  assert.deepEqual(timeline.nodes.map((n) => n.isStarred), [true, true, true, false])
  assert.deepEqual(timeline.nodes.map((n) => n.attachmentCount), [2, 3, 1, 0])
  assert.deepEqual(timeline.nodes.map((n) => n.hasAttachments), [true, true, true, false])

  assert.equal(timeline.stats.unreadCount, 2)
  assert.equal(timeline.stats.starredCount, 3)
  assert.equal(timeline.stats.totalAttachments, 6)
  assert.equal(timeline.stats.messagesWithAttachments, 3)
  // Normalized deduplication merges case variants and missing-name replies
  assert.equal(timeline.stats.participantCount, 2)
  assert.equal(timeline.nodes[3].sender.displayName, 'Grace Hopper')
  assert.equal(timeline.nodes[3].sender.initials, 'GH')
})

test('computeQuotedTextRatio calculates percentage of > and On ... wrote: lines cleanly', () => {
  assert.deepEqual(computeQuotedTextRatio(''), {
    totalLines: 0,
    quotedLines: 0,
    originalLines: 0,
    quotedRatio: 0,
  })

  const body = [
    'Sounds good to me.',
    '',
    'On Mon, 1 Jun 2026 at 10:00, Ada <ada@example.org> wrote:',
    '> Let us ship the scrubber local-only.',
    '  >> Sounds great.',
    '',
    'See you tomorrow!',
  ].join('\r\n')

  const metrics = computeQuotedTextRatio(body)
  assert.equal(metrics.totalLines, 5)
  assert.equal(metrics.quotedLines, 3)
  assert.equal(metrics.originalLines, 2)
  assert.equal(metrics.quotedRatio, 60)

  const timeline = buildThreadTimeline([
    { id: '1', dateMs: BASE_MS, address: 'a@example.org', plain_body: 'First line\nSecond line' },
    { id: '2', dateMs: BASE_MS + 1000, address: 'b@example.org', body },
  ])
  assert.equal(timeline.nodes[0].quotedRatio, 0)
  assert.equal(timeline.nodes[1].quotedRatio, 60)
  // 3 quoted lines out of (2 + 5) = 7 total non-empty lines -> 42.9%
  assert.equal(timeline.stats.quotedLines, 3)
  assert.equal(timeline.stats.totalLines, 7)
  assert.equal(timeline.stats.quotedRatio, 42.9)
})

test('computeAvatarInitials is deterministic across names, emails, Unicode, and empty inputs', () => {
  assert.equal(computeAvatarInitials('Ada Lovelace', 'ada@example.org'), 'AL')
  assert.equal(computeAvatarInitials('Ada Augusta Lovelace', ''), 'AL')
  assert.equal(computeAvatarInitials('Ada', 'ada@example.org'), 'AD')
  assert.equal(computeAvatarInitials('', 'grace@example.org'), 'GR')
  assert.equal(computeAvatarInitials('Özge Yılmaz', ''), 'ÖY')
  assert.equal(computeAvatarInitials('', ''), '??')
})

test('findNextUnreadMessageId advances through unread messages and wraps cleanly', () => {
  const timeline = buildThreadTimeline([
    { id: 'm1', dateMs: BASE_MS, seen: true, address: 'a@example.org' },
    { id: 'm2', dateMs: BASE_MS + 1000, seen: false, address: 'b@example.org' },
    { id: 'm3', dateMs: BASE_MS + 2000, seen: true, address: 'a@example.org' },
    { id: 'm4', dateMs: BASE_MS + 3000, seen: false, address: 'c@example.org' },
    { id: 'm5', dateMs: BASE_MS + 4000, seen: true, address: 'a@example.org' },
  ])

  assert.equal(findNextUnreadMessageId(timeline, null), 'm2')
  assert.equal(findNextUnreadMessageId(timeline, 'missing'), 'm2')
  assert.equal(findNextUnreadMessageId(timeline, 'm1'), 'm2')
  assert.equal(findNextUnreadMessageId(timeline, 'm2'), 'm4')
  assert.equal(findNextUnreadMessageId(timeline, 'm3'), 'm4')
  // Wraps past m5 back to m2
  assert.equal(findNextUnreadMessageId(timeline, 'm4'), 'm2')
  assert.equal(findNextUnreadMessageId(timeline, 'm5'), 'm2')

  // Single unread message wraps back to itself
  const singleUnread = buildThreadTimeline([
    { id: '1', dateMs: BASE_MS, seen: true, address: 'a@example.org' },
    { id: '2', dateMs: BASE_MS + 1000, seen: false, address: 'b@example.org' },
  ])
  assert.equal(findNextUnreadMessageId(singleUnread, 2), '2')

  // All read returns null
  const allRead = buildThreadTimeline([
    { id: '1', dateMs: BASE_MS, seen: true, address: 'a@example.org' },
  ])
  assert.equal(findNextUnreadMessageId(allRead, '1'), null)
  assert.equal(findNextUnreadMessageId([], null), null)
})

test('summarizeThreadParticipants returns ordered unique participants with active timestamps and reply shares', () => {
  const messages = [
    { id: '1', dateMs: BASE_MS, from: { name: 'Ada Lovelace', address: 'ada@example.org' }, seen: true },
    { id: '2', dateMs: BASE_MS + 60_000, from: { name: 'Grace Hopper', address: 'grace@example.org' }, seen: false },
    { id: '3', dateMs: BASE_MS + 120_000, from: { name: 'Ada Lovelace', address: 'ADA@example.org' }, seen: true },
    { id: '4', dateMs: BASE_MS + 180_000, from: { name: 'Alan Turing', address: 'alan@example.org' }, seen: false },
  ]

  const timeline = buildThreadTimeline(messages)
  const summaryFromTimeline = summarizeThreadParticipants(timeline)
  const summaryFromRaw = summarizeThreadParticipants(messages)

  assert.deepEqual(summaryFromTimeline, summaryFromRaw)
  assert.equal(summaryFromTimeline.length, 3)

  // Ada has 2/4 (50%), then Alan (1/4, lastActiveMs 180s) ahead of Grace (1/4, lastActiveMs 60s)
  assert.deepEqual(
    summaryFromTimeline.map((p) => ({
      email: p.email,
      initials: p.initials,
      count: p.messageCount,
      share: p.replyShare,
      first: p.firstActiveMs,
      last: p.lastActiveMs,
    })),
    [
      {
        email: 'ada@example.org',
        initials: 'AL',
        count: 2,
        share: 50,
        first: BASE_MS,
        last: BASE_MS + 120_000,
      },
      {
        email: 'alan@example.org',
        initials: 'AT',
        count: 1,
        share: 25,
        first: BASE_MS + 180_000,
        last: BASE_MS + 180_000,
      },
      {
        email: 'grace@example.org',
        initials: 'GH',
        count: 1,
        share: 25,
        first: BASE_MS + 60_000,
        last: BASE_MS + 60_000,
      },
    ],
  )
})
