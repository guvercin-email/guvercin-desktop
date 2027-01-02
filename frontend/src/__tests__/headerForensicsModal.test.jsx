// @vitest-environment jsdom
import { act } from 'react'
import { beforeEach, expect, test, vi } from 'vitest'
import HeaderForensicsModal from '../components/HeaderForensicsModal.jsx'
import { buildForensicsReport } from '../utils/headerForensics.js'
import { button, click, render } from './render.jsx'

vi.mock('react-i18next', () => ({
    useTranslation: () => ({ t: (key) => key, i18n: { language: 'en' } }),
}))

const SUSPICIOUS_HEADERS = [
    'Return-Path: <bounce@mailer.example.net>',
    'From: Finance <finance@example.com>',
    'Reply-To: External <collect@other.invalid>',
    'Received: from relay.example.net (relay.example.net [198.51.100.8])',
    ' by mx.recipient.org with SMTP id 77AA;',
    ' Mon, 15 Jun 2026 10:17:00 +0000',
    'Received: from submit.example.com ([198.51.100.3])',
    ' by relay.example.net with ESMTPSA (version=TLS1_3);',
    ' Mon, 15 Jun 2026 10:15:00 +0000',
    'Authentication-Results: mx.recipient.org;',
    ' spf=softfail smtp.mailfrom=bounce@mailer.example.net;',
    ' dkim=pass header.d=example.com;',
    ' dmarc=fail header.from=example.com;',
    ' arc=neutral',
    'Subject: Invoice review',
].join('\r\n')

const CLEAN_HEADERS = [
    'Return-Path: <alice@example.com>',
    'From: Alice <alice@example.com>',
    'Received: from relay.example.com by mx.example.org with ESMTPS; Mon, 15 Jun 2026 10:00:02 +0000',
    'Received: from client.example.com by relay.example.com with ESMTPSA; Mon, 15 Jun 2026 10:00:00 +0000',
    'Authentication-Results: mx.example.org; spf=pass; dkim=pass header.d=example.com; dmarc=pass; arc=pass',
    'Subject: Hello',
].join('\r\n')

const dialog = () => document.querySelector('[role="dialog"]')
const press = (key) => act(async () => {
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
})

beforeEach(() => {
    vi.clearAllMocks()
})

test('does not render when closed and exposes accessible dialog attributes when open', async () => {
    await render(<HeaderForensicsModal open={false} rawHeaders={CLEAN_HEADERS} />)
    expect(dialog()).toBeNull()

    await render(<HeaderForensicsModal open rawHeaders={CLEAN_HEADERS} />)
    const node = dialog()
    expect(node).not.toBeNull()
    expect(node.getAttribute('aria-modal')).toBe('true')
    expect(document.getElementById(node.getAttribute('aria-labelledby')).textContent)
        .toBe('Header & delivery forensics')
    const footerText = document.getElementById(node.getAttribute('aria-describedby')).textContent
    expect(footerText).toContain('guvercin')
    expect(footerText).not.toMatch(/Guvercin|Güvercin/)
})

test('renders chronological delivery waterfall, TLS badges, auth chips, and anomaly alerts', async () => {
    await render(<HeaderForensicsModal open rawHeaders={SUSPICIOUS_HEADERS} />)

    const hops = [...document.querySelectorAll('.header-forensics__hop')]
    expect(hops).toHaveLength(2)

    // Hop 1 (oldest): submit.example.com -> relay.example.net (TLS encrypted)
    expect(hops[0].dataset.tls).toBe('encrypted')
    expect(hops[0].textContent).toContain('submit.example.com')
    expect(hops[0].textContent).toContain('relay.example.net')
    expect(hops[0].textContent).toContain('ESMTPSA')
    expect(hops[0].textContent).toContain('TLS1.3')
    expect(hops[0].textContent).toContain('Origin hop')

    // Hop 2 (final): relay.example.net -> mx.recipient.org (Unencrypted SMTP, 2m delay)
    expect(hops[1].dataset.tls).toBe('unencrypted')
    expect(hops[1].dataset.delayed).toBe('true')
    expect(hops[1].textContent).toContain('relay.example.net')
    expect(hops[1].textContent).toContain('mx.recipient.org')
    expect(hops[1].textContent).toContain('SMTP')
    expect(hops[1].textContent).toContain('Unencrypted')
    expect(hops[1].textContent).toContain('Delayed (>60s)')
    expect(hops[1].textContent).toContain('2m')

    // Auth verdict chips
    const verdicts = Object.fromEntries(
        [...document.querySelectorAll('.header-forensics__verdict-chip')]
            .map((chip) => [chip.dataset.method, chip.dataset.verdict]),
    )
    expect(verdicts).toEqual({
        spf: 'softfail',
        dkim: 'pass',
        dmarc: 'fail',
        arc: 'neutral',
    })
    expect(document.querySelector('.header-forensics__signing-domain').textContent).toBe('d=example.com')

    // Anomaly alerts
    const alert = document.querySelector('[role="alert"]')
    expect(alert).not.toBeNull()
    expect(alert.textContent).toContain('Unencrypted SMTP hop detected')
    expect(alert.textContent).toContain('Delayed hop (>60s)')
    expect(alert.textContent).toContain('Reply-To domain differs from From domain')
    expect(alert.textContent).toContain('Return-Path domain differs from From domain')
    expect(alert.textContent).toContain('DMARC policy check failed')
})

test('shows clean notice when no anomalies exist and supports message prop shape', async () => {
    await render(
        <HeaderForensicsModal
            open
            message={{ rawHeaders: CLEAN_HEADERS, subject: 'Custom subject' }}
        />,
    )
    expect(document.querySelector('[role="alert"]')).toBeNull()
    expect(document.querySelector('.header-forensics__clean-note').textContent)
        .toContain('No delivery or alignment anomalies detected.')
    expect(document.querySelector('.header-forensics__subject').textContent).toBe('Custom subject')
})

test('toggles collapsible raw headers view and copies forensics report JSON', async () => {
    const writeText = vi.fn().mockResolvedValueOnce().mockRejectedValueOnce(new Error('denied'))
    vi.stubGlobal('navigator', { clipboard: { writeText } })

    await render(<HeaderForensicsModal open rawHeaders={CLEAN_HEADERS} />)

    const toggle = [...document.querySelectorAll('button')].find((b) =>
        b.textContent.includes('Show raw headers'),
    )
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    const panel = document.getElementById(toggle.getAttribute('aria-controls'))
    expect(panel.hidden).toBe(true)

    await act(async () => toggle.click())
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(panel.hidden).toBe(false)
    expect(panel.textContent).toContain('Authentication-Results: mx.example.org')

    await act(async () => toggle.click())
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(panel.hidden).toBe(true)

    await click('Copy Report JSON')
    expect(writeText).toHaveBeenCalledOnce()
    const copiedReport = JSON.parse(writeText.mock.calls[0][0])
    expect(copiedReport).toEqual(buildForensicsReport(CLEAN_HEADERS))
    expect(document.querySelector('[role="status"]').textContent).toBe('Report JSON copied')

    await click('Copy Report JSON')
    expect(document.querySelector('[role="status"]').textContent).toBe('Could not copy to clipboard')
})

test('closes on Escape and Close button and restores focus to trigger', async () => {
    const trigger = document.createElement('button')
    trigger.textContent = 'Inspect headers'
    document.body.append(trigger)
    trigger.focus()

    const onClose = vi.fn()
    await render(<HeaderForensicsModal open rawHeaders={CLEAN_HEADERS} onClose={onClose} />)

    await press('Escape')
    expect(onClose).toHaveBeenCalledTimes(1)

    await click('Close')
    expect(onClose).toHaveBeenCalledTimes(2)

    await render(null)
    expect(document.activeElement).toBe(trigger)
})

test('renders empty state cleanly when raw headers are missing', async () => {
    await render(<HeaderForensicsModal open rawHeaders="" />)
    expect(document.querySelector('.header-forensics__empty').textContent)
        .toContain('No raw email headers available to analyze.')
    expect(document.querySelectorAll('.header-forensics__hop')).toHaveLength(0)
    expect(button('Copy Report JSON')).not.toBeNull()
})
