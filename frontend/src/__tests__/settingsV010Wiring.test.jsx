// @vitest-environment jsdom
import { act } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterAll, beforeEach, expect, test, vi } from 'vitest'
import RulesEditor, { ruleFromBuilder } from '../components/RulesEditor.jsx'
import { ThemeProvider } from '../context/ThemeContext.jsx'
import SettingsPage from '../pages/SettingsPage.jsx'
import { apiFetch } from '../utils/api.js'
import { button, changeValue, click, render } from './render.jsx'

vi.mock('react-i18next', async (original) => {
    const t = (key, vars) => key.replace(/{{(\w+)}}/g, (_, name) => vars?.[name] ?? '')
    return { ...await original(), useTranslation: () => ({ t, i18n: { language: 'en' } }) }
})
vi.mock('../utils/api.js', async (original) => ({ ...await original(), apiFetch: vi.fn() }))

const posted = []
let refusal
beforeEach(() => {
    HTMLDialogElement.prototype.showModal = function () { this.open = true }
    HTMLDialogElement.prototype.close = function () { this.open = false }
    window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
    posted.length = 0
    refusal = null
    apiFetch.mockReset().mockImplementation(async (path, options = {}) => {
        if (path.includes('/pgp/') && path.endsWith('/keys')) {
            return Response.json({ keys: [{ fingerprint: 'A'.repeat(40), display_name: 'Ada', algorithm: 'EdDSA (Ed25519)' }] })
        }
        if (path.includes('/local-mailboxes')) return Response.json({ mailboxes: ['INBOX', 'Old'], roles: { Old: 'archive' } })
        if (path.includes('/messages?')) {
            return Response.json({ rows: [{ id: '1', address: 'ada@work.test', subject: 'Weekly report' }, { id: '2', subject: 'Offer' }] })
        }
        if (path === '/api/rules/7' && options.method === 'POST') {
            if (refusal) return Response.json({ message: refusal }, { status: 400 })
            posted.push(JSON.parse(options.body))
        }
        return path.includes('/rules') ? Response.json([]) : Response.json({}, { status: 404 })
    })
})

afterAll(() => {
    delete HTMLDialogElement.prototype.showModal
    delete HTMLDialogElement.prototype.close
    delete window.matchMedia
})

const built = (conditions, actions = [{ type: 'star' }], logic = 'AND') => ({ name: 'R', logic, conditions, actions })
const from = { field: 'from', operator: 'contains', value: 'ada' }

test('builder rules become expressions, and what the engine cannot express is refused', () => {
    expect(ruleFromBuilder(built([
        from, { field: 'subject', operator: 'not_contains', value: 'a "b" \\c' },
        { field: 'has_attachment', operator: 'equals', value: false },
    ], undefined, 'OR')).rule.expression)
        .toBe('from:"ada" OR NOT subject:"a \\"b\\" \\\\c" OR NOT has:attachment')
    for (const condition of [
        { ...from, operator: 'equals' }, { ...from, field: 'domain' }, { field: 'larger_than_mb', value: 5 },
    ]) expect(ruleFromBuilder(built([from, condition]))).toEqual({ error: expect.any(String) })

    const move = { type: 'move_to_folder', folder: 'Work' }
    const archive = { type: 'archive' }
    const skip = { type: 'skip_inbox' }
    const actions = (list, folder) => ruleFromBuilder(built([from], list), folder).rule?.actions
    expect(actions([skip, move])).toEqual([move])
    expect(actions([archive, skip], 'Old')).toEqual([{ type: 'move_to_folder', folder: 'Old' }])
    expect(actions([archive])).toBeUndefined()
    expect(actions([archive, move], 'Old')).toBeUndefined()
})

test('the visual builder previews real mail, saves the rule and stays open when saving fails', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    await render(<RulesEditor accountId={7} />)
    await click('Visual rule builder')
    const dialog = document.querySelector('dialog.rule-builder')
    await act(async () => changeValue(dialog.querySelector('.rule-builder__name input'), 'Reports'))
    await act(async () => changeValue(dialog.querySelector('input.rule-builder__value'), 'ada'))
    await act(async () => dialog.querySelector('input[value=archive]').click())
    expect(dialog.querySelector('[role=status]').textContent).toContain('would match 1 cached')

    refusal = 'Refused'
    await click('Save')
    expect(confirm.mock.calls[0][0]).toContain('Refused')
    expect(document.querySelector('dialog.rule-builder')).not.toBeNull()

    refusal = null
    await click('Save')
    expect(posted).toEqual([{ name: 'Reports', enabled: true, expression: 'from:"ada"',
        actions: [{ type: 'move_to_folder', folder: 'Old' }], stop_processing: false }])
    expect(document.querySelector('dialog.rule-builder')).toBeNull()
})

test('settings offer the v0.10 tools as closed rows that mount on first use', { timeout: 20000 }, async () => {
    localStorage.setItem('current_account_id', '7')
    await render(<MemoryRouter initialEntries={[{ pathname: '/settings', state: { accountId: 7 } }]}>
        <ThemeProvider><SettingsPage accountId={7} onClose={() => {}} /></ThemeProvider></MemoryRouter>)
    const toggle = (title) => act(async () => {
        [...document.querySelectorAll('summary')].find((node) => node.textContent === title).click()
        await new Promise((done) => setTimeout(done, 20))
    })
    const openPanel = (name) => act(async () =>
        [...document.querySelectorAll('.sp-tree__parent-label, .sp-tree button')]
            .find((node) => node.textContent === name).click())

    await openPanel('Security')
    expect(document.querySelector('.pgp-health, .privacy-shield-card, .backup-recovery-card')).toBeNull()
    await toggle('OpenPGP Key Health')
    expect(document.querySelector('.pgp-health').textContent).toContain('Ada')
    expect(document.body.textContent).toContain('does not store expiry dates')
    await toggle('Privacy & tracker shield')
    expect(document.querySelector('.privacy-shield-card')).not.toBeNull()
    await toggle('Backup integrity & recovery kit')
    expect(document.querySelector('.backup-recovery-card')).not.toBeNull()

    await openPanel('Email')
    await toggle('Signature studio')
    expect(document.querySelector('.sig-studio')).not.toBeNull()
    await toggle('Local email migration planner')
    expect(button('Start local import into guvercin').disabled).toBe(false)
    await click('Start local import into guvercin')
    expect(document.querySelector('dialog[open]')).not.toBeNull()
})
