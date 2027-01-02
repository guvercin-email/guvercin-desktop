// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import PrivateNoteCard from '../components/PrivateNoteCard.jsx'
import { clearAccountPrivateNotes, getPrivateNote, savePrivateNote } from '../utils/privateNotes.js'
import { buildDraftSavePayload } from '../utils/compose.js'
import { queueComposeSend } from '../utils/composeSend.js'
import { buildFallbackEmlContent, buildMailHtmlDocument, buildMailPlainText } from '../utils/mailExport.js'
import { button, changeValue, click, render } from './render.jsx'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: key => key }) }))

const source = Object.freeze({ accountId: '7', mailbox: 'INBOX', uid: '42', uidValidity: 3 })
const toggle = () => document.querySelector('button[aria-expanded]')
const field = () => document.querySelector('textarea')
const expand = () => act(async () => toggle().click())
const type = text => act(async () => changeValue(field(), text))
const press = (key, options) => act(async () => {
  field().dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, ...options }))
})

afterEach(async () => {
  await act(async () => {
    clearAccountPrivateNotes('7')
    clearAccountPrivateNotes('8')
  })
})

test('labelled disclosure, focus, plain text preview, cancel and delete', async () => {
  await render(<div dir="rtl"><PrivateNoteCard {...source} /></div>)
  const panel = document.getElementById(toggle().getAttribute('aria-controls'))
  expect(toggle().getAttribute('aria-expanded')).toBe('false')
  expect(panel.hidden).toBe(true)
  expect(field()).toBeNull()
  expect(toggle().textContent).toContain('Local only — never sent or forwarded')
  expect(toggle().textContent).toContain('Private note')
  await expand()
  expect(panel.hidden).toBe(false)
  expect(document.activeElement).toBe(field())
  expect(document.getElementById(field().getAttribute('aria-labelledby')).textContent).toBe('Private note')
  expect(field().dir).toBe('auto')
  expect(field().getAttribute('spellcheck')).toBe('false')
  expect(field().getAttribute('autocomplete')).toBe('off')
  expect(panel.textContent).toContain('reload or close')
  expect(panel.textContent).not.toContain('Delete')
  expect(button('Save').disabled).toBe(true)
  const text = 'سري\n<img src=x onerror=alert(1)> ' + '🕊'.repeat(100)
  await type(text)
  await click('Save')
  expect(getPrivateNote(source).text).toBe(text)
  expect(document.activeElement).toBe(toggle())
  expect(panel.hidden).toBe(true)
  expect(document.querySelector('[role=status]').textContent).toBe('Private note saved.')
  const preview = toggle().querySelector('bdi')
  expect(preview.dir).toBe('auto')
  expect(preview.textContent).toContain('سري <img')
  expect(Array.from(preview.textContent)).toHaveLength(91)
  expect(document.querySelector('img')).toBeNull()
  await expand()
  expect(field().value).toBe(text)
  await type('discard')
  await click('Cancel')
  await expand()
  expect(field().value).toBe(text)
  await click('Delete')
  expect(getPrivateNote(source)).toBeNull()
  expect(toggle().querySelector('bdi')).toBeNull()
  expect(document.activeElement).toBe(toggle())
  expect(document.querySelector('[role=status]').textContent).toBe('Private note deleted.')
})

test('counter, limit and save shortcuts agree on Unicode length', async () => {
  await render(<PrivateNoteCard {...source} />)
  await expand()
  await type('   ')
  expect(button('Save').disabled).toBe(true)
  const maximum = '🕊'.repeat(4000)
  await type(maximum + 'a')
  expect(document.body.textContent).toContain('4001 / 4000')
  expect(document.querySelector('[role=alert]').textContent).toContain('character limit')
  expect(field().getAttribute('aria-invalid')).toBe('true')
  expect(button('Save').disabled).toBe(true)
  await press('Enter', { ctrlKey: true })
  expect(getPrivateNote(source)).toBeNull()
  await type(maximum)
  expect(document.querySelector('[role=alert]')).toBeNull()
  expect(document.body.textContent).toContain('4000 / 4000')
  expect(button('Save').disabled).toBe(false)
  await press('Enter', { ctrlKey: true })
  expect(getPrivateNote(source).text).toBe(maximum)
})

test('editor isolates shortcuts, ignores IME composition and restores focus on Escape', async () => {
  const readerShortcut = vi.fn()
  await render(<div onKeyDown={readerShortcut}><PrivateNoteCard {...source} /></div>)
  await expand()
  await type('draft')
  await press('Enter', { metaKey: true, isComposing: true })
  await press('Enter')
  expect(getPrivateNote(source)).toBeNull()
  await press('Escape')
  expect(document.activeElement).toBe(toggle())
  await expand()
  expect(field().value).toBe('')
  await type('saved')
  await press('Enter', { metaKey: true })
  expect(getPrivateNote(source).text).toBe('saved')
  expect(readerShortcut).not.toHaveBeenCalled()
})

test('switches and keyring locks discard drafts before revealing any other source', async () => {
  savePrivateNote(source, 'original')
  for (const change of [{ accountId: '8' }, { uid: '43' }, { mailbox: 'Archive' }, { uidValidity: 4 }]) {
    await render(<PrivateNoteCard {...source} />)
    await expand()
    expect(field().value).toBe('original')
    await type('sensitive draft')
    await render(<PrivateNoteCard {...source} {...change} />)
    expect(field()).toBeNull()
    expect(document.body.textContent).not.toContain('original')
    await expand()
    expect(field().value).toBe('')
  }
  await render(<PrivateNoteCard {...source} />)
  await expand()
  await type('sensitive draft')
  await render(<PrivateNoteCard {...source} keyringBlocked />)
  expect(document.body.textContent).toBe('')
  await render(<PrivateNoteCard {...source} />)
  await expand()
  expect(field().value).toBe('original')
  for (const invalid of [{ uidValidity: undefined }, { uidValidity: 0 }, { currentUidValidity: 4 }, { uid_validity: 4 }]) {
    await render(<PrivateNoteCard {...source} {...invalid} />)
    expect(toggle()).toBeNull()
    expect(document.body.textContent).toBe('')
  }
})

test('account cleanup removes previews and unsaved drafts, even when collapsed', async () => {
  await render(<PrivateNoteCard {...source} />)
  await expand()
  await type('unsaved')
  await expand()
  await act(async () => { clearAccountPrivateNotes(8) })
  await expand()
  expect(field().value).toBe('unsaved')
  await expand()
  await act(async () => { clearAccountPrivateNotes(7) })
  await expand()
  expect(field().value).toBe('')
  await type('saved')
  await click('Save')
  await act(async () => { clearAccountPrivateNotes(7) })
  expect(document.body.textContent).not.toContain('saved')
})

test('another editor cannot silently overwrite local changes', async () => {
  savePrivateNote(source, 'old')
  await render(<PrivateNoteCard {...source} />)
  await expand()
  await type('local')
  await act(async () => { savePrivateNote(source, 'newer') })
  expect(document.querySelector('[role=alert]').textContent).toContain('changed elsewhere')
  expect(document.querySelector('p').textContent).toBe('newer')
  expect(field().value).toBe('local')
  expect(button('Save').disabled).toBe(true)
  expect(button('Delete').disabled).toBe(true)
  await press('Enter', { metaKey: true })
  expect(getPrivateNote(source).text).toBe('newer')
  await click('Cancel')
  await expand()
  expect(field().value).toBe('newer')
})

test('saved text stays out of storage, network, draft, reply, forward and mail export payloads', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const canary = 'PRIVATE-ONLY-7b450'
  const mail = Object.freeze({ ...source, subject: 'Proposal', messageId: '<42@example.test>' })
  const body = Object.freeze({ plain_body: 'Public text', html_body: '<p>Public text</p>' })
  await render(<form><PrivateNoteCard {...mail} /><article>{body.plain_body}</article></form>)
  await expand()
  await type(canary)
  expect([...new FormData(document.querySelector('form'))]).toHaveLength(0)
  await click('Save')
  expect(toggle().textContent).toContain(canary)
  expect(toggle().closest('[data-html2canvas-ignore]')).not.toBeNull()
  expect(document.querySelector('article').textContent).toBe(body.plain_body)
  const outputs = [
    buildMailPlainText(mail, body),
    buildMailHtmlDocument(mail, body),
    buildFallbackEmlContent(mail, body),
  ]
  const queueAction = vi.fn()
  for (const format of ['plain', 'html']) {
    for (const context of [{ replyContext: mail }, { forwardTargets: [mail] }]) {
      const draft = {
        ...context, format, to: 'to@example.test', plainBody: body.plain_body, htmlBody: body.html_body,
      }
      outputs.push(JSON.stringify(buildDraftSavePayload(draft)))
      await queueComposeSend({ draft, queueAction })
    }
  }
  expect(queueAction.mock.calls.map(([action]) => action)).toEqual(['send', 'forward', 'send', 'forward'])
  for (const call of queueAction.mock.calls) outputs.push(JSON.stringify(call))
  for (const output of outputs) {
    expect(output).toContain(body.plain_body)
    expect(output).not.toContain(canary)
  }
  expect(fetch).not.toHaveBeenCalled()
  expect(localStorage.length).toBe(0)
  expect(sessionStorage.length).toBe(0)
})
