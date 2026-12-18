// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { downloadBlob } from '../utils/api.js'
import { adaptInlineEmailColors, buildDarkEmailStyleSheet } from '../utils/darkMailTheme.js'
import { buildDraftSavePayload, normalizeComposeDraft, parseComposeBody } from '../utils/compose.js'
import { persistDraftRecovery, sanitizeDraftForLocalRecovery } from '../utils/draftRecovery.js'
import {
    removeDomainLinkBehavior, sanitizeMailHtml, setDomainLinkBehavior, setLinkClickBehavior,
} from '../utils/externalLinks.js'
import { comboFromEvent, isMac, matchShortcut } from '../utils/keyboardShortcuts.js'
import { scrollTopForMailIndex } from '../utils/mailListWindow.js'
import { downloadAuthorizedFile } from '../utils/mailSafety.js'
import { listOutboxItems, retryOutboxItem } from '../utils/outboxApi.js'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    delete window.__TAURI_INTERNALS__
    localStorage.clear()
    document.body.replaceChildren()
})

test('crash recovery strips Bcc from the normalized draft representation on disk', () => {
    const draft = normalizeComposeDraft({
        to: 'to@example.test',
        bcc: 'blind@example.test',
        plainBody: 'Recover me',
        attachments: [{ name: 'file.txt', base64: 'cGF5bG9hZA==' }],
    })
    expect(draft.bccRecipients).toHaveLength(1)
    expect(persistDraftRecovery('recovery', draft).ok).toBe(true)
    const stored = localStorage.getItem('recovery')
    expect(stored).not.toContain('blind@example.test')
    expect(stored).not.toContain('cGF5bG9hZA==')
    expect(normalizeComposeDraft(JSON.parse(stored).draft)).toMatchObject({
        to: 'to@example.test', bccRecipients: [], plainBody: 'Recover me',
    })
})

test('global mail shortcuts respect composition, AltGraph, and the nonprimary modifier', () => {
    const combos = { E: 'archive', 'Ctrl+Alt+E': 'search' }
    expect(matchShortcut({ key: 'e' }, combos)).toBe('archive')
    expect(matchShortcut({ key: 'e', isComposing: true }, combos)).toBeNull()
    expect(comboFromEvent({ key: 'e', nativeEvent: { isComposing: true } })).toBeNull()
    expect(matchShortcut({ key: 'e', keyCode: 229 }, combos)).toBeNull()
    expect(matchShortcut({ key: 'e', [isMac ? 'ctrlKey' : 'metaKey']: true }, combos)).toBeNull()
    expect(matchShortcut({
        key: 'e', [isMac ? 'metaKey' : 'ctrlKey']: true, altKey: true,
        getModifierState: (modifier) => modifier === 'AltGraph',
    }, combos)).toBeNull()
})

test('a plain shortcut leaves nested editable content and shadow inputs alone', () => {
    const editor = document.createElement('div')
    editor.innerHTML = '<p contenteditable="plaintext-only"><span>text</span></p>'
    const child = editor.querySelector('span')
    const combos = { E: 'archive' }
    expect(matchShortcut({ key: 'e', target: child }, combos)).toBeNull()

    const host = document.createElement('div')
    const shadow = host.attachShadow({ mode: 'open' })
    const input = document.createElement('input')
    shadow.append(input)
    document.body.append(host)
    let matched
    host.addEventListener('keydown', (event) => { matched = matchShortcut(event, combos) })
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', bubbles: true, composed: true }))
    expect(matched).toBeNull()
})

test('selection scroll fits the actual row height without counting a trailing gap', () => {
    const geometry = { count: 200, cols: 2, rowHeight: 70, gap: 12, paddingTop: 10 }
    expect(scrollTopForMailIndex({ ...geometry, index: 3, scrollTop: 10, viewportHeight: 76 })).toBe(86)
    expect(scrollTopForMailIndex({ ...geometry, index: 3, scrollTop: 10, viewportHeight: 150 })).toBe(12)
    expect(scrollTopForMailIndex({ ...geometry, index: 3, scrollTop: 0, viewportHeight: 50 })).toBe(92)
})

test('outbox rejects an invalid list and never turns a missing item ID into a bulk retry', async () => {
    const fetch = vi.fn(async () => Response.json({ unexpected: true }))
    vi.stubGlobal('fetch', fetch)
    await expect(listOutboxItems(7)).rejects.toThrow('Invalid outbox response')
    await expect(retryOutboxItem(7, { status: 'failed' })).rejects.toThrow('Outbox item ID is required')
    expect(fetch).toHaveBeenCalledTimes(1)
})

test('outbox lists forward the cancellation signal to fetch', async () => {
    const fetch = vi.fn(async () => Response.json([]))
    vi.stubGlobal('fetch', fetch)
    const controller = new AbortController()
    await expect(listOutboxItems(7, { signal: controller.signal })).resolves.toEqual([])
    expect(fetch.mock.calls[0][1].signal).toBe(controller.signal)
})

test('reader palette overrides inline important colors and text fill while print keeps them', () => {
    const html = '<p style="color:white!important;background-color:white!important;-webkit-text-fill-color:white;margin:2px">Readable</p>'
    const parse = (input) => new DOMParser().parseFromString(input, 'text/html')
    const reader = parse(sanitizeMailHtml(html)).querySelector('p')
    expect(reader.style.color).toBe('')
    expect(reader.style.backgroundColor).toBe('')
    expect(reader.style.getPropertyValue('-webkit-text-fill-color')).toBe('')
    expect(reader.style.margin).toBe('2px')
    const printed = parse(sanitizeMailHtml(html, { forPrint: true })).querySelector('p')
    expect(printed.style.getPropertyPriority('color')).toBe('important')
})

test('explicit link preference saves surface native write failures', async () => {
    window.__TAURI_INTERNALS__ = {}
    invoke.mockRejectedValue(new Error('Native store unavailable'))
    const options = { throwOnError: true }
    await expect(setLinkClickBehavior('open', options)).rejects.toThrow('Native store unavailable')
    await expect(setDomainLinkBehavior('example.test', 'copy', options)).rejects.toThrow('Native store unavailable')
    await expect(removeDomainLinkBehavior('example.test', options)).rejects.toThrow('Native store unavailable')
})

test('authorized download treats cancellation during body streaming as an abort', async () => {
    const controller = new AbortController()
    const fetcher = async () => ({
        ok: true,
        blob() {
            controller.abort()
            throw new DOMException('Aborted', 'AbortError')
        },
    })
    await expect(downloadAuthorizedFile(fetcher, '/attachment', 'file', { signal: controller.signal })).resolves.toBe(false)
})

test('both download paths revoke the object URL when the click fails', async () => {
    const error = new Error('Click failed')
    const blob = new Blob(['file'])
    const urls = { createObjectURL: vi.fn(() => 'blob:test'), revokeObjectURL: vi.fn() }
    const doc = { createElement: () => ({ click() { throw error } }) }
    await expect(downloadAuthorizedFile(async () => ({ ok: true, blob: async () => blob }), '/attachment', 'file', {
        doc, urlApi: urls,
    })).rejects.toThrow(error.message)
    expect(urls.revokeObjectURL).toHaveBeenCalledWith('blob:test')

    vi.stubGlobal('URL', urls)
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => { throw error })
    expect(() => downloadBlob(blob, 'file')).toThrow(error.message)
    expect(urls.revokeObjectURL).toHaveBeenCalledTimes(2)
    expect(document.querySelector('a[download]')).toBeNull()
})

test('dark reader adapts text fill and ignores a dark rule scoped to printing', () => {
    const doc = new DOMParser().parseFromString(`
        <style media="print">@media (prefers-color-scheme: dark) { p { color: black; } }</style>
        <p style="-webkit-text-fill-color:black!important">Readable text</p>
    `, 'text/html')
    expect(buildDarkEmailStyleSheet(doc)).toContain('-webkit-text-fill-color: currentColor !important')
    const { style } = doc.querySelector('p')
    expect(style.getPropertyPriority('-webkit-text-fill-color')).toBe('important')
    const restore = adaptInlineEmailColors(doc)
    expect(style.getPropertyPriority('-webkit-text-fill-color')).toBe('')
    restore()
    expect(style.getPropertyPriority('-webkit-text-fill-color')).toBe('important')
})

test('a recovered attachment whose bytes were stripped cannot be silently omitted from save or send', () => {
    const recovered = sanitizeDraftForLocalRecovery(normalizeComposeDraft({
        to: 'to@example.test', attachments: [{ name: 'file.txt', base64: 'cGF5bG9hZA==' }],
    }))
    const draft = normalizeComposeDraft(JSON.parse(JSON.stringify(recovered)))
    expect(draft.attachments[0].strippedFromRecovery).toBe(true)
    expect(() => parseComposeBody(draft)).toThrow('Reattach or remove "file.txt"')
    expect(() => buildDraftSavePayload(draft)).toThrow('Reattach or remove "file.txt"')
    expect(parseComposeBody({ ...draft, attachments: [] }).attachments).toEqual([])
    expect(buildDraftSavePayload({
        ...draft, attachments: [{ ...draft.attachments[0], base64: 'cGF5bG9hZA==' }],
    }).attachments[0].filename).toBe('file.txt')
})

test('srcset fallback preserves embedded image data and withholds remote URLs containing commas', () => {
    const data = 'data:image/png;base64,iVBORw0KGgo='
    const remote = 'https://example.test/crop,wide.png'
    const doc = new DOMParser().parseFromString(sanitizeMailHtml(`
        <img srcset="${data} 1x, other 2x">
        <img srcset="${remote} 1x, other 2x">
    `), 'text/html')
    expect(doc.images[0].getAttribute('src')).toBe(data)
    expect(doc.images[1].getAttribute('src')).toBeNull()
    expect(doc.images[1].getAttribute('data-blocked-src')).toBe(remote)
    expect(doc.querySelector('[srcset]')).toBeNull()
})
