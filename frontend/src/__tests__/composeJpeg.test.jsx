// @vitest-environment jsdom
import { act, useState } from 'react'
import { beforeEach, expect, test, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import ComposeView from '../components/ComposeView.jsx'
import DetachedComposeWindow from '../pages/DetachedComposeWindow.jsx'
import { apiFetch } from '../utils/api.js'
import { buildDraftSavePayload, normalizeComposeDraft } from '../utils/compose.js'
import { loadComposeRecovery } from '../utils/composeRecovery.js'
import { click, deferred, render } from './render.jsx'

vi.mock('react-i18next', () => {
    const t = (key, values) => key.replace(/{{(\w+)}}/g, (_, name) => values[name])
    return { useTranslation: () => ({ t, i18n: { language: 'en' } }) }
})
vi.mock('../components/ComposeEditor.jsx', () => ({ default: () => null }))
vi.mock('../components/ComposeFormatTools.jsx', () => ({ default: () => null }))
vi.mock('../pages/dashboard/MailDialogs.jsx', () => ({ ComposeExitDialog: () => null }))
vi.mock('../pages/dashboard/MailToolbar.jsx', () => ({ ActionMenu: () => null }))
vi.mock('../utils/contactsApi.js', () => ({ fetchContacts: async () => [] }))
vi.mock('../utils/identitiesApi.js', () => ({ listIdentities: async () => [], listSnippets: async () => [] }))
vi.mock('../utils/api.js', () => ({ apiFetch: vi.fn() }))
vi.mock('../utils/composeRecovery.js', () => ({
    loadComposeRecovery: vi.fn(), saveComposeRecovery: async () => ({ ok: true }), clearComposeRecovery: vi.fn(),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ emit: vi.fn() }))
vi.mock('@tauri-apps/api/webviewWindow', () => ({
    getCurrentWebviewWindow: () => ({ onCloseRequested: vi.fn() }),
}))

const scan = [0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 42, 0xff, 0, 0xe1, 0xff, 0xd9]
const original = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, 5, 71, 80, 83, ...scan])
const clean = new Uint8Array([0xff, 0xd8, ...scan])
const base64 = (bytes) => btoa(String.fromCharCode(...bytes))
const photo = () => new File([original], 'photo.JPG', { type: 'image/jpeg' })
const message = { subject: 'Photo', to: 'ada@test.example', plainBody: 'Hello' }
const sender = 'me@test.example'
const change = vi.fn()
const send = vi.fn()
const find = (selector) => document.querySelector(selector)
const toggle = () => find('.cv-privacy-toggle input')

function Composer() {
    const [draft, setDraft] = useState(() => normalizeComposeDraft(message))
    return <ComposeView draft={draft} accountEmail={sender} onSend={send} onDraftChange={(update) => {
        const next = normalizeComposeDraft(update(draft))
        change(next)
        setDraft(next)
    }} />
}

beforeEach(() => {
    vi.clearAllMocks()
    loadComposeRecovery.mockResolvedValue(null)
    apiFetch.mockResolvedValue({ ok: true, json: async () => ({}) })
})

function pick(file) {
    const input = find('input[type=file]:not([accept])')
    Object.defineProperty(input, 'files', { value: [file], configurable: true })
    input.dispatchEvent(new Event('change', { bubbles: true }))
}

// Await the real jsdom reader even when the expected result is no draft change.
async function attach(action) {
    const done = deferred()
    const read = FileReader.prototype.readAsDataURL
    const spy = vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementationOnce(function (file) {
        this.addEventListener('loadend', done.resolve)
        read.call(this, file)
    })
    await act(async () => {
        action()
        await done.promise
    })
    spy.mockRestore()
}

test('picker cleans before the first draft update, previews and sends only the cleaned copy', async () => {
    await render(<Composer />)
    expect(toggle().checked).toBe(true)
    await attach(() => pick(photo()))
    expect(change).toHaveBeenCalledOnce()
    const draft = change.mock.lastCall[0]
    expect(draft.attachments[0]).toMatchObject({ size: clean.length, base64: base64(clean), name: 'photo.JPG' })
    expect(buildDraftSavePayload(draft, sender).attachments[0].data_base64).toBe(base64(clean))
    expect(find('.cv-attachments__privacy').textContent).toBe('Metadata removed')
    expect(document.body.textContent).toContain('orientation')
    await click('Preview')
    expect(find('.cv-attachments__preview').src).toBe('data:image/jpeg;base64,' + base64(clean))
    await click('Send')
    expect(send.mock.lastCall[0].attachments).toEqual(draft.attachments)
    expect(apiFetch).not.toHaveBeenCalled()
})

test('drop detects JPEG content with no type or extension and opt-out only affects subsequent picks', async () => {
    await render(<Composer />)
    await attach(() => {
        const drop = new Event('drop', { bubbles: true, cancelable: true })
        drop.dataTransfer = { types: ['Files'], files: [new File([original], 'photo')] }
        find('.compose-view').dispatchEvent(drop)
        expect(drop.defaultPrevented).toBe(true)
    })
    await act(async () => toggle().click())
    await attach(() => pick(photo()))
    await act(async () => toggle().click())
    expect(change.mock.lastCall[0].attachments.map((file) => file.base64)).toEqual([base64(clean), base64(original)])
    expect(document.querySelectorAll('.cv-attachments__privacy')).toHaveLength(1)
})

test('a truncated JPEG fails closed without writing the draft', async () => {
    await render(<Composer />)
    await attach(() => pick(new File([original.slice(0, -1)], 'broken.jpg')))
    expect(change).not.toHaveBeenCalled()
    expect(find('[role=alert]').textContent).toContain('Skipped broken.jpg')
    expect(find('.cv-attachments__privacy')).toBeNull()
})

test('switching drafts cancels an in-flight read and restores default protection', async () => {
    const props = { onDraftChange: change, accountEmail: sender, onSend: send }
    await render(<ComposeView {...props} draft={normalizeComposeDraft(message)} />)
    await act(async () => toggle().click())
    let finish
    vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementationOnce(function () {
        finish = () => {
            Object.defineProperty(this, 'result', { value: base64(original) })
            this.onload()
        }
    })
    await act(async () => pick(photo()))
    expect(find('.cv-send-btn').disabled).toBe(true)
    await render(<ComposeView {...props} draft={normalizeComposeDraft(message)} />)
    await act(async () => finish())
    expect(change).not.toHaveBeenCalled()
    expect(toggle().checked).toBe(true)
    expect(find('.cv-send-btn').disabled).toBe(false)
})

test('detached compose cleans system data_base64 before queueing and keeps existing draft bytes', async () => {
    localStorage.setItem('compose_settings_7', JSON.stringify({ undoSendSeconds: 0 }))
    invoke.mockResolvedValue(JSON.stringify({
        accountId: 7, accountEmail: sender,
        draft: { ...message, attachments: [{ name: 'kept.jpg', base64: base64(original) }] },
        attachments: [
            { name: 'camera', mimeType: '', data_base64: base64(original) },
            { name: 'note.txt', data_base64: 'SGk=' },
            { name: 'broken.jpeg', data_base64: base64(original.slice(0, -2)) },
        ],
    }))
    await render(<DetachedComposeWindow initialLabel="detached-test" />)
    expect(document.body.textContent).toContain('Skipped broken.jpeg')
    expect(document.querySelectorAll('.cv-attachments__privacy')).toHaveLength(1)
    expect(find('.cv-attachments__privacy').closest('.cv-attachments__item').textContent).toContain('camera')
    expect(apiFetch).not.toHaveBeenCalled()
    await click('Send')
    expect(apiFetch).toHaveBeenCalledOnce()
    const queued = JSON.parse(apiFetch.mock.lastCall[1].body)
    expect(queued.payload.attachments).toMatchObject([
        { filename: 'kept.jpg', data_base64: base64(original) },
        { filename: 'camera', content_type: 'image/jpeg', data_base64: base64(clean) },
        { filename: 'note.txt', data_base64: 'SGk=' },
    ])
})

test('a rejected system attachment cannot cause an unrelated recovery draft to load', async () => {
    invoke.mockResolvedValue(JSON.stringify({ attachments: [{ name: 'bad.jpg', data_base64: '???' }] }))
    loadComposeRecovery.mockResolvedValue({ draft: { subject: 'Different message', attachments: [{ name: 'other.txt' }] } })
    await render(<DetachedComposeWindow initialLabel="detached-test" />)
    expect(document.body.textContent).toContain('Skipped bad.jpg')
    expect(find('.cv-attachments__item')).toBeNull()
})
