import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
    computeScrollTopForIndex,
    computeVisibleRange,
    createKeysetPager,
    createLruCache,
    nextIndexForKey,
} from '../../utils/virtualWindow.js'
import { DEFAULT_PAGE_SIZE, messagePageFetcher } from '../../utils/listApi.js'
import './VirtualMailList.css'

// Formatting dates is the costliest per-row work; rows scroll past many
// times, so keep recent results.
const dateLabels = createLruCache(4000)
const sameDay = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' })
const sameYear = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' })
const otherYear = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'short' })

function dateLabel(ms) {
    if (!ms) return { short: '', full: '' }
    const now = new Date()
    const key = `${ms}:${now.toDateString()}`
    const cached = dateLabels.get(key)
    if (cached) return cached
    const date = new Date(ms)
    const format = date.toDateString() === now.toDateString() ? sameDay
        : date.getFullYear() === now.getFullYear() ? sameYear : otherYear
    const label = { short: format.format(date), full: fullDate.format(date) }
    dateLabels.set(key, label)
    return label
}

const Row = function Row({ row, index, id, top, height, active, selected, onPick, onOpen, t }) {
    if (!row) {
        return (
            <div id={id} role="option" aria-selected="false" aria-busy="true" aria-posinset={index + 1}
                className="vml-row vml-row--placeholder" style={{ transform: `translateY(${top}px)`, height }}>
                <span className="vml-skeleton vml-skeleton--from" />
                <span className="vml-skeleton vml-skeleton--subject" />
            </div>
        )
    }
    const from = row.name || row.address || ''
    const subject = row.subject || t('(no subject)')
    const date = dateLabel(row.date_ms)
    // Plain text from the cache; one line, never fetched to fill the row.
    const snippet = typeof row.preview_snippet === 'string' ? row.preview_snippet.replace(/\s+/g, ' ').trim() : ''
    const className = ['vml-row', !row.seen && 'is-unread', row.flagged && 'is-flagged',
        selected && 'is-selected', active && 'is-active', snippet && 'has-snippet'].filter(Boolean).join(' ')
    return (
        <div id={id} role="option" aria-selected={selected} aria-posinset={index + 1}
            className={className} style={{ transform: `translateY(${top}px)`, height }}
            onClick={() => onPick(index)} onDoubleClick={() => onOpen(index)}>
            <span className="vml-state" aria-hidden="true" />
            <span className="vml-from" title={row.address || from}>{from}</span>
            <time className="vml-date" dateTime={row.date_ms ? new Date(row.date_ms).toISOString() : undefined}
                title={date.full}>{date.short}</time>
            <span className="vml-subject">{subject}</span>
            {row.flagged && <span className="vml-flag" aria-hidden="true">★</span>}
            {snippet && <span className="vml-snippet" dir="auto">{snippet}</span>}
            <span className="vml-sr">
                {[!row.seen && t('Unread'), row.flagged && t('Starred')].filter(Boolean).join(', ')}
            </span>
        </div>
    )
}

/**
 * A keyboard-accessible, virtualized message list for very large mailboxes.
 * Only the visible rows (plus `overscan`) are in the DOM, and only
 * `maxCachedPages` pages of rows stay in memory.
 *
 * `fetchPage` overrides the network source (tests, demos); keep it stable
 * with useCallback, since a new function restarts the list.
 */
export default function VirtualMailList({
    accountId,
    mailbox = 'INBOX',
    unreadOnly = false,
    starredOnly = false,
    search = '',
    itemHeight = 64,
    overscan = 6,
    pageSize = DEFAULT_PAGE_SIZE,
    maxCachedPages = 40,
    selectedId = null,
    onSelect,
    onOpen,
    fetchPage,
    ariaLabel,
    className = '',
}) {
    const { t } = useTranslation()
    const listId = useId()
    const viewportRef = useRef(null)
    const frameRef = useRef(0)
    const [pager, setPager] = useState(null)
    const [, setVersion] = useState(0)
    const [scrollTop, setScrollTop] = useState(0)
    const [viewportHeight, setViewportHeight] = useState(0)
    const [activeIndex, setActiveIndex] = useState(-1)

    useLayoutEffect(() => {
        cancelAnimationFrame(frameRef.current)
        const source = fetchPage
            ?? (accountId == null ? null : messagePageFetcher(accountId, { mailbox, unreadOnly, starredOnly, search }))
        if (!source) {
            setPager(null)
            return undefined
        }
        const next = createKeysetPager({
            fetchPage: source,
            pageSize,
            maxCachedPages,
            onChange: () => setVersion(version => version + 1),
        })
        setPager(next)
        setActiveIndex(-1)
        setScrollTop(0)
        if (viewportRef.current) viewportRef.current.scrollTop = 0
        return () => next.dispose()
    }, [accountId, mailbox, unreadOnly, starredOnly, search, pageSize, maxCachedPages, fetchPage])

    useLayoutEffect(() => {
        const element = viewportRef.current
        if (!element) return undefined
        setViewportHeight(element.clientHeight)
        if (typeof ResizeObserver === 'undefined') return undefined
        const observer = new ResizeObserver(() => setViewportHeight(element.clientHeight))
        observer.observe(element)
        return () => observer.disconnect()
    }, [])

    useEffect(() => () => cancelAnimationFrame(frameRef.current), [])

    const onScroll = useCallback((event) => {
        const top = event.currentTarget.scrollTop
        cancelAnimationFrame(frameRef.current)
        frameRef.current = requestAnimationFrame(() => setScrollTop(top))
    }, [])

    const totalCount = pager?.totalCount ?? 0
    const range = useMemo(
        () => computeVisibleRange({ totalCount, itemHeight, scrollTop, viewportHeight, overscan }),
        [totalCount, itemHeight, scrollTop, viewportHeight, overscan],
    )

    // The first request has no total yet; ask for the first page to learn it.
    const wantEnd = totalCount ? range.end : 1
    useEffect(() => {
        pager?.ensureRange(range.start, wantEnd)
    }, [pager, range.start, wantEnd])

    const rowsPerPage = Math.max(1, Math.floor(viewportHeight / itemHeight) - 1)
    const clampedActive = activeIndex >= totalCount ? totalCount - 1 : activeIndex
    const rowAt = useCallback(index => pager?.getRow(index), [pager])

    const scrollToIndex = useCallback((index) => {
        const element = viewportRef.current
        if (!element) return
        const top = computeScrollTopForIndex({
            index, itemHeight, scrollTop: element.scrollTop, viewportHeight: element.clientHeight, totalCount,
        })
        if (top !== element.scrollTop) {
            element.scrollTop = top
            setScrollTop(top)
        }
    }, [itemHeight, totalCount])

    const pick = useCallback((index) => {
        setActiveIndex(index)
        const row = rowAt(index)
        if (row) onSelect?.(row, index)
    }, [onSelect, rowAt])

    const open = useCallback((index) => {
        const row = rowAt(index)
        if (row) onOpen?.(row, index)
    }, [onOpen, rowAt])

    const onKeyDown = (event) => {
        if (event.altKey || event.ctrlKey || event.metaKey) return
        const next = nextIndexForKey(event.key, clampedActive, totalCount, rowsPerPage)
        if (next != null) {
            event.preventDefault()
            scrollToIndex(next)
            pick(next)
            return
        }
        if (clampedActive < 0) return
        if (event.key === 'Enter') {
            event.preventDefault()
            open(clampedActive)
        } else if (event.key === ' ') {
            event.preventDefault()
            pick(clampedActive)
        }
    }

    // Keyboard focus landing on the list starts at the selected or first row.
    const onFocus = (event) => {
        if (event.target !== event.currentTarget || clampedActive >= 0 || !totalCount) return
        setActiveIndex(0)
    }

    const rows = []
    for (let index = range.start; index < range.end; index += 1) {
        const row = rowAt(index)
        rows.push(
            <Row key={row ? `${row.uid_validity ?? ''}:${row.id}` : `pending-${index}`}
                row={row} index={index} id={`${listId}-row-${index}`}
                top={index * itemHeight} height={itemHeight}
                active={index === clampedActive}
                selected={row != null && selectedId != null && String(row.id) === String(selectedId)}
                onPick={pick} onOpen={open} t={t} />,
        )
    }

    const activeRendered = clampedActive >= range.start && clampedActive < range.end
    const error = pager?.error
    const loadingFirst = pager != null && pager.totalCount == null && !error
    const empty = pager != null && pager.totalCount === 0

    return (
        <div className={`vml ${className}`.trim()} style={{ '--vml-row-height': `${itemHeight}px` }}>
            <div
                ref={viewportRef}
                className="vml-viewport"
                role="listbox"
                tabIndex={0}
                aria-label={ariaLabel || t('Mail list')}
                aria-busy={pager?.isLoading || undefined}
                aria-activedescendant={activeRendered ? `${listId}-row-${clampedActive}` : undefined}
                onScroll={onScroll}
                onKeyDown={onKeyDown}
                onFocus={onFocus}
            >
                <div className="vml-spacer" style={{ height: range.totalHeight }}>
                    {rows}
                </div>
            </div>
            <div className="vml-status" role="status" aria-live="polite">
                {loadingFirst && <span>{t('Loading…')}</span>}
                {empty && <span>{t('No messages')}</span>}
                {error && (
                    <span className="vml-error">
                        {t('Could not load messages.')}{' '}
                        <button type="button" onClick={() => pager.retry()}>{t('Try again')}</button>
                    </span>
                )}
            </div>
        </div>
    )
}
