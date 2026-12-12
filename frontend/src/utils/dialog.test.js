import assert from 'node:assert/strict'
import test from 'node:test'
import {
  confirmDialog,
  finishPrompt,
  getActivePrompt,
  promptDialog,
  subscribeToPrompts,
} from './dialog.js'

test('confirmDialog uses browser confirmation outside Tauri', async (t) => {
  const confirm = t.mock.fn((message) => message === 'Keep draft?')
  const previousWindow = globalThis.window
  globalThis.window = { confirm }
  t.after(() => { globalThis.window = previousWindow })

  assert.equal(await confirmDialog('Keep draft?', 'Draft'), true)
  assert.equal(await confirmDialog('Delete draft?'), false)
  assert.deepEqual(confirm.mock.calls.map(({ arguments: args }) => args), [
    ['Keep draft?'], ['Delete draft?'],
  ])
})

test('confirmDialog waits for the native result in Tauri and passes the title', async (t) => {
  let onInvoke
  const nextInvocation = () => new Promise((resolve) => { onInvoke = resolve })
  const invoke = t.mock.fn(() => new Promise((resolve) => onInvoke(resolve)))
  const browserConfirm = t.mock.fn(() => true)
  const previousWindow = globalThis.window
  globalThis.window = { __TAURI_INTERNALS__: { invoke }, confirm: browserConfirm }
  t.after(() => { globalThis.window = previousWindow })

  const declineInvocation = nextInvocation()
  const declined = confirmDialog('Delete draft?', 'Draft')
  const decline = await declineInvocation
  assert.deepEqual(invoke.mock.calls[0].arguments.slice(0, 2), [
    'plugin:dialog|message',
    { message: 'Delete draft?', title: 'Draft', kind: undefined, buttons: 'OkCancel' },
  ])
  decline('Cancel')
  assert.equal(await declined, false)

  const acceptInvocation = nextInvocation()
  const accepted = confirmDialog('Keep draft?')
  const accept = await acceptInvocation
  accept('Ok')
  assert.equal(await accepted, true)
  assert.equal(browserConfirm.mock.callCount(), 0)
})

test('confirmDialog returns false when the Tauri dialog fails', async (t) => {
  const invoke = async () => { throw new Error('Dialog permission denied') }
  const browserConfirm = t.mock.fn(() => true)
  const previousWindow = globalThis.window
  globalThis.window = { __TAURI_INTERNALS__: { invoke }, confirm: browserConfirm }
  t.after(() => { globalThis.window = previousWindow })
  t.mock.method(console, 'error', () => {})

  assert.equal(await confirmDialog('Delete draft?'), false)
  assert.equal(browserConfirm.mock.callCount(), 0)
})

test('promptDialog queues requests and distinguishes cancellation from empty input', async (t) => {
  const listener = t.mock.fn()
  t.after(subscribeToPrompts(listener))

  const labels = promptDialog('Labels', 'first, second')
  const folder = promptDialog('Folder name')
  const { id, message, defaultValue } = getActivePrompt()
  assert.equal(message, 'Labels')
  assert.equal(defaultValue, 'first, second')
  assert.equal(listener.mock.callCount(), 1)

  finishPrompt(id, '')
  assert.equal(await labels, '')
  const next = getActivePrompt()
  assert.equal(next.message, 'Folder name')
  assert.equal(next.defaultValue, '')

  finishPrompt(id, 'stale answer')
  assert.equal(getActivePrompt(), next)
  finishPrompt(next.id, null)
  assert.equal(await folder, null)
  assert.equal(getActivePrompt(), null)
  assert.equal(listener.mock.callCount(), 3)
})
