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

test('the migration wizard translates source instructions and import results', async (t) => {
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
  const sourceCards = [...dialog.querySelectorAll('button[aria-pressed]')]
  assert.deepEqual(sourceCards.map((button) => button.textContent), ['Thunderbird', 'Apple Mail', 'Gmail Takeout', 'Outlook / Proton EML'])
  assert.equal(sourceCards[0].getAttribute('aria-pressed'), 'true')
  assert.ok(dialog.querySelector('ol').textContent.includes(tr['Choose the exported MBOX file.']))
  const guidance = [
    'In Mail, choose Mailbox → Export Mailbox.',
    'Export Gmail from Google Takeout and extract the download.',
    'Save a message as EML in Outlook or export mail with the Proton Mail Export Tool.',
  ]
  for (const [index, key] of guidance.entries()) {
    const card = sourceCards[index + 1]
    await act(async () => card.click())
    assert.equal(dialog.querySelector('button[aria-pressed="true"]'), card)
    assert.equal(dialog.querySelector('ol li').textContent, tr[key])
  }
  await act(async () => sourceCards[1].click())
  const apple = dialog.querySelectorAll('ol li')[1]
  assert.equal(apple.querySelector('code').textContent, 'mbox')
  assert.ok(!apple.textContent.includes('{{file}}') && !apple.textContent.includes('\u0000'))
  assert.equal(apple.textContent, i18n.t('Open the exported package and choose the file named {{file}}.', { file: 'mbox' }))
  assert.equal(dialog.querySelector('.mail-import-modal__badge').textContent,
    tr['MBOX keeps read status, stars, and Gmail labels when available.'])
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
  const recordErrors = dialog.querySelector('details')
  assert.equal(recordErrors.querySelector('summary').textContent, tr['Record errors'])
  assert.equal(recordErrors.querySelector('li').textContent, i18n.t('Record {{record}}: {{message}}', { record: 4, message: 'bad header' }))
  assert.equal(recordErrors.querySelector('p').textContent, i18n.t('Showing the first {{count}} errors.', { count: 1 }))
})

test('dropping mail uses the same single-file import and locks the dropzone until it completes', async (t) => {
  let finishImport
  const calls = []
  const { window, container, root } = mount(t, (url, options) => {
    calls.push({ url, ...options })
    return new Promise((resolve) => { finishImport = resolve })
  })
  await act(async () => {
    root.render(createElement(I18nextProvider, { i18n }, createElement(MailImportModal, { open: true, accountId: 7, onClose() {} })))
  })
  const dropzone = container.querySelector('.mail-import-modal__dropzone')
  function dispatchDrag(type, files = []) {
    const event = new window.Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'dataTransfer', { value: { files, types: ['Files'] } })
    dropzone.dispatchEvent(event)
    return event
  }

  await act(async () => dispatchDrag('dragenter'))
  assert.equal(dropzone.dataset.dragging, 'true')
  await act(async () => dispatchDrag('dragleave'))
  assert.equal(dropzone.dataset.dragging, 'false')

  const file = new File(['From sender Tue Jan 1 09:00:00 2019\nSubject: Hi\n\nBody'], 'Archive.mbox')
  const otherFile = new File(['Subject: Hi\n\nBody'], 'note.eml')
  await act(async () => dispatchDrag('drop', [file, otherFile]))
  assert.equal(container.querySelector('[role=alert]').textContent, tr['Choose an MBOX archive or an EML message.'])
  assert.ok(container.querySelector('button[type=submit]').disabled)

  await act(async () => dispatchDrag('drop', [file]))
  const filename = dropzone.querySelector('[aria-live]')
  assert.equal(filename.textContent, file.name)
  await act(async () => container.querySelector('button[type=submit]').click())
  assert.ok(container.querySelector('progress'))
  assert.equal(container.querySelector('[role=status]').textContent, tr['Importing mail…'])
  await act(async () => dispatchDrag('drop', [otherFile]))
  assert.equal(filename.textContent, file.name)
  assert.equal(calls.length, 1)
  assert.equal(new URL(calls[0].url).pathname, '/api/offline/7/import/mbox')
  assert.equal(calls[0].body, file)

  await act(async () => finishImport(Response.json({ mailbox: 'Imported', imported: 1 })))
  assert.equal(container.querySelector('progress'), null)
  assert.equal(container.querySelector('[role=status] bdi').textContent, 'Imported')
})
