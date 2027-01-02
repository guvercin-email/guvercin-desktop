// @vitest-environment jsdom
import { act, useState } from 'react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { TextSelection } from 'prosemirror-state'
import { undo } from 'prosemirror-history'
import ComposeView from '../components/ComposeView.jsx'
import { normalizeComposeDraft } from '../utils/compose.js'
import { confirmDialog } from '../utils/dialog.js'
import { apiFetch } from '../utils/api.js'
import { listSnippets } from '../utils/identitiesApi.js'
import { click, deferred, render } from './render.jsx'

let view
vi.mock('prosemirror-view', async (original) => {
    const pm = await original()
    return {
        ...pm,
        EditorView: class extends pm.EditorView {
            constructor(...args) {
                super(...args)
                view = this
            }
            coordsAtPos() { return { left: 40, right: 40, top: 100, bottom: 120 } }
            scrollToSelection() {}
        },
    }
})
vi.mock('react-i18next', () => {
    const t = (key, values) => key.replace(/{{(\w+)}}/g, (_, name) => values[name])
    return { useTranslation: () => ({ t, i18n: { language: 'en' } }) }
})
vi.mock('../utils/contactsApi.js', () => ({ fetchContacts: async () => [] }))
vi.mock('../utils/api.js', () => ({ apiFetch: vi.fn() }))
vi.mock('../utils/dialog.js', () => ({ confirmDialog: vi.fn() }))
vi.mock('../utils/identitiesApi.js', async (original) => ({
    ...await original(), listIdentities: async () => [], listSnippets: vi.fn(),
}))

function Composer({ initial, accountId }) {
    const [draft, setDraft] = useState(initial)
    return <ComposeView accountId={accountId} accountEmail="me@work.test" draft={draft} onDraftChange={setDraft} />
}

async function mount(htmlBody = '<p></p>', draftId, accountId = 7) {
    const initial = normalizeComposeDraft({ htmlBody, draftId, subject: 'Original', to: 'ada@work.test' })
    await render(<Composer initial={initial} key={draftId || accountId} accountId={accountId} />)
    await act(async () => vi.dynamicImportSettled())
    await act(async () => view.focus())
}

const menu = () => document.querySelector('.ce-slash')
const selected = () => document.getElementById(view.dom.getAttribute('aria-activedescendant'))
const type = (text) => act(async () => view.dispatch(view.state.tr.insertText(text)))
const select = (from, to) => act(async () => {
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)))
})
const key = (key, init) => act(async () => {
    view.dom.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }))
})
const paste = (plain, html = '', files = []) => act(async () => {
    const event = new Event('paste', { bubbles: true, cancelable: true })
    event.clipboardData = {
        files, types: html ? ['text/html', 'text/plain'] : ['text/plain'],
        getData: (type) => type === 'text/plain' ? plain : type === 'text/html' ? html : '',
    }
    view.dom.dispatchEvent(event)
})
const undoOnce = () => act(async () => { expect(undo(view.state, view.dispatch)).toBe(true) })
const availability = () => ({ ok: true, json: async () => ({ slots: [
    { start: '2026-12-28T10:00Z', end: '2026-12-28T10:30Z', calendar: 'Private', reason: 'Secret' },
] }) })

beforeEach(() => {
    vi.clearAllMocks()
    listSnippets.mockResolvedValue([
        { id: 1, kind: 'template', name: 'Greeting', subject: 'New subject', html: '<p><b>Hello {email}</b></p>', shortcut: '/hi' },
        { id: 2, kind: 'signature', name: 'Work', plain: 'Regards, {email}' },
    ])
})
afterEach(() => { view = null })

test('pastes one undoable link over bold text, preserving the original address', async () => {
    await mount('<p><strong>Meeting</strong> notes</p>')
    await select(1, 8)
    const url = 'https://a.test/p?x=%2F#s'
    await paste(url)
    expect(view.dom.querySelector('a').getAttribute('href')).toBe(url)
    expect(view.dom.textContent).toBe('Meeting notes')
    await undoOnce()
    expect(view.dom.querySelector('a')).toBeNull()
    expect(view.dom.querySelector('strong').textContent).toBe('Meeting')
    expect(apiFetch).not.toHaveBeenCalled()
})

test.each(['javascript:alert(1)', 'https://u:pw@a.test', 'https://a.test/a b', 'https://a.test/\\foo',
    'https://a.test/\u202espoof', 'https://a.test/\nnext', '//relative'])('rejects unsafe plain and HTML links %s', async (target) => {
    await mount('<p>word</p>')
    await select(1, 5)
    await paste(target)
    expect(view.dom.querySelector('a')).toBeNull()
    await paste('https://safe.test', `<p><a href="${target}">label</a></p>`)
    expect(view.dom.querySelector('a')).toBeNull()
    expect(view.dom.textContent).toContain('label')
})

test('mixed HTML, files, existing links, non-text selections and empty selections skip smart paste', async () => {
    const url = 'https://a.test'
    await mount('<p>word</p>')
    await select(1, 5)
    await paste(url, '<a href="https://other.test">other</a>')
    expect(view.dom.querySelector('a').getAttribute('href')).toBe('https://other.test')
    await select(1, 6)
    await paste(url)
    expect(view.dom.textContent).toBe(url)
    await paste(url)
    expect(view.dom.querySelector('a')).toBeNull()
    await select(1, 4)
    await paste(url, '', [{}])
    expect(view.dom.querySelector('a')).toBeNull()
    await mount('<p>a<br>b</p>', 'new')
    await select(1, 4)
    await paste(url)
    expect(view.dom.querySelector('a')).toBeNull()
})

test('keyboard navigation preserves editor focus, distinguishes banks and inserts snippets at the caret', async () => {
    localStorage.setItem('compose_templates_7', JSON.stringify([{ name: 'Greeting', plainBody: 'Local phrase' }]))
    await mount('<p>Hello world</p>')
    await select(7)
    await type('/')
    expect(selected().textContent).toContain('Account')
    expect(view.dom.getAttribute('aria-controls')).toBe(menu().querySelector('[role=listbox]').id)
    await key('ArrowUp')
    expect(selected().textContent).toContain('Insert free slots')
    await key('ArrowDown')
    expect(document.activeElement).toBe(view.dom)
    await type('metin')
    // The two saved phrases come first, then the three Snippet Studio starters.
    expect(menu().querySelectorAll('[role=option]')).toHaveLength(5)
    await key('ArrowDown')
    expect(selected().textContent).toContain('Local')
    await key('Enter')
    expect(view.dom.textContent).toBe('Hello Local phraseworld')
    expect(menu()).toBeNull()
    await undoOnce()
    expect(view.dom.textContent).toBe('Hello /metinworld')
    await type(' /hi')
    await key('Enter')
    expect(view.dom.querySelector('strong').textContent).toBe('Hello ada@work.test')
    expect(document.querySelector('input[placeholder=Subject]').value).toBe('Original')
})

test('template cancellation retains the trigger, confirmation replaces subject and body', async () => {
    await mount()
    await type('/şab')
    confirmDialog.mockResolvedValueOnce(false)
    await key('Enter')
    expect(view.dom.textContent).toBe('/şab')
    expect(menu()).toBeNull()
    await type(' /template')
    confirmDialog.mockResolvedValueOnce(true)
    await key('Enter')
    expect(view.dom.textContent).toBe('Hello ada@work.test')
    expect(document.querySelector('input[placeholder=Subject]').value).toBe('New subject')
})

test('replaces one trailing signature and expands the sender address', async () => {
    await mount()
    await type('/imza')
    await key('Enter')
    await select(1)
    await type('/signature')
    await key('Enter')
    expect(view.dom.textContent).toBe('Regards, me@work.test')
})

test('slots are a single undoable operation and only local formatted times are inserted', async () => {
    apiFetch.mockResolvedValue(availability())
    await mount()
    await type('/uygun')
    await key('Enter')
    expect(apiFetch.mock.calls[0][0]).toBe('/api/calendar/7/free-slots?days=5&duration_mins=30')
    expect(view.dom.textContent).toContain('•')
    expect(view.dom.textContent).not.toMatch(/Private|Secret/)
    await undoOnce()
    expect(view.dom.textContent).toBe('/uygun')
    await click('Insert free slots')
    expect(view.dom.textContent).toContain('•')
    expect(view.dom.querySelector('a')).toBeNull()
})

test.each(['draft', 'account', 'selection', 'typing', 'Escape'])('stale slots do not edit after changing %s', async (reason) => {
    const response = deferred()
    apiFetch.mockReturnValue(response.promise)
    await mount('<p></p>', 'first')
    await type('/slots')
    await key('Enter')
    expect(menu().textContent).toContain('Loading')
    if (reason === 'draft') await mount('<p>next</p>', 'second')
    if (reason === 'account') await mount('<p>next</p>', 'second', 8)
    if (reason === 'selection') await select(1)
    if (reason === 'typing') await type('x')
    if (reason === 'Escape') await key('Escape')
    const before = view.dom.textContent
    await act(async () => response.resolve(availability()))
    expect(view.dom.textContent).toBe(before)
    expect(apiFetch.mock.calls[0][1].signal.aborted).toBe(true)
})

test('offline errors retain the command and the local bank remains usable', async () => {
    listSnippets.mockRejectedValue(new Error('offline'))
    localStorage.setItem('compose_templates_7', JSON.stringify([{ name: 'Saved', plainBody: 'Local' }]))
    apiFetch.mockRejectedValue(new Error('offline'))
    await mount()
    await type('/slots')
    await key('Enter')
    expect(menu().textContent).toContain('Could not load free slots.')
    expect(view.dom.textContent).toBe('/slots')
    await key('Escape')
    expect(menu()).toBeNull()
    await type(' /text')
    await key('Enter')
    expect(view.dom.textContent).toBe('/slots Local')
})

test('IME, quotes and code skip commands, Tab and Esc leave the text alone', async () => {
    await mount()
    await act(async () => view.dispatch(view.state.tr.insertText('/').setMeta('composition', 1)))
    expect(menu()).toBeNull()
    await type(' /')
    await key('Escape')
    expect(menu()).toBeNull()
    await type(' /')
    await key('Tab')
    expect(menu()).toBeNull()
    expect(view.dom.textContent).toBe('/ / /')
    await mount('<blockquote><p></p></blockquote>', 'quote')
    await type('/')
    expect(menu()).toBeNull()
    await mount('<pre>code</pre>', 'code')
    await type('/')
    expect(menu()).toBeNull()
})

test('switching between two unsaved drafts in a reused composer cancels the old command', async () => {
    const response = deferred()
    apiFetch.mockReturnValue(response.promise)
    const changed = vi.fn()
    const show = (draft) => render(<ComposeView draft={draft} accountId={7} onDraftChange={changed} />)
    await show(normalizeComposeDraft({}))
    await act(async () => vi.dynamicImportSettled())
    await type('/slots')
    await key('Enter')
    expect(menu().textContent).toContain('Loading')
    await show(normalizeComposeDraft({}))
    changed.mockClear()
    await act(async () => response.resolve(availability()))
    expect(apiFetch.mock.calls[0][1].signal.aborted).toBe(true)
    expect(changed).not.toHaveBeenCalled()
    expect(view.dom.textContent).toBe('')
    expect(menu()).toBeNull()
})
