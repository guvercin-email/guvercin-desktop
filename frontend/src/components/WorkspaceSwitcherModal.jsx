import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { createFocusTrap } from '../utils/focusTrap.js'
import {
  WORK_HOURS, WORKSPACE_STORAGE_KEY, dismissReturnDigest, endGatekeeper, isGatekeeperActive,
  isWorkspaceHidden, readWorkspaceState, returnDigest, saveWorkspaceState, selectWorkspace,
  setWorkspaceMembership, setWorkspaceSchedule, showWorkspaceForHour, startGatekeeper, workspaceAccountId,
} from '../utils/workspaces.js'
import './WorkspaceSwitcherModal.css'

function localMinute(date) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function TopCounts({ title, counts }) {
  const { t } = useTranslation()
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 3)
  return (
    <div>
      <h4>{title}</h4>
      <dl>
        {top.map(([name, count]) => (
          <div key={name}>
            <dt><bdi>{name || t('Other')}</bdi></dt>
            <dd>{count}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

function GatekeeperPanel({ state, now, onUpdate }) {
  const { t, i18n } = useTranslation()
  const [value, setValue] = useState('')
  const [invalid, setInvalid] = useState(false)
  const errorId = useId()
  const input = useRef(null)
  const active = isGatekeeperActive(state, now)
  const digest = returnDigest(state, now)

  function toggle() {
    if (active) {
      onUpdate(endGatekeeper)
      return
    }
    const date = new Date(value)
    const timestamp = date.getTime()
    // A missing wall-clock minute at the spring DST transition must not silently
    // turn into a later return time.
    if (!Number.isFinite(timestamp) || timestamp <= Date.now() || localMinute(date) !== value) {
      setInvalid(true)
      input.current.focus()
      return
    }
    if (onUpdate((latest) => startGatekeeper(latest, timestamp))) setValue('')
  }

  return (
    <section className="ws-focus__gate">
      <h3>{t('Vacation / Focus Gatekeeper')}</h3>
      <p>{t('Hold notifications until you return. VIP senders can still reach you.')}</p>
      <p>{t('For automatic replies, use your email provider’s vacation settings.')}</p>
      <div role="status">
        {active && (
          <strong className="ws-focus__banner">
            {t('Gatekeeper active until {{date}}', {
              date: new Date(state.gatekeeper.until).toLocaleString(i18n.language, {
                dateStyle: 'medium', timeStyle: 'short',
              }),
            })}
          </strong>
        )}
        {digest && (
          <div className="ws-focus__digest">
            <strong>{t('Notifications held while you were away — {{total}}', { total: digest.total })}</strong>
            <div className="ws-focus__counts">
              <TopCounts title={t('Top senders')} counts={digest.bySender} />
              <TopCounts title={t('Top categories')} counts={digest.byCategory} />
            </div>
          </div>
        )}
      </div>
      {digest && (
        <button type="button" onClick={() => {
          if (onUpdate(dismissReturnDigest)) input.current.focus()
        }}>{t('Dismiss')}</button>
      )}
      <div className="ws-focus__actions">
        {!active && (
          <label>
            {t('Return date and time')}
            <input
              ref={input}
              type="datetime-local"
              value={value}
              min={localMinute(new Date(now + 60000))}
              onChange={(event) => {
                setValue(event.target.value)
                setInvalid(false)
              }}
              aria-invalid={invalid}
              aria-describedby={invalid ? errorId : undefined}
            />
          </label>
        )}
        <button type="button" className="ws-focus__action" onClick={toggle}>
          {active ? t('End Gatekeeper') : t('Start Gatekeeper')}
        </button>
      </div>
      {invalid && !active && <p id={errorId} role="alert">{t('Choose a valid future date and time.')}</p>}
    </section>
  )
}

// Changes are immediate. The host can apply onChange(state) to its inbox and
// notification selectors. Closing and reopening reads the latest local snapshot.
export default function WorkspaceSwitcherModal({ open, ...props }) {
  return open ? <WorkspaceDialog {...props} /> : null
}

function WorkspaceDialog({ accounts = [], onChange, onClose, storage }) {
  const { t } = useTranslation()
  const titleId = useId()
  const dialogRef = useRef(null)
  const [state, setState] = useState(() => readWorkspaceState(storage))
  const [saveFailed, setSaveFailed] = useState(false)
  const [now, setNow] = useState(Date.now)
  const close = useEffectEvent(() => onClose?.())

  useLayoutEffect(() => {
    const dialog = dialogRef.current
    const previousFocus = dialog.ownerDocument.activeElement
    if (dialog.showModal) dialog.showModal()
    else dialog.open = true
    const release = createFocusTrap(dialog, { onEscape: close })
    dialog.querySelector('[aria-pressed="true"]').focus()
    return () => {
      release()
      dialog.close?.()
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true })
    }
  }, [])

  const work = state.groups.find((item) => item.id === 'work')
  const hours = work.schedule ?? WORK_HOURS
  const until = state.gatekeeper.until
  useEffect(() => {
    // Re-evaluate local time on wake and at minute boundaries. Refresh the
    // digest too, since notifications may arrive while this dialog is open.
    function refresh() {
      setState(readWorkspaceState(storage))
      setNow(Date.now())
    }
    function onStorage(event) {
      if (!event.key || event.key === WORKSPACE_STORAGE_KEY) refresh()
    }
    const next = Math.min(now + 60000 - now % 60000,
      until > now ? until : Infinity, work.showUntil > now ? work.showUntil : Infinity)
    const timer = setTimeout(refresh, next - Date.now())
    window.addEventListener('focus', refresh)
    window.addEventListener('storage', onStorage)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('focus', refresh)
      window.removeEventListener('storage', onStorage)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [storage, now, until, work.showUntil])

  function onUpdate(update) {
    // Do not overwrite counts recorded since the last render.
    const next = update(readWorkspaceState(storage))
    const saved = saveWorkspaceState(next, storage)
    setSaveFailed(!saved)
    if (saved) {
      setState(next)
      onChange?.(next)
    }
    return saved
  }

  const groups = state.groups.map((item) => ({
    ...item,
    name: item.id === 'work' ? t('Work') : item.id === 'personal' ? t('Personal') : item.name,
  }))
  const options = [{ id: 'all', name: t('All') }, ...groups]

  return (
    <dialog
      className="ws-focus"
      ref={dialogRef}
      aria-modal="true"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault()
        onClose?.()
      }}
    >
      <header>
        <h2 id={titleId}>{t('Workspaces')}</h2>
        <button type="button" aria-label={t('Close')} onClick={onClose}>×</button>
      </header>
      {saveFailed && <p role="alert">{t('Could not save workspace changes on this device.')}</p>}
      <div className="ws-focus__choices" role="group" aria-labelledby={titleId}>
        {options.map(({ id, name }) => (
          <button key={id} type="button" aria-pressed={state.activeId === id}
            onClick={() => onUpdate((latest) => selectWorkspace(latest, id))}>
            <bdi>{name}</bdi>
          </button>
        ))}
      </div>
      <section>
        <h3>{t('Accounts')}</h3>
        <div className="ws-focus__accounts">
          {accounts.map((account) => {
            const key = workspaceAccountId(account)
            if (!key) return null
            const name = account.email_address || account.email || account.display_name || account.displayName || key
            return (
              <fieldset key={key}>
                <legend><bdi>{name}</bdi></legend>
                <div className="ws-focus__memberships">
                  {groups.map((item) => (
                    <label key={item.id}>
                      <input type="checkbox" checked={item.accountIds.includes(key)}
                        onChange={({ target: { checked } }) => onUpdate((latest) =>
                          setWorkspaceMembership(latest, item.id, key, checked))} />
                      <bdi>{item.name}</bdi>
                    </label>
                  ))}
                </div>
              </fieldset>
            )
          })}
        </div>
        <label className="ws-focus__schedule">
          <input type="checkbox" checked={!!work.schedule}
            onChange={({ target: { checked } }) => onUpdate((latest) =>
              setWorkspaceSchedule(latest, 'work', checked ? WORK_HOURS : null))} />
          {t('Hide Work outside weekday hours ({{start}}–{{end}} local time)', hours)}
        </label>
        {(isWorkspaceHidden(work, now) || work.showUntil > now) && (
          <button type="button" onClick={() => onUpdate((latest) => work.showUntil > now
            ? setWorkspaceSchedule(latest, 'work', work.schedule)
            : showWorkspaceForHour(latest, 'work'))}>
            {work.showUntil > now ? t('Resume Work schedule') : t('Show Work for one hour')}
          </button>
        )}
      </section>
      <GatekeeperPanel state={state} now={now} onUpdate={onUpdate} />
    </dialog>
  )
}
