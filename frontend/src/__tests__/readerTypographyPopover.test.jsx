// @vitest-environment jsdom
import { act } from 'react'
import { readFileSync } from 'node:fs'
import { expect, test, vi } from 'vitest'
import { contrastRatio } from '../utils/darkModeRescue.js'
import ReaderTypographyPopover, {
    DEFAULT_READER_TYPOGRAPHY, readerTypographyStyle,
} from '../components/ReaderTypographyPopover.jsx'
import { button, click, render } from './render.jsx'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key) => key }) }))

const trigger = () => document.querySelector('[aria-haspopup="dialog"]')
const panel = () => document.querySelector('[role="dialog"]')
const checked = () => [...panel().querySelectorAll('input[type="radio"]:checked')].map((input) => input.value)
const toggle = () => panel().querySelector('input[type="checkbox"]')
const choose = (key) => act(async () => panel().querySelector(`input[value="${key}"]`).click())
const open = () => act(async () => trigger().click())

test('opens a named non-modal dialog with labelled native controls and the selected size focused', async () => {
    await render(<ReaderTypographyPopover />)
    expect(trigger().getAttribute('aria-label')).toBe('Reading options')
    expect(trigger().getAttribute('aria-expanded')).toBe('false')
    expect(panel()).toBeNull()
    await open()
    expect(trigger().getAttribute('aria-expanded')).toBe('true')
    expect(document.getElementById(trigger().getAttribute('aria-controls'))).toBe(panel())
    expect(document.getElementById(panel().getAttribute('aria-labelledby')).textContent).toBe('Reading options')
    expect([...panel().querySelectorAll('legend')].map((node) => node.textContent))
        .toEqual(['Font size', 'Line Spacing', 'Reading width'])
    const groups = [...panel().querySelectorAll('fieldset')].map((group) => {
        const radios = [...group.querySelectorAll('input[type="radio"]')]
        expect(new Set(radios.map((radio) => radio.name)).size).toBe(1)
        return radios.map((radio) => radio.labels[0].textContent)
    })
    expect(groups).toEqual([
        ['Small', 'Default', 'Large', 'XL'],
        ['Compact', 'Comfortable', 'Relaxed'],
        ['Narrow', 'Standard', 'Wide'],
    ])
    expect(checked()).toEqual(['default', 'comfortable', 'standard'])
    expect(document.activeElement).toBe(panel().querySelector('input[value="default"]'))
    expect(toggle().labels[0].textContent).toBe('Dark-mode contrast rescue')
    expect(toggle().checked).toBe(false)
    expect(button('Reset').getAttribute('aria-disabled')).toBe('true')
})

test('accumulates local settings, keeps them across dismissal and resets all four in one change', async () => {
    const onChange = vi.fn()
    await render(<ReaderTypographyPopover onChange={onChange} />)
    await open()
    await click('Reset')
    expect(onChange).not.toHaveBeenCalled()
    await choose('xl')
    await choose('relaxed')
    await choose('narrow')
    await act(async () => toggle().click())
    expect(onChange).toHaveBeenCalledTimes(4)
    expect(onChange).toHaveBeenLastCalledWith({
        fontSize: 'xl', lineSpacing: 'relaxed', readingWidth: 'narrow', darkModeRescue: true,
    })
    await act(async () => panel().querySelector('[aria-label="Close"]').click())
    expect(panel()).toBeNull()
    expect(document.activeElement).toBe(trigger())
    await open()
    expect(checked()).toEqual(['xl', 'relaxed', 'narrow'])
    expect(document.activeElement.value).toBe('xl')
    expect(toggle().checked).toBe(true)
    expect(button('Reset').getAttribute('aria-disabled')).toBe('false')
    await click('Reset')
    expect(onChange).toHaveBeenCalledTimes(5)
    expect(onChange).toHaveBeenLastCalledWith(DEFAULT_READER_TYPOGRAPHY)
    expect(checked()).toEqual(['default', 'comfortable', 'standard'])
    expect(toggle().checked).toBe(false)
})

test('respects controlled updates from the reader without mutating the supplied value', async () => {
    const onChange = vi.fn()
    const value = Object.freeze({ fontSize: 'small', darkModeRescue: true })
    await render(<ReaderTypographyPopover value={value} onChange={onChange} />)
    await open()
    expect(checked()).toEqual(['small', 'comfortable', 'standard'])
    await choose('large')
    expect(checked()[0]).toBe('small')
    const next = onChange.mock.calls[0][0]
    expect(next).toEqual({ ...DEFAULT_READER_TYPOGRAPHY, fontSize: 'large', darkModeRescue: true })
    await render(<ReaderTypographyPopover value={next} onChange={onChange} />)
    expect(checked()[0]).toBe('large')
    await act(async () => toggle().click())
    expect(onChange).toHaveBeenLastCalledWith({ ...next, darkModeRescue: false })
    expect(toggle().checked).toBe(true)
})

test('Escape returns focus to the trigger without dismissing an enclosing panel or interrupting IME', async () => {
    const parentKey = vi.fn()
    await render(<div onKeyDown={parentKey}><ReaderTypographyPopover /></div>)
    await open()
    const escape = (isComposing) => act(async () => {
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Escape', bubbles: true, cancelable: true, isComposing,
        }))
    })
    await escape(true)
    expect(panel()).not.toBeNull()
    parentKey.mockClear()
    toggle().focus()
    await escape(false)
    expect(parentKey).not.toHaveBeenCalled()
    expect(panel()).toBeNull()
    expect(trigger().hasAttribute('aria-controls')).toBe(false)
    expect(document.activeElement).toBe(trigger())
})

test('tabbing out and outside pointer presses dismiss without stealing focus or submitting a form', async () => {
    const submit = vi.fn((event) => event.preventDefault())
    await render(<form onSubmit={submit}><ReaderTypographyPopover /><button type="button">Next</button></form>)
    await open()
    await choose('compact')
    await click('Reset')
    await act(async () => button('Next').focus())
    expect(panel()).toBeNull()
    expect(document.activeElement).toBe(button('Next'))
    await open()
    await act(async () => button('Next').dispatchEvent(new Event('pointerdown', { bubbles: true })))
    expect(panel()).toBeNull()
    expect(submit).not.toHaveBeenCalled()
})

test('multiple readers keep separate radio names and settings', async () => {
    await render(<><ReaderTypographyPopover /><ReaderTypographyPopover /></>)
    await open()
    await choose('wide')
    const name = panel().querySelector('input').name
    const second = document.querySelectorAll('[aria-haspopup="dialog"]')[1]
    await act(async () => second.click())
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1)
    expect(panel().querySelector('input').name).not.toBe(name)
    expect(checked()).toEqual(['default', 'comfortable', 'standard'])
})

test('RTL positioning starts at the right edge, flips above the trigger and clamps on resize', async () => {
    await render(<div dir="rtl"><ReaderTypographyPopover /></div>)
    vi.stubGlobal('innerWidth', 800)
    vi.stubGlobal('innerHeight', 600)
    const rect = vi.spyOn(trigger(), 'getBoundingClientRect')
    rect.mockReturnValue({ left: 720, right: 760, top: 548, bottom: 580 })
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({ direction: 'rtl' })
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(320)
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(300)
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(300)
    await open()
    expect(panel().style.insetInlineStart).toBe('40px')
    expect(panel().style.insetBlockStart).toBe('244px')
    rect.mockReturnValue({ left: 10, right: 50, top: 8, bottom: 40 })
    window.dispatchEvent(new Event('resize'))
    expect(panel().style.insetInlineStart).toBe('472px')
    expect(panel().style.insetBlockStart).toBe('44px')
})

test('reading column styles agree with the existing 15px default and cover each preset', () => {
    expect(readerTypographyStyle()).toEqual({
        '--mail-reading-font-size': '15px', fontSize: '15px', lineHeight: 1.65, maxInlineSize: '68ch',
    })
    for (const [fontSize, expected] of [['small', '14px'], ['large', '18px'], ['xl', '20px']]) {
        const style = readerTypographyStyle({ fontSize })
        expect(style.fontSize).toBe(expected)
        expect(style['--mail-reading-font-size']).toBe(expected)
    }
    expect(readerTypographyStyle({ lineSpacing: 'compact', readingWidth: 'narrow' }))
        .toMatchObject({ lineHeight: 1.35, maxInlineSize: '52ch' })
    expect(readerTypographyStyle({ lineSpacing: 'relaxed', readingWidth: 'wide' }))
        .toMatchObject({ lineHeight: 1.85, maxInlineSize: '80ch' })
})

test.each(['light', 'dark'])('%s theme text and reversed selection pair meet AA', (theme) => {
    const { vars } = JSON.parse(readFileSync(`public/themes/builtin/${theme}.json`, 'utf8'))
    expect(contrastRatio(vars['--c-text-1'], vars['--c-surface-2'])).toBeGreaterThanOrEqual(4.5)
})
