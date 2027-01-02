// @vitest-environment jsdom
import { webcrypto } from 'node:crypto'
import { act } from 'react'
import { beforeEach, expect, test, vi } from 'vitest'
import ColdVaultModal from '../components/ColdVaultModal.jsx'
import { buildColdVaultManifest } from '../utils/coldVault.js'
import { changeValue, click, deferred, render } from './render.jsx'

vi.mock('react-i18next', () => ({
    useTranslation: () => ({ t: key => key, i18n: { language: 'en' } }),
}))

beforeEach(() => {
    vi.stubGlobal('crypto', webcrypto)
    // jsdom does not implement the native dialog methods.
    const prototype = HTMLDialogElement.prototype
    prototype.showModal = function () { this.open = true }
    prototype.close = function () { this.open = false }
    return () => {
        delete prototype.showModal
        delete prototype.close
    }
})

const now = Date.parse('2026-01-01')
const messages = [
    { id: '1', subject: 'Yıllık rapor', sender: 'İpek', date: '2023-01-01', size: 1024, seen: true },
    { id: '2', subject: 'Plans', sender: 'Lena', date: '2024-06-01', size: 512, seen: true, flagged: true, hasAttachment: true },
    { id: '3', subject: 'Unread', date: '2024-08-01', size: 512, seen: false },
]
const get = selector => document.querySelector(selector)
const all = selector => [...document.querySelectorAll(selector)]
const panel = () => get('[role="tabpanel"]:not([hidden])')
const press = (key, init) => act(async () => {
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }))
})
const type = (input, value) => act(async () => changeValue(input, value))
const activate = element => act(async () => element.click())
const stats = () => all('dd').map(element => element.textContent)
const badge = () => get('.cold-vault__badge')?.textContent

async function snapshot() {
    const records = messages.slice(0, 2).map(row => ({ ...row, size: 1, raw: new Uint8Array([Number(row.id)]) }))
    const manifest = await buildColdVaultManifest(records, { accountLabel: 'Old account' })
    return { manifest, records }
}

async function waitForBadge(label) {
    // Let React commit the Web Crypto completion between checks.
    await vi.waitFor(async () => {
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
        expect(badge()).toBe(label)
    }, { timeout: 3000 })
}

test('dialog traps and restores focus, exposes two linked tabs and closes on Escape', async () => {
    const opener = document.createElement('button')
    document.body.append(opener)
    opener.focus()
    const onClose = vi.fn()
    await render(<ColdVaultModal open messages={messages} now={now} onClose={onClose} />)
    const tabs = all('[role="tab"]')
    expect(get('dialog').open).toBe(true)
    expect(document.getElementById(get('dialog').getAttribute('aria-labelledby')).textContent).toBe('Cold Vault')
    expect(tabs).toHaveLength(2)
    expect(document.activeElement).toBe(tabs[0])
    await press('ArrowRight')
    expect(document.activeElement).toBe(tabs[1])
    expect(tabs[1].getAttribute('aria-selected')).toBe('true')
    expect(tabs[1].getAttribute('aria-controls')).toBe(panel().id)
    expect(panel().getAttribute('aria-labelledby')).toBe(tabs[1].id)
    await press('Tab')
    expect(document.activeElement.textContent).toBe('Close')
    await press('Tab', { shiftKey: true })
    expect(document.activeElement).toBe(tabs[1])
    await press('Home')
    expect(document.activeElement).toBe(tabs[0])
    await press('Escape')
    expect(onClose).toHaveBeenCalledTimes(1)
    await render(<ColdVaultModal open={false} />)
    expect(get('dialog')).toBeNull()
    expect(document.activeElement).toBe(opener)
})

test('live plan respects both exclusions, presets and strict custom dates before creation', async () => {
    const onCreate = vi.fn(async () => null)
    await render(<ColdVaultModal open now={now} messages={messages} accountLabel="Work" onCreate={onCreate} />)
    expect(panel().textContent).toContain('Creates a verified local copy only — nothing is deleted from your mail server.')
    expect(stats()).toEqual(['1', '1 KiB', '0 B'])
    const [starred, unread] = all('input[type="checkbox"]')
    await activate(starred)
    expect(stats()[0]).toBe('2')
    await activate(unread)
    expect(stats()).toEqual(['3', '2 KiB', '0 B'])
    const select = value => act(async () => {
        get('select').value = value
        get('select').dispatchEvent(new Event('change', { bubbles: true }))
    })
    await select('2')
    expect(stats()[0]).toBe('1')
    await select('custom')
    expect(panel().querySelector('button').disabled).toBe(true)
    await type(get('input[type="date"]'), '2024-08-01')
    expect(stats()[0]).toBe('2')
    await activate(panel().querySelector('button'))
    expect(onCreate).toHaveBeenCalledTimes(1)
    const { accountLabel, plan } = onCreate.mock.calls[0][0]
    expect(accountLabel).toBe('Work')
    expect(plan.candidates).toEqual(messages.slice(0, 2))
    expect(plan.deleteFromServer).toBe(false)
    expect(panel().textContent).toContain('Exclude unread messages')
})

test('create opens the independently returned snapshot and rechecks original bytes on request', async () => {
    const vault = await snapshot()
    await render(<ColdVaultModal open now={now} messages={messages} onCreate={() => vault} />)
    await activate(panel().querySelector('button'))
    expect(panel().textContent).toContain('Old account')
    await waitForBadge('SHA-256 verified')
    expect(get('details').textContent).toContain('2023-01-01 – 2024-06-01')
    expect(get('code').textContent).toBe(vault.manifest.inventorySha256)
    vault.records[0].raw[0]++
    await click('Verify again')
    await waitForBadge('SHA-256 mismatch')
    expect(get('details')).toBeNull()
})

test('closed account opens locally, searches during verification and never renders active content', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const vault = await snapshot()
    const pending = deferred()
    vault.readRaw = () => pending.promise
    vault.partial = true
    vault.records[1].subject = '<img src="tracking">Plans'
    await render(<ColdVaultModal open onOpen={() => vault} />)
    await click('Browse & verify')
    await click('Open archive')
    expect(badge()).toBe('Checking SHA-256…')
    expect(panel().textContent).toContain('Partial archive')
    expect(get('img, a, iframe')).toBeNull()
    expect(all('li')[0].textContent).toContain('<img src="tracking">Plans')
    const input = get('input[type="search"]')
    await type(input, 'ipek')
    expect(all('li')).toHaveLength(1)
    expect(get('li').textContent).toContain('Yıllık')
    await type(input, 'yillik')
    expect(all('li')).toHaveLength(1)
    await activate(panel().querySelector('input[type="checkbox"]'))
    expect(panel().textContent).toContain('No results')
    await type(input, '')
    expect(get('li').textContent).toContain('Lena')
    await type(panel().querySelector('input[type="date"]'), '2024-06-02')
    expect(all('li')).toHaveLength(0)
    await act(async () => pending.resolve(null))
    expect(badge()).toBe('Could not verify SHA-256')
    expect(fetch).not.toHaveBeenCalled()
})

test('loads results in pages, resets the page on search and never verifies missing manifests', async () => {
    const records = Array.from({ length: 51 }, (_, id) => ({ ...messages[0], id }))
    await render(<ColdVaultModal open initialVault={{ records }} />)
    expect(badge()).toBe('Could not verify SHA-256')
    expect(all('li')).toHaveLength(50)
    await click('Load more')
    expect(all('li')).toHaveLength(51)
    await type(get('input[type="search"]'), 'rapor')
    expect(all('li')).toHaveLength(50)
})

test('replacing a vault aborts old reads, resets search and discards stale verification', async () => {
    const first = await snapshot()
    const pending = deferred()
    first.readRaw = vi.fn(() => pending.promise)
    const next = await snapshot()
    next.records[0].subject = 'Changed'
    await render(<ColdVaultModal open initialVault={first} onOpen={() => next} />)
    await type(get('input[type="search"]'), 'none')
    await click('Open archive')
    expect(first.readRaw.mock.calls[0][1].signal.aborted).toBe(true)
    expect(get('input[type="search"]').value).toBe('')
    await act(async () => pending.resolve(first.records[0].raw))
    await waitForBadge('SHA-256 mismatch')
    expect(first.readRaw).toHaveBeenCalledTimes(1)
})

test('opening errors hide private details and closing aborts the retry', async () => {
    const pending = deferred()
    const onOpen = vi.fn().mockRejectedValueOnce(new Error('private path')).mockReturnValueOnce(pending.promise)
    await render(<ColdVaultModal open onOpen={onOpen} />)
    await click('Browse & verify')
    await click('Open archive')
    expect(get('[role="alert"]').textContent).not.toContain('private path')
    await click('Open archive')
    expect(panel().querySelector('button').disabled).toBe(true)
    await render(<ColdVaultModal open={false} />)
    expect(onOpen.mock.calls[1][0].signal.aborted).toBe(true)
    await act(async () => pending.resolve({ records: [] }))
    expect(get('dialog')).toBeNull()
})
