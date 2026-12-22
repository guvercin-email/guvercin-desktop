import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'

// React selects the input-event implementation when the DOM renderer loads.
const bootstrap = new JSDOM('')
Object.assign(globalThis, { window: bootstrap.window, document: bootstrap.window.document })
const { createRoot } = await import('react-dom/client')
delete globalThis.window
delete globalThis.document
bootstrap.window.close()

register('../../scripts/jsx-loader.mjs', import.meta.url)
register(
  `data:text/javascript,${encodeURIComponent(
    `export async function load(url, context, nextLoad) {
      if (url.endsWith('/src/i18n.js')) return { format: 'module', source: 'export const isRtlLanguage = () => false', shortCircuit: true }
      return nextLoad(url, context)
    }`,
  )}`,
)

const { OfflineSyncProvider } = await import('../context/OfflineSyncContext.jsx')
const { default: TodoSection } = await import('./TodoSection.jsx')

function setupDom(t, fetchImpl) {
  const { window } = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  const oldGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    sessionStorage: globalThis.sessionStorage,
    fetch: globalThis.fetch,
    HTMLElement: globalThis.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window,
    document: window.document,
    localStorage: window.localStorage,
    sessionStorage: window.sessionStorage,
    HTMLElement: window.HTMLElement,
    fetch: fetchImpl,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const rootEl = window.document.querySelector('#root')
  const root = createRoot(rootEl)
  const errors = []
  window.addEventListener('error', (event) => errors.push(event.error))
  t.after(() => {
    act(() => root.unmount())
    window.close()
    Object.assign(globalThis, oldGlobals)
    assert.deepEqual(errors, [], 'editor interactions should not throw DOM errors')
  })
  return { window, root, rootEl }
}

test('TodoSection requires confirmation before deleting a task from the editor', async (t) => {
  const deletedIds = []
  let confirmCalls = 0
  let confirmResult = false

  const { window, root, rootEl } = setupDom(t, async (url, init = {}) => {
    const s = String(url)
    const method = (init.method || 'GET').toUpperCase()
    if (s.includes('/api/tasks/1/lists')) {
      return new Response(JSON.stringify({
        lists: [{ listId: 1, name: 'Tasks', color: '#246bce', isDefault: true, count: 1 }],
        total: 1,
        today: 0,
        starred: 0,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (s.includes('/api/tasks/1/backend')) {
      return new Response(JSON.stringify({ backend: 'local' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (method === 'DELETE' && s.endsWith('/api/tasks/1/42')) {
      deletedIds.push(42)
      return new Response(JSON.stringify({ status: 'ok' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (/\/api\/tasks\/1(\?|$)/.test(s)) {
      return new Response(JSON.stringify([
        { id: 42, card: { listId: 1, title: 'Ship release', notes: '', due: '', hasDueTime: false, priority: 'none', completed: false, starred: false, subtasks: [] } },
      ]), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })

  Object.defineProperty(window, 'confirm', {
    configurable: true,
    value: () => {
      confirmCalls += 1
      return confirmResult
    },
  })

  await act(async () => {
    root.render(createElement(OfflineSyncProvider, null, createElement(TodoSection, { accountId: '1' })))
    await new Promise((r) => setTimeout(r, 30))
  })

  const taskBtn = Array.from(rootEl.querySelectorAll('button')).find((b) => b.textContent.includes('Ship release'))
  assert.ok(taskBtn, 'task row should render')

  await act(async () => {
    taskBtn.click()
    await new Promise((r) => setTimeout(r, 15))
  })

  const deleteBtn = Array.from(rootEl.querySelectorAll('button')).find((b) => b.textContent.includes('Delete task'))
  assert.ok(deleteBtn, 'editor should show Delete task button')

  // First click: user cancels confirmation -> must NOT delete
  confirmResult = false
  await act(async () => {
    deleteBtn.click()
    await new Promise((r) => setTimeout(r, 15))
  })
  assert.equal(confirmCalls, 1)
  assert.deepEqual(deletedIds, [])

  // Second click: user confirms -> deletes
  confirmResult = true
  await act(async () => {
    deleteBtn.click()
    await new Promise((r) => setTimeout(r, 25))
  })
  assert.equal(confirmCalls, 2)
  assert.deepEqual(deletedIds, [42])
})
