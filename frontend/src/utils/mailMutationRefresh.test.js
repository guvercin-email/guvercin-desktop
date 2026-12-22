import assert from 'node:assert/strict'
import { test } from 'node:test'
import { refreshAfterMailMutation } from './mailMutationRefresh.js'

function setup({ accountId = '7', selected = 'INBOX', searching = false } = {}) {
  const state = { accountId, selected, searching, counts: 0, reloads: [] }
  const options = (overrides = {}) => ({
    accountId: '7',
    currentAccountId: () => state.accountId,
    selectedFolder: () => state.selected,
    isSearching: () => state.searching,
    fetchCounts: async () => { state.counts += 1 },
    reloadFolder: async (folder) => { state.reloads.push(folder) },
    ...overrides,
  })
  return { state, options }
}

test('a queued bulk action refreshes the sidebar counts at once', async () => {
  const { state, options } = setup()
  await refreshAfterMailMutation(options({ mailboxes: ['INBOX', 'Archive'] }))
  assert.equal(state.counts, 1)
  assert.deepEqual(state.reloads, ['INBOX'])
})

test('the open destination folder is reloaded again once the queue flush settles', async () => {
  const { state, options } = setup({ selected: 'Archive' })
  let finishFlush
  const flush = new Promise((resolve) => { finishFlush = resolve })
  const done = refreshAfterMailMutation(options({ mailboxes: ['INBOX', 'Archive'], pendingFlushes: new Set([flush]) }))
  assert.equal(state.counts, 1)
  assert.deepEqual(state.reloads, ['Archive'])
  finishFlush()
  await done
  assert.equal(state.counts, 2)
  assert.deepEqual(state.reloads, ['Archive', 'Archive'])
})

test('a failed flush still refreshes the counts', async () => {
  const { state, options } = setup()
  await refreshAfterMailMutation(options({ mailboxes: ['INBOX'], pendingFlushes: [Promise.reject(new Error('offline'))] }))
  assert.equal(state.counts, 2)
})

test('folders the action did not touch are left alone, and so are search results', async () => {
  const { state, options } = setup({ selected: 'Projects' })
  await refreshAfterMailMutation(options({ mailboxes: ['INBOX', 'Trash'] }))
  assert.deepEqual(state.reloads, [])
  state.selected = 'inbox'
  state.searching = true
  await refreshAfterMailMutation(options({ mailboxes: ['INBOX'] }))
  assert.deepEqual(state.reloads, [])
  state.searching = false
  // Mailbox names are compared like IMAP does for INBOX.
  await refreshAfterMailMutation(options({ mailboxes: ['INBOX'] }))
  assert.deepEqual(state.reloads, ['inbox'])
})

test('nothing is refreshed for an account the user has since left', async () => {
  const { state, options } = setup()
  let finishFlush
  const flush = new Promise((resolve) => { finishFlush = resolve })
  const done = refreshAfterMailMutation(options({ mailboxes: ['INBOX'], pendingFlushes: [flush] }))
  assert.equal(state.counts, 1)
  state.accountId = '8'
  finishFlush()
  await done
  assert.equal(state.counts, 1)
  assert.deepEqual(state.reloads, ['INBOX'])
})
