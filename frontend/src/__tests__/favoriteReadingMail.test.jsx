// @vitest-environment jsdom
import { act, useState } from 'react'
import { beforeEach, expect, test, vi } from 'vitest'
import { MailSection } from '../pages/dashboard/MailSection.jsx'
import { apiFetch } from '../utils/api.js'
import { readMailboxDisplay } from '../utils/favoriteFolders.js'
import { click, render } from './render.jsx'

vi.mock('react-i18next', async (original) => {
    const t = (key, vars) => key.replace(/{{(\w+)}}/g, (_, name) => vars?.[name] ?? '')
    return { ...await original(), useTranslation: () => ({ t, i18n: { language: 'en' } }) }
})
vi.mock('../utils/api.js', async (original) => ({ ...await original(), apiFetch: vi.fn(async () => Response.json([])) }))
vi.mock('../components/Avatar.jsx', () => ({ default: () => null }))

beforeEach(() => {
    localStorage.setItem('default_mail_prompt_shown', '1')
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(1440)
})

const mail = { id: '42', uid_validity: 7, subject: 'Newsletter', name: 'Lin', seen: false }
const props = {
    accountId: 1, accountForm: {}, accountEmail: 'a@example.test', tabs: [], activeSnoozes: [],
    folders: ['INBOX', 'A', 'A/B', 'AB'], labels: [], selectedFolder: 'INBOX',
    mails: [mail], currentPage: 1, setCurrentPage: vi.fn(), perPage: 50, getShortTime: () => '',
    mailboxCountDisplayMode: 'both', mailboxCounts: { INBOX: { unread: 8, total: 30 } },
    folderActions: { isProtected: (path) => path === 'INBOX', canEmpty: () => false, blocked: true },
}
const menu = (path) => act(async () => {
    const row = document.querySelector(`.db-folder-item-main[title="${path}"]`)
    row.parentElement.querySelector('.db-folder-menu-btn').click()
})
const favorites = () => document.querySelector('[aria-label="Favorites"]')
const press = (node, key) => act(async () => {
    node.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
})

test('protected inbox can be pinned offline, selected by keyboard and unpinned without duplicating it', { timeout: 20000 }, async () => {
    const onSelectFolder = vi.fn()
    await render(<MailSection {...props} onSelectFolder={onSelectFolder} />)
    expect(favorites()).toBeNull()
    await menu('Inbox')
    expect(document.activeElement.textContent.trim()).toBe('Pin to Favorites')
    expect(document.querySelectorAll('.db-folder-menu button')).toHaveLength(1)
    await click('Pin to Favorites')
    expect(document.activeElement.dataset.folderPath).toBe('INBOX')
    expect(favorites().querySelector('.db-folder-count').textContent).toBe('8')
    expect(document.querySelectorAll('.db-folder-item-main[title="Inbox"]')).toHaveLength(1)
    await press(favorites().querySelector('[role=button]'), 'Enter')
    expect(onSelectFolder).toHaveBeenCalledWith('INBOX')
    await menu('Inbox')
    await click('Unpin from Favorites')
    expect(favorites()).toBeNull()
})

test('a hidden parent hides a pinned descendant and account switches isolate the sidebar', { timeout: 20000 }, async () => {
    localStorage.setItem('mailbox_display_1', JSON.stringify({ favorites: ['A/B', 'AB', 'Absent'], hidden: ['A'] }))
    await render(<MailSection {...props} />)
    expect(favorites().querySelectorAll('.db-folder-node')).toHaveLength(1)
    expect(favorites().textContent).toContain('AB')
    await render(<MailSection {...props} accountId={2} />)
    expect(favorites()).toBeNull()
    expect(readMailboxDisplay(1).favorites).toContain('Absent')
})

test('successful rename and deletion follow the subtree and cancelled changes leave it intact', { timeout: 20000 }, async () => {
    const entry = { mailbox: 'A/B', uid: '42', uid_validity: 7 }
    localStorage.setItem('mailbox_display_1', JSON.stringify({ favorites: ['A/B', 'AB'], readingQueue: [entry] }))
    const remove = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    function Rename() {
        const [folders, setFolders] = useState(props.folders)
        return <MailSection {...props} folders={folders} folderActions={{ ...props.folderActions, blocked: false,
            rename: async () => { setFolders(['INBOX', 'New', 'New/B', 'AB']); return true }, remove,
        }} />
    }
    await render(<Rename />)
    await menu('A')
    await click('Rename')
    expect(readMailboxDisplay(1)).toMatchObject({
        favorites: ['New/B', 'AB'], readingQueue: [{ ...entry, mailbox: 'New/B' }],
    })
    await menu('New')
    await click('Delete')
    expect(readMailboxDisplay(1).favorites).toContain('New/B')
    await menu('New')
    await click('Delete')
    expect(readMailboxDisplay(1)).toMatchObject({ favorites: ['AB'], readingQueue: [] })
})

test('reader and context menu share a local toggle without marking read or modifying the message', { timeout: 20000 }, async () => {
    const action = vi.fn()
    await render(<MailSection {...props} selectedMail={mail} setMailsSeenState={action} queueAction={action} />)
    const toggle = document.querySelector('.db-read-later')
    apiFetch.mockClear()
    await act(async () => toggle.click())
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(readMailboxDisplay(1).readingQueue).toEqual([{ mailbox: 'INBOX', uid: '42', uid_validity: 7 }])
    expect(document.querySelector('.db-folder-item--reading .db-folder-count').textContent).toBe('1')
    await act(async () => document.querySelector('.db-mail-item').dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
    await click('Remove from reading list')
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(action).not.toHaveBeenCalled()
    expect(apiFetch).not.toHaveBeenCalled()
    expect(mail.seen).toBe(false)
})
