// @vitest-environment jsdom
import { act } from 'react'
import { beforeEach, expect, test, vi } from 'vitest'
import { createAliasDirectory, MAX_BACKUP_BYTES } from '../utils/emailAliases.js'
import AliasManagerModal from '../components/AliasManagerModal.jsx'
import { button, changeValue, click, deferred, render } from './render.jsx'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: key => key }) }))

const props = { accountId: 11, accountEmail: 'Me@example.org' }
const directory = () => createAliasDirectory(props.accountId)
const service = () => document.querySelector('input[required]')
const preview = () => document.querySelector('output').textContent
const notice = () => document.querySelector('[role="status"]').textContent
const type = (input, value) => act(async () => changeValue(input, value))
const key = (name, shiftKey = false) => act(async () => {
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
        key: name, shiftKey, bubbles: true, cancelable: true,
    }))
})
const select = (field, value) => act(async () => {
    field.value = value
    field.dispatchEvent(new Event('change', { bubbles: true }))
})
const importFile = file => act(async () => {
    const field = document.querySelector('[type=file]')
    Object.defineProperty(field, 'files', { configurable: true, value: [file] })
    field.dispatchEvent(new Event('change', { bubbles: true }))
})

beforeEach(() => {
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } })
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected network access') }))
})

test('named modal traps Tab, handles Escape and restores focus to the opener', async () => {
    const opener = document.createElement('button')
    document.body.append(opener)
    opener.focus()
    const onClose = vi.fn()
    await render(<AliasManagerModal {...props} open={false} onClose={onClose} />)
    expect(document.querySelector('dialog')).toBeNull()
    await render(<AliasManagerModal {...props} onClose={onClose} />)
    const dialog = document.querySelector('dialog')
    expect(dialog.open).toBe(true)
    expect(document.getElementById(dialog.getAttribute('aria-labelledby')).textContent).toBe('Email aliases')
    expect(dialog.textContent).toContain('Stored locally on this device. No external alias service required.')
    expect(document.activeElement).toBe(service())
    await key('Tab', true)
    expect(document.activeElement.getAttribute('aria-label')).toBe('Close')
    await key('Tab', true)
    expect(document.activeElement).toBe(button('Import backup'))
    await key('Tab')
    expect(document.activeElement.getAttribute('aria-label')).toBe('Close')
    await key('Escape')
    expect(onClose).toHaveBeenCalledTimes(1)
    await render(null)
    expect(document.activeElement).toBe(opener)
    await key('Escape')
    expect(onClose).toHaveBeenCalledTimes(1)
})

test('creates the exact preview, keeps service and note private, then rotates the random tag', async () => {
    await render(<AliasManagerModal {...props} />)
    expect(button('Create & Copy').disabled).toBe(true)
    await type(service(), 'Bookshop')
    const address = preview()
    expect(address).toMatch(/^Me\+[a-z2-7]{12}@example\.org$/)
    await type(document.querySelector('[maxlength="1000"]'), 'Order receipts')
    expect(preview()).toBe(address)
    expect(directory().list()).toHaveLength(0)
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled()
    await click('Create & Copy')
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(address)
    expect(notice()).toBe('Alias created and copied.')
    expect(directory().list()).toMatchObject([{
        address, service: 'Bookshop', note: 'Order receipts', status: 'active', lastUsedAt: expect.any(String),
    }])
    expect(document.querySelector('li bdi').dir).toBe('ltr')
    expect(service().value).toBe('')
    await type(service(), 'Bookshop')
    expect(preview()).not.toBe(address)
    expect(fetch).not.toHaveBeenCalled()
})

test('requires a valid catch-all domain and makes the readable prefix opt-in', async () => {
    await render(<AliasManagerModal {...props} />)
    await type(service(), 'Shop')
    await select(document.querySelector('form select'), 'catchAll')
    const domain = document.querySelector('input[dir=ltr]')
    await type(domain, 'shop@other.example')
    expect(button('Create & Copy').disabled).toBe(true)
    await type(domain, 'CustomDomain.COM')
    expect(preview()).toMatch(/^[a-z2-7]{12}@customdomain\.com$/)
    await act(async () => document.querySelector('[type=checkbox]').click())
    expect(preview()).toMatch(/^shop\.[a-z2-7]{12}@customdomain\.com$/)
    const address = preview()
    await click('Create & Copy')
    expect(directory().list()[0].address).toBe(address)
    expect(fetch).not.toHaveBeenCalled()
})

test('filters by site and status, prevents disabled copies, re-enables and deletes locally', async () => {
    const [item] = directory().add({ address: 'me+a@example.org', service: 'Alpha' })
    directory().add({ address: 'me+b@example.org', service: 'Beta' })
    await render(<AliasManagerModal {...props} />)
    const search = document.querySelector('[type=search]')
    const status = document.querySelectorAll('select')[1]
    await type(search, 'ALP')
    expect(document.querySelectorAll('li')).toHaveLength(1)
    await select(status, 'active')
    await click('Disable')
    expect(document.activeElement).toBe(search)
    expect(document.querySelector('li')).toBeNull()
    await select(status, 'disabled')
    expect(button('Copy').disabled).toBe(true)
    await click('Copy')
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled()
    await click('Enable')
    await select(status, 'all')
    await click('Copy')
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(item.address)
    expect(notice()).toBe('Copied')
    expect(directory().list()[1].lastUsedAt).toBeTruthy()
    await click('Delete')
    expect(directory().list().map(entry => entry.service)).toEqual(['Beta'])
    expect(document.querySelector('li')).toBeNull()
    await type(search, '')
    expect(document.querySelector('li').textContent).toContain('Beta')
    expect(fetch).not.toHaveBeenCalled()
})

test('clipboard denial leaves a usable saved entry without a false success or last use', async () => {
    navigator.clipboard.writeText.mockRejectedValue(new Error('Permission denied'))
    await render(<AliasManagerModal {...props} />)
    await type(service(), 'Store')
    await click('Create & Copy')
    expect(notice()).toBe('Alias saved. Copy failed.')
    await click('Copy')
    expect(notice()).toBe('Could not copy to clipboard')
    expect(directory().list()[0].lastUsedAt).toBeNull()
    expect(directory().list()).toHaveLength(1)
})

test('unavailable storage fails closed and quota failures do not copy unrecorded aliases', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    await render(<AliasManagerModal {...props} />)
    await type(service(), 'Shop')
    await click('Create & Copy')
    expect(notice()).toContain('Could not update')
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled()
    expect(service().value).toBe('Shop')
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
    await render(<AliasManagerModal {...props} accountId={12} />)
    expect(document.querySelector('[role=alert]').textContent).toContain('Could not open')
    expect(document.querySelector('form')).toBeNull()
})

test('switching accounts clears drafts and in-flight clipboard updates stay with the original account', async () => {
    const pending = deferred()
    navigator.clipboard.writeText.mockReturnValue(pending.promise)
    await render(<AliasManagerModal {...props} />)
    await type(service(), 'Private site')
    await click('Create & Copy')
    await type(service(), 'Draft')
    await render(<AliasManagerModal accountId={12} accountEmail="other@example.org" />)
    await act(async () => pending.resolve())
    expect(service().value).toBe('')
    expect(document.querySelector('li')).toBeNull()
    expect(notice()).toBe('')
    expect(createAliasDirectory(12).list()).toEqual([])
    expect(directory().list()[0].lastUsedAt).toBeTruthy()
    await render(<AliasManagerModal accountEmail="other@example.org" />)
    expect(document.querySelector('dialog')).toBeNull()
})

test('imports a local file, rejects oversized and invalid data, and exports JSON through a blob URL', async () => {
    const [item] = directory().add({ address: 'a@shop.example', service: '<img src=x>', note: 'Private' })
    const json = directory().exportJSON()
    directory().remove(item.address)
    await render(<AliasManagerModal {...props} />)
    await importFile({ size: json.length, text: async () => json })
    expect(document.querySelector('li strong').textContent).toBe(item.service)
    expect(document.querySelector('li img')).toBeNull()
    expect(notice()).toContain('Backup imported')
    const text = vi.fn()
    await importFile({ size: MAX_BACKUP_BYTES + 1, text })
    expect(text).not.toHaveBeenCalled()
    await importFile({ size: 1, text: async () => '{' })
    expect(notice()).toContain('Could not import')
    expect(directory().exportJSON()).toBe(json)

    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const createObjectURL = vi.fn(() => 'blob:local')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL })
    vi.useFakeTimers()
    await click('Export backup')
    expect(createObjectURL.mock.calls[0][0].type).toBe('application/json')
    expect(download.mock.instances[0].download).toBe('guvercin-aliases.json')
    vi.runAllTimers()
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:local')
    expect(fetch).not.toHaveBeenCalled()
})

test('stale rows cannot copy an address disabled in another window', async () => {
    const address = 'me+shop@example.org'
    directory().add({ address, service: 'Shop' })
    await render(<AliasManagerModal {...props} />)
    directory().setStatus(address, 'disabled')
    await click('Copy')
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled()
    expect(button('Copy').disabled).toBe(true)
    expect(notice()).toBe('This alias is no longer active.')
})

test('large directories limit rendered rows while search covers the whole account', async () => {
    for (let i = 0; i < 26; i++) {
        directory().add({ address: 'me+' + i + '@example.org', service: 'Store ' + i })
    }
    await render(<AliasManagerModal {...props} />)
    expect(document.querySelectorAll('li')).toHaveLength(25)
    await type(document.querySelector('[type=search]'), 'Store 0')
    expect(document.querySelector('li strong').textContent).toBe('Store 0')
    await type(document.querySelector('[type=search]'), '')
    await click('Load more')
    expect(document.querySelectorAll('li')).toHaveLength(26)
})
