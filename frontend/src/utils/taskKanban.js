export const KANBAN_COLUMNS = Object.freeze(['todo', 'in_progress', 'done'])
export const WIP_LIMIT = 5

const priorities = ['low', 'medium', 'high']
const validId = (id) => Number.isSafeInteger(id) || (typeof id === 'string' && id.trim() !== '')
const storageKey = (accountId) => `task_kanban_in_progress_${accountId}`

// Keep IDs as strings across JSON round trips and account/list reloads.
function normalizeIds(ids) {
  return new Set(ids.filter(validId).map(String))
}

export function loadInProgressIds(accountId) {
  if (validId(accountId)) {
    try {
      const ids = JSON.parse(globalThis.localStorage?.getItem(storageKey(accountId)) ?? '[]')
      if (Array.isArray(ids)) return [...normalizeIds(ids)]
    } catch { /* Storage can be blocked or contain malformed JSON. */ }
  }
  return []
}

export function saveInProgressIds(accountId, ids) {
  if (!validId(accountId)) return
  try {
    globalThis.localStorage?.setItem(storageKey(accountId), JSON.stringify([...normalizeIds(ids)]))
  } catch { /* The board still works in memory when storage is unavailable. */ }
}

function columnOf(task, ids) {
  if (task.card.completed) return 'done'
  return ids.has(String(task.id)) ? 'in_progress' : 'todo'
}

// Describe a move without mutating the record. Only the existing completion
// handler should update a task (and handle recurrence) on the backend.
export function moveKanbanTask(task, target, inProgressIds = []) {
  if (!task?.card || !validId(task.id) || !KANBAN_COLUMNS.includes(target)) return null
  const ids = normalizeIds(inProgressIds)
  const from = columnOf(task, ids)
  if (from === target) return null

  if (target === 'in_progress') ids.add(String(task.id))
  else ids.delete(String(task.id))
  return {
    inProgressIds: [...ids],
    toggleComplete: from === 'done' || target === 'done',
  }
}

// The task API uses local wall time. Parsing a bare ISO date as UTC would
// display the previous day west of Greenwich.
export function taskDueDate(card) {
  const due = card.due || card.dueDate
  if (!due) return null
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(due) ? `${due}T00:00` : due)
  return Number.isNaN(date.getTime()) ? null : date
}

export function buildKanban(tasks, { inProgressIds = [], sortBy = 'priority', showWipWarning = true } = {}) {
  const ids = normalizeIds(inProgressIds)
  const columns = { todo: [], in_progress: [], done: [] }
  const counts = {}
  const dueTimes = new Map()
  for (const task of tasks) {
    if (!task?.card || !validId(task.id)) continue
    columns[columnOf(task, ids)].push(task)
    dueTimes.set(task, taskDueDate(task.card)?.getTime() ?? Infinity)
  }

  for (const key of KANBAN_COLUMNS) {
    counts[key] = columns[key].length
    columns[key].sort((a, b) => {
      if (sortBy === 'priority') {
        const diff = priorities.indexOf(b.card.priority) - priorities.indexOf(a.card.priority)
        if (diff) return diff
      }
      // Undated tasks come last. Preserve input order for ties.
      return dueTimes.get(a) - dueTimes.get(b) || 0
    })
  }
  return { columns, counts, wipWarning: showWipWarning && counts.in_progress > WIP_LIMIT }
}
