// @vitest-environment jsdom
import { act } from 'react'
import { beforeAll, expect, test, vi } from 'vitest'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import InboxHealthModal from '../components/InboxHealthModal.jsx'
import { button, click, render } from './render.jsx'

const i18n = createInstance()
beforeAll(async () => {
    await i18n.init({
        lng: 'en', resources: { en: { translation: {} } },
        keySeparator: false, nsSeparator: false, interpolation: { escapeValue: false },
    })
})

const mails = [
    { from: 'News <News@Example.org>', seen: false, date: '2026-01-01T12:00:00Z', size: 500 },
    { address: 'news@example.org', seen: false },
    { address: 'news@example.org', seen: true },
    { address: 'files@example.org', seen: true, size: 3500000, attachment_count: 3 },
]
const privacy = 'Calculated 100% locally from cached mail. Nothing leaves this device.'

function show(props = {}) {
    return render(
        <I18nextProvider i18n={i18n}>
            <InboxHealthModal open mails={mails} timeZone="UTC" {...props} />
        </I18nextProvider>,
    )
}

function dialog() {
    return document.querySelector('dialog[open]')
}

function card(label) {
    const term = [...dialog().querySelectorAll('dt')].find((node) => node.textContent === label)
    return term.parentElement.querySelector('dd').textContent
}

async function press(key, options) {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })
    await act(async () => document.activeElement.dispatchEvent(event))
    return event
}

test('shows a labelled dialog with local totals, recommendations, ranked lists and exact privacy text', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await show({ onFilterSender: vi.fn() })
    expect(dialog().getAttribute('aria-modal')).toBe('true')
    expect(document.getElementById(dialog().getAttribute('aria-labelledby')).textContent).toBe('Inbox health')
    expect(dialog().querySelector('header').textContent).toContain('50/100')
    expect(card('Unread ratio')).toBe('50%')
    expect(card('Noisy senders')).toBe('1')
    expect(card('Suggested quiet hours')).toBe('22:00–06:00')
    const tips = dialog().querySelectorAll('ol li')
    expect(tips).toHaveLength(3)
    expect(tips[0].textContent).toContain('news@example.org')
    expect(tips[1].textContent).toContain('files@example.org')
    expect(tips[2].textContent).toContain('22:00–06:00')
    const [noisy, largest] = dialog().querySelectorAll('ul')
    expect(noisy.children).toHaveLength(1)
    expect(noisy.textContent).toContain('2 of 3 unread · 67%')
    expect(largest.firstElementChild.textContent).toContain('files@example.org')
    expect(largest.firstElementChild.textContent).toContain('3.5 MB · Attachments: 3')
    expect(largest.lastElementChild.textContent).toContain('news@example.org')
    expect(dialog().querySelector('footer').textContent).toBe(privacy)
    expect(fetch).not.toHaveBeenCalled()
    expect(localStorage.length).toBe(0)
    expect(sessionStorage.length).toBe(0)
})

test('filter buttons identify and pass only the normalized sender, including after a snapshot change', async () => {
    const onFilterSender = vi.fn()
    await show({ onFilterSender })
    const filter = button('Filter by sender')
    const address = document.getElementById(filter.getAttribute('aria-describedby'))
    expect(address.textContent).toBe('news@example.org')
    expect(address.querySelector('bdi').dir).toBe('ltr')
    expect(onFilterSender).not.toHaveBeenCalled()
    await click('Filter by sender')
    expect(onFilterSender).toHaveBeenCalledExactlyOnceWith('news@example.org')
    await show({ mails: Array(2).fill({ address: 'new@example.org', seen: false }), onFilterSender })
    expect(card('Unread ratio')).toBe('100%')
    expect(dialog().textContent).not.toContain('news@example.org')
    await click('Filter by sender')
    expect(onFilterSender).toHaveBeenLastCalledWith('new@example.org')
})

test('both lists stay short while the noisy sender count covers the full snapshot', async () => {
    const many = Array.from({ length: 8 }, (_, n) => ({ address: n + '@example.org', seen: false, size: n + 1 }))
    await show({ mails: [...many, ...many], onFilterSender: vi.fn() })
    expect(card('Noisy senders')).toBe('8')
    for (const list of dialog().querySelectorAll('ul')) expect(list.children).toHaveLength(5)
    expect(dialog().querySelectorAll('button')).toHaveLength(6)
})

test('empty and incomplete data show honest placeholders without invented times, sizes or filter targets', async () => {
    await show({ mails: [] })
    expect(dialog().textContent).toContain('No cached mail to analyze yet.')
    expect(dialog().textContent).not.toContain('/100')
    expect(dialog().querySelector('footer').textContent).toBe(privacy)
    await show({ mails: [{ date: 'oops', seen: true }] })
    expect(card('Suggested quiet hours')).toBe('—')
    expect(dialog().textContent).toContain('No valid arrival times')
    expect(dialog().textContent).toContain('No size or attachment data available.')
    expect(dialog().textContent).not.toMatch(/NaN|undefined|Invalid Date|Filter by sender/)
    await show({ mails: [{ address: 'files@example.org', has_attachments: true }] })
    expect(dialog().querySelector('ul').textContent).toContain('Attachments: 1')
    expect(dialog().textContent).not.toContain('0 byte')
})

test('Tab and Shift+Tab stay inside, Escape calls the latest handler and closing restores the opener', async () => {
    const opener = document.createElement('button')
    document.body.append(opener)
    opener.focus()
    const oldClose = vi.fn()
    const onClose = vi.fn()
    const onFilterSender = vi.fn()
    await show({ open: false, onClose })
    expect(dialog()).toBeNull()
    expect(document.activeElement).toBe(opener)
    await show({ onClose: oldClose, onFilterSender })
    const close = dialog().querySelector('[aria-label="Close"]')
    expect(document.activeElement).toBe(close)
    expect((await press('Tab', { shiftKey: true })).defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(button('Filter by sender'))
    await show({ onClose, onFilterSender })
    expect(document.activeElement).toBe(button('Filter by sender'))
    await press('Tab')
    expect(document.activeElement).toBe(close)
    await press('Tab')
    expect(document.activeElement).toBe(dialog().querySelector('[role="region"]'))
    await press('Escape', { isComposing: true })
    expect(onClose).not.toHaveBeenCalled()
    expect((await press('Escape')).defaultPrevented).toBe(true)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(oldClose).not.toHaveBeenCalled()
    await show({ open: false })
    expect(dialog()).toBeNull()
    expect(document.activeElement).toBe(opener)
    expect((await press('Tab')).defaultPrevented).toBe(false)
    expect((await press('Escape')).defaultPrevented).toBe(false)
    expect(onClose).toHaveBeenCalledTimes(1)
})

test('native cancel and the close button request dismissal and respect an explicit return focus target', async () => {
    const onClose = vi.fn()
    const target = document.createElement('button')
    document.body.append(target)
    await show({ onClose, returnFocusRef: { current: target } })
    const cancel = new Event('cancel', { cancelable: true })
    await act(async () => dialog().dispatchEvent(cancel))
    expect(cancel.defaultPrevented).toBe(true)
    expect(onClose).toHaveBeenCalledTimes(1)
    await click('×')
    expect(onClose).toHaveBeenCalledTimes(2)
    await show({ open: false })
    expect(document.activeElement).toBe(target)
})
