import assert from 'node:assert/strict'
import test from 'node:test'
import { clearCompleted, completedTaskIds } from './todoApi.js'

test('completedTaskIds returns only completed visible task ids', () => {
  const recs = [
    { id: 1, card: { completed: true } },
    { id: 2, card: { completed: false } },
    { id: 3, card: { completed: true } },
  ]
  assert.deepEqual(completedTaskIds(recs), [1, 3])
})

test('clearCompleted sends explicit task_ids and no list/account-wide scope', async (t) => {
  const previous = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), body: opts.body })
    return new Response(JSON.stringify({ status: 'success', removed: 2 }), { status: 200 })
  }
  t.after(() => { globalThis.fetch = previous })
  await clearCompleted(7, [1, 3])
  assert.equal(calls.length, 1)
  assert.deepEqual(JSON.parse(calls[0].body), { task_ids: [1, 3] })
})

test('clearCompleted with no ids makes no request', async (t) => {
  const previous = globalThis.fetch
  let called = false
  globalThis.fetch = async () => { called = true; return new Response('{}') }
  t.after(() => { globalThis.fetch = previous })
  await clearCompleted(7, [])
  assert.equal(called, false)
})
