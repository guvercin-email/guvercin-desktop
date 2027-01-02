// @vitest-environment jsdom
import { act } from 'react'
import { beforeEach, expect, test, vi } from 'vitest'
import CommandPaletteV2 from '../components/CommandPaletteV2.jsx'
import { changeValue, render } from './render.jsx'

vi.mock('react-i18next', () => ({
    useTranslation: () => ({ t: (key, values) => values ? String(values.count) : key }),
}))

const byRole = (role) => document.querySelector(`[role="${role}"]`)
const input = () => byRole('combobox')
const options = () => [...document.querySelectorAll('[role="option"]')]
const active = () => document.getElementById(input().getAttribute('aria-activedescendant'))
const headings = () => [...document.querySelectorAll('[role="group"]')]
    .map((group) => document.getElementById(group.getAttribute('aria-labelledby')).textContent)
const type = (query) => act(async () => changeValue(input(), query))
const key = (key, init) => act(async () => {
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }))
})

let props
beforeEach(() => {
    props = {
        accountId: 1,
        isOpen: true,
        onClose: vi.fn(),
        onSelect: vi.fn(),
        actions: [
            { id: 'compose', label: 'New mail', shortcut: 'Ctrl+N', onSelect: vi.fn() },
            { id: 'section-mail', label: 'Mail', onSelect: vi.fn() },
            { id: 'section-calendar', label: 'Calendar', onSelect: vi.fn() },
            { id: 'section-todo', label: 'Tasks', onSelect: vi.fn() },
        ],
        mail: [{ id: 1, subject: 'Işık', name: 'Özge' }],
        events: [{ id: 1, card: { title: 'Işık meeting' } }],
        contacts: [{ id: 1, card: { displayName: 'Işık Öz' } }],
        tasks: [{ id: 1, card: { title: 'Işık review' } }],
        smartViews: [{ id: 1, name: 'Işık messages' }],
    }
})

async function mount(changes = {}) {
    props = { ...props, ...changes }
    await render(<CommandPaletteV2 {...props} />)
}

test('mounts only when open, names and links the dialog, combobox, listbox, groups and active option', async () => {
    const trigger = document.createElement('button')
    document.body.append(trigger)
    trigger.focus()
    await mount({ isOpen: false })
    expect(byRole('dialog')).toBeNull()
    await mount({ isOpen: true })
    expect(byRole('dialog').getAttribute('aria-modal')).toBe('true')
    expect(byRole('dialog').getAttribute('aria-label')).toBe('Command Palette')
    expect(document.activeElement).toBe(input())
    expect(input().getAttribute('aria-expanded')).toBe('true')
    expect(input().getAttribute('aria-autocomplete')).toBe('list')
    expect(input().getAttribute('aria-label')).toBeTruthy()
    expect(document.getElementById(input().getAttribute('aria-controls'))).toBe(byRole('listbox'))
    expect(byRole('listbox').getAttribute('aria-label')).toBe('Search results')
    expect(headings()).toEqual(['Quick jumps'])
    expect(active()).toBe(options()[0])
    expect(active().getAttribute('aria-selected')).toBe('true')
    await key('Tab')
    expect(document.activeElement.getAttribute('aria-label')).toBe('Close')
    await key('Tab')
    expect(document.activeElement).toBe(input())
    await key('Tab', { shiftKey: true })
    await key('Escape')
    expect(props.onClose).toHaveBeenCalledOnce()
    await mount({ isOpen: false })
    expect(document.activeElement).toBe(trigger)
})

test('navigates across modules and wraps while the input retains focus, then opens the selected original record', async () => {
    await mount({ commands: [{ id: 'light', label: 'Işık mode', shortcut: 'Ctrl+I' }] })
    await type('isik')
    expect(headings()).toEqual(['Mail', 'Calendar', 'Contacts', 'Tasks', 'Smart Views', 'Commands'])
    expect(byRole('status').textContent).toBe('6')
    expect(active().textContent).toContain('Özge')
    await key('ArrowUp')
    expect(active().querySelector('kbd').textContent).toBe('Ctrl+I')
    await key('ArrowDown')
    expect(active()).toBe(options()[0])
    await key('End')
    expect(active()).toBe(options().at(-1))
    await key('Home')
    await key('ArrowDown')
    expect(active()).toBe(options()[1])
    expect(document.activeElement).toBe(input())
    expect(options().filter((node) => node.getAttribute('aria-selected') === 'true')).toEqual([active()])
    await key('Enter')
    expect(props.onClose).toHaveBeenCalledOnce()
    expect(props.onSelect).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'calendar', key: 1, source: props.events[0], title: 'Işık meeting',
    }))
})

test('command mode resets navigation, dispatches only once and resolves recent IDs against fresh actions', async () => {
    await mount()
    await key('End')
    await type('  > new')
    expect(headings()).toEqual(['Commands'])
    expect(active().querySelector('kbd').textContent).toBe('Ctrl+N')
    await key('Enter')
    expect(props.actions[0].onSelect).toHaveBeenCalledOnce()
    expect(props.onClose).toHaveBeenCalledBefore(props.actions[0].onSelect)
    expect(props.onSelect).not.toHaveBeenCalled()
    await mount({ isOpen: false, actions: [] })
    const fresh = { id: 'compose', label: 'Compose', onSelect: vi.fn() }
    await mount({ isOpen: true, actions: [fresh, { id: 'section-mail', label: 'Mail' }] })
    expect(input().value).toBe('')
    expect(headings()).toEqual(['Recently used', 'Quick jumps'])
    expect(active().textContent).toBe('Compose')
    await key('Enter')
    expect(fresh.onSelect).toHaveBeenCalledOnce()
    expect(localStorage.length).toBe(0)
    expect(sessionStorage.length).toBe(0)
})

test('empty results announce guidance, omit the active descendant and never dispatch Enter', async () => {
    await mount()
    await type('missing')
    expect(byRole('status').textContent).toBe('No results found.')
    expect(document.getElementById(input().getAttribute('aria-describedby')).textContent).toContain('Type >')
    await type('>isik')
    expect(byRole('status').textContent).toBe('No matching commands')
    expect(document.getElementById(input().getAttribute('aria-describedby')).textContent).toContain('Remove >')
    expect(byRole('listbox').children).toHaveLength(0)
    for (const name of ['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter']) await key(name)
    expect(input().hasAttribute('aria-activedescendant')).toBe(false)
    expect(props.onClose).not.toHaveBeenCalled()
    expect(props.onSelect).not.toHaveBeenCalled()
    await key('Escape')
    expect(props.onClose).toHaveBeenCalledOnce()
})

test('IME composition, repeated Enter and modified editing keys never execute or move the selection', async () => {
    await mount()
    await key('Enter', { isComposing: true })
    await key('Escape', { isComposing: true })
    await key('Enter', { repeat: true })
    await key('End', { shiftKey: true })
    await key('ArrowDown', { ctrlKey: true })
    expect(active()).toBe(options()[0])
    expect(props.onClose).not.toHaveBeenCalled()
    expect(props.actions[1].onSelect).not.toHaveBeenCalled()
})

test('pointer selection keeps text isolated, uses the clicked result and forgets positional commands', async () => {
    const folder = { id: 'folder-0', label: '<img src=x>', onSelect: vi.fn() }
    await mount({ actions: [...props.actions, folder], limit: 5 })
    await type('>')
    const last = options().at(-1)
    expect(last.querySelector('bdi').textContent).toBe(folder.label)
    expect(last.querySelector('img')).toBeNull()
    await act(async () => last.dispatchEvent(new MouseEvent('mousemove', { bubbles: true })))
    expect(active()).toBe(last)
    await act(async () => last.click())
    expect(folder.onSelect).toHaveBeenCalledOnce()
    await mount({ isOpen: false })
    await mount({ isOpen: true })
    expect(headings()).toEqual(['Quick jumps'])
})

test('clamps the active option after snapshot changes and resets query and history on account switch', async () => {
    await mount()
    await key('Enter')
    await type('isik')
    await key('End')
    await mount({ contacts: [], tasks: [], smartViews: [] })
    expect(active()).toBe(options()[1])
    await mount({ accountId: 2, mail: [], events: [] })
    expect(input().value).toBe('')
    expect(headings()).toEqual(['Quick jumps'])
    expect(document.activeElement).toBe(input())
    await type('isik')
    expect(options()).toHaveLength(0)
})

test('close control and backdrop dismiss, while pressing inside the dialog does not', async () => {
    await mount()
    const dialog = byRole('dialog')
    const press = (node) => act(async () => node.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
    await press(dialog)
    expect(props.onClose).not.toHaveBeenCalled()
    await press(dialog.parentElement)
    expect(props.onClose).toHaveBeenCalledOnce()
    await act(async () => dialog.querySelector('button').click())
    expect(props.onClose).toHaveBeenCalledTimes(2)
})
