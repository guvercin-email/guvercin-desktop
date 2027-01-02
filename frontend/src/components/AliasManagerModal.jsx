import { useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { createFocusTrap } from '../utils/focusTrap.js'
import {
    createAliasDirectory, filterAliases, generateCatchAllAlias, generatePlusAlias,
    MAX_BACKUP_BYTES, MAX_NOTE_LENGTH, MAX_SERVICE_LENGTH, randomAliasTag,
} from '../utils/emailAliases.js'
import './AliasManagerModal.css'

const PAGE_SIZE = 25

function nextTag() {
    try {
        return randomAliasTag()
    } catch {
        return ''
    }
}

function downloadBackup(json) {
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
    link.download = 'guvercin-aliases.json'
    try {
        link.click()
    } finally {
        setTimeout(() => URL.revokeObjectURL(link.href), 1000)
    }
}

// Remount on account changes so drafts, results and in-flight notices stay scoped.
export default function AliasManagerModal({ open = true, accountId, ...props }) {
    if (!open || accountId == null) return null
    return <AliasDialog key={accountId} accountId={accountId} {...props} />
}

function AliasDialog({ accountId, accountEmail, onClose }) {
    const { t } = useTranslation()
    const titleId = useId()
    const helpId = useId()
    const dialogRef = useRef(null)
    const serviceRef = useRef(null)
    const searchRef = useRef(null)
    const fileRef = useRef(null)
    const [directory] = useState(() => {
        try {
            return createAliasDirectory(accountId)
        } catch {
            return null
        }
    })
    const [items, setItems] = useState(() => {
        try {
            return directory?.list() ?? null
        } catch {
            return null
        }
    })
    const [query, setQuery] = useState('')
    const [status, setStatus] = useState('all')
    const [limit, setLimit] = useState(PAGE_SIZE)
    const [notice, setNotice] = useState('')
    const [busy, setBusy] = useState(false)

    const close = useEffectEvent(() => onClose?.())
    useLayoutEffect(() => {
        const dialog = dialogRef.current
        const opener = document.activeElement
        if (dialog.showModal) dialog.showModal()
        else dialog.open = true
        const release = createFocusTrap(dialog, { onEscape: close })
        serviceRef.current?.focus()
        return () => {
            release()
            dialog.close?.()
            if (opener?.isConnected) opener.focus()
        }
    }, [])

    function update(action, message) {
        try {
            setItems(action())
            setNotice(message)
            return true
        } catch {
            setNotice(t('Could not update the local alias directory.'))
            return false
        }
    }

    async function copy(address, created = false) {
        // Another window may have disabled or deleted the visible row.
        if (!created) {
            try {
                const latest = directory.list()
                setItems(latest)
                if (!latest.some(item => item.address === address && item.status === 'active')) {
                    setNotice(t('This alias is no longer active.'))
                    searchRef.current.focus()
                    return
                }
            } catch {
                setNotice(t('Could not open the local alias directory.'))
                return
            }
        }
        setBusy(true)
        setNotice('')
        try {
            await navigator.clipboard.writeText(address)
            try {
                setItems(directory.markUsed(address))
                setNotice(created ? t('Alias created and copied.') : t('Copied'))
            } catch {
                setNotice(t('Copied, but the last used time could not be saved.'))
            }
        } catch {
            setNotice(created ? t('Alias saved. Copy failed.') : t('Could not copy to clipboard'))
        } finally {
            setBusy(false)
        }
    }

    function create(entry) {
        if (!update(() => directory.add(entry), '')) return false
        setQuery('')
        setStatus('all')
        void copy(entry.address, true)
        return true
    }

    async function importBackup(event) {
        const file = event.target.files[0]
        event.target.value = ''
        if (!file) return
        setBusy(true)
        try {
            if (file.size > MAX_BACKUP_BYTES) throw new RangeError()
            const json = await file.text()
            if (!dialogRef.current) return
            setItems(directory.importJSON(json))
            setNotice(t('Backup imported. Existing aliases were kept.'))
        } catch {
            setNotice(t('Could not import this JSON backup for the current account.'))
        } finally {
            setBusy(false)
        }
    }

    function exportBackup() {
        try {
            downloadBackup(directory.exportJSON())
            setNotice(t('Backup download started.'))
        } catch {
            setNotice(t('Could not export aliases.'))
        }
    }

    const results = filterAliases(items ?? [], { query, status })
    return (
        <dialog ref={dialogRef} className="alias-manager" aria-modal="true" aria-labelledby={titleId}
            onCancel={event => { event.preventDefault(); onClose?.() }}>
            <header>
                <h2 id={titleId}>{t('Email aliases')}</h2>
                <button type="button" onClick={onClose} aria-label={t('Close')}>×</button>
            </header>
            <div className="alias-manager__body">
                {items === null ? <p role="alert">{t('Could not open the local alias directory.')}</p> : <>
                    <AliasGenerator accountEmail={accountEmail} serviceRef={serviceRef} busy={busy} onCreate={create} />
                    <div className="alias-manager__row">
                        <label>{t('Search aliases')}
                            <input type="search" ref={searchRef} value={query} autoComplete="off" spellCheck={false}
                                onChange={event => setQuery(event.target.value)} />
                        </label>
                        <label>{t('Status')}
                            <select value={status} onChange={event => setStatus(event.target.value)}>
                                <option value="all">{t('All')}</option>
                                <option value="active">{t('Active')}</option>
                                <option value="disabled">{t('Disabled')}</option>
                            </select>
                        </label>
                    </div>
                    <p id={helpId}>{t('Disabling or deleting an alias here does not stop email delivery.')}</p>
                    {results.length === 0 && <p>{items.length ? t('No matching aliases.') : t('No aliases yet.')}</p>}
                    <ul aria-describedby={helpId}>
                        {results.slice(0, limit).map(({ address, service, note, status: state }) => {
                            const active = state === 'active'
                            const toggle = active ? t('Disable') : t('Enable')
                            return (
                                <li key={address}>
                                    <div className="alias-manager__entry">
                                        <strong dir="auto">{service}</strong>
                                        <span>{active ? t('Active') : t('Disabled')}</span>
                                        <bdi dir="ltr">{address}</bdi>
                                        {note && <p dir="auto">{note}</p>}
                                    </div>
                                    <div className="alias-manager__actions">
                                        <button disabled={!active || busy} aria-label={t('Copy') + ' ' + address}
                                            onClick={() => copy(address)}>{t('Copy')}</button>
                                        <button disabled={busy} aria-label={toggle + ' ' + address} onClick={() => {
                                            if (update(() => directory.setStatus(address, active ? 'disabled' : 'active'),
                                                active ? t('Alias disabled.') : t('Alias enabled.')) && status !== 'all') {
                                                searchRef.current.focus()
                                            }
                                        }}>{toggle}</button>
                                        <button disabled={busy} aria-label={t('Delete') + ' ' + address} onClick={() => {
                                            if (update(() => directory.remove(address), t('Alias deleted.'))) searchRef.current.focus()
                                        }}>{t('Delete')}</button>
                                    </div>
                                </li>
                            )
                        })}
                    </ul>
                    {results.length > limit && <button onClick={() => setLimit(limit + PAGE_SIZE)}>{t('Load more')}</button>}
                    <div className="alias-manager__actions">
                        <button disabled={busy || !items.length} onClick={exportBackup}>{t('Export backup')}</button>
                        <button disabled={busy} onClick={() => fileRef.current.click()}>{t('Import backup')}</button>
                        <input hidden type="file" ref={fileRef} accept=".json,application/json" onChange={importBackup}
                            aria-label={t('Backup file')} />
                    </div>
                    <p>{t('JSON backups include addresses and notes in plain text.')}</p>
                </>}
            </div>
            <footer>
                <strong role="status" aria-live="polite" aria-atomic="true">{notice}</strong>
                <p>{t('Stored locally on this device. No external alias service required.')}</p>
            </footer>
        </dialog>
    )
}

function AliasGenerator({ accountEmail, serviceRef, busy, onCreate }) {
    const { t } = useTranslation()
    const [mode, setMode] = useState(accountEmail ? 'plus' : 'catchAll')
    const [service, setService] = useState('')
    const [domain, setDomain] = useState('')
    const [note, setNote] = useState('')
    const [includeService, setIncludeService] = useState(false)
    const [tag, setTag] = useState(nextTag)
    const plus = mode === 'plus'
    const prefix = includeService ? service : ''
    let address = ''
    let error = ''
    if (service.trim()) {
        try {
            address = plus ? generatePlusAlias(accountEmail, tag, prefix)
                : generateCatchAllAlias(domain.trim(), prefix, tag)
        } catch {
            error = !tag ? t('Secure random generation is unavailable.')
                : plus ? t('This address cannot accept a plus tag.') : t('Enter a valid catch-all domain.')
        }
    }

    function submit(event) {
        event.preventDefault()
        if (!busy && address && onCreate({ address, service, note })) {
            setTag(nextTag())
            setService('')
            setNote('')
            serviceRef.current.focus()
        }
    }

    return (
        <form onSubmit={submit} autoComplete="off" spellCheck={false}>
            <div className="alias-manager__row">
                <label>{t('Website or service')}
                    <input ref={serviceRef} value={service} required maxLength={MAX_SERVICE_LENGTH}
                        onChange={event => setService(event.target.value)} />
                </label>
                <label>{t('Alias type')}
                    <select value={mode} onChange={event => setMode(event.target.value)}>
                        {accountEmail && <option value="plus">{t('Plus address')}</option>}
                        <option value="catchAll">{t('Catch-all domain')}</option>
                    </select>
                </label>
            </div>
            {!plus && <label>{t('Domain')}
                <input dir="ltr" value={domain} required maxLength={253} onChange={event => setDomain(event.target.value)} />
            </label>}
            <p>{plus ? t('Plus addresses reveal your base address. Check that your provider supports plus tags.')
                : t('Use a domain you own with catch-all delivery already enabled.')}</p>
            <label>{t('Notes')}
                <input value={note} maxLength={MAX_NOTE_LENGTH} onChange={event => setNote(event.target.value)} />
            </label>
            <label className="alias-manager__check">
                <input type="checkbox" checked={includeService} onChange={event => setIncludeService(event.target.checked)} />
                {t('Include the service name in the address')}
            </label>
            <div className="alias-manager__row">
                <output aria-label={t('Alias preview')} aria-live="polite">
                    {address ? <bdi dir="ltr">{address}</bdi> : error || t('Enter a service to preview an alias.')}
                </output>
                <button className="alias-manager__create" type="submit" disabled={busy || !address}>
                    {t('Create & Copy')}
                </button>
            </div>
        </form>
    )
}
