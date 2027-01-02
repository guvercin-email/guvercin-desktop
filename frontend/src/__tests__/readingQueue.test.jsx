// @vitest-environment jsdom
import { act, useState } from 'react'
import { beforeEach, expect, test, vi } from 'vitest'
import ReadingQueueModal from '../components/ReadingQueueModal.jsx'
import { apiFetch } from '../utils/api.js'
import { setReadLater } from '../utils/readingQueue.js'
import { deferred, render } from './render.jsx'

vi.mock('react-i18next', () => ({
    useTranslation: () => ({ t: (key, vars) => key.replace('{{total}}', vars?.total) }),
}))
vi.mock('../utils/api.js', () => ({ apiFetch: vi.fn() }))

const first = { mailbox: 'INBOX', uid: '42', uid_validity: 1 }
const second = { ...first, mailbox: 'A & B' }
const response = (entry, subject = 'Essay') => Response.json({ messages: [
    { ...entry, is_anchor: true, subject, from: { name: 'Lin' } },
] })
const messages = () => [...document.querySelectorAll('.reading-queue__message')]
const remove = () => [...document.querySelectorAll('.reading-queue__remove')]
const click = (node) => act(async () => node.click())

beforeEach(() => {
    apiFetch.mockReset().mockImplementation(async (path) => response(path.includes('INBOX') ? first : second))
})

function Queue({ onOpen }) {
    const [entries, setEntries] = useState([first, second])
    const [open, setOpen] = useState(true)
    return open && <ReadingQueueModal accountId="a" entries={entries} onOpen={onOpen}
        onRemove={(item) => {
            setEntries((previous) => setReadLater(previous, item, false))
            return true
        }} onClose={() => setOpen(false)} />
}

test('opens the exact saved mailbox and passes UIDVALIDITY to the reader after a fresh lookup', async () => {
    const open = vi.fn()
    await render(<Queue onOpen={open} />)
    expect(messages()[1].textContent).toContain('Lin')
    await click(messages()[1])
    expect(open).toHaveBeenCalledExactlyOnceWith({ mailbox: 'A & B', uid: '42', uidValidity: 1 })
    expect(apiFetch).toHaveBeenCalledTimes(3)
    expect(apiFetch.mock.lastCall[0]).toBe('/api/offline/a/threads/by-message?mailbox=A+%26+B&uid=42')
})

test('finishing keeps focus on the next row, announces count and returns focus after Escape', async () => {
    const trigger = document.createElement('button')
    document.body.append(trigger)
    trigger.focus()
    await render(<Queue />)
    expect(document.activeElement.getAttribute('aria-label')).toBe('Close')
    await click(remove()[0])
    expect(document.activeElement).toBe(remove()[0])
    expect(messages()[0].textContent).toContain('A & B')
    expect(document.querySelector('[aria-live]').textContent).toBe('Saved on this device: 1')
    await click(remove()[0])
    expect(document.activeElement.getAttribute('aria-label')).toBe('Close')
    expect(document.querySelector('.reading-queue__empty')).not.toBeNull()
    await act(async () => document.activeElement.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
    expect(document.querySelector('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger)
})

test('a missing source and a generation change during the session never expose a replacement', async () => {
    const open = vi.fn()
    apiFetch.mockResolvedValueOnce(response(first)).mockResolvedValueOnce(new Response(null, { status: 404 }))
    await render(<Queue onOpen={open} />)
    expect(messages()[1].disabled).toBe(true)
    apiFetch.mockResolvedValueOnce(response({ ...first, uid_validity: 2 }, 'Other mail'))
    await click(messages()[0])
    expect(document.body.textContent).not.toMatch(/Other mail|Essay/)
    expect(open).not.toHaveBeenCalled()
    expect(messages()[0].disabled).toBe(true)
    await click(remove()[0])
    expect(messages()).toHaveLength(1)
})

test('closing the dialog aborts an in-flight open', async () => {
    const open = vi.fn()
    const pending = deferred()
    await render(<Queue onOpen={open} />)
    apiFetch.mockReturnValueOnce(pending.promise)
    await click(messages()[0])
    const signal = apiFetch.mock.lastCall[1].signal
    await click(document.querySelector('[aria-label="Close"]'))
    expect(signal.aborted).toBe(true)
    await act(async () => pending.resolve(response(first)))
    expect(open).not.toHaveBeenCalled()
})
