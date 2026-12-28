// @vitest-environment jsdom
import { act } from 'react'
import { beforeEach, expect, test, vi } from 'vitest'
import { deferred, render } from './render.jsx'

vi.mock('react-i18next', () => {
    const t = (key, vars) => key.replace(/\{\{(\w+)\}\}/g, (_, name) => `${vars?.[name] ?? ''}`)
    return { useTranslation: () => ({ t, i18n: { language: 'en' } }) }
})
vi.mock('../utils/notify.js', () => ({ notify: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }))
vi.mock('../utils/externalLinks.js', () => ({ copyTextToClipboard: vi.fn() }))
vi.mock('../components/Avatar.jsx', () => ({ default: () => null }))

const { default: ReaderHeader } = await import('../pages/dashboard/ReaderHeader.jsx')
const { copyTextToClipboard } = await import('../utils/externalLinks.js')
const { notify } = await import('../utils/notify.js')

const header = (props) => (
    <ReaderHeader accountId={1} accountEmail="me@example.com" subject="Hello" dateLabel="today" {...props} />
)
const copyButtons = () => [...document.querySelectorAll('.db-reader-sender__copy')]

beforeEach(() => {
    copyTextToClipboard.mockReset()
    notify.success.mockReset()
    notify.error.mockReset()
})

test('copies only the mailbox', async () => {
    copyTextToClipboard.mockResolvedValue(undefined)
    await render(header({
        mail: { id: '9', address: 'other@example.com', name: 'Ada' },
        content: { id: '9', from_address: 'Ada+X@firma.test', from_name: 'Ada Lovelace' },
    }))
    const [button] = copyButtons()
    expect(copyButtons()).toHaveLength(1)
    expect(button.getAttribute('aria-label')).toBe('Copy sender address Ada+X@firma.test')
    expect(button.getAttribute('type')).toBe('button')
    await act(async () => button.click())
    expect(copyTextToClipboard).toHaveBeenCalledTimes(1)
    expect(copyTextToClipboard.mock.calls[0]).toEqual(['Ada+X@firma.test', { throwOnError: true }])
    expect(notify.success).toHaveBeenCalledWith('Copied')
    expect(button.classList.contains('is-copied')).toBe(true)
    // The confirmation never repeats the address.
    expect(notify.success.mock.calls[0][0]).not.toContain('Ada')
})

test('shows one button when the name is the address, none without a plain address', async () => {
    await render(header({ mail: { id: '1', address: 'solo@example.com' }, content: null }))
    expect(copyButtons()).toHaveLength(1)
    expect(document.querySelector('.db-reader-sender__address')).toBeNull()

    await render(header({ mail: { id: '2', address: '' }, content: null }))
    expect(copyButtons()).toHaveLength(0)

    // A bidi override inside the address: shown as text, never offered for copy.
    await render(header({ mail: { id: '3', address: 'moc.elpmaxe\u202e@ada', name: 'Ada' }, content: null }))
    expect(copyButtons()).toHaveLength(0)
    expect(document.querySelector('.db-reader-sender__address')).not.toBeNull()
})

test('a rejected write never reports success', async () => {
    copyTextToClipboard.mockRejectedValue(new Error('denied'))
    await render(header({ mail: { id: '4', address: 'ada@example.com', name: 'Ada' }, content: null }))
    await act(async () => copyButtons()[0].click())
    expect(notify.success).not.toHaveBeenCalled()
    expect(notify.error).toHaveBeenCalledWith('Could not copy to clipboard')
    expect(copyButtons()[0].classList.contains('is-copied')).toBe(false)
})

test('a late copy result does not carry over to the next message', async () => {
    const pending = deferred()
    copyTextToClipboard.mockReturnValue(pending.promise)
    await render(header({ mail: { id: '5', address: 'ada@example.com', name: 'Ada' }, content: null }))
    await act(async () => copyButtons()[0].click())
    await render(header({ mail: { id: '6', address: 'bob@example.com', name: 'Bob' }, content: null }))
    await act(async () => pending.resolve())
    expect(notify.success).not.toHaveBeenCalled()
    expect(copyButtons()[0].classList.contains('is-copied')).toBe(false)
})
