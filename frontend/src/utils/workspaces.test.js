import test from 'node:test'
import assert from 'node:assert/strict'
import {
  WORK_HOURS, WORKSPACE_STORAGE_KEY, addWorkspace, createWorkspaceState, dismissReturnDigest,
  endGatekeeper, gateNotification, isGatekeeperActive, isWorkspaceHidden, readWorkspaceState,
  returnDigest, saveWorkspaceState, selectWorkspace, setWorkspaceMembership, setWorkspaceSchedule,
  showWorkspaceForHour, startGatekeeper, visibleWorkspaceAccounts,
} from './workspaces.js'

// Monday, January 4 through Sunday, January 10, in the test runner's local zone.
const local = (day, hour, minute = 0) => new Date(2027, 0, day, hour, minute).getTime()
const now = local(4, 10)
const until = local(8, 10)
const accounts = [{ account_id: 1 }, { accountId: '2' }, { id: 'home' }, { id: 'new' }]
const visible = (state, time = now) => visibleWorkspaceAccounts(state, accounts, time)

function assigned() {
  let state = setWorkspaceMembership(createWorkspaceState(), 'work', '1', true)
  state = setWorkspaceMembership(state, 'work', 2, true)
  state = setWorkspaceMembership(state, 'personal', 2, true)
  return setWorkspaceMembership(state, 'personal', 'home', true)
}

test('All includes unassigned accounts, empty groups stay empty, membership is independent and immutable', () => {
  const initial = createWorkspaceState()
  assert.deepEqual(visible(initial), accounts)
  assert.deepEqual(visible(selectWorkspace(initial, 'work')), [])
  const state = assigned()
  assert.deepEqual(visible(selectWorkspace(state, 'work')), accounts.slice(0, 2))
  assert.deepEqual(visible(selectWorkspace(state, 'personal')), accounts.slice(1, 3))
  const changed = setWorkspaceMembership(state, 'work', accounts[1], false)
  assert.deepEqual(visible(selectWorkspace(changed, 'work')), [accounts[0]])
  assert.deepEqual(visible(selectWorkspace(changed, 'personal')), accounts.slice(1, 3))
  assert.deepEqual(setWorkspaceMembership(state, 'work', accounts[0], true), state)
  assert.deepEqual(state, assigned())
  assert.deepEqual(visible(changed, local(10, 21)), accounts)
})

test('custom groups can be selected, assigned, scheduled and persisted', () => {
  let state = addWorkspace(assigned(), 'team', 'Ekip')
  state = setWorkspaceMembership(state, 'team', accounts[2], true)
  state = selectWorkspace(state, 'team')
  state = setWorkspaceSchedule(state, 'team', { start: '08:30', end: '16:45' })
  assert.deepEqual(visible(state, local(5, 8, 29)), [])
  assert.deepEqual(visible(state, local(5, 8, 30)), [accounts[2]])
  assert.deepEqual(visible(state, local(5, 16, 45)), [])
  const store = storage()
  assert.equal(saveWorkspaceState(state, store), true)
  assert.deepEqual(readWorkspaceState(store), state)
  for (const id of ['all', 'work', 'personal', 'team', ' ', null, 9]) {
    assert.equal(addWorkspace(state, id, 'Duplicate'), state)
  }
  assert.equal(selectWorkspace(state, 'unknown'), state)
  assert.equal(setWorkspaceMembership(state, 'all', 1, true), state)
  assert.equal(setWorkspaceMembership(state, 'work', {}, true), state)
})

test('local hours are start-inclusive, end-exclusive, and hide even shared members on weekends', () => {
  const state = setWorkspaceSchedule(assigned(), 'work', WORK_HOURS)
  for (const time of [local(4, 8, 59), local(4, 18), local(8, 23), local(9, 12), local(10, 9)]) {
    assert.deepEqual(visible(state, time), accounts.slice(2))
    assert.deepEqual(visible(selectWorkspace(state, 'personal'), time), [accounts[2]])
    assert.deepEqual(visible(selectWorkspace(state, 'work'), time), [])
  }
  for (const time of [local(4, 9), local(8, 17, 59), local(11, 9)]) {
    assert.deepEqual(visible(state, time), accounts)
  }
})

test('an overnight shift belongs to its start day, including Friday into Saturday', () => {
  const state = setWorkspaceSchedule(assigned(), 'work', { start: '22:00', end: '06:00' })
  const work = state.groups[0]
  assert.equal(isWorkspaceHidden(work, local(4, 2)), true)
  assert.equal(isWorkspaceHidden(work, local(8, 22)), false)
  assert.equal(isWorkspaceHidden(work, local(9, 5, 59)), false)
  assert.equal(isWorkspaceHidden(work, local(9, 6)), true)
  assert.equal(isWorkspaceHidden(work, local(9, 22)), true)
})

test('show for an hour expires across midnight and changing the schedule clears it', () => {
  const start = local(8, 23, 30)
  const state = setWorkspaceSchedule(assigned(), 'work', WORK_HOURS)
  const shown = showWorkspaceForHour(state, 'work', start)
  assert.deepEqual(visible(shown, start + 3599999), accounts)
  assert.deepEqual(visible(shown, start + 3600000), accounts.slice(2))
  const off = setWorkspaceSchedule(shown, 'work', null)
  assert.deepEqual(visible(off, local(10, 8)), accounts)
  assert.deepEqual(setWorkspaceSchedule(off, 'work', WORK_HOURS), state)
})

test('invalid schedules and return times cannot change preferences or start a vacation', () => {
  const state = assigned()
  for (const start of ['9:00', '25:00', '12:60', '18:00', 9, null, ['09:00']]) {
    assert.equal(setWorkspaceSchedule(state, 'work', { start, end: '18:00' }), state)
  }
  for (const value of [now, now - 1, String(until), NaN, Infinity, 8.64e15 + 1, until + 0.1]) {
    assert.equal(startGatekeeper(state, value, now), state)
  }
})

test('VIP bypass requires a single exact normalized address and respects the structured address', () => {
  const state = startGatekeeper(assigned(), until, now)
  const vip = [' Boss@Example.org ', null, '']
  const route = (mail) => gateNotification(state, mail, vip, now)
  assert.deepEqual(route({ from: 'My Boss <BOSS@example.org>' }), { hold: false, state })
  assert.equal(route({ from: '"Boss, My" <boss@example.org>' }).hold, false)
  assert.equal(route({ address: 'boss@example.org' }).state, state)
  for (const from of [null, 'boss@example.org.evil', 'boss+tag@example.org',
    'boss@example.org <other@example.org>', 'Other <other@example.org>, <boss@example.org>',
    'Bad\n<boss@example.org>', 'BOSS']) {
    assert.equal(route({ from }).hold, true)
  }
  assert.equal(route({ address: 'other@example.org', from: 'boss@example.org' }).hold, true)
  assert.equal(gateNotification(state, { from: 'boss@example.org' }, [], now).hold, true)
  assert.deepEqual(state.gatekeeper.bySender, {})
})

function vacation() {
  let state = startGatekeeper(assigned(), until, now)
  for (const mail of [
    { from: 'Ada <Ada@example.org>', category: 'Bills', subject: 'private subject' },
    { address: 'ada@example.org', category: 'News', body: 'private body' },
    { sender: 'info@example.org', category: 'News' },
    { category: {} },
  ]) {
    const result = gateNotification(state, mail, [], now)
    assert.equal(result.hold, true)
    state = result.state
  }
  return state
}

test('return releases notifications at the exact timestamp and keeps a digest until dismissed', () => {
  const state = vacation()
  assert.equal(isGatekeeperActive(state, until - 1), true)
  assert.equal(returnDigest(state, until - 1), null)
  assert.equal(dismissReturnDigest(state, now), state)
  assert.equal(isGatekeeperActive(state, until), false)
  assert.deepEqual(gateNotification(state, {}, [], until), { hold: false, state })
  const digest = {
    total: 4,
    bySender: { 'ada@example.org': 2, 'info@example.org': 1, '': 1 },
    byCategory: { Bills: 1, News: 2, '': 1 },
  }
  assert.deepEqual(returnDigest(state, until), digest)
  assert.deepEqual(returnDigest(endGatekeeper(state), now), digest)
  assert.equal(returnDigest(dismissReturnDigest(state, until), until), null)
  assert.deepEqual(returnDigest(startGatekeeper(state, until + 1, now), until + 1), digest)
  assert.equal(returnDigest(startGatekeeper(state, until + 1, until), until + 1), null)
})

test('storage keeps only counts, including hostile category keys, across restart and expiry', () => {
  const store = storage()
  let state = vacation()
  for (const category of ['__proto__', 'constructor', 'toString', '__proto__']) {
    state = gateNotification(state, { category }, [], now).state
  }
  assert.equal(saveWorkspaceState(state, store), true)
  assert.doesNotMatch(store.getItem(WORKSPACE_STORAGE_KEY), /private|subject|body/)
  const saved = readWorkspaceState(store)
  assert.deepEqual(saved, state)
  const digest = returnDigest(saved, until)
  assert.equal(digest.total, 8)
  assert.equal(digest.byCategory.__proto__, 2)
  assert.equal(digest.byCategory.constructor, 1)
})

test('high cardinality categories are bounded without dropping notifications from the total', () => {
  let state = startGatekeeper(assigned(), until, now)
  for (let i = 0; i < 125; i++) {
    state = gateNotification(state, { category: String(i) }, [], now).state
  }
  assert.equal(returnDigest(state, until).total, 125)
  assert.equal(state.gatekeeper.byCategory[''], 25)
  assert.equal(saveWorkspaceState(state, storage()), true)
})

function storage(raw = null) {
  return {
    getItem(key) {
      assert.equal(key, WORKSPACE_STORAGE_KEY)
      return raw
    },
    setItem(key, value) {
      assert.equal(key, WORKSPACE_STORAGE_KEY)
      raw = value
    },
  }
}

test('corruption, forbidden storage and quota errors are non-fatal', () => {
  const blocked = {
    getItem() { throw new Error('blocked') },
    setItem() { throw new Error('quota') },
  }
  for (const store of [blocked, storage(), storage('{'), storage('[]'), storage('false')]) {
    assert.deepEqual(readWorkspaceState(store), createWorkspaceState())
  }
  assert.equal(saveWorkspaceState(vacation(), blocked), false)
})

test('reject malformed snapshots on both read and write without overwriting a good record', () => {
  const store = storage()
  saveWorkspaceState(assigned(), store)
  for (const mutate of [
    (s) => { s.activeId = 'missing' },
    (s) => { s.groups.pop() },
    (s) => { s.groups.push(s.groups[0]) },
    (s) => { s.groups[0].accountIds.push('1') },
    (s) => { s.groups[0].accountIds = [false] },
    (s) => { s.groups[0].schedule = { start: '09:00', end: '24:00' } },
    (s) => { s.groups[0].showUntil = -1 },
    (s) => { s.gatekeeper.until = String(until) },
    (s) => { s.gatekeeper.bySender = [] },
    (s) => { s.gatekeeper.byCategory.News = 9 },
    (s) => { s.gatekeeper.byCategory.News = -1 },
    (s) => { s.gatekeeper.byCategory.News = '2' },
    (s) => { s.gatekeeper.messages = ['private'] },
  ]) {
    const state = vacation()
    mutate(state)
    assert.deepEqual(readWorkspaceState(storage(JSON.stringify(state))), createWorkspaceState())
    assert.equal(saveWorkspaceState(state, store), false)
    assert.deepEqual(readWorkspaceState(store), assigned())
  }
})
