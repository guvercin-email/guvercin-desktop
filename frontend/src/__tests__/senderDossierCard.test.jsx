// @vitest-environment jsdom
import { act } from 'react'
import { expect, test, vi } from 'vitest'
import SenderDossierCard from '../components/SenderDossierCard.jsx'
import { button, click, render } from './render.jsx'

vi.mock('react-i18next', () => ({
    useTranslation: () => ({ t: key => key, i18n: { language: 'en-GB' } }),
}))

const address = 'ada@example.org'
const filter = 'Find emails from this sender'
const mails = [
    { address, id: '9', mailbox: 'INBOX', uid_validity: 4, date: '2026-05-07T12:00:00Z', subject: 'Today', seen: false },
    { address, id: '9', mailbox: 'Work', uid_validity: 5, date: '2025-04-23T12:00:00Z', subject: 'Plan', seen: true, has_attachments: true },
    { address: 'elsewhere@example.org', id: '3', subject: 'Unrelated', seen: false },
]
const card = props => (
    <SenderDossierCard senderEmail="  Ada@EXAMPLE.org " senderName="Ada" mails={mails} {...props} />
)
const stats = () => Object.fromEntries([...document.querySelectorAll('dt')].map(term => (
    [term.textContent, term.nextElementSibling.textContent]
)))

test('labels the region with the sender and renders localized stats, dates and privacy notice', async () => {
    await render(card())
    const region = document.querySelector('section')
    const heading = document.getElementById(region.getAttribute('aria-labelledby'))
    expect(heading.textContent).toContain('Ada')
    expect(heading.textContent).toContain(address)
    expect(region.textContent).toContain('Custom domain')
    const first = new Date(mails[1].date)
    expect(stats()).toEqual({
        Messages: '2', Unread: '1', Attachments: '1',
        'First contact': first.toLocaleDateString('en-GB', { dateStyle: 'medium' }),
    })
    expect(region.querySelector('dd time').dateTime).toBe(first.toISOString())
    expect(region.querySelector('h4').textContent).toBe('Recent messages')
    expect(region.querySelector('footer').textContent).toBe('Calculated locally from cached mail.')
    expect(region.textContent).not.toContain('Unrelated')
})

test('native buttons focus and open the chosen mailbox identity or filter by the normalized address', async () => {
    const onOpenMail = vi.fn()
    const onFilterBySender = vi.fn()
    await render(card({ onOpenMail, onFilterBySender }))
    const rows = [...document.querySelectorAll('li button')]
    expect(rows.map(row => row.querySelector('bdi').textContent)).toEqual(['Today', 'Plan'])
    for (const control of [...rows, button(filter)]) {
        expect(control.type).toBe('button')
        expect(control.tabIndex).toBe(0)
        control.focus()
        expect(document.activeElement).toBe(control)
    }
    await act(async () => rows[1].click())
    expect(onOpenMail).toHaveBeenCalledTimes(1)
    expect(onOpenMail).toHaveBeenCalledWith(expect.objectContaining({
        id: '9', mailbox: 'Work', uid_validity: 5, subject: 'Plan',
    }))
    expect(onFilterBySender).not.toHaveBeenCalled()
    await click(filter)
    expect(onFilterBySender).toHaveBeenCalledWith(address)
})

test('changing sender clears stale messages and stats, with no duplicate address or invalid date', async () => {
    await render(card())
    await render(card({ senderEmail: 'new@gmail.com', senderName: 'New@Gmail.com' }))
    expect(document.querySelector('h3').textContent).toBe('new@gmail.com')
    expect(document.body.textContent).toContain('Free webmail')
    expect(document.body.textContent).toContain('No cached messages in this view.')
    expect(document.querySelector('ul')).toBeNull()
    expect(stats()).toEqual({ Messages: '0', Unread: '0', Attachments: '0', 'First contact': 'Unknown' })
    expect(document.querySelector('time')).toBeNull()
    expect(button(filter).disabled).toBe(true)
    await render(card({ senderEmail: '' }))
    expect(document.querySelector('section')).toBeNull()
})

test('undated mail stays usable with an empty subject and a bulk hint', async () => {
    const onOpenMail = vi.fn()
    await render(card({ senderName: undefined, onOpenMail, mails: [
        { address, id: '5', date: 'not a date', subject: '  ', headers: { Precedence: 'bulk' } },
    ] }))
    expect(document.querySelector('h3').textContent).toBe(address)
    expect(document.body.textContent).toContain('Likely newsletter')
    expect(stats()['First contact']).toBe('Unknown')
    expect(document.querySelector('time')).toBeNull()
    await click('(No Subject)')
    expect(onOpenMail).toHaveBeenCalledWith(expect.objectContaining({ id: '5' }))
})

test('isolates mixed-direction text and renders untrusted subjects without loading resources', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const subject = '<img src="https://example.org/pixel"> مرحبا'
    await render(<div dir="rtl">{card({ senderName: 'آدا', mails: [{ address, id: '1', subject }] })}</div>)
    expect(document.querySelector('h3 bdi').textContent).toBe('آدا')
    expect(document.querySelector('bdi[dir="ltr"]').textContent).toBe(address)
    expect(document.querySelector('li bdi').textContent).toBe(subject)
    expect(document.querySelector('li button').disabled).toBe(true)
    expect(document.querySelector('img, iframe, a, script')).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
})
