import { useEffect, useId, useMemo, useState } from 'react'
import { summarizeAttachments } from '../utils/v010Api.js'
import { isDesktopRuntime as isDesktopBackendAvailable } from '../utils/runtime.js'
import { useTranslation } from 'react-i18next'
import {
  ATTACHMENT_CATEGORIES,
  buildAttachmentIndex,
  detectDuplicateAttachments,
  filterAndSortAttachments,
  formatAttachmentBytes,
  getAttachmentDedupKey,
  summarizeAttachmentStorage,
} from '../utils/attachmentHub.js'
import { useEscapeToClose } from '../utils/useEscapeToClose.js'
import './AttachmentHubDrawer.css'

const CATEGORY_LABELS = Object.freeze({
  all: 'All',
  pdf: 'PDF',
  image: 'Images',
  document: 'Documents',
  spreadsheet: 'Spreadsheets',
  archive: 'Archives',
  calendar: 'Calendar',
  media: 'Media',
  code: 'Code',
  other: 'Other',
})

const SORT_OPTIONS = Object.freeze([
  { value: 'date_desc', label: 'Newest first' },
  { value: 'date_asc', label: 'Oldest first' },
  { value: 'size_desc', label: 'Largest first' },
  { value: 'name_asc', label: 'Name (A–Z)' },
])

function formatShortDate(value, language) {
  if (!value) return ''
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) return ''
  try {
    return new Intl.DateTimeFormat(language || undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    }).format(new Date(ms))
  } catch {
    return new Date(ms).toISOString().slice(0, 10)
  }
}

export default function AttachmentHubDrawer({
  useBackendApi = isDesktopBackendAvailable(),
  open = true,
  messages = [],
  attachments,
  onClose,
  onPreview,
  onOpenMessage,
  onDownload,
  title,
}) {
  const { t, i18n } = useTranslation()
  const baseId = useId()
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('all')
  const [sortBy, setSortBy] = useState('date_desc')
  const [duplicatesOnly, setDuplicatesOnly] = useState(false)

  useEscapeToClose(onClose, open && Boolean(onClose))

  const indexedItems = useMemo(
    () => (Array.isArray(attachments) ? attachments : buildAttachmentIndex(messages)),
    [attachments, messages],
  )

  const local = useMemo(
    () => summarizeAttachmentStorage(indexedItems),
    [indexedItems],
  )

  const [remote, setRemote] = useState(null)
  useEffect(() => {
    if (!useBackendApi || !open || !indexedItems.length) return
    const controller = new AbortController()
    const { signal } = controller
    async function sync() {
      const attachments = indexedItems.map(({ filename, mimeType, sizeBytes }) => ({
        filename, mimeType, sizeBytes,
      }))
      const result = await summarizeAttachments({ attachments }, { signal })
      if (!result.ok) return
      const { totalCount, totalBytes, categories } = result.data
      if (totalCount !== indexedItems.length || !Number.isFinite(totalBytes)) return
      // Keep category counts aligned with the local filter predicates.
      const breakdown = local.breakdown.map(entry => {
        const bucket = categories[entry.category]
        if (bucket?.count !== entry.count || !Number.isFinite(bucket.byteSharePercent)) return entry
        return { ...entry, bytes: bucket.bytes, sharePct: Math.round(bucket.byteSharePercent * 10) / 10 }
      })
      const value = { ...local, totalCount, totalBytes, breakdown }
      if (!signal.aborted) setRemote({ source: local, value })
    }
    // The synchronous report remains available on cancellation or backend errors.
    sync().catch(() => {})
    return () => controller.abort()
  }, [useBackendApi, local, indexedItems, open])
  const summary = useBackendApi && remote?.source === local ? remote.value : local

  const duplicates = useMemo(
    () => detectDuplicateAttachments(indexedItems),
    [indexedItems],
  )

  const duplicateGroupByKey = useMemo(() => {
    const map = new Map()
    for (const group of duplicates.duplicateGroups) {
      map.set(group.key, group)
    }
    return map
  }, [duplicates])

  const filteredItems = useMemo(
    () => filterAndSortAttachments(indexedItems, {
      query,
      category,
      duplicatesOnly,
      sortBy,
    }),
    [indexedItems, query, category, duplicatesOnly, sortBy],
  )

  if (!open) return null

  const hasActiveFilters = Boolean(query.trim()) || category !== 'all' || duplicatesOnly
  const headingText = title || t('Attachment hub')
  const searchInputId = `${baseId}-search`
  const sortSelectId = `${baseId}-sort`
  const titleId = `${baseId}-title`

  function resetFilters() {
    setQuery('')
    setCategory('all')
    setDuplicatesOnly(false)
    setSortBy('date_desc')
  }

  return (
    <div className="ahd-backdrop" onClick={(event) => {
      if (event.target === event.currentTarget && onClose) onClose()
    }}>
      <aside
        className="ahd-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <header className="ahd-header">
          <div className="ahd-header__titles">
            <h2 id={titleId} className="ahd-title">{headingText}</h2>
            <p className="ahd-subtitle">
              {t('100% local index on this device — guvercin')}
            </p>
          </div>
          <div className="ahd-header__meta">
            <span className="ahd-stat-pill">
              {t('{{count}} files', { count: summary.totalCount })}
            </span>
            <span className="ahd-stat-pill">
              {formatAttachmentBytes(summary.totalBytes)}
            </span>
            {onClose && (
              <button
                type="button"
                className="ahd-close-btn"
                onClick={onClose}
                aria-label={t('Close attachment hub')}
              >
                ×
              </button>
            )}
          </div>
        </header>

        <section className="ahd-storage" aria-label={t('Attachment storage breakdown')}>
          <div className="ahd-storage__head">
            <span className="ahd-storage__label">{t('Storage breakdown')}</span>
            <span className="ahd-storage__total">
              {formatAttachmentBytes(summary.totalBytes)}
            </span>
          </div>
          <div
            className="ahd-storage__bar"
            role="img"
            aria-label={
              summary.breakdown.length > 0
                ? summary.breakdown
                  .map((entry) => `${t(CATEGORY_LABELS[entry.category])}: ${entry.sharePct}%`)
                  .join(', ')
                : t('No storage used')
            }
          >
            {summary.breakdown.length > 0 ? (
              summary.breakdown.map((entry) => (
                <div
                  key={entry.category}
                  className={`ahd-storage__segment ahd-storage__segment--${entry.category}`}
                  style={{ width: `${Math.max(entry.sharePct, entry.bytes > 0 ? 1.5 : 0)}%` }}
                  title={`${t(CATEGORY_LABELS[entry.category])} · ${formatAttachmentBytes(entry.bytes)} (${entry.sharePct}%)`}
                />
              ))
            ) : (
              <div className="ahd-storage__segment ahd-storage__segment--empty" />
            )}
          </div>
          {summary.breakdown.length > 0 && (
            <ul className="ahd-storage__legend">
              {summary.breakdown.map((entry) => (
                <li key={entry.category} className="ahd-storage__legend-item">
                  <span
                    className={`ahd-storage__dot ahd-storage__dot--${entry.category}`}
                    aria-hidden="true"
                  />
                  <span className="ahd-storage__legend-name">
                    {t(CATEGORY_LABELS[entry.category])}
                  </span>
                  <span className="ahd-storage__legend-meta">
                    {formatAttachmentBytes(entry.bytes)} ({entry.sharePct}%)
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <div className="ahd-controls">
          <div className="ahd-search-wrap">
            <label htmlFor={searchInputId} className="ahd-sr-only">
              {t('Search attachments')}
            </label>
            <input
              id={searchInputId}
              type="search"
              className="ahd-search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('Search by filename, subject, or sender…')}
              aria-label={t('Search attachments')}
            />
            {query && (
              <button
                type="button"
                className="ahd-search-clear"
                onClick={() => setQuery('')}
                aria-label={t('Clear search')}
              >
                ×
              </button>
            )}
          </div>

          <div className="ahd-controls__row">
            <div className="ahd-sort-wrap">
              <label htmlFor={sortSelectId} className="ahd-sort-label">
                {t('Sort by')}
              </label>
              <select
                id={sortSelectId}
                className="ahd-sort"
                value={sortBy}
                onChange={(event) => setSortBy(event.target.value)}
              >
                {SORT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {t(option.label)}
                  </option>
                ))}
              </select>
            </div>

            <button
              type="button"
              className="ahd-dup-toggle"
              aria-pressed={duplicatesOnly}
              onClick={() => setDuplicatesOnly((prev) => !prev)}
            >
              <span>{t('Duplicates only')}</span>
              <span
                className={`ahd-reclaim-badge ${duplicates.duplicateCount > 0 ? 'ahd-reclaim-badge--active' : ''}`}
                data-testid="reclaimable-badge"
              >
                {duplicates.duplicateCount > 0
                  ? t('{{count}} dup · {{size}} reclaimable', {
                    count: duplicates.duplicateCount,
                    size: formatAttachmentBytes(duplicates.reclaimableBytes),
                  })
                  : t('0 duplicates')}
              </span>
            </button>
          </div>

          <div
            className="ahd-categories"
            role="group"
            aria-label={t('Filter by category')}
          >
            <button
              type="button"
              className="ahd-pill"
              data-category="all"
              aria-pressed={category === 'all'}
              onClick={() => setCategory('all')}
            >
              <span>{t(CATEGORY_LABELS.all)}</span>
              <span className="ahd-pill__count">{summary.totalCount}</span>
            </button>
            {ATTACHMENT_CATEGORIES.map((cat) => {
              const count = summary.byCategory[cat]?.count ?? 0
              return (
                <button
                  key={cat}
                  type="button"
                  className="ahd-pill"
                  data-category={cat}
                  aria-pressed={category === cat}
                  onClick={() => setCategory(cat)}
                >
                  <span>{t(CATEGORY_LABELS[cat])}</span>
                  <span className="ahd-pill__count">{count}</span>
                </button>
              )
            })}
          </div>
        </div>

        <div className="ahd-status-bar" aria-live="polite">
          <span>
            {t('Showing {{shown}} of {{total}} attachments', {
              shown: filteredItems.length,
              total: indexedItems.length,
            })}
          </span>
          {hasActiveFilters && (
            <button type="button" className="ahd-reset-btn" onClick={resetFilters}>
              {t('Reset filters')}
            </button>
          )}
        </div>

        <div className="ahd-body">
          {indexedItems.length === 0 ? (
            <div className="ahd-empty" role="status">
              <p className="ahd-empty__title">{t('No attachments indexed yet.')}</p>
              <p className="ahd-empty__desc">
                {t('Attachments from locally cached guvercin messages appear here automatically.')}
              </p>
            </div>
          ) : filteredItems.length === 0 ? (
            <div className="ahd-empty" role="status">
              <p className="ahd-empty__title">{t('No matching attachments')}</p>
              <p className="ahd-empty__desc">
                {t('Try adjusting your search query, category filter, or duplicate toggle.')}
              </p>
              <button type="button" className="ahd-empty__action" onClick={resetFilters}>
                {t('Reset filters')}
              </button>
            </div>
          ) : (
            <ul className="ahd-list" aria-label={t('Indexed attachments')}>
              {filteredItems.map((item) => {
                const dupKey = getAttachmentDedupKey(item)
                const dupGroup = duplicateGroupByKey.get(dupKey)
                const formattedDate = formatShortDate(item.date, i18n?.language)
                const rowKey = item.id || `${item.messageId}-${item.filename}-${item.sizeBytes}`

                return (
                  <li key={rowKey} className="ahd-row">
                    <div className="ahd-row__main">
                      <span
                        className={`ahd-cat-badge ahd-cat-badge--${item.category || 'other'}`}
                      >
                        {t(CATEGORY_LABELS[item.category] || CATEGORY_LABELS.other)}
                      </span>
                      <div className="ahd-row__info">
                        <div className="ahd-row__title-line">
                          <strong className="ahd-row__filename">
                            <bdi>{item.filename}</bdi>
                          </strong>
                          {dupGroup && (
                            <span className="ahd-row__dup-badge">
                              {t('Duplicate ×{{count}}', { count: dupGroup.count })}
                            </span>
                          )}
                        </div>
                        <div className="ahd-row__meta">
                          <span>{formatAttachmentBytes(item.sizeBytes)}</span>
                          {formattedDate && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>{formattedDate}</span>
                            </>
                          )}
                          {item.sender && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="ahd-row__sender"><bdi>{item.sender}</bdi></span>
                            </>
                          )}
                        </div>
                        {item.subject && (
                          <div className="ahd-row__subject">
                            <bdi>{item.subject}</bdi>
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="ahd-row__actions">
                      <button
                        type="button"
                        className="ahd-action-btn"
                        disabled={!onPreview}
                        aria-label={t('Preview {{name}}', { name: item.filename })}
                        onClick={() => onPreview?.(item)}
                      >
                        {t('Preview')}
                      </button>
                      <button
                        type="button"
                        className="ahd-action-btn"
                        disabled={!onOpenMessage}
                        aria-label={t('Open message for {{name}}', { name: item.filename })}
                        onClick={() => onOpenMessage?.(item)}
                      >
                        {t('Open message')}
                      </button>
                      <button
                        type="button"
                        className="ahd-action-btn ahd-action-btn--primary"
                        disabled={!onDownload}
                        aria-label={t('Download {{name}}', { name: item.filename })}
                        onClick={() => onDownload?.(item)}
                      >
                        {t('Download')}
                      </button>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </aside>
    </div>
  )
}
