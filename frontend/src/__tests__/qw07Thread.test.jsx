// @vitest-environment jsdom
import { expect, test, vi } from 'vitest'
import ThreadConversationView from '../components/ThreadConversationView.jsx'
import { click, render } from './render.jsx'

vi.mock('react-i18next', () => {
    const t = (key) => key
    return { useTranslation: () => ({ t, i18n: { language: 'en' } }) }
})

const message = (uid, unread, extra = {}) => ({
    mailbox: 'INBOX', uid, uid_validity: 7, date_ms: Number(uid), subject: 'Plan',
    from: { name: `Sender ${uid}` }, is_unread: unread, ...extra,
})
const expandedStates = () => [...document.querySelectorAll('.thread-view__toggle')].map((node) => node.getAttribute('aria-expanded'))

test('excludes read anchor and newest', async () => {
    const onOpenMessage = vi.fn()
    const thread = { messages: [message('1', false, { is_anchor: true }), message('2', true), message('3', false)] }
    await render(<ThreadConversationView accountId={1} thread={thread} onOpenMessage={onOpenMessage} />)
    // By default the anchor, the unread and the newest message are open.
    expect(expandedStates()).toEqual(['true', 'true', 'true'])
    await click('Expand unread only')
    expect(expandedStates()).toEqual(['false', 'true', 'false'])
    expect(onOpenMessage).not.toHaveBeenCalled()
    // The ordinary controls keep working afterwards.
    await click('Expand all')
    expect(expandedStates()).toEqual(['true', 'true', 'true'])
})

test('a new UIDVALIDITY generation brings the first-open rule back', async () => {
    const make = (uidValidity) => ({
        messages: [message('1', false, { is_anchor: true, uid_validity: uidValidity }), message('2', true, { uid_validity: uidValidity }), message('3', false, { uid_validity: uidValidity })],
    })
    await render(<ThreadConversationView accountId={1} thread={make(7)} />)
    await click('Expand unread only')
    expect(expandedStates()).toEqual(['false', 'true', 'false'])
    await render(<ThreadConversationView accountId={1} thread={make(8)} />)
    expect(expandedStates()).toEqual(['true', 'true', 'true'])
    await render(<ThreadConversationView accountId={2} thread={make(8)} />)
    expect(expandedStates()).toEqual(['true', 'true', 'true'])
})

test('the button is disabled when everything is read', async () => {
    await render(<ThreadConversationView accountId={1} thread={{ messages: [message('1', false), message('2', false)] }} />)
    const button = [...document.querySelectorAll('button')].find((node) => node.textContent === 'Expand unread only')
    expect(button.disabled).toBe(true)
    expect(button.getAttribute('type')).toBe('button')
    expect(button.hasAttribute('aria-pressed')).toBe(false)
})
