// @vitest-environment jsdom
import { act } from 'react'
import { beforeAll, expect, test, vi } from 'vitest'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import ShortcutChordHud, { chordKeyLabel } from '../components/ShortcutChordHud.jsx'
import { DEFAULT_CHORDS } from '../utils/chordShortcuts.js'
import { render } from './render.jsx'

const i18n = createInstance()
beforeAll(async () => {
    await i18n.init({
        lng: 'tr',
        resources: {
            tr: {
                translation: {
                    Navigation: 'Gezinme', Cancel: 'İptal', Inbox: 'Gelen Kutusu', Sent: 'Gönderilenler',
                    Settings: 'Ayarlar', 'Cold Vault': 'Soğuk Kasa',
                },
            },
        },
        fallbackLng: false, keySeparator: false, nsSeparator: false, interpolation: { escapeValue: false },
    })
})

function show(props = {}) {
    return render(
        <I18nextProvider i18n={i18n}>
            <ShortcutChordHud {...props} />
        </I18nextProvider>,
    )
}

function hud() {
    return document.querySelector('[data-testid="shortcut-chord-hud"]')
}

function pill() {
    return hud().querySelector('.chord-hud__pill')
}

function rows() {
    return [...hud().querySelectorAll('li')].map((li) => [li.querySelector('kbd').textContent, li.querySelector('.chord-hud__label').textContent])
}

async function press(key, { target = document.body, ...options } = {}) {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })
    await act(async () => target.dispatchEvent(event))
    return event
}

test('the live region is always mounted, polite and empty while idle', async () => {
    await show({ onChord: vi.fn() })
    expect(hud().getAttribute('role')).toBe('status')
    expect(hud().getAttribute('aria-live')).toBe('polite')
    expect(hud().getAttribute('aria-atomic')).toBe('true')
    expect(hud().textContent).toBe('')
    expect(hud().classList.contains('is-active')).toBe(false)
})

test('pressing g shows the pill with every second key as a kbd badge and a translated label', async () => {
    await show({ onChord: vi.fn() })
    const event = await press('g')
    expect(event.defaultPrevented).toBe(true)
    expect(hud().classList.contains('is-active')).toBe(true)
    expect(pill()).not.toBeNull()
    expect(hud().querySelector('.chord-hud__title').textContent).toBe('GGezinme')
    expect(hud().querySelector('.chord-hud__kbd--prefix').tagName).toBe('KBD')
    expect(rows()).toEqual([
        ['I', 'Gelen Kutusu'], ['S', 'Gönderilenler'], ['D', 'Drafts'], ['A', 'Archive'], ['C', 'Calendar'],
        ['K', 'Contacts'], ['T', 'Tasks'], ['R', 'Reading list'], ['V', 'Soğuk Kasa'], ['H', 'Inbox health'],
        [',', 'Ayarlar'],
    ])
    expect(hud().querySelectorAll('li kbd')).toHaveLength(DEFAULT_CHORDS.length)
    expect(hud().querySelector('.chord-hud__hint').textContent).toBe('Escİptal')
    expect(hud().querySelector('ul').tagName).toBe('UL')
})

test('completing a chord calls onChord once and hides the pill', async () => {
    const onChord = vi.fn()
    await show({ onChord })
    await press('g')
    const second = await press('i')
    expect(second.defaultPrevented).toBe(true)
    expect(onChord).toHaveBeenCalledTimes(1)
    expect(onChord).toHaveBeenCalledWith({ action: 'inbox', keys: 'g i', label: 'Inbox' })
    expect(hud().textContent).toBe('')
})

test('g , opens settings', async () => {
    const onChord = vi.fn()
    await show({ onChord })
    await press('g')
    await press(',')
    expect(onChord.mock.calls.map(([match]) => match.action)).toEqual(['settings'])
})

test('Escape cancels the chord and hides the pill without navigating', async () => {
    const onChord = vi.fn()
    await show({ onChord })
    await press('g')
    const escape = await press('Escape')
    expect(escape.defaultPrevented).toBe(true)
    expect(hud().textContent).toBe('')
    await press('i')
    expect(onChord).not.toHaveBeenCalled()
})

test('an unknown second key hides the pill and passes through', async () => {
    const onChord = vi.fn()
    await show({ onChord })
    await press('g')
    const stray = await press('x')
    expect(stray.defaultPrevented).toBe(false)
    expect(hud().textContent).toBe('')
    expect(onChord).not.toHaveBeenCalled()
})

test('the pill disappears when the timeout elapses and a late key does nothing', async () => {
    vi.useFakeTimers()
    const onChord = vi.fn()
    await show({ onChord, timeoutMs: 1200 })
    await press('g')
    await act(async () => vi.advanceTimersByTime(1199))
    expect(pill()).not.toBeNull()
    await act(async () => vi.advanceTimersByTime(1))
    expect(hud().textContent).toBe('')
    await press('i')
    expect(onChord).not.toHaveBeenCalled()
})

test('typing g i in a field, editor, dialog or menu never shows the HUD', async () => {
    const onChord = vi.fn()
    await show({ onChord })
    const host = document.createElement('div')
    host.innerHTML = `
        <input id="field"><textarea id="area"></textarea><select id="pick"></select>
        <div contenteditable="true" id="editor"></div>
        <dialog open><button id="dialog-button">OK</button></dialog>
        <div role="menu"><button role="menuitem" id="menu-item">Open</button></div>`
    document.body.append(host)
    for (const id of ['field', 'area', 'pick', 'editor', 'dialog-button', 'menu-item']) {
        const target = document.getElementById(id)
        const first = await press('g', { target })
        expect(first.defaultPrevented, id).toBe(false)
        expect(hud().textContent, id).toBe('')
        await press('i', { target })
    }
    expect(onChord).not.toHaveBeenCalled()
})

test('Ctrl, Meta and Alt combos never show the HUD', async () => {
    const onChord = vi.fn()
    await show({ onChord })
    for (const modifier of ['ctrlKey', 'metaKey', 'altKey']) {
        const event = await press('g', { [modifier]: true })
        expect(event.defaultPrevented, modifier).toBe(false)
        expect(hud().textContent, modifier).toBe('')
        await press('i', { [modifier]: true })
    }
    await press('g')
    await press('i', { metaKey: true })
    expect(hud().textContent).toBe('')
    expect(onChord).not.toHaveBeenCalled()
})

test('disabled HUD ignores keys and disabling mid-chord clears it', async () => {
    const onChord = vi.fn()
    await show({ onChord, enabled: false })
    await press('g')
    expect(hud().textContent).toBe('')

    await show({ onChord, enabled: true })
    await press('g')
    expect(pill()).not.toBeNull()
    await show({ onChord, enabled: false })
    expect(hud().textContent).toBe('')
    await press('i')
    expect(onChord).not.toHaveBeenCalled()
})

test('the listener is removed on unmount', async () => {
    const remove = vi.spyOn(window, 'removeEventListener')
    await show({ onChord: vi.fn() })
    await render(null)
    expect(remove.mock.calls.some(([type]) => type === 'keydown')).toBe(true)
})

test('the latest onChord is used without re-arming the engine', async () => {
    const first = vi.fn()
    const second = vi.fn()
    await show({ onChord: first })
    await press('g')
    await show({ onChord: second })
    expect(pill()).not.toBeNull()
    await press('s')
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledWith({ action: 'sent', keys: 'g s', label: 'Sent' })
})

test('custom chords are listed and matched', async () => {
    const chords = [...DEFAULT_CHORDS, { keys: 'g p', action: 'spam', label: 'Spam' }]
    const onChord = vi.fn()
    await show({ onChord, chords })
    await press('g')
    expect(rows().at(-1)).toEqual(['P', 'Spam'])
    await press('p')
    expect(onChord).toHaveBeenCalledWith({ action: 'spam', keys: 'g p', label: 'Spam' })
})

test('controlled mode renders the given prefix and attaches no key listener', async () => {
    const add = vi.spyOn(window, 'addEventListener')
    await show({ prefix: 'g' })
    expect(add.mock.calls.some(([type]) => type === 'keydown')).toBe(false)
    expect(rows()[0]).toEqual(['I', 'Gelen Kutusu'])
    await press('Escape')
    expect(pill()).not.toBeNull()
    await show({ prefix: null })
    expect(hud().textContent).toBe('')
    await show({ prefix: 'z' })
    expect(hud().textContent).toBe('')
})

test('keycap labels upper-case letters and keep symbols', () => {
    expect(chordKeyLabel('g')).toBe('G')
    expect(chordKeyLabel(',')).toBe(',')
    expect(chordKeyLabel('Esc')).toBe('Esc')
    expect(chordKeyLabel(undefined)).toBe('')
})
