// @vitest-environment jsdom
import { act } from 'react'
import { beforeEach, expect, test, vi } from 'vitest'
import LocalAiPanel from '../components/LocalAiPanel.jsx'
import { MailSection } from '../pages/dashboard/MailSection.jsx'
import { apiFetch } from '../utils/api.js'
import { subscribeNavigate, subscribeNewEvent } from '../utils/crossLinks.js'
import { getLocalAiPreferences, saveLocalAiPreferences } from '../utils/localAiApi.js'
import { button, click, render } from './render.jsx'

vi.mock('react-i18next', async (original) => {
    const t = (key, vars) => key.replace(/{{(\w+)}}/g, (_, name) => vars?.[name] ?? '')
    return { ...await original(), useTranslation: () => ({ t, i18n: { language: 'en' } }) }
})
vi.mock('../utils/api.js', async (original) => ({ ...await original(), apiFetch: vi.fn(), apiReady: Promise.resolve(null) }))
vi.mock('../components/ComposeEditor.jsx', () => ({ default: () => null }))
vi.mock('../components/Avatar.jsx', () => ({ default: () => null }))

const text = 'Ada, send the report by Friday.'
const labels = () => [...document.querySelectorAll('.local-ai-panel button')].map((node) => node.textContent)

function ollama(data) {
    saveLocalAiPreferences({ enabled: true })
    saveLocalAiPreferences({ model: 'local:7b' })
    const fetch = vi.fn(async (url) => url.endsWith('/api/show')
        ? Response.json({ capabilities: ['completion'] })
        : Response.json({ done: true, response: JSON.stringify(data) }))
    vi.stubGlobal('fetch', fetch)
    return fetch
}

beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('default_mail_prompt_shown', '1')
    apiFetch.mockReset().mockImplementation(async () => Response.json([]))
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(1440)
})

const panel = (props) => render(
    <LocalAiPanel preferences={getLocalAiPreferences()} mail={{ id: '1' }}
        content={{ id: '1', plain_body: text }} onInsertReply={vi.fn()} {...props} />,
)

test('cited actions need Ollama with a model and replace the plain action items', async () => {
    ollama({})
    await panel()
    expect(document.querySelector('.lai-v2')).toBeNull()
    await click('Local AI')
    expect(labels().filter((label) => label === 'Action Items')).toHaveLength(1)
    expect(labels()).toContain('Cited summary')
    await act(async () => saveLocalAiPreferences({ provider: 'openai_compat' }))
    await act(async () => saveLocalAiPreferences({ model: 'other' }))
    await panel()
    expect(labels()).toContain('Action Items')
    expect(labels()).not.toContain('Cited summary')
})

test('tone polishing works on the drafted reply, never on the received message', async () => {
    const onInsertReply = vi.fn()
    const fetch = ollama({ text: 'Will do.' })
    apiFetch.mockImplementation(async () => Response.json({ task: 'draft_reply', result: 'I will do that.' }))
    await panel({ onInsertReply })
    await click('Local AI')
    expect(button('Polish tone').disabled).toBe(true)
    await click('Draft Reply')
    await click('Polish tone')
    expect(JSON.parse(JSON.parse(fetch.mock.lastCall[1].body).prompt)).toEqual(['I will do that.'])
    expect(onInsertReply).not.toHaveBeenCalled()
    await click('Apply rewrite')
    expect(onInsertReply).toHaveBeenCalledExactlyOnceWith('Will do.')
})

const mail = {
    id: '1', uid_validity: 7, mailbox: 'INBOX', address: 'ada@work.test', name: 'Ada', subject: 'Report',
    date: new Date().toISOString(), seen: true, flagged: false, size: 1000,
}
const openReader = () => render(<MailSection accountId={4} accountForm={{}} accountEmail="me@example.test" tabs={[]}
    activeSnoozes={[]} folders={['INBOX']} mailboxRoles={{}} labels={[]} selectedFolder="INBOX" mails={[mail]}
    currentPage={1} setCurrentPage={vi.fn()} perPage={50} getShortTime={() => ''} backendReachable
    openMail={vi.fn()} selectedMail={mail} mailContent={{ id: '1', from_address: 'ada@work.test', plain_body: text }} />)

test('an approved task is saved to the open account with its quote', { timeout: 20000 }, async () => {
    ollama({ items: [{ title: 'Send report', due_hint: 'Friday', quote_snippet: 'send the report' }] })
    await openReader()
    await click('Local AI')
    await click('Action Items')
    const posts = () => apiFetch.mock.calls.filter(([url, options]) => url === '/api/tasks/4' && options?.method === 'POST')
    expect(posts()).toHaveLength(0)
    await click('Add to Todo')
    expect(posts()).toHaveLength(1)
    const card = JSON.parse(posts()[0][1].body)
    expect(card).toMatchObject({ title: 'Send report', due: '' })
    expect(card.notes).toContain('Due date: Friday\nsend the report')
    expect(button('Task added').disabled).toBe(true)
})

test('a meeting opens in the event editor and is not reported as added', { timeout: 20000 }, async () => {
    const events = []
    const sections = []
    const stop = [subscribeNewEvent((event) => events.push(event)), subscribeNavigate((section) => sections.push(section))]
    ollama({ proposals: [{ title: 'Review', date_hint: 'Friday 10:00', duration_minutes: 30, participants: ['Ada'] }] })
    await openReader()
    await click('Local AI')
    await click('Find meeting times')
    expect(events).toHaveLength(0)
    await click('Add to Calendar')
    stop.forEach((off) => off())
    expect(sections).toEqual(['calendar'])
    expect(events).toHaveLength(1)
    expect(events[0].title).toBe('Review')
    expect(events[0].description).toContain('Friday 10:00')
    expect(events[0]).not.toHaveProperty('calendarId')
    expect(button('Add to Calendar').disabled).toBe(false)
})
