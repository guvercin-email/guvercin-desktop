// @vitest-environment jsdom
import { act, useState } from 'react'
import { beforeEach, expect, test, vi } from 'vitest'
import ComposeView from '../components/ComposeView.jsx'
import ComposeInline from '../components/ComposeInline.jsx'
import { normalizeComposeDraft } from '../utils/compose.js'
import { suggestRecipientDomain } from '../utils/preSendChecks.js'
import { confirmDialog } from '../utils/dialog.js'
import { button, changeValue, click, render } from './render.jsx'

vi.mock('react-i18next', () => {
    const t = (key, values) => key.replace(/{{(\w+)}}/g, (_, name) => values[name])
    return { useTranslation: () => ({ t, i18n: { language: 'en' } }) }
})
vi.mock('../components/ComposeEditor.jsx', () => ({ default: () => null }))
vi.mock('../utils/contactsApi.js', () => ({ fetchContacts: async () => [] }))
vi.mock('../utils/identitiesApi.js', () => ({ listIdentities: async () => [], listSnippets: async () => [] }))
vi.mock('../utils/dialog.js', () => ({ confirmDialog: vi.fn() }))
vi.mock('../utils/notify.js', () => ({ notifyWarning: vi.fn() }))

const find = (selector) => document.querySelector(selector)
const send = vi.fn()
const change = vi.fn()
const bypass = vi.fn()
const key = (target, key, init) => act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }))
})
const input = (selector, value) => act(async () => changeValue(find(selector), value))

function Composer({ initial }) {
    const [draft, setDraft] = useState(() => normalizeComposeDraft({ subject: 'Subject', plainBody: 'Body', ...initial }))
    return <>
        <div className="db-mail-ribbon">
            <button className="db-submenu-main-btn" aria-label="Send" onClick={bypass}>Ribbon send</button>
        </div>
        <ComposeView accountId={7} accountEmail="me@firma.test" draft={draft} onSend={send}
            onDraftChange={(patch) => {
                const next = patch(draft)
                change(next)
                setDraft(next)
            }} />
    </>
}

beforeEach(() => {
    vi.clearAllMocks()
    send.mockResolvedValue(true)
    confirmDialog.mockResolvedValue(false)
})

const mixed = { to: 'ada@firma.test', cc: 'bert@other.test', bcc: 'hidden@secret.test' }

test.each(['Send', 'Ctrl+Enter', 'Ribbon send'])('%s warns on normalized To and CC and respects cancellation', async (action) => {
    await render(<Composer initial={mixed} />)
    const activate = () => action === 'Ctrl+Enter' ? key(find('.cv-input'), 'Enter', { ctrlKey: true }) : click(action)
    expect(find('.cv-external').textContent).toBe('Recipients on other domains · bert@other.test')
    await activate()
    expect(send).not.toHaveBeenCalled()
    expect(confirmDialog).toHaveBeenCalledWith('These addresses use a different domain: bert@other.test. Send anyway?')
    confirmDialog.mockResolvedValue(true)
    await activate()
    expect(bypass).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0].bccRecipients).toEqual([mixed.bcc])
    await input('input[aria-label="From"]', 'me@other.test')
    expect(find('.cv-external bdi').textContent).toBe(mixed.to)
})

test.each([
    { to: mixed.cc, bcc: mixed.bcc },
    { to: mixed.cc, cc: mixed.cc.toUpperCase() },
    { to: mixed.to, cc: 'bert@firma.test' },
    { ...mixed, bulkReplyTargets: [{ uid: 1, mailbox: 'INBOX' }] },
])('avoids false external warnings for %o', async (initial) => {
    await render(<Composer initial={initial} />)
    expect(find('.cv-external')).toBeNull()
    await act(async () => find('.cv-send-btn').click())
    expect(confirmDialog).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledOnce()
})

test('history preserves older contacts and never persists a Bcc-only recipient', async () => {
    const storageKey = 'recent_recipients_7'
    const old = { name: 'Existing', email: 'existing@firma.test' }
    localStorage.setItem(storageKey, JSON.stringify([old]))
    await render(<Composer initial={{ ...mixed, cc: 'bert@firma.test' }} />)
    await click('Send')
    expect(send.mock.calls[0][0].bcc).toBe(mixed.bcc)
    expect(JSON.parse(localStorage.getItem(storageKey))).toEqual([
        { name: '', email: mixed.to }, { name: '', email: 'bert@firma.test' }, old,
    ])
    await render(<Composer key="reopen" initial={{ bcc: mixed.bcc }} />)
    await input('.cv-recipient-input', 'hidden')
    expect(find('.cv-recipient-suggestion')).toBeNull()
    const write = vi.spyOn(Storage.prototype, 'setItem')
    await click('Send')
    await render(<Composer key="failed" initial={{ to: 'other@firma.test' }} />)
    send.mockResolvedValue(false)
    await click('Send')
    expect(write).not.toHaveBeenCalled()
})

test('corrects only after explicit choice and keeps Bcc suggestions in the Bcc field', async () => {
    await render(<Composer initial={{}} />)
    await input('.cv-recipient-input', 'Ada+T@Gmial.com,')
    expect(change.mock.lastCall[0].to).toBe('Ada+T@Gmial.com')
    await click('Use suggestion')
    expect(change.mock.lastCall[0]).toMatchObject({ to: 'Ada+T@gmail.com', toRecipients: ['Ada+T@gmail.com'] })
    await render(<Composer key="two" initial={{ to: mixed.to, bcc: 'x@gamil.com' }} />)
    expect(find('.cv-domain-suggestion')).toBeNull()
    await render(<Composer key="private" initial={{ bcc: 'x@gamil.com' }} />)
    expect(find('.cv-domain-suggestion').closest('.cv-field').querySelector('label').textContent).toBe('BCC')
    await click('Keep address')
    expect(find('.cv-domain-suggestion')).toBeNull()
    expect(suggestRecipientDomain('a@hotmial.com')).toBe('a@hotmail.com')
    for (const address of ['a@x.gmial.com', 'a@unknown.com', 'a@@gmial.com', 'a@gmıal.com']) {
        expect(suggestRecipientDomain(address)).toBeNull()
    }
})

test('previews the original instant across midnight and repeated local hours', async () => {
    for (const iso of ['2026-12-27T21:30Z', '2026-11-01T05:30Z', '2026-11-01T06:30Z']) {
        await render(<Composer key={iso} initial={{ scheduledSendAt: iso }} />)
        const options = { dateStyle: 'medium', timeStyle: 'short' }
        const time = new Date(iso)
        const local = new Intl.DateTimeFormat('en', options)
        const utc = new Intl.DateTimeFormat('en', { ...options, timeZone: 'UTC' })
        const label = `${local.resolvedOptions().timeZone} · ${local.format(time)} / UTC · ${utc.format(time)}`
        const toggle = find('.cv-send-later summary')
        expect(toggle.title).toBe(label)
        expect(toggle.getAttribute('aria-description')).toBe(label)
        await act(async () => toggle.click())
        expect(find('.cv-schedule-preview').textContent).toBe(label)
        expect(change).not.toHaveBeenCalled()
    }
    await click('Cancel scheduled send')
    expect(find('.cv-schedule-preview')).toBeNull()
    expect(find('.cv-send-later summary').hasAttribute('aria-description')).toBe(false)
})

test('includes inline bytes and reports exact overflow', async () => {
    const mb = 1024 * 1024
    for (const [size, label] of [[18 * mb, '1 MB remaining'], [19 * mb, '0 B remaining'], [19 * mb + 1, '1 B over limit']]) {
        const attachments = [{ size, name: 'photo' }, { size: mb, disposition: 'inline' }]
        await render(<Composer key={size} initial={{ to: mixed.to, attachments }} />)
        expect(find('.cv-attachments__quota').textContent).toContain(label)
    }
    await click('Send')
    expect(send).not.toHaveBeenCalled()
    await click('Remove')
    expect(find('.cv-attachments__quota').textContent).toContain('19 MB remaining')
})

test('quick replies prefill without sending or replacing drafts', async () => {
    const phrase = 'Thank you, I received it.'
    await render(<ComposeInline onSend={send} disabled />)
    expect(button(phrase).disabled).toBe(true)
    await render(<ComposeInline onSend={send} />)
    await click(phrase)
    expect(document.activeElement.value).toBe(phrase)
    expect(send).not.toHaveBeenCalled()
    await input('textarea', '   ')
    await key(find('textarea'), 'Escape')
    expect(document.body.textContent).not.toContain(phrase)
    await click('Reply')
    await input('textarea', 'Edited')
    await key(find('textarea'), 'Escape')
    await click('Continue reply')
    send.mockResolvedValue(false)
    await key(find('textarea'), 'Enter', { ctrlKey: true })
    expect(send).toHaveBeenCalledExactlyOnceWith({ mode: 'reply', text: 'Edited' })
    expect(find('textarea').value).toBe('Edited')
})
