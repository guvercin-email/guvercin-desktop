import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildKanban, loadInProgressIds, moveKanbanTask, saveInProgressIds, taskDueDate,
} from './taskKanban.js'

function task(id, card = {}) {
  return Object.freeze({ id, card: Object.freeze({ completed: false, priority: 'none', ...card }) })
}

test('empty lists still expose all three columns and counts', () => {
  assert.deepEqual(buildKanban([]), {
    columns: { todo: [], in_progress: [], done: [] },
    counts: { todo: 0, in_progress: 0, done: 0 },
    wipWarning: false,
  })
})

test('completion takes precedence over local progress and stale IDs do not affect counts', () => {
  const a = task(1)
  const b = task(2)
  const c = task(3, { completed: true })
  const { columns, counts } = buildKanban([a, b, c, null, {}, task(null)], {
    inProgressIds: ['2', 2, 3, 400],
  })
  assert.deepEqual(columns, { todo: [a], in_progress: [b], done: [c] })
  assert.deepEqual(counts, { todo: 1, in_progress: 1, done: 1 })
})

for (const [from, target, toggleComplete] of [
  ['todo', 'in_progress', false],
  ['in_progress', 'todo', false],
  ['in_progress', 'done', true],
  ['done', 'in_progress', true],
  ['todo', 'done', true],
  ['done', 'todo', true],
]) {
  test(`move ${from} to ${target} preserves filtered-out IDs and the original recurring record`, () => {
    const record = task(8, { completed: from === 'done', recurrence: 'daily' })
    const ids = Object.freeze(from === 'todo' ? ['25'] : ['25', '8'])
    const change = moveKanbanTask(record, target, ids)
    assert.deepEqual(change, {
      inProgressIds: target === 'in_progress' ? ['25', '8'] : ['25'],
      toggleComplete,
    })
    const updated = toggleComplete ? task(8, { completed: !record.card.completed }) : record
    assert.deepEqual(buildKanban([updated], change).columns[target], [updated])
  })
}

test('invalid moves and drops in the same column are ignored', () => {
  assert.equal(moveKanbanTask(task(4), 'waiting'), null)
  assert.equal(moveKanbanTask(null, 'done'), null)
  assert.equal(moveKanbanTask(task(4), 'todo'), null)
  assert.equal(moveKanbanTask(task(4), 'in_progress', ['4']), null)
  assert.equal(moveKanbanTask(task(4, { completed: true }), 'done', ['4']), null)
})

test('priority sorts highest first, breaking ties by date without disturbing equal or undated items', () => {
  const records = Object.freeze([
    task(8), task(1, { priority: 'low' }), task(2, { priority: 'high' }),
    task(3, { priority: 'medium' }), task(4, { priority: 'high', due: '2027-03-12' }),
    task(5, { priority: 'high', due: '2027-03-11' }), task(6),
  ])
  assert.deepEqual(buildKanban(records).columns.todo.map((r) => r.id), [5, 4, 2, 3, 1, 8, 6])
})

test('due date order applies within every column with local times and invalid dates last', () => {
  const records = [
    task(1, { due: 'bad' }), task(2, { due: '2027-04-20T13:00', priority: 'high' }),
    task(3, { due: '2027-04-20T09:00' }), task(4), task(5, { dueDate: '2027-04-20' }),
    task(6, { completed: true }), task(7, { completed: true, due: '2027-04-19' }),
  ]
  const { columns } = buildKanban(records, { sortBy: 'dueDate', inProgressIds: [4, 5] })
  assert.deepEqual(columns.todo.map((r) => r.id), [3, 2, 1])
  assert.deepEqual(columns.in_progress.map((r) => r.id), [5, 4])
  assert.deepEqual(columns.done.map((r) => r.id), [7, 6])
  assert.deepEqual(taskDueDate(records[4].card), new Date(2027, 3, 20))
})

test('WIP warning counts visible, unfinished tasks only and is optional', () => {
  const tasks = Array.from({ length: 6 }, (_, i) => task(i))
  const inProgressIds = tasks.map((r) => r.id)
  assert.equal(buildKanban(tasks.slice(1), { inProgressIds }).wipWarning, false)
  assert.equal(buildKanban(tasks, { inProgressIds }).wipWarning, true)
  assert.equal(buildKanban(tasks, { inProgressIds, showWipWarning: false }).wipWarning, false)
})

function stubStorage(t, storage) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original)
    else delete globalThis.localStorage
  })
}

test('storage is per account, deduplicates IDs, and ignores unscoped writes', (t) => {
  const data = new Map()
  stubStorage(t, { getItem: (key) => data.get(key), setItem: (key, value) => data.set(key, value) })
  saveInProgressIds(1, [2, '2', 'a'])
  saveInProgressIds('12', [4])
  saveInProgressIds(null, [3])
  saveInProgressIds(' ', [5])
  assert.deepEqual([...data.values()], ['["2","a"]', '["4"]'])
  assert.deepEqual(loadInProgressIds('1'), ['2', 'a'])
  assert.deepEqual(loadInProgressIds(12), ['4'])
  assert.deepEqual(loadInProgressIds(null), [])
})

test('corrupt, unusable and blocked storage is safe', (t) => {
  let raw
  stubStorage(t, {
    getItem() {
      if (raw === undefined) throw new Error('blocked')
      return raw
    },
    setItem() { throw new Error('quota') },
  })
  for (raw of ['{', '{}', 'null', undefined]) assert.deepEqual(loadInProgressIds(7), [])
  raw = '[null,{},true,"",5,"5","abc"]'
  assert.deepEqual(loadInProgressIds(7), ['5', 'abc'])
  assert.doesNotThrow(() => saveInProgressIds(7, ['5']))
})
