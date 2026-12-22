import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { register } from 'node:module'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { act, createElement } from 'react'

// react-dom looks for a DOM once, at import time; without one it ignores typing.
const bootstrap = new JSDOM('')
Object.assign(globalThis, { window: bootstrap.window, document: bootstrap.window.document })
const { createRoot } = await import('react-dom/client')
delete globalThis.window
delete globalThis.document

register('../../scripts/jsx-loader.mjs', import.meta.url)
const { default: MailImportModal } = await import('./MailImportModal.jsx')

const tr = JSON.parse(await readFile(new URL('../locales/tr/translation.json', import.meta.url), 'utf8'))
const i18n = createInstance()
await i18n.init({ lng: 'tr', resources: { tr: { translation: tr } }, interpolation: { escapeValue: false } })

function mount(t, fetchImpl) {
  const { window } = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  window.HTMLDialogElement.prototype.showModal ??= function showModal() { this.open = true }
  window.HTMLDialogElement.prototype.close ??= function close() { this.open = false }
  const previous = {
    window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, { window, document: window.document, fetch: fetchImpl, IS_REACT_ACT_ENVIRONMENT: true })
  const container = window.document.getElementById('root')
  const root = createRoot(container)
  t.after(() => {
    act(() => root.unmount())
    window.close()
    Object.assign(globalThis, previous)
  })
  return { window, container, root }
}

async function chooseFile(window, input, file) {
  Object.defineProperty(input, 'files', { configurable: true, value: [file] })
  await act(async () => { input.dispatchEvent(new window.Event('change', { bubbles: true })) })
}

test('the import dialog is translated, keeps its markup and translates import errors', async (t) => {
  const { window, container, root } = mount(t, async () => Response.json({
    mailbox: 'Arşiv', imported: 3, skipped_duplicates: 1, failed: 2,
    errors: [{ record: 4, message: 'bad header' }],
  }))
  await act(async () => {
    root.render(createElement(I18nextProvider, { i18n }, createElement(MailImportModal, { open: true, accountId: 7, onClose() {} })))
  })
  const dialog = container.querySelector('dialog')
  assert.equal(dialog.querySelector('h2').textContent, tr['Import mail'])
  assert.notEqual(tr['Import mail'], 'Import mail')
  assert.equal(dialog.querySelector('summary').textContent, tr['Export from Thunderbird or Apple Mail'])
  const apple = dialog.querySelectorAll('details li')[1]
  assert.equal(apple.querySelector('code').textContent, 'mbox')
  assert.ok(!apple.textContent.includes('{{file}}') && !apple.textContent.includes('\u0000'))
  assert.match(apple.textContent, /^Apple Mail — .*mbox/)
  const labels = [...dialog.querySelectorAll('label')].map((label) => label.textContent)
  assert.deepEqual(labels, [tr['Mail file (.mbox or .eml)'], tr['Target folder']])
  const buttons = [...dialog.querySelectorAll('.mail-import-modal__actions button')].map((button) => button.textContent)
  assert.deepEqual(buttons, [tr.Close, tr.Import])

  const input = dialog.querySelector('input[type=file]')
  const picker = dialog.querySelector('.settings-file-picker button')
  assert.equal(picker.textContent, tr.Select)
  assert.equal(input.tabIndex, -1)
  assert.equal(input.getAttribute('aria-hidden'), 'true')
  assert.equal(picker.type, 'button')
  let pickerOpened = false
  input.click = () => { pickerOpened = true }
  picker.click()
  assert.ok(pickerOpened)

  await chooseFile(window, input, new File(['x'], 'notes.zip'))
  const filename = dialog.querySelector('.settings-file-picker [aria-live]')
  assert.equal(filename.textContent, 'notes.zip')
  assert.equal(picker.getAttribute('aria-describedby'), filename.id)
  await act(async () => { dialog.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })) })
  assert.equal(dialog.querySelector('[role=alert]').textContent, tr['Choose an MBOX archive or an EML message.'])

  await chooseFile(window, input, new File(['Subject: Hi\n\nBody'], 'note.eml'))
  assert.equal(filename.textContent, 'note.eml')
  await act(async () => {
    dialog.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
  const status = dialog.querySelector('[role=status][aria-atomic]')
  assert.equal(status.querySelector('bdi').textContent, 'Arşiv')
  assert.equal(status.textContent, i18n.t('Folder {{folder}}: {{imported}} imported, {{duplicates}} duplicates skipped, {{failed}} failed.', {
    folder: 'Arşiv', imported: 3, duplicates: 1, failed: 2,
  }))
  const recordErrors = dialog.querySelectorAll('details')[1]
  assert.equal(recordErrors.querySelector('summary').textContent, tr['Record errors'])
  assert.equal(recordErrors.querySelector('li').textContent, i18n.t('Record {{record}}: {{message}}', { record: 4, message: 'bad header' }))
  assert.equal(recordErrors.querySelector('p').textContent, i18n.t('Showing the first {{count}} errors.', { count: 1 }))
})
