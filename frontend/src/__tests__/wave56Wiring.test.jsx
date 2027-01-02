// @vitest-environment jsdom
import { act } from 'react'
import { afterAll, beforeEach, expect, test, vi } from 'vitest'
import TodoSection from '../components/TodoSection.jsx'
import UnifiedInbox from '../components/UnifiedInbox.jsx'
import { MailSection } from '../pages/dashboard/MailSection.jsx'
import { loadArchiveProofMessage } from '../pages/dashboard/dashboardShared.jsx'
import { EncryptionSettings } from '../pages/settings/SecurityDataCards.jsx'
import { clearAccountData } from '../utils/accountStorage.js'
import { apiFetch } from '../utils/api.js'
import { getPrivateNote, savePrivateNote } from '../utils/privateNotes.js'
import { createWorkspaceState, saveWorkspaceState, selectWorkspace, setWorkspaceMembership } from '../utils/workspaces.js'
import { button, click, render } from './render.jsx'

vi.mock('react-i18next', async (original) => {
    const t = (key, vars) => key.replace(/{{(\w+)}}/g, (_, name) => vars?.[name] ?? '')
    return { ...await original(), useTranslation: () => ({ t, i18n: { language: 'en' } }) }
})
vi.mock('../utils/api.js', async (original) => ({ ...await original(), apiFetch: vi.fn(async () => Response.json([])) }))
vi.mock('../components/Avatar.jsx', () => ({ default: () => null }))
vi.mock('../context/OfflineSyncContext.jsx', () => ({ useOfflineSync: () => ({ networkOnline: true }) }))

beforeEach(() => {
    HTMLDialogElement.prototype.showModal = function () { this.open = true }
    HTMLDialogElement.prototype.close = function () { this.open = false }
    localStorage.clear()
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
    date: new Date(Date.now() - 3600000).toISOString(), seen: true, flagged: false, size: 1000, ...extra,
})
const mails = [
    row('1', 'ada@work.test', { flagged: true }), row('2', 'bob@shop.test', { seen: false }),
    row('3', 'bob@shop.test', { seen: false }),
]
const mailProps = (extra) => ({
    accountId: 1, accountForm: {}, accountEmail: 'me@example.test', tabs: [], activeSnoozes: [],
    folders: ['INBOX', 'Work'], mailboxRoles: {}, labels: [], selectedFolder: 'INBOX', mails,
    currentPage: 1, setCurrentPage: vi.fn(), perPage: 50, getShortTime: () => '', backendReachable: true,
    openMail: vi.fn(), onSearchBySender: vi.fn(), ...extra,
})
const openTool = (name) => act(async () => document.querySelector(`.db-folder-item--${name} [role=button]`).click())
const text = (selector) => document.querySelector(selector)?.textContent

test('a smart view narrows the loaded list until it is cleared or the folder changes', { timeout: 20000 }, async () => {
    const props = mailProps()
    await render(<MailSection {...props} />)
    const subjects = () => ['1', '2', '3'].filter((id) => document.body.textContent.includes(`Subject ${id}`))
    expect(subjects()).toEqual(['1', '2', '3'])
    await openTool('smart-views')
    await act(async () => [...document.querySelectorAll('.smart-views__apply')]
        .find((node) => node.textContent.startsWith('Starred')).click())
    expect(document.querySelector('.smart-views')).toBeNull()
    expect(text('.db-smart-view-bar [role=status]')).toBe('Smart views · Starred')
    expect(subjects()).toEqual(['1'])
    await act(async () => document.querySelector('.db-smart-view-bar button').click())
    expect(subjects()).toEqual(['1', '2', '3'])
    expect(document.querySelector('.db-smart-view-bar')).toBeNull()
})

test('inbox health searches a noisy sender; aliases and feeds open for the account', { timeout: 20000 }, async () => {
    const props = mailProps()
    await render(<MailSection {...props} />)
    await openTool('health')
    await click('Filter by sender')
    expect(props.onSearchBySender).toHaveBeenCalledExactlyOnceWith('bob@shop.test')
    expect(document.querySelector('.inbox-health')).toBeNull()
    await openTool('aliases')
    expect(text('dialog[open] h2')).toBe('Email aliases')
    await render(<MailSection {...props} accountId={2} />)
    expect(document.querySelector('dialog[open]')).toBeNull()
    await openTool('feeds')
    expect(text('dialog[open] h2')).toBe('RSS reader')
})

test('the reader shows the sender warning and a private note of the open message only', { timeout: 20000 }, async () => {
    const note = { accountId: 1, mailbox: 'INBOX', uid: '1', uidValidity: 7 }
    savePrivateNote(note, 'Ask about the invoice')
    const content = { id: '1', from_address: 'ada@work.test', from_name: 'ceo@bank.test', plain_body: 'Hi' }
    const props = mailProps({ selectedMail: mails[0], mailContent: content })
    await render(<MailSection {...props} />)
    expect(text('.sender-trust')).toContain('Possible sender impersonation')
    expect(text('.private-note')).toContain('Ask about the invoice')
    await render(<MailSection {...props} selectedMail={mails[1]}
        mailContent={{ id: '2', from_address: 'bob@shop.test', from_name: 'Bob', plain_body: 'Hi' }} />)
    expect(document.querySelector('.sender-trust')).toBeNull()
    expect(text('.private-note')).not.toContain('invoice')
    clearAccountData(1)
    expect(getPrivateNote(note)).toBeNull()
})

test('an archive proof reads the local copy with its attachment bytes', async () => {
    const calls = []
    apiFetch.mockImplementation(async (path) => {
        calls.push(path)
        return path.includes('/attachments/') ? new Response('abc')
            : Response.json({ id: '1', plain_body: 'Hi', html_body: '', attachments: [{ id: '0', filename: 'a.txt', size: 3 }] })
    })
    const message = await loadArchiveProofMessage(1, mails[0], 'INBOX')
    expect(message).toMatchObject({ address: 'ada@work.test', plain_body: 'Hi' })
    expect(message.attachments[0].bytes.byteLength).toBe(3)
    expect(calls.every((path) => path.startsWith('/api/offline/1/local-content/1'))).toBe(true)
    // Without a local copy nothing stands in for the missing body.
    apiFetch.mockImplementation(async () => Response.json({}, { status: 404 }))
    expect(await loadArchiveProofMessage(1, { ...mails[0], plain_body: 'x' }, 'INBOX')).not.toHaveProperty('plain_body')
})

test('tasks switch between list and board, and the choice is remembered', async () => {
    apiFetch.mockImplementation(async (path) => Response.json(path.includes('/lists')
        ? { lists: [{ list_id: 'a', name: 'Home', is_default: true }], counts: {} }
        : { tasks: [] }))
    await render(<TodoSection accountId={1} />)
    expect(button('List').getAttribute('aria-pressed')).toBe('true')
    await click('Board')
    expect(document.querySelector('.task-kanban')).not.toBeNull()
    expect(document.querySelector('.td-sort-select')).toBeNull()
    await render(<TodoSection key="again" accountId={1} />)
    expect(button('Board').getAttribute('aria-pressed')).toBe('true')
    await click('List')
    expect(document.querySelector('.task-kanban')).toBeNull()
})

test('the unified inbox lists only accounts of the active workspace', async () => {
    const unified = [{ ...row('1', 'ada@work.test'), account_id: 1 }, { ...row('2', 'bob@shop.test'), account_id: 2 }]
    apiFetch.mockImplementation(async (path) => Response.json(path.startsWith('/api/unified/list') ? { mails: unified } : { accounts: [] }))
    await render(<UnifiedInbox online={false} onOpen={vi.fn()} onOpenWorkspaces={vi.fn()} />)
    await vi.waitFor(async () => {
        await act(async () => {})
        expect(document.querySelectorAll('.db-unified-row')).toHaveLength(2)
    })
    saveWorkspaceState(selectWorkspace(setWorkspaceMembership(createWorkspaceState(), 'work', 1, true), 'work'))
    await render(<UnifiedInbox online={false} onOpen={vi.fn()} onOpenWorkspaces={vi.fn()} workspaceRevision={1} />)
    await vi.waitFor(async () => {
        await act(async () => {})
        expect(document.querySelectorAll('.db-unified-row')).toHaveLength(1)
    })
    expect(text('.db-unified-row')).toContain('Subject 1')
    expect(text('.db-unified-controls')).toContain('Workspaces · Work')
})

test('security settings show measured cache totals and plan a vault from local headers', { timeout: 20000 }, async () => {
    apiFetch.mockImplementation(async (path) => {
        if (path.endsWith('/summary')) return Response.json({ cached_body_bytes: 3 * 1024 ** 2, attachment_bytes: 1024 ** 2 })
        if (path.endsWith('/local-mailboxes')) return Response.json({ mailboxes: ['INBOX', 'Drafts'], roles: { Drafts: 'drafts' } })
        if (path.startsWith('/api/v2/offline/1/messages')) {
            return Response.json({ rows: [{ ...row('9', 'old@work.test'), mailbox: undefined, date_ms: Date.UTC(2020, 1, 1) }], has_more: false })
        }
        return Response.json({})
    })
    await render(<EncryptionSettings accountId={1} />)
    await vi.waitFor(async () => {
        await act(async () => {})
        expect(text('.cache-budget')).toContain('3 MiB used locally')
    })
    // Totals say nothing about single messages, so neither does the card.
    expect(text('.cache-budget')).not.toContain('No cached attachments.')
    expect(text('.cache-budget')).not.toContain('Reclaimable locally')
    await click('Open Cold Vault')
    await vi.waitFor(async () => {
        await act(async () => {})
        expect(document.querySelector('.cold-vault')).not.toBeNull()
    })
    // The draft is left out, and nothing pretends that a file can be written.
    expect(text('.cold-vault__stats dd')).toBe('1')
    expect(text('.cold-vault')).toContain('Archive creation is unavailable.')
})
