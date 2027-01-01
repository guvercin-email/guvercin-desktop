// @vitest-environment jsdom
import { act, useState } from 'react'
import { beforeEach, expect, test, vi } from 'vitest'
import TaskKanbanBoard from '../components/TaskKanbanBoard.jsx'
import i18n, { i18nReady } from '../i18n.js'
import { loadInProgressIds, saveInProgressIds } from '../utils/taskKanban.js'
import { button, click, render } from './render.jsx'

beforeEach(async () => {
  await i18nReady
  await i18n.changeLanguage('en')
})

const review = { id: 1, card: { title: 'Review', priority: 'high', due: '2027-07-04', source_uid: '5' } }
const send = { id: 2, card: { title: 'Send', recurrence: 'daily' } }
const filed = { id: 3, card: { title: 'Filed', completed: true } }
const column = (name) => document.querySelector(`[data-column="${name}"]`)
const card = (title) => button(title).closest('li')
const action = (name) => document.querySelector(`button[aria-label="${name}"]`)
const status = () => document.querySelector('.task-kanban-sr[role="status"]').textContent

function ControlledBoard({ tasks, onToggleComplete, ...props }) {
  const [rows, setRows] = useState(tasks)
  function toggle(record) {
    onToggleComplete(record)
    setRows((current) => current.map((row) =>
      row.id === record.id ? { ...row, card: { ...row.card, completed: !row.card.completed } } : row))
  }
  return <TaskKanbanBoard accountId={7} tasks={rows} {...props} onToggleComplete={toggle} />
}

async function activate(control) {
  expect(control).toBeInstanceOf(HTMLButtonElement)
  expect(control.disabled).toBe(false)
  control.focus()
  await act(async () => control.click())
}

async function dragEvent(node, type, dataTransfer) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer })
  await act(async () => node.dispatchEvent(event))
  return event.defaultPrevented
}

test('named columns expose counts, local deadlines, priorities, mail links and selectable titles', async () => {
  saveInProgressIds(7, [2, 3])
  const onSelectTask = vi.fn()
  const linked = { ...send, sourceSubject: 'Brief', card: { ...send.card, due: '2027-07-03T13:00', hasDueTime: true } }
  await render(<TaskKanbanBoard accountId={7} tasks={[review, linked, filed]} onSelectTask={onSelectTask} />)
  expect(document.querySelector('section[aria-label="Task board"]')).toBeTruthy()
  const headings = [...document.querySelectorAll('[data-column]')].map((section) =>
    document.getElementById(section.getAttribute('aria-labelledby')).textContent)
  expect(headings).toEqual(['To Do 1', 'In Progress 1', 'Done 1'])
  expect(card('Review').textContent).toContain('High')
  expect(card('Review').querySelector('time').dateTime).toBe('2027-07-04')
  expect(card('Review').textContent).toContain('Jul 4, 2027')
  expect(card('Send').textContent).toMatch(/Jul 3, 2027.*1:00/)
  expect(card('Review').textContent).toContain('Linked email')
  expect(card('Send').textContent).toContain('Linked email')
  expect(card('Filed').textContent).not.toContain('Linked email')
  expect(card('Filed').querySelector('input').checked).toBe(true)
  await click('Review')
  expect(onSelectTask).toHaveBeenCalledExactlyOnceWith(review)
})

test('empty columns stay present, with an optional non-blocking WIP warning above five', async () => {
  const rows = Array.from({ length: 6 }, (_, id) => ({ id, card: { title: String(id) } }))
  saveInProgressIds(7, rows.map((r) => r.id))
  await render(<TaskKanbanBoard accountId={7} tasks={rows} />)
  expect(column('todo').textContent).toContain('No tasks')
  expect(column('done').textContent).toContain('No tasks')
  expect(column('in_progress').textContent).toContain('More than 5 tasks in progress')
  await render(<TaskKanbanBoard accountId={7} tasks={rows} showWipWarning={false} />)
  expect(column('in_progress').querySelector('[role="status"]')).toBeNull()
  await render(<TaskKanbanBoard accountId={7} tasks={rows} />)
  await activate(action('Move left · To Do · 0'))
  expect(column('in_progress').querySelector('[role="status"]')).toBeNull()
  expect(column('in_progress').querySelector('h3').textContent).toBe('In Progress 5')
})

test('the sort selector switches between priority and due date without changing membership', async () => {
  const earlier = { id: 4, card: { title: 'Earlier', priority: 'low', due: '2027-07-03' } }
  await render(<TaskKanbanBoard accountId={7} tasks={[earlier, review, filed]} />)
  const first = () => column('todo').querySelector('bdi').textContent
  expect(first()).toBe('Review')
  const select = document.querySelector('select')
  await act(async () => {
    select.value = 'dueDate'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(first()).toBe('Earlier')
  expect(column('done').contains(card('Filed'))).toBe(true)
})

test('native move buttons restore focus, announce destinations and only toggle at the Done boundary', async () => {
  const onMoveTask = vi.fn()
  const onToggleComplete = vi.fn()
  await render(<ControlledBoard tasks={[send]} {...{ onMoveTask, onToggleComplete }} />)
  expect(card('Send').querySelectorAll('button[aria-label]')).toHaveLength(1)
  await activate(action('Move right · In Progress · Send'))
  expect(document.activeElement).toBe(button('Send'))
  expect(status()).toBe('Moved Send to In Progress')
  expect(loadInProgressIds(7)).toEqual(['2'])
  expect(onToggleComplete).not.toHaveBeenCalled()
  await activate(action('Move right · Done · Send'))
  expect(document.activeElement).toBe(button('Send'))
  expect(column('done').contains(card('Send'))).toBe(true)
  expect(loadInProgressIds(7)).toEqual([])
  expect(onToggleComplete).toHaveBeenCalledExactlyOnceWith(send)
  await activate(action('Move left · In Progress · Send'))
  expect(onToggleComplete).toHaveBeenCalledTimes(2)
  expect(onToggleComplete.mock.calls[1][0].card.completed).toBe(true)
  await activate(action('Move left · To Do · Send'))
  expect(status()).toBe('Moved Send to To Do')
  expect(column('todo').contains(card('Send'))).toBe(true)
  expect(onMoveTask.mock.calls.map(([task, target]) => [task.id, target])).toEqual([
    [2, 'in_progress'], [2, 'done'], [2, 'in_progress'], [2, 'todo'],
  ])
})

test('checkbox delegates completion and waits for the updated record to announce the move', async () => {
  const onToggleComplete = vi.fn()
  saveInProgressIds(7, [send.id])
  const board = (task) => <TaskKanbanBoard accountId={7} tasks={[task]} onToggleComplete={onToggleComplete} />
  await render(board(send))
  const control = document.querySelector('input[aria-label="Toggle complete · Send"]')
  control.focus()
  await act(async () => control.click())
  expect(onToggleComplete).toHaveBeenCalledExactlyOnceWith(send)
  expect(status()).toBe('')
  expect(column('in_progress').contains(card('Send'))).toBe(true)
  expect(loadInProgressIds(7)).toEqual(['2'])
  await render(board({ ...send, card: { ...send.card, completed: true } }))
  expect(loadInProgressIds(7)).toEqual([])
  expect(status()).toBe('Moved Send to Done')
  expect(document.activeElement).toBe(button('Send'))
})

test('account switches isolate matching IDs and restore progress even after a filtered view', async () => {
  const board = (accountId, tasks) => <TaskKanbanBoard {...{ accountId, tasks }} />
  await render(board(7, [send]))
  await activate(action('Move right · In Progress · Send'))
  await render(board(7, [review]))
  await activate(action('Move right · In Progress · Review'))
  await render(board(8, [send]))
  expect(column('todo').contains(card('Send'))).toBe(true)
  expect(status()).toBe('')
  await render(board(7, [send, review]))
  expect(column('in_progress').querySelectorAll('li')).toHaveLength(2)
})

test('RTL keeps visual arrow direction, label and column order consistent', async () => {
  await i18n.changeLanguage('ar')
  await render(<TaskKanbanBoard accountId={7} tasks={[send]} />)
  expect(column('todo').closest('[dir]').dir).toBe('rtl')
  const next = action('Move left · In Progress · Send')
  expect(next.textContent).toContain('←')
  await activate(next)
  await activate(action('Move right · To Do · Send'))
  expect(column('todo').contains(card('Send'))).toBe(true)
})

test('HTML drops and buttons share completion and progress behavior, including direct moves', async () => {
  const onMoveTask = vi.fn()
  const onToggleComplete = vi.fn()
  const transfer = { setData: vi.fn() }
  await render(<ControlledBoard tasks={[review]} {...{ onMoveTask, onToggleComplete }} />)
  for (const destination of ['done', 'in_progress', 'todo']) {
    await dragEvent(card('Review'), 'dragstart', transfer)
    expect(transfer.effectAllowed).toBe('move')
    const target = column(destination)
    expect(await dragEvent(target, 'dragover', transfer)).toBe(true)
    expect(transfer.dropEffect).toBe('move')
    expect(target.dataset.dragOver).toBe('true')
    expect(await dragEvent(target, 'drop', transfer)).toBe(true)
    expect(target.dataset.dragOver).toBe('false')
    expect(target.contains(card('Review'))).toBe(true)
    expect(loadInProgressIds(7)).toEqual(destination === 'in_progress' ? ['1'] : [])
  }
  expect(onMoveTask).toHaveBeenCalledTimes(3)
  expect(onToggleComplete).toHaveBeenCalledTimes(2)
  expect(onToggleComplete).toHaveBeenNthCalledWith(1, review)
})

test('external, same-column, cancelled, stale and cross-account drops are inert', async () => {
  const onMoveTask = vi.fn()
  const onToggleComplete = vi.fn()
  const transfer = { setData: vi.fn() }
  const board = (accountId, tasks) => <TaskKanbanBoard {...{ accountId, tasks, onMoveTask, onToggleComplete }} />
  await render(board(7, [review]))
  await dragEvent(column('done'), 'drop', transfer)
  await dragEvent(card('Review'), 'dragstart', transfer)
  await dragEvent(column('todo'), 'drop', transfer)
  await dragEvent(card('Review'), 'dragstart', transfer)
  await dragEvent(card('Review'), 'dragend', transfer)
  await dragEvent(column('done'), 'drop', transfer)
  await dragEvent(card('Review'), 'dragstart', transfer)
  await render(board(7, []))
  await dragEvent(column('done'), 'drop', transfer)
  await render(board(7, [review]))
  await dragEvent(card('Review'), 'dragstart', transfer)
  await render(board(8, [review]))
  await dragEvent(column('done'), 'drop', transfer)
  expect(onMoveTask).not.toHaveBeenCalled()
  expect(onToggleComplete).not.toHaveBeenCalled()
})
