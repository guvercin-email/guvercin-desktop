// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { act } from 'react'
import { expect, test, vi } from 'vitest'
import ThreadTimelineBar from '../components/ThreadTimelineBar.jsx'
import { DAY_GAP_MS, WEEK_GAP_MS } from '../utils/threadTimeline.js'
import { render } from './render.jsx'

vi.mock('react-i18next', () => {
  const t = (key, params = {}) =>
    String(key).replace(/\{\{(\w+)\}\}/g, (_, token) => (
      params && token in params ? String(params[token]) : `{{${token}}}`
    ))
  return {
    useTranslation: () => ({ t, i18n: { language: 'en-US', resolvedLanguage: 'en-US' } }),
  }
})

const BASE_MS = Date.parse('2026-06-01T10:00:00.000Z')

const sampleMessages = [
  {
    id: 'm3',
    dateMs: BASE_MS + DAY_GAP_MS * 2 + WEEK_GAP_MS + 3600_000,
    from: { name: 'Grace Hopper', address: 'grace@example.org' },
    isUnread: true,
    isStarred: false,
    attachments: [{ filename: 'notes.pdf', is_inline: false }],
    plain_body: 'Looks solid!\nOn Mon, 1 Jun 2026 Ada wrote:\n> Ship it?',
  },
  {
    id: 'm1',
    dateMs: BASE_MS,
    from: { name: 'Ada Lovelace', address: 'ada@example.org' },
    isUnread: false,
    isStarred: true,
    plain_body: 'Initial draft for guvercin timeline.',
  },
  {
    id: 'm2',
    dateMs: BASE_MS + DAY_GAP_MS + 7200_000,
    from: { name: 'Alan Turing', address: 'alan@example.org' },
    isUnread: true,
    isStarred: true,
    attachment_count: 2,
    plain_body: 'Reviewed.\n> Initial draft for guvercin timeline.',
  },
]

const nodeButtons = () => [...document.querySelectorAll('.thread-timeline__node')]
const jumpButton = () => document.querySelector('.thread-timeline__jump-unread')
const pressKey = (target, key) => act(async () => {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
})

test('renders nothing when given an empty message list', async () => {
  await render(<ThreadTimelineBar messages={[]} />)
  expect(document.querySelector('nav.thread-timeline')).toBeNull()
})

test('renders participant count, quoted ratio, gap dividers, and sorted clickable nodes with marker dots', async () => {
  const fetchSpy = vi.fn()
  vi.stubGlobal('fetch', fetchSpy)
  const onSelectMessage = vi.fn()

  await render(
    <ThreadTimelineBar
      messages={sampleMessages}
      activeMessageId="m1"
      onSelectMessage={onSelectMessage}
    />,
  )

  const nav = document.querySelector('nav.thread-timeline')
  expect(nav).not.toBeNull()
  expect(nav.getAttribute('data-orientation')).toBe('horizontal')
  expect(nav.textContent).toContain('guvercin')
  expect(nav.textContent).not.toMatch(/Güvercin|Guvercin/)

  expect(document.querySelector('[data-testid="timeline-participant-count"]').textContent)
    .toContain('3 participants')
  expect(document.querySelector('[data-testid="timeline-quoted-ratio"]').textContent)
    .toContain('50% quoted')

  const nodes = nodeButtons()
  expect(nodes.map((btn) => btn.getAttribute('data-message-id'))).toEqual(['m1', 'm2', 'm3'])
  expect(nodes[0].getAttribute('aria-current')).toBe('step')
  expect(nodes[1].getAttribute('aria-current')).toBeNull()

  // Marker dots on each node:
  // m1: starred only
  expect(nodes[0].querySelector('[data-marker="unread"]')).toBeNull()
  expect(nodes[0].querySelector('[data-marker="attachment"]')).toBeNull()
  expect(nodes[0].querySelector('[data-marker="star"]')).not.toBeNull()

  // m2: unread + attachment + star
  expect(nodes[1].querySelector('[data-marker="unread"]')).not.toBeNull()
  expect(nodes[1].querySelector('[data-marker="attachment"]')).not.toBeNull()
  expect(nodes[1].querySelector('[data-marker="star"]')).not.toBeNull()
  expect(nodes[1].getAttribute('aria-label')).toContain('2 attachments')

  // m3: unread + attachment, no star
  expect(nodes[2].querySelector('[data-marker="unread"]')).not.toBeNull()
  expect(nodes[2].querySelector('[data-marker="attachment"]')).not.toBeNull()
  expect(nodes[2].querySelector('[data-marker="star"]')).toBeNull()

  // Gap dividers (>24h before m2, >7d before m3)
  const dividers = [...document.querySelectorAll('[role="separator"]')]
  expect(dividers.map((d) => d.getAttribute('data-gap-divider'))).toEqual(['day', 'week'])

  await act(async () => nodes[2].click())
  expect(onSelectMessage).toHaveBeenCalledTimes(1)
  expect(onSelectMessage).toHaveBeenCalledWith(
    'm3',
    expect.objectContaining({ id: 'm3', isUnread: true, attachmentCount: 1 }),
  )
  expect(fetchSpy).not.toHaveBeenCalled()
})

test('Jump to next unread advances cleanly and wraps back to the first unread node', async () => {
  const onSelectMessage = vi.fn()

  await render(
    <ThreadTimelineBar
      messages={sampleMessages}
      activeMessageId="m1"
      onSelectMessage={onSelectMessage}
    />,
  )

  expect(jumpButton().disabled).toBe(false)
  expect(jumpButton().textContent).toContain('Jump to next unread')
  expect(jumpButton().textContent).toContain('2')

  await act(async () => jumpButton().click())
  expect(onSelectMessage).toHaveBeenLastCalledWith('m2', expect.objectContaining({ id: 'm2' }))

  await render(
    <ThreadTimelineBar
      messages={sampleMessages}
      activeMessageId="m2"
      onSelectMessage={onSelectMessage}
    />,
  )
  await act(async () => jumpButton().click())
  expect(onSelectMessage).toHaveBeenLastCalledWith('m3', expect.objectContaining({ id: 'm3' }))

  // Wrapping from m3 (last unread) returns to m2 (first unread)
  await render(
    <ThreadTimelineBar
      messages={sampleMessages}
      activeMessageId="m3"
      onSelectMessage={onSelectMessage}
    />,
  )
  await act(async () => jumpButton().click())
  expect(onSelectMessage).toHaveBeenLastCalledWith('m2', expect.objectContaining({ id: 'm2' }))
})

test('Jump to next unread button is disabled when every message is read', async () => {
  const allRead = sampleMessages.map((m) => ({ ...m, isUnread: false }))
  const onSelectMessage = vi.fn()
  await render(<ThreadTimelineBar messages={allRead} activeMessageId="m1" onSelectMessage={onSelectMessage} />)
  expect(jumpButton().disabled).toBe(true)
  expect(jumpButton().getAttribute('aria-label')).toBe('No unread messages')
  await act(async () => jumpButton().click())
  expect(onSelectMessage).not.toHaveBeenCalled()
})

test('keyboard Left/Right, Home/End navigation moves focus and selection without leaking shortcuts', async () => {
  const parentKeyDown = vi.fn()
  const onSelectMessage = vi.fn()

  await render(
    <div onKeyDown={parentKeyDown}>
      <ThreadTimelineBar
        messages={sampleMessages}
        activeMessageId="m1"
        onSelectMessage={onSelectMessage}
      />
    </div>,
  )

  const nodes = nodeButtons()
  expect(nodes.map((node) => node.tabIndex)).toEqual([0, -1, -1])

  nodes[0].focus()
  await pressKey(nodes[0], 'ArrowRight')
  expect(document.activeElement).toBe(nodes[1])
  expect(onSelectMessage).toHaveBeenLastCalledWith('m2', expect.objectContaining({ id: 'm2' }))

  await pressKey(nodes[1], 'End')
  expect(document.activeElement).toBe(nodes[2])
  expect(onSelectMessage).toHaveBeenLastCalledWith('m3', expect.objectContaining({ id: 'm3' }))

  await pressKey(nodes[2], 'ArrowLeft')
  expect(document.activeElement).toBe(nodes[1])
  expect(onSelectMessage).toHaveBeenLastCalledWith('m2', expect.objectContaining({ id: 'm2' }))

  await pressKey(nodes[1], 'Home')
  expect(document.activeElement).toBe(nodes[0])
  expect(onSelectMessage).toHaveBeenLastCalledWith('m1', expect.objectContaining({ id: 'm1' }))

  // Arrow keys handled by scrubber must not bubble to global reader shortcuts
  expect(parentKeyDown).not.toHaveBeenCalled()
})

test('vertical orientation renders sender details and supports Up/Down alongside Left/Right keys', async () => {
  const onSelectMessage = vi.fn()
  await render(
    <ThreadTimelineBar
      messages={sampleMessages}
      activeMessageId="m1"
      orientation="vertical"
      onSelectMessage={onSelectMessage}
    />,
  )

  const nav = document.querySelector('nav.thread-timeline')
  expect(nav.classList.contains('thread-timeline--vertical')).toBe(true)
  expect(nav.getAttribute('data-orientation')).toBe('vertical')
  expect(document.querySelectorAll('.thread-timeline__node-sender')).toHaveLength(3)

  const nodes = nodeButtons()
  nodes[0].focus()
  await pressKey(nodes[0], 'ArrowDown')
  expect(document.activeElement).toBe(nodes[1])
  expect(onSelectMessage).toHaveBeenLastCalledWith('m2', expect.objectContaining({ id: 'm2' }))

  await pressKey(nodes[1], 'ArrowUp')
  expect(document.activeElement).toBe(nodes[0])
  expect(onSelectMessage).toHaveBeenLastCalledWith('m1', expect.objectContaining({ id: 'm1' }))
})

test('renders untrusted sender names safely as text without injecting HTML and uses zero hardcoded colors in CSS', async () => {
  const malicious = '<img src="https://example.org/x" onerror="alert(1)">'
  await render(
    <ThreadTimelineBar
      messages={[{ id: '1', dateMs: BASE_MS, from: { name: malicious, address: 'x@example.org' } }]}
      orientation="vertical"
    />,
  )
  expect(document.querySelector('img')).toBeNull()
  expect(document.querySelector('.thread-timeline__node-sender').textContent).toBe(malicious)

  const css = readFileSync(path.resolve(process.cwd(), 'src/components/ThreadTimelineBar.css'), 'utf8')
  expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i)
  expect(css).not.toMatch(/\brgba?\s*\(/i)
  expect(css).not.toMatch(/\bhsla?\s*\(/i)
})
