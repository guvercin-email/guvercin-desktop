// @vitest-environment jsdom
import { act } from 'react'
import { expect, test, vi } from 'vitest'
import { LayoutFrame, MailDynamicLayout } from '../pages/dashboard/dashboardShared.jsx'
import { READER_FOCUS_HIDDEN_BARS } from '../utils/readerFocus.js'
import { render } from './render.jsx'

vi.mock('react-i18next', () => {
    const t = (key, vars) => key.replace(/\{\{(\w+)\}\}/g, (_, name) => `${vars?.[name] ?? ''}`)
    return { useTranslation: () => ({ t, i18n: { language: 'en' } }) }
})
vi.mock('../components/Avatar.jsx', () => ({ default: () => null }))

const { default: ReaderHeader } = await import('../pages/dashboard/ReaderHeader.jsx')

const layout = (focus) => (
    <LayoutFrame region="left" bar={<nav className="apps"><button type="button">Calendar</button></nav>} hidden={focus}>
        <MailDynamicLayout
            className={focus ? 'db-reader-focus' : ''}
            hiddenBars={focus ? READER_FOCUS_HIDDEN_BARS : undefined}
            layoutData={{ top: ['tabs'], bottom: [], left: ['mailboxes', 'maillist'], right: [] }}
            mailboxesBar={<div className="folders"><button type="button">Inbox</button></div>}
            maillistBar={<ul className="list"><li><button type="button">Row</button></li></ul>}
            tabsBar={<div className="tabs"><button type="button">Tab</button></div>}
            toolsBar={null}
            centerPlane={<div className="db-right-panel"><iframe title="mail-content" /></div>}
        />
    </LayoutFrame>
)

test('focus_keeps_same_iframe_and_hidden_controls_untabbable', async () => {
    await render(layout(false))
    const iframe = document.querySelector('iframe')
    const list = document.querySelector('.list')
    const regionOf = (selector) => document.querySelector(selector).parentElement
    expect(regionOf('.list').hasAttribute('inert')).toBe(false)

    await render(layout(true))
    // Same nodes: nothing was unmounted or re-created, so the iframe never reloads.
    expect(document.querySelector('iframe')).toBe(iframe)
    expect(document.querySelector('.list')).toBe(list)
    for (const selector of ['.apps', '.folders', '.list', '.tabs']) {
        const region = regionOf(selector)
        expect(region.hasAttribute('inert'), selector).toBe(true)
        expect(region.style.display, selector).toBe('none')
    }
    expect(iframe.closest('[inert]')).toBeNull()
    expect(document.querySelector('.db-reader-focus')).not.toBeNull()

    await render(layout(false))
    expect(document.querySelector('iframe')).toBe(iframe)
    expect(regionOf('.list').hasAttribute('inert')).toBe(false)
    expect(regionOf('.list').style.display).toBe('contents')
})

test('the reader header toggle reports its state and why it is unavailable', async () => {
    const onToggle = vi.fn()
    const buttonRef = { current: null }
    const header = (focusMode) => (
        <ReaderHeader accountId={1} subject="Long read" dateLabel="today"
            mail={{ id: '1', address: 'ada@example.com', name: 'Ada' }} focusMode={focusMode} />
    )
    await render(header({ id: 'focus', active: false, onToggle, buttonRef, hint: 'Z', disabledReason: '' }))
    const button = buttonRef.current
    expect(button.getAttribute('aria-label')).toBe('Focus reading')
    expect(button.getAttribute('aria-pressed')).toBe('false')
    expect(button.title).toBe('Focus reading (Z)')
    await act(async () => button.click())
    expect(onToggle).toHaveBeenCalledTimes(1)

    await render(header({ id: 'focus', active: true, onToggle, buttonRef, hint: 'Z', disabledReason: '' }))
    expect(buttonRef.current.getAttribute('aria-pressed')).toBe('true')

    await render(header({ id: 'focus', active: false, onToggle, buttonRef, disabledReason: 'Message not downloaded for offline use.' }))
    expect(buttonRef.current.disabled).toBe(true)
    expect(document.getElementById(buttonRef.current.getAttribute('aria-describedby')).textContent)
        .toBe('Message not downloaded for offline use.')

    await render(header(null))
    expect(document.querySelector('.db-reader-focus-toggle')).toBeNull()
})
