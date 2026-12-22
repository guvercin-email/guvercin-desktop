import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'
import { createInstance } from 'i18next'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { I18nextProvider } from 'react-i18next'

const bootstrap = new JSDOM('')
Object.assign(globalThis, { window: bootstrap.window, document: bootstrap.window.document })
const { createRoot } = await import('react-dom/client')
delete globalThis.window
delete globalThis.document
bootstrap.window.close()

register('../../scripts/jsx-loader.mjs', import.meta.url)
const { default: StorageCleanupCard } = await import('./StorageCleanupCard.jsx')
const { default: MailImportModal } = await import('./MailImportModal.jsx')
const i18n = createInstance()
await i18n.init({ lng: 'en', resources: { en: { translation: {} } }, interpolation: { escapeValue: false } })

const report = {
  db_bytes: 2048,
  avatar_cache_bytes: 512,
  total_messages: 3,
  total_attachments: 1,
  cached_body_bytes: 312,
  attachment_bytes: 100,
  folders: [{ mailbox: 'Archive', message_count: 3, estimated_bytes: 312 }],
  largest_messages: [{
    uid: '23', mailbox: 'Archive', subject: 'Yearly statement', sender: 'alice@example.test',
    date: '20 Dec 2026', estimated_bytes: 200, has_attachments: true,
  }],
}

function setup(t, mockFetch) {
  const { window } = new JSDOM('<div id="root"></div>')
  window.HTMLDialogElement.prototype.showModal ??= function () { this.open = true }
  window.HTMLDialogElement.prototype.close ??= function () { this.open = false }
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    fetch: globalThis.fetch,
  }
  Object.assign(globalThis, {
    window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true, fetch: mockFetch,
  })
  const root = createRoot(window.document.querySelector('#root'))
  t.after(() => {
    act(() => root.unmount())
    window.close()
    Object.assign(globalThis, previous)
  })

  const page = window.document
  const render = (Component, props) => act(async () => {
    root.render(createElement(I18nextProvider, { i18n }, createElement(Component, props)))
  })
  const button = label => Array.from(page.querySelectorAll('button')).find(node => node.textContent === label)
  const check = label => Array.from(page.querySelectorAll('label')).find(node => node.textContent === label).querySelector('input')
  return { page, render, button, check }
}

test('shows account storage, sends selected cleanup options, and refreshes usage', async t => {
  const requests = []
  const { page, render, button, check } = setup(t, async (url, options) => {
    const path = new URL(url).pathname
    requests.push([path, options.method, options.body && JSON.parse(options.body)])
    if (path.endsWith('/purge-cache')) {
      return Response.json({ cleared_bodies: 2, cleared_avatar_files: 1, reclaimed_bytes: 1024 })
    }
    return Response.json(requests.length === 1 ? report : { ...report, db_bytes: 1024 })
  })

  await render(StorageCleanupCard, { accountId: 'account 1' })
  assert.match(page.body.textContent, /2 KB/)
  assert.match(page.body.textContent, /Yearly statement.*Has attachments/)
  assert.equal(button('Clean up storage').disabled, true)

  await act(async () => {
    check('Clear old cached message bodies').click()
    check('Clear shared avatar cache').click()
    check('Compact account database to reclaim disk space').click()
  })
  await act(async () => button('Clean up storage').click())

  assert.deepEqual(requests, [
    ['/api/storage/account%201/summary', undefined, undefined],
    ['/api/storage/account%201/purge-cache', 'POST', {
      clear_avatars: true, vacuum: true, clear_bodies_older_than_days: 30,
    }],
    ['/api/storage/account%201/summary', undefined, undefined],
  ])
  assert.doesNotMatch(page.body.textContent, /2 KB/)
  assert.match(page.body.textContent, /Reclaimed 1 KB on disk. Removed message bodies \(2\) and avatar files \(1\)./)
})

test('ignores an old account response after switching accounts', async t => {
  let finishFirst
  let firstSignal
  const { page, render } = setup(t, async (url, { signal }) => {
    if (url.includes('/1/')) {
      firstSignal = signal
      return new Promise(resolve => { finishFirst = resolve })
    }
    return Response.json({ ...report, largest_messages: [] })
  })
  await render(StorageCleanupCard, { accountId: 1 })
  await render(StorageCleanupCard, { accountId: 2 })
  assert.equal(firstSignal.aborted, true)
  await act(async () => finishFirst(Response.json(report)))
  assert.doesNotMatch(page.body.textContent, /Yearly statement/)
  assert.match(page.body.textContent, /Archive/)
})

test('detects local archives and imports the chosen path into the selected account', async t => {
  const path = '/Users/example/.thunderbird/profile/Mail/Inbox'
  const requests = []
  const { page, render, button } = setup(t, async (url, options) => {
    const route = new URL(url).pathname
    requests.push([route, options.method, options.body && JSON.parse(options.body)])
    if (route.endsWith('/detect')) {
      return Response.json([
        { client: 'thunderbird', label: 'Inbox', path, size_bytes: 100, format: 'mbox' },
        { client: 'apple_mail', label: 'Big mailbox', path: '/big.mbox', size_bytes: 60 * 1024 * 1024, format: 'eml' },
      ])
    }
    return Response.json({ imported: 1, skipped_duplicates: 0, failed: 0, errors: [], mailbox: 'Imported' })
  })
  await render(MailImportModal, { accountId: 1, open: true, onClose() {} })
  await act(async () => button('Detect Thunderbird / Apple Mail').click())
  assert.match(page.body.textContent, /Thunderbird · 100 B/)
  assert.match(page.body.textContent, /This archive exceeds 50 MiB./)
  assert.equal(button('Import Big mailbox'), undefined)
  await act(async () => button('Import Inbox').click())
  assert.match(page.body.textContent, /1 imported, 0 duplicates skipped, 0 failed./)
  assert.deepEqual(requests, [
    ['/api/offline/1/import/detect', undefined, undefined],
    ['/api/offline/1/import/local-path', 'POST', { path, mailbox: 'Imported' }],
  ])
})

test('a cleanup started while usage is still loading runs instead of being ignored', async t => {
  const requests = []
  let firstSummary
  const { page, render, button, check } = setup(t, async (url, options) => {
    const path = new URL(url).pathname
    requests.push([path, options.method])
    if (path.endsWith('/purge-cache')) {
      return Response.json({ cleared_bodies: 0, cleared_avatar_files: 3, reclaimed_bytes: 2048 })
    }
    if (requests.length === 1) {
      firstSummary = options.signal
      return new Promise(() => {})
    }
    return Response.json(report)
  })

  await render(StorageCleanupCard, { accountId: 1 })
  assert.match(page.body.textContent, /Analyzing mail storage…/)
  await act(async () => check('Clear shared avatar cache').click())
  await act(async () => button('Clean up storage').click())

  assert.deepEqual(requests, [
    ['/api/storage/1/summary', undefined],
    ['/api/storage/1/purge-cache', 'POST'],
    ['/api/storage/1/summary', undefined],
  ])
  assert.equal(firstSummary.aborted, true)
  assert.match(page.body.textContent, /Reclaimed 2 KB on disk/)
  assert.match(page.body.textContent, /Yearly statement/)
})
