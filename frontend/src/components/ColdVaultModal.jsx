import { useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { createFocusTrap } from '../utils/focusTrap.js'
import { buildColdVaultIndex, planColdVault, verifyColdVaultManifest } from '../utils/coldVault.js'
import './ColdVaultModal.css'

const PAGE_SIZE = 50
const EMPTY = []

function formatBytes(bytes, language) {
    const unit = Math.min(4, Math.floor(Math.log2(bytes || 1) / 10))
    const value = (bytes / (1024 ** unit)).toLocaleString(language, { maximumFractionDigits: 1 })
    return `${value} ${['B', 'KiB', 'MiB', 'GiB', 'TiB'][unit]}`
}

function ArchivePlan({ messages = EMPTY, accountId, accountLabel, now, busy, onCreate, run }) {
    const { t, i18n } = useTranslation()
    const [age, setAge] = useState('1')
    const [date, setDate] = useState('')
    const [starred, setStarred] = useState(true)
    const [unread, setUnread] = useState(true)
    const plan = useMemo(() => planColdVault(messages, {
        accountId, now, years: Number(age), cutoff: age === 'custom' ? date : undefined,
        excludeStarred: starred, excludeUnread: unread,
    }), [messages, accountId, now, age, date, starred, unread])
    const unavailable = plan.skipped.missing + plan.skipped.oversize + plan.skipped.incomplete

    return (
        <>
            <p className="cold-vault__notice">{t('Creates a verified local copy only — nothing is deleted from your mail server.')}</p>
            {accountLabel && <strong><bdi>{accountLabel}</bdi></strong>}
            <fieldset disabled={busy} className="cold-vault__fields">
                <label>
                    {t('Archive messages')}
                    <select value={age} onChange={event => setAge(event.target.value)}>
                        <option value="1">{t('Older than 1 year')}</option>
                        <option value="2">{t('Older than 2 years')}</option>
                        <option value="custom">{t('Custom cutoff')}</option>
                    </select>
                </label>
                {age === 'custom' && (
                    <label>
                        {t('Before date (UTC)')}
                        <input type="date" required value={date} onChange={event => setDate(event.target.value)} />
                    </label>
                )}
                <label>
                    <input type="checkbox" checked={starred} onChange={event => setStarred(event.target.checked)} />
                    {t('Exclude starred messages')}
                </label>
                <label>
                    <input type="checkbox" checked={unread} onChange={event => setUnread(event.target.checked)} />
                    {t('Exclude unread messages')}
                </label>
            </fieldset>
            <div role="status" aria-atomic="true">
                <dl className="cold-vault__stats">
                    <div><dt>{t('Selected messages')}</dt><dd>{plan.candidates.length}</dd></div>
                    <div><dt>{t('Estimated message size')}</dt><dd><bdi>{formatBytes(plan.estimatedBytes, i18n.language)}</bdi></dd></div>
                    <div><dt>{t('IMAP space freed')}</dt><dd><bdi>{formatBytes(plan.imapSavedBytes, i18n.language)}</bdi></dd></div>
                </dl>
                {plan.unknownSizes > 0 && <p>{t('Messages with unknown size')} · {plan.unknownSizes}</p>}
                {unavailable > 0 && <p>{t('Skipped incomplete or oversized messages')} · {unavailable}</p>}
            </div>
            {onCreate ? (
                <button type="button" className="cold-vault__primary" disabled={busy || !plan.candidates.length}
                    onClick={() => run(signal => onCreate({ accountId, accountLabel, plan, signal }))}>
                    {t('Create archive')}
                </button>
            ) : <p>{t('Archive creation is unavailable.')}</p>}
        </>
    )
}

function useIntegrity(vault) {
    const [attempt, setAttempt] = useState(0)
    const [status, setStatus] = useState('checking')
    useEffect(() => {
        const controller = new AbortController()
        const { signal } = controller
        const { manifest, records, readRaw, accountLabel } = vault
        if (!manifest) {
            setStatus('unavailable')
            return
        }
        setStatus('checking')
        verifyColdVaultManifest(manifest, records, { readRaw, accountLabel, signal }).then(ok => {
            if (!signal.aborted) setStatus(ok ? 'match' : 'mismatch')
        }).catch(() => {
            if (!signal.aborted) setStatus('unavailable')
        })
        return () => controller.abort()
    }, [vault, attempt])
    return { status, retry: () => setAttempt(attempt + 1) }
}

function utcDate(ms) {
    return new Date(ms).toISOString().slice(0, 10)
}

function IntegrityReport({ vault, status, retry }) {
    const { t } = useTranslation()
    const { manifest } = vault
    const labels = {
        checking: t('Checking SHA-256…'),
        match: t('SHA-256 verified'),
        mismatch: t('SHA-256 mismatch'),
        unavailable: t('Could not verify SHA-256'),
    }
    return (
        <div className="cold-vault__row">
            <strong><bdi>{String(vault.accountLabel ?? vault.manifest?.accountLabel ?? '')}</bdi></strong>
            <span className="cold-vault__badge" role="status" data-status={status}>
                {labels[status]}
            </span>
            {vault.partial && <strong>{t('Partial archive')}</strong>}
            <button type="button" disabled={status === 'checking'} onClick={retry}>
                {t('Verify again')}
            </button>
            {status === 'match' && (
                <details>
                    <summary>{t('Details')}</summary>
                    <p>{t('Total messages')} · {manifest.messageCount}</p>
                    {manifest.dateRange && (
                        <p>{t('Date')} · <bdi>{utcDate(manifest.dateRange.from)} – {utcDate(manifest.dateRange.to)}</bdi></p>
                    )}
                    <p>SHA-256 · <code dir="ltr">{manifest.inventorySha256}</code></p>
                </details>
            )}
        </div>
    )
}

function ArchiveBrowser({ vault }) {
    const { t } = useTranslation()
    const { status, retry } = useIntegrity(vault)
    const verified = status === 'match' ? vault.manifest : undefined
    const search = useMemo(() => buildColdVaultIndex(vault.records, verified), [vault.records, verified])
    const [filters, setFilters] = useState({ query: '', from: '', to: '' })
    const [limit, setLimit] = useState(PAGE_SIZE)
    const results = useMemo(() => search(filters, limit + 1), [search, filters, limit])
    const more = results.length > limit

    function update(values) {
        setFilters({ ...filters, ...values })
        setLimit(PAGE_SIZE)
    }

    return (
        <>
            <IntegrityReport vault={vault} status={status} retry={retry} />
            <div className="cold-vault__fields">
                <label>
                    {t('Search sender or subject')}
                    <input type="search" autoComplete="off" spellCheck={false} value={filters.query}
                        onChange={event => update({ query: event.target.value })} />
                </label>
                <label>
                    {t('Has attachments')}
                    <input type="checkbox" checked={!!filters.hasAttachment}
                        onChange={event => update({ hasAttachment: event.target.checked || undefined })} />
                </label>
                <label>
                    {t('From date (UTC)')}
                    <input type="date" max={filters.to} value={filters.from} onChange={event => update({ from: event.target.value })} />
                </label>
                <label>
                    {t('Through date (UTC)')}
                    <input type="date" min={filters.from} value={filters.to} onChange={event => update({ to: event.target.value })} />
                </label>
            </div>
            <p role="status">
                {more ? t('Search results') : results.length ? t('Search results found', { count: results.length }) : t('No results')}
            </p>
            <ul className="cold-vault__results">
                {results.slice(0, limit).map(item => (
                    <li key={JSON.stringify([item.folder, item.uid, item.generation])}>
                        <strong dir="auto">{item.subject || t('(No subject)')}</strong>
                        <div className="cold-vault__row">
                            <bdi>{item.sender || t('Unknown sender')}</bdi>
                            {Number.isFinite(item.dateMs) && <time dir="ltr">{utcDate(item.dateMs)}</time>}
                            {item.hasAttachment && <span>{t('Has attachments')}</span>}
                        </div>
                    </li>
                ))}
            </ul>
            {more && <button type="button" onClick={() => setLimit(limit + PAGE_SIZE)}>{t('Load more')}</button>}
        </>
    )
}

/**
 * onCreate({accountId, accountLabel, plan, signal}) and onOpen({signal})
 * own the native encrypted file dialogs, sealing and independent reopen.
 * Return { records, manifest, accountLabel?, readRaw?, partial? }, or null
 * on cancellation. initialVault accepts that same read-only snapshot.
 */
export default function ColdVaultModal({ open, ...props }) {
    return open ? <VaultDialog key={props.accountId} {...props} /> : null
}

function VaultDialog({ initialVault, onOpen, onClose, ...props }) {
    const { t } = useTranslation()
    const id = useId()
    const dialogRef = useRef(null)
    const operation = useRef(null)
    const [busy, setBusy] = useState(false)
    const [failed, setFailed] = useState(false)
    const [session, setSession] = useState({ vault: initialVault, version: 0 })
    const [tab, setTab] = useState(initialVault ? 1 : 0)
    const close = useEffectEvent(() => onClose?.())

    useLayoutEffect(() => {
        const dialog = dialogRef.current
        const previous = document.activeElement
        dialog.showModal()
        const release = createFocusTrap(dialog, { onEscape: close })
        dialog.querySelector('[aria-selected="true"]').focus()
        return () => {
            operation.current?.abort()
            release()
            dialog.close()
            if (previous?.isConnected) previous.focus()
        }
    }, [])

    function selectTab(index) {
        setTab(index)
        setFailed(false)
        dialogRef.current.querySelectorAll('[role="tab"]')[index].focus()
    }

    async function run(action) {
        if (operation.current) return
        const controller = new AbortController()
        operation.current = controller
        setBusy(true)
        setFailed(false)
        try {
            const vault = await action(controller.signal)
            if (!vault || controller.signal.aborted) return
            if (!Array.isArray(vault.records)) throw new TypeError('Invalid vault')
            setSession(previous => ({ vault, version: previous.version + 1 }))
            selectTab(1)
        } catch {
            if (!controller.signal.aborted) setFailed(true)
        } finally {
            operation.current = null
            if (!controller.signal.aborted) setBusy(false)
        }
    }

    return (
        <dialog className="cold-vault" ref={dialogRef} aria-labelledby={id} aria-modal="true"
            onCancel={event => { event.preventDefault(); onClose?.() }}
            onKeyDown={event => {
                if (!['Tab', 'Escape'].includes(event.key)) event.stopPropagation()
            }}>
            <div className="cold-vault__row">
                <h2 id={id}>{t('Cold Vault')}</h2>
                <button type="button" onClick={onClose}>{t('Close')}</button>
            </div>
            <div role="tablist" aria-labelledby={id} onKeyDown={event => {
                if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
                    event.preventDefault()
                    selectTab(event.key === 'Home' ? 0 : event.key === 'End' ? 1 : 1 - tab)
                }
            }}>
                {[t('Create archive'), t('Browse & verify')].map((label, i) => (
                    <button type="button" role="tab" id={`${id}-tab${i}`} key={i} aria-selected={tab === i}
                        aria-controls={`${id}-panel${i}`} tabIndex={tab === i ? 0 : -1} onClick={() => selectTab(i)}>
                        {label}
                    </button>
                ))}
            </div>
            {busy && <p role="status">{t('Working...')}</p>}
            {failed && <p role="alert">{t('Could not create or open the archive.')}</p>}
            <section role="tabpanel" id={`${id}-panel0`} aria-labelledby={`${id}-tab0`} hidden={tab !== 0}>
                <ArchivePlan {...props} busy={busy} run={run} />
            </section>
            <section role="tabpanel" id={`${id}-panel1`} aria-labelledby={`${id}-tab1`} hidden={tab !== 1}>
                {onOpen && <button type="button" disabled={busy} onClick={() => run(signal => onOpen({ signal }))}>{t('Open archive')}</button>}
                {session.vault
                    ? <ArchiveBrowser key={session.version} vault={session.vault} />
                    : <p>{t('No archive open.')}</p>}
            </section>
        </dialog>
    )
}
