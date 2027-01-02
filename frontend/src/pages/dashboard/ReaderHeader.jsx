import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Avatar from '../../components/Avatar.jsx'
import { parseComposeRecipients } from '../../utils/compose.js'
import { normalizeSenderAddress } from '../../utils/senderScreener.js'
import { copyTextToClipboard } from '../../utils/externalLinks.js'
import { notify } from '../../utils/notify.js'
import { copyableSenderAddress } from '../../utils/senderCopy.js'
import { ActionMenu } from './MailToolbar.jsx'
import './ReaderMeta.css'

const COPY_FEEDBACK_MS = 2000

/**
 * The sender's address as a button that copies exactly that mailbox (case
 * and `+tag` kept, no display name or angle brackets). Mount it with a key
 * per account + message + address: a copy that finishes after the reader has
 * moved on reports nothing, so its result never lands on another message.
 */
export function SenderCopyButton({ address, asName = false }) {
    const { t } = useTranslation()
    const [copied, setCopied] = useState(false)
    const mountedRef = useRef(false)
    const timerRef = useRef(null)

    useEffect(() => {
        mountedRef.current = true
        return () => {
            mountedRef.current = false
            window.clearTimeout(timerRef.current)
        }
    }, [])

    const copy = async () => {
        window.clearTimeout(timerRef.current)
        setCopied(false)
        try {
            await copyTextToClipboard(address, { throwOnError: true })
        } catch {
            if (mountedRef.current) notify.error(t('Could not copy to clipboard'))
            return
        }
        if (!mountedRef.current) return
        setCopied(true)
        // The toast is the spoken confirmation (a polite status region); it
        // never repeats the address.
        notify.success(t('Copied'))
        timerRef.current = window.setTimeout(() => {
            if (mountedRef.current) setCopied(false)
        }, COPY_FEEDBACK_MS)
    }

    const label = t('Copy sender address {{address}}', { address })
    return (
        <button
            type="button"
            className={`db-reader-sender__copy${asName ? ' db-reader-sender__copy--name' : ''}${copied ? ' is-copied' : ''}`}
            aria-label={label}
            title={label}
            onClick={() => { void copy() }}
        >
            <bdi className="db-reader-sender__copy-text">{address}</bdi>
            <span className="db-reader-sender__copy-mark" aria-hidden="true">{copied ? '✓' : ''}</span>
        </button>
    )
}

/**
 * The notice lines above the message, in two tiers.
 *
 * `trust` holds the security banners (sender authentication and S/MIME). They
 * keep their own markup and colours and are always shown in full: a failed
 * signature or a spoofed sender is never folded away behind a counter.
 *
 * `children` are the low-priority notices (screener, follow-up, unsubscribe).
 * They decide for themselves whether they render, so their order is their
 * priority; CSS shows the first as one quiet line and the rest open behind a
 * labelled counter. `resetKey` (the message id) folds them again whenever a
 * different message opens.
 */
export function ReaderNotices({ trust = null, resetKey = null, children }) {
    const { t } = useTranslation()
    const trustRef = useRef(null)
    const listRef = useRef(null)
    const [counts, setCounts] = useState({ trust: 0, info: 0 })
    const [expanded, setExpanded] = useState(false)

    useEffect(() => {
        setExpanded(false)
    }, [resetKey])

    useEffect(() => {
        const lists = [trustRef.current, listRef.current].filter(Boolean)
        if (lists.length === 0) return undefined
        const update = () => {
            const next = {
                trust: trustRef.current?.childElementCount ?? 0,
                info: listRef.current?.childElementCount ?? 0,
            }
            setCounts((prev) => (prev.trust === next.trust && prev.info === next.info ? prev : next))
        }
        update()
        if (typeof MutationObserver === 'undefined') return undefined
        const observer = new MutationObserver(update)
        for (const list of lists) observer.observe(list, { childList: true })
        return () => observer.disconnect()
    }, [])

    const hiddenCount = Math.max(0, counts.info - 1)
    const moreLabel = expanded ? t('Collapse') : t('…and {{count}} more', { count: hiddenCount })

    return (
        <div
            className={`db-reader-notices${expanded ? ' is-expanded' : ''}`}
            hidden={counts.trust === 0 && counts.info === 0}
        >
            <div className="db-reader-notices__trust" ref={trustRef} hidden={counts.trust === 0}>{trust}</div>
            <div className="db-reader-notices__info" hidden={counts.info === 0}>
                <div className="db-reader-notices__list" ref={listRef}>{children}</div>
                {hiddenCount > 0 && (
                    <button
                        type="button"
                        className="db-reader-notices__more"
                        aria-expanded={expanded}
                        aria-label={moreLabel}
                        title={moreLabel}
                        onClick={() => setExpanded((value) => !value)}
                    >
                        {expanded ? '−' : `+${hiddenCount}`}
                    </button>
                )}
            </div>
        </div>
    )
}

/**
 * Subject on its own line, then sender, recipients, time and the actions.
 * `children` (the notice line) sit directly under the header.
 * `renderSenderDetails(address, name)` fills the folded "Sender details" panel
 * and is only called while the panel is open.
 */
export default function ReaderHeader({
    accountId,
    accountEmail,
    subject,
    mail,
    content,
    dateLabel,
    shortDate,
    onBack = null,
    onReply = null,
    onForward = null,
    actions = null,
    menuGroups = [],
    toggleSlotRef = null,
    focusMode = null,
    renderSenderDetails = null,
    children = null,
}) {
    const { t } = useTranslation()
    const [detailsOpen, setDetailsOpen] = useState(false)
    const [senderOpen, setSenderOpen] = useState(false)
    const senderPanelId = useId()
    const address = `${content?.from_address || mail?.address || ''}`.trim()
    const name = `${content?.from_name || mail?.name || ''}`.trim() || address || t('Unknown')
    const copyAddress = copyableSenderAddress(address)
    const copyKey = JSON.stringify([accountId ?? null, mail?.mailbox ?? null, mail?.uid_validity ?? null, mail?.id ?? content?.id ?? null, copyAddress])
    const to = `${content?.to || mail?.recipient_to || ''}`.trim()
    const cc = `${content?.cc || ''}`.trim()
    const bcc = `${content?.bcc || ''}`.trim()
    const recipients = parseComposeRecipients(to)
    const onlyMe = !cc && recipients.length === 1
        && normalizeSenderAddress(recipients[0]) === normalizeSenderAddress(accountEmail)
    // There is nothing to learn about your own address.
    const canShowSender = !!renderSenderDetails && !!copyAddress
        && normalizeSenderAddress(copyAddress) !== normalizeSenderAddress(accountEmail)

    return (
        <>
            <header className="db-reader-header">
                <div className="db-reader-header__title">
                    {onBack && (
                        <button type="button" className="db-mail-action-btn db-reader-back" onClick={onBack} title={t('Back')} aria-label={t('Back')}>
                            <img alt="" src="/img/icons/arrow-no-tail.svg" className="svg-icon-inline" />
                        </button>
                    )}
                    <h2 className="db-mail-content-subject" title={subject}>{subject}</h2>
                </div>
                <div className="db-reader-header__meta">
                    <Avatar email={address} name={name} accountId={accountId} size={32} className="db-reader-avatar" />
                    <div className="db-reader-sender">
                        <div className="db-reader-sender__line">
                            {copyAddress && address === name ? (
                                <strong className="db-reader-sender__name">
                                    <SenderCopyButton key={copyKey} address={copyAddress} asName />
                                </strong>
                            ) : (
                                <strong className="db-reader-sender__name">{name}</strong>
                            )}
                            {address && address !== name && (copyAddress
                                ? <SenderCopyButton key={copyKey} address={copyAddress} />
                                : <span className="db-reader-sender__address">{address}</span>)}
                            <time className="db-reader-sender__time" title={dateLabel}>{shortDate || dateLabel}</time>
                        </div>
                        <div className="db-reader-sender__toggles">
                            <button
                                type="button"
                                className="db-reader-recipients"
                                aria-expanded={detailsOpen}
                                title={t('Details')}
                                onClick={() => setDetailsOpen((open) => !open)}
                            >
                                <span>{onlyMe ? t('To me') : (to ? `${t('To:')} ${to}` : t('Details'))}</span>
                                <img alt="" src="/img/icons/arrow-no-tail.svg" className="svg-icon-inline" />
                            </button>
                            {canShowSender && (
                                <button
                                    type="button"
                                    className="db-reader-recipients db-reader-sender-toggle"
                                    aria-expanded={senderOpen}
                                    aria-controls={senderOpen ? senderPanelId : undefined}
                                    onClick={() => setSenderOpen((open) => !open)}
                                >
                                    <span>{t('Sender details')}</span>
                                    <img alt="" src="/img/icons/arrow-no-tail.svg" className="svg-icon-inline" />
                                </button>
                            )}
                        </div>
                    </div>
                    <div className="db-mail-content-actions">
                        {onReply && (
                            <button type="button" className="db-mail-action-btn" onClick={onReply} title={t('Reply')} aria-label={t('Reply')}>
                                <img alt="" src="/img/icons/reply.svg" className="svg-icon-inline" />
                            </button>
                        )}
                        {onForward && (
                            <button type="button" className="db-mail-action-btn" onClick={onForward} title={t('Forward')} aria-label={t('Forward')}>
                                <img alt="" src="/img/icons/forward.svg" className="svg-icon-inline" />
                            </button>
                        )}
                        {actions}
                        {focusMode && (
                            <button
                                type="button"
                                ref={focusMode.buttonRef}
                                className={`db-mail-action-btn db-reader-focus-toggle${focusMode.active ? ' is-active' : ''}`}
                                onClick={focusMode.onToggle}
                                aria-pressed={Boolean(focusMode.active)}
                                aria-label={t('Focus reading')}
                                aria-describedby={focusMode.disabledReason ? `${focusMode.id}-reason` : undefined}
                                title={focusMode.disabledReason
                                    || (focusMode.hint ? `${t('Focus reading')} (${focusMode.hint})` : t('Focus reading'))}
                                disabled={Boolean(focusMode.disabledReason)}
                            >
                                <img alt="" src="/img/icons/columns-1.svg" className="svg-icon-inline" />
                                {focusMode.disabledReason && (
                                    <span id={`${focusMode.id}-reason`} className="db-reader-meta-visually-hidden">{focusMode.disabledReason}</span>
                                )}
                            </button>
                        )}
                        {toggleSlotRef && <div className="db-reader-toggle-slot" data-reader-tools="" ref={toggleSlotRef} />}
                        <ActionMenu groups={menuGroups} label={t('More actions')} buttonClassName="db-mail-action-btn" />
                    </div>
                </div>
                {detailsOpen && (
                    <div className="db-reader-details">
                        <div className="db-mail-meta"><strong>{t('From:')}</strong> {name !== address ? `${name} <${address}>` : address}</div>
                        {!!to && <div className="db-mail-meta"><strong>{t('To:')}</strong> {to}</div>}
                        {!!cc && <div className="db-mail-meta"><strong>{t('CC:')}</strong> {cc}</div>}
                        {!!bcc && <div className="db-mail-meta"><strong>{t('BCC:')}</strong> {bcc}</div>}
                        <div className="db-mail-meta"><strong>{t('Date:')}</strong> {dateLabel}</div>
                    </div>
                )}
                {canShowSender && senderOpen && (
                    <div id={senderPanelId} className="db-reader-sender-panel">
                        {renderSenderDetails(copyAddress, name)}
                    </div>
                )}
            </header>
            {children}
        </>
    )
}
