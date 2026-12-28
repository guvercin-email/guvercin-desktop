// @vitest-environment jsdom
import { act } from 'react'
import { expect, test, vi } from 'vitest'
import MailAuthBanner from '../components/MailAuthBanner.jsx'
import { render } from './render.jsx'

vi.mock('react-i18next', () => {
    const t = (key, vars) => key.replace(/\{\{(\w+)\}\}/g, (_, name) => `${vars?.[name] ?? ''}`)
    return { useTranslation: () => ({ t, i18n: { language: 'en' } }) }
})

const card = () => document.querySelector('.mail-auth-evidence')
const toggle = () => document.querySelector('.mail-auth-evidence__toggle')
const panel = () => document.getElementById(toggle().getAttribute('aria-controls'))
const press = (node, key) => act(async () => {
    node.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
})

test('details_never_hide_spoof_warning', async () => {
    await render(<MailAuthBanner showEvidence authStatus={{
        spf: 'pass', dkim: 'pass', dmarc: 'pass',
        signals: [{ kind: 'display_name_spoof' }],
    }} />)
    const alert = document.querySelector('[role="alert"]')
    expect(alert.textContent).toContain('The sender display name may be impersonating another sender.')
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    expect(panel().hidden).toBe(true)
    // The card itself is information, not a second alert.
    expect(card().closest('[role="alert"]')).toBeNull()
    expect(card().getAttribute('role')).toBeNull()
    expect(card().dataset.state).toBe('warning')
    await act(async () => toggle().click())
    expect(document.querySelector('[role="alert"]')).toBe(alert)
})

test('clean and missing results can be inspected, and the source is never vouched for', async () => {
    await render(<MailAuthBanner showEvidence authStatus={{
        spf: 'pass', dkim: 'pass', dmarc: 'pass',
        evidence: { authserv_id: 'mx.example.net', source: 'unverified_header', checks: [{ method: 'arc', result: 'pass' }] },
    }} />)
    expect(document.querySelector('[role="alert"]')).toBeNull()
    expect(card().dataset.state).toBe('passed')
    expect(card().textContent).toContain('Source not verified')
    expect(card().textContent).not.toMatch(/verified sender|trusted sender/i)
    await act(async () => toggle().click())
    const rows = [...panel().querySelectorAll('.mail-auth-evidence__row')].map((row) => row.dataset.result)
    expect(rows).toEqual(['pass', 'pass', 'pass', 'pass'])
    expect(panel().textContent).toContain('mx.example.net')

    await render(<MailAuthBanner showEvidence authStatus={undefined} />)
    expect(card().dataset.state).toBe('not_checked')
    expect(card().textContent).toContain('This copy has no sender check results')
})

test('loading, not checked, passing and warning read differently', async () => {
    const states = []
    for (const props of [
        { loading: true },
        { authStatus: {} },
        { authStatus: { spf: 'pass', dkim: 'pass', dmarc: 'pass' } },
        { authStatus: { spf: 'pass', dkim: 'none' } },
        { authStatus: { spf: 'fail' } },
    ]) {
        await render(<MailAuthBanner showEvidence {...props} />)
        states.push([card().dataset.state, card().querySelector('.mail-auth-evidence__state').textContent])
    }
    expect(states.map(([state]) => state)).toEqual(['loading', 'not_checked', 'passed', 'incomplete', 'warning'])
    expect(new Set(states.map(([, text]) => text)).size).toBe(5)
    await render(<MailAuthBanner showEvidence loading />)
    expect(toggle().disabled).toBe(true)
    expect(card().getAttribute('aria-busy')).toBe('true')
})

test('the details button opens them and Escape closes them without reaching the reader', async () => {
    const outer = vi.fn()
    window.addEventListener('keydown', outer)
    await render(<MailAuthBanner showEvidence authStatus={{ spf: 'softfail' }} />)
    toggle().focus()
    await act(async () => toggle().click())
    expect(panel().hidden).toBe(false)
    await press(panel(), 'Escape')
    expect(panel().hidden).toBe(true)
    expect(document.activeElement).toBe(toggle())
    expect(outer.mock.calls.at(-1)[0].defaultPrevented).toBe(true)
    // Closed: Escape is left for the reader.
    await press(toggle(), 'Escape')
    expect(outer.mock.calls.at(-1)[0].defaultPrevented).toBe(false)
    window.removeEventListener('keydown', outer)
})

test('without showEvidence the v0.9.0 banner is unchanged', async () => {
    await render(<MailAuthBanner authStatus={{ spf: 'pass', dkim: 'pass', dmarc: 'pass' }} />)
    expect(document.body.textContent).toBe('')
    await render(<MailAuthBanner authStatus={undefined} />)
    expect(card()).toBeNull()
})
