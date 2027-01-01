import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { isRtlLanguage } from '../i18n.js'
import {
  buildKanban, KANBAN_COLUMNS, loadInProgressIds, moveKanbanTask, saveInProgressIds, taskDueDate, WIP_LIMIT,
} from '../utils/taskKanban.js'
import './TaskKanbanBoard.css'

// Remount transient state (including an active drag) on account changes.
export default function TaskKanbanBoard(props) {
  return <AccountBoard key={props.accountId} {...props} />
}

// tasks are TodoSection records. onMoveTask(record, destination) observes each
// move. The parent owns card.completed via onToggleComplete(record).
function AccountBoard({ accountId, tasks = [], onSelectTask, onMoveTask, onToggleComplete, showWipWarning = true }) {
  const { t, i18n } = useTranslation()
  const locale = i18n.language || 'en'
  const rtl = isRtlLanguage(locale)
  const id = useId()
  const [inProgressIds, setInProgressIds] = useState(() => loadInProgressIds(accountId))
  const [sortBy, setSortBy] = useState('priority')
  const [dropTarget, setDropTarget] = useState(null)
  const [announcement, setAnnouncement] = useState('')
  const dragging = useRef(null)
  const pendingMove = useRef(null)
  const { columns, counts, wipWarning } = useMemo(
    () => buildKanban(tasks, { inProgressIds, sortBy, showWipWarning }),
    [tasks, inProgressIds, sortBy, showWipWarning],
  )
  const labels = { todo: t('To Do'), in_progress: t('In Progress'), done: t('Done') }
  const priorities = { low: t('Low'), medium: t('Medium'), high: t('High') }
  const canMove = (from, to) => !!onToggleComplete || (from !== 'done' && to !== 'done')

  // A cross-column move remounts the card. Wait for the destination to
  // actually render, including when completion comes from the parent.
  useLayoutEffect(() => {
    const pending = pendingMove.current
    if (!pending || !columns[pending.target].some((task) => task.id === pending.id)) return
    pendingMove.current = null
    // Keep a pending completion in its original column until confirmed.
    if (pending.target === 'done' && inProgressIds.includes(String(pending.id))) {
      const remaining = inProgressIds.filter((value) => value !== String(pending.id))
      setInProgressIds(remaining)
      saveInProgressIds(accountId, remaining)
    }
    if (document.activeElement === document.body) {
      document.getElementById(`${id}-task-${pending.id}`)?.focus()
    }
    setAnnouncement(pending.message)
  }, [columns, id, accountId, inProgressIds])

  function move(task, target) {
    const change = moveKanbanTask(task, target, inProgressIds)
    if (!change || (change.toggleComplete && !onToggleComplete)) return
    pendingMove.current = {
      id: task.id, target,
      message: t('Moved {{title}} to {{column}}', {
        title: task.card.title || t('(untitled task)'), column: labels[target],
      }),
    }
    if (target !== 'done') {
      setInProgressIds(change.inProgressIds)
      saveInProgressIds(accountId, change.inProgressIds)
    }
    if (change.toggleComplete) onToggleComplete(task)
    onMoveTask?.(task, target)
  }

  function endDrag() {
    dragging.current = null
    setDropTarget(null)
  }

  // Accept only a drag started on this board. Resolve against the current
  // records so a refresh or external drop cannot toggle a stale task.
  function draggedTask(target) {
    const source = dragging.current
    if (!source || source.column === target || !canMove(source.column, target)) return
    return columns[source.column].find((task) => task.id === source.id)
  }

  return (
    <section className="task-kanban" aria-label={t('Task board')} dir={rtl ? 'rtl' : 'ltr'}>
      <label className="task-kanban-sort">
        {t('Sort tasks')}
        <select value={sortBy} onChange={(event) => setSortBy(event.target.value)}>
          <option value="priority">{t('Priority')}</option>
          <option value="dueDate">{t('Due date')}</option>
        </select>
      </label>
      <div className="task-kanban-sr" role="status" aria-atomic="true">{announcement}</div>
      <div className="task-kanban-columns">
        {KANBAN_COLUMNS.map((column, index) => (
          <section key={column} className="task-kanban-column" aria-labelledby={`${id}-${column}`}
            data-column={column} data-drag-over={dropTarget === column}
            onDragOver={(event) => {
              if (!draggedTask(column)) return
              event.preventDefault()
              event.dataTransfer.dropEffect = 'move'
              setDropTarget(column)
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) setDropTarget(null)
            }}
            onDrop={(event) => {
              const task = draggedTask(column)
              endDrag()
              if (!task) return
              event.preventDefault()
              move(task, column)
            }}>
            <h3 id={`${id}-${column}`}>{labels[column]} <span>{counts[column]}</span></h3>
            {column === 'in_progress' && wipWarning && (
              <p className="task-kanban-warning" role="status">
                {t('More than {{limit}} tasks in progress', { limit: WIP_LIMIT })}
              </p>
            )}
            {!counts[column] && <p className="task-kanban-empty">{t('No tasks')}</p>}
            <ul role="list">
              {columns[column].map((task) => {
                const { card } = task
                const title = card.title || t('(untitled task)')
                const canDrag = column !== 'done' || !!onToggleComplete
                return (
                  <li className="task-kanban-card" key={task.id} draggable={canDrag}
                    onDragStart={(event) => {
                      dragging.current = { id: task.id, column }
                      event.dataTransfer.effectAllowed = 'move'
                      event.dataTransfer.setData('application/x-guvercin-task', String(task.id))
                    }}
                    onDragEnd={endDrag}>
                    <div className="task-kanban-title">
                      <input type="checkbox" checked={!!card.completed} disabled={!onToggleComplete}
                        aria-label={`${t('Toggle complete')} · ${title}`}
                        onChange={() => move(task, card.completed ? 'todo' : 'done')} />
                      <button type="button" id={`${id}-task-${task.id}`} onClick={() => onSelectTask?.(task)}>
                        <bdi>{title}</bdi>
                      </button>
                    </div>
                    <TaskDetails task={task} priority={Object.hasOwn(priorities, card.priority) && priorities[card.priority]} locale={locale} t={t} />
                    <MoveButtons index={index} title={title} labels={labels} rtl={rtl} t={t}
                      canMove={canMove} onMove={(target) => move(task, target)} />
                  </li>
                )
              })}
            </ul>
          </section>
        ))}
      </div>
    </section>
  )
}

function MoveButtons({ index, title, labels, rtl, t, canMove, onMove }) {
  return (
    <div className="task-kanban-actions">
      {[-1, 1].map((step) => {
        const target = KANBAN_COLUMNS[index + step]
        if (!target) return null
        const left = rtl ? step > 0 : step < 0
        const direction = left ? t('Move left') : t('Move right')
        const arrow = <span aria-hidden="true">{left ? '←' : '→'}</span>
        return (
          <button type="button" key={target} disabled={!canMove(KANBAN_COLUMNS[index], target)}
            aria-label={`${direction} · ${labels[target]} · ${title}`} onClick={() => onMove(target)}>
            {step < 0 && arrow}
            {labels[target]}
            {step > 0 && arrow}
          </button>
        )
      })}
    </div>
  )
}

function TaskDetails({ task, priority, locale, t }) {
  const { card } = task
  const due = taskDueDate(card)
  const linked = [card, task].some((record) =>
    ['source_uid', 'sourceUid', 'source_subject', 'sourceSubject'].some((key) => String(record[key] ?? '').trim()))
  if (!priority && !due && !linked) return null
  return (
    <div className="task-kanban-details">
      {priority && (
        <span className="task-kanban-badge" data-priority={card.priority}>
          <span className="task-kanban-sr">{t('Priority')} </span>{priority}
        </span>
      )}
      {due && (
        <time dateTime={card.due || card.dueDate}>
          <span className="task-kanban-sr">{t('Due date')} </span>
          {due.toLocaleString(locale, { dateStyle: 'medium', timeStyle: card.hasDueTime ? 'short' : undefined })}
        </time>
      )}
      {linked && <span className="task-kanban-badge">{t('Linked email')}</span>}
    </div>
  )
}
