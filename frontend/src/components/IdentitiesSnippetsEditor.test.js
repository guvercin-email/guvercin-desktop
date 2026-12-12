import assert from 'node:assert/strict'
import { register } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { act, createElement } from 'react'

const bootstrap = new JSDOM('')
Object.assign(globalThis, { window: bootstrap.window, document: bootstrap.window.document })
const { createRoot } = await import('react-dom/client')
delete globalThis.window
delete globalThis.document
bootstrap.window.close()

register('../../scripts/jsx-loader.mjs', import.meta.url)
const { default: Editor } = await import('./IdentitiesSnippetsEditor.jsx')
const i18n = createInstance()
await i18n.init({ lng: 'en', resources: { en: { translation: {} } } })

const signature = { id: 8, kind: 'signature', name: 'Work signature', subject: '', plain: 'Regards', html: '<p>Regards</p>', shortcut: 'sig' }
const template = { id: 9, kind: 'template', name: 'Follow-up', subject: 'Following up', plain: 'Hello', html: '<p>Hello</p>', shortcut: 'follow' }
const identity = { id: 3, address: 'alias@example.com', display_name: 'Alias', reply_to: null, signature_id: 8, is_default: true }

async function mount(t) {
  const { window } = new JSDOM('<div id="root"></div>')
  const old = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const calls = []
  const messages = []
  let confirmed = false
  Object.assign(window, {
    confirm: (message) => {
      messages.push(message)
      return confirmed
    },
  })
  let identities = [identity]
  let snippets = [signature, template]
  globalThis.fetch = async (url, options) => {
    const { pathname } = new URL(url)
    const [resource, account, id] = pathname.split('/').slice(2)
    const body = options.body && JSON.parse(options.body)
    calls.push({ method: options.method, pathname, body })
    if (options.method === 'GET') {
      return Response.json(account === '7' ? (resource === 'identities' ? identities : snippets) : [])
    }
    if (resource === 'identities' && options.method === 'POST') {
      const item = { ...body, id: 4 }
      identities = [...identities, item]
      return Response.json(item)
    }
    if (resource === 'snippets' && options.method === 'POST') {
      const item = { ...body, id: 10 }
      snippets = [...snippets, item]
      return Response.json(item)
    }
    if (resource === 'snippets' && options.method === 'PUT') {
      const item = { ...body, id: Number(id) }
      snippets = snippets.map((snippet) => snippet.id === item.id ? item : snippet)
      return Response.json(item)
    }
    if (resource === 'snippets' && options.method === 'DELETE') {
      snippets = snippets.filter((snippet) => snippet.id !== Number(id))
      identities = identities.map((sender) => sender.signature_id === Number(id) ? { ...sender, signature_id: null } : sender)
      return Response.json({ status: 'ok' })
    }
    throw new Error(`Unexpected request: ${options.method} ${pathname}`)
  }
  const root = createRoot(window.document.querySelector('#root'))
  t.after(() => {
    act(() => root.unmount())
    window.close()
    Object.assign(globalThis, old)
  })

  const render = (accountId) => act(async () => root.render(createElement(I18nextProvider, { i18n }, createElement(Editor, { accountId }))))
  const click = (label, within = window.document) => act(async () => {
    const button = [...within.querySelectorAll('button')].find((item) => item.textContent.trim() === label)
    assert.ok(button, label)
    button.click()
  })
  const input = (name, value) => act(async () => {
    const element = window.document.querySelector(`[name="${name}"]`)
    assert.ok(element, name)
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value').set.call(element, value)
    element.dispatchEvent(new window.Event(element.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })
  const row = (text) => [...window.document.querySelectorAll('.ise-list li')].find((item) => item.textContent.includes(text))
  await render(7)
  return { calls, messages, click, input, row, render, confirm: () => { confirmed = true } }
}

test('creates an account identity and only offers signatures for assignment', async (t) => {
  const { calls, click, input, row } = await mount(t)
  await click('Add sender identity')
  const options = [...document.querySelector('[name="signature_id"]').options].map((option) => option.value)
  assert.deepEqual(options, ['', '8'])
  await input('address', 'writer@example.com')
  await input('display_name', 'Writer')
  await input('reply_to', 'replies@example.com')
  await input('signature_id', '8')
  await click('Save')
  assert.deepEqual(calls.find(({ method }) => method === 'POST'), {
    method: 'POST', pathname: '/api/identities/7',
    body: { address: 'writer@example.com', display_name: 'Writer', reply_to: 'replies@example.com', signature_id: 8, is_default: false },
  })
  assert.match(row('writer@example.com').textContent, /Work signature/)
})

test('creates a signature with plain text, HTML source, and a shortcut', async (t) => {
  const { calls, click, input, row } = await mount(t)
  await click('Add signature')
  assert.equal(document.querySelector('[name="subject"]'), null)
  await input('name', 'Personal')
  await input('plain', 'Thanks')
  await input('html', '<p>Thanks</p>')
  await input('shortcut', 'personal')
  await click('Save')
  assert.deepEqual(calls.find(({ method }) => method === 'POST'), {
    method: 'POST', pathname: '/api/snippets/7',
    body: { kind: 'signature', name: 'Personal', subject: '', plain: 'Thanks', html: '<p>Thanks</p>', shortcut: 'personal' },
  })
  assert.match(row('Personal').textContent, /Signature/)
})

test('replaces a template with all stored fields', async (t) => {
  const { calls, click, input, row } = await mount(t)
  await click('Edit', row('Follow-up'))
  await input('subject', 'Checking in')
  await click('Save')
  const { id, ...body } = template
  assert.deepEqual(calls.find(({ method }) => method === 'PUT'), {
    method: 'PUT', pathname: `/api/snippets/7/${id}`, body: { ...body, subject: 'Checking in' },
  })
})

test('confirms deletion and reloads dependent identities, then isolates the next account', async (t) => {
  const { calls, messages, click, row, render, confirm } = await mount(t)
  const signatureRow = () => [...document.querySelectorAll('.ise-list li')]
    .find((item) => item.querySelector('strong')?.textContent === 'Work signature')
  await click('Delete', signatureRow())
  assert.match(messages[0], /Work signature/)
  assert.equal(calls.some(({ method }) => method === 'DELETE'), false)
  confirm()
  await click('Delete', signatureRow())
  assert.equal(calls.find(({ method }) => method === 'DELETE').pathname, '/api/snippets/7/8')
  assert.doesNotMatch(row('alias@example.com').textContent, /Work signature/)
  assert.equal(signatureRow(), undefined)
  await render(12)
  assert.equal(row('alias@example.com'), undefined)
  assert.ok(calls.some(({ pathname }) => pathname === '/api/identities/12'))
})
