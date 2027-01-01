// @vitest-environment jsdom
import { act, useEffect, useState } from 'react'
import { afterAll, beforeEach, expect, test, vi } from 'vitest'
import ComposeView from '../components/ComposeView.jsx'
import { useMailReadingSettings } from '../components/MailReadingControls.jsx'
import { MailSection } from '../pages/dashboard/MailSection.jsx'
import { ReadingHtmlMail } from '../pages/dashboard/ReadingHtmlMail.jsx'
import { DEFAULT_READER_TYPOGRAPHY } from '../components/ReaderTypographyPopover.jsx'
import { apiFetch } from '../utils/api.js'
import { normalizeComposeDraft } from '../utils/compose.js'
import { changeValue, click, render } from './render.jsx'

vi.mock('react-i18next', async (original) => {
    const t = (key, vars) => key.replace(/{{(\w+)}}/g, (_, name) => vars?.[name] ?? '')
    return { ...await original(), useTranslation: () => ({ t, i18n: { language: 'en' } }) }
})
vi.mock('../utils/api.js', async (original) => ({ ...await original(), apiFetch: vi.fn() }))
vi.mock('../components/ComposeEditor.jsx', () => ({ default: () => null }))
vi.mock('../components/Avatar.jsx', () => ({ default: () => null }))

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

let current
function Composer({ initial, onSend }) {
    const [draft, setDraft] = useState(() => normalizeComposeDraft(initial))
    useEffect(() => { current = draft }, [draft])
    return <ComposeView accountId={7} accountEmail="me@work.test" draft={draft} onSend={onSend} onDraftChange={setDraft} />
}
const field = (label) => [...document.querySelectorAll('dialog label')]
    .find((node) => node.textContent === label).querySelector('input')
const fill = (label, value) => act(async () => changeValue(field(label), value))

test('a variable template fills the active draft and keeps what was already written', async () => {
    const onSend = vi.fn()
    await render(<Composer initial={{ to: 'ada@work.test', plainBody: 'Before' }} onSend={onSend} />)
    await click('Variable templates')
    await fill('Topic', '<b>R&D</b>')
    await fill('Recipient first name', 'Ada')
    await fill('Sender name', 'Jo')
    // The composer's send shortcut must not fire from inside the form.
    await act(async () => field('Topic').dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true,
    })))
    expect(onSend).not.toHaveBeenCalled()
    await click('Insert into draft')
    expect(document.querySelector('dialog')).toBeNull()
    expect(current.subject).toBe('Following up on <b>R&D</b>')
    expect(current.plainBody).toMatch(/^Before\n\nHi Ada,/)
    expect(current.htmlBody).toContain('Before')
    expect(current.htmlBody).toContain('&lt;b&gt;R&amp;D&lt;/b&gt;')
    expect(current.htmlBody).not.toContain('<b>R')
})

test('saved templates are offered only when they have fields, and an existing subject stays', async () => {
    localStorage.setItem('compose_templates_7', JSON.stringify([
        { name: 'Plain', subject: '', plainBody: 'No fields' },
        { name: 'Status', subject: 'S', plainBody: 'stale', htmlBody: '<p>Status of {{project}}</p>' },
    ]))
    await render(<Composer initial={{ to: 'ada@work.test', subject: 'Re: Plan' }} />)
    await click('Variable templates')
    const names = [...document.querySelectorAll('dialog option')].map((option) => option.text)
    expect(names).toHaveLength(7)
    expect(names[0]).toBe('Status')
    await fill('Project', 'guvercin')
    await click('Insert into draft')
    expect(current.subject).toBe('Re: Plan')
    expect(current.plainBody).toContain('Status of guvercin')
})

const mail = {
    id: '1', uid_validity: 7, mailbox: 'INBOX', address: 'ada@work.test', name: 'Ada', subject: 'Hello',
    date: new Date().toISOString(), seen: true, flagged: false, size: 1000,
}
const choose = (value) => act(async () => document.querySelector(`.reader-type__panel input[value="${value}"]`).click())

test('reading options in the reader header restyle the message and are remembered', { timeout: 20000 }, async () => {
    const props = {
        accountId: 1, accountForm: {}, accountEmail: 'me@example.test', tabs: [], activeSnoozes: [],
        folders: ['INBOX'], mailboxRoles: {}, labels: [], selectedFolder: 'INBOX', mails: [mail],
        currentPage: 1, setCurrentPage: vi.fn(), perPage: 50, getShortTime: () => '', backendReachable: true,
        openMail: vi.fn(), selectedMail: mail, mailContent: { id: '1', from_address: 'ada@work.test', plain_body: 'Hi' },
    }
    await render(<MailSection {...props} />)
    const style = () => document.querySelector('.db-mail-content').style
    await act(async () => document.querySelector('.db-reader-header .reader-type__trigger').click())
    await choose('large')
    await choose('relaxed')
    await choose('wide')
    expect(style().getPropertyValue('--mail-reading-font-size')).toBe('18px')
    expect(style().getPropertyValue('--mail-reading-line-height')).toBe('1.85')
    expect(style().getPropertyValue('--mail-reading-width')).toBe('80ch')
    await render(<MailSection key="again" {...props} />)
    expect(style().getPropertyValue('--mail-reading-width')).toBe('80ch')
    await act(async () => document.querySelector('.reader-type__trigger').click())
    await click('Reset')
    expect(style().getPropertyValue('--mail-reading-font-size')).toBe('15px')
    expect(style().getPropertyValue('--mail-reading-width')).toBe('68ch')
})

test('a size without a preset survives other changes and damaged settings fall back', async () => {
    localStorage.setItem('mail_reading_font_size', '24')
    localStorage.setItem('mail_reading_typography', '{"lineSpacing":"huge"')
    let settings
    function Probe() {
        const value = useMailReadingSettings()
        useEffect(() => { settings = value })
        return null
    }
    await render(<Probe />)
    expect(settings.typography).toEqual({ ...DEFAULT_READER_TYPOGRAPHY, fontSize: 'custom' })
    await act(async () => settings.changeTypography({ ...settings.typography, darkModeRescue: true }))
    expect(settings.fontSize).toBe(24)
    expect(settings.typography.darkModeRescue).toBe(true)
})

const clickLabelled = (label) => act(async () => document.querySelector(`[aria-label="${label}"]`).click())

test('the contrast rescue only touches dark mail with its own dark styles and reverts exactly', async () => {
    const dark = '<style>@media (prefers-color-scheme: dark) { .x { color: #fff } }</style>'
    const body = '<p id="p" style="color: #111">Hi</p><div id="d" style="background-color: #fff">Panel</div>'
    const show = async (html, props) => {
        await render(<ReadingHtmlMail key={html} title="m" html={html} accountId={1} suppressPgpBanner {...props} />)
        return document.querySelector('iframe')
    }
    const load = async (frame, html) => {
        // jsdom does not load srcdoc, so hand the component the parsed document.
        const doc = new DOMParser().parseFromString(html, 'text/html')
        Object.defineProperty(doc, 'URL', { value: 'about:srcdoc' })
        Object.defineProperty(frame, 'contentDocument', { configurable: true, value: doc })
        await act(async () => frame.dispatchEvent(new Event('load')))
        return doc
    }
    const on = { ...DEFAULT_READER_TYPOGRAPHY, darkModeRescue: true }
    const html = dark + body
    const doc = await load(await show(html, { dark: true }), html)
    const styles = () => ['p', 'd'].map((id) => doc.getElementById(id).getAttribute('style'))
    const original = ['color: #111', 'background-color: #fff']
    expect(styles()).toEqual(original)
    await show(html, { dark: true, typography: on })
    expect(doc.getElementById('p').style.getPropertyPriority('color')).toBe('important')
    expect(doc.getElementById('d').style.getPropertyPriority('background-color')).toBe('important')
    await clickLabelled('View in light mode')
    expect(styles()).toEqual(original)
    await clickLabelled('Adapt to dark mode')
    expect(styles()).not.toEqual(original)
    await show(html, { dark: true, typography: { ...on, darkModeRescue: false, lineSpacing: 'relaxed' } })
    expect(styles()).toEqual(original)
    expect([...doc.querySelectorAll('style')].some((node) => node.textContent.includes(':where(body) { line-height: 1.85; }'))).toBe(true)

    const plain = await load(await show(body, { dark: true, typography: on }), body)
    expect(plain.getElementById('p').getAttribute('style')).toBe('color: #111')
})
