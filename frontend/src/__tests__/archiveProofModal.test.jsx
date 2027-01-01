// @vitest-environment jsdom
import { webcrypto } from 'node:crypto'
import { act } from 'react'
import { beforeEach, expect, test, vi } from 'vitest'
import ArchiveProofModal from '../components/ArchiveProofModal.jsx'
import { generateArchiveProof, verifyArchiveProof } from '../utils/archiveProof.js'
import { downloadBlob, isNativeDownloadAvailable, saveNativeDownload } from '../utils/api.js'
import { button, changeValue, click, deferred, render } from './render.jsx'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: key => key }) }))
vi.mock('../utils/api.js', () => ({
    downloadBlob: vi.fn(),
    isNativeDownloadAvailable: vi.fn(() => false),
    saveNativeDownload: vi.fn(),
}))
// Keep the real Web Crypto operations and await their promises inside act.
vi.mock('../utils/archiveProof.js', { spy: true })

const message = {
    subject: 'Ödeme <script>', from: 'Çağrı', to: 'احمد', bcc: 'secret@example.test',
    body: 'Şubat ödemesi', attachments: [{ filename: 'fiş.txt', bytes: [0, 255] }],
}
const dialog = () => document.querySelector('dialog')
const field = () => document.querySelector('textarea')
const status = () => document.querySelector('[role="tabpanel"]:not([hidden]) [role="status"]').textContent
const press = (key, shiftKey = false) => act(async () => {
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }))
})

beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('crypto', webcrypto)
})

async function show(props = {}) {
    await render(<ArchiveProofModal message={message} {...props} />)
    const generation = generateArchiveProof.mock.results.at(-1).value
    await act(async () => { await generation.catch(() => {}) })
    return generation.catch(() => null)
}

async function submit(json) {
    await act(async () => changeValue(field(), json))
    await click('Verify')
    await act(async () => { await verifyArchiveProof.mock.results.at(-1).value })
}

async function drop(file) {
    const event = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'dataTransfer', { value: { files: [file] } })
    await act(async () => { field().dispatchEvent(event) })
    expect(event.defaultPrevented).toBe(true)
}

test('shows only when open, labels the dialog, isolates fingerprints and exports the canonical JSON', async () => {
    await render(<ArchiveProofModal open={false} message={message} />)
    expect(dialog()).toBeNull()
    expect(generateArchiveProof).not.toHaveBeenCalled()
    const proof = await show()
    expect(dialog().open).toBe(true)
    expect(document.getElementById(dialog().getAttribute('aria-labelledby')).textContent).toBe('Archive proof')
    expect(document.getElementById(dialog().getAttribute('aria-describedby')).textContent).toBe(
        'Proves this local copy has not changed since hashing; does not replace a third-party timestamp authority.',
    )
    expect(dialog().querySelector('script')).toBeNull()
    expect(dialog().textContent).not.toContain(message.bcc)
    expect([...dialog().querySelectorAll('code[dir="ltr"]')].map(node => node.textContent))
        .toEqual([proof.bundle, proof.headers, proof.body, proof.attachments[0].sha256])
    await click('Download proof (.json)')
    const [blob, filename] = downloadBlob.mock.calls[0]
    expect(blob.type).toBe('application/json')
    expect(await blob.text()).toBe(JSON.stringify(proof))
    expect(filename).toMatch(/^guvercin-proof-[a-f0-9]+\.json$/)
    expect(filename).not.toContain(message.subject)
    isNativeDownloadAvailable.mockReturnValueOnce(true)
    await click('Download proof (.json)')
    expect(saveNativeDownload).toHaveBeenCalledOnce()
    expect(downloadBlob).toHaveBeenCalledOnce()
})

test('copies only the overall digest and announces clipboard and download failures', async () => {
    const writeText = vi.fn().mockResolvedValueOnce().mockRejectedValueOnce(new Error('denied'))
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    const proof = await show()
    await click('Copy SHA-256')
    expect(writeText).toHaveBeenCalledWith(proof.bundle)
    expect(status()).toBe('Copied')
    await click('Copy SHA-256')
    expect(status()).toBe('Could not copy to clipboard')
    downloadBlob.mockImplementationOnce(() => { throw new Error('failed') })
    await click('Download proof (.json)')
    expect(status()).toBe('Download failed')
})

test('tabs, focus wrap, Escape and return focus work from the keyboard', async () => {
    const trigger = document.createElement('button')
    document.body.append(trigger)
    trigger.focus()
    const onClose = vi.fn()
    await show({ onClose })
    expect(document.activeElement).toBe(button('Generate proof'))
    await press('ArrowRight')
    const tab = button('Verify proof')
    expect(document.activeElement).toBe(tab)
    expect(tab.getAttribute('aria-selected')).toBe('true')
    expect(document.getElementById(tab.getAttribute('aria-controls')).hidden).toBe(false)
    await press('Tab')
    expect(document.activeElement).toBe(field())
    await press('Tab', true)
    await press('Home')
    expect(document.activeElement).toBe(button('Generate proof'))
    button('Copy SHA-256').focus()
    await press('Tab')
    expect(document.activeElement).toBe(button('Close'))
    await press('Tab', true)
    expect(document.activeElement).toBe(button('Copy SHA-256'))
    await press('Escape')
    expect(onClose).toHaveBeenCalledOnce()
    await render(null)
    expect(document.activeElement).toBe(trigger)
})

test('verifies pasted JSON, clears stale results on edit and identifies the changed part', async () => {
    const proof = await show()
    await click('Verify proof')
    expect(button('Verify').disabled).toBe(true)
    await submit(JSON.stringify(proof))
    expect(status()).toContain('This message matches the proof.')
    await act(async () => changeValue(field(), '{'))
    expect(status()).toBe('')
    await submit('{')
    expect(status()).toBe('Invalid or unsupported proof JSON.')
    const edited = await generateArchiveProof({ ...message, body: 'different' })
    await submit(JSON.stringify(edited))
    expect(status()).toContain('This message and proof do not match.')
    expect(status()).toContain('Message body · Mismatch')
    expect(status()).toContain('Attachments · Match')
    expect(status()).toContain('Proof bundle · Mismatch')
})

test('drop verifies a local JSON file and a slow read cannot overwrite a new edit', async () => {
    const proof = await show()
    await click('Verify proof')
    const json = JSON.stringify(proof)
    await drop(new File([json], 'proof.json', { type: 'application/json' }))
    await act(async () => { await verifyArchiveProof.mock.results.at(-1).value })
    expect(field().value).toBe(json)
    expect(status()).toContain('This message matches the proof.')
    const read = deferred()
    await drop({ text: () => read.promise })
    await act(async () => changeValue(field(), 'new input'))
    await act(async () => read.resolve(json))
    expect(field().value).toBe('new input')
    expect(status()).toBe('')
})

test('the keyboard-accessible file picker verifies a proof and reports unreadable files', async () => {
    const proof = await show()
    await click('Verify proof')
    const picker = dialog().querySelector('input[type="file"]')
    expect(picker.getAttribute('aria-label')).toBe('Choose proof file')
    const file = new File([JSON.stringify(proof)], 'proof.json')
    Object.defineProperty(picker, 'files', { value: [file] })
    await act(async () => { picker.dispatchEvent(new Event('change', { bubbles: true })) })
    await act(async () => { await verifyArchiveProof.mock.results.at(-1).value })
    expect(status()).toContain('This message matches the proof.')
    await drop({ text: async () => { throw new Error('read failed') } })
    expect(status()).toBe('Invalid or unsupported proof JSON.')
    expect(field().value).toBe('')
})

test('message changes clear prior proof and verification, missing local bytes disable export', async () => {
    const first = await show()
    await click('Verify proof')
    await submit(JSON.stringify(first))
    const next = await show({ message: { ...message, body: 'changed' } })
    expect(field().value).toBe('')
    expect(status()).toBe('')
    expect(dialog().querySelector('code').textContent).toBe(next.bundle)
    expect(next.bundle).not.toBe(first.bundle)
    await show({ message: { ...message, attachments: [{ filename: 'missing', size: 42 }] } })
    expect(dialog().querySelector('[role="alert"]').textContent).toContain('attachment bytes')
    expect(dialog().querySelector('code')).toBeNull()
    expect(dialog().textContent).not.toContain('Download proof (.json)')
})
