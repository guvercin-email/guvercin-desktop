// @vitest-environment jsdom
import { act } from 'react'
import { expect, test, vi } from 'vitest'
import { button, changeValue, click, deferred, render } from './render.jsx'
import RssReaderModal from '../components/RssReaderModal.jsx'
import { MAX_XML_BYTES, importOpml, loadFeeds, parseFeed, saveFeeds } from '../utils/rssFeeds.js'

vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key, vars) => key.replace('{{unread}}', vars?.unread),
        i18n: { language: 'en' },
    }),
}))

const url = 'https://example.org/feed'
const xml = `<rss version="2.0"><channel><title>Travel</title>
    <item><guid>1</guid><title>On foot</title><link>https://example.org/walk</link>
        <description><![CDATA[<p>A <b>long</b> walk.</p><img src="https://example.org/a">]]></description>
    </item>
    <item><guid>2</guid><title>By train</title><link>javascript:bad</link></item>
</channel></rss>`
const opml = `<opml version="2.0"><body><outline text="Trips" xmlUrl="${url}"/></body></opml>`
const show = (props = {}) => render(<RssReaderModal open accountId={7} onClose={vi.fn()} {...props} />)
const find = selector => document.querySelector(selector)
const rows = () => [...document.querySelectorAll('li button')].map(row => row.querySelector(':scope > bdi').textContent)
const press = (key, shiftKey = false) => act(async () => {
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }))
})
const choose = (selector, file) => act(async () => {
    const input = find(selector)
    Object.defineProperty(input, 'files', { value: [file], configurable: true })
    input.dispatchEvent(new Event('change', { bubbles: true }))
})
const setAddress = value => act(async () => changeValue(find('[name=address]'), value))
const openFirst = () => act(async () => find('li button').click())

test('requires an open account, names the dialog, traps Tab, closes on Escape and restores focus', async () => {
    const opener = document.createElement('button')
    document.body.append(opener)
    opener.focus()
    await show({ accountId: null })
    expect(find('dialog')).toBeNull()
    const onClose = vi.fn()
    await show({ onClose })
    const dialog = find('dialog')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(document.getElementById(dialog.getAttribute('aria-labelledby')).textContent).toBe('RSS reader')
    expect(document.activeElement).toBe(button('Close'))
    await press('Tab', true)
    expect(document.activeElement).toBe(button('Import OPML'))
    await press('Tab')
    expect(document.activeElement).toBe(button('Close'))
    await press('Escape')
    expect(onClose).toHaveBeenCalledTimes(1)
    await show({ open: false })
    expect(find('dialog')).toBeNull()
    expect(document.activeElement).toBe(opener)
    await press('Escape')
    expect(onClose).toHaveBeenCalledTimes(1)
})

test('adds local RSS, reads safe text, updates counts and filters, and persists toggles by account', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    await show()
    expect(button('Export OPML').disabled).toBe(true)
    await click('Add feed')
    expect(document.activeElement.name).toBe('address')
    await setAddress(url)
    await choose('[name=xml]', new File([xml], 'travel.rss'))
    await click('Add')
    expect(find('nav [aria-current=true]').textContent).toBe('Travel2')
    expect(rows()).toHaveLength(2)
    await openFirst()
    expect(find('article h3').textContent).toBe('On foot')
    expect(find('article p[dir]').textContent).toBe('A long walk.')
    expect(find('article img')).toBeNull()
    expect(find('nav [aria-current=true]').getAttribute('aria-label')).toBe('Travel, 1 unread')
    await click('Star')
    await click('Open original · example.org')
    expect(open).toHaveBeenCalledWith('https://example.org/walk', '_blank', 'noopener,noreferrer')
    await click('Unread')
    expect(rows()).toHaveLength(1)
    await openFirst()
    expect(find('article h3').textContent).toBe('By train')
    expect(find('article button[title]')).toBeNull()
    await click('Mark as unread')
    await click('Back')
    expect(rows()).toEqual(['By train'])
    expect(document.activeElement).toBe(find('li button'))
    await show({ accountId: 8 })
    expect(rows()).toHaveLength(0)
    expect(document.body.textContent).not.toContain('Travel')
    await show()
    await click('Starred')
    expect(rows()).toHaveLength(1)
    await openFirst()
    expect(find('article h3').textContent).toBe('On foot')
    await click('Unstar')
    await click('Mark as unread')
    await click('Mark as read')
    await click('Back')
    expect(rows()).toHaveLength(0)
    expect(loadFeeds(7)[0].articles[0]).toMatchObject({ read: true, starred: false })
})

test('imports OPML, loads XML into a subscription, exports only metadata and confirms removal', async () => {
    vi.useFakeTimers()
    const create = vi.fn(() => 'blob:test')
    const revoke = vi.fn()
    vi.stubGlobal('URL', class extends URL {
        static createObjectURL = create
        static revokeObjectURL = revoke
    })
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    await show()
    await choose('nav input', new File([opml], 'feeds.opml'))
    await click('Trips0')
    await choose('section input', new File([xml], 'travel.xml'))
    await openFirst()
    await click('Star')
    await click('Back')
    await choose('section input', new File([xml.replace('On foot', 'On foot again')], 'travel.xml'))
    expect(loadFeeds(7)[0].articles[0]).toMatchObject({ title: 'On foot again', read: true, starred: true })
    await click('Export OPML')
    expect(download.mock.instances[0].download).toBe('guvercin.opml')
    expect(importOpml(await create.mock.calls[0][0].text())).toEqual([{ url, title: 'Travel', articles: [] }])
    vi.runAllTimers()
    expect(revoke).toHaveBeenCalledWith('blob:test')
    await click('Remove feed')
    await click('Cancel')
    expect(loadFeeds(7)).toHaveLength(1)
    await click('Remove feed')
    await click('Remove')
    expect(loadFeeds(7)).toEqual([])
})

test('rejects invalid addresses, saves URL-only subscriptions and never fetches a remote feed', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await show()
    await click('Add feed')
    await setAddress('javascript:bad')
    await click('Add')
    expect(find('[role=alert]').textContent).toContain('HTTPS')
    await setAddress(url)
    await click('Add')
    expect(loadFeeds(7)).toEqual([{ url, title: url, articles: [] }])
    expect(button('Load XML')).toBeTruthy()
    expect(fetch).not.toHaveBeenCalled()
})

test('failed, oversized and unsafe imports leave the previous local copy intact', async () => {
    const feeds = [parseFeed(xml, url)]
    saveFeeds(7, feeds)
    await show()
    await click('Travel2')
    const file = { size: MAX_XML_BYTES + 1, text: vi.fn() }
    await choose('section input', file)
    expect(file.text).not.toHaveBeenCalled()
    expect(find('[role=alert]').textContent).toContain('5 MB')
    await choose('section input', new File(['<feed><script/></feed>'], 'unsafe.xml'))
    expect(find('[role=alert]').textContent).toBe('Import failed.')
    await choose('nav input', new File(['<oops>'], 'oops.opml'))
    expect(loadFeeds(7)).toEqual(feeds)
    expect(rows()).toHaveLength(2)
})

test('a pending file read cannot write after switching accounts', async () => {
    const read = deferred()
    await show()
    await choose('nav input', { size: 10, text: () => read.promise })
    await show({ accountId: 8 })
    await act(async () => read.resolve(opml))
    expect(loadFeeds(7)).toEqual([])
    expect(loadFeeds(8)).toEqual([])
})

test('quota and damaged storage report errors without discarding saved articles', async () => {
    saveFeeds(7, [parseFeed(xml, url)])
    await show()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    await openFirst()
    expect(find('[role=alert]').textContent).toBe('Save failed')
    expect(button('Mark as read')).toBeTruthy()
    expect(loadFeeds(7)[0].articles[0].read).toBe(false)
    vi.spyOn(Storage.prototype, 'getItem').mockReturnValue('{broken')
    await show({ accountId: 9 })
    expect(find('[role=alert]').textContent).toBe('Could not load saved feeds.')
    expect(find('nav')).toBeNull()
})

test('demo mode works offline with two sources, newest first, separate from saved subscriptions', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await show({ demo: true })
    expect(button('Field Notes2')).toBeTruthy()
    expect(button('Studio Journal1')).toBeTruthy()
    expect(rows()).toEqual(['Swifts over the Bosphorus', 'Making a folded map', 'A pocket bird guide'])
    await openFirst()
    expect(find('article h3').textContent).toBe('Swifts over the Bosphorus')
    await click('Star')
    await show({ demo: false })
    expect(rows()).toEqual([])
    await show({ demo: true })
    await click('Starred')
    expect(rows()).toHaveLength(1)
    expect(fetch).not.toHaveBeenCalled()
    expect(localStorage.length).toBe(0)
})
