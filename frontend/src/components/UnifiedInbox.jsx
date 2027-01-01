import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Avatar from './Avatar.jsx'
import { apiFetch } from '../utils/api.js'
import { mailboxIdentity, mailKey } from '../utils/mailIdentity.js'
import { loadSnoozedMail } from '../utils/snoozedMail.js'
import { splitRecipientList } from '../utils/compose.js'
import { readWorkspaceState, visibleWorkspaceAccounts } from '../utils/workspaces.js'

const PAGE_SIZE = 50
const roles = [
    ['inbox', 'Inbox'],
    ['sent', 'Sent'],
    ['drafts', 'Drafts'],
    ['flagged', 'Flagged'],
]
const fold = (value) => (value || '').replace(/[Iİı]/g, 'i').toLowerCase().replace(/̇/g, '')
const fallbackNames = {
    sent: ['sent', 'sent items', 'sent messages', 'gönderilmiş', 'gönderilen', 'gönderilmiş öğeler'],
    drafts: ['drafts', 'draft', 'taslaklar'],
    flagged: ['flagged', 'starred', 'yildizli'],
}
const rowKey = (mail) => JSON.stringify([mail.accountId, mailKey(mail)])

// Sent and Drafts are about who the mail goes to, so those rows name the first
// recipient (and how many others) instead of repeating the account owner.
export function unifiedRowCounterparty(mail, role) {
    const sender = { name: mail?.name || mail?.address || '', address: mail?.address || '', outgoing: false, others: 0 }
    if (role !== 'sent' && role !== 'drafts') return sender
    const recipients = splitRecipientList(mail?.recipient_to || '')
    if (!recipients.length) return sender
    const first = recipients[0]
    const match = first.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/)
    const address = (match ? match[2] : first).trim()
    const name = (match ? match[1] : '').trim() || address
    return { name, address, outgoing: true, others: recipients.length - 1 }
}

export function normalizeUnifiedMailRow(mail, fallback = {}) {
    const accountId = mail?.accountId ?? mail?.account_id ?? fallback.accountId
    const accountEmail = mail?.accountEmail ?? mail?.account_email ?? fallback.accountEmail ?? ''
    const rawMailbox = (typeof mail?.mailbox === 'string' && mail.mailbox.trim())
        ? mail.mailbox.trim()
        : (typeof mail?.folder === 'string' && mail.folder.trim())
            ? mail.folder.trim()
            : (typeof fallback.mailbox === 'string' && fallback.mailbox.trim())
                ? fallback.mailbox.trim()
                : ''
    const mailbox = rawMailbox ? mailboxIdentity(rawMailbox) : ''
    const rawUid = mail?.id ?? mail?.uid
    const id = rawUid != null ? String(rawUid).trim() : ''
    const rawUidValidity = mail?.uid_validity ?? mail?.uidValidity ?? fallback.uid_validity ?? 0
    const parsedUidValidity = Number(rawUidValidity)
    const uid_validity = Number.isFinite(parsedUidValidity) && parsedUidValidity >= 0 ? parsedUidValidity : 0
    return {
        ...mail,
        id,
        uid: id,
        accountId,
        account_id: accountId,
        accountEmail,
        mailbox,
        folder: mailbox,
        uid_validity,
    }
}

export function buildUnifiedActionRequest(mail, action, destination) {
    const normalized = normalizeUnifiedMailRow(mail)
    if (!normalized.mailbox || !normalized.id || !(normalized.uid_validity > 0)) return null
    return {
        action_type: destination ? 'move' : action,
        target_uid: normalized.id,
        target_folder: normalized.mailbox,
        uid_validity: normalized.uid_validity,
        payload: destination ? { destination } : {},
    }
}
const actions = [
    ['mark_read', 'Mark as read'],
    ['mark_unread', 'Mark as unread'],
    ['star', 'Star'],
    ['unstar', 'Unstar'],
    ['archive', 'Archive'],
    ['spam', 'Spam'],
    ['trash', 'Move to Trash'],
]
const standardFolders = {
    archive: /^(archive|arşiv|\[gmail\]\/all mail)$/i,
    spam: /^(spam|junk|junk e-mail|\[gmail\]\/spam)$/i,
    trash: /^(trash|deleted items|deleted messages|çöp kutusu|\[gmail\]\/trash)$/i,
}

async function request(path, options) {
    const response = await apiFetch(path, { cache: 'no-store', ...options })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return response.json()
}

function roleMailboxes(data, role) {
    if (role === 'inbox') return ['INBOX']
    const mailboxes = (data.mailboxes || []).filter((name) => !data.noselect?.includes(name))
    const explicit = mailboxes.filter((name) => data.roles?.[name] === role)
    if (explicit.length) return explicit
    return mailboxes.filter((name) => !data.roles?.[name] &&
        !/^(labels|etiketler|\[labels\])\//i.test(name) &&
        fallbackNames[role].includes(fold(name.split('/').at(-1).trim())))
}

async function readAccountFallback(account, role, page, signal) {
    const id = account.account_id
    const data = role === 'inbox' ? {} : await request(`/api/offline/${id}/local-mailboxes`, { signal })
    const folderMatches = roleMailboxes(data, role)
    // A Starred/Flagged view already holds every flagged message, so scanning
    // all folders on top of it would list each one twice.
    const mailboxes = role === 'flagged' && !folderMatches.length
        ? [...new Set([...(data.mailboxes || []).filter((name) => !data.noselect?.includes(name)), 'INBOX'])]
        : folderMatches
    const mails = []
    const seenMessageIds = new Set()
    let hasMore = false
    const now = Date.now()
    const snoozed = role === 'inbox'
        ? new Set((await loadSnoozedMail(id).catch(() => [])).filter(({ until }) => until > now).map(({ key }) => key))
        : new Set()

    for (const mailbox of mailboxes) {
        let readCount = 0
        let mailboxRevision
        for (let index = 1; index <= page; index += 1) {
            const params = new URLSearchParams({ mailbox, page: index, per_page: PAGE_SIZE })
            const result = await request(`/api/offline/${id}/local-list?${params}`, { signal })
            if (index > 1 && mailboxRevision !== result.revision) throw new Error('Mailbox changed during pagination')
            mailboxRevision = result.revision
            const chunk = result.mails || []
            readCount += chunk.length
            for (const mail of chunk) {
                const row = normalizeUnifiedMailRow(mail, {
                    accountId: id,
                    accountEmail: account.email_address,
                    mailbox,
                })
                if ((role !== 'flagged' || mail.flagged) && !snoozed.has(mailKey(row))) {
                    // Gmail-style servers show one message in several folders.
                    const messageId = role === 'flagged' && typeof mail.message_id === 'string' ? mail.message_id.trim() : ''
                    if (messageId && seenMessageIds.has(messageId)) continue
                    if (messageId) seenMessageIds.add(messageId)
                    mails.push(row)
                }
            }
            if (!chunk.length || readCount >= result.total_count) break
            if (index === page) hasMore = true
        }
    }
    return { mails, hasMore }
}

// Only the accounts of the active workspace, without those outside their hours.
// Bulk actions read through here too, so they never reach a hidden account.
function inActiveWorkspace(rows) {
    const ids = [...new Set(rows.map((mail) => mail.accountId))]
    const visible = new Set(visibleWorkspaceAccounts(readWorkspaceState(), ids))
    return visible.size === ids.length ? rows : rows.filter((mail) => visible.has(mail.accountId))
}

async function readUnified(role, query, page, signal) {
    const rows = []
    let cursor
    let unavailable = 0
    let remaining = page * PAGE_SIZE
    do {
        const limit = Math.min(200, remaining)
        const params = new URLSearchParams({ role, limit, q: query })
        if (cursor) params.set('cursor', cursor)
        const data = await request(`/api/unified/list?${params}`, { signal })
        if (!Array.isArray(data.mails)) throw new Error('Invalid unified list response')
        rows.push(...data.mails.map((mail) => normalizeUnifiedMailRow(mail)))
        unavailable = Math.max(unavailable, data.unavailable || 0)
        remaining -= limit
        cursor = data.nextCursor
    } while (cursor && remaining > 0)
    return { rows: inActiveWorkspace(rows), hasMore: Boolean(cursor), unavailable }
}

async function readFallback(role, query, page, signal) {
    const { accounts = [] } = await request('/api/auth/accounts', { signal })
    const results = await Promise.allSettled(accounts.map((account) => readAccountFallback(account, role, page, signal)))
    const fulfilled = results.filter((result) => result.status === 'fulfilled').map((result) => result.value)
    const needle = fold(query)
    const rows = fulfilled.flatMap((result) => result.mails)
        .filter((mail) => !needle || [mail.subject, mail.name, mail.address, mail.snippet, mail.accountEmail]
            .some((value) => fold(value).includes(needle)))
        .sort((left, right) => (Date.parse(right.date) || 0) - (Date.parse(left.date) || 0))
    return {
        rows: inActiveWorkspace(rows),
        hasMore: fulfilled.some((result) => result.hasMore),
        unavailable: results.length - fulfilled.length,
        fallback: true,
    }
}

// `onChanged` runs after actions were queued, so the host can refresh its
// folder counts. `workspaceRevision` changes whenever the workspaces do.
export default function UnifiedInbox({ onOpen, onChanged, online, searchQuery = '', workspaceRevision = 0, onOpenWorkspaces }) {
    const { t, i18n } = useTranslation()
    // The interface language picks the clock as well, like the main mail
    // list: Turkish shows 15:43, never "ÖS 3:43" from an English browser.
    const locale = i18n.language || undefined
    const dateFormatter = useMemo(() => {
        try {
            return new Intl.DateTimeFormat(locale, {
                month: 'short',
                day: 'numeric',
                hour: 'numeric',
                minute: '2-digit',
            })
        } catch {
            return null
        }
    }, [locale])
    const formatDate = (raw) => {
        if (!raw) return ''
        const parsed = Date.parse(raw)
        return dateFormatter && Number.isFinite(parsed) ? dateFormatter.format(parsed) : raw
    }
    const [role, setRole] = useState('inbox')
    const query = searchQuery.trim()
    const viewKey = JSON.stringify([role, query])
    const [pagination, setPagination] = useState(null)
    const page = pagination?.viewKey === viewKey ? pagination.page : 1
    const [revision, setRevision] = useState(0)
    const [snapshot, setSnapshot] = useState(null)
    const [cacheRevision, setCacheRevision] = useState(0)
    const [refreshing, setRefreshing] = useState(false)
    const [liveFailures, setLiveFailures] = useState(0)
    const [selected, setSelected] = useState(new Set())
    const [busy, setBusy] = useState(false)
    const [actionResult, setActionResult] = useState(null)

    useEffect(() => {
        const controller = new AbortController()
        const { signal } = controller
        let reading = false
        async function readCache() {
            if (reading) return
            reading = true
            try {
                let data
                try {
                    data = await readUnified(role, query, page, signal)
                } catch (error) {
                    if (signal.aborted) return
                    data = await readFallback(role, query, page, signal)
                }
                if (!signal.aborted) setSnapshot({ ...data, viewKey })
            } catch {
                if (!signal.aborted) setSnapshot({ viewKey, rows: [], hasMore: false, failed: true })
            } finally {
                reading = false
            }
        }
        const debounce = window.setTimeout(readCache, query ? 250 : 0)
        const poll = () => {
            if (!document.hidden && !query && page === 1) void readCache()
        }
        const timer = window.setInterval(poll, 30_000)
        document.addEventListener('visibilitychange', poll)
        return () => {
            controller.abort()
            window.clearTimeout(debounce)
            window.clearInterval(timer)
            document.removeEventListener('visibilitychange', poll)
        }
    }, [cacheRevision, page, query, revision, role, viewKey, workspaceRevision])

    useEffect(() => {
        if (!online) {
            setRefreshing(false)
            return
        }
        const controller = new AbortController()
        const { signal } = controller
        setRefreshing(true)
        async function refreshAll() {
            try {
                const { accounts = [] } = await request('/api/auth/accounts', { signal })
                const results = await Promise.allSettled(accounts.map(async ({ account_id: id }) => {
                    let mailboxes = ['INBOX']
                    if (role !== 'inbox') {
                        const live = await request(`/api/mail/${id}/mailboxes`, { signal }).catch(() => null)
                        const data = live?.mailboxes?.length ? live : await request(`/api/offline/${id}/local-mailboxes`, { signal })
                        mailboxes = roleMailboxes(data, role)
                        if (role === 'flagged' && !mailboxes.length) mailboxes = ['INBOX']
                    }
                    for (const mailbox of mailboxes) {
                        const params = new URLSearchParams({ mailbox, per_page: 250, force_all: revision > 0 })
                        await request(`/api/offline/${id}/sync-mailbox?${params}`, { method: 'POST', signal })
                    }
                }))
                if (!signal.aborted) setLiveFailures(results.filter((result) => result.status === 'rejected').length)
            } catch {
                if (!signal.aborted) setLiveFailures(1)
            } finally {
                if (!signal.aborted) {
                    setRefreshing(false)
                    setCacheRevision((value) => value + 1)
                }
            }
        }
        void refreshAll()
        return () => controller.abort()
    }, [online, revision, role])

    const workspaces = readWorkspaceState()
    const activeWorkspace = workspaces.groups.find(({ id }) => id === workspaces.activeId)
    const workspaceName = { work: t('Work'), personal: t('Personal') }[activeWorkspace?.id] ?? activeWorkspace?.name
    const currentSnapshot = snapshot?.viewKey === viewKey ? snapshot : null
    const rows = currentSnapshot?.rows || []
    const selectable = rows.filter((mail) => mail.uid_validity > 0 && Boolean(mail.mailbox))
    const selectedRows = selectable.filter((mail) => selected.has(rowKey(mail)))
    const allSelected = selectable.length > 0 && selectable.length === selectedRows.length

    async function applyAction(action, allUnread = false) {
        if (busy || (!allUnread && !selectedRows.length)) return
        setBusy(true)
        setActionResult(null)
        const applied = new Map()
        try {
            let targets = selectedRows
            let skipped = 0
            if (allUnread) {
                let list = currentSnapshot
                if (!list) return
                if (list.hasMore) {
                    const readAll = list.fallback ? readFallback : readUnified
                    list = await readAll(role, query, Infinity)
                }
                const unread = list.rows.filter((mail) => !mail.seen)
                targets = unread.filter((mail) => mail.uid_validity > 0 && Boolean(mail.mailbox))
                skipped = unread.length - targets.length
            }
            const byAccount = new Map()
            for (const mail of targets) {
                if (!byAccount.has(mail.accountId)) byAccount.set(mail.accountId, [])
                byAccount.get(mail.accountId).push(mail)
            }
            await Promise.all([...byAccount].map(async ([id, mails]) => {
                let destination
                if (standardFolders[action]) {
                    try {
                        const data = await request(`/api/mail/${id}/mailboxes`)
                        const folders = (data.mailboxes || []).filter((folder) => !data.noselect?.includes(folder))
                        destination = folders.find((folder) => data.roles?.[folder] === (action === 'spam' ? 'junk' : action))
                            || folders.find((folder) => standardFolders[action].test(folder))
                        if (action === 'archive' && !destination) {
                            destination = folders.find((folder) => data.roles?.[folder] === 'all')
                        }
                    } catch { /* A move requires a verified destination on that account. */ }
                    if (!destination) return
                }
                for (const mail of mails) {
                    const key = rowKey(mail)
                    const actionBody = buildUnifiedActionRequest(mail, action, destination)
                    if (!actionBody) continue
                    try {
                        await request(`/api/offline/${id}/actions`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify(actionBody),
                        })
                        applied.set(key, destination)
                    } catch { /* Keep the failed rows selected for retry. */ }
                }
            }))
            setSelected((current) => new Set([...current].filter((key) => !applied.has(key))))
            setSnapshot((current) => current?.viewKey === viewKey ? {
                ...current,
                rows: current.rows.filter((mail) => {
                    const key = rowKey(mail)
                    return !applied.get(key) && !(role === 'flagged' && action === 'unstar' && applied.has(key))
                }).map((mail) => {
                    if (!applied.has(rowKey(mail))) return mail
                    if (action === 'star' || action === 'unstar') return { ...mail, flagged: action === 'star' }
                    return { ...mail, seen: action === 'mark_read' }
                }),
            } : current)
            setCacheRevision((value) => value + 1)
            setActionResult({ queued: applied.size, failed: targets.length - applied.size + skipped })
            if (applied.size > 0) onChanged?.()
        } catch {
            setActionResult({ error: true })
        } finally {
            setBusy(false)
        }
    }

    const selectRole = (value) => {
        if (role === value) return
        setRole(value)
        setSelected(new Set())
        setActionResult(null)
        setPagination(null)
        setLiveFailures(0)
    }
    // WAI-ARIA tabs pattern: one Tab stop for the whole tablist, arrows move
    // between roles (mirrored in RTL), Home/End jump to the ends. Selection
    // follows focus, matching the click behaviour.
    const handleRoleTabKeyDown = (event) => {
        if (busy || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        const index = roles.findIndex(([value]) => value === role)
        const rtl = getComputedStyle(event.currentTarget).direction === 'rtl'
        let next
        if (event.key === 'Home') next = 0
        else if (event.key === 'End') next = roles.length - 1
        else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
            const forward = (event.key === 'ArrowRight') !== rtl
            next = (index + (forward ? 1 : roles.length - 1)) % roles.length
        } else return
        event.preventDefault()
        const [value] = roles[next]
        selectRole(value)
        event.currentTarget.querySelector(`[role="tab"][data-role="${value}"]`)?.focus()
    }

    return (
        <section className="db-unified-inbox" aria-label={t('Unified inbox')}>
            <div className="db-unified-shell">
                <header className="db-unified-header">
                    <div className="db-unified-title-group">
                        <h2 className="db-unified-title">{t('Unified inbox')}</h2>
                        {currentSnapshot && !currentSnapshot.failed && (
                            <span className="db-unified-count">{rows.length}</span>
                        )}
                    </div>
                    <div className="db-unified-controls">
                        {onOpenWorkspaces && (
                            <button type="button" className="db-unified-btn" aria-haspopup="dialog" onClick={onOpenWorkspaces}>
                                {t('Workspaces')}{workspaceName && <> · <bdi>{workspaceName}</bdi></>}
                            </button>
                        )}
                        <div className="db-unified-role-tabs" role="tablist" aria-label={t('Mailbox role')} onKeyDown={handleRoleTabKeyDown}>
                            {roles.map(([value, label]) => (
                                <button
                                    key={value}
                                    type="button"
                                    role="tab"
                                    data-role={value}
                                    aria-selected={role === value}
                                    tabIndex={role === value ? 0 : -1}
                                    className={`db-unified-role-tab${role === value ? ' active' : ''}`}
                                    disabled={busy}
                                    onClick={() => selectRole(value)}
                                >
                                    {t(label)}
                                </button>
                            ))}
                        </div>
                        <button
                            type="button"
                            className="db-unified-btn"
                            disabled={busy || !currentSnapshot || (!currentSnapshot.hasMore && !selectable.some((mail) => !mail.seen))}
                            onClick={() => void applyAction('mark_read', true)}
                        >
                            {t('Mark All Read')}
                        </button>
                        <button
                            type="button"
                            className="db-unified-btn"
                            disabled={online && refreshing}
                            onClick={() => setRevision((value) => value + 1)}
                        >
                            {t('Refresh')}
                        </button>
                    </div>
                </header>
                {online && refreshing && <p className="db-unified-notice" role="status">{t('Refreshing account mailboxes…')}</p>}
                {online && !!liveFailures && <p className="db-unified-notice" role="status">{t('Some mailboxes could only be loaded from the cache.')}</p>}
                {!currentSnapshot && <p className="db-unified-notice" role="status">{t('Loading…')}</p>}
                {currentSnapshot?.failed && <p className="db-unified-notice db-unified-notice--error" role="alert">{t('Could not load the unified inbox.')}</p>}
                {!!currentSnapshot?.unavailable && <p className="db-unified-notice" role="status">{t('Some account mailboxes are unavailable.')}</p>}
                {currentSnapshot?.fallback && query && <p className="db-unified-notice" role="status">{t('Searching loaded message headers only.')}</p>}
                {currentSnapshot && !currentSnapshot.failed && !rows.length && (
                    <div className="db-unified-empty">
                        <p>{query ? t('No matching messages.') : t('No cached messages in this view.')}</p>
                    </div>
                )}
                {selectable.length > 0 && (
                    <div className="db-unified-actions">
                        <label className="db-unified-select-all">
                            <input
                                type="checkbox"
                                checked={allSelected}
                                disabled={busy}
                                onChange={() => setSelected((current) => {
                                    const next = new Set(current)
                                    for (const mail of selectable) {
                                        if (allSelected) next.delete(rowKey(mail))
                                        else next.add(rowKey(mail))
                                    }
                                    return next
                                })}
                            />
                            <span>{t(query ? 'Select all matching messages' : 'Select all loaded messages')}</span>
                            {selectedRows.length > 0 && (
                                <span className="db-unified-selected-badge">{selectedRows.length}</span>
                            )}
                        </label>
                        <div className="db-unified-action-buttons">
                            {actions.map(([action, label]) => (
                                <button
                                    type="button"
                                    key={action}
                                    className={`db-unified-action-btn${action === 'trash' || action === 'spam' ? ' db-unified-action-btn--danger' : ''}`}
                                    disabled={busy || !selectedRows.length || (!online && Boolean(standardFolders[action]))}
                                    onClick={() => void applyAction(action)}
                                >
                                    {t(label)}
                                </button>
                            ))}
                        </div>
                    </div>
                )}
                {actionResult && (
                    <p className={`db-unified-notice${actionResult.error ? ' db-unified-notice--error' : ''}`} role="status">
                        {actionResult.error
                            ? t('Could not mark all messages as read.')
                            : t('Queued actions: {{queued}}. Could not queue: {{failed}}.', actionResult)}
                    </p>
                )}
                <ul className="db-unified-list">
                    {rows.map((mail) => {
                        const key = rowKey(mail)
                        const isSelected = selected.has(key)
                        const isUnread = !mail.seen
                        const snippet = mail.preview_snippet || mail.snippet || ''
                        const party = unifiedRowCounterparty(mail, role)
                        return (
                            <li
                                key={key}
                                className={`db-unified-row${isUnread ? ' is-unread' : ''}${isSelected ? ' is-selected' : ''}`}
                            >
                                <span className={`db-unified-unread-dot${isUnread ? ' visible' : ''}`} aria-hidden="true" />
                                <input
                                    type="checkbox"
                                    className="db-unified-checkbox"
                                    checked={isSelected}
                                    disabled={busy || !(mail.uid_validity > 0)}
                                    aria-label={t('Select {{subject}}', { subject: mail.subject || t('(no subject)') })}
                                    onChange={(event) => {
                                        const checked = event.target.checked
                                        setSelected((current) => {
                                            const next = new Set(current)
                                            if (checked) next.add(key)
                                            else next.delete(key)
                                            return next
                                        })
                                    }}
                                />
                                <button
                                    type="button"
                                    className="db-unified-row-btn"
                                    onClick={() => onOpen(normalizeUnifiedMailRow(mail))}
                                >
                                    <Avatar
                                        email={party.address}
                                        name={party.name}
                                        accountId={mail.accountId}
                                        size={32}
                                    />
                                    <span className="db-unified-sender" title={party.address || undefined}>
                                        {party.outgoing && <span className="db-unified-sender-prefix">{t('To:')}</span>}
                                        <bdi className="db-unified-sender-name">{party.name}</bdi>
                                        {party.others > 0 && <span className="db-unified-sender-more">+{party.others}</span>}
                                    </span>
                                    <span className="db-unified-content">
                                        <span className="db-unified-subject" dir="auto">
                                            {isUnread ? <strong>{mail.subject || t('(no subject)')}</strong> : (mail.subject || t('(no subject)'))}
                                        </span>
                                        {snippet && <span className="db-unified-snippet" dir="auto">{snippet}</span>}
                                    </span>
                                    <span className="db-unified-meta">
                                        {mail.flagged && <span className="db-unified-star" aria-label={t('Starred')}>★</span>}
                                        {mail.accountEmail && <span className="db-unified-account-pill">{mail.accountEmail}</span>}
                                        <time className="db-unified-date">{formatDate(mail.date)}</time>
                                    </span>
                                </button>
                            </li>
                        )
                    })}
                </ul>
                {currentSnapshot?.hasMore && (
                    <div className="db-unified-footer">
                        <button
                            type="button"
                            className="db-unified-btn"
                            onClick={() => setPagination({ viewKey, page: page + 1 })}
                        >
                            {t('Load more')}
                        </button>
                    </div>
                )}
            </div>
        </section>
    )
}
