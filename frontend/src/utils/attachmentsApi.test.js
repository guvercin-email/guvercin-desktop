import assert from 'node:assert/strict'
import test from 'node:test'
import { attachmentPath, downloadAttachment, listAttachments } from './attachmentsApi.js'

test('lists attachments with literal filters and pagination', async (t) => {
  const { signal } = new AbortController()
  const page = { attachments: [{ filename: 'İş%_ &.pdf' }], next_offset: 4 }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { pathname, searchParams } = new URL(url)
    assert.equal(pathname, '/api/offline/42/attachments')
    assert.deepEqual(Object.fromEntries(searchParams), {
      category: 'documents',
      limit: '2',
      offset: '2',
      search: 'İş%_ &',
      sender: 'name+tag@example.com',
      min_size: '0',
    })
    assert.equal(options.signal, signal)
    assert.equal(options.cache, 'no-store')
    return Response.json(page)
  })
  assert.deepEqual(await listAttachments(42, {
    category: 'documents', search: 'İş%_ &', sender: 'name+tag@example.com',
    minSize: 0, limit: 2, offset: 2, signal,
  }), page)
})

test('surfaces backend errors when listing attachments', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json(
    { message: 'Account not found' }, { status: 400 },
  ))
  await assert.rejects(listAttachments(42), /Account not found/)
})

test('uses the cached attachment download endpoint with mailbox and generation', async (t) => {
  const attachment = {
    account_id: 42, mailbox: 'Arşiv & işler', uid: '12', uid_validity: 7,
    attachment_id: '3', filename: 'İş.pdf',
  }
  const path = '/api/offline/42/local-content/12/attachments/3?mailbox=Ar%C5%9Fiv+%26+i%C5%9Fler&uid_validity=7'
  assert.equal(attachmentPath(attachment), path)

  let fetched = false
  t.mock.method(globalThis, 'fetch', async (url) => {
    fetched = true
    assert.equal(new URL(url).pathname + new URL(url).search, path)
    return new Response(null, { status: 404 })
  })
  await assert.rejects(downloadAttachment(attachment), /Download failed \(404\)/)
  assert.equal(fetched, true)
})

test('the hub switches layouts, pages attachments and opens the source message', async (t) => {
  const { register } = await import('node:module')
  const { JSDOM } = await import('jsdom')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  register('../../scripts/jsx-loader.mjs', import.meta.url)
  const { default: AttachmentsHub } = await import('../components/AttachmentsHub.jsx')

  const { window } = new JSDOM('<div id="root"></div>')
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const container = window.document.getElementById('root')
  const root = createRoot(container)
  t.after(() => {
    act(() => root.unmount())
    window.close()
    Object.assign(globalThis, previous)
  })

  const attachment = {
    account_id: 42, mailbox: 'Archive', uid: '5', uid_validity: 7, attachment_id: '1',
    category: 'documents', filename: 'İş%_.pdf', content_type: 'application/pdf',
    subject: 'Invoice', sender_name: 'Çağrı', size_bytes: 1024,
  }
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url) => {
    const params = new URL(url).searchParams
    calls.push(Object.fromEntries(params))
    return Response.json({
      attachments: [attachment],
      next_offset: params.get('offset') === '0' ? 50 : null,
    })
  })

  let opened
  await act(async () => root.render(createElement(AttachmentsHub, {
    accountId: 42, onOpenMessage: (row) => { opened = row },
  })))
  const click = (name) => act(async () => {
    const button = [...container.querySelectorAll('button')].find((item) => item.textContent === name)
    assert.ok(button, `Missing ${name} button`)
    button.click()
  })

  assert.ok(container.querySelector('.attachments-hub__items--gallery'))
  assert.match(container.textContent, /İş%_.pdf.*1 KiB/)
  await click('List')
  assert.ok(container.querySelector('.attachments-hub__items--list'))
  await click('Documents')
  assert.equal(calls.at(-1).category, 'documents')
  await click('Next')
  assert.equal(calls.at(-1).offset, '50')
  await click('Open message')
  assert.deepEqual(opened, attachment)
})
