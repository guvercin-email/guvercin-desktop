// @vitest-environment jsdom
import { act, useState } from 'react'
import { expect, test, vi } from 'vitest'
import SearchQueryBar from '../components/SearchQueryBar.jsx'
import { changeValue, render } from './render.jsx'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: key => key }) }))

const input = () => document.querySelector('[role=combobox]')
const options = () => [...document.querySelectorAll('[role=option]')]
const active = () => document.getElementById(input().getAttribute('aria-activedescendant'))
const type = value => act(async () => changeValue(input(), value))
const focus = () => act(async () => input().focus())
const click = node => act(async () => node.click())

async function key(key, options = {}, target = input()) {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, ...options })
    await act(async () => target.dispatchEvent(event))
    return event.defaultPrevented
}

test('combobox cycles suggestions with keyboard, completes fields and values, then submits a plan', async () => {
    const search = vi.fn()
    await render(<SearchQueryBar onSearch={search} />)
    await focus()
    expect(input().getAttribute('aria-label')).toBe('Search mail')
    expect(input().getAttribute('aria-expanded')).toBe('true')
    expect(document.getElementById(input().getAttribute('aria-controls')).role).toBe('listbox')
    expect(options()).toHaveLength(8)
    expect(active()).toBeNull()
    await type('i')
    await key('ArrowUp')
    expect(active().textContent).toBe('in:')
    await key('ArrowDown')
    expect(active().textContent).toBe('is:')
    expect(active().getAttribute('aria-selected')).toBe('true')
    expect(await key('Tab')).toBe(true)
    expect(input().value).toBe('is:')
    expect(active()).toBeNull()
    await key('ArrowDown')
    await key('ArrowDown')
    await key('Enter')
    expect(search).not.toHaveBeenCalled()
    expect(input().value).toBe('is:starred ')
    expect(input().getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(input())
    await key('Enter')
    expect(search).toHaveBeenCalledOnce()
    const [query] = search.mock.calls[0]
    expect(query.postFilter({ flagged: true })).toBe(true)
    expect(query.matches({ flagged: false })).toBe(false)
})

test('unselected Tab and Shift+Tab allow focus to leave, Escape dismisses before delegating', async () => {
    const escape = vi.fn()
    await render(<SearchQueryBar onEscape={escape} />)
    await focus()
    expect(await key('Tab')).toBe(false)
    await key('ArrowDown')
    expect(await key('Tab', { shiftKey: true })).toBe(false)
    expect(await key('Escape')).toBe(true)
    expect(options()).toHaveLength(0)
    expect(escape).not.toHaveBeenCalled()
    await key('Escape')
    expect(escape).toHaveBeenCalledOnce()
    await key('ArrowUp')
    expect(active()).toBe(options().at(-1))
    await act(async () => input().blur())
    expect(options()).toHaveLength(0)
})

test('Ctrl or Cmd+F selects the query and releases the shortcut on unmount', async () => {
    await render(<SearchQueryBar defaultValue="report" />)
    for (const modifier of ['metaKey', 'ctrlKey']) {
        expect(await key('f', { [modifier]: true }, document)).toBe(true)
        expect(document.activeElement).toBe(input())
        expect([input().selectionStart, input().selectionEnd]).toEqual([0, 6])
    }
    await render(null)
    expect(await key('f', { ctrlKey: true }, document)).toBe(false)
})

test('controlled RTL chips select only their own value after emoji, dotted I and escaped quotes', async () => {
    const raw = String.raw`📬 İ "from:ali" -from:"Ada \"A\""  to:علي`
    function Controlled() {
        const [value, setValue] = useState(raw)
        return <SearchQueryBar dir="rtl" value={value} onChange={setValue} />
    }
    await render(<Controlled />)
    expect(input().closest('[dir=rtl]')).toBeTruthy()
    const edits = document.querySelectorAll('button[aria-label^="Edit"]')
    expect(edits).toHaveLength(2)
    expect(edits[0].textContent).toBe(String.raw`-from:"Ada \"A\""`)
    await click(edits[0])
    expect(document.activeElement).toBe(input())
    expect(raw.slice(input().selectionStart, input().selectionEnd)).toBe(String.raw`"Ada \"A\""`)
    await click(document.querySelector('button[aria-label="Remove to:علي"]'))
    expect(input().value).toBe(raw.slice(0, raw.indexOf('  to:')))
    await click(document.querySelector('button[aria-label^="Remove"]'))
    expect(input().value).toBe('📬 İ "from:ali"')
    expect(document.activeElement).toBe(input())
})

test('removing a chip also removes dangling NOT and AND without disturbing the next expression', async () => {
    await render(<SearchQueryBar defaultValue="hello AND NOT from:ada OR world" />)
    await click(document.querySelector('button[aria-label="Remove NOT from:ada"]'))
    expect(input().value).toBe('hello OR world')
    expect(input().getAttribute('aria-invalid')).toBe('false')
})

test('clicking a local value hint replaces a mid-query token and keeps later conditions', async () => {
    await render(<SearchQueryBar defaultValue="📬 -folder:te is:read" folders={['Team A']} />)
    await focus()
    await act(async () => {
        input().setSelectionRange('📬 -folder:te'.length, '📬 -folder:te'.length)
        input().click()
    })
    expect(options()[0].textContent).toBe('-folder:"Team A"')
    await click(options()[0])
    expect(input().value).toBe('📬 -folder:"Team A" is:read')
    expect(input().selectionStart).toBe('📬 -folder:"Team A"'.length)
    expect(options()).toHaveLength(0)
})

test('Enter on an invalid draft selects the offending span, with a linked error and no submission', async () => {
    const search = vi.fn()
    await render(<SearchQueryBar onSearch={search} />)
    await type('📬 after:2026-02-30')
    expect(input().getAttribute('aria-invalid')).toBe('true')
    const error = document.getElementById(input().getAttribute('aria-describedby'))
    expect(error.textContent).toContain('YYYY-MM-DD')
    await key('Enter')
    expect(search).not.toHaveBeenCalled()
    expect(input().selectionStart).toBe(3)
    expect(input().selectionEnd).toBe(input().value.length)
    await type('📬 after:2026-02-28')
    expect(input().hasAttribute('aria-describedby')).toBe(false)
    await click(document.querySelector('.search-query-bar__submit'))
    expect(search.mock.calls[0][0].payload.dateStart).toBe('2026-02-28')
})

test('IME composition suppresses completion, diagnostics and Enter until committed', async () => {
    const search = vi.fn()
    await render(<SearchQueryBar onSearch={search} contacts={['山田']} />)
    await focus()
    const compose = name => act(async () => input().dispatchEvent(new CompositionEvent(name, { bubbles: true })))
    await compose('compositionstart')
    await type('from:')
    expect(input().getAttribute('aria-invalid')).toBe('false')
    await type('from:山')
    expect(options()).toHaveLength(0)
    expect(await key('Enter')).toBe(false)
    await compose('compositionend')
    expect(options()[0].textContent).toBe('from:山田')
    expect(await key('Enter', { isComposing: true })).toBe(false)
    expect(search).not.toHaveBeenCalled()
    await key('Enter')
    expect(search.mock.calls[0][0].payload.from).toBe('山')
})

test('switches to a readable token pair when a custom theme gives text and surface insufficient contrast', async () => {
    const root = document.documentElement
    const original = root.getAttribute('style')
    const apply = (text, background) => act(async () => {
        root.style.setProperty('--c-text-1', text)
        root.style.setProperty('--c-surface-2', background)
        root.style.setProperty('--c-button-inverse-text', '#161718')
        root.style.setProperty('--c-button-inverse-bg', '#fff')
    })
    try {
        await apply('#161718', '#ffffff')
        await render(<SearchQueryBar />)
        const bar = document.querySelector('[role=search]')
        expect(bar.dataset.palette).toBe('surface')
        await apply('#f2f3f5', '#202225')
        expect(bar.dataset.palette).toBe('surface')
        await apply('rgb(119, 119, 119)', '#fff') // 4.48:1
        expect(bar.dataset.palette).toBe('inverse')
        await apply('rgb(118, 118, 118)', '#fff') // 4.54:1
        expect(bar.dataset.palette).toBe('surface')
    } finally {
        await act(async () => {
            if (original === null) root.removeAttribute('style')
            else root.setAttribute('style', original)
        })
    }
})
