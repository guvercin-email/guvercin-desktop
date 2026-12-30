// @vitest-environment jsdom
import { act } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, expect, test, vi } from 'vitest'
import { EventDetail } from '../components/CalendarSection.jsx'
import { ThemeProvider } from '../context/ThemeContext.jsx'
import SettingsPage from '../pages/SettingsPage.jsx'
import { MailSection } from '../pages/dashboard/MailSection.jsx'
import { apiFetch } from '../utils/api.js'
import { loadMeetingNote } from '../utils/meetingNotes.js'
import { button, changeValue, click, render } from './render.jsx'

vi.mock('react-i18next', async (original) => {
    const t = (key, vars) => key.replace(/{{(\w+)}}/g, (_, name) => vars?.[name] ?? '')
    return { ...await original(), useTranslation: () => ({ t, i18n: { language: 'en' } }) }
})
vi.mock('../utils/api.js', async (original) => ({ ...await original(), apiFetch: vi.fn(async () => Response.json([])) }))
vi.mock('../components/Avatar.jsx', () => ({ default: () => null }))

beforeEach(() => {
    localStorage.setItem('default_mail_prompt_shown', '1')
    apiFetch.mockReset().mockImplementation(async () => Response.json([]))
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(1440)
})

const press = (node, key) => act(async () => {
    node.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
})

test('sidebar opens the radar over the loaded list, saves a reminder and opens the message', { timeout: 20000 }, async () => {
    const receipt = { id: '42', uid_validity: 7, subject: 'Receipt', name: 'Shop', date: '2026-12-10', snippet: 'Total $20.00', seen: true }
    const openMail = vi.fn()
    const deleteMailsOptimistic = vi.fn()
    const props = {
        accountId: 1, accountForm: {}, accountEmail: 'a@example.test', tabs: [], activeSnoozes: [],
        folders: ['INBOX', 'Shopping'], labels: [], selectedFolder: 'Shopping', mails: [receipt],
        currentPage: 1, setCurrentPage: vi.fn(), perPage: 50, getShortTime: () => '',
        selectedMail: { ...receipt, mailbox: 'Shopping' }, openMail, deleteMailsOptimistic,
    }
    await render(<MailSection {...props} />)
    const entry = document.querySelector('.db-folder-item--receipts [role=button]')
    expect(entry.textContent).toContain('Receipts & renewals')
    expect(document.querySelector('.rr-modal')).toBeNull()
    await press(entry, 'Enter')
    const rows = document.querySelectorAll('.rr-list li')
    expect([...rows].map((row) => row.getAttribute('aria-label'))).toEqual(['Shop'])

    const escaped = vi.fn()
    window.addEventListener('keydown', escaped)
    await press(document.activeElement, 'e')
    await press(document.activeElement, '/')
    window.removeEventListener('keydown', escaped)
    expect(escaped).not.toHaveBeenCalled()

    apiFetch.mockImplementation(async (path) => Response.json(path === '/api/tasks/1' ? { id: 9 } : []))
    await act(async () => rows[0].querySelectorAll('.rr-actions button')[1].click())
    const [url, request] = apiFetch.mock.calls.find(([path]) => path === '/api/tasks/1')
    expect([url, request.method]).toEqual(['/api/tasks/1', 'POST'])
    expect(JSON.parse(request.body).title).toBe('Shop — Receipt')
    expect(rows[0].textContent).toContain('Task added')

    await click('Open message')
    expect(openMail).toHaveBeenCalledExactlyOnceWith({ ...receipt, mailbox: 'Shopping' })
    expect(document.querySelector('.rr-modal')).toBeNull()

    await press(entry, 'Enter')
    expect(document.querySelector('.rr-modal')).not.toBeNull()
    await render(<MailSection {...props} accountId={2} />)
    expect(document.querySelector('.rr-modal')).toBeNull()
})

test('event detail keeps private notes and links an action item to its task', async () => {
    const inst = {
        id: 5, calendarId: 3, instanceKey: '5@1800000000000', isRecurring: true, startMs: 1800000000000, endMs: 1800003600000,
        card: { uid: 'weekly', title: 'Budget', start: '2027-01-15T09:00', end: '2027-01-15T10:00' },
    }
    const t = (key) => key
    const onCreateTask = vi.fn(async () => ({ id: 11 }))
    await render(<EventDetail inst={inst} locale="en" t={t} />)
    expect(document.querySelector('.meeting-notes')).toBeNull()
    await render(<EventDetail inst={inst} locale="en" t={t} accountId={1} onCreateTask={onCreateTask} />)
    await act(async () => changeValue(document.querySelector('.meeting-notes textarea'), 'Costs'))
    await act(async () => changeValue(document.querySelector('.meeting-notes-add input'), 'Send report'))
    await click('Add')
    await click('Create task')
    expect(onCreateTask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: 'Send report', due: '2027-01-15' }))
    expect(button('Task linked').getAttribute('aria-disabled')).toBe('true')
    expect(loadMeetingNote(1, inst)).toMatchObject({ agenda: 'Costs', actionItems: [{ linkedTaskId: 11 }] })
})

test('settings apply a studio theme as a preview, and Save keeps it', async () => {
    HTMLDialogElement.prototype.showModal = function () { this.open = true }
    HTMLDialogElement.prototype.close = function () { this.open = false }
    vi.stubGlobal('fetch', vi.fn(async (url) => Response.json({
        name: String(url).includes('dark') ? 'dark' : 'light', vars: { '--c-bg': '#ffffff', '--font-sans': 'Inter' },
    })))
    try {
        await render(<MemoryRouter><ThemeProvider><SettingsPage onClose={() => {}} /></ThemeProvider></MemoryRouter>)
        await click('Appearance')
        await act(async () => [...document.querySelectorAll('.sp-tree__child')]
            .find((node) => node.textContent.trim() === 'Theme').click())
        await click('Open Theme Studio')
        await act(async () => changeValue(document.querySelector('dialog input[aria-label="Background HEX"]'), '#fafafa'))
        const apply = async () => {
            await act(async () => document.querySelector('.theme-studio__apply').click())
            await vi.waitFor(async () => {
                await act(async () => {})
                expect(!!document.querySelector('.theme-studio')).toBe(false)
            })
        }
        await apply()
        expect(document.documentElement.dataset.theme).toBe('my-theme')
        expect(document.documentElement.style.getPropertyValue('--c-bg')).toBe('#fafafa')
        expect(document.documentElement.style.getPropertyValue('--font-sans')).toBe('Inter')
        expect(document.body.textContent).toContain('Theme applied — click Save to keep it.')
        expect(localStorage.getItem('theme_name')).not.toBe('my-theme')
        await act(async () => document.querySelector('.sp-section .sp-save-btn').click())
        expect(localStorage.getItem('theme_name')).toBe('my-theme')

        // Editing the saved theme needs no second Save.
        await click('Open Theme Studio')
        await apply()
        expect(document.body.textContent).not.toContain('Theme applied')
    } finally {
        delete HTMLDialogElement.prototype.showModal
        delete HTMLDialogElement.prototype.close
        document.documentElement.removeAttribute('style')
        delete document.documentElement.dataset.theme
        delete document.documentElement.dataset.themeBase
    }
})
