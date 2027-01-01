// @vitest-environment jsdom
import { act } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterAll, beforeEach, expect, test, vi } from 'vitest'
import { ThemeProvider } from '../context/ThemeContext.jsx'
import SettingsPage from '../pages/SettingsPage.jsx'
import { MailSection } from '../pages/dashboard/MailSection.jsx'
import { apiFetch } from '../utils/api.js'
import { importPack } from '../utils/rulePacksApi.js'
import { getSenderDecision, readScreenerState } from '../utils/senderScreener.js'
import { button, click, deferred, render } from './render.jsx'

vi.mock('react-i18next', async (original) => {
    const t = (key, vars) => key.replace(/{{(\w+)}}/g, (_, name) => vars?.[name] ?? '')
    return { ...await original(), useTranslation: () => ({ t, i18n: { language: 'en' } }) }
})
vi.mock('../utils/api.js', async (original) => ({ ...await original(), apiFetch: vi.fn(async () => Response.json([])) }))
vi.mock('../components/Avatar.jsx', () => ({ default: () => null }))

beforeEach(() => {
    HTMLDialogElement.prototype.showModal = function () { this.open = true }
    HTMLDialogElement.prototype.close = function () { this.open = false }
    localStorage.setItem('default_mail_prompt_shown', '1')
    apiFetch.mockReset().mockImplementation(async () => Response.json([]))
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(1440)
})

afterAll(() => {
    delete HTMLDialogElement.prototype.showModal
    delete HTMLDialogElement.prototype.close
})

const row = (id, address, extra) => ({
    id, uid_validity: 7, mailbox: 'INBOX', address, name: address.split('@')[0], subject: `Subject ${id}`,
    date: `2026-12-1${id}T10:00:00Z`, seen: false, ...extra,
})
const mails = [
    row('1', 'ada@work.test'), row('2', 'bob@shop.test'), row('3', 'eve@bad.test'), row('4', 'eve@bad.test'),
    row('5', 'friend@work.test'), row('6', 'me@example.test'),
]
const mailProps = (extra) => ({
    accountId: 1, accountForm: {}, accountEmail: 'me@example.test', tabs: [], activeSnoozes: [],
    folders: ['INBOX', 'Junk', 'Work'], mailboxRoles: { Junk: 'junk' }, labels: [], selectedFolder: 'INBOX', mails,
    currentPage: 1, setCurrentPage: vi.fn(), perPage: 50, getShortTime: () => '', backendReachable: true,
    openMail: vi.fn(), moveMailsOptimistic: vi.fn(), onSearchBySender: vi.fn(), ...extra,
})
const contacts = async (path) => Response.json(path.startsWith('/api/contacts/1')
    ? [{ id: 1, card: { emails: [{ value: 'friend@work.test' }] } }] : [])
const openScreener = () => act(async () => document.querySelector('.db-folder-item--screener [role=button]').click())
const queued = () => [...document.querySelectorAll('.screener-queue h3')].map((node) => node.textContent)
const decide = (address, label) => act(async () => {
    const item = [...document.querySelectorAll('.screener-queue li')].find((node) => node.textContent.includes(address))
    ;[...item.querySelectorAll('button')].find((node) => node.textContent === label).click()
})

test('the sidebar reviews first-time inbox senders, and each decision takes effect', { timeout: 20000 }, async () => {
    apiFetch.mockImplementation(contacts)
    const props = mailProps()
    await render(<MailSection {...props} />)
    expect(document.querySelector('.db-folder-item--screener').textContent).toContain('First-time senders')
    await openScreener()
    // Neither a contact nor the account itself is a first-time sender.
    expect(queued()).toEqual(['eve@bad.test', 'bob@shop.test', 'ada@work.test'])

    await decide('ada@work.test', 'Allow to Inbox')
    await decide('bob@shop.test', 'Send to Newsletters')
    expect(readScreenerState(1).addresses).toMatchObject({
        'ada@work.test': { decision: 'approved', splitKey: 'primary' },
        'bob@shop.test': { decision: 'approved', splitKey: 'newsletters' },
    })
    expect(document.querySelector('[data-tab=newsletters] .smart-tabs__count').textContent).toBe('1')
    expect(queued()).toEqual(['eve@bad.test'])

    // A block that did not happen is not recorded, and can be tried again.
    apiFetch.mockImplementation(async () => Response.json({}, { status: 500 }))
    await decide('eve@bad.test', 'Block Sender')
    expect(document.querySelector('.screener-queue [role=alert]').textContent).toBe('Could not save your choice.')
    expect(getSenderDecision(1, 'eve@bad.test')).toBe('pending')
    expect(props.moveMailsOptimistic).not.toHaveBeenCalled()

    apiFetch.mockReset().mockImplementation(async () => Response.json([]))
    await decide('eve@bad.test', 'Block Sender')
    const [, request] = apiFetch.mock.calls.find(([path]) => path === '/api/offline/1/blocked-senders')
    expect(JSON.parse(request.body)).toEqual({
        sender: 'eve@bad.test', action_type: 'move', target_folder: 'Junk', apply_to_existing: false,
    })
    expect(getSenderDecision(1, 'eve@bad.test')).toBe('blocked')
    const [keys, destination] = props.moveMailsOptimistic.mock.calls[0]
    expect([keys.map((key) => JSON.parse(key)[1]), destination]).toEqual([['3', '4'], 'Junk'])
    expect(document.querySelector('.screener-queue').textContent).toContain('All senders reviewed.')

    await render(<MailSection {...props} accountId={2} />)
    expect(document.querySelector('.screener-queue')).toBeNull()
})

test('opened from another folder, the queue goes to the inbox and waits for its list', { timeout: 20000 }, async () => {
    apiFetch.mockImplementation(contacts)
    const onSelectFolder = vi.fn()
    const elsewhere = [row('1', 'ada@work.test', { mailbox: 'Work' })]
    const props = mailProps({ onSelectFolder })
    await render(<MailSection {...props} selectedFolder="Work" mails={elsewhere} />)
    await openScreener()
    expect(onSelectFolder).toHaveBeenCalledExactlyOnceWith('INBOX')
    const status = () => document.querySelector('.screener-queue [role=status]').textContent
    expect(status()).toBe('Loading…')
    // The old folder's rows are still listed for a moment after the switch.
    await render(<MailSection {...props} mails={elsewhere} />)
    expect(status()).toBe('Loading…')
    await render(<MailSection {...props} />)
    expect(status()).toBe('Senders to review: 3')
})

test('sender details unfold in the reader, open another message and search the sender', { timeout: 20000 }, async () => {
    const props = mailProps({ selectedMail: mails[2], mailContent: { id: '3', from_address: 'eve@bad.test', from_name: 'Eve', plain_body: 'Hi' } })
    await render(<MailSection {...props} />)
    expect(document.querySelector('.sender-dossier')).toBeNull()
    await click('Sender details')
    expect(button('Sender details').getAttribute('aria-expanded')).toBe('true')
    const recent = [...document.querySelectorAll('.sender-dossier li button')]
    expect(recent.map((node) => node.querySelector('bdi').textContent)).toEqual(['Subject 4', 'Subject 3'])
    await act(async () => recent[1].click())
    expect(props.openMail).not.toHaveBeenCalled()
    await act(async () => recent[0].click())
    expect(props.openMail).toHaveBeenCalledExactlyOnceWith(mails[3])
    await click('Find emails from this sender')
    expect(props.onSearchBySender).toHaveBeenCalledExactlyOnceWith('eve@bad.test')

    await render(<MailSection {...props} selectedMail={mails[5]} mailContent={{ id: '6', from_address: 'me@example.test' }} />)
    expect(document.querySelector('.db-reader-sender-toggle')).toBeNull()
})

test('settings install a starter pack paused and refresh the rules', { timeout: 20000 }, async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ name: 'light', vars: {} })))
    const stored = { rules: [], snippets: [] }
    apiFetch.mockImplementation(async (path, { method = 'GET', body } = {}) => {
        const name = /^\/api\/(rules|snippets)\/1$/.exec(path)?.[1]
        if (!name) return Response.json([])
        if (method === 'POST') {
            stored[name].push({ ...JSON.parse(body), id: stored[name].length + 1 })
            return Response.json(stored[name].at(-1))
        }
        return Response.json(stored[name])
    })
    localStorage.setItem('current_account_id', '1')
    await render(<MemoryRouter><ThemeProvider><SettingsPage onClose={() => {}} /></ThemeProvider></MemoryRouter>)
    await click('Email')
    await act(async () => [...document.querySelectorAll('.sp-tree__child')]
        .find((node) => node.textContent.trim() === 'Rules').click())
    await click('Rule & snippet packs')
    await click('Import')
    expect(document.querySelector('.rule-packs').textContent).toContain('Pack imported.')
    expect(stored.rules.map(({ name, enabled }) => [name, enabled])).toEqual([
        ['GitHub notifications', false], ['CI failures', false], ['PR reviews', false],
    ])
    expect(stored.snippets.map(({ name }) => name)).toEqual(['Review reply'])
    await click('Close')
    expect(document.querySelectorAll('.rules-list .rules-off')).toHaveLength(3)

    // Closing during an import does not bring the dialog back afterwards.
    await click('Rule & snippet packs')
    await click('Freelancer')
    const held = deferred()
    const answer = apiFetch.getMockImplementation()
    apiFetch.mockImplementation(async (path, options) => {
        if (options?.method === 'POST') await held.promise
        return answer(path, options)
    })
    await click('Import')
    await click('Close')
    await act(async () => held.resolve())
    await vi.waitFor(async () => {
        await act(async () => {})
        expect(document.querySelectorAll('.rules-list .rules-off')).toHaveLength(5)
    })
    expect(document.querySelector('.rule-packs')).toBeNull()
})

test('a pack that is refused half way leaves nothing behind', async () => {
    const calls = []
    apiFetch.mockImplementation(async (path, { method }) => {
        calls.push(`${method} ${path}`)
        if (method === 'POST' && calls.length === 3) return Response.json({ message: 'Refused' }, { status: 400 })
        return Response.json({ id: calls.length * 10 })
    })
    const rule = { name: 'A', expression: 'subject:a', actions: [{ type: 'star' }], enabled: true }
    await expect(importPack(1, { rules: [rule, rule], snippets: [{ name: 'S', plain: 'Hi' }] })).rejects.toThrow('Refused')
    expect(calls).toEqual([
        'POST /api/snippets/1', 'POST /api/rules/1', 'POST /api/rules/1',
        'DELETE /api/snippets/1/10', 'DELETE /api/rules/1/20',
    ])
    expect(JSON.parse(apiFetch.mock.calls[1][1].body).enabled).toBe(false)
})
