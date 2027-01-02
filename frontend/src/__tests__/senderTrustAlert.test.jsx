// @vitest-environment jsdom
import { act } from 'react'
import { expect, test, vi } from 'vitest'
import SenderTrustAlert from '../components/SenderTrustAlert.jsx'
import { analyzeSenderTrust } from '../utils/senderTrust.js'
import { render } from './render.jsx'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: key => key }) }))

const alert = () => document.querySelector('[role="alert"]')
const show = input => render(<SenderTrustAlert analysis={analyzeSenderTrust(input)} />)
const mismatch = { fromEmail: 'a@company.com', replyTo: 'billing@other.org' }

test('missing and clean analyses render nothing, even after a warning', async () => {
    await render(<SenderTrustAlert />)
    expect(document.body.textContent).toBe('')
    await show(mismatch)
    expect(alert()).not.toBeNull()
    await show({ fromEmail: 'a@company.com' })
    expect(alert()).toBeNull()
    expect(document.body.textContent).toBe('')
    await render(<SenderTrustAlert analysis={{ riskLevel: 'none', signals: [{ code: 'mixed_script' }] }} />)
    expect(document.body.textContent).toBe('')
})

test('caution and high risk have distinct accessible titles and visible marks', async () => {
    await show(mismatch)
    const title = () => document.getElementById(alert().getAttribute('aria-labelledby'))
    const mark = () => title().querySelector('[aria-hidden="true"]').textContent
    expect(alert().dataset.risk).toBe('caution')
    expect(title().textContent).toContain('Check the sender address.')
    const caution = mark()
    await show({ ...mismatch, fromName: 'ceo@bank.com' })
    expect(alert().dataset.risk).toBe('high')
    expect(title().textContent).toContain('Possible sender impersonation')
    expect(mark()).not.toBe(caution)
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(1)
})

test('each signal has a visible explanation, with the actual reply destination visible when closed', async () => {
    const analysis = analyzeSenderTrust({
        fromName: 'ceo@apple.com',
        fromEmail: 'x@xn--pple-43d.com',
        replyTo: 'payments@other.org',
        returnPath: '<bounce@arnazon.com>',
        knownDomains: ['apple.com', 'amazon.com'],
    })
    await render(<div dir="rtl"><SenderTrustAlert analysis={analysis} /></div>)
    const rows = [...alert().querySelectorAll('li details')]
    expect(rows).toHaveLength(analysis.signals.length)
    const explanations = rows.map(row => row.querySelector('summary').textContent)
    expect(explanations).toEqual([
        expect.stringContaining('display name'),
        expect.stringContaining('Replies go to a different domain'),
        expect.stringContaining('Punycode'),
        expect.stringContaining('different writing systems'),
        expect.stringContaining('similar to one in your contacts'),
        expect.stringContaining('similar to one in your contacts'),
    ])
    expect(rows.every(row => !row.open)).toBe(true)
    expect(rows[1].querySelector('summary code').textContent).toBe('payments@other.org')
    for (const [index, row] of rows.entries()) {
        const evidence = [...row.querySelectorAll('dd code[dir="ltr"]')].map(node => node.textContent)
        expect(evidence).toEqual(Object.values(analysis.signals[index].detail))
    }
    expect(alert().querySelector('code:not([dir="ltr"])')).toBeNull()
    expect(rows[2].textContent).toContain('аpple.com')
    expect(rows[2].textContent).toContain('xn--pple-43d.com')
    expect(rows[5].textContent).toContain('Return-Path')
    expect(rows[5].querySelector('code strong').textContent).toBe('rn')
    expect(rows[5].querySelector('summary code').textContent).toBe('arnazon.com')
})

test('native disclosure opens, Escape closes and returns focus, closed Escape is left to the reader', async () => {
    await show(mismatch)
    const details = alert().querySelector('details')
    const summary = details.querySelector('summary')
    const escape = () => {
        const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        summary.dispatchEvent(event)
        return event.defaultPrevented
    }
    await act(async () => summary.click())
    expect(details.open).toBe(true)
    expect(details.querySelector('dl').textContent).toContain('a@company.com')
    expect(escape()).toBe(true)
    expect(details.open).toBe(false)
    expect(document.activeElement).toBe(summary)
    expect(escape()).toBe(false)
    expect(alert()).not.toBeNull()
})

test('changing the evidence resets open state and removes old sender data', async () => {
    await show(mismatch)
    await act(async () => alert().querySelector('summary').click())
    await show({ ...mismatch, replyTo: 'returns@third.org' })
    expect(alert().querySelector('details').open).toBe(false)
    expect(alert().textContent).not.toContain(mismatch.replyTo)
    expect(alert().textContent).toContain('returns@third.org')
})

test('hostile header text is inert, with no links, images or network requests', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const value = '<img src=x onerror=alert(1)>@evil.org'
    await render(<SenderTrustAlert analysis={{ riskLevel: 'high', signals: [{
        code: 'display_name_spoof', severity: 'high', detail: { displayName: value, from: 'a@b.org' },
    }] }} />)
    expect(alert().querySelector('dd code').textContent).toBe(value)
    expect(alert().querySelector('img, a, script')).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
})
