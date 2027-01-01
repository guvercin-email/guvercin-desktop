// @vitest-environment jsdom
import { act, StrictMode } from 'react'
import { expect, test, vi } from 'vitest'
import WorkflowTourModal from '../components/WorkflowTourModal.jsx'
import { setShortcut } from '../utils/keyboardShortcuts.js'
import { button, click, render } from './render.jsx'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key) => key }) }))

const doneKey = 'guvercin_workflow_tour_done'
const panel = () => document.querySelector('dialog[open]')
const dots = () => [...panel().querySelectorAll('footer button[aria-label]')]
const current = () => dots().findIndex((dot) => dot.getAttribute('aria-current') === 'step')
const selected = () => panel().querySelector('li[aria-current="true"] strong').textContent
const control = () => panel().querySelector('button[aria-pressed]')
const keys = () => [...panel().querySelectorAll('kbd')].map((key) => key.textContent)

async function press(key, options = {}) {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, ...options })
    await act(async () => { document.activeElement.dispatchEvent(event) })
    return event.defaultPrevented
}

async function jump(index) {
    await act(async () => dots()[index].click())
}

test('names the dialog and every step, describes the focused heading and bounds navigation', async () => {
    await render(<WorkflowTourModal open={false} />)
    expect(panel()).toBeNull()
    await render(<WorkflowTourModal open />)
    expect(panel().getAttribute('aria-modal')).toBe('true')
    expect(document.getElementById(panel().getAttribute('aria-labelledby')).textContent).toMatch(/guvercin.*60/)
    expect(document.activeElement.tagName).toBe('H3')
    expect(document.getElementById(document.activeElement.getAttribute('aria-describedby')).textContent).toMatch(/sample mail/)
    expect(dots()).toHaveLength(5)
    expect(dots().every((dot, i) => dot.getAttribute('aria-label').startsWith(`${i + 1} / 5`))).toBe(true)
    expect(button('Back').disabled).toBe(true)
    await press('ArrowLeft')
    expect(current()).toBe(0)
    await click('Next')
    expect(current()).toBe(1)
    await click('Back')
    expect(current()).toBe(0)
    await jump(4)
    await press('ArrowRight')
    expect(current()).toBe(4)
    expect(button('Finish').disabled).toBe(false)
    expect(localStorage.getItem(doneKey)).toBeNull()
})

test('J/K move inside the sample list and Z focuses the selected message without any real mail actions', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected request'))
    const outside = vi.fn()
    window.addEventListener('keydown', outside)
    try {
        await render(<WorkflowTourModal />)
        expect(keys()).toEqual(['J', 'K'])
        expect(selected()).toBe('Deniz')
        expect(await press('j')).toBe(true)
        await press('j')
        expect(selected()).toBe('Ece')
        await press('k')
        await press('k')
        await press('k')
        expect(selected()).toBe('Ada')
        await press('ArrowRight')
        expect(keys()).toEqual(['Z'])
        expect(panel().querySelector('article').textContent).toContain('Train tickets')
        await press('z')
        expect(control().getAttribute('aria-pressed')).toBe('true')
        expect(panel().textContent).not.toContain('Drafts')
        await press('z')
        expect(panel().textContent).toContain('Drafts')
        await press('e')
        await press('Delete')
        await press('r')
        await press('?', { shiftKey: true })
        expect(outside).not.toHaveBeenCalled()
        expect(fetch).not.toHaveBeenCalled()
        expect(localStorage.length).toBe(0)
    } finally {
        window.removeEventListener('keydown', outside)
    }
})

test.each(['ctrlKey', 'metaKey'])('%s + K opens the palette, slash inserts a sample signature and offline preserves the message', async (modifier) => {
    await render(<WorkflowTourModal />)
    await jump(2)
    expect(keys()[0]).toMatch(/^(Ctrl\+|⌘)K$/)
    await press('k')
    await press('k', { [modifier]: true, shiftKey: true })
    expect(control().getAttribute('aria-pressed')).toBe('false')
    expect(await press('k', { [modifier]: true })).toBe(true)
    expect(document.activeElement).toBe(button('New Mail'))
    await click('New Mail')
    expect(current()).toBe(3)
    expect(keys()).toEqual(['/'])
    expect(await press('/', { shiftKey: true })).toBe(true)
    expect(document.activeElement.textContent).toContain('Add signature')
    await act(async () => document.activeElement.click())
    expect(document.activeElement).toBe(control())
    expect(panel().textContent).toContain('Best wishes, Robin')
    await click('Next')
    expect(panel().textContent).toContain('Online')
    await click('Offline')
    expect(panel().querySelector('article').textContent).toContain('Offline')
    expect(panel().querySelector('article').textContent).toContain('Lunch by the sea')
    expect(localStorage.length).toBe(0)
})

test('every practice action has a clickable equivalent', async () => {
    await render(<WorkflowTourModal />)
    await click('JNext message')
    expect(selected()).toBe('Ece')
    await click('KPrevious message')
    expect(selected()).toBe('Deniz')
    for (const index of [1, 2, 3, 4]) {
        await jump(index)
        await act(async () => control().click())
        expect(control().getAttribute('aria-pressed')).toBe('true')
    }
})

test('uses active bindings including sequences, disabled shortcuts and palette conflicts', async () => {
    setShortcut('next_mail', { keys: ['G M'] })
    setShortcut('prev_mail', { enabled: false })
    setShortcut('reader_focus', { keys: ['V'] })
    setShortcut('search', { keys: ['Ctrl+K'] })
    await render(<WorkflowTourModal />)
    expect(keys()).toEqual(['G M'])
    await press('j')
    await press('k')
    expect(selected()).toBe('Deniz')
    await press('g')
    await press('m')
    expect(selected()).toBe('Ece')
    await click('Previous message')
    expect(selected()).toBe('Deniz')
    await click('Next')
    expect(keys()).toEqual(['V'])
    await press('z')
    expect(control().getAttribute('aria-pressed')).toBe('false')
    await press('v')
    expect(control().getAttribute('aria-pressed')).toBe('true')
    await click('Next')
    expect(keys()).toEqual([])
    await press('k', { ctrlKey: true })
    expect(control().getAttribute('aria-pressed')).toBe('false')
})

test('mirrors horizontal arrows in RTL and ignores composition, modified arrows and repeated toggles', async () => {
    await render(<div dir="rtl"><WorkflowTourModal /></div>)
    await press('ArrowLeft', { isComposing: true })
    await press('ArrowLeft', { altKey: true })
    await press('Escape', { isComposing: true })
    expect(current()).toBe(0)
    await press('ArrowLeft')
    expect(current()).toBe(1)
    await press('z', { isComposing: true })
    await press('z', { repeat: true })
    expect(control().getAttribute('aria-pressed')).toBe('false')
    await press('ArrowRight')
    expect(current()).toBe(0)
})

test('traps Tab in both directions and restores the launcher on Escape without marking completion', async () => {
    const launcher = document.createElement('button')
    document.body.append(launcher)
    launcher.focus()
    const onClose = vi.fn()
    await render(<StrictMode><WorkflowTourModal onClose={onClose} /></StrictMode>)
    expect(await press('Tab', { shiftKey: true })).toBe(true)
    expect(document.activeElement).toBe(button('Next'))
    await press('Tab')
    expect(document.activeElement).toBe(button('Skip'))
    await press('Tab', { shiftKey: true })
    expect(document.activeElement).toBe(button('Next'))
    await press('Escape')
    expect(panel()).toBeNull()
    expect(document.activeElement).toBe(launcher)
    expect(onClose).toHaveBeenCalledExactlyOnceWith('escape')
    expect(localStorage.getItem(doneKey)).toBeNull()
    expect(await press('Tab')).toBe(false)
})

test.each(['Skip', 'Finish'])('%s persists dismissal, allows explicit replay and resets practice', async (label) => {
    const onClose = vi.fn()
    await render(<WorkflowTourModal onClose={onClose} />)
    await press('j')
    await jump(label === 'Skip' ? 2 : 4)
    await click(label)
    expect(panel()).toBeNull()
    expect(onClose).toHaveBeenCalledExactlyOnceWith(label.toLowerCase())
    expect(localStorage.getItem(doneKey)).toBe('1')
    await render(null)
    await render(<WorkflowTourModal />)
    expect(panel()).toBeNull()
    await render(<WorkflowTourModal open={false} />)
    await render(<WorkflowTourModal replay />)
    expect(current()).toBe(0)
    expect(selected()).toBe('Deniz')
    await press('Escape')
    expect(localStorage.getItem(doneKey)).toBe('1')
})

test('storage errors cannot prevent opening or dismissal', async () => {
    const fail = () => { throw new Error('storage unavailable') }
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(fail)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(fail)
    await render(<WorkflowTourModal />)
    await click('Skip')
    expect(panel()).toBeNull()
})
