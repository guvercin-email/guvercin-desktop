// @vitest-environment jsdom
import { expect, test, vi } from 'vitest'
import QuoteFold from '../components/reader/QuoteFold.jsx'
import { render } from './render.jsx'
import { act } from 'react'

vi.mock('react-i18next', () => {
    const t = (key, vars) => key.replace(/\{\{(\w+)\}\}/g, (_, name) => `${vars?.[name] ?? ''}`)
    return { useTranslation: () => ({ t, i18n: { language: 'en' } }) }
})

const toggle = () => document.querySelector('.guv-quote-toggle')

test('counts quote lines apart from signature', async () => {
    await render(<QuoteFold text={'Merhaba\r\n\r\n-- \r\nAda\r\n\r\n> Bir\r\n> İki\r\n> Üç\r\n'} />)
    expect(toggle().textContent).toContain('Show quoted text · lines: 3')
    expect(toggle().title).toBe('Show quoted text · lines: 3')
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    const panel = document.getElementById(toggle().getAttribute('aria-controls'))
    expect(panel.textContent).toContain('Ada')
    expect(panel.textContent).toContain('> Üç')
    await act(async () => toggle().click())
    expect(toggle().textContent).toContain('Hide quoted text')
    await act(async () => toggle().click())
    expect(toggle().textContent).toContain('Show quoted text · lines: 3')
})

test('no counter for a signature alone or plain text', async () => {
    await render(<QuoteFold text={'Merhaba\n\n-- \nAda\n'} />)
    expect(toggle().textContent).toContain('Show signature')
    expect(document.body.textContent).not.toContain('lines:')
    await render(<QuoteFold text="Just a line" />)
    expect(toggle()).toBeNull()
})
